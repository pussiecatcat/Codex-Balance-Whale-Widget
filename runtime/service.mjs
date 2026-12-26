import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ConfigStore } from './config.mjs';
import { BalanceProvider } from './providers.mjs';
import { UsageLedger, usageDefaults } from './ledger.mjs';
import { readJson, writeJson, dayKey } from './paths.mjs';
import { domainError } from '../lib/errors.mjs';
import { BalanceQuery } from './balance-query.mjs';
import { NoticePublisher } from './notice-publisher.mjs';
import { TurnAccounting } from './turn-accounting.mjs';

// Compatibility facade for the dispatcher, monitor, and existing integrations.
// Each mutable runtime state has one owner in the three components below.
export class WhaleService {
  constructor(options = {}) {
    this.config = options.config || new ConfigStore(options);
    this.mode = options.mode || (() => 'api');
    this.provider = options.provider || new BalanceProvider(options);
    this.ledger = new UsageLedger(this.config.dataDir);
    this.correctionDrafts = new Map();
    this.clock = options.clock || Date.now;
    this.usageSettingsFile = path.join(this.config.dataDir, 'usage-settings.json');
    this.balanceQuery = new BalanceQuery({ config: this.config, provider: this.provider, ledger: this.ledger, clock: this.clock });
    this.noticePublisher = new NoticePublisher({ config: this.config, ledger: this.ledger, balance: this.balanceQuery,
      dataDir: this.config.dataDir, noticeDelayMs: options.noticeDelayMs, clock: this.clock });
    this.turnAccounting = new TurnAccounting({ config: this.config, ledger: this.ledger, balance: this.balanceQuery,
      notice: this.noticePublisher, dataDir: this.config.dataDir, mode: this.mode, pendingCostMs: options.pendingCostMs, clock: this.clock });
  }
  get turns() { return this.turnAccounting.turns; }
  get journal() { return this.turnAccounting.journal; }
  get activeScope() { return this.balanceQuery.getActiveScope(); }
  get recoveryError() { return this.monitorStatus().recovery.error; }
  get closed() { return this.turnAccounting.closed; }
  accountingStatus() {
    const status = this.turnAccounting.status();
    return { ...status, recovery: { ...status.recovery } };
  }
  monitorStatus() {
    const accounting = this.accountingStatus(), publication = this.noticePublisher.status();
    return { activeTurns: accounting.activeTurns,
      recovery: { pending: accounting.recovery.pending,
        error: accounting.recovery.error || publication.recoveryError || '' } };
  }
  scope(...args) { return this.balanceQuery.scope(...args); }
  usageContext() {
    // Read only this identity or this API key. Unattributed legacy history
    // stays put unless the user confirms the offline import.
    if (this.mode() !== 'api') {
      try { return this.config.identityContext?.() || null; } catch { return null; }
    }
    try { return this.config.resolve(); }
    catch { return this.config.identityContext?.() || null; }
  }
  balanceIdentity(...args) { return this.balanceQuery.balanceIdentity(...args); }
  isCurrentBalanceContext(...args) { return this.balanceQuery.isCurrentBalanceContext(...args); }
  newestBalanceSample(...args) { return this.balanceQuery.newestBalanceSample(...args); }
  balanceCache(...args) { return this.balanceQuery.balanceCache(...args); }
  stoppedBalance(...args) { return this.balanceQuery.stoppedBalance(...args); }
  getBalance(...args) { return this.balanceQuery.getBalance(...args); }
  decorate(...args) { return this.balanceQuery.decorate(...args); }
  usageScope(c) {
    return this.scope(c, this.balanceQuery.currencyFor(c));
  }
  usageRecords({ forReconciliation = false } = {}) {
    const c = this.usageContext();
    if (!c) throw domainError('当前 API 配置不可用，无法定位记账');
    const scope = this.usageScope(c), currency = scope.slice(-3), now = this.clock();
    const canReconcile = this.mode() === 'api' && !c.degraded;
    if (!forReconciliation) return { ...this.ledger.records(scope, now), currency, canReconcile, settings: this.readUsageSettings() };
    if (!canReconcile) throw domainError('请先切换到有效的 API 余额模式再校正');
    // A revision only has meaning inside its original ledger. Keep the
    // binding local and send the editor neither the account nor the history.
    const snapshot = this.ledger.correctionSnapshot(scope, now);
    const editId = randomUUID();
    const drafts = this.correctionDrafts;
    if (drafts.size >= 32) drafts.delete(drafts.keys().next().value);
    drafts.set(editId, { scope, meter: this.balanceIdentity(c), date: snapshot.date,
      revision: snapshot.revision, createdAt: now });
    return { ok: true, ...snapshot, currency, editId };
  }
  acknowledgeUsageWarning() {
    const c = this.usageContext();
    if (!c) return { ok: true };
    const scope = this.usageScope(c);
    this.ledger.acknowledgeWarning(scope);
    return { ok: true };
  }
  reconcileUsage(input) {
    const edit = this.correctionDrafts.get(input?.editId);
    const c = this.usageContext(), now = this.clock();
    if (!edit || !c || c.degraded || this.mode() !== 'api' || edit.scope !== this.usageScope(c) ||
        edit.meter !== this.balanceIdentity(c) || input.revision !== edit.revision ||
        input.date !== edit.date || dayKey(now) !== edit.date || now < edit.createdAt || now - edit.createdAt >= 30 * 60000) {
      throw domainError('账本已切换或校正已过期，输入已保留。请核对账号后重新打开校正窗口。', 409, 'STALE_CORRECTION');
    }
    const result = this.ledger.reconcile(edit.scope, input, now);
    this.correctionDrafts.delete(input.editId);
    this.balanceQuery.invalidateAfterCorrection(c);
    return result;
  }
  apiModelUsage(matches, now = this.clock(), since = null) {
    const c = this.usageContext();
    if (!c) throw domainError('当前 API 配置不可用，无法定位记账');
    const scope = this.usageScope(c);
    const byModel = {};
    const events = this.ledger.load(scope).events || [];
    const aggregateRoots = new Set(events.filter(event => !event.isSubagent && !event.ownByModel).map(event => event.rootTurnId).filter(Boolean));
    for (const event of events) {
      if (since === null ? event.day !== dayKey(now) : event.ts < since) continue;
      // Parent rows contain aggregate usage; use their own part alongside child rows.
      const counts = event.ownByModel || event.byModel;
      if (event.isSubagent && aggregateRoots.has(event.rootTurnId)) continue;
      for (const [name, usage] of Object.entries(counts || {})) {
        if (!matches.some(match => name.toLowerCase().includes(match.toLowerCase()))) continue;
        const target = byModel[name] ||= { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 };
        for (const key of Object.keys(target)) target[key] += Number(usage[key]) || 0;
      }
    }
    return { todayTokens: Object.values(byModel).reduce((n, row) => n + row.input_tokens + row.output_tokens, 0), byModel, date: dayKey(now), source: 'local-session-tokens' };
  }
  readUsageSettings() {
    return this.resolveUsageSettings(readJson(this.usageSettingsFile, {}));
  }
  resolveUsageSettings(saved = {}) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('用量设置格式无效');
    const defaults = usageDefaults();
    // Point the default dashboard link at the configured provider, but never
    // fail the whole read when the config is not resolvable yet and never
    // replace the link with an empty value. A user who saved their own
    // alert.lines keeps it, because the saved array replaces the default one.
    try {
      const link = defaults.alert.lines.find(line => line && line.type === 'link');
      const dashboard = this.usageContext()?.dashboardUrl;
      if (link && dashboard) link.url = dashboard;
    } catch { /* 配置未就绪时保留默认占位链接 */ }
    const result = { ...saved };
    for (const key of Object.keys(defaults)) {
      const value = saved[key];
      result[key] = { ...defaults[key], ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}) };
    }
    for (const kind of Object.keys(defaults.events)) result.events[kind] = { ...usageDefaults().events[kind], ...(saved.events?.[kind] || {}) };
    delete result.outcomeNotice;
    return result;
  }
  validateUsageSettings(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('用量设置格式无效');
    for (const kind of ['press', 'turnCost', 'question', 'approval']) {
      const event = result.events?.[kind];
      if (!event || !Number.isFinite(Number(event.vol)) || Number(event.vol) < 0 || Number(event.vol) > 1) throw new Error('提示音量须在 0% 到 100% 之间');
      event.vol = Number(event.vol);
      if (event.lines !== undefined && (!Array.isArray(event.lines) || event.lines.length > 64)) throw new Error('提示内容格式无效');
    }
    for (const [key, field] of [['alert', 'below'], ['budget', 'amount']]) if (!Number.isFinite(Number(result[key]?.[field])) || Number(result[key][field]) < 0) throw new Error('提醒阈值须为非负数字');
    return result;
  }
  prepareUsageSettings(patch, { base } = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('用量设置格式无效');
    const result = this.resolveUsageSettings(base === undefined ? readJson(this.usageSettingsFile, {}) : base);
    for (const key of Object.keys(result)) {
      if (key === 'events' || !Object.hasOwn(patch, key)) continue;
      // A domain is only replaced by a plain object. null is the one explicit
      // way to say "drop my changes and restore this domain"; it used to be
      // silently ignored, which made a cleared setting look saved but unchanged.
      const value = patch[key];
      if (value === null) { result[key] = this.resolveUsageSettings({})[key]; continue; }
      if (typeof value !== 'object' || Array.isArray(value)) throw new Error('提醒设置「' + key + '」格式无效');
      result[key] = { ...result[key], ...value };
    }
    if (Object.hasOwn(patch, 'events')) {
      const value = patch.events;
      if (value === null) result.events = this.resolveUsageSettings({}).events;
      else if (typeof value === 'object' && !Array.isArray(value)) {
        for (const kind of Object.keys(result.events)) if (value[kind] && typeof value[kind] === 'object') {
          result.events[kind] = { ...result.events[kind], ...value[kind] };
        }
      } else throw new Error('提醒设置「events」格式无效');
    }
    return this.validateUsageSettings(result);
  }
  commitUsageSettings(settings, { fs } = {}) {
    const result = this.validateUsageSettings(structuredClone(settings));
    writeJson(this.usageSettingsFile, result, fs ? { fs } : undefined);
    return { ok: true, settings: result };
  }
  writeUsageSettings(patch, options) {
    return this.commitUsageSettings(this.prepareUsageSettings(patch), options);
  }
  updateWait(...args) { return this.noticePublisher.updateWait(...args); }
  waitStatus(...args) { return this.noticePublisher.waitStatus(...args); }
  lastTurn(...args) { return this.noticePublisher.lastTurn(...args); }
  beginTurn(...args) { return this.turnAccounting.beginTurn(...args); }
  updateTurn(...args) { return this.turnAccounting.updateTurn(...args); }
  persistTurn(...args) { return this.turnAccounting.persistTurn(...args); }
  prepareRecovery(...args) { return this.turnAccounting.prepareRecovery(...args); }
  finishMissingRecovery(...args) { return this.turnAccounting.finishMissingRecovery(...args); }
  finishTurn(...args) { return this.turnAccounting.finishTurn(...args); }
  settleTurn(...args) { return this.turnAccounting.settleTurn(...args); }
  reviseRootEstimate(...args) { return this.turnAccounting.reviseRootEstimate(...args); }
  reviseRecord(...args) { return this.turnAccounting.reviseRecord(...args); }
  markCostUnknown(...args) { return this.turnAccounting.markCostUnknown(...args); }
  scheduleCostCheck(...args) { return this.turnAccounting.scheduleCostCheck(...args); }
  cancelOutcomeNotice(...args) { return this.noticePublisher.cancelOutcomeNotice(...args); }
  queueNotice(...args) { return this.noticePublisher.queueNotice(...args); }
  publishNotice(...args) { return this.noticePublisher.publishNotice(...args); }
  subscribeNotices(...args) { return this.noticePublisher.subscribe(...args); }
  close(options) {
    this.correctionDrafts.clear();
    this.balanceQuery.close();
    this.noticePublisher.close();
    return this.turnAccounting.close(options);
  }
}

export { estimateUsage } from './turn-accounting.mjs';
