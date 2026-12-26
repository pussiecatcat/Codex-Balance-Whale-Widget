// The compact menu has no separate currency screen. The ledger shares the
// widget's quote, including the distinction between a candidate and a rate
// already used to render the visible bubble.
const beijing = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short', hour12: false,
});
function stamp(value) {
  return value && Number.isFinite(Date.parse(value)) ? beijing.format(new Date(value)) : '暂无记录';
}

export function quoteDetails(state) {
  const rate = state.quote;
  const lines = [
    rate ? '1 美元 = ' + rate.usdCny + ' 人民币' : '暂无可用汇率，按原币种显示',
    'Frankfurter · 汇率日期 ' + (rate?.date || '未知'),
    '最近成功获取：' + stamp(rate?.retrievedAt),
    '最近检查：' + stamp(state.checkedAt) + '（北京时间）',
    '每天 00:15 检查；休市日可能沿用上个交易日。',
  ];
  if (rate && state.stale) lines.push('最近检查未能更新，当前沿用已验证的汇率。');
  if (state.hasPendingQuote) lines.push('新汇率将在下一条气泡生效，也可以手动刷新。');
  return lines.join('\n');
}

export function createLedgerFx({ document, window, money, toast, scope }) {
  const row = document.createElement('div');
  row.className = 'dshwv-ledger-fx';
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.id = 'dshw-fx-refresh';
  refresh.className = 'dshwv-usage-more';
  const info = document.createElement('button');
  info.type = 'button';
  info.id = 'dshw-fx-info';
  info.className = 'dshwv-fx-info-button';
  info.textContent = 'i';
  info.setAttribute('aria-label', '查看美元和人民币汇率说明');
  const note = document.createElement('div');
  note.id = 'dshw-currency-note';
  note.className = 'dshwv-fx-info';
  note.hidden = true;
  info.setAttribute('aria-controls', note.id);
  info.setAttribute('aria-expanded', 'false');
  row.append(refresh, info);
  document.body.appendChild(note);

  function place() {
    if (note.hidden) return;
    const anchor = info.getBoundingClientRect();
    const box = note.getBoundingClientRect();
    const top = anchor.bottom + box.height + 14 <= window.innerHeight ? anchor.bottom + 6 : anchor.top - box.height - 6;
    note.style.top = Math.max(8, Math.min(top, window.innerHeight - box.height - 8)) + 'px';
    note.style.left = Math.max(8, Math.min(anchor.right - box.width, window.innerWidth - box.width - 8)) + 'px';
  }
  function hide() {
    note.hidden = true;
    info.setAttribute('aria-expanded', 'false');
  }
  let wake;
  function update() {
    clearTimeout(wake);
    const state = money.state();
    const remaining = Math.max(state.cooldownRemainingMs, state.retryAfterMs);
    refresh.disabled = state.refreshing || remaining > 0;
    refresh.textContent = state.refreshing ? '正在检查汇率…' : remaining > 0 ? '汇率刷新冷却中' : '刷新美元汇率';
    if (remaining > 0) wake = setTimeout(update, Math.min(remaining + 1, 2147483647));
    note.textContent = quoteDetails(state);
    place();
  }
  scope.add(money.onChange(update));
  scope.add(() => { clearTimeout(wake); note.remove(); row.remove(); });
  scope.on(refresh, 'click', async event => {
    event.stopPropagation();
    hide();
    const ok = await money.refreshQuote({ force: true, apply: true, reason: 'manual' });
    if (!scope.disposed) toast(ok ? '汇率已刷新，金额显示已同步' : '未取得新汇率，金额仍按可用数据展示');
  });
  scope.on(info, 'click', event => {
    event.stopPropagation();
    if (!note.hidden) { hide(); return; }
    note.hidden = false;
    info.setAttribute('aria-expanded', 'true');
    update();
  });
  scope.on(document, 'pointerdown', event => {
    if (!note.hidden && !note.contains(event.target) && !info.contains(event.target)) hide();
  }, true);
  scope.on(document, 'keydown', event => {
    if (note.hidden || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    hide();
    info.focus({ preventScroll: true });
  }, true);
  scope.on(window, 'resize', place);
  scope.on(document, 'scroll', event => { if (event.target !== note) hide(); }, true);
  return { row, note, hide };
}
