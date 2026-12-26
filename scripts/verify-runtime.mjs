import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bridgeRequest } from '../runtime/bridge.mjs';
import { VERSION, ROOT, DATA_HOME, readJson } from '../runtime/paths.mjs';

const expectedBuild = readJson(path.join(ROOT, '.codex-plugin/plugin.json'), {}).version;

export function isReady(status) {
  return !!expectedBuild && status?.ok === true && status.version === VERSION &&
    status.buildVersion === expectedBuild && (status.rendererReady ?? status.ready) === true;
}

function waitingForHost(dataDir) {
  // A stale idle heartbeat must never conceal a failed live renderer or an
  // upgrade that is still running the previous build.
  if (!expectedBuild || fs.existsSync(path.join(dataDir, 'runtime.json'))) return false;
  try {
    const read = name => readJson(path.join(dataDir, name + '.json'), {});
    const follow = read('follow-state');
    const age = Date.now() - Date.parse(follow.at);
    if (!(age >= 0 && age < 10000) || follow.reason !== 'waiting-for-host' ||
        follow.childPid !== null || follow.state?.hostAlive !== false ||
        follow.state.mode !== 'follow-codex' || follow.buildVersion !== expectedBuild) return false;
    const config = read('follow-config');
    if (config.enabled !== true || config.mode !== 'follow-codex' || !config.pluginRoot ||
        path.relative(ROOT, config.pluginRoot) !== '' || !config.electronPath || !fs.statSync(config.electronPath).isFile() ||
        read('pause-until-host-exit').pauseAll) return false;
    const owner = read('supervisor-state');
    if (!owner.pluginRoot || path.relative(ROOT, owner.pluginRoot) !== '' ||
        !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || follow.supervisorPid !== owner.pid ||
        !(Date.parse(owner.startedAt) <= Date.parse(follow.at))) return false;
    process.kill(owner.pid, 0); // Existence check only, no signal is sent.
    return true;
  } catch { return false; } // A file can be replaced while we read it.
}

export async function verifyRuntime({ dataDir = DATA_HOME, allowIdle = false, timeoutMs = 30000, intervalMs = 500 } = {}) {
  // Include slow IPC attempts in the cold-start budget.
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      const status = await bridgeRequest('/api/status', {
        dataDir, timeoutMs: Math.max(1, Math.min(1500, Math.ceil(deadline - performance.now()))),
      });
      if (isReady(status)) return 'ready';
    } catch {
      if (allowIdle && waitingForHost(dataDir)) return 'idle';
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(intervalMs, remaining));
  } while (performance.now() < deadline);
  return null;
}

if (import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const result = await verifyRuntime({ allowIdle: process.argv.includes('--allow-idle') });
  if (result === 'ready') process.stdout.write('Desktop runtime is reachable and version matches.\n');
  else if (result === 'idle') process.stdout.write('No Codex window: matching supervisor is waiting for the host.\n');
  else {
    process.stderr.write('Desktop runtime is not ready or its build does not match. If the widget was paused, explicitly open it before retrying. Installation is not yet verified; keep the rollback receipt.\n');
    process.exitCode = 1;
  }
}
