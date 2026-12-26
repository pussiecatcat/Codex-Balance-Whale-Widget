import { DATA_HOME } from '../runtime/paths.mjs';
import { rollbackMacInstall } from './macos-rollback.mjs';
if (process.platform !== 'darwin') throw new Error('This rollback is only for macOS');
await rollbackMacInstall({ dataHome: DATA_HOME, receiptFile: process.argv[2] });
