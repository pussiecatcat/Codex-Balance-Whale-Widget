import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageLedger } from '../runtime/ledger.mjs';
import { WhaleService } from '../runtime/service.mjs';
import { createCoreRoutes } from '../runtime/routes/core.mjs';
import { DEFAULT_CONFIG } from '../runtime/config.mjs';

const time = Date.parse('2026-11-06T15:58:00Z');
const scope = 'a'.repeat(24) + '-USD';
const amounts = { opening: 100, last: 85, credits: 0, otherDebits: 0 };

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-reconcile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const dataDir = directory(t);
  const state = { now: time, mode: 'api', accountId: 'a'.repeat(24), setting: structuredClone(DEFAULT_CONFIG) };
  const resolve = () => ({ accountId: state.accountId, setting: structuredClone(state.setting) });
  const config = { dataDir, codexHome: dataDir, resolve, identityContext: resolve };
  const polls = [];
  const service = new WhaleService({
    config, mode: () => state.mode, clock: () => state.now,
    provider: { balance: () => new Promise(resolve => polls.push(resolve)) },
  });
  t.after(() => service.close());
  const handlers = createCoreRoutes({ whale: service }).get('/api/reconcile').handlers;
  const open = () => JSON.parse(handlers.GET().body.toString('utf8'));
  const submit = data => handlers.POST({ body: Buffer.from(JSON.stringify(data)) });
  return { service, state, polls, open, submit, config };
}

test('today correction moves the balance baseline and a stale meter cannot undo it after restart', t => {
  const dir = directory(t), ledger = new UsageLedger(dir), meterKey = 'c'.repeat(64);
  ledger.observe(scope, { totalBalance: 100, meterKey }, time);
  const sample = ledger.observe(scope, { totalBalance: 90, meterKey }, time + 1);
  const stale = fs.readFileSync(ledger.meterFile(scope));
  const saved = ledger.reconcile(scope, { ...amounts, revision: sample.revision }, time + 1);
  assert.equal(saved.amount, 15);
  fs.writeFileSync(ledger.meterFile(scope), stale);
  assert.equal(ledger.today(scope, time + 2).total, 15);
  const fresh = new UsageLedger(dir);
  assert.deepEqual(fresh.load(scope).lastObservation, { balance: 85, used: null, at: time + 1, meterKey });
  assert.equal(fresh.observe(scope, { totalBalance: 84, meterKey }, time + 2).observed, 16);
  assert.equal(fresh.observe(scope, { totalBalance: 84, meterKey }, time + 3).observed, 16);
});

test('a cumulative meter establishes a new cutoff, historical edits leave its current cutoff alone', t => {
  const ledger = new UsageLedger(directory(t));
  const sample = ledger.observe(scope, { totalBalance: 90, totalUsed: 1000 }, time);
  ledger.reconcile(scope, { ...amounts, revision: sample.revision }, time + 10);
  assert.equal(ledger.observe(scope, { totalBalance: 1, totalUsed: 1500 }, time + 5).observed, 15);
  assert.equal(ledger.observe(scope, { totalBalance: 84, totalUsed: 1006 }, time + 11).observed, 15);
  const current = ledger.observe(scope, { totalBalance: 83, totalUsed: 1007 }, time + 12);
  assert.equal(current.observed, 16);
  ledger.reconcile(scope, { ...amounts, revision: current.revision, date: '2026-11-05' }, time + 13);
  assert.deepEqual(ledger.load(scope).lastObservation, current.lastObservation);
  assert.equal(ledger.observe(scope, { totalUsed: 1008 }, time + 14).observed, 17);
});

