import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bubbleDefaultSubscriptionQueue, bubbleLegacySubscriptionDefault } from '../desktop/ui/shared/bubble-config/defaults.js';

import { renderBubbleRows } from './helpers/bubble-rows.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const widgetSource = fs.readFileSync(path.join(root, 'assets/whale-widget.js'), 'utf8');


const uiCss = fs.readFileSync(path.join(root, 'desktop/ui/whale-widget.css'), 'utf8');

// Matches the inset WhaleRendering.fitFrameToBubble applies: half the 18u stroke
// plus breathing room, measured from the drawn path.
const FIT_INSET_U = 15;

function readShapes() {
  const block = widgetSource.match(/var BUBBLE_SHAPES = \{([\s\S]*?)\n    \};/);
  assert.ok(block, 'assets/whale-widget.js must declare BUBBLE_SHAPES');
  const shapes = {};
  for (const [, name, d] of block[1].matchAll(/(\w+):\s*'([^']+)'/g)) shapes[name] = d;
  return shapes;
}

// Geometry of a centred box, expressed relative to the path's own centre.
function readBox(shapeClass) {
  const selector = shapeClass
    ? new RegExp(`html\\.desktop\\.${shapeClass}\\{--dshw-box-wu:(\\d+);--dshw-box-hu:(\\d+);--dshw-card-wu:(\\d+)`)
    : /html\.desktop\{--dshw-box-wu:(\d+);--dshw-box-hu:(\d+);--dshw-card-wu:(\d+)/;
  const match = uiCss.match(selector);
  assert.ok(match, `ui.css must define the content box for ${shapeClass || 'the default shape'}`);
  return { width: Number(match[1]), height: Number(match[2]), card: Number(match[3]) };
}

const shapes = readShapes();

// The ellipse is centred at (454, 249) with rx 373 / ry 232.
const ELLIPSE = { cx: 454, cy: 249, rx: 373, ry: 232 };

function ellipseHalfWidthAt(dy) {
  const ratio = 1 - (dy / (ELLIPSE.ry - FIT_INSET_U)) ** 2;
  return ratio <= 0 ? 0 : (ELLIPSE.rx - FIT_INSET_U) * Math.sqrt(ratio);
}

test('both bubble shapes are declared and the ellipse is unchanged', () => {
  assert.deepEqual(Object.keys(shapes).sort(), ['ellipse', 'round']);
  assert.equal(
    shapes.ellipse,
    'M 827 248 A 373 232 0 1 0 81 246 A 373 232 0 0 0 301 465 A 57 32 10 0 0 413 484 A 373 232 0 0 0 827 248 Z',
    'the default ellipse geometry must stay byte-identical so upgrading users see no change'
  );
  for (const d of Object.values(shapes)) {
    assert.match(d, /^M [\d.]+ [\d.]+ /, 'each shape is a single closed path starting with a move');
  }
});

test('the elliptical content box fits the ellipse at every corner', () => {
  const box = readBox(null);
  const halfWidth = box.width / 2;
  const halfHeight = box.height / 2;
  // The box is centred on the path, so the binding constraint is its corners.
  const available = ellipseHalfWidthAt(halfHeight);
  assert.ok(
    halfWidth <= available,
    `content box ${box.width}u wide needs ${halfWidth}u at dy=${halfHeight}u but the ellipse only offers ${available.toFixed(1)}u`
  );
});

test('the elliptical box is no smaller than it needs to be', () => {
  // Guards against silently shrinking the bubble to hide a regression.
  const box = readBox(null);
  assert.ok(box.width >= 400 && box.height >= 280, `ellipse content box ${box.width}x${box.height}u regressed below the reviewed size`);
  assert.ok(box.card * 2 + 20 <= box.width, `two ${box.card}u cards plus a gap must fit inside ${box.width}u`);
});

test('the rounded shape offers strictly more room than the ellipse', () => {
  const ellipse = readBox(null);
  const round = readBox('dshw-shape-round');
  assert.ok(round.width > ellipse.width, `rounded box ${round.width}u must be wider than the ellipse ${ellipse.width}u`);
  assert.ok(round.card > ellipse.card, `rounded card ${round.card}u must be wider than the ellipse ${ellipse.card}u`);
  assert.ok(round.card * 2 + 20 <= round.width, `two ${round.card}u cards plus a gap must fit inside ${round.width}u`);
});

test('the rounded path encloses the rounded content box', () => {
  // The rounded body spans x 81..827 / y 15..479 with a 150u corner radius, and
  // the tail notch dips to y=502. Check the box corners against those bounds.
  const box = readBox('dshw-shape-round');
  const left = 81 + FIT_INSET_U;
  const right = 827 - FIT_INSET_U;
  const top = 15 + FIT_INSET_U;
  const bottom = 479 - FIT_INSET_U;
  const centreY = (top + bottom) / 2;
  const radius = 150 - FIT_INSET_U;

  const halfWidth = box.width / 2;
  const halfHeight = box.height / 2;
  const centreX = (left + right) / 2;
  assert.ok(Math.abs(centreY - 249) < 12, `box centre ${centreY} drifted from the path centre`);

  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      const x = centreX + sx * halfWidth;
      const y = centreY + sy * halfHeight;
      assert.ok(x > left && x < right && y > top && y < bottom, `corner (${x}, ${y}) left the body bounds`);
      // A corner point is only governed by the arc when it sits past the arc
      // centre on both axes; otherwise the straight edges already contain it.
      const inCornerX = sx < 0 ? x < left + radius : x > right - radius;
      const inCornerY = sy < 0 ? y < top + radius : y > bottom - radius;
      if (!inCornerX || !inCornerY) continue;
      const arcX = sx < 0 ? left + radius : right - radius;
      const arcY = sy < 0 ? top + radius : bottom - radius;
      const distance = Math.hypot(x - arcX, y - arcY);
      assert.ok(distance <= radius, `corner (${x}, ${y}) is ${distance.toFixed(1)}u from its arc centre, past the ${radius}u radius`);
    }
  }
});

