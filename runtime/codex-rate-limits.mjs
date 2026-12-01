import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { VERSION } from './paths.mjs';

const WINDOW_LABELS = new Map([[300, '5 小时'], [10080, '周']]);

export function windowLabel(minutes) {
  const known = WINDOW_LABELS.get(minutes);
  if (known) return known;
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  if (minutes % 10080 === 0) return (minutes / 10080) + ' 周';
  if (minutes % 1440 === 0) return (minutes / 1440) + ' 天';
  if (minutes % 60 === 0) return (minutes / 60) + ' 小时';
  return minutes + ' 分钟';
}

export function quotaFromAppServer(response, observedAt = Date.now()) {
  const limits = response?.rateLimitsByLimitId?.codex || response?.rateLimits;
  const windows = [];
  for (const slot of ['primary', 'secondary']) {
    const item = limits?.[slot];
    const minutes = item?.windowDurationMins;
    const label = windowLabel(minutes);
    if (!label || typeof item.usedPercent !== 'number' ||
        !Number.isFinite(item.usedPercent) || item.usedPercent < 0 || item.usedPercent > 100) continue;
    const reset = typeof item.resetsAt === 'number' && Number.isFinite(item.resetsAt)
      ? (item.resetsAt < 1e12 ? item.resetsAt * 1000 : item.resetsAt) : null;
    windows.push({ label, windowDurationMins: minutes,
      usedPercent: item.usedPercent, remainingPercent: 100 - item.usedPercent,
      resetsAt: reset, observedAt, stale: reset === null || reset <= observedAt });
  }
  return windows;
}

let cachedExecutable;

// 缓存的路径在 Codex 升级删掉旧版本目录后会失效；启动报 ENOENT 时清掉它，
// 下一次重新定位，而不是一直用坏路径直到挂件重启。
function forgetCodexExecutable(target) {
  if (cachedExecutable !== undefined && cachedExecutable === target) cachedExecutable = undefined;
}

export function findCodexExecutable(env = process.env) {
  if (env === process.env && cachedExecutable !== undefined) return cachedExecutable;
  const found = locateCodex(env);
  if (env === process.env) cachedExecutable = found;
  return found;
}

function locateCodex(env) {
  const candidates = [];
  const add = value => { if (value && !candidates.includes(value)) candidates.push(value); };
  add(env.CODEX_CLI_PATH);
  const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  if (process.platform === 'darwin') {
    const executableFile = candidate => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return fs.statSync(candidate).isFile();
      } catch { return false; }
    };
    for (const directory of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(directory, 'codex');
      if (executableFile(candidate)) return candidate;
    }
    for (const applications of [path.join(os.homedir(), 'Applications'), '/Applications']) {
      for (const relative of [
        ['Codex.app', 'Contents', 'Resources', 'codex'],
        ['ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'],
      ]) {
        const candidate = path.join(applications, ...relative);
        if (executableFile(candidate)) return candidate;
      }
    }
  }
  if (process.platform === 'win32') {
    const bin = path.join(local, 'OpenAI', 'Codex', 'bin');
    try {
      const dirs = fs.readdirSync(bin, { withFileTypes: true }).filter(entry => entry.isDirectory());
      dirs.sort((a, b) => fs.statSync(path.join(bin, b.name)).mtimeMs - fs.statSync(path.join(bin, a.name)).mtimeMs);
      for (const entry of dirs) add(path.join(bin, entry.name, 'codex.exe'));
    } catch {}
    add(path.join(local, 'Programs', 'codex', 'codex.exe'));
    add(path.join(local, 'Programs', 'Codex', 'codex.exe'));
    add(path.join(env.ProgramFiles || 'C:\\Program Files', 'Codex', 'codex.exe'));
    add(path.join(roaming, 'npm', 'codex.cmd'));
  }
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
  }
  if (process.platform !== 'win32') return 'codex';
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of ['codex.exe', 'codex.cmd', 'codex.bat']) {
      const candidate = path.join(dir, name);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
    }
  }
  return null;
}

