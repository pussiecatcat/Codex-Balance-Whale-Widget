import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createCodexRateLimitsClient, resetCodexRateLimitsArgsCache, QUOTA_CONFIG_OVERRIDES, RESTART_BACKOFF_BASE_MS, RESTART_BACKOFF_MAX_MS, USER_RELAUNCH_MIN_MS } from '../runtime/codex-rate-limits.mjs';
import { statusView } from '../desktop/ui/shared/status-tones.js';
import { createInsightsService } from '../runtime/insights.mjs';

const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const result = used => ({ rateLimits: { planType: 'plus', primary: { usedPercent: used, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 3600 } } });
function fakeProcess(responder = () => ({ result: result(20) })) {
  const children = [], sent = [];
  const spawnImpl = () => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.killed = false;
    child.stdin = new Writable({ write(chunk, encoding, callback) {
      const message = JSON.parse(String(chunk)); sent.push(message);
      queueMicrotask(() => {
        const reply = message.method === 'initialize' ? { result: {} } :
          message.method === 'account/rateLimits/read' ? responder(message, children.length) : null;
        if (reply && !child.killed) child.stdout.write(JSON.stringify({ id: message.id, ...reply }) + '\n');
      }); callback();
    } });
    child.kill = () => { child.killed = true; child.emit('close'); };
    children.push(child); return child;
  };
  return { spawnImpl, children, sent };
}
test('quota reader reuses one initialized connection and closes it on shutdown', async () => {
  const fake = fakeProcess(); const client = createCodexRateLimitsClient({ ...fake, executable: 'fixture' });
  try {
    assert.equal((await client.read()).windows[0].remainingPercent, 80);
    await client.read();
    assert.equal(fake.children.length, 1);
    assert.equal(fake.sent.filter(x => x.method === 'initialize').length, 1);
    assert.equal(fake.sent.filter(x => x.method === 'account/rateLimits/read').length, 2);
  } finally { client.close(); }
  assert.ok(fake.children.every(x => x.killed));
  await assert.rejects(client.read(), { code: 'ABORTED' });
});
test('server-initiated requests with a colliding id are not mistaken for replies', async () => {
  let spawned = 0;
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.killed = false;
  child.stdin = new Writable({ write(chunk, encoding, callback) {
    const message = JSON.parse(String(chunk));
    queueMicrotask(() => {
      if (message.method === 'initialize') child.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\n');
      else if (message.method === 'account/rateLimits/read') {
        // The app server may send its own request with the same id; it must be
        // ignored rather than rejecting the pending read.
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, method: 'item/started', params: {} }) + '\n');
        child.stdout.write(JSON.stringify({ id: message.id, result: result(30) }) + '\n');
      }
    }); callback();
  } });
  child.kill = () => { child.killed = true; child.emit('close'); };
  const client = createCodexRateLimitsClient({ spawnImpl: () => { spawned++; return child; }, executable: 'fixture' });
  try {
    assert.equal((await client.read()).windows[0].usedPercent, 30);
    assert.equal(spawned, 1);
  } finally { client.close(); }
});
test('an RPC error reply retries over the same process instead of restarting it; authentication failure does not retry', async () => {
  const fake = fakeProcess(message => message.id === 2 ? { error: { code: -32603, message: 'temporary outage' } } : { result: result(21) });
  const client = createCodexRateLimitsClient({ ...fake, executable: 'fixture' });
  try {
    assert.equal((await client.read()).windows[0].usedPercent, 21);
    assert.equal(fake.children.length, 1, 'an error reply must not kill and relaunch the app server');
    assert.equal(fake.children[0].killed, false);
    assert.equal(fake.sent.filter(x => x.method === 'initialize').length, 1);
  } finally { client.close(); }
  const bad = fakeProcess(() => ({ error: { code: 401, message: 'Unauthorized secret must not leak' } }));
  const denied = createCodexRateLimitsClient({ ...bad, executable: 'fixture' });
  try {
    await assert.rejects(denied.read(), error => error.code === 'AUTH_REQUIRED' && !error.message.includes('secret'));
    assert.equal(bad.children.length, 1);
  } finally { denied.close(); }
});
test('repeated RPC error replies never relaunch the app server', async () => {
  const fake = fakeProcess(() => ({ error: { code: -32603, message: 'still failing' } }));
  const client = createCodexRateLimitsClient({ ...fake, executable: 'fixture' });
  try {
    for (let i = 0; i < 10; i++) await assert.rejects(client.read(), { code: 'UNAVAILABLE' });
    assert.equal(fake.children.length, 1);
    assert.equal(fake.sent.filter(x => x.method === 'initialize').length, 1);
  } finally { client.close(); }
});
test('single RPC timeouts keep the process; only consecutive timeouts recycle it', async () => {
  let answer = false;
  const fake = fakeProcess(() => answer ? { result: result(44) } : null), keepAlive = setInterval(() => {}, 100);
  let now = 1_000_000;
  const client = createCodexRateLimitsClient({ ...fake, executable: 'fixture', timeoutMs: 15, clock: () => now });
  try {
    // One read = two attempts on the same connection: two timeouts, no restart.
    await assert.rejects(client.read(), { code: 'TIMEOUT' });
    assert.equal(fake.children.length, 1); assert.equal(fake.children[0].killed, false);
    // A reply resets the streak, so a slow network does not accumulate toward a restart.
    answer = true;
    assert.equal((await client.read()).windows[0].usedPercent, 44);
    answer = false;
    await assert.rejects(client.read(), { code: 'TIMEOUT' });
    assert.equal(fake.children[0].killed, false, 'two timeouts after a reply are below the limit');
    // The third consecutive timeout recycles the process and starts the backoff.
    await assert.rejects(client.read(), { code: 'TIMEOUT' });
    assert.equal(fake.children[0].killed, true);
    await assert.rejects(client.read(), { code: 'BACKOFF' });
    assert.equal(fake.children.length, 1, 'no relaunch during the backoff');
    now += RESTART_BACKOFF_BASE_MS;
    answer = true;
    assert.equal((await client.read()).windows[0].usedPercent, 44);
    assert.equal(fake.children.length, 2);
  } finally { clearInterval(keepAlive); client.close(); }
  assert.ok(fake.children.every(x => x.killed));
});
test('a startup timeout or crash cannot leave an orphan or loop into relaunches', async () => {
  const fake = fakeProcess(() => null), keepAlive = setInterval(() => {}, 100);
  let now = 1_000_000;
  const silent = { ...fake, spawnImpl: (...args) => { const child = fake.spawnImpl(...args); child.stdin = new Writable({ write(_c, _e, cb) { cb(); } }); return child; } };
  const client = createCodexRateLimitsClient({ ...silent, executable: 'fixture', timeoutMs: 15, startupTimeoutMs: 15, clock: () => now });
  try {
    await assert.rejects(client.read(), { code: 'TIMEOUT' });
    assert.equal(fake.children.length, 1, 'a dead process is not relaunched within the same read');
    assert.ok(fake.children.every(x => x.killed));
    // Backoff doubles with each unhealthy connection.
    for (const wait of [RESTART_BACKOFF_BASE_MS, RESTART_BACKOFF_BASE_MS * 2]) {
      await assert.rejects(client.read(), { code: 'BACKOFF' });
      now += wait - 1;
      await assert.rejects(client.read(), { code: 'BACKOFF' });
      now += 1;
      await assert.rejects(client.read(), { code: 'TIMEOUT' });
    }
    assert.equal(fake.children.length, 3);
    assert.ok(fake.children.every(x => x.killed));
  } finally { clearInterval(keepAlive); client.close(); }
});
function silentProcess() {
  const fake = fakeProcess(() => null);
  return { ...fake, spawnImpl: (...args) => { const child = fake.spawnImpl(...args); child.stdin = new Writable({ write(_c, _e, cb) { cb(); } }); return child; } };
}
test('the restart backoff starts at 15 seconds, doubles, and is capped at 5 minutes', async () => {
  assert.equal(RESTART_BACKOFF_BASE_MS, 15000);
  assert.equal(RESTART_BACKOFF_MAX_MS, 5 * 60000);
  const fake = silentProcess(), keepAlive = setInterval(() => {}, 100);
  let now = 1_000_000;
  const client = createCodexRateLimitsClient({ ...fake, executable: 'fixture', timeoutMs: 5, startupTimeoutMs: 5, clock: () => now });
  try {
    await assert.rejects(client.read(), { code: 'TIMEOUT' });
    for (const wait of [15000, 30000, 60000, 120000, 240000, 300000, 300000]) {
      now += wait - 1;
      await assert.rejects(client.read(), { code: 'BACKOFF' }, 'still waiting at ' + (wait - 1) + ' ms');
      now += 1;
      await assert.rejects(client.read(), { code: 'TIMEOUT' }, 'relaunched after ' + wait + ' ms');
    }
    assert.equal(fake.children.length, 8);
    assert.ok(fake.children.every(x => x.killed));
  } finally { clearInterval(keepAlive); client.close(); }
});
test('a read the user asked for may relaunch during the backoff, automatic reads may not', async () => {
  let answer = false;
  const fake = fakeProcess(() => answer ? { result: result(55) } : null), keepAlive = setInterval(() => {}, 100);
  let now = 1_000_000;
  const client = createCodexRateLimitsClient({ ...fake, executable: 'fixture', timeoutMs: 5, clock: () => now });
  // Two reads = three consecutive timeouts on one process: it is recycled.
  const killProcess = async () => {
    await assert.rejects(client.read(), { code: 'TIMEOUT' });
    await assert.rejects(client.read(), { code: 'TIMEOUT' });
  };
  try {
    await killProcess();                       // streak 1: 15 s backoff
    now += 15000;
    await killProcess();                       // streak 2: 30 s backoff from this launch
    assert.equal(fake.children.length, 2);
    answer = true;
    now += USER_RELAUNCH_MIN_MS - 1;
    await assert.rejects(client.read({ user: true }), { code: 'BACKOFF' }, 'even a click waits 15 s after a launch');
    now += 1;
    await assert.rejects(client.read(), { code: 'BACKOFF' }, 'an automatic read waits out the 30 s backoff');
    assert.equal(fake.children.length, 2);
    assert.equal((await client.read({ user: true })).windows[0].usedPercent, 55, 'a click relaunches right away');
    assert.equal(fake.children.length, 3);
  } finally { clearInterval(keepAlive); client.close(); }
});
test('cancellation recycles the process without a restart backoff', async () => {
  const fake = fakeProcess(() => null), keepAlive = setInterval(() => {}, 100);
  const client = createCodexRateLimitsClient({ ...fake, executable: 'fixture', timeoutMs: 10000 });
  try {
    const abort = new AbortController(), reading = client.read({ signal: abort.signal });
    await tick(); abort.abort(); await assert.rejects(reading, { code: 'ABORTED' });
    assert.ok(fake.children.every(x => x.killed));
    const second = new AbortController(), again = client.read({ signal: second.signal });
    await tick();
    assert.equal(fake.children.length, 2, 'an aborted read is not a failure and does not delay the next launch');
    second.abort(); await assert.rejects(again, { code: 'ABORTED' });
  } finally { clearInterval(keepAlive); client.close(); }
});
test('an oversized output line is skipped without killing the process', async () => {
  const fake = fakeProcess(), client = createCodexRateLimitsClient({ ...fake, executable: 'fixture' });
  try {
    await client.read();
    // The oversized line arrives without its newline first, then its tail.
    fake.children[0].stdout.write('{"method":"plugin/list","params":{"blob":"' + 'x'.repeat(3 * 1024 * 1024));
    await tick();
    fake.children[0].stdout.write('"}}\n');
    await tick();
    assert.equal(fake.children[0].killed, false);
    assert.equal((await client.read()).windows[0].usedPercent, 20);
    assert.equal(fake.children.length, 1);
  } finally { client.close(); }
});
function argsFakeProcess(name, { rejectForms = [], serveForms = [] } = {}) {
  const attempts = [], sent = [];
  const spawnImpl = (executable, launched) => {
    // Every launch carries the prefetch override ahead of the subcommand; the
    // negotiation itself is about the subcommand form after it.
    assert.deepEqual(launched.slice(0, QUOTA_CONFIG_OVERRIDES.length), [...QUOTA_CONFIG_OVERRIDES]);
    const args = launched.slice(QUOTA_CONFIG_OVERRIDES.length);
    attempts.push(args);
    const rejected = rejectForms.some(form => form.join(' ') === args.join(' '));
    const served = serveForms.some(form => form.join(' ') === args.join(' '));
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.killed = false;
    child.stdin = new Writable({ write(chunk, encoding, callback) {
      const message = JSON.parse(String(chunk)); sent.push({ args, message });
      queueMicrotask(() => {
        if (rejected) {
          child.stderr.write("error: unexpected argument '" + args[1] + "' found\n");
          child.emit('close', 2);
        }
        if (!rejected && served && !child.killed) {
          if (message.method === 'initialize') child.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\n');
          if (message.method === 'account/rateLimits/read') child.stdout.write(JSON.stringify({ id: message.id, result: result(33) }) + '\n');
        }
      }); callback();
    } });
    child.kill = () => { child.killed = true; child.emit('close'); };
    return child;
  };
  return { spawnImpl, attempts, sent, executable: name };
}
test('the reused client negotiates app-server args on the same bounded retry path', async () => {
  resetCodexRateLimitsArgsCache();
  const fake = argsFakeProcess('client-legacy-codex', { rejectForms: [['app-server', '--listen', 'stdio://']], serveForms: [['app-server', '--stdio']] });
  const client = createCodexRateLimitsClient(fake);
  try {
    assert.equal((await client.read()).windows[0].usedPercent, 33);
    assert.deepEqual(fake.attempts[0], ['app-server', '--listen', 'stdio://']);
    assert.deepEqual(fake.attempts[1], ['app-server', '--stdio'], '参数被拒后应换写法重连');
  } finally { client.close(); }
  resetCodexRateLimitsArgsCache();
});
test('a working arg form is cached for the client and renegotiated when rejected again', async () => {
  resetCodexRateLimitsArgsCache();
  const ok = argsFakeProcess('client-cache-codex', { serveForms: [['app-server', '--listen', 'stdio://']] });
  const first = createCodexRateLimitsClient(ok);
  try { await first.read(); } finally { first.close(); }
  assert.deepEqual(ok.attempts, [['app-server', '--listen', 'stdio://']]);
  // 缓存命中：新客户端直接用可用写法，不再先白试被拒写法。
  const second = createCodexRateLimitsClient(ok);
  try { await second.read(); } finally { second.close(); }
  assert.deepEqual(ok.attempts, [['app-server', '--listen', 'stdio://'], ['app-server', '--listen', 'stdio://']]);
  // 就地升级后参数被拒：重新协商到旧写法。
  const upgraded = argsFakeProcess('client-cache-codex', { rejectForms: [['app-server', '--listen', 'stdio://']], serveForms: [['app-server', '--stdio']] });
  const third = createCodexRateLimitsClient(upgraded);
  try { assert.equal((await third.read()).windows[0].usedPercent, 33); }
  finally { third.close(); }
  assert.deepEqual(upgraded.attempts[0], ['app-server', '--listen', 'stdio://']);
  assert.deepEqual(upgraded.attempts[1], ['app-server', '--stdio']);
  resetCodexRateLimitsArgsCache();
});
async function serviceFixture(t, options = {}) {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'whale-quota-reliable-'));
  const auth = account => fs.writeFile(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: account, access_token: account } }));
  await auth('first');
  let now = Date.now();
  const config = { codexHome, resolve: () => ({ accountId: 'fixture', id: 'openai', key: null,
    baseUrl: 'https://api.openai.com/v1', setting: { monitorSessions: true } }) };
  const value = used => ({ observedAt: now, planType: 'plus', windows: [{ observedAt: now, windowDurationMins: 300, usedPercent: used, resetsAt: now + 3600000 }] });
  const service = createInsightsService(config, { clock: () => now, collectLocal: async () => ({}), ...options });
  t.after(async () => { service.close(); await fs.rm(codexHome, { recursive: true, force: true }); });
  return { service, value, auth, codexHome, config, advance: ms => { now += ms; } };
}
test('failed refresh preserves successful quota and its original observation time; next success recovers', async t => {
  let fail = false, calls = 0, fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => { calls++; if (fail) throw Error('offline'); return fixture.value(calls); } });
  const first = (await fixture.service.getQuota()).subscription;
  fail = true; fixture.advance(1000);
  const stale = (await fixture.service.getQuota({ force: true })).subscription;
  assert.equal(stale.windows[0].usedPercent, first.windows[0].usedPercent);
  assert.equal(stale.observedAt, first.observedAt); assert.equal(stale.status, 'stale');
  await fixture.service.getQuota(); assert.equal(calls, 2, 'failed reads have a short cooldown');
  fixture.advance(3001); fail = false;
  const recovered = (await fixture.service.getQuota()).subscription;
  assert.equal(recovered.status, 'ready'); assert.equal(recovered.windows[0].usedPercent, 3);
});
test('quota fast path never waits for history scans and concurrent opens coalesce', async t => {
  const history = defer(), query = defer(); let calls = 0, scans = 0, fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => { calls++; await query.promise; return fixture.value(30); },
    collectLocal: () => { scans++; return history.promise; } });
  let complete = false;
  const full = fixture.service.get().then(x => { complete = true; return x; });
  const fast = fixture.service.getQuota(); query.resolve();
  assert.equal((await fast).subscription.windows[0].usedPercent, 30);
  assert.equal(complete, false); assert.equal(calls, 1); assert.equal(scans, 1);
  history.resolve({ tokens: { total: 17 } });
  assert.equal((await full).tokens.total, 17);
});
test('forced request behind normal read runs once after it; concurrent force callers share the result', async t => {
  const gate = defer(); let calls = 0, fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => { const n = ++calls; if (n === 1) await gate.promise; return fixture.value(n); } });
  const first = fixture.service.getQuota(), force1 = fixture.service.getQuota({ force: true }), force2 = fixture.service.getQuota({ force: true });
  gate.resolve(); await first;
  assert.equal((await force1).subscription.windows[0].usedPercent, 2);
  assert.equal((await force2).subscription.windows[0].usedPercent, 2); assert.equal(calls, 2);
});
test('a user refresh reaches the reader and is not swallowed by an automatic read in flight', async t => {
  const gate = defer(), seen = []; let fixture;
  fixture = await serviceFixture(t, { readRateLimits: async options => { seen.push(!!options.user); if (seen.length === 1) await gate.promise; return fixture.value(seen.length); } });
  const automatic = fixture.service.getQuota({ force: true });
  const clicked = fixture.service.getQuota({ user: true });
  gate.resolve(); await automatic;
  assert.equal((await clicked).subscription.windows[0].usedPercent, 2);
  assert.deepEqual(seen, [false, true]);
});
test('account change or logout cannot display a previous account or accept a late result', async t => {
  const gate = defer(); let calls = 0, fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => { calls++; if (calls === 2) await gate.promise; return fixture.value(11); } });
  await fixture.service.getQuota(); const late = fixture.service.getQuota({ force: true });
  await fixture.auth('second'); gate.resolve();
  assert.equal((await late).subscription.available, false);
  await fs.writeFile(path.join(fixture.codexHome, 'auth.json'), '{}');
  const loggedOut = (await fixture.service.getQuota({ force: true })).subscription;
  assert.equal(loggedOut.available, false); assert.equal(loggedOut.status, 'unauthenticated'); assert.equal(calls, 2);
});
test('explicit authentication errors clear cached quota; authoritative empty windows are not hidden by last-good data', async t => {
  let mode = 'ok', fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => {
    if (mode === 'auth') throw Object.assign(Error('private'), { code: 'AUTH_REQUIRED' });
    return mode === 'empty' ? { windows: [], observedAt: Date.now() } : fixture.value(20);
  } });
  await fixture.service.getQuota(); mode = 'auth';
  assert.equal((await fixture.service.getQuota({ force: true })).subscription.available, false);
  mode = 'ok'; await fixture.service.getQuota({ force: true }); mode = 'empty';
  assert.equal((await fixture.service.getQuota({ force: true })).subscription.available, false);
});

