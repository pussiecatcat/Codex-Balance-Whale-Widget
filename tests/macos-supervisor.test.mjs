import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Runs the real macOS supervisor as a process, with a fake Electron host (a
// Node script serving the real bridge) and a scripted window probe. The bug
// these cover lives in the event loop and in what crosses the bridge, so a
// unit test of extracted functions would not catch it.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const supervisorPath = path.join(root, 'desktop', 'macos', 'supervisor.mjs');
const bridgeUrl = pathToFileURL(path.join(root, 'runtime', 'bridge.mjs')).href;
const windows = process.platform === 'win32';

const ALIVE = { hostAlive: true, hostPid: 4242, hostSession: 'fixture', window: '7', visible: true, attached: true, nativeFollowing: false, followMode: 'macos-cgwindow-poll' };
const GONE = { hostAlive: false, hostPid: 0, hostSession: '', window: '0', visible: false, attached: false, nativeFollowing: false, followMode: 'macos-cgwindow-poll' };

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function waitFor(check, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(100);
  }
  assert.fail('timed out waiting for ' + what);
}
// Resolves to null on timeout and never leaves a timer holding the test open.
function within(promise, milliseconds) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(null), milliseconds); })]).finally(() => clearTimeout(timer));
}
const readLines = file => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };

// The fake Electron records every host message and behaves like
// mode-controller.cjs in follow mode: hostAlive=false or monitorExit quits.
function fakeElectron(pluginRoot) {
  return `const fs = require('node:fs');
const path = require('node:path');
const pluginRoot = ${JSON.stringify(pluginRoot)};
const dataDir = process.argv.find(value => value.startsWith('--whale-data=')).slice('--whale-data='.length);
fs.appendFileSync(path.join(pluginRoot, 'electron-launches'), String(process.pid) + '\\n');
let bridge = null;
let leaving = false;
async function leave() {
  if (leaving) return;
  leaving = true;
  try { await bridge?.close(); } catch {}
  process.exit(0);
}
process.stdin.on('end', leave);
process.stdin.resume();
import(${JSON.stringify(bridgeUrl)}).then(async ({ startBridge }) => {
  bridge = await startBridge({ dispatch: async () => ({ status: 404, body: Buffer.from('{}') }) }, {
    dataDir,
    onHost: async body => {
      fs.appendFileSync(path.join(pluginRoot, 'host-messages'), JSON.stringify(body) + '\\n');
      if (body.monitorExit || body.hostAlive === false) setImmediate(leave);
    },
  });
});
`;
}

// Each probe run counts itself in probe-runs, then follows the scenario. A
// silent probe still exits within a minute so a failed test leaves nothing.
function fakeProbe(pluginRoot, scenario) {
  return `const fs = require('node:fs');
const path = require('node:path');
const runs = path.join(${JSON.stringify(pluginRoot)}, 'probe-runs');
fs.appendFileSync(runs, 'x');
const run = fs.readFileSync(runs, 'utf8').length;
const emit = state => process.stdout.write(JSON.stringify(state) + '\\n');
const ALIVE = ${JSON.stringify(ALIVE)};
const GONE = ${JSON.stringify(GONE)};
(${scenario})(run, emit, ALIVE, GONE);
setTimeout(() => process.exit(0), 60000);
`;
}