// A .cmd/.bat shim has to run through the command processor; spawning it
// directly fails with ENOENT even though the file exists.
export function codexSpawnArgs(executable, args) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable)) {
    return { executable: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', executable, ...args] };
  }
  return { executable, args };
}

// 每次启动 app-server，默认开启插件目录预取的 Codex 版本都会分页下载整份
// 可发现插件目录（实测单次启动约 30 MB）。额度查询用不到它，所以两条启动
// 路径都在子命令前用顶层 -c 关掉。已移除该开关的新版本会忽略这个覆盖值。
export const QUOTA_CONFIG_OVERRIDES = Object.freeze(['-c', 'features.plugin_discovery_prefetch=false']);
export function quotaLaunchArgs(args) { return [...QUOTA_CONFIG_OVERRIDES, ...args]; }

// codex-cli 0.120.0 起 `app-server --stdio` 被移除，换成了 `--listen stdio://`
// （stdio 本身就是默认值）。旧写法会让 CLI 直接报 unexpected argument 并以
// 退出码 2 结束，表现为额度永远读不出来。这里按顺序尝试各写法，命中就记住，
// 避免每次刷新都先白起一次进程。一次性查询和常驻连接共用这一份协商缓存；
// 缓存命中但参数再次被拒（例如 codex 就地升级）时重新协商。
const APP_SERVER_ARG_FORMS = [
  ['app-server', '--listen', 'stdio://'],
  ['app-server', '--stdio'],
];
// executable -> { working: 已验证可用的写法下标, rejected: 已被拒绝的下标 }
const workingArgs = new Map();

function argsIndex(args) {
  return APP_SERVER_ARG_FORMS.findIndex(form => form === args || form.join(' ') === args.join(' '));
}

export function appServerArgsOrder(executable) {
  const state = workingArgs.get(executable);
  const all = APP_SERVER_ARG_FORMS.map((_, index) => index);
  const candidates = state == null ? all
    : (state.working == null ? all : [state.working, ...all.filter(index => index !== state.working)]);
  const remaining = candidates.filter(index => !(state?.rejected ?? []).includes(index));
  // 全部被拒（例如换了旧版本来回切换）时从默认顺序重来，保证有界可恢复。
  return remaining.length ? remaining : all;
}

export function noteAppServerArgsRejected(executable, args) {
  const index = argsIndex(args);
  if (index < 0) return;
  const state = workingArgs.get(executable) || { working: null, rejected: [] };
  if (!state.rejected.includes(index)) state.rejected.push(index);
  if (state.working === index) state.working = null;
  workingArgs.set(executable, state);
}

export function noteAppServerArgsWorking(executable, args) {
  const index = argsIndex(args);
  if (index < 0) return;
  const state = workingArgs.get(executable) || { working: null, rejected: [] };
  state.working = index;
  state.rejected = state.rejected.filter(candidate => candidate !== index);
  workingArgs.set(executable, state);
}

// 只有「CLI 拒绝了参数」才值得换写法重试。没登录、网络不通这类真实失败
// 重试只会白等一个完整超时，所以按 stderr 特征精确区分。stderr 只在这里
// 做内部判定，不向界面或日志透出原始内容。
export function looksLikeArgsRejected(stderr) {
  return /unexpected argument|unrecognized (?:option|argument)|unknown option|invalid value .* for/i.test(String(stderr || ''));
}

// 仅供测试：清掉「哪种写法可用」的缓存。
export function resetCodexRateLimitsArgsCache() { workingArgs.clear(); }

