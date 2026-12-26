import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WhaleService } from '../runtime/service.mjs';
import { SoundSettingsService } from '../runtime/sound-settings.mjs';
import { createUiState } from '../desktop/ui/services/ui-state.js';
const require = createRequire(import.meta.url);
const { SettingsStore, createSoundSettingsDomains } = require('../desktop/settings-store.cjs');
const { UiStateStore } = require('../desktop/ui-state-store.cjs');
const { registerIpcHandlers } = require('../desktop/ipc-handlers.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-settings-fix-'));
  const config = { dataDir: directory, resolve: () => ({ dashboardUrl: 'https://example.invalid', accountId: 'fixture', setting: {} }) };
  const whale = new WhaleService({ config, provider: {} });
  fs.writeFileSync(path.join(directory, '.dshw-size.json'), JSON.stringify({ scale: 2.4, vol: 0.42, sound: true }));
  const service = new SoundSettingsService({ dataDir: directory, whale });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { service, store: new SettingsStore({ domains: createSoundSettingsDomains(service) }) };
}

test('settings adapters await real service reads and support consecutive saves with a baseline', async t => {
  const { store, service } = fixture(t);
  const first = await store.read(['size', 'usage']);
  assert.equal(first.size.scale, 2.4);
  assert.equal(first.size.vol, 0.42);
  const saved = await store.save({ domain: 'size', changes: { scale: 1.9 }, base: first.size });
  assert.equal(saved.ok, true);
  assert.equal((await store.save({ domain: 'size', changes: { scale: 2.1 }, base: saved.values })).ok, true);
  assert.equal((await service.load()).size.scale, 2.1);
  assert.equal((await service.load()).size.vol, 0.42);
});

test('concurrent settings writes preserve distinct fields and reject a stale same-field baseline', async t => {
  const { store } = fixture(t);
  const { size: base } = await store.read('size');
  const results = await Promise.all([
    store.save({ domain: 'size', changes: { scale: 1.9 }, base }),
    store.save({ domain: 'size', changes: { vol: 0.6 }, base }),
    store.save({ domain: 'size', changes: { scale: 1.2 }, base }),
  ]);
  assert.deepEqual(results.map(r => r.ok), [true, true, false]);
  assert.equal((await store.read('size')).size.scale, 1.9);
  assert.equal((await store.read('size')).size.vol, 0.6);
});

function ipcFixture(hostExtra = {}) {
  const handlers = new Map();
  const contents = { isDestroyed: () => false, mainFrame: {} };
  const settings = { isDestroyed: () => false, webContents: contents };
  const widget = { isDestroyed: () => false, webContents: { isDestroyed: () => false } };
  const sent = [];
  const host = { windows: () => ({ widget, settings }), window: () => widget, quitting: () => false,
    show() {}, sendCommand: (command, payload) => { sent.push({ command, payload }); return true; }, ...hostExtra };
  registerIpcHandlers({ ipcMain: { on() {}, handle: (name, fn) => handlers.set(name, fn) }, host });
  return { handlers, sent, event: { sender: contents, senderFrame: contents.mainFrame } };
}

test('settings editor IPC preserves the object payload expected by the renderer', async () => {
  const { handlers, sent, event } = ipcFixture();
  for (const editor of ['role', 'snap', 'bubble', 'reminder', 'workshop', 'sound', 'api']) {
    await handlers.get('whale-command')(event, 'open-editor', { editor });
    assert.equal(sent.at(-1).payload.editor, editor);
  }
});

test('settings IPC awaits reads and converts asynchronous save failures into explicit failure', async () => {
  const { handlers, event } = ipcFixture({ settingsStore: () => ({
    read: async () => ({ size: { scale: 2.4 } }),
    save: async () => { throw new Error('fixture write failed'); },
  }) });
  const read = await handlers.get('whale-settings-read')(event, { domains: ['size'] });
  assert.equal(read.values.size.scale, 2.4);
  assert.deepEqual(await handlers.get('whale-settings-write')(event, {}), { ok: false, error: 'fixture write failed' });
});

