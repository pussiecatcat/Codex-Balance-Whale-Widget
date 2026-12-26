import { LABELS } from '../desktop/ui/shared/labels.js';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function checkCorrectionForm({ ev, wait, whale, checks }) {
  const mask = 'document.querySelector(\'[data-feature="usage-correction"]\')';
  const open = async () => {
    await ev(`document.querySelector('[data-action="reconcile-usage"]').click()`);
    await wait(`!!${mask}`, 'current API correction form');
    await ev(`[...${mask}.querySelectorAll('input')].forEach((el, i) => el.value = [100,0,0,85][i])`);
  };
  const save = () => ev(`${mask}.querySelector('.dshwv-bubbtn-ok').click()`);
  const provider = whale.provider, previous = provider.amount;
  try {
    for (const value of [100, 90]) {
      provider.amount = value;
      await whale.getBalance({ force: true });
    }
    await open();
    const original = whale.config.resolve, context = whale.config.resolve();
    const other = { ...context, accountId: 'b'.repeat(24) };
    const otherScope = whale.usageScope(other);
    const untouched = whale.ledger.load(otherScope);
    untouched.revision = whale.usageRecords().revision - 1;
    whale.ledger.save(otherScope, untouched);
    whale.config.resolve = () => other;
    try {
      assert.equal(whale.usageRecords().revision, untouched.revision);
      await save();
      await wait(`${mask}?.querySelector('.whale-sound-error')?.textContent.includes('输入已保留')`, 'account switch error');
      assert.equal(await ev(`${mask}.querySelectorAll('input')[3].value`), '85');
      assert.equal(whale.usageRecords().today.total, 0);
      assert.equal(whale.usageRecords().revision, untouched.revision);
    } finally { whale.config.resolve = original; }
    await ev(`${mask}.querySelector('.dshwv-bubbtn-no').click()`);
    checks.push('a real correction form keeps its input and cannot write to a second account at the same revision');
    await open();
    const unedited = whale.usageRecords().revision;
    await ev(`${mask}.querySelector('input').value = '80000000.00000002'`);
    await save();
    await wait(`${mask}?.querySelector('.whale-sound-error')?.textContent.includes('精确保存')`, 'reject precision loss');
    assert.equal(await ev(`${mask}.querySelector('input').value`), '80000000.00000002');
    assert.equal(whale.usageRecords().revision, unedited);
    checks.push('the correction form preserves the typed decimal on a precision error without changing the ledger');
    await ev(`${mask}.querySelector('input').value = '100'`);
    provider.amount = 84;
    await save();
    await wait(`!${mask}`, 'successful correction closes after acknowledgement');
    assert.equal(whale.usageRecords().all.correctionLog[0].amount, 15);
    assert.equal((await whale.getBalance({ force: true })).todayUsage, 16);
    await wait(`!!document.querySelector('[data-action="open-usage-history"]')`, 'ledger redraw after correction');
    checks.push('the actual API ledger editor saves 15 and the next poll at 84 yields 16');
  } finally { provider.amount = previous; }
}

