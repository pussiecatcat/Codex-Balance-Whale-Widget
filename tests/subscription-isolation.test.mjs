import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore } from '../runtime/config.mjs';
import { WhaleService } from '../runtime/service.mjs';
import { UsageLedger } from '../runtime/ledger.mjs';
import { dayKey } from '../runtime/paths.mjs';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-identity-'));
  const codexHome = path.join(dataDir, 'profile');
  fs.mkdirSync(codexHome);
  const services = new Set();
  t.after(async () => {
    for (const service of services) await service.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const open = name => {
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { account_id: name } }));
    const config = new ConfigStore({ dataDir, codexHome, env: {} });
    const service = new WhaleService({ config, mode: () => 'subscription',
      provider: { async balance() { assert.fail('subscription must stay local'); } } });
    services.add(service);
    const owner = service.usageContext().accountId;
    return { service, owner, scope: owner + '-USD' };
  };
  const close = async ({ service }) => { await service.close(); services.delete(service); };
  const ledger = new UsageLedger(dataDir);
  const archive = scope => fs.existsSync(ledger.archiveFile(scope))
    ? JSON.parse(fs.readFileSync(ledger.archiveFile(scope), 'utf8')).events : [];
  return { open, close, ledger, archive, dataDir };
}

async function finish({ service }, name, i, ts) {
  const meta = { id: name + ':' + i, sessionId: name, turnId: String(i), ts,
    byModel: { demo: { input_tokens: 120, output_tokens: 20 } } };
  service.beginTurn(meta);
  await service.finishTurn({ ...meta, outcome: 'completed', notify: false, statusNotify: false });
}

for (const [count, switchUser] of [[20000, false], [0, true], [19999, true], [20000, true]]) {
  test('subscription ' + (switchUser ? 'B -> A -> B' : 'B -> B') + ' preserves all event owners at ' + count + ' rows', async t => {
    const { open, close, ledger, archive } = fixture(t);
    const now = Date.now() - 60000;
    const b = open('B');
    if (count) {
      await finish(b, 'B', 0, now);
      const initial = ledger.load(b.scope), seed = initial.events[0];
      assert.equal(seed.tokens, 140);
      // Exercise old unmarked identity ledgers too, without 20k individual disk writes.
      initial.events = Array.from({ length: count }, (_, i) => ({
        accountId: seed.accountId, source: seed.source, tokens: seed.tokens, amount: null, cost: null,
        id: 'B:' + i, turnId: String(i), sessionId: 'B', ts: now + i, day: dayKey(now + i),
      }));
      ledger.save(b.scope, initial);
    }
    await close(b);
    if (switchUser) {
      const a = open('A');
      assert.notEqual(a.owner, b.owner);
      assert.equal(ledger.load(a.scope).events.length, 0);
      await finish(a, 'A', 0, now + 30000);
      assert.equal(a.service.usageRecords().all.events.length, 1);
      assert.equal(archive(a.scope).length, 0);
      await close(a);
    }
    const again = open('B');
    assert.equal(again.owner, b.owner);
    await finish(again, 'B', count, now + 45000);
    const rows = [...ledger.load(b.scope).events, ...archive(b.scope)];
    assert.equal(rows.length, count + 1);
    assert.ok(rows.every(e => e.accountId === b.owner));
    assert.equal(rows.reduce((n, row) => n + row.tokens, 0), (count + 1) * 140);
    const ids = new Set(rows.map(e => e.id));
    for (let i = 0; i <= count; i++) assert.ok(ids.has('B:' + i));
  });
}

test('a confirmed import archives before pruning by count and age and deduplicates archived IDs', t => {
  const { ledger, archive } = fixture(t);
  const src = 'a'.repeat(24) + '-USD', dst = 'b'.repeat(24) + '-USD';
  const now = Date.now(), original = ledger.load(dst);
  original.events = Array.from({ length: 20000 }, (_, i) => ({
    id: 'b' + i, accountId: dst.slice(0, 24), day: dayKey(now), ts: now - 30000 + i,
  }));
  ledger.save(dst, original);
  const older = now - 91 * 86400000;
  const source = ledger.load(src);
  source.events = [
    { id: 'old', source: 'token-only', ts: older, tokens: 11 },
    { id: 'new', source: 'token-only', ts: now, tokens: 10 },
    { id: 'copy', source: 'token-only', ts: now, migratedFrom: dst },
    { id: 'foreign', source: 'token-only', ts: now, accountId: 'c'.repeat(24) },
    { id: 'modern', source: 'token-only', ts: now, ledgerKind: 'subscription' },
  ];
  ledger.save(src, source);
  assert.equal(ledger.migrateLegacyTokenHistory(dst, now), 0, 'no confirmed source');
  assert.equal(ledger.migrateLegacyTokenHistory(dst, now, src), 2);
  assert.equal(ledger.load(dst).events.length, 20000);
  assert.equal(ledger.find(dst, { id: 'new' }).accountId, dst.slice(0, 24));
  assert.deepEqual(archive(dst).map(e => e.id), ['old', 'b0']);
  assert.equal(ledger.migrateLegacyTokenHistory(dst, now, src), 0);
  ledger.append(dst, { id: 'later', ts: now + 1 });
  assert.ok(archive(dst).some(e => e.id === 'b0'));
});