function startSupervisor(t, scenario) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sup-'));
  const dataDir = path.join(base, 'd');
  const pluginRoot = path.join(base, 'p');
  fs.mkdirSync(path.join(pluginRoot, 'desktop'), { recursive: true });
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(pluginRoot, 'desktop', 'main.cjs'), fakeElectron(pluginRoot));
  fs.writeFileSync(path.join(pluginRoot, 'probe.cjs'), fakeProbe(pluginRoot, scenario));
  const probePath = path.join(pluginRoot, windows ? 'probe.cjs' : 'probe');
  if (!windows) fs.writeFileSync(probePath, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(pluginRoot, 'probe.cjs')) + ' "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dataDir, 'follow-config.json'), JSON.stringify({ platform: 'darwin', mode: 'follow-codex', enabled: true, electronPath: process.execPath, probePath }));

  const args = [supervisorPath, '--data-dir', dataDir, '--plugin-root', pluginRoot];
  if (windows) args.unshift('--require', path.join(root, 'tests', 'windows-supervisor-fixture.cjs'));
  const supervisor = spawn(process.execPath, args, {
    stdio: windows ? ['ignore', 'ignore', 'pipe', 'ipc'] : ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  const stop = () => windows && supervisor.connected ? supervisor.send('SIGTERM') : supervisor.kill('SIGTERM');
  let stderr = '';
  supervisor.stderr.on('data', data => { stderr += data; });
  const exited = new Promise(resolve => supervisor.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      stop();
      await within(exited, 8000);
      if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL');
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    supervisor, stop,
    exited,
    running: () => supervisor.exitCode === null && supervisor.signalCode === null,
    log: () => { try { return fs.readFileSync(path.join(dataDir, 'macos-supervisor.log'), 'utf8'); } catch { return stderr; } },
    probeRuns: () => { try { return fs.readFileSync(path.join(pluginRoot, 'probe-runs'), 'utf8').length; } catch { return 0; } },
    launches: () => readLines(path.join(pluginRoot, 'electron-launches')).length,
    messages: () => readLines(path.join(pluginRoot, 'host-messages')).map(line => JSON.parse(line)),
  };
}

async function stopSupervisor(fixture) {
  fixture.stop();
  const result = await within(fixture.exited, 8000);
  assert.ok(result, 'supervisor did not stop on SIGTERM');
  assert.deepEqual(result, { code: 0, signal: null });
  assert.match(fixture.log(), /stopping: SIGTERM/);
}

test('a silent window probe is restarted without telling Electron that Codex exited', { timeout: 40000 }, async t => {
  // Every probe reports Codex once and then goes quiet, like a probe stuck in
  // a slow window-list call or held across system sleep.
  const fixture = startSupervisor(t, '(run, emit, ALIVE) => emit(ALIVE)');
  await waitFor(() => fixture.messages().some(message => message.hostAlive === true), 'Electron to receive the first host state');
  // Also stop waiting if the supervisor dies, so the assertions say why.
  await waitFor(() => fixture.probeRuns() >= 2 || !fixture.running(), 'the silent probe to be restarted');
  await sleep(1000);

  assert.deepEqual(fixture.messages().filter(message => message.hostAlive === false), [], 'no hostAlive=false may reach Electron');
  assert.ok(fixture.running(), 'supervisor must still be running');
  const log = fixture.log();
  assert.match(log, /window probe stopped for restart: code=null signal=SIGTERM/);
  assert.equal(log.match(/restarting window probe: no output for 5 seconds/g)?.length, 1, 'one stall means one restart');
  assert.doesNotMatch(log, /exited unexpectedly/, 'a probe the supervisor killed is not a crash');
  assert.doesNotMatch(log, /electron exited/, 'Electron must keep running through a probe restart');
  assert.equal(fixture.launches(), 1);
  await stopSupervisor(fixture);
});

test('the supervisor keeps running after Electron exits and no child process is left', { timeout: 40000 }, async t => {
  // First run: Codex is open, then closes and the probe exits. Later runs see
  // Codex closed and exit at once, so for long stretches the supervisor has no
  // child at all. It used to drain its event loop here and exit with code 0.
  const fixture = startSupervisor(t, `(run, emit, ALIVE, GONE) => {
    if (run === 1) { emit(ALIVE); setTimeout(() => { emit(GONE); process.exit(0); }, 1500); }
    else { emit(GONE); process.exit(0); }
  }`);
  await waitFor(() => fixture.launches() === 1, 'Electron to start');
  await waitFor(() => /electron exited: code=0/.test(fixture.log()), 'Electron to quit when Codex closes');
  await waitFor(() => fixture.probeRuns() >= 3 || !fixture.running(), 'the probe to keep being restarted');
  await sleep(1000);

  assert.ok(fixture.running(), 'supervisor must outlive Electron');
  assert.ok(fixture.probeRuns() >= 3, 'the probe keeps being restarted while Codex is closed');
  assert.doesNotMatch(fixture.log(), /exiting without shutdown/);
  assert.equal(fixture.launches(), 1, 'Electron is not relaunched while Codex stays closed');
  await stopSupervisor(fixture);
});