function readRateLimitsOnce({ codexHome, executable, timeoutMs, spawnImpl, signal }, args) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Codex 额度查询已取消'));
    let stderr = '';
    const launch = codexSpawnArgs(executable, quotaLaunchArgs(args));
    const child = spawnImpl(launch.executable, launch.args, {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env,
    });
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk; });
    }
    let settled = false, buffer = '';
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      child.stdin.destroy();
      child.kill();
      if (error) {
        if (looksLikeArgsRejected(stderr)) { noteAppServerArgsRejected(executable, args); error.argsRejected = true; }
        reject(error);
      } else { noteAppServerArgsWorking(executable, args); resolve(value); }
    };
    const send = message => { if (!settled && child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
    const onAbort = () => finish(new Error('Codex 额度查询已取消'));
    const timeout = setTimeout(() => finish(new Error('Codex 额度查询超时')), timeoutMs);
    timeout.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', error => finish(error));
    child.stdin.on('error', error => finish(error));
    child.once('close', () => {
      const rejected = looksLikeArgsRejected(stderr);
      finish(new Error(rejected ? 'Codex 额度查询参数不被当前版本支持' : 'Codex 额度查询已结束'));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 2 * 1024 * 1024) return finish(new Error('Codex 额度响应过大'));
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.method !== undefined) continue;
        if (message.id === 1) {
          if (message.error) return finish(new Error('Codex 初始化失败'));
          send({ method: 'initialized', params: {} });
          send({ id: 2, method: 'account/rateLimits/read', params: {} });
        } else if (message.id === 2) {
          if (message.error || !message.result) return finish(new Error('Codex 额度不可用'));
          return finish(null, { windows: quotaFromAppServer(message.result), observedAt: Date.now(),
            planType: message.result.rateLimitsByLimitId?.codex?.planType || message.result.rateLimits?.planType || null });
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: {
      name: 'codex_whale_widget', title: 'Codex Whale Widget', version: VERSION,
    } } });
  });
}