test('reconciliation uses an opaque server draft and a frozen UTC+8 day, rejects stale or spoofed drafts', t => {
  const { service, state, open, submit } = fixture(t);
  service.ledger.observe(scope, { totalBalance: 90 }, time);
  const draft = open(), second = open();
  assert.ok(draft.editId);
  assert.equal(draft.date, '2026-11-06');
  assert.equal(draft.balance, 90);
  assert.equal(JSON.stringify(draft).includes(state.accountId), false);
  assert.equal('all' in draft, false);
  assert.equal(submit({ ...amounts, revision: draft.revision, date: draft.date }).status, 409);
  assert.equal(submit({ ...draft, ...amounts, date: '2026-11-04' }).status, 409);
  assert.equal(submit({ ...draft, ...amounts, last: -1 }).status, 400);
  assert.equal(submit({ ...draft, ...amounts }).status, 200);
  assert.equal(submit({ ...draft, ...amounts }).status, 409);
  assert.equal(submit({ ...second, ...amounts, revision: draft.revision + 1 }).status, 409);
  assert.equal(service.ledger.today(scope, time).total, 15);
});

for (const change of ['account', 'currency', 'adapter', 'mode', 'midnight', 'revision', 'expired']) {
  test('a draft cannot follow a changed ' + change, t => {
    const { service, state, open, submit } = fixture(t);
    const other = 'b'.repeat(24) + '-USD';
    service.ledger.observe(scope, { totalBalance: 90 }, time);
    service.ledger.observe(other, { totalBalance: 90 }, time);
    service.ledger.observe(state.accountId + '-CNY', { totalBalance: 90 }, time);
    if (change === 'expired') state.now -= 60 * 60000;
    const draft = open();
    if (change === 'account') state.accountId = other.slice(0, 24);
    if (change === 'currency') state.setting.currency = 'CNY';
    if (change === 'adapter') state.setting.balanceScale = 321;
    if (change === 'mode') state.mode = 'subscription';
    if (change === 'midnight') state.now += 120000;
    if (change === 'expired') state.now += 31 * 60000;
    if (change === 'revision') service.ledger.observe(scope, { totalBalance: 89 }, time + 1);
    assert.equal(submit({ ...draft, ...amounts }).status, 409);
    for (const key of [scope, other, 'a'.repeat(24) + '-CNY']) assert.equal(service.ledger.load(key).correctionLog.length, 0);
  });
}

test('a request started before correction cannot rebaseline the ledger or evict the new request', async t => {
  const { service, state, polls, open, submit, config } = fixture(t);
  const sample = totalBalance => ({ ok: true, accountId: state.accountId, currency: 'USD', totalBalance });
  const first = service.getBalance();
  polls[0](sample(90));
  await first;
  const old = service.getBalance({ force: true, context: config.resolve() });
  assert.equal(submit({ ...open(), ...amounts }).status, 200);
  const fresh = service.getBalance();
  assert.equal(polls.length, 3, 'clear the pre-correction cache and do not coalesce with a stale request');
  polls[1](sample(77));
  assert.equal((await old).stale, true);
  const joined = service.getBalance();
  assert.equal(polls.length, 3);
  polls[2](sample(84));
  assert.equal((await fresh).todayUsage, 16);
  assert.equal((await joined).todayUsage, 16);
  assert.equal((await service.getBalance()).totalBalance, 84);
  assert.equal(service.ledger.load(scope).lastObservation.balance, 84);
});

test('an invalid amount cannot consume the current draft or round sub-cent precision away', t => {
  const { open, submit, service } = fixture(t);
  const draft = open();
  for (const wrong of [
    { last: 1e-9 }, { last: ['85'] }, { opening: 80000000, credits: 80000000 },
    { opening: '80000000.00000002', last: 0 }, // Number cannot preserve these eight places.
    { opening: 80000000, credits: '0.00000002', last: 0 }, // Each field fits, their sum does not.
  ]) {
    assert.equal(submit({ ...draft, ...amounts, ...wrong }).status, 400);
    assert.equal(open().revision, draft.revision);
  }
  assert.equal(submit({ ...draft, ...amounts, opening: 1e-8, last: 0 }).status, 200);
  assert.equal(service.usageRecords().today.total, 1e-8);
});
