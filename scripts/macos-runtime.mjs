import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const macElectronApp = runtime => path.join(runtime, 'node_modules', 'electron', 'dist', 'Electron.app');
const digest = content => createHash('sha256').update(content).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// The lock identifies the whole installed dependency graph. Package version and
// dist/version additionally prevent a copied lock from blessing an old binary.
function expectedRuntime(root) {
  const source = path.join(root, 'desktop', 'electron-runtime');
  const version = json(path.join(source, 'package.json')).dependencies?.electron;
  const lockBytes = fs.readFileSync(path.join(source, 'package-lock.json'));
  const lock = JSON.parse(lockBytes);
  if (!/^\d+\.\d+\.\d+$/.test(version || '') || lock.packages?.['']?.dependencies?.electron !== version
      || lock.packages?.['node_modules/electron']?.version !== version) throw new Error('Electron runtime manifest and lock do not agree.');
  return { version, lockHash: digest(lockBytes) };
}

function matches(directory, expected) {
  try {
    return fs.statSync(path.join(macElectronApp(directory), 'Contents', 'MacOS', 'Electron')).isFile()
      && json(path.join(directory, 'node_modules', 'electron', 'package.json')).version === expected.version
      && fs.readFileSync(path.join(directory, 'node_modules', 'electron', 'dist', 'version'), 'utf8').trim().replace(/^v/, '') === expected.version
      && digest(fs.readFileSync(path.join(directory, 'package-lock.json'))) === expected.lockHash;
  } catch { return false; /* Missing or malformed runtime identity requires a replacement. */ }
}

export function createMacRuntime({ dataHome, root, nodePath, env, run }) {
  const live = path.join(dataHome, 'desktop-runtime');
  let stageHome = null;
  function discard() {
    if (stageHome) fs.rmSync(stageHome, { recursive: true, force: true });
    stageHome = null;
  }
  function prepare({ isPrepared, prepareBundle }) {
    const expected = expectedRuntime(root);
    const reusable = matches(live, expected);
    if (reusable && isPrepared(macElectronApp(live))) return;
    fs.mkdirSync(dataHome, { recursive: true });
    stageHome = fs.mkdtempSync(path.join(dataHome, 'desktop-runtime-stage-'));
    const staged = path.join(stageHome, 'desktop-runtime');
    if (reusable) {
      // Even re-signing a current bundle happens on a copy: preparation failure
      // must not modify the runtime still used by the old supervisor.
      fs.cpSync(live, staged, { recursive: true, verbatimSymlinks: true });
    } else {
      run(nodePath, [path.join(root, 'scripts', 'install-desktop.mjs')], { env: { ...env, WHALE_HOME: stageHome } });
    }
    if (!matches(staged, expected)) throw new Error('Prepared Electron runtime does not match the shipped lock and version.');
    prepareBundle(macElectronApp(staged));
    if (!isPrepared(macElectronApp(staged))) throw new Error('Prepared Electron bundle identity could not be verified.');
  }
  function commit(receipt, saveReceipt) {
    if (!stageHome) return;
    receipt.runtimeBackup = path.join(receipt.backupDir, 'desktop-runtime');
    receipt.runtimeHadPrevious = fs.existsSync(live);
    // Persist recovery locations before either rename. Old receipts omit these
    // fields and remain valid; no user settings or ledger are moved here.
    saveReceipt();
    if (receipt.runtimeHadPrevious) fs.renameSync(live, receipt.runtimeBackup);
    try { fs.renameSync(path.join(stageHome, 'desktop-runtime'), live); }
    catch (error) {
      if (receipt.runtimeHadPrevious && !fs.existsSync(live)) fs.renameSync(receipt.runtimeBackup, live);
      throw error;
    }
    discard();
  }
  return { prepare, commit, discard };
}

export function restoreMacRuntime(receipt, dataHome) {
  if (!receipt.runtimeHadPrevious || !receipt.runtimeBackup || !fs.existsSync(receipt.runtimeBackup)) return;
  const live = path.join(dataHome, 'desktop-runtime');
  if (path.resolve(receipt.runtimeBackup) !== path.resolve(receipt.backupDir, 'desktop-runtime')) throw new Error('Invalid runtime rollback location.');
  const retired = path.join(receipt.backupDir, 'runtime-before-rollback-' + randomUUID());
  const hadCurrent = fs.existsSync(live);
  if (hadCurrent) fs.renameSync(live, retired);
  try { fs.renameSync(receipt.runtimeBackup, live); }
  catch (error) {
    if (hadCurrent && !fs.existsSync(live)) fs.renameSync(retired, live);
    throw error;
  }
}