export async function readCodexRateLimits({ codexHome, executable = findCodexExecutable(), timeoutMs = 6000, spawnImpl = spawn, signal } = {}) {
  const resolved = { codexHome, executable, timeoutMs, spawnImpl, signal };
  let lastError;
  for (const args of appServerArgsOrder(executable).map(index => APP_SERVER_ARG_FORMS[index])) {
    try {
      return await readRateLimitsOnce(resolved, args);
    } catch (error) {
      if (signal?.aborted) throw error;
      // 参数被拒才换下一种写法；其它失败原样抛出，避免白等一个完整超时。
      if (!error?.argsRejected) throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error('Codex 额度不可用');
}

// One bounded, private stdio connection per widget. No credentials or raw RPC
// errors leave the reader.
//
// Starting an app server is the expensive step (process start, login,
// startup network traffic), so the connection is only replaced when the
// process or its pipes are actually broken:
// - an RPC error reply (e.g. -32603 from the quota backend) fails that read
//   and keeps the process; the retry goes over the same connection;
// - a single RPC timeout fails that read and keeps the process; only
//   CONSECUTIVE_TIMEOUT_LIMIT timeouts in a row recycle it;
// - after a connection dies unhealthily, the next launch waits a backoff
//   that grows with each failure, so a flaky network cannot turn into a
//   restart loop. Idle shutdown, reset() and aborts are not failures.
// - a read the user asked for (clicking the character, the refresh button)
//   may launch during the backoff once USER_RELAUNCH_MIN_MS have passed since
//   the last launch. Automatic reads never do, so they cannot form a loop.
// With the plugin prefetch disabled a launch costs about 135 KB, so the
// backoff is a second line of defence and stays short.
export const CONSECUTIVE_TIMEOUT_LIMIT = 3;
export const RESTART_BACKOFF_BASE_MS = 15000;
export const RESTART_BACKOFF_MAX_MS = 5 * 60000;
export const USER_RELAUNCH_MIN_MS = 15000;
const STDOUT_LINE_LIMIT = 2 * 1024 * 1024;

export function createCodexRateLimitsClient({ codexHome, executable, timeoutMs = 5000,
  startupTimeoutMs = 20000, idleMs = 90000, spawnImpl = spawn, clock = Date.now } = {}) {
  let connection = null, nextId = 1, idleTimer = null, closed = false;
  let failureStreak = 0, restartNotBefore = 0, lastLaunchAt = -Infinity;
  const error = (code, extra = {}) => Object.assign(new Error('Codex 额度查询暂不可用'), { code, ...extra });
  // A connection that dies on its own (crash, broken pipe, startup timeout,
  // repeated timeouts) delays the next launch. Healthy shutdowns do not.
  function noteUnhealthy() {
    failureStreak = Math.min(failureStreak + 1, 16);
    const delay = Math.min(RESTART_BACKOFF_MAX_MS, RESTART_BACKOFF_BASE_MS * 2 ** (failureStreak - 1));
    restartNotBefore = clock() + delay;
  }
  function destroy(own, reason = error('UNAVAILABLE', { transport: true }), { unhealthy = false } = {}) {
    if (!own || own.dead) return;
    own.dead = true;
    if (connection === own) connection = null;
    if (unhealthy) noteUnhealthy();
    for (const job of own.jobs.values()) job.reject(reason);
    own.jobs.clear();
    own.child.stdin.destroy();
    own.child.kill();
  }
  function rpc(own, method, params, signal, limitMs = timeoutMs) {
    return new Promise((resolve, reject) => {
      if (own.dead || signal?.aborted) return reject(error('ABORTED'));
      const id = nextId++;
      const finish = (failure, value) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        own.jobs.delete(id); failure ? reject(failure) : resolve(value);
      };
      // An abort belongs to the caller (account switch, shutdown); the process
      // itself is healthy, so it is recycled without a restart backoff.
      const abort = () => destroy(own, error('ABORTED'));
      const timer = setTimeout(() => {
        if (method === 'initialize') return destroy(own, error('TIMEOUT', { transport: true }), { unhealthy: true });
        own.timeouts++;
        if (own.timeouts >= CONSECUTIVE_TIMEOUT_LIMIT) return destroy(own, error('TIMEOUT', { transport: true }), { unhealthy: true });
        // A late reply for this id is ignored once the job is gone.
        finish(error('TIMEOUT'));
      }, limitMs);
      timer.unref?.();
      signal?.addEventListener('abort', abort, { once: true });
      own.jobs.set(id, { resolve: value => finish(null, value), reject: failure => finish(failure) });
      try { own.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }
      catch { destroy(own, undefined, { unhealthy: true }); }
    });
  }
  function connect(signal, { user = false } = {}) {
    if (connection) return connection;
    const now = clock();
    if (now < restartNotBefore && !(user && now - lastLaunchAt >= USER_RELAUNCH_MIN_MS)) throw error('BACKOFF');
    lastLaunchAt = now;
    const target = executable === '' ? null : (executable || findCodexExecutable());
    const args = APP_SERVER_ARG_FORMS[appServerArgsOrder(target)[0]];
    const launch = codexSpawnArgs(target, quotaLaunchArgs(args));
    const child = spawnImpl(launch.executable, launch.args, {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env,
    });
    let stderr = '';
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk; });
    }
    const own = { child, jobs: new Map(), dead: false, ready: null, timeouts: 0 };
    connection = own;
    let buffer = '', skipping = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (own.dead) return;
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        // The tail of an oversized line is dropped, not parsed as a message.
        if (skipping) { skipping = false; continue; }
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.method !== undefined) continue;
        const job = own.jobs.get(message.id);
        if (!job) continue;
        own.timeouts = 0;
        if (message.error) {
          const authError = message.error.code === 401 || /unauthori[sz]ed|not authenticated|not logged in|requires.*login|authentication.*required|401\b/i.test(message.error.message || '');
          job.reject(error(authError ? 'AUTH_REQUIRED' : 'UNAVAILABLE'));
        } else if (message.result == null) job.reject(error('UNAVAILABLE'));
        else job.resolve(message.result);
      }
      // A notification larger than any quota reply is skipped instead of
      // killing the process, which would only restart it into the same output.
      if (buffer.length > STDOUT_LINE_LIMIT) { buffer = ''; skipping = true; }
    });
    child.once('error', failure => {
      if (failure?.code === 'ENOENT') forgetCodexExecutable(target);
      destroy(own, undefined, { unhealthy: true });
    });
    child.once('close', () => {
      // 参数被当前版本拒绝时登记，下一次连接换用下一种写法；其余失败不碰缓存。
      // 被拒的进程立刻退出、不联网，换写法重连不需要等退避。
      const rejected = !own.dead && looksLikeArgsRejected(stderr);
      if (rejected) noteAppServerArgsRejected(target, args);
      destroy(own, error('UNAVAILABLE', { transport: true, argsRejected: rejected }), { unhealthy: !rejected });
    });
    child.stdin.on('error', () => destroy(own, undefined, { unhealthy: true }));
    own.ready = rpc(own, 'initialize', { clientInfo: {
      name: 'codex_whale_widget', title: 'Codex Whale Widget', version: VERSION,
    } }, signal, Math.max(timeoutMs, startupTimeoutMs)).then(() => {
      if (own.dead) throw error('UNAVAILABLE', { transport: true });
      noteAppServerArgsWorking(target, args);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
    }, failure => {
      // A process that never finished its handshake cannot serve any read;
      // keeping it would pin every later read to the same rejected promise.
      // Already torn down (abort, crash, startup timeout): destroy() decided.
      if (own.dead) throw failure;
      const aborted = failure?.code === 'ABORTED';
      const reason = aborted ? failure : error(failure?.code === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'UNAVAILABLE', { transport: true });
      destroy(own, reason, { unhealthy: !aborted });
      throw reason;
    });
    // Without a listener a failed handshake would surface as an unhandled
    // rejection when no read is waiting on it.
    own.ready.catch(() => {});
    return own;
  }
  async function read({ signal, user = false } = {}) {
    clearTimeout(idleTimer);
    if (executable === '' || (!executable && !findCodexExecutable())) throw error('CODEX_NOT_FOUND', '未找到 Codex 可执行文件，请确认 Codex 已安装或设置 CODEX_CLI_PATH');
    for (let attempt = 0; attempt < 2; attempt++) {
      if (closed || signal?.aborted) throw error('ABORTED');
      try {
        const own = connect(signal, { user }); await own.ready;
        const result = await rpc(own, 'account/rateLimits/read', {}, signal);
        if (closed || own.dead || signal?.aborted) throw error('ABORTED');
        failureStreak = 0; restartNotBefore = 0;
        const observedAt = clock();
        return { windows: quotaFromAppServer(result, observedAt), observedAt,
          planType: result.rateLimitsByLimitId?.codex?.planType || result.rateLimits?.planType || null };
      } catch (failure) {
        if (closed || signal?.aborted || ['AUTH_REQUIRED', 'ABORTED', 'BACKOFF'].includes(failure.code) || attempt === 1) throw failure;
        // A broken process is only replaced right away to try the next
        // accepted arg form; any other dead connection waits for the backoff,
        // which the next connect() enforces.
        if (failure.transport && !failure.argsRejected) throw failure;
      } finally {
        clearTimeout(idleTimer);
        if (!closed && connection) {
          const current = connection;
          idleTimer = setTimeout(() => { if (!current.jobs.size) destroy(current, error('ABORTED')); }, idleMs);
          idleTimer.unref?.();
        }
      }
    }
  }
  return { read, reset() { clearTimeout(idleTimer); destroy(connection, error('ABORTED')); },
    close() { closed = true; clearTimeout(idleTimer); destroy(connection, error('ABORTED')); } };
}
