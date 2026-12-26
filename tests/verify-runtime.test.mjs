import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ROOT, VERSION, readJson } from '../runtime/paths.mjs';
import { startBridge } from '../runtime/bridge.mjs';
import { isReady, verifyRuntime } from '../scripts/verify-runtime.mjs';

const buildVersion = readJson(path.join(ROOT, '.codex-plugin/plugin.json'), {}).version;
const base = { ok: true, version: VERSION, buildVersion };

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ready-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const write = (name, data) => fs.writeFileSync(path.join(dataDir, name + '.json'), JSON.stringify(data));
  const run = () => promisify(execFile)(process.execPath, [path.join(ROOT, 'scripts/verify-runtime.mjs'), '--allow-idle'], {
    env: { ...process.env, WHALE_HOME: dataDir, CODEX_HOME: path.join(dataDir, 'codex') },
    windowsHide: true, timeout: 10000,
  });
  const check = (allowIdle = true) => verifyRuntime({ dataDir, allowIdle, timeoutMs: 150, intervalMs: 10 });
  const waiting = { supervisorPid: process.pid, buildVersion, childPid: null, state: { mode: 'follow-codex', hostAlive: false },
    reason: 'waiting-for-host', at: new Date().toISOString() };
  const config = { enabled: true, mode: 'follow-codex', pluginRoot: ROOT, electronPath: process.execPath };
  const supervisor = { pid: process.pid, pluginRoot: ROOT, startedAt: new Date(Date.now() - 3000).toISOString() };
  write('follow-config', config);
  write('follow-state', waiting);
  write('supervisor-state', supervisor);
  return { dataDir, run, write, check, waiting, config, supervisor };
}

test('readiness accepts both generations but never mistakes visibility, wrong builds or explicit false for ready', () => {
  for (const flags of [{ ready: true }, { rendererReady: true }, { ready: true, rendererReady: true, visible: false }]) {
    assert.equal(isReady({ ...base, ...flags }), true);
  }
  for (const flags of [{}, { visible: true }, { rendererReady: false }, { ready: 'true' }, { rendererReady: null },
    { ready: true, rendererReady: false }, { ready: true, version: 'other' }, { ready: true, ok: false },
    { rendererReady: true, buildVersion: 'other' }, { ready: true, buildVersion: undefined }]) {
    assert.equal(isReady({ ...base, ...flags }), false);
  }
});

test('the actual installer verifier reads a live status bridge and does not mask its failure with an idle file', async t => {
  const { dataDir, run, check } = fixture(t);
  let status = { ...base, ready: true };
  const bridge = await startBridge({ dispatch: async route => {
    assert.equal(route, '/api/status');
    return { status: 200, body: Buffer.from(JSON.stringify(status)) };
  } }, { dataDir });
  try {
    assert.match((await run()).stdout, /reachable/);
    status = { ...base, ready: true, rendererReady: false };
    assert.equal(await check(), null);
    status = { ...base, rendererReady: true, buildVersion: 'wrong' };
    assert.equal(await check(), null);
    status = { ...base, rendererReady: true, visible: false };
    assert.equal(await verifyRuntime({ dataDir, timeoutMs: 1500 }), 'ready');
  } finally { await bridge.close(); }
});

test('idle success requires a fresh, running supervisor for this installation, no child, no pause and explicit opt-in', async t => {
  const { run, check, write, waiting, config, supervisor } = fixture(t);
  assert.equal(await check(false), null);
  const { stdout } = await run();
  assert.match(stdout, /waiting for/);
  assert.doesNotMatch(stdout, /reachable/);
  for (const change of [
    { supervisorPid: process.pid + 1 }, { childPid: 97 }, { reason: 'paused' }, { buildVersion: 'wrong' },
    { at: 'not a date' }, { at: new Date(Date.now() - 30000).toISOString() }, { at: new Date(Date.now() + 30000).toISOString() },
    { state: { ...waiting.state, hostAlive: true } }, { state: { ...waiting.state, mode: 'standalone' } },
  ]) {
    write('follow-state', { ...waiting, ...change });
    assert.equal(await check(), null, JSON.stringify(change));
  }
  write('follow-state', waiting);
  write('supervisor-state', { ...supervisor, pluginRoot: os.tmpdir() });
  assert.equal(await check(), null);
  write('supervisor-state', { ...supervisor, startedAt: new Date(Date.now() + 30000).toISOString() });
  assert.equal(await check(), null);
  write('supervisor-state', supervisor);
  for (const change of [{ enabled: false }, { mode: 'standalone' }, { pluginRoot: os.tmpdir() }, { electronPath: os.tmpdir() }]) {
    write('follow-config', { ...config, ...change });
    assert.equal(await check(), null);
  }
  write('follow-config', config);
  write('pause-until-host-exit', { pauseAll: true });
  assert.equal(await check(), null);
  write('pause-until-host-exit', {});
  write('runtime', { pid: process.pid, transport: 'local-ipc' });
  assert.equal(await check(), null);
});

