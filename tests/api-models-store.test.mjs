import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiModelsStore } from '../desktop/ui/features/widget/api-models/store.js';

test('a registry read from before deletion cannot suppress or undo the post-save refresh', async () => {
  const pending = [];
  const store = createApiModelsStore({
    request: url => new Promise(resolve => { assert.equal(url, '/api/models'); pending.push(resolve); }),
  });
  const old = store.load(true);
  const sameRead = store.load(true);
  assert.equal(pending.length, 1, 'concurrent reads share the same request');
  store.invalidate();
  const next = store.load(true);
  assert.equal(pending.length, 2, 'a mutation starts a new read even when an old read is still running');
  pending[1]({ templates: [], models: [] });
  await next;
  pending[0]({ templates: [], models: [{ id: 'removed' }] });
  for (const read of [old, sameRead]) assert.deepEqual((await read).models, []);
  assert.equal(store.modelOf('removed'), null);
  assert.equal(store.text({ type: 'balance', apiModelId: 'removed' }), 'API 模型未配置');
  assert.deepEqual((await store.load()).models, []);
  assert.equal(pending.length, 2);
});

test('a stale completion cannot clear the active request or expose the old list during a save', async () => {
  const pending = [];
  const store = createApiModelsStore({
    request: () => new Promise(resolve => pending.push(resolve)),
  });
  const old = store.load(true);
  store.invalidate();
  const saved = store.load(true);
  pending[0]({ templates: [], models: [{ id: 'obsolete' }] });
  await new Promise(resolve => setImmediate(resolve));
  const concurrent = store.load(true);
  assert.equal(pending.length, 2);
  assert.equal(store.modelOf('obsolete'), null);
  pending[1]({ templates: [], models: [{ id: 'saved' }] });
  for (const job of [old, saved, concurrent]) assert.equal((await job).models[0].id, 'saved');
});

test('a late balance from before an edit cannot overwrite a fresh balance or cause a false alert', async () => {
  const pending = [], alerts = [];
  const store = createApiModelsStore({
    request: url => url === '/api/models'
      ? Promise.resolve({ models: [{ id: 'same', name: 'Edited', currency: 'USD', alerts: { balanceBelow: 5 } }] })
      : new Promise(resolve => pending.push(resolve)),
    onAlert: event => alerts.push(event),
  });
  await store.load();
  const old = store.refreshValue('same');
  store.dropValue('same');
  store.invalidate();
  await store.load(true);
  const fresh = store.refreshValue('same', true);
  pending[1]({ balance: 24 });
  await fresh;
  pending[0]({ balance: 1 });
  await old;
  assert.deepEqual(alerts, [], 'no notification from a superseded request');
  assert.equal((await store.refreshValue('same')).balance, 24);
  assert.equal(pending.length, 2);
  const low = store.refreshValue('same', true);
  pending[2]({ balance: 2 });
  await low;
  assert.equal(alerts.length, 1, 'a current low balance is still reported');
});

test('a failed request cannot repopulate a dropped model or discard another model’s response', async () => {
  const pending = [];
  const store = createApiModelsStore({
    request: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });
  const removed = store.refreshValue('removed');
  const kept = store.refreshValue('kept');
  store.dropValue('removed');
  pending[0].reject(new Error('obsolete failure'));
  pending[1].resolve({ balance: 16 });
  await Promise.all([removed, kept]);
  const retried = store.refreshValue('removed');
  assert.equal(pending.length, 3, 'a stale error must not satisfy the next read');
  pending[2].resolve({ balance: 8 });
  assert.equal((await retried).balance, 8);
  assert.equal((await store.refreshValue('kept')).balance, 16);
  assert.equal(pending.length, 3, 'cache eviction is per model');
});

test('a force refresh supersedes an in-flight balance, and ordinary readers share the new result', async () => {
  const pending = [];
  const store = createApiModelsStore({
    request: () => new Promise(resolve => pending.push(resolve)),
  });
  const first = store.refreshValue('model');
  const second = store.refreshValue('model', true);
  pending[0]({ balance: 1 });
  await new Promise(resolve => setImmediate(resolve));
  const shared = store.refreshValue('model');
  assert.equal(pending.length, 2);
  pending[1]({ balance: 42 });
  for (const result of await Promise.all([first, second, shared])) assert.equal(result.balance, 42);
  assert.equal((await store.refreshValue('model')).balance, 42);
  assert.equal(pending.length, 2);
});
