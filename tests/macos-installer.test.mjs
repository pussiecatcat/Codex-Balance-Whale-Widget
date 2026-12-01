import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMacInstaller, DESKTOP_BUNDLE_ID, LABEL } from '../scripts/macos-installer.mjs';

const UID = 501;
const SERVICE = 'gui/' + UID + '/' + LABEL;
const PREPARED_PLIST = {
  CFBundleIdentifier: DESKTOP_BUNDLE_ID,
  CFBundleName: 'API Balance Whale',
  CFBundleDisplayName: 'API Balance Whale',
  LSUIElement: 'true',
};
const DETRITUS = 'Electron.app: resource fork, Finder information, or similar detritus not allowed';

// A stand-in for spawnSync that models just enough of PlistBuddy, codesign,
// xcrun and launchctl for the installer, and records every call in order.
function fakeMac({ dataHome, plist = { CFBundleIdentifier: 'com.github.Electron' }, signedId = 'com.github.Electron', loaded = false, codesignError = null, swiftcFails = false, swiftcFailures = 0, installId }) {
  const state = { plist: { ...plist }, signedId, loaded, swiftcFailures, calls: [], probeAtBootout: null };
  const probePath = path.join(dataHome, 'native', 'whale-window-probe');
  const ok = (extra = {}) => ({ status: 0, stdout: '', stderr: '', ...extra });
  const fail = stderr => ({ status: 1, stdout: '', stderr });
  state.spawn = (command, args) => {
    state.calls.push([path.basename(command), ...args]);
    if (command === '/usr/libexec/PlistBuddy') {
      const [verb, key, ...rest] = args[1].split(' ');
      const name = key.slice(1);
      if (verb === 'Print') return name in state.plist ? ok({ stdout: state.plist[name] + '\n' }) : fail('Does Not Exist');
      if (verb === 'Set') {
        if (!(name in state.plist)) return fail('Does Not Exist');
        state.plist[name] = rest.join(' ');
        return ok();
      }
      if (verb === 'Add') { state.plist[name] = rest.slice(1).join(' '); return ok(); }
    }
    if (command === '/usr/bin/codesign') {
      if (args[0] === '-dv') return ok({ stderr: 'Executable=/x/Electron\nIdentifier=' + state.signedId + '\nFormat=app bundle\n' });
      if (args.includes('--deep')) {
        if (codesignError) return fail(codesignError);
        state.signedId = state.plist.CFBundleIdentifier;
      }
      return ok();
    }
    if (command === '/usr/bin/xcrun') {
      if (swiftcFails) return fail('error: compile failed');
      if (state.swiftcFailures > 0) { state.swiftcFailures -= 1; return fail('error: PCH was compiled with module cache path /old'); }
      fs.writeFileSync(args[args.indexOf('-o') + 1], 'new probe');
      return ok();
    }
    if (command === '/bin/launchctl') {
      if (args[0] === 'print') return state.loaded ? ok() : fail('Could not find service');
      if (args[0] === 'bootout') {
        state.probeAtBootout = fs.readFileSync(probePath, 'utf8');
        state.loaded = false;
      }
      if (args[0] === 'bootstrap') state.loaded = true;
      if (args[0] === 'kickstart') {
        fs.writeFileSync(path.join(dataHome, 'supervisor-state.json'), JSON.stringify({
          installId, pid: process.pid, heartbeatAt: new Date().toISOString(), platform: 'darwin',
        }));
      }
      return ok();
    }
    return ok();
  };
  return state;
}

