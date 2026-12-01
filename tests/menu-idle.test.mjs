import test from 'node:test';
import assert from 'node:assert/strict';
import { createMenuIdleClose, dialogOpen } from '../desktop/ui/features/widget/menu-idle.js';
import { createScope } from '../desktop/ui/services/scope.js';

function element(name, { layer = null, display = 'block' } = {}) {
  const children = [];
  const node = {
    name, children, parent: null, hidden: false, isConnected: true,
    style: { display, visibility: 'visible' },
    contains(other) { for (let at = other; at; at = at.parent) if (at === node) return true; return false; },
    closest(selector) {
      for (let at = node; at; at = at.parent) if (at.layer && selector.includes('"' + at.layer + '"')) return at;
      return null;
    },
    append(child) { child.parent = node; children.push(child); return child; },
  };
  node.layer = layer;
  return node;
}

function fixture({ delay = 15000, dialogs = [] } = {}) {
  const listeners = {};
  const body = element('body');
  const menu = body.append(element('menu'));
  const menuRow = menu.append(element('menu-row'));
  const rolePanel = body.append(element('role-panel'));
  const roleItem = rolePanel.append(element('role-item'));
  const dropdown = body.append(element('dropdown', { layer: 'dropdown' }));
  const dropdownItem = dropdown.append(element('dropdown-item'));
  const transparent = body.append(element('codex-area'));
  const document = {
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter(item => item !== fn); },
    querySelectorAll: () => dialogs,
  };
  let now = 0;
  const timers = new Map();
  let nextId = 1;
  let open = true;
  let closed = 0;
  let currentDelay = delay;
  const scope = createScope('menu-idle-test');
  const idle = createMenuIdleClose({
    document, scope, regions: () => [menu, rolePanel],
    getDelay: () => currentDelay, isOpen: () => open,
    close: () => { open = false; closed += 1; },
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: id => timers.delete(id),
  });
  const fire = (type, target, extra = {}) => (listeners[type] || []).forEach(fn => fn({ type, target, ...extra }));
  const advance = ms => {
    now += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now && timers.has(id)) { timers.delete(id); timer.fn(); }
  };
  return {
    idle, fire, advance, scope, timers, menuRow, roleItem, dropdownItem, transparent,
    closed: () => closed, setDelay: value => { currentDelay = value; }, setOpen: value => { open = value; },
    listenerCount: () => Object.values(listeners).reduce((sum, list) => sum + list.length, 0),
  };
}

test('an untouched menu closes after the idle delay', () => {
  const f = fixture();
  f.idle.opened();
  f.advance(14999);
  assert.equal(f.closed(), 0);
  f.advance(1);
  assert.equal(f.closed(), 1);
});

test('hovering the menu pauses the countdown and leaving starts it over', () => {
  const f = fixture();
  f.idle.opened();
  f.advance(10000);
  f.fire('pointermove', f.menuRow);
  f.advance(60000);
  assert.equal(f.closed(), 0, 'no countdown while hovered');
  f.fire('pointermove', f.transparent);
  f.advance(14999);
  assert.equal(f.closed(), 0, 'leaving restarts from the full delay');
  f.advance(1);
  assert.equal(f.closed(), 1);
});

test('the role list and dropdowns count as part of the menu', () => {
  const f = fixture();
  f.idle.opened();
  for (const target of [f.roleItem, f.dropdownItem]) {
    f.fire('pointermove', target);
    f.advance(60000);
    assert.equal(f.closed(), 0);
    f.fire('pointermove', f.transparent);
  }
});

test('using the menu restarts the countdown', () => {
  const f = fixture();
  f.idle.opened();
  f.advance(10000);
  f.fire('keydown', f.menuRow);
  f.advance(10000);
  assert.equal(f.closed(), 0);
  f.fire('wheel', f.roleItem);
  f.advance(14999);
  assert.equal(f.closed(), 0);
  f.advance(1);
  assert.equal(f.closed(), 1);
});

test('clicks and typing outside the menu neither close it nor reset the countdown', () => {
  const f = fixture();
  f.idle.opened();
  f.advance(10000);
  f.fire('pointerdown', f.transparent);
  f.fire('keydown', f.transparent);
  assert.equal(f.closed(), 0, 'no outside-click close');
  f.advance(5000);
  assert.equal(f.closed(), 1, 'the original countdown still runs');
});

test('leaving the window ends the hover', () => {
  const f = fixture();
  f.idle.opened();
  f.fire('pointermove', f.menuRow);
  f.fire('pointerout', f.menuRow, { relatedTarget: null });
  f.advance(15000);
  assert.equal(f.closed(), 1);
});

test('an open dialog keeps the menu until it is gone', () => {
  const dialog = element('confirm', { layer: 'dialog' });
  const dialogs = [dialog];
  const f = fixture({ dialogs });
  f.idle.opened();
  f.advance(15000 * 4);
  assert.equal(f.closed(), 0);
  dialog.style.display = 'none';
  f.advance(15000);
  assert.equal(f.closed(), 1);
});

test('0 never closes, and a changed delay applies to the open menu', () => {
  const f = fixture({ delay: 0 });
  f.idle.opened();
  f.advance(10 * 60000);
  assert.equal(f.closed(), 0);
  assert.equal(f.timers.size, 0);
  f.setDelay(5000);
  f.idle.settingsChanged();
  f.advance(5000);
  assert.equal(f.closed(), 1);
});

test('closing the menu another way cancels the countdown', () => {
  const f = fixture();
  f.idle.opened();
  f.setOpen(false);
  f.idle.closed();
  assert.equal(f.timers.size, 0);
  f.advance(60000);
  assert.equal(f.closed(), 0);
});

test('disposing the scope removes every listener and timer', () => {
  const f = fixture();
  f.idle.opened();
  assert.ok(f.listenerCount() > 0);
  f.scope.dispose();
  assert.equal(f.listenerCount(), 0);
  assert.equal(f.timers.size, 0);
});

test('dialogOpen ignores hidden and detached dialogs', () => {
  const visible = element('a');
  const hidden = element('b', { display: 'none' });
  const detached = element('c'); detached.isConnected = false;
  assert.equal(dialogOpen({ querySelectorAll: () => [hidden, detached] }), false);
  assert.equal(dialogOpen({ querySelectorAll: () => [hidden, visible] }), true);
});