test('the subscription default shows one large quota per click', () => {
  const steps = bubbleDefaultSubscriptionQueue();
  assert.equal(steps.length, 2, '5-hour and weekly windows each get a click');
  const quotas = step => step.modules.filter(module => module.type === 'quota');
  assert.deepEqual(quotas(steps[0]).map(module => module.windowDurationMins), [300, 300]);
  assert.deepEqual(quotas(steps[1]).map(module => module.windowDurationMins), [10080, 10080]);
  assert.equal(steps.flatMap(step => step.modules).some(module => module.quotaStyle === 'meter'), false,
    'layout D uses a large number, not the two-column meter cards');
  assert.deepEqual(quotas(steps[0]).map(module => module.size), [30, 4]);
  assert.deepEqual(quotas(steps[1]).map(module => module.size), [30, 4]);
});

test('fitting measures against the svg, not the path that is still scaled down', () => {
  assert.match(fs.readFileSync(new URL('../desktop/ui/services/rendering.js', import.meta.url), 'utf8'), /path\.ownerSVGElement \|\| path\)\.getScreenCTM/);
});

test('both subscription steps share one layout', () => {
  const shape = step => step.modules.map(({ type, size, row, bold }) => [type, size, row, bold]);
  const [short, weekly] = bubbleDefaultSubscriptionQueue();
  assert.deepEqual(shape(short), shape(weekly));
  assert.deepEqual(short.modules.map(module => module.text || module.tpl),
    ['Codex 额度剩余', '5h', '{quota_left_round}', '距离重置', '{quota_reset}']);
  assert.equal(weekly.modules[1].text, '7d');
});

test('the earlier single-window default migrates to the aligned layout', () => {
  const step = label => ({ kind: 'custom', modules: [
    { type: 'text', text: label + '剩余', size: 4 },
    { type: 'quota', windowDurationMins: 300, size: 20, tpl: '{quota_left_round}' },
    { type: 'quota', windowDurationMins: 300, size: 3, tpl: '{quota_reset_short}后重置' },
    { type: 'source', size: 2, tpl: '{source_line}' },
  ] });
  assert.equal(bubbleLegacySubscriptionDefault([step('5 小时'), step('每周')]), true);
  assert.equal(bubbleLegacySubscriptionDefault(bubbleDefaultSubscriptionQueue()), false);
});

test('the title badge sits on the baseline and the consumption layout migrates', () => {
  const rendered = renderBubbleRows(bubbleDefaultSubscriptionQueue()[0].modules);
  assert.ok(rendered.nodes.some(node => node.classList.contains('dshwv-mod-badge')));
  const [short, weekly] = bubbleDefaultSubscriptionQueue();
  assert.equal(short.modules[0].size, 11);
  assert.equal(short.modules[1].role, 'badge');
  assert.equal(short.modules[1].size, 1);
  assert.equal(bubbleLegacySubscriptionDefault([short, weekly]), false);
  const older = [short, weekly].map(step => {
    const copy = JSON.parse(JSON.stringify(step));
    copy.modules[0].text = 'Codex 额度消耗';
    copy.modules[2].tpl = '{quota_used_round}';
    copy.modules[1].size = 2;
    return copy;
  });
  assert.equal(bubbleLegacySubscriptionDefault(older), true);
});

test('the remaining-share badge layout migrates to the consumption title', () => {
  const step = (badge, minutes) => ({ kind: 'custom', modules: [
    { type: 'text', text: 'Codex 额度', size: 8, bold: true, row: 1 },
    { type: 'text', text: badge, size: 2, bold: true, row: 1 },
    { type: 'quota', windowDurationMins: minutes, size: 20, tpl: '{quota_left_round}' },
    { type: 'text', text: '距离充值', size: 2, bold: true, row: 2 },
    { type: 'quota', windowDurationMins: minutes, size: 4, tpl: '{quota_reset_short}', row: 2 },
  ] });
  assert.equal(bubbleLegacySubscriptionDefault([step('5h', 300), step('7d', 10080)]), true);
  assert.equal(bubbleLegacySubscriptionDefault(bubbleDefaultSubscriptionQueue()), false);
});

