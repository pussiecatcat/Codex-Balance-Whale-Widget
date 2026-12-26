import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

// Settings and the companion have distinct documents and preload capabilities.
// Use the actual IPC launcher, and wait for the requested page, not just a HWND.
export function createSettingsDriver({ window, settingsWindow }) {
  const current = () => {
    const win = settingsWindow();
    return win && !win.isDestroyed() ? win : null;
  };
  const evaluate = script => current().webContents.executeJavaScript(script, true);
  async function until(predicate, description) {
    const deadline = Date.now() + 8500;
    do {
      if (await predicate()) return;
      await delay(50);
    } while (Date.now() < deadline);
    const w = current();
    const state = w ? { visible: w.isVisible(), minimized: w.isMinimized(), loading: w.webContents.isLoading(), url: w.webContents.getURL().split('#').at(-1) } : 'absent';
    throw new Error('Settings window timed out: ' + description + ' ' + JSON.stringify(state));
  }
  const wait = (script, name) => until(() => evaluate(script), name);
  async function open(page) {
    const launched = await window.webContents.executeJavaScript(`window.whaleDesktop.openSettings(${JSON.stringify(page)})`, true);
    assert.equal(launched, true, 'settings launch acknowledged');
    await until(() => current()?.isVisible() && !current().isMinimized() && !current().webContents.isLoading(), 'window ready');
    // state.page changes before IPC finishes. A generic row may still
    // belong to the previous page until its replacement is rendered.
    const anchor = { appearance: 'ui.displayCurrency', api: 'api.baseUrl', sound: 'usage.taskEndOn', bubble: 'ui.bubbleShape' }[page];
    const marker = page === 'providers' ? "document.querySelector('#set-providers .set-provider-card')" : row(anchor);
    await wait(`window.__whaleSettingsTest?.state.page === ${JSON.stringify(page)} && !!${marker}`, page);
  }
  const row = id => `[...document.querySelectorAll('.set-row')].find(el=>el.querySelector('.set-id')?.textContent===${JSON.stringify(id)})`;
  async function change(id, value) {
    const ok = await evaluate(`(() => {
      const input=${row(id)}?.querySelector('select,input');
      if(!input || input.disabled)return false;
      const value=${JSON.stringify(value)};
      if(input.type==='checkbox') input.checked=value; else input.value=String(value);
      input.dispatchEvent(new Event('change',{bubbles:true}));
      return true;
    })()`);
    assert.ok(ok, 'editable setting ' + id);
  }
  async function save() {
    await evaluate("document.getElementById('set-save').click()");
    await wait('!__whaleSettingsTest.state.saving && !__whaleSettingsTest.anyDirty()', 'save complete');
  }
  async function close() {
    if (!current()) return;
    current().close();
    await until(() => !current(), 'close');
    window.focus();
  }
  return { open, current, evaluate, wait, row, change, save, close };
}

// A tall reminder or ledger can scroll independently from the desktop.
// Wait for an actual hit target, including the end of a slide transition.
export async function clickWidgetControl(ev, clickAt, selector) {
  const point = await ev(`new Promise((resolve, reject) => {
    const control = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(el => el.checkVisibility({opacityProperty:true}));
    if (!control) { reject(new Error('missing visible control')); return; }
    control.scrollIntoView({block:'nearest', behavior:'instant'});
    let previous, stable = 0;
    const deadline = performance.now() + 2500;
    function sample() {
      const r = control.getBoundingClientRect(), menu = control.closest('.dshwv-menu');
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(Math.round(x), Math.round(y));
      const current = [r.x, r.y, r.width, r.height];
      if (previous && current.every((v,i) => Math.abs(v - previous[i]) < .05)
        && (!menu || getComputedStyle(menu).opacity === '1') && control.contains(hit)) stable++;
      else stable = 0;
      previous = current;
      if (stable >= 3) resolve({x, y, width:innerWidth, height:innerHeight});
      else if (performance.now() >= deadline) reject(new Error('control never became clickable: ' + ${JSON.stringify(selector)}));
      else requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  })`);
  assert.ok(point.x > 0 && point.y > 0 && point.x < point.width && point.y < point.height, 'control is inside the viewport: ' + selector);
  await clickAt(point);
}
