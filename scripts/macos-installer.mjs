import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { backupMacInstall, saveMacReceipt } from './macos-backup.mjs';
import { createMacRuntime } from './macos-runtime.mjs';

export const LABEL = 'com.api-balance-whale.codex';
export const DESKTOP_BUNDLE_ID = 'com.api-balance-whale.codex.desktop';
const BUNDLE_NAME = 'API Balance Whale';
// codesign's wording when a file in the bundle carries extended attributes
// (com.apple.FinderInfo, File Provider tags) it refuses to seal.
const XATTR_REFUSAL = /resource fork|Finder information|detritus/i;

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function defaultIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// The installer runs in two phases. prepare() does every step that can fail
// for reasons outside our control (download, Info.plist, codesign, swiftc)
// while the previous service keeps running. Only after it succeeds does
// install() stop the old LaunchAgent and switch files over, so a failed
// preparation never leaves the user without a widget.
export function createMacInstaller({
  dataHome,
  root,
  home = os.homedir(),
  uid = process.getuid?.(),
  nodePath = process.execPath,
  installId = randomUUID(),
  env = process.env,
  spawn = spawnSync,
  sleep = defaultSleep,
  isAlive = defaultIsAlive,
  out = text => process.stdout.write(text),
}) {
  const launchAgents = path.join(home, 'Library', 'LaunchAgents');
  const plistPath = path.join(launchAgents, LABEL + '.plist');
  const nativeDir = path.join(dataHome, 'native');
  const probePath = path.join(nativeDir, 'whale-window-probe');
  const stagedProbePath = probePath + '.tmp';
  const electronApp = path.join(dataHome, 'desktop-runtime', 'node_modules', 'electron', 'dist', 'Electron.app');
  const electronPath = path.join(electronApp, 'Contents', 'MacOS', 'Electron');
  const infoPlist = path.join(electronApp, 'Contents', 'Info.plist');
  const supervisorPath = path.join(root, 'desktop', 'macos', 'supervisor.mjs');
  const probeSource = path.join(root, 'desktop', 'macos', 'window-probe.swift');
  const domain = 'gui/' + uid;

  function run(command, args, options = {}) {
    const result = spawn(command, args, { stdio: 'inherit', ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(command + ' exited with status ' + String(result.status));
  }

  function capture(command, args, options = {}) {
    return spawn(command, args, { encoding: 'utf8', ...options });
  }

  function launchctl(args, { allowFailure = false } = {}) {
    const result = capture('/bin/launchctl', args);
    if (!allowFailure && result.status !== 0) {
      throw new Error((result.stderr || result.stdout || 'launchctl failed').trim());
    }
    return result;
  }

  const runtime = createMacRuntime({ dataHome, root, nodePath, env, run });

  function plistRead(key, bundle) {
    const result = capture('/usr/libexec/PlistBuddy', ['-c', 'Print :' + key, path.join(bundle, 'Contents', 'Info.plist')]);
    return result.status === 0 ? String(result.stdout || '').trim() : null;
  }

  function plistSet(bundle, key, value, type = 'string') {
    const infoPlist = path.join(bundle, 'Contents', 'Info.plist');
    const set = capture('/usr/libexec/PlistBuddy', ['-c', 'Set :' + key + ' ' + value, infoPlist]);
    if (set.status === 0) return;
    const add = capture('/usr/libexec/PlistBuddy', ['-c', 'Add :' + key + ' ' + type + ' ' + value, infoPlist]);
    if (add.status !== 0) throw new Error((add.stderr || set.stderr || 'Unable to update Electron Info.plist').trim());
  }

  function signingIdentifier(bundle) {
    // codesign -d writes its report to stderr.
    const result = capture('/usr/bin/codesign', ['-dv', bundle]);
    if (result.status !== 0) return null;
    const match = /^Identifier=(.+)$/m.exec(String(result.stderr || '') + '\n' + String(result.stdout || ''));
    return match ? match[1].trim() : null;
  }

  function isElectronPrepared(bundle = electronApp) {
    return plistRead('CFBundleIdentifier', bundle) === DESKTOP_BUNDLE_ID
      && plistRead('CFBundleName', bundle) === BUNDLE_NAME
      && plistRead('CFBundleDisplayName', bundle) === BUNDLE_NAME
      && plistRead('LSUIElement', bundle) === 'true'
      && signingIdentifier(bundle) === DESKTOP_BUNDLE_ID;
  }

  function signElectron(bundle) {
    let failure = null;
    // File Provider (iCloud Desktop/Documents) can put the attributes back
    // right after they are cleared, so a second attempt is worth one retry
    // and no more.
    for (let attempt = 0; attempt < 2; attempt++) {
      capture('/usr/bin/xattr', ['-cr', bundle]);
      const result = capture('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle]);
      if (result.error) throw result.error;
      if (result.status === 0) return;
      failure = String(result.stderr || result.stdout || '').trim();
      if (!XATTR_REFUSAL.test(failure)) break;
    }
    if (XATTR_REFUSAL.test(failure)) {
      throw new Error(
        '无法给 Electron 签名：文件上的扩展属性清除后又被加回。数据目录 ' + dataHome
        + ' 很可能位于 iCloud 同步的「桌面」或「文稿」文件夹中。'
        + '请取消 WHALE_HOME，改用默认数据目录 ~/.codex/whale-widget 后重新安装。\n'
        + 'codesign: ' + failure,
      );
    }
    throw new Error('codesign failed for ' + bundle + (failure ? ': ' + failure : ''));
  }

  // Returns true when the bundle was changed. A bundle that is already in the
  // target state is left alone: re-signing it is the step that fails under
  // iCloud, and an unchanged bundle has nothing to re-sign.
  function prepareElectronBundle(bundle = electronApp) {
    if (isElectronPrepared(bundle)) {
      out('Electron bundle is already prepared; skipping re-sign.\n');
      return false;
    }
    plistSet(bundle, 'CFBundleIdentifier', DESKTOP_BUNDLE_ID);
    plistSet(bundle, 'CFBundleName', BUNDLE_NAME);
    plistSet(bundle, 'CFBundleDisplayName', BUNDLE_NAME);
    plistSet(bundle, 'LSUIElement', 'true', 'bool');
    signElectron(bundle);
    return true;
  }

  // Builds and signs the probe beside the live one. The running supervisor
  // keeps spawning the old binary until commitProbe() renames this into place
  // after the old service has stopped, so it never mixes an old supervisor
  // with a new probe.
  // Clang/Swift module caches record their own absolute location, so a cache
  // copied along with a moved data directory makes swiftc fail. The cache
  // remembers where it was built; one found anywhere else is discarded.
  function moduleCache() {
    const cache = path.join(nativeDir, 'swift-cache');
    const marker = path.join(cache, 'cache-path.txt');
    let recorded = null;
    try { recorded = fs.readFileSync(marker, 'utf8'); } catch { /* no marker: a legacy or fresh cache */ }
    const reused = recorded === cache;
    if (!reused) fs.rmSync(cache, { recursive: true, force: true });
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(marker, cache);
    return { cache, marker, reused };
  }

  function compileProbe(cache) {
    run('/usr/bin/xcrun', ['swiftc', '-O', '-framework', 'AppKit', '-framework', 'CoreGraphics', '-o', stagedProbePath, probeSource], {
      env: { ...env, CLANG_MODULE_CACHE_PATH: cache, SWIFT_MODULECACHE_PATH: cache },
    });
  }

  function buildProbe() {
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.rmSync(stagedProbePath, { force: true });
    const { cache, marker, reused } = moduleCache();
    try {
      compileProbe(cache);
    } catch (error) {
      if (!reused) throw error;
      // A cache from this very path can still go stale (Xcode or SDK update);
      // it is only an accelerator, so rebuild it once from scratch.
      out('Swift compile failed with the existing module cache; retrying with a fresh cache.\n');
      fs.rmSync(cache, { recursive: true, force: true });
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(marker, cache);
      compileProbe(cache);
    }
    run('/usr/bin/codesign', ['--force', '--sign', '-', stagedProbePath]);
    fs.chmodSync(stagedProbePath, 0o755);
    return stagedProbePath;
  }

  function discardStagedProbe() {
    // Best effort: the failure that got us here is the one worth reporting.
    try { fs.rmSync(stagedProbePath, { force: true }); } catch { /* leave it for the next install to overwrite */ }
  }

  function prepare() {
    try {
      runtime.prepare({ isPrepared: isElectronPrepared, prepareBundle: prepareElectronBundle });
      return buildProbe();
    } catch (error) {
      discardStagedProbe();
      runtime.discard();
      throw new Error('安装准备阶段失败，正在运行的挂件没有被停止。\n' + error.message, { cause: error });
    }
  }

  async function stopService(service) {
    if (launchctl(['print', service], { allowFailure: true }).status !== 0) return;
    launchctl(['bootout', service]);
    for (let attempt = 0; attempt < 30 && launchctl(['print', service], { allowFailure: true }).status === 0; attempt++) await sleep(200);
    if (launchctl(['print', service], { allowFailure: true }).status === 0) throw new Error('Previous LaunchAgent did not stop; installation cancelled with backup retained');
  }

  function commitProbe(staged) {
    fs.renameSync(staged, probePath);
  }

  function clearSavedState() {
    const stale = path.join(home, 'Library', 'Saved Application State', DESKTOP_BUNDLE_ID + '.savedState');
    try { fs.rmSync(stale, { recursive: true, force: true }); } catch { /* stale window state is cosmetic */ }
  }

  function xml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&apos;');
  }

  function writeLaunchAgent() {
    fs.mkdirSync(launchAgents, { recursive: true });
    fs.mkdirSync(dataHome, { recursive: true });
    const program = [nodePath, supervisorPath, '--data-dir', dataHome, '--plugin-root', root];
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(LABEL)}</string>
  <key>ProgramArguments</key>
  <array>${program.map(value => `<string>${xml(value)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${xml(path.join(dataHome, 'macos-launchagent.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(dataHome, 'macos-launchagent-error.log'))}</string>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, plist);
  }

  function writeConfig(receipt) {
    const config = {
      platform: 'darwin',
      enabled: true,
      mode: receipt.previous?.mode === 'standalone' ? 'standalone' : 'follow-codex',
      revision: 'macos-v0.3',
      installId,
      label: LABEL,
      pluginRoot: root,
      nodePath,
      electronPath,
      probePath,
      launchAgentPath: plistPath,
      bundleId: env.WHALE_CODEX_BUNDLE_ID || 'com.openai.codex',
    };
    fs.writeFileSync(path.join(dataHome, 'follow-config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(dataHome, 'follow-install.json'), JSON.stringify({
      ...config,
      installedAt: new Date().toISOString(),
    }, null, 2));
    for (const name of ['pause-until-host-exit.json', 'supervisor-state.json']) {
      try { fs.unlinkSync(path.join(dataHome, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  async function reloadLaunchAgent() {
    const service = domain + '/' + LABEL;
    const loaded = () => launchctl(['print', service], { allowFailure: true }).status === 0;
    if (loaded()) {
      const bootout = launchctl(['bootout', service], { allowFailure: true });
      if (bootout.status !== 0 && loaded()) {
        throw new Error((bootout.stderr || bootout.stdout || 'launchctl bootout failed').trim());
      }
      for (let attempt = 0; attempt < 25 && loaded(); attempt++) await sleep(200);
      if (loaded()) throw new Error('The previous LaunchAgent did not stop; refusing to report a successful install.');
    }
    launchctl(['enable', service]);
    if (!loaded()) {
      const bootstrap = launchctl(['bootstrap', domain, plistPath], { allowFailure: true });
      if (bootstrap.status !== 0) {
        throw new Error((bootstrap.stderr || bootstrap.stdout || 'launchctl bootstrap failed').trim());
      }
    }
    launchctl(['kickstart', service]);
  }

  async function waitForSupervisor() {
    for (let attempt = 0; attempt < 30; attempt++) {
      let state = null;
      try { state = JSON.parse(fs.readFileSync(path.join(dataHome, 'supervisor-state.json'), 'utf8')); } catch { /* not written yet, or mid-write */ }
      const heartbeatAt = Date.parse(state?.heartbeatAt || '');
      if (state?.installId === installId && isAlive(Number(state?.pid)) && Number.isFinite(heartbeatAt) && Date.now() - heartbeatAt < 5000 && state.platform === 'darwin') return;
      await sleep(200);
    }
    throw new Error('LaunchAgent was installed, but the supervisor did not report ready. See macos-launchagent-error.log.');
  }

  async function install() {
    const staged = prepare();
    let receipt;
    try { receipt = backupMacInstall({ dataDir: dataHome, pluginRoot: root, plistPath, installId }); }
    catch (error) { runtime.discard(); discardStagedProbe(); throw error; }
    out('Rollback receipt: ' + path.join(receipt.backupDir, 'receipt.json') + '\n');
    // Stop the managed old service before replacing its probe or operational files.
    try {
      await stopService(domain + '/' + (receipt.previous?.label || LABEL));
    } catch (error) {
      discardStagedProbe();
      runtime.discard();
      throw error;
    }
    try { runtime.commit(receipt, () => saveMacReceipt(dataHome, receipt)); }
    catch (error) { runtime.discard(); discardStagedProbe(); throw error; }
    commitProbe(staged);
    clearSavedState();
    writeLaunchAgent();
    writeConfig(receipt);
    await reloadLaunchAgent();
    await waitForSupervisor();
    out('macOS desktop component and automatic following are installed.\n');
    out('Open the Codex desktop app; the whale will appear when a Codex window is available.\n');
  }

  return {
    paths: { plistPath, probePath, stagedProbePath, electronApp, electronPath, infoPlist },
    isElectronPrepared,
    prepareElectronBundle,
    prepare,
    install,
  };
}