function setup(options = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-installer-'));
  const dataHome = path.join(base, 'data');
  const home = path.join(base, 'home');
  const installId = 'test-install';
  const mac = fakeMac({ dataHome, installId, ...options });
  const installer = createMacInstaller({
    dataHome, root: path.join(base, 'plugin'), home, uid: UID, nodePath: '/usr/local/bin/node', installId, env: {},
    spawn: mac.spawn, sleep: async () => {}, out: () => {},
  });
  // An existing install: Electron is on disk and a probe is being run by the
  // old supervisor.
  fs.mkdirSync(path.dirname(installer.paths.electronPath), { recursive: true });
  fs.writeFileSync(installer.paths.electronPath, 'electron');
  fs.mkdirSync(path.dirname(installer.paths.probePath), { recursive: true });
  fs.writeFileSync(installer.paths.probePath, 'old probe');
  fs.writeFileSync(path.join(dataHome, 'follow-config.json'), JSON.stringify({ platform: 'darwin', label: LABEL, mode: 'follow-codex' }));
  return { dataHome, installer, mac };
}

const launchctlVerbs = mac => mac.calls.filter(call => call[0] === 'launchctl').map(call => call[1]);

test('a signing failure under iCloud leaves the running service untouched and says why', async () => {
  const { dataHome, installer, mac } = setup({ loaded: true, codesignError: DETRITUS });
  await assert.rejects(installer.install(), error => {
    assert.match(error.message, /正在运行的挂件没有被停止/);
    assert.match(error.message, /iCloud/);
    assert.match(error.message, /~\/\.codex\/whale-widget/);
    assert.match(error.message, /detritus/);
    return true;
  });
  assert.deepEqual(launchctlVerbs(mac), [], 'the old LaunchAgent must not be queried for bootout, let alone stopped');
  assert.equal(mac.loaded, true);
  assert.equal(fs.readFileSync(installer.paths.probePath, 'utf8'), 'old probe');
  assert.equal(fs.existsSync(installer.paths.stagedProbePath), false);
  assert.equal(fs.existsSync(path.join(dataHome, 'macos-rollback-receipt.json')), false);
  // Extended attributes are cleared before every signing attempt; one retry.
  const signing = mac.calls.filter(call => call[0] === 'xattr' || (call[0] === 'codesign' && call.includes('--deep')));
  assert.deepEqual(signing.map(call => call[0]), ['xattr', 'codesign', 'xattr', 'codesign']);
});

test('a non-xattr codesign failure is reported without the iCloud hint', async () => {
  const { installer, mac } = setup({ loaded: true, codesignError: 'Electron.app: no identity found' });
  await assert.rejects(installer.install(), error => {
    assert.match(error.message, /no identity found/);
    assert.doesNotMatch(error.message, /iCloud/);
    return true;
  });
  assert.deepEqual(launchctlVerbs(mac), []);
  assert.equal(mac.calls.filter(call => call[0] === 'codesign' && call.includes('--deep')).length, 1);
});

test('a probe compile failure leaves the running service untouched', async () => {
  const { installer, mac } = setup({ loaded: true, plist: PREPARED_PLIST, signedId: DESKTOP_BUNDLE_ID, swiftcFails: true });
  await assert.rejects(installer.install(), /正在运行的挂件没有被停止/);
  assert.deepEqual(launchctlVerbs(mac), []);
  assert.equal(mac.loaded, true);
  assert.equal(fs.readFileSync(installer.paths.probePath, 'utf8'), 'old probe');
});

test('an already prepared Electron bundle is not rewritten or re-signed', () => {
  const { installer, mac } = setup({ plist: PREPARED_PLIST, signedId: DESKTOP_BUNDLE_ID });
  assert.equal(installer.prepareElectronBundle(), false);
  const writes = mac.calls.filter(call => call[0] === 'PlistBuddy' && !call[2].startsWith('Print '));
  assert.deepEqual(writes, []);
  assert.equal(mac.calls.some(call => call[0] === 'xattr' || (call[0] === 'codesign' && call.includes('--force'))), false);
});

test('a bundle whose signature does not match its Info.plist is re-signed', () => {
  // A previous install edited Info.plist but codesign failed afterwards.
  const { installer, mac } = setup({ plist: PREPARED_PLIST, signedId: 'com.github.Electron' });
  assert.equal(installer.prepareElectronBundle(), true);
  assert.equal(mac.signedId, DESKTOP_BUNDLE_ID);
  assert.equal(installer.isElectronPrepared(), true);
});

