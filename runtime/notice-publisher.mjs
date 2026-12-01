import path from 'node:path';
import { readJson, writeJson } from './paths.mjs';

// Owns the one-time status publication and pending user-input DTO. No raw
// function-call payload or provider credential enters the notice state.
export class NoticePublisher {
  #lastFile;
  #cancelledOutcomes = new Set();
  #listeners = new Set();

  constructor({ config, ledger, balance, dataDir, noticeDelayMs = 2500, clock = Date.now }) {
    this.config = config;
    this.ledger = ledger;
    this.balance = balance;
    this.clock = clock;
    this.#lastFile = path.join(dataDir, 'last-turn.json');
    this.noticeDelayMs = noticeDelayMs;
    this.noticeTimers = new Map();
    this.latestStarts = new Map();
    this.waits = new Map();
    this.waitRevision = 0;
    this.recoveryError = '';
    this.closed = false;
  }
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
  #emit(event) {
    for (const fn of [...this.#listeners]) {
      try { fn(event); } catch { /* one subscriber cannot break the others */ }
    }
  }
  started(meta) {
    const session = meta.sessionId || meta.id;
    this.latestStarts.set(session, meta.id);
    const waiting = this.noticeTimers.get(session);
    if (waiting) { clearTimeout(waiting.timer); this.noticeTimers.delete(session); }
  }
  updateWait(meta) {
    if (!meta || meta.isSubagent || !meta.sessionId || !meta.id) return;
    const key = meta.sessionId + ':' + meta.id;
    if (meta.pending === false) this.waits.delete(key);
    else if (meta.kind === 'question' || meta.kind === 'approval') this.waits.set(key, {
      id: String(meta.id), sessionId: String(meta.sessionId), sessionLabel: String(meta.sessionLabel || '当前对话').slice(0, 120),
      kind: meta.kind, pending: true, ts: Number(meta.ts) || this.clock(),
    });
    this.waitRevision++;
    this.#emit({ type: 'wait', payload: this.waitStatus() });
  }
  waitStatus() {
    const pending = [...this.waits.values()].sort((a, b) => b.ts - a.ts)[0] || null;
    return { ok: true, revision: this.waitRevision, pending: pending ? { ...pending } : null };
  }
  // Accounts whose turn notices belong on screen now. API turns are keyed by
  // the configured endpoint and key; subscription turns by the local Codex
  // identity (TurnAccounting.beginTurn). Either one is the current user, so a
  // notice from the other ledger must not be dropped as "another account".
  #currentContexts() {
    const contexts = [];
    try { contexts.push(this.config.resolve()); } catch { /* a broken API config still leaves the identity */ }
    try {
      const identity = this.config.identityContext?.();
      if (identity?.accountId && !contexts.some(c => c.accountId === identity.accountId)) contexts.push(identity);
    } catch { /* identity is optional for API-only fixtures */ }
    return contexts;
  }
  #isCurrentAccount(accountId) {
    return this.#currentContexts().some(c => c.accountId === accountId);
  }
  lastTurn() {
    const last = readJson(this.#lastFile, { ok: true, seq: 0, turn: null, amount: null, tokens: null, ts: null });
    if (last.accountId && !this.#isCurrentAccount(last.accountId)) return { ok: true, seq: last.seq, turn: null, amount: null, tokens: null, ts: null };
    return last;
  }
  isOutcomeCancelled(id) { return this.#cancelledOutcomes.has(id); }
  reviseLastTurn(id, patch, { expectedOutcome = null } = {}) {
    const last = readJson(this.#lastFile, { seq: 0 });
    if (last.id !== id || expectedOutcome && last.outcome !== expectedOutcome) return false;
    writeJson(this.#lastFile, { ...last, ...patch, seq: last.seq });
    return true;
  }
  status() {
    return { recoveryError: this.recoveryError, pendingNotices: this.noticeTimers.size,
      pendingWaits: this.waits.size, closed: this.closed };
  }
  cancelOutcomeNotice(meta) {
    this.#cancelledOutcomes.add(meta.id);
    if(this.#cancelledOutcomes.size>256)this.#cancelledOutcomes.delete(this.#cancelledOutcomes.values().next().value);
    const session=meta.sessionId||meta.id, waiting=this.noticeTimers.get(session);
    if(waiting?.id===meta.id){clearTimeout(waiting.timer);this.noticeTimers.delete(session);}
    const contexts=this.#currentContexts();if(!contexts.length)return;
    const patch={outcome:'aborted',completionKind:'cancelled',failureKind:null,notify:!meta.historical&&!meta.isSubagent};
    const scopes=new Set([this.balance.getActiveScope()]);
    for(const c of contexts){scopes.add(this.balance.scope(c,c.setting.currency));if(this.balance.currencyFor)scopes.add(this.balance.scope(c,this.balance.currencyFor(c)));}
    for(const scope of scopes){
      if(!contexts.some(c=>scope?.startsWith(c.accountId+'-')))continue;
      const found=this.ledger.find(scope,{id:meta.id});
      if(found?.outcome==='failed'){this.ledger.revise(scope,meta.id,patch);this.queueNotice(scope,{...found,...patch});}
    }
    this.reviseLastTurn(meta.id, patch, { expectedOutcome: 'failed' });
  }
  queueNotice(scope, event) {
    if (!event.notify || this.closed) return;
    if (['success','cancelled'].includes(event.completionKind) || event.completionKind === 'failed' && event.failureKind !== 'high-demand') { this.publishNotice(scope, event.id); return; }
    const session = event.sessionId || event.id;
    if (this.latestStarts.get(session) && this.latestStarts.get(session) !== event.id) return;
    const old = this.noticeTimers.get(session); if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => {
      this.noticeTimers.delete(session);
      if (!this.closed && (!this.latestStarts.get(session) || this.latestStarts.get(session) === event.id)) {
        try { this.publishNotice(scope, event.id); }
        catch { this.recoveryError = '任务状态提示暂不可写；用量记录与恢复文件仍保留。'; }
      }
    }, this.noticeDelayMs); timer.unref();
    this.noticeTimers.set(session, { timer, id: event.id });
  }
  publishNotice(scope, id) {
    const event = this.ledger.find(scope, { id });
    if (!event || event.noticePublished || !event.notify || this.closed) return;
    if (!this.#isCurrentAccount(event.accountId)) return;
    if (!['success','cancelled','failed'].includes(event.completionKind)) return;
    const seq = Number(readJson(this.#lastFile, { seq: 0 }).seq || 0) + 1;
    this.ledger.revise(scope, id, { noticePublished: true });
    const payload = { ...event, seq, amount: event.cost, notificationAt: this.clock() };
    writeJson(this.#lastFile, payload);
    this.#emit({ type: 'turn', payload });
  }
  close() {
    this.closed = true;
    for (const item of this.noticeTimers.values()) clearTimeout(item.timer);
    this.noticeTimers.clear();
  }
}
