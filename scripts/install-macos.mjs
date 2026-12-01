import fs from 'node:fs';
import { createMacInstaller } from './macos-installer.mjs';
import { DATA_HOME, ROOT } from '../runtime/paths.mjs';

if (process.platform !== 'darwin') {
  process.stderr.write('This installer is only for macOS.\n');
  process.exit(1);
}

const homebrewNode = ['/opt/homebrew/bin/node', '/usr/local/bin/node'].find(file => fs.existsSync(file));

try {
  await createMacInstaller({ dataHome: DATA_HOME, root: ROOT, nodePath: homebrewNode || process.execPath }).install();
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exit(1);
}