import { createQuotaRuntime } from '../desktop/ui/services/quota.js';
function frontend() {
  let now = Date.now(), response = { ok: true, subscription: { available: true, status: 'ready', source: 'codex-app-server', observedAt: now,
    windows: [{ windowDurationMins: 300, usedPercent: 20, resetsAt: now + 3600000 }] } }, failing = false;
  const listeners = {}, intervals = new Map(), timeouts = new Map(), requests = []; let timerId = 0;
  const win = { addEventListener: (name, fn) => { listeners[name] = fn; } };
  const api = createQuotaRuntime({ window: win, now: () => now,
    setInterval: (fn, ms) => { intervals.set(++timerId, { fn, ms }); return timerId; }, clearInterval: id => intervals.delete(id),
    setTimeout: (fn, ms) => { timeouts.set(++timerId, { fn, ms }); return timerId; }, clearTimeout: id => timeouts.delete(id),
    requestJson: async url => { requests.push(url); if (failing) throw Error('offline'); return url.startsWith('/api/pricing') ? {} : structuredClone(response); },
    statusView,
  });
  return { api, requests, listeners, intervals, timeouts,
    advance: ms => { now += ms; }, fail: flag => { failing = flag; }, setResponse: data => { response = data; } };
}
test('frontend prewarms while closed, retries failures, retains marked data, and clears on logout', async () => {
  const ui = frontend(); ui.api.setSubscriptionMode('subscription'); await tick();
  assert.ok(ui.requests.includes('/api/quota?refresh=1'));
  ui.advance(31000); for (const timer of ui.intervals.values()) timer.fn(); await tick();
  assert.equal(ui.requests.filter(url => url.startsWith('/api/quota')).length, 2, 'closed bubbles still prefetch');
  ui.fail(true); await ui.api.refresh(true);
  assert.match(ui.api.text({ windowDurationMins: 300 }), /80\.0%.*（待同步）/);
  ui.fail(false); ui.advance(3001); for (const timer of ui.intervals.values()) timer.fn(); await tick();
  assert.doesNotMatch(ui.api.text({ windowDurationMins: 300 }), /（待同步）/);
  ui.setResponse({ ok: true, subscription: { available: false, windows: [], status: 'unauthenticated' } });
  await ui.api.refresh(true); assert.doesNotMatch(ui.api.text({ windowDurationMins: 300 }), /80/);
  ui.listeners.pagehide(); assert.equal(ui.intervals.size, 0); assert.equal(ui.timeouts.size, 0);
});
test('opening the bubble asks for a user refresh; automatic refreshes do not', async () => {
  const ui = frontend(); ui.api.setSubscriptionMode('subscription'); await tick();
  assert.ok(ui.requests.includes('/api/quota?refresh=1'));
  assert.ok(!ui.requests.includes('/api/quota?refresh=user'));
  await ui.api.refresh(true, { user: true });
  assert.equal(ui.requests.filter(url => url === '/api/quota?refresh=user').length, 1);
  ui.api.settled();
  for (const timer of [...ui.timeouts.values()]) timer.fn(); await tick();
  assert.equal(ui.requests.filter(url => url === '/api/quota?refresh=user').length, 1, 'post-turn refreshes are automatic');
});
test('stale quota across the reset boundary stays explicitly historical, never becomes a fabricated refill', async () => {
  const ui = frontend(); await ui.api.refresh(true); ui.advance(3600001);
  const text = ui.api.text({ windowDurationMins: 300 });
  assert.match(text, /80\.0%.*等待额度更新.*（待同步）/); assert.doesNotMatch(text, /100\.0%/);
});
test('ChatGPT login is decided by auth.json, not an environment API key or provider selection', async t => {
  let calls = 0, fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => { calls++; return fixture.value(18); } });
  const resolved = fixture.config.resolve;
  fixture.config.resolve = () => ({ ...resolved(), key: 'sk-environment-canary', id: 'openai' });
  const withKey = (await fixture.service.getQuota()).subscription;
  assert.equal(withKey.status, 'ready');
  assert.equal(withKey.windows[0].usedPercent, 18);
  assert.equal(calls, 1);

  fixture.config.resolve = () => ({ ...resolved(), key: '', id: 'custom' });
  const custom = (await fixture.service.getQuota({ force: true })).subscription;
  assert.equal(custom.status, 'ready');
  assert.equal(custom.windows[0].usedPercent, 18);
});
test('API-key-only and logged-out auth never query the subscription quota', async t => {
  let calls = 0, fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => { calls++; return fixture.value(1); } });
  await fs.writeFile(path.join(fixture.codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' }));
  const apiKey = (await fixture.service.getQuota({ force: true })).subscription;
  assert.equal(apiKey.status, 'unauthenticated');
  assert.equal(apiKey.available, false);
  await fs.writeFile(path.join(fixture.codexHome, 'auth.json'), '{}');
  const loggedOut = (await fixture.service.getQuota({ force: true })).subscription;
  assert.equal(loggedOut.status, 'unauthenticated');
  assert.equal(calls, 0);
});
test('subscription quota survives an invalid API provider configuration', async t => {
  let fixture;
  fixture = await serviceFixture(t, { readRateLimits: async () => fixture.value(20) });
  fixture.config.resolve = () => { throw new Error('bad provider'); };
  fixture.config.identityContext = () => ({ accountId: 'b'.repeat(24), model: '', baseUrl: '',
    setting: { monitorSessions: true, currency: 'USD', models: {} }, degraded: true });
  const subscription = (await fixture.service.getQuota()).subscription;
  assert.equal(subscription.status, 'ready');
  assert.equal(subscription.windows[0].usedPercent, 20);
});
test('a missing Codex executable surfaces an actionable quota reason', async t => {
  const fixture = await serviceFixture(t, { readRateLimits: async () => { throw Object.assign(new Error('missing'), { code: 'CODEX_NOT_FOUND' }); } });
  const subscription = (await fixture.service.getQuota()).subscription;
  assert.equal(subscription.status, 'error');
  assert.match(subscription.reason, /CODEX_CLI_PATH/);
});
