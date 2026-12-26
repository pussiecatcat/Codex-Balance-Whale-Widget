// Explicit, offline import for pre-identity subscription history. Preview is
// read-only. Never infer a target login by scanning neighboring account files.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ConfigStore } from '../runtime/config.mjs';
import { UsageLedger } from '../runtime/ledger.mjs';
import { DATA_HOME, CODEX_HOME, dayKey, readJson } from '../runtime/paths.mjs';

function main() {
  const config = new ConfigStore();
  const auth = readJson(path.join(CODEX_HOME, 'auth.json'), {});
  if (!auth?.tokens?.account_id && !auth?.account_id) throw new Error('请先确认当前订阅账号的登录状态');
  const api = config.resolve(), identity = config.identityContext();
  const source = api.accountId + '-' + api.setting.currency;
  const target = identity.accountId + '-' + identity.setting.currency;
  const ledger = new UsageLedger(DATA_HOME);
  const rows = ledger.legacyTokenRows(target, source);
  const current = readJson(ledger.file(target), { events: [] });
  const archived = readJson(ledger.archiveFile(target), { events: [] });
  const migrated = [...current.events, ...archived.events].filter(e => e.migratedFrom);
  const mismatches = migrated.filter(e => e.accountId && e.accountId !== identity.accountId).length;
  console.log('当前订阅账本与归档中已有迁入记录 ' + migrated.length + ' 条，其中 ' + mismatches + ' 条的账号标记与当前账号不同。原记录保持不变。');
  if (migrated.length) {
    const days = new Map();
    for (const event of migrated) {
      const day = new Date(event.ts).getTime();
      const key = Number.isFinite(day) ? dayKey(day) : '日期未知';
      const summary = days.get(key) || { count: 0, tokens: 0 };
      summary.count++;
      if (Number.isFinite(event.tokens)) summary.tokens += event.tokens;
      days.set(key, summary);
    }
    for (const [date, day] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
      console.log(date + ' 已迁入 ' + day.count + ' 条，记录的 token 合计 ' + day.tokens);
    }
  }
  if (!rows.length) { console.log('当前 API 账本没有可导入的旧记录。'); return; }
  const days = rows.map(e => e.day).sort();
  const confirmation = createHash('sha256').update(JSON.stringify([source, target, rows])).digest('hex').slice(0, 16);
  console.log('当前 API 账本有 ' + rows.length + ' 条候选记录，日期从 ' + days[0] + ' 到 ' + days.at(-1) + '。');
  if (process.argv.length === 2) {
    console.log('仅预览。只有确信这些记录全部属于当前登录账号时，退出桌宠后再运行');
    console.log('node scripts/import-legacy-tokens.mjs --confirm ' + confirmation);
    return;
  }
  if (process.argv.length !== 4 || process.argv[2] !== '--confirm' || process.argv[3] !== confirmation) {
    throw new Error('确认码不匹配或账号、候选记录已变化，请重新预览');
  }
  if (fs.existsSync(path.join(DATA_HOME, 'runtime.json'))) throw new Error('请先退出桌宠，避免同时写入账本');
  // Preserve the previous backup as well as the main ledger. The normal
  // one-generation .bak can be rotated out by the next turn.
  const dir = fs.mkdtempSync(path.join(DATA_HOME, 'before-token-import-'));
  const file = ledger.file(target);
  for (const item of [file, file + '.bak', ledger.archiveFile(target), ledger.meterFile(target)]) {
    if (fs.existsSync(item)) fs.copyFileSync(item, path.join(dir, path.basename(item)), fs.constants.COPYFILE_EXCL);
  }
  console.log('导入前快照目录 ' + path.basename(dir));
  if (fs.existsSync(path.join(DATA_HOME, 'runtime.json')) || config.identityContext().accountId !== identity.accountId ||
      config.resolve().accountId !== api.accountId) throw new Error('运行状态或账号发生变化，请重新预览');
  const count = ledger.migrateLegacyTokenHistory(target, Date.now(), source, rows);
  console.log('已导入 ' + count + ' 条。旧账本未改动。');
}

try { main(); }
catch (error) { console.error('导入已停止。' + error.message); process.exitCode = 1; }
