// Closes the widget menu after it has been left alone for a while
// (size.menuIdleCloseMs). The rule matches the bubble's idle close: hovering the
// menu or one of its panels pauses the countdown, leaving starts it over, and
// using the menu restarts it.
//
// This is a timeout, not the outside-click close docs/decisions/OUTSIDE-CLICK.md
// rejects: clicks and typing elsewhere neither close the menu nor reset it.
// While a dialog or editor opened from the menu is showing, the menu waits.

// Dialogs and editors that may hold a draft. The menu never closes under them.
const DIALOGS = [
  '[data-whale-layer="dialog"]', '[data-whale-layer="nestedDialog"]', '[data-whale-layer="editor"]',
  '.dshwv-bubmask', '.dshwv-audiomask', '.dshwv-cropmask', '.dshwv-confirmmask', '.dshwv-snapmask',
  '.dshwv-resmask', '.dshwv-usage-mask', '.dshwv-qedit', '.whale-settings-panel',
].join(',');

function shown(element) {
  if (!element || element.hidden || element.isConnected === false) return false;
  const view = element.ownerDocument?.defaultView;
  const style = view?.getComputedStyle ? view.getComputedStyle(element) : element.style;
  return style?.display !== 'none' && style?.visibility !== 'hidden';
}

export function dialogOpen(document) {
  for (const element of document.querySelectorAll(DIALOGS)) if (shown(element)) return true;
  return false;
}

export function createMenuIdleClose({
  document, scope, regions, getDelay, isOpen, close,
  isBusy = () => dialogOpen(document),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id),
}) {
  let timer = null;
  let active = false;
  let hovered = false;

  // Dropdowns and popovers opened from the menu live outside its box.
  const inside = target => !!target && (regions().some(region => region?.contains?.(target))
    || !!target.closest?.('[data-whale-layer="dropdown"],[data-whale-layer="popover"]'));

  function clear() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }
  function arm() {
    clear();
    const delay = Number(getDelay());
    if (!active || hovered || !(delay > 0)) return;
    timer = setTimer(fire, delay);
  }
  function fire() {
    timer = null;
    if (!active) return;
    if (!isOpen()) { active = false; return; }
    if (isBusy()) { arm(); return; }
    active = false;
    close();
  }

  scope.on(document, 'pointermove', event => {
    const now = inside(event.target);
    if (now === hovered) return;
    hovered = now;
    arm();
  }, true);
  // Leaving the window entirely (relatedTarget null) ends the hover.
  scope.on(document, 'pointerout', event => {
    if (!event.relatedTarget && hovered) { hovered = false; arm(); }
  }, true);
  for (const type of ['pointerdown', 'keydown', 'wheel', 'input']) {
    scope.on(document, type, event => { if (inside(event.target)) arm(); }, true);
  }
  scope.add(clear);

  return {
    opened() { active = true; arm(); },
    closed() { active = false; hovered = false; clear(); },
    // A new delay applies from now on, not only to the next opening.
    settingsChanged() { if (active) arm(); },
  };
}
