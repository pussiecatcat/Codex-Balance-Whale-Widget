import test from 'node:test';
import assert from 'node:assert/strict';
import { createScope } from '../desktop/ui/services/scope.js';
import { createLedgerFx, quoteDetails } from '../desktop/ui/features/widget/ledger-fx.js';
import { createMoneyState } from '../desktop/ui/services/money.js';

test('exchange explanation distinguishes the displayed quote from a pending background update', async () => {
  let usdCny = 6.5;
  const money = createMoneyState({
    loadQuote: async () => ({
      usdCny, date: '2026-09-15', retrievedAt: '2026-09-15T16:20:00Z', checkedAt: '2026-09-15T16:55:00Z',
    }),
  });
  assert.match(quoteDetails(money.state()), /暂无可用汇率/);
  await money.refreshQuote({ apply: true });
  usdCny = 7.5;
  await money.refreshQuote({ apply: false, reason: 'timer' });
  const details = quoteDetails(money.state());
  assert.match(details, /1 美元 = 6\.5 人民币/);
  assert.doesNotMatch(details, /7\.5 人民币/);
  assert.match(details, /最近成功获取：.*00:20/);
  assert.match(details, /最近检查：.*00:55.*北京时间/);
  assert.match(details, /下一条气泡/);
  money.applyLatestQuote();
  assert.match(quoteDetails(money.state()), /1 美元 = 7\.5 人民币/);
  assert.doesNotMatch(quoteDetails(money.state()), /下一条气泡/);
});

test('a failed manual lookup keeps the last usable quote and explains its age without leaking errors', async () => {
  const money = createMoneyState({
    loadQuote: async ({ force }) => {
      if (force) throw new Error('internal-provider-details');
      return { usdCny: 7, date: '2026-09-15', retrievedAt: '2026-09-15T00:00:00Z' };
    },
  });
  await money.refreshQuote({ apply: true });
  assert.equal(await money.refreshQuote({ force: true, apply: true, reason: 'manual' }), false);
  const details = quoteDetails(money.state());
  assert.match(details, /1 美元 = 7 人民币/);
  assert.match(details, /沿用已验证的汇率/);
  assert.doesNotMatch(details, /internal-provider-details/);
});

test('a ledger that closes during a request removes its handlers, pending timer and late toast', async () => {
  class Element extends EventTarget {
    children = [];
    style = {};
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    setAttribute(key, value) { this[key] = value; }
    remove() { this.removed = true; }
    getBoundingClientRect() { return { top: 30, bottom: 50, right: 180, width: 150, height: 120 }; }
  }
  const document = Object.assign(new Element(), { body: new Element(), createElement: () => new Element() });
  const window = Object.assign(new EventTarget(), { innerHeight: 320, innerWidth: 240 });
  const scope = createScope('ledger-test');
  let finish, calls = 0;
  const toasts = [];
  const money = createMoneyState({ loadQuote: async () => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  } });
  const { row, note } = createLedgerFx({ window, document, scope, money, toast: value => toasts.push(value) });
  const [refresh, info] = row.children;
  info.dispatchEvent(new Event('click'));
  assert.equal(note.hidden, false);
  assert.equal(info['aria-expanded'], 'true');
  refresh.dispatchEvent(new Event('click'));
  await Promise.resolve();
  assert.equal(note.hidden, true);
  assert.equal(refresh.disabled, true);
  const before = note.textContent;
  scope.dispose();
  assert.ok(note.removed && row.removed);
  finish({ usdCny: 7, date: '2026-09-15', retrievedAt: '2026-09-15T00:00:00Z', cooldownRemainingMs: 15000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(money.state().quote.usdCny, 7);
  assert.deepEqual(toasts, []);
  assert.equal(note.textContent, before);
  info.dispatchEvent(new Event('click'));
  refresh.dispatchEvent(new Event('click'));
  await Promise.resolve();
  assert.equal(note.hidden, true);
  assert.equal(calls, 1);
});
