import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { restoreMacRuntime } from './macos-runtime.mjs';

export async function rollbackMacInstall({ dataHome, receiptFile = path.join(dataHome, 'macos-rollback-receipt.json'), uid = process.getuid(), spawn = spawnSync,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), out = text => process.stdout.write(text) }) {
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  if (receipt.version !== 1 || !path.isAbsolute(receipt.backupDir)) throw new Error('Invalid rollback receipt');
  const configFile = path.join(dataHome, 'follow-config.json');
  let current = {};
  // A damaged current config cannot prevent recovery from the receipt.
  try { current = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
  const domain = 'gui/' + uid;
  const run = (args, allowFailure = false) => {
    const result = spawn('/bin/launchctl', args, { encoding: 'utf8' });
    if (!allowFailure && result.status !== 0) throw new Error(result.stderr || 'launchctl failed');
    return result;
  };
  const service = domain + '/' + (current.label || 'com.api-balance-whale.codex');
  if (run(['print', service], true).status === 0) {
    run(['bootout', service]);
    for (let i = 0; i < 30 && run(['print', service], true).status === 0; i++) await sleep(200);
    if (run(['print', service], true).status === 0) throw new Error('Current LaunchAgent did not stop');
  }
  restoreMacRuntime(receipt, dataHome);
  if (!receipt.hadInstall) {
    fs.writeFileSync(configFile, JSON.stringify({ ...current, enabled: false }, null, 2));
    run(['disable', service]);
    out('No previous installation: automatic following disabled. All settings and usage records retained.\n');
    return;
  }
  const previous = receipt.previous;
  if (previous?.pluginRoot && !fs.existsSync(previous.pluginRoot) && receipt.sourceBackup && fs.existsSync(receipt.sourceBackup)) fs.cpSync(receipt.sourceBackup, previous.pluginRoot, { recursive: true, errorOnExist: true, force: false });
  if (!previous?.pluginRoot || !fs.existsSync(path.join(previous.pluginRoot, 'desktop', 'macos', 'supervisor.mjs'))) throw new Error('Previous code directory is missing. Restore previous-plugin from the backup to the original pluginRoot before retrying.');
  for (const name of ['follow-config.json', 'follow-install.json', 'pause-until-host-exit.json']) {
    const backup = path.join(receipt.backupDir, name), target = path.join(dataHome, name);
    if (fs.existsSync(backup)) fs.copyFileSync(backup, target); else if (fs.existsSync(target)) fs.unlinkSync(target);
  }
  const probe = path.join(receipt.backupDir, 'window-probe');
  if (previous.probePath && fs.existsSync(probe)) { fs.copyFileSync(probe, previous.probePath); fs.chmodSync(previous.probePath, 0o755); }
  const plist = path.join(receipt.backupDir, 'LaunchAgent.plist');
  if (!fs.existsSync(plist)) throw new Error('Previous LaunchAgent backup is missing');
  fs.copyFileSync(plist, receipt.plistPath);
  if (previous.enabled !== false) {
    const oldService = domain + '/' + previous.label;
    run(['enable', oldService]); run(['bootstrap', domain, receipt.plistPath]); run(['kickstart', oldService]);
  }
  out('Previous operational configuration restored. Latest balance history, token records, settings and custom assets retained.\n');
}
