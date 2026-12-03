import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const size = file => { try { return fs.statSync(file).size; } catch { return 0; } };

async function startSupervisor(t, { oversized = false } = {}) {
  // A broken startup log policy must fail here even when both files predate the
  // new version. Exercise the real process rather than matching its source.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-supervisor-log-'));
  const dataDir = path.join(directory, 'data'), pluginRoot = path.join(directory, 'plugin');
  fs.mkdirSync(dataDir); fs.mkdirSync(pluginRoot);
  const probePath = path.join(directory, 'probe.mjs');
  fs.writeFileSync(probePath, '#!' + process.execPath + '\n' +
    'const send = () => process.stdout.write(JSON.stringify({hostAlive:false,visible:false}) + "\\n");\n' +
    'send(); setInterval(send, 250);\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dataDir, 'follow-config.json'), JSON.stringify({
    platform: 'darwin', mode: 'follow-codex', enabled: true,
    electronPath: process.execPath, probePath,
  }));
  const file = path.join(dataDir, 'macos-supervisor.log');
  if (oversized) {
    fs.writeFileSync(file, Buffer.alloc(6 * 1024 * 1024, 120));
    fs.writeFileSync(file + '.1', Buffer.alloc(7 * 1024 * 1024, 121));
  }
  const child = spawn(process.execPath, [path.join(root, 'desktop/macos/supervisor.mjs'),
    '--data-dir', dataDir, '--plugin-root', pluginRoot], { stdio: ['ignore', 'ignore', 'pipe'],
    // Only the nonexistent socket probe uses this short fallback. All fixture
    // files stay in directory; long audit TMPDIR paths cannot fit Unix sockets.
    env: { ...process.env, TMPDIR: '/tmp' } });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {
    child.kill('SIGTERM');
    let timer;
    await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000); })]);
    clearTimeout(timer);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(path.join(dataDir, 'supervisor-state.json')) && Date.now() < deadline) await sleep(20);
  assert.ok(fs.existsSync(path.join(dataDir, 'supervisor-state.json')), 'isolated supervisor must start');
  await sleep(30);
  return { file, stderr: () => stderr };
}

const options = {
  skip: process.platform === 'win32' ? 'macOS executable probe fixture' : false,
  timeout: 10000,
};

test('supervisor startup bounds both an oversized current log and its old backup', options, async t => {
  const { file } = await startSupervisor(t, { oversized: true });
  assert.ok(size(file) <= 2 * 1024 * 1024, 'current log must fit its 2 MiB budget');
  assert.ok(size(file + '.1') <= 2 * 1024 * 1024, 'old backup must fit its 2 MiB budget');
  assert.ok(size(file) + size(file + '.1') <= 4 * 1024 * 1024, 'combined budget must hold after upgrade');
});

test('daemon logs do not grow a second unbounded stderr file', options, async t => {
  const fixture = await startSupervisor(t);
  assert.match(fs.readFileSync(fixture.file, 'utf8'), /macOS supervisor started/);
  assert.equal(fixture.stderr(), '', 'non-TTY launchd output must not duplicate internal logs');
});


test('daemon startup validation failures use the bounded file instead of launchd stderr', t => {
  for (const enabled of [false, true]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-supervisor-startup-log-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'follow-config.json'), JSON.stringify({
      platform: 'darwin', mode: 'follow-codex', enabled,
      electronPath: path.join(directory, 'missing-runtime'), probePath: path.join(directory, 'missing-probe'),
    }));
    const result = spawnSync(process.execPath, [path.join(root, 'desktop/macos/supervisor.mjs'),
      '--data-dir', directory], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1, 'invalid startup still exits with failure');
    assert.equal(result.stderr, '', 'owned startup errors must not grow the launchd error file');
    assert.match(fs.readFileSync(path.join(directory, 'macos-supervisor.log'), 'utf8'),
      enabled ? /Desktop runtime or window probe is missing/ : /follow configuration is missing/);
  }
});
