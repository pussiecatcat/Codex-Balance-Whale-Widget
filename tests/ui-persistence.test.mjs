import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { UiStateStore } = require('../desktop/ui-state-store.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ui-persist-'));
  const file = path.join(directory, 'ui-state.json');
  fs.writeFileSync(file, JSON.stringify({ 'dshw-role': 'old' }));
  const store = new UiStateStore(file);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(async () => {
    if (store.close) await store.close().catch(() => {});
    else clearTimeout(store.timer);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { file, store };
}

// Break caught: acknowledging a memory-only patch after its atomic write failed.
test('a failed UI patch stays unacknowledged until a retry reaches disk', async t => {
  const { file, store } = fixture(t);
  fs.unlinkSync(file); fs.mkdirSync(file);
  let acknowledged = false;
  const saving = Promise.resolve(store.applyPatch({ changes: { 'dshw-role': 'new' }, base: { 'dshw-role': 'old' } }))
    .then(result => { acknowledged = result.ok; return result; });
  await setImmediate();
  assert.equal(acknowledged, false, 'memory acceptance is not a successful save');
  await store.writes.catch(() => {});
  fs.rmdirSync(file); fs.writeFileSync(file, JSON.stringify({ 'dshw-role': 'old' }));
  t.mock.timers.tick(1000);
  const saved = await saving;
  assert.equal(saved.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'dshw-role': 'new' });
});

// Break caught: a full disk turning one pending patch into a 150ms retry loop.
test('persistent UI write failures back off and close settles pending saves', async t => {
  const { file, store } = fixture(t);
  const rename = fs.promises.rename;
  let attempts = 0;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === file) { attempts++; throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' }); }
    return rename(from, to);
  });
  let settled = false;
  const saving = Promise.resolve(store.applyPatch({ changes: { 'dshw-role': 'new' }, base: { 'dshw-role': 'old' } }))
    .then(result => { settled = true; return result; });
  await setImmediate();
  assert.equal(settled, false);
  await store.writes.catch(() => {});
  assert.equal(attempts, 1);
  t.mock.timers.tick(999);
  await setImmediate();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1); await store.writes.catch(() => {});
  assert.equal(attempts, 2);
  t.mock.timers.tick(1999); await setImmediate();
  assert.equal(attempts, 2);
  t.mock.timers.tick(1); await store.writes.catch(() => {});
  assert.equal(attempts, 3);
  await assert.rejects(store.close(), error => error.code === 'ENOSPC');
  assert.deepEqual(await saving, { ok: false, code: 'UI_STATE_NOT_SAVED' });
  const closedAttempts = attempts;
  t.mock.timers.tick(60000); await setImmediate();
  assert.equal(attempts, closedAttempts, 'shutdown does not leave a retry timer');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'dshw-role': 'old' });
});

// Break caught: recovery replaying an old encoded snapshot over a later edit.
test('recovery persists the latest merged UI edits before acknowledging them', async t => {
  const { file, store } = fixture(t);
  fs.unlinkSync(file); fs.mkdirSync(file);
  let acknowledged = false;
  const first = Promise.resolve(store.applyPatch({ changes: { 'dshw-role': 'first' }, base: { 'dshw-role': 'old' } }))
    .then(result => { acknowledged = result.ok; return result; });
  await setImmediate();
  assert.equal(acknowledged, false);
  await store.writes.catch(() => {});
  store.setKeys({ 'dshw-role': 'latest', 'dshw-pos': 'moved' });
  fs.rmdirSync(file); fs.writeFileSync(file, JSON.stringify({ 'dshw-role': 'old' }));
  t.mock.timers.tick(1000);
  const result = await first;
  assert.deepEqual(result.values, { 'dshw-role': 'latest', 'dshw-pos': 'moved' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), result.values);
});
