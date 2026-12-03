const fs = require('node:fs');
const { writeFileAtomic } = require('../lib/atomic-write.mjs');

class UiStateStore {
  constructor(file) {
    this.file = file;
    try { this.value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { this.value = {}; }
    this.encoded = JSON.stringify(this.value);
    this.dirty = false;
    this.timer = null;
    this.writes = Promise.resolve();
    this.revision = 0;
    this.persistedRevision = 0;
    this.persisted = { ...this.value };
    this.pendingSaves = [];
    this.retryDelay = 1000;
    this.retrying = false;
    this.writeError = null;
    this.closed = false;
    this.closing = null;
  }
  get() { return this.value; }
  // Compare each submitted key against the renderer's acknowledged baseline.
  // An in-flight snapshot can never undo a newer settings-window change.
  applyPatch(input) {
    if (this.closed) return { ok: false, code: 'UI_STATE_NOT_SAVED' };
    if (!input?.changes || !input.base || typeof input.changes !== 'object' ||
        typeof input.base !== 'object' || Array.isArray(input.changes) || Array.isArray(input.base)) return { ok: false };
    const accepted = {}, conflicts = [];
    for (const [key, value] of Object.entries(input.changes)) {
      if (!/^dshw[-v]/.test(key) || !(value === null || typeof value === 'string' && value.length < 1024 * 1024)) continue;
      const current = this.value[key] ?? null;
      if (current !== (input.base[key] ?? null) && current !== value) { conflicts.push(key); continue; }
      accepted[key] = value;
    }
    this.setKeys(accepted);
    // The renderer advances its acknowledged baseline only after this revision
    // (or a newer merged revision) has reached disk. Keep a failed write here,
    // rather than rejecting IPC and starting the renderer's separate retry loop.
    if (this.persistedRevision >= this.revision) return { ok: true, values: { ...this.persisted }, conflicts };
    return new Promise(resolve => {
      this.pendingSaves.push({ revision: this.revision, conflicts, resolve });
      if (!this.retrying) this.flush().catch(() => {});
    });
  }
  set(input) {
    if (this.closed) return;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const accepted = {};
    for (const [key, value] of Object.entries(input)) if (/^dshw[-v]/.test(key) && typeof value === 'string' && value.length < 1024 * 1024) accepted[key] = value;
    const encoded = JSON.stringify(accepted);
    if (encoded === this.encoded) return;
    this.value = accepted; this.encoded = encoded; this.dirty = true;
    this.revision++;
    this.schedule();
  }
  schedule(delay = 150, retry = false) {
    if (this.closed || this.timer && this.retrying && !retry) return;
    clearTimeout(this.timer);
    this.retrying = retry;
    this.timer = setTimeout(() => { this.timer = null; this.flush().catch(() => {}); }, delay);
    this.timer.unref?.();
  }
  status() {
    return { pending: this.persistedRevision < this.revision, error: this.writeError };
  }
  flush() {
    clearTimeout(this.timer); this.timer = null;
    if (!this.dirty) return this.writes;
    const encoded = this.encoded, revision = this.revision;
    this.dirty = false;
    this.writes = this.writes.catch(() => {}).then(async () => {
      try {
        await writeFileAtomic(this.file, encoded, { fs: fs.promises });
        this.persisted = JSON.parse(encoded);
        this.persistedRevision = revision;
        if (this.revision === revision) this.dirty = false;
        this.writeError = null;
        this.retryDelay = 1000;
        if (this.retrying) { clearTimeout(this.timer); this.timer = null; this.retrying = false; }
        if (this.dirty && !this.timer) this.schedule();
        const ready = this.pendingSaves.filter(save => save.revision <= revision);
        this.pendingSaves = this.pendingSaves.filter(save => save.revision > revision);
        for (const save of ready) save.resolve({ ok: true, values: { ...this.persisted }, conflicts: save.conflicts });
      } catch (error) {
        this.dirty = true;
        this.writeError = ['ENOSPC', 'EACCES', 'EPERM', 'EBUSY', 'EISDIR', 'ENOTDIR', 'EROFS'].includes(error.code) ? error.code : 'WRITE_FAILED';
        this.schedule(this.retryDelay, true);
        this.retryDelay = Math.min(this.retryDelay * 2, 30000);
        throw error;
      }
    });
    return this.writes;
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.flush().finally(() => {
      for (const save of this.pendingSaves.splice(0)) save.resolve({ ok: false, code: 'UI_STATE_NOT_SAVED' });
    });
    return this.closing;
  }
  // Keyed update. set() replaces the whole document, so two renderers each
  // holding a stale snapshot would drop each other's keys; windows other than
  // the widget's own renderer write through this instead. null removes a key.
  setKeys(input) {
    if (this.closed) return {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const accepted = {};
    for (const [key, value] of Object.entries(input)) {
      if (!/^dshw[-v]/.test(key)) continue;
      if (value === null) { accepted[key] = null; continue; }
      if (typeof value === 'string' && value.length < 1024 * 1024) accepted[key] = value;
    }
    const next = { ...this.value };
    let changed = false;
    for (const [key, value] of Object.entries(accepted)) {
      if (value === null) { if (Object.hasOwn(next, key)) { delete next[key]; changed = true; } continue; }
      if (next[key] !== value) { next[key] = value; changed = true; }
    }
    if (!changed) return {};
    this.value = next; this.encoded = JSON.stringify(next); this.dirty = true;
    this.revision++;
    this.schedule();
    return accepted;
  }
}
module.exports = { UiStateStore };