test('Windows supervisor publishes an idle receipt before any renderer has existed', {
  skip: process.platform !== 'win32', timeout: 35000,
}, async t => {
  // Run the shipped supervisor, installer check and stop event. Replace only
  // the native window detector so the test cannot attach to a user's host.
  // Windows runners can give Node an 8.3 TEMP path (RUNNER~1). Match the
  // expanded path that install-follow.ps1 records from $PSScriptRoot.
  const tempRoot = fs.realpathSync.native(os.tmpdir());
  const baseDir = fs.mkdtempSync(path.join(tempRoot, 'whale-idle-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const plugin = path.join(baseDir, '临时插件'), dataDir = path.join(baseDir, 'data');
  fs.mkdirSync(dataDir);
  for (const file of ['desktop/supervisor.ps1', '.codex-plugin/plugin.json', 'scripts/verify-runtime.mjs',
    'lib/errors.mjs', 'lib/atomic-write.mjs', 'runtime/bridge.mjs', 'runtime/paths.mjs']) {
    fs.mkdirSync(path.dirname(path.join(plugin, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(plugin, file));
  }
  fs.writeFileSync(path.join(plugin, 'desktop/WindowApi.cs'), `
    public static class WhaleWindows {
      public static void DetachConsole() {}
      public static bool HasConsole() { return false; }
      public static void StopFollowing() {}
      public static System.Collections.Hashtable Probe() {
        return new System.Collections.Hashtable { { "hostAlive", false } };
      }
    }`);
  for (const name of ['WindowDiagnostics', 'WindowStacking']) {
    fs.writeFileSync(path.join(plugin, 'desktop', name + '.cs'), 'public static class ' + name + ' {}');
  }
  const env = { ...process.env, WHALE_HOME: dataDir, CODEX_HOME: path.join(baseDir, 'codex') };
  fs.writeFileSync(path.join(dataDir, 'follow-config.json'), JSON.stringify({ pluginRoot: plugin, enabled: true, electronPath: process.execPath, mode: 'follow-codex' }));
  const shell = path.join(process.env.WINDIR, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(plugin, 'desktop/supervisor.ps1'), '-DataDir', dataDir];
  const child = spawn(shell, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = once(child, 'close');
  let errors = '';
  child.stderr.on('data', bytes => { errors += bytes; });
  try {
    const deadline = Date.now() + 18000;
    const file = path.join(dataDir, 'follow-state.json');
    while (!fs.existsSync(file) && child.exitCode === null && Date.now() < deadline) await delay(100);
    assert.equal(readJson(file, {}).supervisorPid, child.pid, errors);
    assert.equal(fs.existsSync(path.join(dataDir, 'runtime.json')), false);
    const receipt = await promisify(execFile)(process.execPath, [path.join(plugin, 'scripts/verify-runtime.mjs'), '--allow-idle'],
      { env, windowsHide: true, timeout: 5000 });
    assert.match(receipt.stdout, /waiting for/);
  } finally {
    if (child.exitCode === null) {
      try { await promisify(execFile)(shell, [...args, '-Stop'], { env, windowsHide: true, timeout: 3000 }); }
      finally {
        const fallback = setTimeout(() => child.kill(), 3000);
        try { await closed; } finally { clearTimeout(fallback); }
      }
    }
  }
  assert.equal(child.exitCode, 0, errors);
  assert.equal(fs.existsSync(path.join(dataDir, 'supervisor-state.json')), false);
});