export async function verifyDesktop({ app, window, screen, setHost, setTestCursor, dataDir, openedLinks, errors, renderInfo, dispatcher }) {
  if (process.env.WHALE_SURFACE_AUDIT === '1') {
    const { verifySurfaceLifecycle } = await import('./surface-lifecycle-regression.mjs');
    return verifySurfaceLifecycle({ app, window, screen, setHost, setTestCursor, dataDir, renderInfo });
  }
  const output = path.resolve(process.env.WHALE_DESKTOP_VERIFY_DIR);
  fs.mkdirSync(output, { recursive: true });
  const checks = [], ev = code => window.webContents.executeJavaScript(code);
  const wait = async (code, message, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await ev(code)) return; await delay(50); }
    throw new Error('Timed out: ' + message);
  };
  try {
    await ev("window.__auditRejections=[];addEventListener('unhandledrejection',event=>__auditRejections.push(String(event.reason?.stack||event.reason)))");
    const area = screen.getPrimaryDisplay().workArea;
    const dip = { x: area.x + 24, y: area.y + 24, width: 700, height: 550 };
    await setHost({ hostAlive: true, hostPid: 123456, window: '0', visible: true, attached: true, bounds: screen.dipToScreenRect(null, dip) });
    await wait("document.querySelector('.dshwv-img')?.naturalWidth > 0 && localStorage.getItem('dshw-role') === 'default'", 'bad saved image falls back to the built-in role');
    await wait("window.__whaleRenderTest.status().balance === 12.3456 && !window.__whaleRenderTest.status().busy", 'startup size settings and initial data complete');
    assert.equal(window.isVisible(), true);
    checks.push('a missing saved image with retained metadata recovers a visible clickable default role on first launch');
    await ev('window.__whaleRenderTest.place(140, 140, false)'); await delay(450);
    const viewport = await ev("(() => {const r=document.querySelector('.dshwv-img').getBoundingClientRect(),p=document.querySelector('.dshwv-position'),root=document.querySelector('.dshwv-root');return {width:innerWidth,height:innerHeight,position:p.getBoundingClientRect().toJSON(),positionStyle:p.style.cssText,root:root.getBoundingClientRect().toJSON(),pet:{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}};})()");
    assert.ok(viewport.pet.width > 0 && viewport.pet.height > 0 && viewport.pet.left >= 0 && viewport.pet.top >= 0 && viewport.pet.right <= viewport.width && viewport.pet.bottom <= viewport.height, 'the complete role rectangle must be inside the fixture viewport: ' + JSON.stringify(viewport));
    const mask = await ev("WhaleRendering.hitCache.prepare('/dsh-whale/role-image.png?id=role_audit_apng').then(mask=>({width:mask.width,height:mask.height,alpha:[...mask.alpha]}))");
    assert.deepEqual(mask, { width: 2, height: 2, alpha: [0, 0, 255, 255] });
    checks.push('Chromium decodes the real two-frame APNG and both first-frame and later-frame pixels are clickable');
    assert.equal(await ev("whaleDesktop.openExternal('https://example.org/no-user-click')"), false);
    const edge = await ev(`(() => {
      const img=document.querySelector('.dshwv-img'),root=document.querySelector('.dshwv-root'),body=document.querySelector('.dshwv-body');
      const r=img.getBoundingClientRect(),candidates=[],flipped=WhaleRendering.mirrorScale(root)<0;
      for(let y=Math.ceil(r.top)+1;y<r.bottom-1;y+=2)for(let x=Math.ceil(r.left)+1;x<r.right-1;x+=2){
        const target=document.elementFromPoint(x,y);
        if(target?.closest('.dshwv-menu-btn,.dshwv-pop'))continue;
        if(WhaleRendering.hitCache.hit(img,x,y,flipped))candidates.push({x,y});
      }
      const css=img.style.cssText,transform=img.style.transform;img.style.transition='none';img.style.transform='scaleY(0.88) scaleX(1.05)';
      const result=candidates.find(p=>!WhaleRendering.hitCache.hit(img,p.x,p.y,flipped));img.style.transform=transform;void img.offsetWidth;img.style.cssText=css;
      document.addEventListener('pointerdown',e=>{window.__auditPointer=e.pointerId;},true);
      return result;
    })()`);
    assert.ok(edge, 'the original role must provide a press-animation boundary point');
    setTestCursor(edge); window.webContents.sendInputEvent({ type: 'mouseMove', ...edge }); await delay(120);
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...edge }); await delay(320);
    assert.equal(await ev(`WhaleRendering.hitCache.hit(document.querySelector('.dshwv-img'),${edge.x},${edge.y},WhaleRendering.mirrorScale(document.querySelector('.dshwv-root'))<0)`), false, 'the test pixel must become transparent while pressed');
    assert.equal(renderInfo().inputEnabled, true, 'a captured press must not make the window click-through');
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...edge });
    await wait("window.__whaleRenderTest.status().shown && !window.__whaleRenderTest.status().switching", 'accepted edge press completes its bubble click after moving alpha');
    checks.push('an actual boundary press keeps native input captured through squish and opens its bubble on release');
    await ev('window.__whaleRenderTest.close()'); await delay(350);
    await ev("window.__whaleRenderTest.scene([{type:'link',text:'审计测试链接',url:'https://example.org/whale-audit',size:3}],0)");
    await wait("!window.__whaleRenderTest.status().switching && !!document.querySelector('.dshwv-frame:not([inert]) [title=\"https://example.org/whale-audit\"]')", 'the real custom bubble link is rendered');
    await delay(500);
    const link = await ev("(() => {const e=document.querySelector('.dshwv-frame:not([inert]) [title=\"https://example.org/whale-audit\"]');const r=e.getBoundingClientRect();return{x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),left:r.left,top:r.top,right:r.right,bottom:r.bottom};})()");
    assert.ok(link.left >= 0 && link.top >= 0 && link.right <= viewport.width && link.bottom <= viewport.height);
    let hit = link;
    for (let attempt = 0; attempt < 5; attempt++) {
      hit = await ev("(() => {const e=document.querySelector('.dshwv-frame:not([inert]) [title=\"https://example.org/whale-audit\"]');const r=e.getBoundingClientRect();return{x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()");
      setTestCursor(hit);
      window.webContents.sendInputEvent({ type: 'mouseMove', ...hit });
      await delay(100);
      if (await ev(`document.elementFromPoint(${hit.x}, ${hit.y})?.closest('[title="https://example.org/whale-audit"]') != null`)) break;
      await delay(100);
    }
    const hitInfo = await ev(`(() => { const el = document.elementFromPoint(${hit.x}, ${hit.y}); return { tag: el?.tagName, cls: String(el?.className || ''), title: el?.getAttribute?.('title') || '', html: String(el?.outerHTML || '').slice(0, 300), point: ${JSON.stringify(hit)} }; })()`);
    assert.equal(await ev(`document.elementFromPoint(${hit.x}, ${hit.y})?.closest('[title="https://example.org/whale-audit"]') != null`), true, 'link must be the hit target before native input: ' + JSON.stringify(hitInfo));
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...hit }); await delay(30);
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...hit });
    const linkDeadline = Date.now() + 3000;
    while (openedLinks.length === 0 && Date.now() < linkDeadline) await delay(30);
    assert.deepEqual(openedLinks, ['https://example.org/whale-audit']);
    assert.equal(await ev("whaleDesktop.openExternal('https://example.org/repeated')"), false);
    checks.push('actual Electron input clicks the real custom-bubble link through enableLinkRun and opens exactly one allowed HTTP/S URL');
    // Feedback controls are exercised through the combined compact sound panel.
    await ev("window.__whaleRenderTest.close();document.querySelector('.dshwv-menu-btn').click()");
    await wait("document.querySelector('.dshwv-menu').classList.contains('dshwv-menu-open')", 'compact menu opens for sound settings');
    await ev("(async()=>{window.__soundBefore=await fetch('/api/sound-settings',{cache:'no-store'}).then(r=>r.json()).then(d=>d.size);document.querySelector('[data-action=\"open-sound-settings\"]').click()})()");
    await wait("!!document.querySelector('.whale-sound-mask .whale-sound-volume-row input[type=range]')", 'combined sound settings opens');
    await ev("(()=>{const e=document.querySelector('.whale-sound-mask .whale-sound-volume-row input[type=range]');e.value='0';e.dispatchEvent(new Event('input'));})()");
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait("!document.querySelector('.whale-sound-mask')", 'Escape dismisses the combined sound draft');
    assert.equal(await ev("fetch('/api/sound-settings',{cache:'no-store'}).then(r=>r.json()).then(d=>d.size.vol===window.__soundBefore.vol)"), true);
    await ev("document.querySelector('[data-action=\"open-sound-settings\"]').click()");
    await wait("!!document.querySelector('.whale-sound-mask .whale-sound-volume-row input[type=range]')", 'combined sound settings reopens for save');
    await ev("(()=>{const d=document.querySelector('.whale-sound-card'),e=d.querySelector('.whale-sound-volume-row input[type=range]');e.value='0';e.dispatchEvent(new Event('input'));[...d.querySelectorAll('button')].find(b=>b.textContent==='保存').click();})()");
    await wait("!document.querySelector('.whale-sound-mask')", 'combined sound settings save');
    assert.equal(await ev("fetch('/api/sound-settings',{cache:'no-store'}).then(r=>r.json()).then(d=>d.size.vol)"), 0);
    await ev("document.querySelector('[data-action=\"open-sound-settings\"]').click()");
    await wait("!!document.querySelector('.whale-sound-mask .whale-sound-volume-row input[type=range]')", 'combined sound settings reopens for cancel');
    await ev("(()=>{const d=document.querySelector('.whale-sound-card'),e=d.querySelector('.whale-sound-volume-row input[type=range]');e.value='.5';e.dispatchEvent(new Event('input'));[...d.querySelectorAll('button')].find(b=>b.textContent==='取消').click();})()");
    assert.equal(await ev("fetch('/api/sound-settings',{cache:'no-store'}).then(r=>r.json()).then(d=>d.size.vol)"), 0);
    checks.push('combined sound panel saves independent event volume and discards Cancel and Escape drafts');
    await ev("document.querySelector('[data-action=\"open-sound-settings\"]').click()");
    await wait("!!document.querySelector('.whale-sound-mask')", 'combined sound settings opens for screenshot');
    assert.equal(await ev("document.querySelectorAll('.whale-sound-card>.whale-sound-block').length"), 4);
    assert.equal(await ev("[...document.querySelectorAll('.whale-sound-card>.whale-sound-block')].find(b=>b.querySelector('.whale-sound-block-title')?.textContent==='每轮消耗提示').querySelector('.whale-sound-wide-action').textContent"), '编辑提示内容');
    fs.writeFileSync(path.join(output, 'feedback-v3.png'), (await window.webContents.capturePage()).toPNG());
    await ev("(()=>{const b=[...document.querySelectorAll('.whale-sound-card>.whale-sound-block')].find(b=>b.querySelector('.whale-sound-block-title')?.textContent==='按压音效'),e=b.querySelector('summary input[type=checkbox]');if(!e.checked){e.checked=true;e.dispatchEvent(new Event('change'))}})()");
    await ev("[...document.querySelectorAll('.whale-sound-card button')].find(b=>b.textContent==='新建音效组').click()");
    await wait("[...document.querySelectorAll('.dshwv-audiomask')].some(m=>m.style.display==='flex'&&m.querySelector('.dshwv-audiotitle')?.textContent==='新建音效组')", 'sound panel opens the functional audio-group editor');
    assert.equal(await ev("[...document.querySelectorAll('.dshwv-audiomask')].filter(m=>m.style.display==='flex').map(m=>m.querySelector('.dshwv-audiotitle')?.textContent).includes('新建音效组')"), true);
    await ev("[...document.querySelectorAll('.dshwv-audiomask')].find(m=>m.style.display==='flex'&&m.querySelector('.dshwv-audiotitle')?.textContent==='新建音效组').querySelector('.dshwv-cropbtn-no').click(); __whaleAccount.setMode('subscription')"); await delay(100);
    assert.equal(await ev("[...document.querySelectorAll('.dshwv-menu button')].some(b=>b.textContent==='会员额度详情')"), false);
    await ev("[...document.querySelectorAll('.whale-sound-card button')].find(b=>b.textContent==='取消')?.click()");
    await ev(`(async()=>{const original=window.fetch;window.__quotaFetches=[];window.fetch=async input=>{
      const url=String(input);
      window.__quotaFetches.push(url);
      if(url.startsWith('/api/quota'))return new Response(JSON.stringify({subscription:{available:true,status:'ready',source:'codex-app-server',planType:'plus',observedAt:Date.now(),windows:[
        {windowDurationMins:300,usedPercent:36.4,resetsAt:Date.now()+4876000},
        {windowDurationMins:10080,usedPercent:21,resetsAt:Date.now()+392876000}
      ]}}),{status:200,headers:{'Content-Type':'application/json'}});
      if(url==='/api/pricing')return new Response(JSON.stringify({visible:false}),{status:200,headers:{'Content-Type':'application/json'}});
      return original(input);
    };window.__quotaMockFetch=window.fetch;await WhaleQuota.refresh(true);window.fetch=original;
    if(document.querySelector('.dshwv-menu')?.classList.contains('dshwv-menu-open'))document.querySelector('.dshwv-menu-btn').click();
    document.querySelectorAll('#toast,.whale-toast,.toast').forEach(element=>element.hidden=true);
    window.__whaleRenderTest.place(140,140,false);
    window.__whaleRenderTest.scene([
      {type:'plan',quotaStyle:'header',tpl:'{plan_name}'},
      {type:'quota',quotaStyle:'meter',windowDurationMins:300,row:1},
      {type:'quota',quotaStyle:'meter',windowDurationMins:10080,row:2}
    ],0);})()`);
    await wait("document.querySelectorAll('.dshwv-quota-meter').length===2&&[...document.querySelectorAll('.dshwv-quota-meter-number')].map(e=>e.textContent).join(',')==='63.6,79'", 'tide quota meters render live percentages');
    const tideMeters = await ev("[...document.querySelectorAll('.dshwv-quota-meter')].map(e=>({tone:e.dataset.quotaTone,label:e.querySelector('.dshwv-quota-meter-label').textContent,updated:e.querySelector('.dshwv-quota-meter-reset-label').textContent,reset:e.querySelector('.dshwv-quota-meter-reset').textContent,aria:e.getAttribute('aria-label'),fill:e.querySelector('.dshwv-quota-meter-fill').style.width}))");
    assert.deepEqual(tideMeters.map(value => ({ tone:value.tone, label:value.label, fill:value.fill })), [
      {tone:'steady',label:'5 小时',fill:'63.6%'},
      {tone:'steady',label:'每周',fill:'79%'}
    ]);
    assert.ok(tideMeters.every(value => value.aria.includes('剩余') && value.updated.includes('更新') && value.reset.length > 0 && !value.reset.includes('…')), JSON.stringify(tideMeters));
    assert.ok(await ev("window.__quotaFetches.includes('/api/quota?refresh=1')"));
    await delay(500);
    fs.writeFileSync(path.join(output, 'quota-tide.png'), (await window.webContents.capturePage()).toPNG());
    checks.push('Codex five-hour and weekly quota render as compact tide gauges with live percentages, reset countdowns and accessible labels');
    await ev(`(async()=>{const original=window.fetch;window.fetch=async()=>{throw Error('offline fixture')};await WhaleQuota.refresh(true);window.fetch=original;})()`);
    assert.equal(await ev("[...document.querySelectorAll('.dshwv-quota-meter-number')].map(e=>e.textContent).join(',')"),'63.6,79');
    assert.ok(await ev("[...document.querySelectorAll('.dshwv-quota-meter-reset-label')].every(e=>e.textContent.startsWith('上次'))"));
    fs.writeFileSync(path.join(output, 'quota-offline.png'), (await window.webContents.capturePage()).toPNG());
    await ev(`(async()=>{const original=window.fetch;window.fetch=window.__quotaMockFetch;await WhaleQuota.refresh(true);window.fetch=original;})()`);
    assert.ok(await ev("[...document.querySelectorAll('.dshwv-quota-meter-reset-label')].every(e=>e.textContent.includes('更新'))"));
    checks.push('temporary quota failure keeps both visible percentages with an explicit last-data label; recovery restores the live timestamp');
    await ev(`window.__whaleRenderTest.scene([
      {type:'text',text:'5 小时剩余',size:4,bold:true,color:'#53669a'},
      {type:'quota',windowDurationMins:300,size:20,tpl:'{quota_left_round}'},
      {type:'quota',windowDurationMins:300,size:3,tpl:'{quota_reset_short}后重置'},
      {type:'source',size:2,tpl:'{source_line}'}
    ],0)`);
    await wait("document.body.innerText.includes('5 小时剩余') && document.body.innerText.includes('64%')", 'layout D five-hour screen renders');
    await delay(350);
    fs.writeFileSync(path.join(output, 'quota-layout-d-5h.png'), (await window.webContents.capturePage()).toPNG());
    await ev(`window.__whaleRenderTest.scene([
      {type:'text',text:'每周剩余',size:4,bold:true,color:'#53669a'},
      {type:'quota',windowDurationMins:10080,size:20,tpl:'{quota_left_round}'},
      {type:'quota',windowDurationMins:10080,size:3,tpl:'{quota_reset_short}后重置'},
      {type:'source',size:2,tpl:'{source_line}'}
    ],0)`);
    await wait("document.body.innerText.includes('每周剩余') && document.body.innerText.includes('79%')", 'layout D weekly screen renders');
    await delay(350);
    fs.writeFileSync(path.join(output, 'quota-layout-d-week.png'), (await window.webContents.capturePage()).toPNG());
    checks.push('layout D renders a large five-hour number and a separate weekly screen with reset and source lines');
    // 150% / 200% 视图缩放：系统缩放会改变 CSS 像素与窗口的比例，相当于
    // 一次更窄的布局。继续用方案 D 的同一场景，确认文字仍整体落在气泡内。
    for (const factor of [1.5, 2]) {
      window.webContents.setZoomFactor(factor); await delay(450);
      await ev('window.__whaleRenderTest.place(140,140,false)'); await delay(250);
      await ev(`window.__whaleRenderTest.scene([
        {type:'text',text:'5 小时剩余',size:4,bold:true,color:'#53669a'},
        {type:'quota',windowDurationMins:300,size:20,tpl:'{quota_left_round}'},
        {type:'quota',windowDurationMins:300,size:3,tpl:'{quota_reset_short}后重置'},
        {type:'source',size:2,tpl:'{source_line}'}
      ],0)`);
      await wait("document.body.innerText.includes('5 小时剩余') && document.body.innerText.includes('%')", `layout D renders at ${factor * 100}% zoom`);
      await delay(350);
      const contained = await ev(`(()=>{const shape=document.querySelector('.dshwv-pop.dshwv-pop-open .dshwv-bshape');const frame=document.querySelector('.dshwv-frame[aria-hidden="false"]');if(!shape||!frame)return false;const inverse=shape.getScreenCTM().inverse();const inside=(x,y)=>shape.isPointInFill(new DOMPoint(x,y).matrixTransform(inverse));const ranges=[...frame.querySelectorAll('.dshwv-trow')].flatMap(el=>{const range=document.createRange();range.selectNodeContents(el);return [...range.getClientRects()].filter(r=>r.width&&r.height)});const smallest=Math.min(...[...frame.querySelectorAll('*')].filter(n=>n.children.length===0&&n.textContent.trim()&&n.getClientRects().length).map(n=>parseFloat(getComputedStyle(n).fontSize)));return ranges.length>0&&ranges.every(r=>[[r.left+.5,r.top+.5],[r.right-.5,r.top+.5],[r.left+.5,r.bottom-.5],[r.right-.5,r.bottom-.5]].every(([x,y])=>inside(x,y)))&&smallest>=10})()`);
      assert.equal(contained, true, 'every bubble row stays inside the shape and at least 10 px at ' + factor * 100 + '%');
      fs.writeFileSync(path.join(output, 'quota-layout-d-zoom-' + factor * 100 + '.png'), (await window.webContents.capturePage()).toPNG());
    }
    window.webContents.setZoomFactor(1); await delay(350);
    checks.push('layout D stays inside the bubble with at least 10 px text at 150% and 200% view zoom');
    if (process.env.WHALE_QUOTA_AUDIT === '1') {
      await ev(`(async()=>{window.__originalQuotaFetch=window.fetch;window.fetch=window.__quotaMockFetch;
        __whaleRenderTest.close();await new Promise(r=>setTimeout(r,350));window.__quotaFetches=[];
        __whaleRenderTest.open();__whaleRenderTest.open();__whaleRenderTest.open();await WhaleQuota.refresh(false);})()`);
      assert.deepEqual(await ev("__quotaFetches.filter(url=>url.startsWith('/api/quota?'))"), ['/api/quota?refresh=user']);
      await ev('(async()=>{__whaleRenderTest.open();await WhaleQuota.refresh(false)})()');
      assert.deepEqual(await ev("__quotaFetches.filter(url=>url.startsWith('/api/quota?'))"), ['/api/quota?refresh=user', '/api/quota?refresh=user']);
      await ev('window.fetch=window.__originalQuotaFetch;void 0');
      assert.deepEqual(await ev('window.__auditRejections'), []);
      checks.push('concurrent taps share one quota query and a later tap requests one fresh user refresh');
      fs.writeFileSync(path.join(output, 'desktop-audit.json'), JSON.stringify({ ok: true, scope: 'quota-only', checks }, null, 2));
      app.quit(); return;
    }
    await ev("window.__whaleRenderTest.close()"); await delay(320);
    await ev("__whaleAccount.setMode('api')");
    await ev("window.dispatchEvent(new CustomEvent('whale-open-editor',{detail:{editor:'workshop'}}))"); await delay(100);
    fs.writeFileSync(path.join(output, 'workshop-v3.png'), (await window.webContents.capturePage()).toPNG());
    await ev("document.querySelector('.whale-v3-dialog[open]').close(); (()=>{const s=document.getElementById('dshw-desktop-display');s.value='standalone';s.dispatchEvent(new Event('change'));})()"); await delay(150);
    assert.equal((await ev("whaleDesktop.command('mode')")), 'standalone');
    await ev("(()=>{const s=document.getElementById('dshw-desktop-display');s.value='follow-codex';s.dispatchEvent(new Event('change'));})()"); await delay(150);
    assert.equal((await ev("whaleDesktop.command('mode')")), 'follow-codex');
    checks.push('feedback and material-package panels render; redundant member details are absent and one mode button toggles both directions');
    assert.equal(await ev("whaleDesktop.command('desktop')"), true);
    await delay(180);
    await setHost({hostAlive:false,hostPid:0,window:'0',visible:false,attached:false});
    await delay(180);
    assert.equal(window.isVisible(), true, 'standalone survives missing Codex host');
    await setHost({hostAlive:true,hostPid:123456,window:'0',visible:true,attached:true,bounds:screen.dipToScreenRect(null,dip)});
    assert.equal(await ev("whaleDesktop.command('follow')"), true);
    await delay(180);
    assert.equal(window.isVisible(), true);
    assert.equal(window.getBounds().width, dip.width);
    checks.push('real Electron commands switch to desktop, survive absent host and return to the follow viewport');
    const savedConfig=fs.readFileSync(path.join(dataDir,'fixture-codex','config.toml'),'utf8');
    assert.equal(await ev("__whaleAccount.setMode('subscription')"),true);
    assert.equal(await ev("__whaleAccount.mode"),'subscription');
    await ev("__whaleAccount.toggleBubble(document.querySelector('.dshwv-root'))");
    await wait("document.querySelector('.whale-account-card')?.textContent.includes('本机近 7 天')",'subscription card uses real insights route');
    assert.equal(await ev("document.querySelector('.whale-account-card').textContent.includes('不能用百分比换算剩余 token')"),true);
    fs.writeFileSync(path.join(output,'subscription-mode.png'),(await window.webContents.capturePage()).toPNG());
    assert.equal(await ev("__whaleAccount.setMode('api')"),true);
    assert.equal(await ev("!!document.querySelector('.whale-account-card')"),false);
    assert.equal(fs.readFileSync(path.join(dataDir,'fixture-codex','config.toml'),'utf8'),savedConfig);
    await ev("document.querySelector('.dshwv-menu-btn').click(); const r=document.createRange();r.selectNodeContents(document.querySelector('.dshwv-menu'));getSelection().addRange(r); window.dispatchEvent(new Event('whale-mode-changing'));");
    assert.equal(await ev("getSelection().toString()"),'');
    assert.equal(await ev("document.querySelector('.dshwv-menu').classList.contains('dshwv-menu-open')"),false);
    assert.equal(await ev("getComputedStyle(document.querySelector('.dshwv-menu')).userSelect"),'none');
    checks.push('API/member switch changes the card only, preserves Codex config, and mode transition closes menu and clears selection');
    const p=await ev("(()=>{const r=document.querySelector('.dshwv-img').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await setHost({hostAlive:true,hostPid:123456,window:'0',visible:true,attached:true,bounds:screen.dipToScreenRect(null,dip),mouseButtons:1});
    setTestCursor(p);await delay(180);assert.equal(renderInfo().inputEnabled,false,'external drag never activates overlay');
    await setHost({hostAlive:true,hostPid:123456,window:'0',visible:true,attached:true,bounds:screen.dipToScreenRect(null,dip),mouseButtons:0});
    setTestCursor(p);await delay(180);
    checks.push('external mouse drag is passed through instead of stealing the host cursor');
    window.webContents.sendInputEvent({ type: 'mouseMove', x: 5, y: 5 }); await delay(180);
    // 原生裁切是 Windows 专属路径（shape.js 在非 win32 直接返回），macOS 只验证穿透。
    if (process.platform === 'win32') {
      const shapes=renderInfo().windowShape;
      assert.ok(shapes?.length>0);
      assert.ok(shapes.reduce((n,r)=>n+r.width*r.height,0)<dip.width*dip.height*.5,'empty client area is not a native overlay');
    }
    checks.push('native shape stays bounded to the visible pet and controls');
    const scale=await ev('Number(devicePixelRatio)');
    const python=process.env.WHALE_TEST_PYTHON;
    if(python){
      const result=await promisify(execFile)(python,[fileURLToPath(new URL('./region-probe.py',import.meta.url)),window.getNativeWindowHandle().readBigUInt64LE().toString(),String(process.pid),String(Math.round(2*scale)),String(Math.round(400*scale)),String(Math.round(p.x*scale)),String(Math.round(p.y*scale))],{windowsHide:true});
      const region=JSON.parse(result.stdout);assert.notEqual(region.kind,0);assert.deepEqual(region.contains,[false,true]);
      fs.writeFileSync(path.join(output,'native-region.json'),JSON.stringify(region));
      checks.push('native Windows region excludes the empty Codex text area and includes the whale');
    }
    await wait("!!document.querySelector('.whale-account-switch .dshwv-custbtn')", 'visible account mode selector mounts after widget creation');
    for (const [x,y] of [[0,0],[520,0],[0,370],[520,370]]) {
      await ev(`window.__whaleRenderTest.place(${x},${y},false);document.querySelector('.dshwv-menu-btn').click()`); await delay(300);
      const geometry = await ev("(()=>{const r=document.querySelector('.dshwv-menu').getBoundingClientRect().toJSON(),b=document.querySelector('.whale-account-switch .dshwv-custbtn').getBoundingClientRect().toJSON();return {viewport:{width:innerWidth,height:innerHeight},menu:r,selector:b,ok:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&b.top>=r.top&&b.bottom<=r.bottom}})()");
      assert.equal(geometry.ok,true,'corner menu and mode selector remain within viewport: '+JSON.stringify({position:{x,y},...geometry}));
      await ev("document.querySelector('.dshwv-menu-btn').click()");
    }
    await ev("document.querySelector('.dshwv-menu-btn').click()"); await delay(200);
    fs.writeFileSync(path.join(output,'control-panel.png'),(await window.webContents.capturePage()).toPNG());
    await ev("(()=>{const e=document.querySelector('.whale-account-switch select');e.value='subscription';e.dispatchEvent(new Event('change'));})()");
    await wait("__whaleAccount.mode==='subscription'",'subscription switch works through its actual selector');
    assert.equal(await ev("!!document.querySelector('.dshwv-menu-open')"),true,'display switch does not close the menu');
    await ev("(()=>{const e=document.querySelector('.whale-account-switch select');e.value='api';e.dispatchEvent(new Event('change'));})()");
    await wait("__whaleAccount.mode==='api'",'API switch works');
    assert.equal(await ev("!!document.querySelector('.dshwv-menu-open')"),true,'return to API keeps the same menu open');
    await ev("window.__shapeResizeStyle=document.createElement('style');__shapeResizeStyle.textContent='html.desktop .dshwv-menu{width:270px!important}';document.head.append(__shapeResizeStyle)");
    await wait("(()=>{const m=document.querySelector('.dshwv-menu').getBoundingClientRect();return __whaleShapeTest.status().rectangles.some(r=>r.x<=m.left&&r.y<=m.top&&r.x+r.width>=m.right&&r.y+r.height>=m.bottom)})()",'CSS-only layout changes update full native menu region');
    await ev("__shapeResizeStyle.remove()"); await delay(100);
    const electron = await import('electron');
    const before = electron.BrowserWindow.getAllWindows().length;
    await ev("window.dispatchEvent(new CustomEvent('whale-open-editor',{detail:{editor:'api'}}))");
    const opened = await (async () => {
      for (let i = 0; i < 60; i++) {
        if (electron.BrowserWindow.getAllWindows().length > before) return true;
        await delay(100);
      }
      return false;
    })();
    assert.equal(opened, true, 'the API editor route opens the standalone settings window');
    checks.push('the API editor route opens the standalone settings window');
    for (const win of electron.BrowserWindow.getAllWindows()) if (win !== window) win.close();
    await delay(200);
    await ev("if(!document.querySelector('.dshwv-menu-open'))document.querySelector('.dshwv-menu-btn').click()");
    await ev("document.querySelector('[data-action=\"toggle-usage-records\"]').click()");
    await wait("document.querySelector('[data-action=\"open-usage-history\"]')",'usage overview loaded'); await delay(300);
    await checkCorrectionForm({ ev, wait, whale: dispatcher.whale, checks });
    await ev("document.querySelector('[data-action=\"open-usage-history\"]').click()");
    await wait("document.querySelector('.dshwv-usage-wintitle')?.textContent==='API 消费记录'",'history modal loaded');
    await ev("document.querySelector('.dshwv-usage-close')?.click()"); await delay(300);
    assert.equal(await ev("window.whaleDesktop.command('usage')"), true);
    await wait("document.querySelector('.dshwv-usage-wintitle')?.textContent==='API 消费记录'",'tray usage command opens the history modal');
    checks.push('the tray usage command opens the history modal');
    assert.equal(await ev("getComputedStyle(document.querySelector('.dshwv-usage-mask')).backgroundColor"),'rgba(0, 0, 0, 0)');
    assert.equal(await ev("__whaleInputTest.hit({x:1,y:1})"),false,'a modal mask cannot intercept the transparent viewport corner');
    fs.writeFileSync(path.join(output,'usage-history.png'),(await window.webContents.capturePage()).toPNG());
    await ev("document.querySelector('.dshwv-usage-close').click();document.querySelector('[data-action=\"toggle-usage-records\"]').click()"); await delay(300);
    const settingsInventory=await ev("document.querySelector('.dshwv-menu').innerText");
    for(const label of [LABELS.role,LABELS.scale,LABELS.dataSource,LABELS.displayMode,LABELS.soundSettings,LABELS.bubble,LABELS.ledgerMenu,LABELS.advanced])assert.ok(settingsInventory.includes(label),'retained setting entry: '+label);
    for(const removed of ['音效与手感','会员额度详情','本地创意工坊'])assert.ok(!settingsInventory.includes(removed),'removed duplicate setting: '+removed);
    fs.writeFileSync(path.join(output,'compact-settings.png'),(await window.webContents.capturePage()).toPNG());
    await ev("window.dispatchEvent(new CustomEvent('whale-open-editor',{detail:{editor:'resources'}}))");
    await wait("document.querySelectorAll('.dshwv-resmask .dshwv-rescat').length===2", 'resource manager loads image and audio catalogues');
    assert.equal(await ev("document.querySelector('.dshwv-resmask').style.display"), 'flex');
    await ev("document.querySelector('.dshwv-resclose').click()");
    checks.push('resource manager loads real image and audio catalogues and closes without changing the menu');
    await ev("document.querySelector('[data-menu-id=\"bubble\"] button').click()");
    await wait("document.querySelector('.dshwv-bubmask')?.style.display==='flex' && document.querySelector('.dshwv-bubsec-first + .dshwv-bubrow .dshwv-bubchip')?.textContent.includes('首次点击')", 'bubble draft editor renders its first row');
    assert.ok(await ev("document.querySelectorAll('.dshwv-bubmask .dshwv-bubrow-drag').length") >= 1);
    await ev("document.querySelector('.dshwv-bubsec-first + .dshwv-bubrow .dshwv-bubchip').click()");
    await wait("document.querySelector('.dshwv-bubpal')?.children.length>=11", 'bubble palette renders available modules');
    await ev("document.querySelector('.dshwv-pvlab').click()");
    await wait("document.querySelector('.dshwv-qedit')?.style.display==='block' && document.querySelector('.dshwv-qcolwrap')", 'quick module editor renders color controls');
    await ev("document.querySelector('.dshwv-qcolwrap .dshwv-rgbhead').click()");
    assert.equal(await ev("!!document.querySelector('.dshwv-qcolmenu.dshwv-rgbopen')"), true);
    await ev("document.querySelectorAll('.dshwv-bubmask')[1].dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
    await ev("document.querySelectorAll('.dshwv-bubmask')[1].querySelector('.dshwv-bubbtn-no').click()");
    await wait("document.querySelector('.dshwv-confirmwin')?.parentElement.style.display==='flex'", 'discard bubble item confirmation');
    await ev("document.querySelector('.dshwv-confirmwin .dshwv-cropbtn-ok').click()");
    assert.equal(await ev("document.querySelectorAll('.dshwv-bubmask')[1].style.display"), 'none');
    await ev("document.querySelector('.dshwv-bubmask .dshwv-bubbtn-no').click()");
    assert.equal(await ev("document.querySelector('.dshwv-bubmask').style.display"), 'none');
    checks.push('bubble draft, palette, quick module editor and color selector render and cancel cleanly');
    await ev("window.dispatchEvent(new CustomEvent('whale-open-editor',{detail:{editor:'snap'}}))");
    await wait("document.querySelector('.dshwv-snapmask')?.style.display==='flex' && document.querySelectorAll('.dshwv-snaphandle').length===5", 'snap region editor renders its preview');
    assert.equal(await ev("(()=>{const input=document.querySelector('[title=\"左侧吸附区：距屏幕左边的宽度\"]');input.value='14';input.dispatchEvent(new Event('input',{bubbles:true}));return input.value})()"), '14');
    await ev("document.querySelector('.dshwv-snapbtn-no').click()");
    assert.equal(await ev("document.querySelector('.dshwv-snapmask').style.display"), 'none');
    checks.push('snap region editor updates its preview draft and cancels without saving');
    await ev("if(!document.querySelector('.dshwv-menu-open'))document.querySelector('.dshwv-menu-btn').click()");
    await setHost({hostAlive:true,hostPid:123456,window:'0',visible:true,attached:true,bounds:screen.dipToScreenRect(null,{...dip,width:360,height:320})});await delay(250);
    const smallMenu = await ev("(()=>{const menu=document.querySelector('.dshwv-menu');menu.scrollTop=menu.scrollHeight;const m=menu.getBoundingClientRect();const last=menu.querySelector('[data-menu-id=advanced] button')?.getBoundingClientRect();return {menu:m.toJSON(),last:last?.toJSON(),width:innerWidth,height:innerHeight,open:menu.classList.contains('dshwv-menu-open')}})()");
    fs.writeFileSync(path.join(output,'compact-settings-small.png'),(await window.webContents.capturePage()).toPNG());
    assert.ok(smallMenu.open && smallMenu.menu.left >= 0 && smallMenu.menu.top >= 0 && smallMenu.menu.right <= smallMenu.width + 1 && smallMenu.menu.bottom <= smallMenu.height + 1 && smallMenu.last && smallMenu.last.bottom <= smallMenu.menu.bottom + 1,
      'small viewport keeps the compact menu bounded and its final control reachable: ' + JSON.stringify(smallMenu));
    await setHost({hostAlive:true,hostPid:123456,window:'0',visible:true,attached:true,bounds:screen.dipToScreenRect(null,dip)});
    await ev("__whaleAccount.setMode('api')");
    checks.push('compact original-style menu retains the complete settings inventory and remains scrollable at 360x320');
    await ev("if(document.querySelector('.dshwv-menu-open'))document.querySelector('.dshwv-menu-btn').click()");
    checks.push('mode switch and details entry are discoverable; four corner menus fit and dialogs have no dimming backdrop');
    await ev("whaleDesktop.command('reset-position')"); await delay(350);
    const anchor=await ev("JSON.parse(localStorage.getItem('dshw-pos'))");
    assert.equal(anchor.hAnchor,'right');assert.equal(anchor.vAnchor,'bottom');
    assert.equal(await ev("(()=>{const r=document.querySelector('.dshwv-root').getBoundingClientRect();return r.left>innerWidth/2&&r.top>innerHeight/2&&r.right<=innerWidth&&r.bottom<=innerHeight})()"),true,'reset commits a visible bottom-right position');
    const remapsBefore=renderInfo().visibility.remaps;
    for(let cycle=0;cycle<6;cycle++){
      await ev("__whaleRenderTest.showCost(.003,{completionKind:'success',amount:.003,currency:'USD',costState:'observed',tokens:40,label:'本轮已观测消耗:'})");await delay(250);
      await ev("__whaleRenderTest.close()");await delay(350);
      const point=await ev("(()=>{const r=document.querySelector('.dshwv-img').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
      assert.ok(renderInfo().windowShape.some(r=>point.x>=r.x&&point.x<r.x+r.width&&point.y>=r.y&&point.y<r.y+r.height),'closing completion bubble retains whale in native region');
      assert.equal(window.isVisible(),true);
    }
    assert.equal(renderInfo().visibility.remaps,remapsBefore,'completion bubble cycles never hide/show the window');
    checks.push('bottom-right reset persists; six completion bubble close cycles retain whale region and never remap');
    await ev("document.querySelector('.dshwv-img').dispatchEvent(new Event('error'))");
    await wait("document.querySelector('.dshwv-img').src.startsWith('data:image/png') && document.querySelector('.dshwv-img').naturalWidth > 0", 'emergency default-role art decodes');
    assert.equal(await ev("document.querySelector('.dshwv-img').alt"), '小鲸鱼恢复占位图');
    checks.push('default-art failure handler produces network-independent visible emergency art');    fs.writeFileSync(path.join(output, 'desktop-audit.png'), (await window.webContents.capturePage()).toPNG());
    fs.writeFileSync(path.join(output, 'desktop-audit.json'), JSON.stringify({ ok: true, checks, viewport, link, expectedMissingImageConsoleMessages: errors.filter(message => /404|ERR_FILE_NOT_FOUND/.test(message)).length, dataDir }, null, 2));
    // Only this isolated test renderer is deliberately stalled. Production
    // Codex and its real companion remain untouched.
    ev('for (;;) {}').catch(() => {});
    await delay(80);
    app.quit();
  } catch (error) {
    const dialogs=await ev("[...document.querySelectorAll('dialog')].map(d=>({open:d.open,text:d.textContent.slice(0,1800)}))").catch(()=>[]);
    const rejections = await ev('window.__auditRejections || []').catch(()=>[]);
    const masks = await ev("[...document.querySelectorAll('.whale-sound-mask,.dshwv-bubmask,.dshwv-confirmmask')].map(m=>({ text: String(m.innerText || '').slice(0, 800), display: getComputedStyle(m).display }))").catch(()=>[]);
    fs.writeFileSync(path.join(output, 'desktop-audit.json'), JSON.stringify({ ok: false, checks, error: error.message, errors, rejections, masks, dialogs, dataDir }, null, 2));
    throw error;
  }
}
