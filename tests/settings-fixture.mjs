import { LABELS } from '../desktop/ui/shared/labels.js';
// 设置窗口的交互与渲染检查，在 Electron 主进程内运行。
//
// 由 tests/settings-window-smoke.mjs 启动，使用隔离的临时数据目录。
// 它验证的是真实渲染与真实点击，不是对源码字符串的匹配。
import fs from 'node:fs';
import path from 'node:path';

async function verifyReminderSaves({ ev, widgetEv, wait, check, service }) {
  const preview = () => widgetEv(`(() => {
    const mask = window.__dshwRemindMask;
    if (!mask?.isConnected) return null;
    const box = mask.querySelector('.dshwv-bubpvbox');
    return { text: box.innerText, rows: box.querySelectorAll('.dshwv-pvrow').length,
      error: !!mask.querySelector('[role=alert]:not([hidden])') };
  })()`);
  const press = label => widgetEv(`(() => {
    const button = [...window.__dshwRemindMask.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)});
    button.click();
  })()`);
  const close = async label => {
    await press(label);
    await wait(async () => !(await preview()), '提醒编辑器关闭');
  };
  // Leave a different duration pending. A separate editor must not silently
  // change the baseline of the draft while we navigate between pages.
  await ev('__whaleSettingsTest.go("sound")');
  await ev(`(() => {
    const row = [...document.querySelectorAll('.set-row')].find(r => r.querySelector('.set-id')?.textContent === 'size.turnCostCloseMs');
    const input = row.querySelector('input[type=number]');
    input.value = '17';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  for (const [page, id, kind] of [
    ['api', 'usage.reminderModules', 'turnCost'], ['api', 'usage.alertModules', 'alert'],
    ['api', 'usage.budgetModules', 'budget'], ['sound', 'usage.events.question', 'question'],
    ['sound', 'usage.events.approval', 'approval'],
  ]) {
    const open = async () => {
      await ev(`__whaleSettingsTest.go(${JSON.stringify(page)})`);
      await ev(`(() => {
        const row = [...document.querySelectorAll('.set-row')].find(r => r.querySelector('.set-id')?.textContent === ${JSON.stringify(id)});
        row.closest('.set-editor-card').querySelector('.set-editor-open').click();
      })()`);
      return wait(preview, id + ' 打开');
    };
    const before = await open();
    const original = await service.load();
    await widgetEv(`(() => {
      const mask = window.__dshwRemindMask;
      [...mask.querySelectorAll('.dshwv-bubpal .dshwv-palchip')].find(b => b.textContent.trim() === '文本').click();
    })()`);
    const draft = await wait(async () => {
      const now = await preview();
      return now?.rows === before.rows + 1 && now;
    }, id + ' 新增文本');
    if (kind === 'turnCost') {
      await widgetEv(`window.__dshwRemindMask.querySelector('input[type=number]').value = '13'`);
      service.failpoint = stage => { if (stage === 'after-size') throw new Error('模拟第二个文件写入失败'); };
      try {
        await press('保存');
        await wait(async () => (await preview())?.error, '失败时保留草稿并提示');
        check((await preview()).text === draft.text && (await service.load()).revision === original.revision,
          '保存失败时设置回滚、草稿保留，可直接重试');
      } finally { service.failpoint = null; }
    }
    await close('保存');
    const saved = await service.load();
    const lines = (saved.usage[kind] || saved.usage.events[kind]).lines;
    check(lines.length === draft.rows && saved.revision !== original.revision, id + ' 写入真实配置');
    const reopened = await open();
    check(reopened.text === draft.text && reopened.rows === draft.rows, id + ' 重开保留新内容');
    await close('取消');
    check((await service.load()).revision === saved.revision, id + ' 取消不写入');
  }
  await ev('__whaleSettingsTest.go("sound")');
  await ev('__whaleSettingsTest.save()');
  check(await ev('!document.getElementById("set-conflicts").hidden') && (await service.load()).size.turnCostCloseMs === 13000,
    '原页面旧草稿与独立编辑器冲突时不能覆盖已保存的 13 秒');
  await ev('__whaleSettingsTest.revert()');
  check(await ev('__whaleSettingsTest.state.baseline.size.turnCostCloseMs === 13000 && !__whaleSettingsTest.anyDirty()'),
    '撤销旧草稿后显示独立编辑器保存的最新值');
}

// Exercise the replacement settings window with configured values rather than
// passing a masking assertion just because all private fields were empty.
async function checkPrivateSettingsAndCurrency({ ev, widgetEv, wait, check, dispatcher, dataDir }) {
  const config = dispatcher.whale.config;
  if (path.resolve(config.codexHome) !== path.join(path.resolve(dataDir), 'fixture-codex') ||
      path.resolve(config.dataDir) !== path.resolve(dataDir)) throw new Error('Expected isolated settings fixture');
  const original = config.load();
  const secret = {
    baseUrl: 'https://private-settings-fixture.invalid/v1', keyEnv: 'PRIVATE_SETTINGS_FIXTURE_KEY',
    dashboardUrl: 'https://private-settings-fixture.invalid/billing',
    models: { ...original.models, PRIVATE_SETTINGS_FIXTURE_MODEL: { input: 1, cachedInput: 0.1, output: 3 } },
  };
  const row = id => `[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent===${JSON.stringify(id)})`;
  const change = async (id, selector, value) => {
    await ev(`(() => {const input=${row(id)}.querySelector('${selector}'); input.value=${JSON.stringify(value)}; input.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await ev('__whaleSettingsTest.save()');
    check(await ev('!__whaleSettingsTest.anyDirty()'), id + ' 修改后保存成功 ' + value);
  };
  try {
    config.save(secret);
    await ev('__whaleSettingsTest.go("api")');
    const text = await ev(`document.body.innerText + JSON.stringify([...document.querySelectorAll('input')].map(i=>[i.value,i.placeholder,i.title]))`);
    const reply = (await dispatcher.dispatch('/api/config')).body;
    check(JSON.parse(reply).configured?.baseUrl === true && !/private[-_]settings[-_]fixture/i.test(reply),
      '已配置接口的公开读取仅提供配置标记');
    check(!/private[-_]settings[-_]fixture/i.test(text) && await ev(`['api.baseUrl','api.keyEnv','api.dashboardUrl'].every(id =>
      [...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent===id)?.querySelector('input')?.value==='')`),
      '独立设置窗口不会回显已配置的私密值');
    await change('api.refreshSeconds', 'input[type=number]', '97');
    const next = config.load();
    check(next.refreshSeconds === 97 && Object.keys(secret).every(key => JSON.stringify(next[key]) === JSON.stringify(secret[key])),
      '只保存刷新间隔时保留原地址、密钥环境变量、面板和模型价格');
  } finally { config.store.writeCodex(original); config.invalidate(); }

  await ev('__whaleSettingsTest.go("appearance")');
  const display = async currency => {
    await change('ui.displayCurrency', 'select', currency);
    await wait(async () => await widgetEv(`WhaleMoney.state().displayCurrency===${JSON.stringify(currency)}`), '挂件切换到 ' + currency);
    await wait(() => JSON.parse(fs.readFileSync(path.join(dataDir, 'ui-state.json'), 'utf8'))['dshw-display-currency'] === currency, '显示币种写入磁盘');
  };
  await display('USD');
  await widgetEv('__whaleRenderTest.refresh(true)');
  await widgetEv("__whaleRenderTest.scene([{type:'balance',tpl:'余额 {balance_api}'}],0)");
  await wait(async () => await widgetEv('!__whaleRenderTest.status().switching && __whaleRenderTest.status().shown'), '余额窗口已显示');
  const front = `document.querySelector('.dshwv-frame[data-buffer="' + __whaleRenderTest.status().front + '"]')`;
  await widgetEv(`window.__currencyFrame=${front};window.__currencyNodes=[...__currencyFrame.childNodes]; true`);
  const text = () => widgetEv(front + '.textContent');
  check(/\$\s*12\.35/.test(await text()), '余额按美元显示为 12.35');
  await display('CNY');
  check(/¥\s*82\.86/.test(await text()), '独立设置页切换人民币后按固定汇率显示 82.86');
  await display('USD');
  check(/\$\s*12\.35/.test(await text()) && await widgetEv(`__currencyFrame===${front} && __currencyNodes.length>0 && __currencyNodes.every((node,i)=>node===__currencyFrame.childNodes[i])`),
    '来回切换币种不替换气泡内容节点，美元金额不变');
  await widgetEv('__whaleRenderTest.close()');
}

export async function verifySettingsWindow({ window, settingsWindow, openSettingsWindow, dispatcher, dataDir, errors, output }) {
  const checks = [];
  const notes = [];
  const shotDir = output || path.join(dataDir, 'settings-shots');
  fs.mkdirSync(shotDir, { recursive: true });
  const check = (ok, message) => { checks.push((ok ? 'PASS ' : 'FAIL ') + message); if (!ok) notes.push(message); return ok; };

  const wait = async (target, label, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await target();
      if (value) return value;
      if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };

  let current = null;
  const ev = code => current.webContents.executeJavaScript(code, true);
  const waitFor = (code, label) => wait(async () => await ev(code), label);

  const shoot = async name => {
    const image = await current.webContents.capturePage();
    const file = path.join(shotDir, name + '.png');
    fs.writeFileSync(file, image.toPNG());
    return file;
  };

  // ── 打开：单实例，重复点击只置前 ──────────────────────────────────────
  const first = openSettingsWindow();
  await wait(() => settingsWindow() && !settingsWindow().isDestroyed(), 'settings window to exist');
  current = await wait(() => {
    const win = settingsWindow();
    return win && !win.isDestroyed() && !win.webContents.isLoading() ? win : null;
  }, 'settings window to load');

  await wait(() => current.isVisible() && !current.isMinimized(), '首次打开即可看到设置窗口');
  check(current === first, '只点一次就显示初始设置窗口');
  const second = openSettingsWindow();
  check(second === first, '重复打开设置返回同一个窗口，不叠加第二个');
  const windowCount = (await import('electron')).BrowserWindow.getAllWindows().length;
  check(windowCount === 2, '进程里只有挂件和设置两个窗口（实际 ' + windowCount + '）');

  // ── 基本属性：普通不透明窗口，不是第二只鲸鱼 ─────────────────────────
  const bounds = current.getBounds();
  check(bounds.width > 0 && bounds.height > 0, '设置窗口有实际尺寸 ' + bounds.width + '×' + bounds.height);
  check(current.isResizable(), '设置窗口可缩放');
  check(!current.isAlwaysOnTop(), '设置窗口不永久置顶');
  check(await ev('document.documentElement.className !== "desktop"'), '页面没有 html.desktop，避免遮罩被强制透明');
  check((await ev('!!document.querySelector(".dshwv-img")')) === false, '设置窗口没有渲染第二只鲸鱼');

  // ── 内容：六个分类，字段行，说明按钮 ─────────────────────────────────
  await waitFor('!!document.querySelectorAll("#set-nav button").length', '左侧分类');
  const navCount = await ev('document.querySelectorAll("#set-nav button").length');
  check(navCount === 7, '左侧有 7 个分类（实际 ' + navCount + '）');
  check(await ev('document.querySelector("#set-nav button").textContent.startsWith("服务商")'), '服务商是首个分类');
  await waitFor('!!document.querySelector("#set-providers .set-provider-card")', '服务商列表');
  check(await ev('document.querySelector("#set-providers").innerText.includes("Codex 当前 API")'), '首屏列出 Codex 当前 API');
  check(await ev('!!document.querySelector("#set-providers .set-button")'), '首屏有编辑入口');
  await shoot('00-providers');
  await ev('[...document.querySelectorAll("#set-nav button")].find(b => b.textContent.startsWith("外观与显示")).click()');
  await waitFor('!!document.querySelectorAll(".set-row").length', '外观分类字段');
  const loadedSize = (await dispatcher.soundSettings.load()).size;
  check(await ev('__whaleSettingsTest.state.baseline.size.scale') === loadedSize.scale, '窗口初次加载读取真实 scale，而非使用默认值');
  const rowCount = await ev('document.querySelectorAll(".set-row").length');
  check(rowCount > 0, '当前分类渲染出 ' + rowCount + ' 行设置');
  const helpCount = await ev('document.querySelectorAll(".set-help-button").length');
  check(helpCount === rowCount, '每一行都有可点击的 ! 说明（' + helpCount + '/' + rowCount + '）');
  check(await ev('document.querySelectorAll(".set-help-button[aria-expanded]").length') === helpCount, '说明按钮带 aria-expanded');
  await shoot('01-appearance');

  // ── ! 说明浮层：打开、Esc 关闭、焦点归还 ─────────────────────────────
  current.focus();
  await waitFor('document.hasFocus()', '设置测试窗口聚焦');
  await ev('document.querySelector(".set-help-button").click()');
  await waitFor('!!document.querySelector(".set-help")', '说明浮层');
  const helpText = await ev('document.querySelector(".set-help").innerText');
  for (const part of ['有什么用', '怎么调', '什么时候生效', '适合怎么选']) {
    check(helpText.includes(part), '说明浮层包含「' + part + '」');
  }
  check(await ev('document.activeElement.classList.contains("set-help")'), '打开后焦点进入说明卡');
  await shoot('02-help');
  await ev('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
  await waitFor('!document.querySelector(".set-help")', '说明浮层关闭');
  await waitFor('document.activeElement.classList.contains("set-help-button")', 'Esc 焦点归位');
  check(true, 'Esc 关闭后焦点回到原按钮');
  // 说明按钮不应触发表单提交或切换相邻控件
  const before = await ev('JSON.stringify(window.__whaleSettingsTest.state.draft)');
  await ev('document.querySelector(".set-help-button").click()');
  await waitFor('!!document.querySelector(".set-help")', '说明浮层二次打开');
  await ev('document.querySelector(".set-help-button").click()');
  const after = await ev('JSON.stringify(window.__whaleSettingsTest.state.draft)');
  check(before === after, '点说明按钮不会改动草稿');

  // ── 保存闭环：改一个字段，其它字段不变，回读一致 ──────────────────────
  // 比较基准取「保存前服务快照读到的值」，而不是磁盘上的原始 JSON：
  // 主线把 size 与 usage 合在 /api/sound-settings 的一份事务快照里，
  // 缺字段读出来会带上默认值。真正要证明的是「保存另一个字段不会改变这些字段」。
  const beforeRead = (await dispatcher.soundSettings.load()).size;
  check(typeof beforeRead.scale === 'number', '保存前能通过服务快照读到 scale');
  const untouched = {};
  for (const key of ['sound', 'vol', 'soundSet', 'usageMode', 'bubbleOn', 'turnCostOn', 'turnCostCloseMs', 'scrollGapOn', 'scrollGapPx', 'menuBtnHide']) {
    untouched[key] = beforeRead[key];
  }
  // 让这些字段都有非默认值，否则证明不了「没被重置」。
  const seeded = { ...untouched, sound: true, vol: 0.42, soundSet: 'fx1', bubbleOn: false, turnCostCloseMs: 9000, scrollGapOn: true, scrollGapPx: 31, menuBtnHide: true };
  {
    const current = await dispatcher.soundSettings.load();
    await dispatcher.soundSettings.save({ schemaVersion: current.schemaVersion, revision: current.revision, size: seeded, usage: current.usage });
  }
  Object.assign(untouched, { sound: seeded.sound, vol: seeded.vol, soundSet: seeded.soundSet, bubbleOn: seeded.bubbleOn, turnCostCloseMs: seeded.turnCostCloseMs, scrollGapOn: seeded.scrollGapOn, scrollGapPx: seeded.scrollGapPx, menuBtnHide: seeded.menuBtnHide });
  check(fs.existsSync(path.join(dataDir, '.dshw-size.json')), '保存前 .dshw-size.json 存在');

  await ev(`(() => {
    const field = __whaleSettingsTest.catalog.byId.get('size.scale');
    __whaleSettingsTest.state.page = 'appearance';
    return true;
  })()`);
  const scaleInput = await ev('(() => { const rows=[...document.querySelectorAll(".set-row")]; const row=rows.find(r=>r.querySelector(".set-id")?.textContent==="size.scale"); const input=row?.querySelector("input[type=range]"); if(!input) return null; input.value="14"; input.dispatchEvent(new Event("change",{bubbles:true})); return input.value; })()');
  // 设置窗口与菜单同为 1–20 档：14 档 = 1.9 倍。
  check(scaleInput === '14', '大小滑块可以修改（14 档 = 1.9 倍）');
  check(await ev('document.getElementById("set-dirty").hidden === false'), '出现「有未保存的修改」提示');
  check(await ev('document.getElementById("set-save").disabled === false'), '保存按钮可用');
  await shoot('03-dirty');

  await ev('document.getElementById("set-save").click()');
  await waitFor('document.getElementById("set-dirty").hidden === true', '保存完成');

  const afterConfig = JSON.parse(fs.readFileSync(path.join(dataDir, '.dshw-size.json'), 'utf8'));
  check(Math.abs(afterConfig.scale - 1.9) < 0.001, '大小已写入 .dshw-size.json（' + afterConfig.scale + '）');
  const reread = (await dispatcher.soundSettings.load()).size;
  for (const [key, value] of Object.entries(untouched)) {
    check(reread[key] === value, `未改动的 ${key} 读回来仍是原值（${JSON.stringify(value)}）`);
  }
  check(Math.abs(reread.scale - 1.9) < 0.001, '通过 size.json 接口回读一致');
  await shoot('04-saved');
  for (const [step, value] of [[16, 2.1], [14, 1.9]]) {
    await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='size.scale'); const i=r.querySelector('input'); i.value='${step}'; i.dispatchEvent(new Event('change',{bubbles:true})); document.getElementById('set-save').click(); })()`);
    await waitFor('!__whaleSettingsTest.state.saving && document.getElementById("set-dirty").hidden', '连续保存');
    check(Math.abs((await dispatcher.soundSettings.load()).size.scale-value)<0.001, '带保存基线再次保存大小 '+value+' 成功');
    await wait(async () => await window.webContents.executeJavaScript(`window.__whaleRenderTest.status().scale === ${value}`), '挂件即时应用大小');
    check(true, '保存后挂件立即应用大小 '+value);
  }

  // ── 拖动预览（B1）：input 只改挂件显示，不写盘 ──────────────────────
  {
    const savedScale = (await dispatcher.soundSettings.load()).size.scale;
    await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='size.scale'); const i=r.querySelector('input[type=range]'); i.value='15'; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await wait(async () => await window.webContents.executeJavaScript('window.__whaleRenderTest.status().scale === 2'), '挂件预览大小');
    check(true, '拖动滑块时挂件立即预览 15 档（2.0 倍）');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, '.dshw-size.json'), 'utf8')).scale;
    check(Math.abs(onDisk - savedScale) < 0.001, '拖动预览没有写盘（磁盘仍是 ' + onDisk + '）');
    // 松手才提交草稿；提交后「撤销修改」才可用。
    await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='size.scale'); const i=r.querySelector('input[type=range]'); i.value='15'; i.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await waitFor('document.getElementById("set-revert").disabled === false', '撤销按钮可用');
    await ev('document.getElementById("set-revert").click()');
    await wait(async () => await window.webContents.executeJavaScript(`window.__whaleRenderTest.status().scale === ${savedScale}`), '撤销后挂件恢复');
    check(true, '撤销后挂件恢复到已保存的大小 ' + savedScale);
  }

  // ── 草稿判断（A2）：改回原样不算未保存 ──────────────────────────────
  {
    await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='size.scale'); const i=r.querySelector('input[type=range]'); const original=i.value; i.value='7'; i.dispatchEvent(new Event('change',{bubbles:true})); i.value=original; i.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    check(await ev('__whaleSettingsTest.anyPageDirty() === false'), '把值改回原样后不再算未保存修改');
    check(await ev('document.getElementById("set-dirty").hidden === true'), '改回原样后顶部未保存提示消失');
  }

  // ── 读取失败（A3）：显示错误和重试，而不是静默不动 ──────────────────
  {
    await ev(`__whaleSettingsTest.renderLoadError('sound', new Error('模拟读取失败'))`);
    const text = await ev('document.querySelector(".set-notice.error")?.textContent || ""');
    check(text.includes('模拟读取失败'), '读取失败时内容区显示具体错误');
    const retry = await ev('[...document.querySelectorAll(".set-notice.error button")].some(b=>b.textContent==="重试")');
    check(retry, '读取失败时提供「重试」按钮');
    const current = await ev(`document.querySelector('#set-nav [aria-current="true"]')?.textContent || ''`);
    check(current.startsWith('声音与提醒'), '读取失败时左侧导航仍标出目标分类');
    await ev('document.querySelector(".set-notice.error button").click()');
    await waitFor('(document.querySelector(".set-notice.error")?.hidden !== false) && document.querySelectorAll(".set-row").length > 0', '重试后恢复');
    check(true, '点重试后重新加载当前分类');
  }

  // ── 单位换算（A1）：毫秒存储按秒显示和写入 ──────────────────────────
  {
    await ev('__whaleSettingsTest.go("sound")');
    await waitFor('__whaleSettingsTest.state.page === "sound"', '切到声音分类');
    const shown = await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='size.turnCostCloseMs'); return r?.querySelector('input[type=number]')?.value; })()`);
    check(shown === '9', '存储 9000 毫秒时输入框显示 9 秒（实际 ' + shown + '）');
    await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='size.turnCostCloseMs'); const i=r.querySelector('input[type=number]'); i.value='8'; i.dispatchEvent(new Event('change',{bubbles:true})); document.getElementById('set-save').click(); })()`);
    await waitFor('!__whaleSettingsTest.state.saving && document.getElementById("set-dirty").hidden', '毫秒字段保存');
    const stored = (await dispatcher.soundSettings.load()).size.turnCostCloseMs;
    check(stored === 8000, '填 8 秒保存为 8000 毫秒（实际 ' + stored + '）');
    await ev('__whaleSettingsTest.go("appearance")');
    await waitFor('__whaleSettingsTest.state.page === "appearance"', '回到外观分类');
  }


  // ── 撤销：回到磁盘上的值 ────────────────────────────────────────────
  await ev('document.getElementById("set-revert").click()');
  const reverted = await ev('(() => { const rows=[...document.querySelectorAll(".set-row")]; const row=rows.find(r=>r.querySelector(".set-id")?.textContent==="size.scale"); return row?.querySelector("input[type=range]").value; })()');
  check(reverted === '14', '撤销后回到已保存的值（14 档），而不是默认值');
  check(await ev('document.getElementById("set-dirty").hidden === true'), '撤销后没有未保存标记');

  // ── 私有字段不泄露 ──────────────────────────────────────────────────
  await ev('__whaleSettingsTest.go("api")');
  await waitFor('__whaleSettingsTest.state.page === "api"', '切到 API 分类');
  await waitFor('document.querySelectorAll(".set-row").length > 0', 'API 页字段');
  const privateValues = await ev('(() => { const rows=[...document.querySelectorAll(".set-row")]; return rows.map(r=>({id:r.querySelector(".set-id")?.textContent, value:r.querySelector("input")?.value})); })()');
  for (const row of privateValues) {
    if (['api.baseUrl', 'api.keyEnv', 'api.dashboardUrl'].includes(row.id)) {
      check(row.value === '', row.id + ' 不回显真实值');
    }
  }
  await shoot('05-api');

  // ── 切页保留草稿 ────────────────────────────────────────────────────
  await ev('__whaleSettingsTest.go("sound")');
  await waitFor('__whaleSettingsTest.state.page === "sound"', '切到声音分类');
  await ev('(() => { const rows=[...document.querySelectorAll(".set-row")]; const row=rows.find(r=>r.querySelector(".set-id")?.textContent==="size.sound"); const box=row?.querySelector("input[type=checkbox]"); if(!box) return false; box.checked=!box.checked; box.dispatchEvent(new Event("change",{bubbles:true})); return true; })()');
  const soundDraft = await ev('JSON.stringify(__whaleSettingsTest.state.drafts.sound)');
  check(!!soundDraft && soundDraft !== '{}', '声音页产生了草稿');
  check(await ev('__whaleSettingsTest.anyDirty()'), '声音页被标记为有未保存修改');
  await ev('__whaleSettingsTest.go("appearance")');
  await waitFor('__whaleSettingsTest.state.page === "appearance"', '切回外观分类');
  await waitFor('[...document.querySelectorAll("#set-nav button")].some(b=>b.textContent.includes("声音与提醒 ("))', '导航出现草稿计数');
  check(await ev('JSON.stringify(__whaleSettingsTest.state.drafts.sound)') === soundDraft, '切走再回来，声音页的草稿仍在');
  check(await ev('__whaleSettingsTest.anyPageDirty()'), '存在草稿的页面会被 beforeunload 拦下');
  check(await ev('__whaleSettingsTest.anyDirty() === false'), '当前页（外观）本身没有草稿');
  check(await ev('[...document.querySelectorAll("#set-nav button")].some(b=>b.textContent.includes("声音与提醒 ("))'), '左侧导航给有草稿的分类标了计数');
  await ev('__whaleSettingsTest.go("sound")');
  await waitFor('__whaleSettingsTest.state.page === "sound"', '回到声音分类');
  await ev('__whaleSettingsTest.revert()');
  check(await ev('__whaleSettingsTest.anyPageDirty() === false'), '撤销后不再有未保存修改');

  // ── 权限：设置窗口不能调用挂件专用消息 ──────────────────────────────
  const denied = await ev(`(async () => {
    const before = document.body.dataset.probe || '';
    const results = {};
    for (const channel of ['whale-shape', 'whale-interactive', 'whale-keyboard-focus', 'whale-ready']) {
      results[channel] = typeof window.whaleDesktop[channel === 'whale-shape' ? 'shape' : channel === 'whale-interactive' ? 'interactive' : channel === 'whale-keyboard-focus' ? 'keyboardFocus' : 'ready'];
    }
    return results;
  })()`);
  for (const [name, present] of Object.entries(denied)) {
    check(present === 'undefined', '设置窗口的 preload 不暴露 ' + name.replace('whale-', '') + ' 能力');
  }
  const commandResult = await ev('window.whaleDesktop.command ? "exposed" : "hidden"').catch(() => 'hidden');
  check(commandResult !== 'exposed', '设置窗口不暴露通用 command 通道');

  // ── 窄窗口不横向溢出 ────────────────────────────────────────────────
  const wide = current.getBounds().width;
  current.setBounds({ x: bounds.x, y: bounds.y, width: 760, height: 560 });
  await new Promise(resolve => setTimeout(resolve, 350));
  const overflow = await ev('document.documentElement.scrollWidth - document.documentElement.clientWidth');
  check(overflow <= 1, '760×560 下没有横向溢出（溢出 ' + overflow + 'px）');
  const actionVisible = await ev('(() => { const r=document.getElementById("set-save").getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight + 1; })()');
  check(actionVisible, '保存按钮在窄窗口下仍可见');
  await shoot('06-narrow-760x560');

  current.setBounds({ x: bounds.x, y: bounds.y, width: Math.max(560, Math.min(960, wide)), height: bounds.height });
  await new Promise(resolve => setTimeout(resolve, 250));

  // ── 气泡形状：设置窗口改完，挂件要立刻变 ────────────────────────────
  {
    const wEv = code => window.webContents.executeJavaScript(code, true);
    const waitW = async (code, label) => {
      const deadline = Date.now() + 6000;
      for (;;) {
        const value = await wEv(code);
        if (value) return value;
        if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
        await new Promise(resolve => setTimeout(resolve, 60));
      }
    };
    check(await wEv('typeof window.whaleDesktop.onSettingsChanged === "function"'), '挂件 preload 暴露 onSettingsChanged');
    check(await ev('typeof __whaleSettingsTest.catalog.byId.get("size.scale") === "object"'), '设置目录可用');
    check(await wEv('!!document.querySelector(".dshwv-bshape")'), '挂件渲染了气泡外形路径');

    await ev('__whaleSettingsTest.go("bubble")');
    await waitFor('__whaleSettingsTest.state.page === "bubble"', '切到气泡内容分类');
    const shapeRow = await ev('(() => { const r=[...document.querySelectorAll(".set-row")].find(r=>r.querySelector(".set-id")?.textContent==="ui.bubbleShape"); const s=r?.querySelector("select"); if(!s) return null; s.value="round"; s.dispatchEvent(new Event("change",{bubbles:true})); return [...s.options].map(o=>o.value).join(","); })()');
    check(shapeRow === 'ellipse,round', '气泡形状提供椭圆／圆角方形（实际 ' + shapeRow + '）');
    await ev('document.getElementById("set-save").click()');
    await waitFor('document.getElementById("set-dirty").hidden === true', '气泡形状保存完成');

    // 关键断言：正在跑的挂件必须立刻切换外形，而不是等重载。
    await waitW('document.documentElement.classList.contains("dshw-shape-round")', '挂件切换到圆角方形');
    check(true, '设置窗口保存后挂件立即切到圆角方形');
    const live = await wEv('document.documentElement.classList.contains("dshw-shape-round")');
    check(live === true, '挂件 html 上有 dshw-shape-round');
    const mirrored = await wEv('localStorage.getItem("dshw-bubble-shape")');
    check(mirrored === 'round', '挂件 localStorage 已同步为 round（实际 ' + mirrored + '）');
    // UiStateStore 有 150ms 去抖，等它落盘再断言。
    let onDisk = {};
    for (let i = 0; i < 40; i++) {
      onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'ui-state.json'), 'utf8'));
      if (onDisk['dshw-bubble-shape'] === 'round') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    check(onDisk['dshw-bubble-shape'] === 'round', 'ui-state.json 已落盘为 round（实际 ' + onDisk['dshw-bubble-shape'] + '）');
    const image = await window.webContents.capturePage();
    fs.writeFileSync(path.join(shotDir, '08-bubble-shape-round.png'), image.toPNG());
  }

  // ── 一级快捷菜单：七项 + 底部入口，其余已下沉 ────────────────────────
  {
    const menuEv = code => window.webContents.executeJavaScript(code, true);
    const waitWidget = async (code, label) => {
      const deadline = Date.now() + 6000;
      for (;;) {
        const value = await menuEv(code);
        if (value) return value;
        if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
        await new Promise(resolve => setTimeout(resolve, 60));
      }
    };
    await waitWidget('!!document.querySelector(".dshwv-menuview")', '挂件菜单');

    const menu = await menuEv('(() => { const m=document.querySelector(".dshwv-menuview"); return [...m.children].filter(n=>!n.hidden && getComputedStyle(n).display!=="none").map(n=>(n.textContent||"").trim().slice(0,14)); })()');
    for (const label of [LABELS.role, LABELS.scale, LABELS.dataSource, LABELS.displayMode, LABELS.soundSettings, LABELS.bubble]) {
      check(menu.some(text => text.startsWith(label)), '一级菜单显示「' + label + '」');
    }
    const footer = await menuEv('document.querySelector(".dshwv-menu-footer")?.innerText || ""');
    for (const label of [LABELS.advanced]) {
      check(footer.includes(label), '一级菜单底部有「' + label + '」');
    }
    const mounted = await menuEv('Array.from(document.querySelector(".dshwv-menuview").children, row => row.dataset.menuId)');
    check(mounted.join(',') === 'role,size,dataSource,displayMode,sound,bubble', '一级菜单只挂载声明的六个控件行');
    check(await menuEv('!!document.getElementById("dshw-desktop-display")'), '显示方式有跟随/常驻切换');
    check(await menuEv('!!document.querySelector("[data-action=open-sound-settings]")'), '音效与提示有独立入口');
    check(await menuEv('!document.getElementById("dshw-click-sound") && !document.getElementById("dshw-complete-reminder")'), '详细音效开关与完成提醒由设置窗口管理');
    const mode = await menuEv('__whaleAccount.mode');
    const ledger = await menuEv('document.querySelector("[data-menu-id=ledger]")?.textContent || ""');
    check(mode === 'api' ? ledger.includes(LABELS.ledgerMenu) : !ledger, '记账入口仅在 API 模式挂载');
    // 挂件菜单靠真实光标悬停才展开，而测试里光标路由是被桩掉的，
    // 所以一级菜单的可见性用上面的 DOM 断言证明，不产出截图。
  }

  await ev('__whaleSettingsTest.go("sound")');
  await ev('__whaleSettingsTest.revert()');
  for (const value of ['off', 'both']) {
    await ev(`(() => { const row=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='usage.taskEndOn'); const input=row.querySelector('select'); input.value='${value}'; input.dispatchEvent(new Event('change',{bubbles:true})); document.getElementById('set-save').click(); })()`);
    await waitFor('!__whaleSettingsTest.state.saving && document.getElementById("set-dirty").hidden', '完成提醒组合保存');
    const saved = await dispatcher.soundSettings.load();
    check(saved.size.turnCostOn === (value !== 'off') && saved.usage.taskEnd.on === (value === 'both'), '完成提醒 '+value+' 经同一事务保存到两个配置域');
  }
  await ev(`(() => { const row=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='usage.taskEndVol'); const input=row.querySelector('input'); input.value='0.35'; input.dispatchEvent(new Event('change',{bubbles:true})); document.getElementById('set-save').click(); })()`);
  await waitFor('!__whaleSettingsTest.state.saving && document.getElementById("set-dirty").hidden', '嵌套音量保存');
  const volumeSaved = await dispatcher.soundSettings.load();
  check(volumeSaved.usage.taskEnd.vol === .35 && volumeSaved.usage.taskEnd.volSet === true, '完成提示音量写入真实嵌套字段并启用独立音量');

  // Traverse actual settings buttons, IPC, preload and visible editor surfaces.
  const widgetEv = code => window.webContents.executeJavaScript(code, true);
  await widgetEv('window.__editorReceived=[]; window.addEventListener("whale-open-editor",e=>window.__editorReceived.push(e.detail.editor))');
  await ev('__whaleSettingsTest.go("api")');
  await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent==='api.models'); if(!r) throw Error('missing pricing row'); r.closest('.set-editor-card').querySelector('.set-editor-open').click(); })()`);
  await waitFor('!!document.querySelector(".set-price-mask")', '价格编辑器在设置窗口内打开');
  check(true, '主接口价格编辑器在设置窗口内打开');
  await ev("[...document.querySelectorAll('.set-price-actions button')].find(b=>b.textContent==='取消').click()");
  await waitFor('!document.querySelector(".set-price-mask")', '价格编辑器取消');
  for (const entry of [
    { page:'appearance', id:'ui.role', editor:'role', selector:'.dshwv-rolelist' },
    { page:'bubble', id:'bubble.sequences', editor:'bubble', selector:'.dshwv-bubmask' },
    { page:'media', id:'media.roles', editor:'resources', selector:'.dshwv-resmask' },
    { page:'media', id:'media.workshop', editor:'workshop', selector:'dialog[open]' },
    { page:'media', id:'media.audio', editor:'sound', selector:'[data-feature="sound-settings-dialog"]' },
    { page:'sound', id:'usage.events.question', editor:'reminder', selector:'.dshwv-bubmask' },
    { page:'api', id:'api.customModels', editor:'api-model', selector:'dialog.api-model-card[open]' },
    { page:'sound', id:'ui.feedbackEvent', editor:'feedback-events', selector:'dialog.whale-v3-dialog[open]' },
  ]) {
    await ev(`__whaleSettingsTest.go(${JSON.stringify(entry.page)})`);
    check(!(await ev('document.body.textContent')).includes('回到挂件细调'), '分类 '+entry.page+' 使用具体动作名称');
    await ev(`(() => { const r=[...document.querySelectorAll('.set-row')].find(r=>r.querySelector('.set-id')?.textContent===${JSON.stringify(entry.id)}); if(!r) throw Error('missing bridge'); r.closest('.set-editor-card').querySelector('.set-editor-open').click(); })()`);
    await wait(async () => await widgetEv(`window.__editorReceived.at(-1)===${JSON.stringify(entry.editor)} && [...document.querySelectorAll(${JSON.stringify(entry.selector)})].some(e=>e.checkVisibility({visibilityProperty:true}))`), '实际打开 '+entry.editor);
    check(true, entry.id+' 点击后确实打开 '+entry.editor+' 编辑器');
    const shot = await window.webContents.capturePage();
    fs.writeFileSync(path.join(shotDir, 'editor-'+entry.editor+'.png'), shot.toPNG());
    await widgetEv(`(() => { for(const d of document.querySelectorAll('dialog[open]')) d.close(); document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); for(const b of document.querySelectorAll('button')) if(b.checkVisibility({visibilityProperty:true}) && ['取消','关闭'].includes(b.textContent.trim())) b.click(); })()`);
  }

  await verifyReminderSaves({ ev, widgetEv, wait, check, service: dispatcher.soundSettings });

  await checkPrivateSettingsAndCurrency({ ev, widgetEv, wait, check, dispatcher, dataDir });

  // ── 关闭设置窗口不退出挂件 ──────────────────────────────────────────
  const widgetAlive = !window.isDestroyed();
  current.destroy();
  await new Promise(resolve => setTimeout(resolve, 400));
  check(settingsWindow() === null, '关闭后设置窗口引用被清空');
  check(!window.isDestroyed(), '关闭设置窗口后挂件仍然存活');
  check(widgetAlive, '挂件窗口在检查过程中未被销毁');

  const rendererErrorCount = errors.length;
  check(rendererErrorCount === 0, '设置窗口没有渲染器报错' + (rendererErrorCount ? '：' + errors.slice(0, 3).join(' | ') : ''));

  return { checks, notes, shots: shotDir };
}