test('the layout with a title per window migrates to the badge layout', () => {
  const step = (label, minutes, countdown) => ({ kind: 'custom', modules: [
    { type: 'text', text: label, size: 8, bold: true },
    { type: 'quota', windowDurationMins: minutes, size: 20, rgb: 'indigo', quietStale: true, tpl: '{quota_left_round}' },
    { type: 'text', text: '距离充值', size: 2, bold: true, row: 1 },
    { type: 'quota', windowDurationMins: minutes, size: 4, bold: true, ul: true, tpl: countdown, row: 1 },
  ] });
  const previous = [step('5 小时额度', 300, '{quota_reset}'), step('每周额度', 10080, '{quota_reset_short}')];
  assert.equal(bubbleLegacySubscriptionDefault(previous), true);
  previous[0].modules[0].text = '我的额度';
  assert.equal(bubbleLegacySubscriptionDefault(previous), false, 'an edited title is the user\'s own and stays');
});

test('the previous stacked default is still detected and migrated', () => {
  assert.equal(bubbleLegacySubscriptionDefault([{ kind: 'custom', modules: [
    { type: 'plan', quotaStyle: 'header', tpl: '{plan_name}' },
    { type: 'quota', quotaStyle: 'meter', windowDurationMins: 300, row: 1 },
    { type: 'quota', quotaStyle: 'meter', windowDurationMins: 10080, row: 2 },
  ] }]), true);
});

test('row wrapping follows the selected shape instead of a fixed 560u', () => {
  const modules = [{ type: 'text', text: 'wide row' }];
  const ellipse = renderBubbleRows(modules, { boxWidth: 505, scrollWidth: 600 });
  const round = renderBubbleRows(modules, { boxWidth: 655, scrollWidth: 600 });
  assert.equal(ellipse.parent.children[0].classList.contains('dshwv-mod-wrap'), true);
  assert.equal(round.parent.children[0].classList.contains('dshwv-mod-wrap'), false);
});

test('the frame scale is applied to the frame, never to .dshwv-text', () => {
  assert.match(uiCss, /\.desktop \.dshwv-frame\{transform:scale\(var\(--dshw-fit,1\)\)/);
  assert.doesNotMatch(uiCss, /\.desktop \.dshwv-text\{[^}]*dshw-fit/, 'scaling .dshwv-text would break the mirror transform assertions');
});

test('the content box replaces the old 66%/64% rectangle', () => {
  assert.match(uiCss, /\.desktop \.dshwv-text\{width:calc\(var\(--dshw-u\) \* var\(--dshw-box-wu\)\)/);
  assert.doesNotMatch(uiCss, /\.desktop \.dshwv-text\{[^}]*width:\s*66%/);
});

test('no custom property on <html> may reference --dshw-u', () => {
  // A var() inside a custom property resolves against the same element only.
  // --dshw-u is declared on .dshwv-pop, so indirection through <html> would be
  // invalid at computed-value time and silently fall back to width:auto.
  for (const [, block] of uiCss.matchAll(/html\.desktop[^{]*\{([^}]*)\}/g)) {
    assert.doesNotMatch(block, /--[\w-]+:[^;{}]*var\(--dshw-u\)/,
      'html.desktop must only carry plain design-unit numbers: ' + block.slice(0, 90));
  }
});

test('countdown and badge roles create one unbroken shared row', () => {
  const { parent, nodes } = renderBubbleRows(bubbleDefaultSubscriptionQueue()[0].modules);
  assert.equal(parent.children.length, 3);
  assert.ok(parent.children[0].classList.contains('dshwv-trowline-fixed'));
  assert.ok(parent.children[2].classList.contains('dshwv-trowline-fixed'));
  assert.ok(nodes.some(node => node.classList.contains('dshwv-mod-countdown')));
  assert.equal(nodes.some(node => node.style.minWidth), false);
});

test('resize delivery schedules a single fit per connected bubble and ignores removed frames', async t => {
  const frames = [];
  let deliver, measurements = 0;
  const originals = { ResizeObserver: globalThis.ResizeObserver, requestAnimationFrame: globalThis.requestAnimationFrame };
  t.after(() => {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.ResizeObserver = class { constructor(listener) { deliver = listener; } };
  globalThis.requestAnimationFrame = handler => frames.push(handler);
  await import('../desktop/ui/services/rendering.js');
  const frame = { isConnected: true, closest() { measurements++; return null; } };
  const detached = { ...frame };
  const resize = parentElement => ({ target: { parentElement } });
  deliver([resize(frame), resize(detached)]);
  deliver([resize(frame), resize(null)]);
  assert.equal(measurements, 0);
  assert.equal(frames.length, 1);
  detached.isConnected = false;
  frames.shift()();
  assert.equal(measurements, 1);
  deliver([resize(frame)]);
  frames.shift()();
  assert.equal(measurements, 2);
});
