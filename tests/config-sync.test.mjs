import test from 'node:test';
import assert from 'node:assert/strict';
import { createConfigSync, savedAnchor } from '../desktop/ui/features/widget/config-sync.js';
import { mirrorSizeSettings } from '../desktop/ui/features/widget/settings-mirror.js';

function fixture(requestJson, settingsClient = null, sizeSettings = { scale: 1.5 }) {
  const state = { balance: null, left: 150, top: 100 };
  const notices = [], errors = [], stored = new Map();
  const root = {};
  const sync = createConfigSync({ requestJson, settingsUrl: '/settings', balanceUrl: '/balance',
    root, uiState: { set: (key, value) => stored.set(key, value), getJSON: () => null }, settingsClient, getState: () => state,
    getAccountView: () => ({ mode: 'api' }), setNativeCurrency() {}, onBalance: value => notices.push(value),
    checkAlerts() {}, requireSaved: value => assert.equal(value.ok, true), onError: error => errors.push(error),
    getSizeSettings: () => sizeSettings,
    getPosition: () => ({ state, viewport: { w: 300, h: 200 }, width: 100, height: 80, rightGap: 17 }),
  });
  return { sync, state, notices, errors, stored, root };
}

test('settings retry merges the newest snapshot and preserves unrelated values', async () => {
  const writes = []; let revision = 1;
  const f = fixture(async (url, options) => {
    if (!options) return { ok: true, schemaVersion: 1, revision, size: { color: revision }, usage: { taskEnd: { on: true } } };
    writes.push(options.body);
    if (revision++ === 1) throw Object.assign(Error('conflict'), { status: 409 });
    return { ok: true };
  });
  await f.sync.save();
  assert.deepEqual(writes.map(write => write.size), [{ color: 1, scale: 1.5 }, { color: 2, scale: 1.5 }]);
  assert.deepEqual(writes[1].usage, { taskEnd: { on: true } });
  assert.equal(f.errors.length, 0);
  assert.deepEqual(JSON.parse(f.stored.get('dshw-pos')), { v: 2, hAnchor: 'right', hDist: 33, vAnchor: 'bottom', vDist: 20 });
});

test('balance refresh coalesces requests, clears busy and keeps private provider names off the tooltip', async () => {
  let resolve, count = 0;
  const f = fixture(() => { count++; return new Promise(done => { resolve = done; }); });
  const pending = f.sync.refresh(true);
  f.sync.refresh(false);
  assert.equal(count, 1); assert.equal(f.sync.busy, true);
  resolve({ ok: true, totalBalance: 3.25, currency: 'USD', providerName: 'private fixture', balanceLabel: 'API 可用余额', todayUsage: .1 });
  await pending;
  assert.equal(f.sync.busy, false); assert.equal(f.state.status, 'ok');
  assert.equal(f.state.balance, 3.25); assert.equal(f.root.title, 'API 可用余额');
});

test('saved anchors clamp distances and account for the scrollbar gap only on the right', () => {
  assert.deepEqual(savedAnchor({ state: { left: 8, top: 4 }, viewport: { w: 200, h: 100 }, width: 20, height: 30, rightGap: 17 }),
    { v: 2, hAnchor: 'left', hDist: 8, vAnchor: 'top', vDist: 4 });
});

test('a settings-window size change mirrors every key the widget writes back', async () => {
  const live = { scale: 1.5, bubbleOn: true, scrollGapOn: false, scrollGapPx: 0, menuBtnHide: false };
  mirrorSizeSettings({ scale: 1.9, bubbleOn: false, scrollGapOn: true, scrollGapPx: 24, menuBtnHide: true }, live);
  assert.deepEqual(live, { scale: 1.9, bubbleOn: false, scrollGapOn: true, scrollGapPx: 24, menuBtnHide: true });
  const writes = [];
  const client = { write: async request => { writes.push(request); return { ok: true, values: request.changes }; } };
  const f = fixture(async () => { throw new Error('the old PUT route must not be called'); }, client, live);
  await f.sync.save();
  assert.deepEqual(writes, [{ domain: 'size', changes: live, force: true }]);
});

test('save writes the size domain through the shared settings client instead of the old route', async () => {
  const writes = [];
  const client = { write: async request => { writes.push(request); return { ok: true, values: request.changes }; } };
  const f = fixture(async () => { throw new Error('the old PUT route must not be called'); }, client);
  const result = await f.sync.save();
  assert.equal(result.ok, true);
  assert.deepEqual(writes, [{ domain: 'size', changes: { scale: 1.5 }, force: true }]);
  assert.equal(f.errors.length, 0);
});

test('a settings-window change mirrors the bubble idle close time, including 0', () => {
  assert.equal(mirrorSizeSettings({ bubbleIdleCloseMs: 15000 }, {}).bubbleIdleCloseMs, 15000);
  assert.equal(mirrorSizeSettings({ bubbleIdleCloseMs: 0 }, {}).bubbleIdleCloseMs, 0);
  assert.equal('bubbleIdleCloseMs' in mirrorSizeSettings({}, {}), false, 'an older size file keeps the live value');
  assert.equal(mirrorSizeSettings({ menuIdleCloseMs: 30000 }, {}).menuIdleCloseMs, 30000);
  assert.equal(mirrorSizeSettings({ menuIdleCloseMs: 0 }, {}).menuIdleCloseMs, 0);
  assert.equal('menuIdleCloseMs' in mirrorSizeSettings({}, {}), false);
});
