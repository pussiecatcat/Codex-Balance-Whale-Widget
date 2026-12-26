import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMacInstaller, DESKTOP_BUNDLE_ID, LABEL } from '../scripts/macos-installer.mjs';
import { rollbackMacInstall } from '../scripts/macos-rollback.mjs';

const UID = 501;
const SERVICE = 'gui/' + UID + '/' + LABEL;
const PREPARED_PLIST = {
  CFBundleIdentifier: DESKTOP_BUNDLE_ID,
  CFBundleName: 'API Balance Whale',
  CFBundleDisplayName: 'API Balance Whale',
  LSUIElement: 'true',
};
const DETRITUS = 'Electron.app: resource fork, Finder information, or similar detritus not allowed';
const VERSION = '44.9.1';
const runtimeLock = { lockfileVersion: 3, packages: { '': { dependencies: { electron: VERSION } }, 'node_modules/electron': { version: VERSION, integrity: 'synthetic-lock-identity' } } };
function writeRuntime(directory, version = VERSION, lock = runtimeLock, executable = 'electron') {
  const electron = path.join(directory, 'node_modules', 'electron');
  fs.mkdirSync(path.join(electron, 'dist', 'Electron.app', 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'package-lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(electron, 'package.json'), JSON.stringify({ version }));
  fs.writeFileSync(path.join(electron, 'dist', 'version'), version);
  fs.writeFileSync(path.join(electron, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'), executable);
}

// A stand-in for spawnSync that models just enough of PlistBuddy, codesign,
// xcrun and launchctl for the installer, and records every call in order.
function fakeMac({ dataHome, plist = { CFBundleIdentifier: 'com.github.Electron' }, signedId = 'com.github.Electron', loaded = false, codesignError = null, swiftcFails = false, swiftcFailures = 0, installId, downloadFails = false, bootoutFails = false }) {
  const state = { plist: { ...plist }, signedId, loaded, swiftcFailures, calls: [], probeAtBootout: null };
  const bundles = new Map([[path.join(dataHome, 'desktop-runtime/node_modules/electron/dist/Electron.app'), state]]);
  const bundle = app => {
    if (!bundles.has(app)) bundles.set(app, { plist: { ...state.plist }, signedId: state.signedId });
    return bundles.get(app);
  };
  const probePath = path.join(dataHome, 'native', 'whale-window-probe');
  const ok = (extra = {}) => ({ status: 0, stdout: '', stderr: '', ...extra });
  const fail = stderr => ({ status: 1, stdout: '', stderr });
  state.spawn = (command, args, options = {}) => {
    state.calls.push([path.basename(command), ...args]);
    if (args[0]?.endsWith('install-desktop.mjs')) {
      const installHome = options.env?.WHALE_HOME || dataHome;
      const existing = path.join(dataHome, 'desktop-runtime/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
      state.runtimeDuringDownload = fs.existsSync(existing) ? fs.readFileSync(existing, 'utf8') : null;
      if (downloadFails) return fail('injected download failure');
      writeRuntime(path.join(installHome, 'desktop-runtime'), VERSION, runtimeLock, 'new electron');
      bundles.set(path.join(installHome, 'desktop-runtime/node_modules/electron/dist/Electron.app'), { plist: { CFBundleIdentifier: 'com.github.Electron' }, signedId: 'com.github.Electron' });
      return ok();
    }
    if (command === '/usr/libexec/PlistBuddy') {
      const target = bundle(path.dirname(path.dirname(args[2])));
      const [verb, key, ...rest] = args[1].split(' ');
      const name = key.slice(1);
      if (verb === 'Print') return name in target.plist ? ok({ stdout: target.plist[name] + '\n' }) : fail('Does Not Exist');
      if (verb === 'Set') {
        if (!(name in target.plist)) return fail('Does Not Exist');
        target.plist[name] = rest.join(' ');
        return ok();
      }
      if (verb === 'Add') { target.plist[name] = rest.slice(1).join(' '); return ok(); }
    }
    if (command === '/usr/bin/codesign') {
      const target = bundle(args.at(-1));
      if (args[0] === '-dv') return ok({ stderr: 'Executable=/x/Electron\nIdentifier=' + target.signedId + '\nFormat=app bundle\n' });
      if (args.includes('--deep')) {
        if (codesignError) return fail(codesignError);
        target.signedId = target.plist.CFBundleIdentifier;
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
        if (bootoutFails) return fail('injected stop failure');
        state.probeAtBootout = fs.readFileSync(probePath, 'utf8');
        state.runtimeAtBootout = fs.readFileSync(path.join(dataHome, 'desktop-runtime/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), 'utf8');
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
  const root = path.join(base, 'plugin');
  fs.mkdirSync(path.join(root, 'desktop', 'electron-runtime'), { recursive: true });
  fs.mkdirSync(path.join(root, 'desktop', 'macos'), { recursive: true });
  fs.writeFileSync(path.join(root, 'desktop', 'macos', 'supervisor.mjs'), '// synthetic prior source');
  fs.writeFileSync(path.join(root, 'desktop', 'electron-runtime', 'package.json'), JSON.stringify({ dependencies: { electron: VERSION } }));
  fs.writeFileSync(path.join(root, 'desktop', 'electron-runtime', 'package-lock.json'), JSON.stringify(runtimeLock));
  writeRuntime(path.join(dataHome, 'desktop-runtime'), options.installedVersion || VERSION);
  fs.mkdirSync(path.dirname(installer.paths.probePath), { recursive: true });
  fs.writeFileSync(installer.paths.probePath, 'old probe');
  fs.mkdirSync(path.dirname(installer.paths.plistPath), { recursive: true });
  fs.writeFileSync(installer.paths.plistPath, 'old launch agent');
  fs.writeFileSync(path.join(dataHome, 'follow-config.json'), JSON.stringify({ platform: 'darwin', label: LABEL, mode: 'follow-codex', pluginRoot: root, probePath: installer.paths.probePath, launchAgentPath: installer.paths.plistPath }));
  return { dataHome, installer, mac, root };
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

test('an outdated runtime is prepared beside the live installation and only switched after bootout', async () => {
  const { dataHome, installer, mac } = setup({ ...prepared, loaded: true, installedVersion: '44.3.0' });
  fs.writeFileSync(path.join(dataHome, 'ledger.json'), 'latest accounting');
  await installer.install();
  assert.equal(fs.readFileSync(installer.paths.electronPath, 'utf8'), 'new electron');
  assert.equal(mac.runtimeDuringDownload, 'electron', 'downloading cannot remove the running Electron');
  assert.equal(mac.runtimeAtBootout, 'electron', 'the old runtime stays in place until its supervisor stops');
  assert.equal(fs.readFileSync(path.join(dataHome, 'ledger.json'), 'utf8'), 'latest accounting');
  const receipt = JSON.parse(fs.readFileSync(path.join(dataHome, 'macos-rollback-receipt.json')));
  assert.equal(fs.readFileSync(path.join(receipt.backupDir, 'desktop-runtime/node_modules/electron/dist/version'), 'utf8'), '44.3.0');
});

test('the matching lock and runtime version are reused without installing or touching the executable', () => {
  const { installer, mac } = setup(prepared);
  const before = fs.statSync(installer.paths.electronPath).mtimeMs;
  installer.prepare();
  assert.equal(fs.statSync(installer.paths.electronPath).mtimeMs, before);
  assert.equal(mac.calls.some(call => call.some(arg => String(arg).endsWith('install-desktop.mjs'))), false);
});

for (const mismatch of ['lock', 'package', 'dist-version']) {
  test(`runtime ${mismatch} mismatch requires a replacement even when the executable exists`, async () => {
    const { dataHome, installer } = setup(prepared);
    const runtime = path.join(dataHome, 'desktop-runtime');
    const file = mismatch === 'lock' ? 'package-lock.json' : mismatch === 'package' ? 'node_modules/electron/package.json' : 'node_modules/electron/dist/version';
    fs.writeFileSync(path.join(runtime, file), mismatch === 'dist-version' ? '44.3.0' : mismatch === 'package' ? '{"version":"44.3.0"}' : '{"lockfileVersion":3}');
    await installer.install();
    assert.equal(fs.readFileSync(installer.paths.electronPath, 'utf8'), 'new electron');
  });
}

for (const failure of ['download', 'sign', 'compile']) {
  test(`failed replacement ${failure} preserves the old runtime, configuration and running service`, async () => {
    const { dataHome, installer, mac } = setup({ ...prepared, loaded: true, installedVersion: '44.3.0', downloadFails: failure === 'download', codesignError: failure === 'sign' ? DETRITUS : null, swiftcFails: failure === 'compile' });
    const config = fs.readFileSync(path.join(dataHome, 'follow-config.json'), 'utf8');
    await assert.rejects(installer.install(), /正在运行的挂件没有被停止/);
    assert.equal(fs.readFileSync(installer.paths.electronPath, 'utf8'), 'electron');
    assert.equal(fs.readFileSync(path.join(dataHome, 'desktop-runtime/node_modules/electron/dist/version'), 'utf8'), '44.3.0');
    assert.equal(fs.readFileSync(path.join(dataHome, 'follow-config.json'), 'utf8'), config);
    assert.equal(mac.loaded, true);
    assert.deepEqual(launchctlVerbs(mac), []);
    assert.equal(fs.readdirSync(dataHome).some(name => name.startsWith('desktop-runtime-stage-')), false);
  });
}

test('failure to stop the old service prevents switching a prepared replacement runtime', async () => {
  const { dataHome, installer } = setup({ ...prepared, loaded: true, installedVersion: '44.3.0', bootoutFails: true });
  await assert.rejects(installer.install(), /injected stop failure/);
  assert.equal(fs.readFileSync(installer.paths.electronPath, 'utf8'), 'electron');
  assert.equal(fs.readFileSync(path.join(dataHome, 'desktop-runtime/node_modules/electron/dist/version'), 'utf8'), '44.3.0');
  assert.equal(fs.readdirSync(dataHome).some(name => name.startsWith('desktop-runtime-stage-')), false);
});

test('rollback restores the prior runtime before starting old code and retains newer ledger data', async () => {
  const { dataHome, installer, mac } = setup({ ...prepared, loaded: true, installedVersion: '44.3.0' });
  await installer.install();
  fs.writeFileSync(path.join(dataHome, 'ledger.json'), 'newer accounting after update');
  let runtimeAtRestart;
  await rollbackMacInstall({ dataHome, uid: UID, sleep: async () => {}, out() {}, spawn: (command, args, options) => {
    if (args[0] === 'kickstart') runtimeAtRestart = fs.readFileSync(installer.paths.electronPath, 'utf8');
    return mac.spawn(command, args, options);
  } });
  assert.equal(fs.readFileSync(installer.paths.electronPath, 'utf8'), 'electron');
  assert.equal(runtimeAtRestart, 'electron');
  assert.equal(fs.readFileSync(path.join(dataHome, 'ledger.json'), 'utf8'), 'newer accounting after update');
});

test('a legacy receipt without runtime fields still restores operational configuration', async () => {
  const { dataHome, installer, mac } = setup(prepared);
  await installer.install();
  await rollbackMacInstall({ dataHome, uid: UID, spawn: mac.spawn, sleep: async () => {}, out() {} });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataHome, 'follow-config.json'))).installId, undefined);
  assert.equal(fs.readFileSync(installer.paths.electronPath, 'utf8'), 'electron');
});

test('a malformed shipped lock cannot stop a usable installation or trigger a download', async () => {
  const { installer, mac, root } = setup({ ...prepared, loaded: true });
  fs.writeFileSync(path.join(root, 'desktop/electron-runtime/package-lock.json'), '{"lockfileVersion":3}');
  await assert.rejects(installer.install(), /manifest and lock do not agree/);
  assert.equal(mac.loaded, true);
  assert.deepEqual(launchctlVerbs(mac), []);
  assert.equal(mac.calls.some(call => call.some(arg => String(arg).endsWith('install-desktop.mjs'))), false);
});

test('re-signing a current version only modifies its prepared copy until the service stops', async () => {
  const { installer, mac } = setup({ loaded: true });
  await installer.install();
  assert.equal(mac.plist.CFBundleIdentifier, 'com.github.Electron', 'the live bundle was never edited in preparation');
  const signing = mac.calls.find(call => call[0] === 'codesign' && call.includes('--deep'));
  assert.notEqual(signing.at(-1), installer.paths.electronApp);
});

test('the official v-prefixed dist version is accepted without replacing a matching runtime', () => {
  const { dataHome, installer, mac } = setup(prepared);
  fs.writeFileSync(path.join(dataHome, 'desktop-runtime/node_modules/electron/dist/version'), 'v' + VERSION);
  installer.prepare();
  assert.equal(mac.calls.some(call => call.some(arg => String(arg).endsWith('install-desktop.mjs'))), false);
});

function olderBackup(dataHome) {
  const dir = path.join(dataHome, 'backups', 'macos-older-install');
  writeRuntime(path.join(dir, 'desktop-runtime'), '44.1.0');
  writeRuntime(path.join(dir, 'runtime-before-rollback-x'), '44.2.0');
  fs.writeFileSync(path.join(dir, 'receipt.json'), '{"version":1}');
  fs.writeFileSync(path.join(dir, 'LaunchAgent.plist'), 'older launch agent');
  return dir;
}

test('switching to a new runtime keeps only the runtime copy the current receipt can restore', async () => {
  const { dataHome, installer } = setup({ ...prepared, loaded: true, installedVersion: '44.3.0' });
  const older = olderBackup(dataHome);
  await installer.install();
  assert.equal(fs.existsSync(path.join(older, 'desktop-runtime')), false);
  assert.equal(fs.existsSync(path.join(older, 'runtime-before-rollback-x')), false);
  assert.equal(fs.readFileSync(path.join(older, 'LaunchAgent.plist'), 'utf8'), 'older launch agent', 'older operational backups stay');
  const receipt = JSON.parse(fs.readFileSync(path.join(dataHome, 'macos-rollback-receipt.json')));
  assert.equal(fs.readFileSync(path.join(receipt.backupDir, 'desktop-runtime/node_modules/electron/dist/version'), 'utf8'), '44.3.0');
});

test('an install that keeps the current runtime leaves earlier runtime backups alone', async () => {
  const { dataHome, installer } = setup({ ...prepared, loaded: true });
  const older = olderBackup(dataHome);
  await installer.install();
  assert.equal(fs.existsSync(path.join(older, 'desktop-runtime')), true);
});

test('a stage abandoned by an interrupted install is removed before preparing again', () => {
  const { dataHome, installer } = setup(prepared);
  const abandoned = path.join(dataHome, 'desktop-runtime-stage-abandoned');
  writeRuntime(path.join(abandoned, 'desktop-runtime'), '44.11.6');
  installer.prepare();
  assert.equal(fs.existsSync(abandoned), false);
  assert.equal(fs.readFileSync(installer.paths.electronPath, 'utf8'), 'electron');
});

test('rollback does not keep the newer runtime it replaced as another backup', async () => {
  const { dataHome, installer, mac } = setup({ ...prepared, loaded: true, installedVersion: '44.3.0' });
  await installer.install();
  await rollbackMacInstall({ dataHome, uid: UID, spawn: mac.spawn, sleep: async () => {}, out() {} });
  const receipt = JSON.parse(fs.readFileSync(path.join(dataHome, 'macos-rollback-receipt.json')));
  assert.deepEqual(fs.readdirSync(receipt.backupDir).filter(name => name.includes('runtime')), []);
  assert.equal(fs.readFileSync(path.join(dataHome, 'desktop-runtime/node_modules/electron/dist/version'), 'utf8'), '44.3.0');
});