test('offline preview binds the current API and subscription, requires confirmation and protects the source', t => {
  const { open, ledger, dataDir } = fixture(t);
  const profile = path.join(dataDir, 'profile');
  const who = open('A');
  const { accountId } = who.service.config.resolve();
  const source = accountId + '-USD';
  ledger.append(source, { id: 'legacy', accountId, source: 'token-only', tokens: 40, ts: Date.now() });
  const sourceBytes = fs.readFileSync(ledger.file(source));
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/import-legacy-tokens.mjs', import.meta.url)), ...args],
    { env: { ...process.env, CODEX_HOME: profile, WHALE_HOME: dataDir, CODEX_PROFILE: '', OPENAI_BASE_URL: '', OPENAI_API_KEY: '' },
      encoding: 'utf8', windowsHide: true });
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  const code = preview.stdout.match(/--confirm ([a-f0-9]{16})/)[1];
  assert.equal(fs.existsSync(ledger.file(who.scope)), false);
  assert.equal(run('--confirm', 'old-code').status, 1);
  const other = open('B');
  assert.equal(run('--confirm', code).status, 1);
  assert.equal(fs.existsSync(ledger.file(other.scope)), false);
  open('A');
  const live = path.join(dataDir, 'runtime.json');
  fs.writeFileSync(live, '{}');
  assert.equal(run('--confirm', code).status, 1);
  fs.unlinkSync(live);
  assert.equal(run('--confirm', code).status, 0);
  assert.equal(ledger.find(who.scope, { id: 'legacy' }).accountId, who.owner);
  assert.ok(fs.readFileSync(ledger.file(source)).equals(sourceBytes));
  const audit = run();
  assert.equal(audit.status, 0, audit.stderr);
  assert.doesNotMatch(audit.stdout, /--confirm/);
  assert.match(audit.stdout, /已迁入 1 条，记录的 token 合计 40/);
  assert.equal(audit.stdout.includes(who.owner), false);
  assert.equal(fs.readdirSync(dataDir).filter(f => f.startsWith('before-token-import-')).length, 1);
});

test('an import cannot replace archived records or write a different candidate list than the preview', t => {
  const { ledger } = fixture(t);
  const src = 'a'.repeat(24) + '-USD', dst = 'b'.repeat(24) + '-USD';
  const now = Date.now(), old = now - 91 * 86400000;
  const legacy = ledger.load(src);
  legacy.events = [{ id: 'before', ts: old, source: 'token-only', tokens: 23 }];
  ledger.save(src, legacy);
  const preview = ledger.legacyTokenRows(dst, src);
  legacy.events.push({ id: 'late', ts: old + 1, source: 'token-only', tokens: 45 });
  ledger.save(src, legacy);
  assert.throws(() => ledger.migrateLegacyTokenHistory(dst, now, src, preview), /重新预览/);
  assert.equal(fs.existsSync(ledger.file(dst)), false);

  const archive = JSON.stringify({ version: 1, history: {}, events: Array.from({ length: 200000 }, (_, i) => ({ id: 'old-' + i })) });
  fs.writeFileSync(ledger.archiveFile(dst), archive);
  assert.throws(() => ledger.migrateLegacyTokenHistory(dst, now, src), /归档容量/);
  assert.equal(fs.readFileSync(ledger.archiveFile(dst), 'utf8'), archive);
  assert.equal(fs.existsSync(ledger.file(dst)), false);
});

test('offline import never builds a new target on top of an orphaned backup or invalid archive', t => {
  const { ledger } = fixture(t);
  const src = 'a'.repeat(24) + '-USD', dst = 'b'.repeat(24) + '-USD';
  const now = Date.now();
  ledger.append(src, { id: 'legacy', ts: now, source: 'token-only', tokens: 11 });
  const old = JSON.stringify({ version: 1, events: [{ id: 'preexisting', tokens: 5, ts: now }] });
  const backup = ledger.file(dst) + '.bak';
  fs.writeFileSync(backup, old);
  assert.throws(() => ledger.migrateLegacyTokenHistory(dst, now, src), /备份/);
  assert.equal(fs.readFileSync(backup, 'utf8'), old);
  assert.equal(fs.existsSync(ledger.file(dst)), false);
  fs.renameSync(backup, ledger.file(dst));
  fs.writeFileSync(ledger.archiveFile(dst), '{"events":{}}');
  assert.throws(() => ledger.migrateLegacyTokenHistory(dst, now, src), /格式/);
  assert.equal(fs.readFileSync(ledger.file(dst), 'utf8'), old);
  assert.equal(fs.readFileSync(ledger.archiveFile(dst), 'utf8'), '{"events":{}}');
});
