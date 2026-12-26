import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { ROOT, DATA_HOME } from '../runtime/paths.mjs';

const output = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'whale-screen-'));
fs.mkdirSync(output, { recursive: true });
const data = fs.mkdtempSync(path.join(output, 'fixture-'));
const env = {
  ...process.env, WHALE_DESKTOP_TEST: '1', WHALE_VISIBILITY_STRESS: '1',
  WHALE_COMPOSITION_IDLE_TEST: '1', WHALE_DESKTOP_VERIFY_DIR: output,
};
delete env.ELECTRON_RUN_AS_NODE;
const started = Date.now();
const child = spawn(path.join(DATA_HOME, 'desktop-runtime/node_modules/electron/dist/electron.exe'),
  [path.join(ROOT, 'desktop/main.cjs'), '--whale-data=' + data],
  { env, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
let errors = '', timedOut = false;
child.stdout.on('data', data => {
  if (data.toString().includes('waitingForFixture')) console.log('Activate “Whale isolated visibility stress” to start passive sampling.');
});
child.stderr.on('data', data => { errors = (errors + data).slice(-2400); });
// Allow separate setup and obstruction budgets, plus startup and cleanup.
const timer = setTimeout(() => { timedOut = true; child.kill(); }, 180000);
const [code] = await once(child, 'close').finally(() => clearTimeout(timer));
const file = path.join(output, 'visibility-stress.json');
assert.ok(!timedOut, 'Screen fixture timed out. ' + errors);
assert.ok(fs.existsSync(file), 'Screen fixture exited without a report (code ' + code + '). ' + errors);
const result = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.ok(Date.parse(result.startedAt) >= started, 'Stale screen report');
assert.equal(result.ok, true, result.error || errors);
assert.equal(code, 0, errors);
assert.equal(result.composition.length, 13);
assert.equal(result.foreground.length, 3);
console.log(JSON.stringify({ ok: true, checks: result.checks, samples: result.composition.length,
  minMatch: Math.min(...result.composition.map(s => s.ratio)) }));