test('install prepares everything before stopping the old service and swaps the probe after', async () => {
  const { dataHome, installer, mac } = setup({ loaded: true });
  await installer.install();
  const names = mac.calls.map(call => call.join(' '));
  const bootout = names.findIndex(call => call.startsWith('launchctl bootout'));
  assert.ok(bootout > 0);
  for (const step of ['PlistBuddy -c Set :CFBundleIdentifier', 'codesign --force --deep', 'xcrun swiftc']) {
    const index = names.findIndex(call => call.startsWith(step));
    assert.ok(index >= 0 && index < bootout, step + ' must run before bootout');
  }
  assert.equal(mac.probeAtBootout, 'old probe', 'the old supervisor keeps its own probe until it is stopped');
  assert.equal(fs.readFileSync(installer.paths.probePath, 'utf8'), 'new probe');
  assert.equal(fs.existsSync(installer.paths.stagedProbePath), false);
  const verbs = launchctlVerbs(mac);
  assert.deepEqual(verbs.slice(verbs.indexOf('enable')), ['enable', 'print', 'bootstrap', 'kickstart']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataHome, 'follow-config.json'), 'utf8')).installId, 'test-install');
  assert.ok(fs.existsSync(installer.paths.plistPath));
  assert.equal(names[bootout], 'launchctl bootout ' + SERVICE);
});

function seedCache(installer, marker) {
  const cache = path.join(path.dirname(installer.paths.probePath), 'swift-cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'Foundation.pcm'), 'module');
  if (marker !== undefined) fs.writeFileSync(path.join(cache, 'cache-path.txt'), marker);
  return cache;
}
const prepared = { plist: PREPARED_PLIST, signedId: DESKTOP_BUNDLE_ID };

test('a Swift module cache copied from another data directory is discarded before compiling', () => {
  const { installer } = setup(prepared);
  const cache = seedCache(installer, '/Users/someone/Documents/old-data/native/swift-cache');
  installer.prepare();
  assert.equal(fs.existsSync(path.join(cache, 'Foundation.pcm')), false);
  assert.equal(fs.readFileSync(path.join(cache, 'cache-path.txt'), 'utf8'), cache);
});

test('a legacy Swift module cache without a location marker is discarded', () => {
  const { installer } = setup(prepared);
  const cache = seedCache(installer);
  installer.prepare();
  assert.equal(fs.existsSync(path.join(cache, 'Foundation.pcm')), false);
});

test('a Swift module cache built at this location is reused', () => {
  const { installer, mac } = setup(prepared);
  const cache = seedCache(installer, path.join(path.dirname(installer.paths.probePath), 'swift-cache'));
  installer.prepare();
  assert.equal(fs.readFileSync(path.join(cache, 'Foundation.pcm'), 'utf8'), 'module');
  assert.equal(mac.calls.filter(call => call[0] === 'xcrun').length, 1);
});

test('a reused cache that breaks the compile is rebuilt once', () => {
  const { installer, mac } = setup({ ...prepared, swiftcFailures: 1 });
  const cache = seedCache(installer, path.join(path.dirname(installer.paths.probePath), 'swift-cache'));
  assert.equal(fs.readFileSync(installer.prepare(), 'utf8'), 'new probe');
  assert.equal(fs.existsSync(path.join(cache, 'Foundation.pcm')), false);
  assert.equal(mac.calls.filter(call => call[0] === 'xcrun').length, 2);
});

test('a fresh cache that fails to compile is not retried', () => {
  const { installer, mac } = setup({ ...prepared, swiftcFailures: 1 });
  assert.throws(() => installer.prepare(), /正在运行的挂件没有被停止/);
  assert.equal(mac.calls.filter(call => call[0] === 'xcrun').length, 1);
});