test('an in-flight widget patch cannot undo newer settings and unrelated edits survive', async t => {
  const state = Object.create(UiStateStore.prototype);
  const initial = { 'dshw-bubble-shape': 'ellipse', 'dshw-pos': 'old' };
  Object.assign(state, { value: { ...initial }, encoded: JSON.stringify(initial), dirty: false, timer: null });
  t.after(() => clearTimeout(state.timer));
  const local = { ...initial };
  Object.defineProperties(local, {
    getItem: { value: key => Object.hasOwn(local, key) ? local[key] : null },
    setItem: { value: (key, value) => { local[key] = String(value); } },
    removeItem: { value: key => { delete local[key]; } },
  });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const uiState = createUiState({ storage: local,
    bridge: { storage: { ...initial }, save: async patch => { await gate; return state.applyPatch(patch); } },
    setTimeout: fn => fn(), clearTimeout() {} });
  local['dshw-bubble-shape'] = 'round'; local['dshw-pos'] = 'dragged';
  const saving = uiState.flush();
  state.setKeys({ 'dshw-bubble-shape': 'newer' });
  release(); await saving;
  assert.equal(state.get()['dshw-bubble-shape'], 'newer');
  assert.equal(state.get()['dshw-pos'], 'dragged');
  assert.equal(local['dshw-bubble-shape'], 'newer');
  assert.equal(state.applyPatch(initial).ok, false, 'raw full snapshots are refused');
  uiState.remove('dshw-pos');
  await uiState.flush();
  assert.equal(Object.hasOwn(state.get(), 'dshw-pos'), false);
});



test('completion reminder updates both files in the existing sound transaction', async t => {
  const { store, service } = fixture(t);
  const initial = await store.read('completion');
  assert.equal((await store.save({ domain: 'completion', changes: { turnCostOn: false, on: false }, base: initial.completion })).ok, true);
  const off = await service.load();
  assert.equal(off.size.turnCostOn, false);
  assert.equal(off.usage.taskEnd.on, false);
  assert.equal(off.size.vol, .42);
  const current = await store.read('completion');
  assert.equal((await store.save({ domain: 'completion', changes: { turnCostOn: true, on: true }, base: current.completion })).ok, true);
  const on = await service.load();
  assert.equal(on.size.turnCostOn, true);
  assert.equal(on.usage.taskEnd.on, true);
});

test('the five full-settings reminders persist independently and notify the underlying setting domains', async t => {
  const { store, service } = fixture(t);
  const notices = [];
  store.onChange = change => notices.push(change);
  const { reminder: base } = await store.read('reminder');
  const expected = {};
  for (const kind of ['turnCost', 'alert', 'budget', 'question', 'approval']) {
    const lines = [{ type: 'text', text: 'saved-' + kind }];
    expected[kind] = lines;
    const value = { ...base[kind], lines };
    if (kind === 'turnCost') Object.assign(value, { on: false, ttlSec: 8 });
    if (kind === 'alert') Object.assign(value, { below: 0, autoClose: false, ttlSec: 0 });
    if (kind === 'budget') Object.assign(value, { amount: 75, on: true, autoClose: true, ttlSec: 15 });
    const result = await store.save({ domain: 'reminder', changes: { [kind]: value }, base });
    assert.equal(result.ok, true);
    assert.deepEqual(result.values[kind].lines, lines);
  }
  const { size, usage } = await service.load();
  assert.equal(size.turnCostOn, false);
  assert.equal(size.turnCostCloseMs, 8000);
  assert.equal(size.scale, 2.4);
  assert.equal(size.vol, 0.42);
  assert.equal(usage.budget.amount, 75);
  assert.equal(usage.alert.below, 0);
  assert.equal(usage.alert.ttlSec, 0);
  assert.equal(usage.events.question.soundOn, false);
  assert.equal(usage.events.approval.bubbleOn, true);
  for (const [kind, lines] of Object.entries(expected)) {
    assert.deepEqual((usage[kind] || usage.events[kind]).lines, lines);
  }
  assert.equal(notices.filter(n => n.domain === 'usage').length, 5);
  assert.deepEqual(notices.find(n => n.domain === 'size').keys.sort(), ['turnCostCloseMs', 'turnCostOn']);
});

test('a stale or failed reminder save leaves content, settings and notifications intact', async t => {
  const { store, service } = fixture(t);
  const { reminder: base } = await store.read('reminder');
  const changes = { turnCost: { ...base.turnCost, lines: [{ type: 'text', text: 'changed' }], ttlSec: 13 } };
  await store.save({ domain: 'usage', changes: { budget: { ...base.budget, amount: 24 } } });
  const stale = await store.save({ domain: 'reminder', base, changes: { budget: base.budget } });
  assert.equal(stale.ok, false);
  assert.equal(stale.conflicts[0].key, 'budget');
  const before = await service.load();
  const notices = [];
  store.onChange = change => notices.push(change);
  service.failpoint = stage => { if (stage === 'after-size') throw new Error('disk full'); };
  await assert.rejects(store.save({ domain: 'reminder', changes, base }), /已保留/);
  assert.deepEqual(await service.load(), before);
  assert.equal(notices.length, 0);
  service.failpoint = null;
  assert.equal((await store.save({ domain: 'reminder', changes, base })).ok, true);
  assert.equal((await service.load()).usage.budget.amount, 24);
});
