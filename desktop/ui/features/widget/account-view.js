import { registerMenuRow } from './menu-layout.js';
import { LABELS } from '../../shared/labels.js';
import { requestJson } from '../../services/request.js';

export const validMode = value => value === 'api' || value === 'subscription';
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
export function windowText(item) {
  const used = number(item.usedPercent);
  return used === null ? '额度比例未知' : `已用 ${used.toFixed(1)}% · 剩余 ${Math.max(0, 100 - used).toFixed(1)}%${item.stale ? '（快照已过期）' : ''}`;
}
export function tokenText(value) { const n = number(value); return n === null ? '暂无记录' : n.toLocaleString() + ' token'; }
export function quotaLabel(item) { return item.windowDurationMins === 300 ? '5 小时额度' : item.windowDurationMins === 10080 ? '每周额度' : item.label || '额度窗口'; }
export function noticeText(value) {
  if (!value || value.notify === false) return '';
  if (value.failureKind === 'high-demand') return '挤不进去...';
  return number(value.tokens) === null ? '本轮 token 暂无记录' : '本轮本机已观测：' + tokenText(value.tokens);
}

// The account view owns the subscription/API mode and its card. It used to be a
// classic script that published `window.WhaleAccountView`; the widget entry now
// constructs it and hands it to everything that needs the mode.
export function createAccountView({
  document: doc = globalThis.document,
  window: win = globalThis.window,
  storage = null,
  request = requestJson,
  toast = () => {},
  menuRow = registerMenuRow,
  bridge = null,
  scope = null,
} = {}) {
  const key = 'dshw-account-view';
  let mode = 'subscription', card = null, content = null, root = null, generation = 0, switching = false, latestNotice = null;
  let modeButtons = [], modeSelect = null, status = null, modeRevision = 0;
  const subscribers = new Set();
  let store = storage;
  if (!store) { try { store = win?.localStorage || null; } catch { store = null; } }
  try { const saved = store?.getItem(key); if (validMode(saved)) mode = saved; } catch {}
  function text(parent, tag, value) { const el = doc.createElement(tag); el.textContent = value; parent.append(el); return el; }
  function date(value) { if (!value) return '未知'; const d = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value); return Number.isFinite(d.getTime()) ? d.toLocaleString() : '未知'; }
  function close() { generation++; card?.remove(); card = content = null; }
  function position() {
    if (!card) return;
    const anchor = (root || doc).querySelector('.dshwv-img') || doc.querySelector('.dshwv-img');
    if (!anchor) return;
    const bounds = anchor.getBoundingClientRect(), width = card.offsetWidth || 280, height = card.offsetHeight || 220;
    const left = Math.max(8, Math.min(win.innerWidth - width - 8, bounds.right - width)) + 'px';
    const top = Math.max(8, Math.min(win.innerHeight - height - 8, bounds.top - height - 10 >= 8 ? bounds.top - height - 10 : bounds.bottom + 10)) + 'px';
    if (card.style.left !== left) card.style.left = left;
    if (card.style.top !== top) card.style.top = top;
  }
  function updateButtons() {
    for (const button of modeButtons) { button.disabled = switching; button.setAttribute('aria-pressed', String(button.dataset.mode === mode)); }
    if (modeSelect) { modeSelect.disabled = switching; modeSelect.value = mode; }
    doc.documentElement.dataset.accountMode = mode;
    for (const el of doc.querySelectorAll('.whale-mode-description')) el.textContent = mode === 'subscription' ? '查看 5 小时 / 周额度与本机 token 用量' : '查看当前 API 余额与消费记录';
    for (const el of doc.querySelectorAll('.whale-mode-open')) el.textContent = mode === 'subscription' ? '查看订阅额度 →' : '配置 API 余额 →';
  }
  function followCard(ownCard) {
    if (card !== ownCard) return;
    position(); win.requestAnimationFrame(() => followCard(ownCard));
  }
  function subscribe(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }
  function commit(next) {
    mode = next; try { store?.setItem(key, mode); } catch {}
    close(); latestNotice = null; updateButtons();
    for (const fn of [...subscribers]) {
      try { fn(mode); } catch (err) { console.error('[account-view] subscriber failed', err); }
    }
  }
  async function setMode(next) {
    if (!validMode(next) || switching) return false;
    modeRevision++; switching = true; updateButtons(); if (status) status.textContent = '正在保存…';
    try {
      if (bridge?.settings?.write) {
        const result = await bridge.settings.write({ domain: 'displayMode', changes: { mode: next }, force: true });
        if (!result?.ok) throw Error(result?.error || '模式未保存，请重试');
      } else {
        const result = await request('/api/display-mode', { method: 'POST', body: { mode: next } });
        if ((result.mode || result.displayMode) !== next) throw Error('模式未保存，请重试');
      }
      commit(next); if (status) status.textContent = next === 'subscription' ? '已切换。点击下方按钮查看额度。' : '已切换为 API 余额模式。'; return true;
    } catch (e) { if (status) status.textContent = e.message || '切换失败，请重试'; return false; }
    finally { switching = false; updateButtons(); }
  }
  // force === 'user' is the refresh button: a read the user asked for.
  async function refresh(force = false) {
    if (mode !== 'subscription' || !card) return;
    const own = ++generation, ownContent = content;
    if (!ownContent) return;
    ownContent.replaceChildren(); text(ownContent, 'p', '正在读取订阅快照…'); position();
    try {
      const data = await request('/api/insights' + (force === 'user' ? '?refresh=user' : force ? '?refresh=1' : '')); if (own !== generation || !card || content !== ownContent) return;
      ownContent.replaceChildren(); const sub = data.subscription || {};
      if (!sub.available) text(ownContent, 'p', sub.reason || '暂无可用订阅额度快照。使用订阅账号完成 Codex 请求后刷新。');
      else {
        if (!(sub.windows || []).length) text(ownContent, 'p', '暂无可用额度窗口');
        for (const item of sub.windows || []) {
          const section = text(ownContent, 'section', ''); text(section, 'strong', quotaLabel(item)); text(section, 'p', windowText(item));
          const used = number(item.usedPercent);
          if (used !== null) { const meter = doc.createElement('progress'); meter.max = 100; meter.value = Math.min(100, used); meter.setAttribute('aria-label', item.label || '已用额度'); section.append(meter); }
          text(section, 'small', '重置：' + date(item.resetsAt));
        }
      }
      const tokens = sub.tokens || data.tokens || {};
      text(ownContent, 'p', '本机近 7 天：' + tokenText(tokens.total)); text(ownContent, 'p', '本机滚动 5 小时：' + tokenText(tokens.last5Hours));
      if (tokens.complete === false) text(ownContent, 'small', '扫描尚不完整，仅显示部分记录。');
      text(ownContent, 'small', 'token 是本机观测，非官方订阅剩余额度；不包含其他设备，不能用百分比换算剩余 token。');
      const notice = noticeText(latestNotice); if (notice) text(ownContent, 'p', notice); position();
    } catch (e) { if (own === generation && content === ownContent) { ownContent.replaceChildren(); text(ownContent, 'p', e.message || '读取失败，请稍后重试'); position(); } }
  }
  function toggleBubble(anchorRoot) {
    if (mode !== 'subscription') return false;
    if (card) { close(); return true; }
    root = anchorRoot?.querySelector ? anchorRoot : doc;
    card = doc.createElement('section'); card.className = 'whale-account-card'; card.setAttribute('aria-label', '会员订阅额度');
    const header = text(card, 'div', ''); header.className = 'whale-account-header'; text(header, 'strong', '会员订阅额度');
    const closeButton = text(header, 'button', '关闭'); closeButton.onclick = close;
    content = text(card, 'div', ''); const refreshButton = text(card, 'button', '刷新'); refreshButton.onclick = () => refresh('user');
    doc.body.append(card); followCard(card); refresh(false); return true;
  }
  function notice(value) {
    if (mode !== 'subscription') return;
    latestNotice = value;
    const message = noticeText(value);
    if (message) toast(message);
    if (card) refresh(false);
  }
  function mountModeRow() {
    if (modeSelect?.isConnected) return;
    const menu = doc.querySelector('.dshwv-menu');
    if (menu) {
      const view = menu.querySelector('.dshwv-menuview');
      if (view) {
        const row = doc.createElement('div'); row.className = 'dshwv-menu-row whale-account-switch';
        text(row, 'span', LABELS.dataSource);
        modeSelect = doc.createElement('select'); modeSelect.className = 'dshwv-sound'; modeSelect.setAttribute('aria-label', LABELS.dataSource);
        for (const [value, label] of [['subscription', 'Codex 订阅'], ['api', 'API 余额']]) { const option = doc.createElement('option'); option.value = value; option.textContent = label; modeSelect.append(option); }
        modeSelect.addEventListener('change', () => setMode(modeSelect.value)); row.append(modeSelect);
        status = doc.createElement('span'); status.hidden = true; status.setAttribute('role', 'status'); row.append(status); menuRow(menu, { id: 'dataSource', element: row }); updateButtons();
      }
    }
  }
  let initialized = false;
  function init() {
    if (initialized) return;
    initialized = true;
    mountModeRow();
    const initialRevision = modeRevision;
    request('/api/display-mode').then(data => { const next = data.mode || data.displayMode; if (validMode(next) && !switching && modeRevision === initialRevision) commit(next); }).catch(() => {});
    if (scope) { scope.on(win, 'resize', position); scope.on(win, 'whale-mode-changing', close); scope.on(win, 'whale-widget-ready', mountModeRow); }
    else { win.addEventListener('resize', position); win.addEventListener('whale-mode-changing', close); win.addEventListener('whale-widget-ready', mountModeRow); }
    // Deferred scripts run at readyState=interactive before the widget creates its menu.
    if (doc.readyState !== 'complete') doc.addEventListener('DOMContentLoaded', mountModeRow, { once: true });
  }
  return {
    get mode() { return mode; },
    subscribe, toggleBubble, refresh, notice, close, setMode, quotaLabel, init,
  };
}
