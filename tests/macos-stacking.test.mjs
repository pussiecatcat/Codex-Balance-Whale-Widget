import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createModeController } = require('../desktop/mode-controller.cjs');
const { normalizeHostState } = require('../desktop/host-state.cjs');

function macFixture({ focused = false } = {}) {
  const calls = [];
  let appFocused = focused;
  const window = {
    isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    setBounds: () => {}, setPosition: () => {},
    setAlwaysOnTop: (flag, level) => calls.push(flag ? 'float:' + level : 'normal'),
    moveAbove: id => calls.push('above:' + id),
    webContents: { send: () => {} },
  };
  const controller = createModeController({
    getWindow: () => window, getQuitting: () => false, initialMode: 'follow-codex', dataDir: '/test',
    normalizedHost: normalizeHostState, platform: 'darwin', read: () => ({}), save: () => {},
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1470, height: 900 } }) },
    isAppFocused: () => appFocused,
  });
  let serial = 0;
  const host = patch => controller.setHost({
    hostAlive: true, hostPid: 9, window: '3006', visible: true, attached: true,
    bounds: { x: 0, y: 33, width: 800, height: 600 }, serial: ++serial, ...patch,
  });
  return { calls, host, controller, focus: value => { appFocused = value; } };
}

test('the probe stacking hints survive normalization on macOS', () => {
  const host = normalizeHostState({ hostAlive: true, hostFrontmost: true, overlayPlaced: false }, { platform: 'darwin' });
  assert.equal(host.hostFrontmost, true);
  assert.equal(host.overlayPlaced, false);
  const unknown = normalizeHostState({ hostAlive: true, overlayPlaced: null }, { platform: 'darwin' });
  assert.equal(unknown.hostFrontmost, false);
  assert.equal(unknown.overlayPlaced, null);
});

test('while Codex is the active app the overlay keeps floating', async () => {
  const f = macFixture();
  await f.host({ hostFrontmost: true, overlayPlaced: null });
  assert.deepEqual(f.calls, []);
});

test('another active app drops the overlay to the Codex window layer', async () => {
  const f = macFixture();
  await f.host({ hostFrontmost: false, overlayPlaced: null });
  assert.deepEqual(f.calls, ['normal', 'above:window:3006:0']);
  // Already directly above Codex: nothing to do.
  await f.host({ hostFrontmost: false, overlayPlaced: true });
  assert.deepEqual(f.calls, ['normal', 'above:window:3006:0']);
  // Something got between the overlay and Codex: reorder, level unchanged.
  await f.host({ hostFrontmost: false, overlayPlaced: false });
  assert.deepEqual(f.calls, ['normal', 'above:window:3006:0', 'above:window:3006:0']);
});

test('reactivating Codex floats the overlay again', async () => {
  const f = macFixture();
  await f.host({ hostFrontmost: false });
  await f.host({ hostFrontmost: true });
  assert.deepEqual(f.calls, ['normal', 'above:window:3006:0', 'float:floating']);
  await f.host({ hostFrontmost: true });
  assert.equal(f.calls.length, 3, 'the level is only set on a change');
});

test('the overlay is left alone while the widget itself is the active app', async () => {
  const f = macFixture({ focused: true });
  await f.host({ hostFrontmost: false, overlayPlaced: false });
  assert.deepEqual(f.calls, []);
  f.focus(false);
  await f.host({ hostFrontmost: false, overlayPlaced: false });
  assert.deepEqual(f.calls, ['normal', 'above:window:3006:0']);
});

test('a hidden Codex window or an unusable window id never reorders the overlay', async () => {
  const f = macFixture();
  await f.host({ hostFrontmost: false, visible: false });
  assert.deepEqual(f.calls, []);
  await f.host({ hostFrontmost: false, window: '0' });
  assert.deepEqual(f.calls, ['normal']);
});

test('a Codex window that vanished before moveAbove does not break host updates', async () => {
  const window = { isDestroyed: () => false, setAlwaysOnTop: () => {}, moveAbove: () => { throw new Error('Invalid media source id'); }, webContents: { send: () => {} } };
  const controller = createModeController({
    getWindow: () => window, getQuitting: () => false, initialMode: 'follow-codex', dataDir: '/test',
    normalizedHost: normalizeHostState, platform: 'darwin', screen: { getPrimaryDisplay: () => ({ workArea: {} }) },
  });
  await assert.doesNotReject(controller.setHost({ hostAlive: true, window: '3006', visible: true, hostFrontmost: false }));
});

test('switching back to follow mode re-applies the layer for the current host', async () => {
  const f = macFixture();
  await f.host({ hostFrontmost: false });
  f.controller.setMode('standalone');
  f.calls.length = 0;
  f.controller.setMode('follow-codex');
  await new Promise(resolve => setImmediate(resolve));
  // Follow mode starts floating, then the replayed host (another app active)
  // drops it back above the Codex window.
  assert.deepEqual(f.calls, ['float:floating', 'normal', 'above:window:3006:0']);
});

test('Windows hosts never touch the macOS stacking path', async () => {
  const calls = [];
  const window = { isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 1, height: 1 }), setBounds() {}, setPosition() {},
    setAlwaysOnTop: () => calls.push('top'), moveAbove: () => calls.push('above'), webContents: { send() {} } };
  const controller = createModeController({
    getWindow: () => window, getQuitting: () => false, initialMode: 'follow-codex', dataDir: '/test',
    normalizedHost: normalizeHostState, platform: 'win32', usesWindowShape: false, screen: {},
  });
  await controller.setHost({ hostAlive: true, window: '42', visible: true, attached: true, hostFrontmost: false, overlayPlaced: false, mode: 'follow-codex' });
  assert.deepEqual(calls, []);
});
