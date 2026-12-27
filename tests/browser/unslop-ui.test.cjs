'use strict';

// Exercises exactly the renderer assets the private app protocol serves. The
// .invalid origin is Playwright-fulfilled in-process; no listener or SSH/Telnet.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');
const { createAppProtocol } = require('../../src/lib/app-protocol.cjs');
const { SessionStore } = require('../../src/lib/session-store.cjs');
const fixture = require('./theme-switch-fixture.cjs');
const version = require('../../package.json').version;

const root = path.resolve(__dirname, '../..');
const origin = 'https://sessiondock.invalid';
const baseline = process.env.SD_UNSLOP_BASELINE;
const evidence = process.env.SD_UNSLOP_SCREENSHOTS;
const themes = ['graphite-teal', 'cobalt', 'amber', 'ice', 'sage', 'plum', 'neon'];
const modes = ['dark', 'light'];
const sizes = [[1600,960],[1280,720],[960,640],[640,360]];
const devices = ['CORE-SW-01','EDGE-RTR-01','FW-HA-01','LAB-RTR-01'];
const command = 'show interfaces status'; // never leaves the fixture
const checks = [];
let browser;

before(async () => {
  browser = await chromium.launch({ headless:true, executablePath:process.env.SD_CHROMIUM,
    args:['--disable-gpu','--disable-webgl','--disable-dev-shm-usage','--disable-background-networking',
      '--font-render-hinting=none','--disable-lcd-text'] });
});
after(async () => {
  if (evidence) fs.writeFileSync(path.join(evidence, 'unslop-ui-metrics.json'), JSON.stringify(checks, null, 2));
  await browser?.close();
});

async function open({ uiTheme='graphite-teal', theme='dark', width=1600, height=960, empty=false, missing='', profiles=fixture.profiles, from=root } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-unslop-fixture-'));
  const server = createAppProtocol(from);
  const settings = new SessionStore(dir).saveSettings({
    theme, uiTheme, updateCheckOnStartup:false, focusNewTab:true,
    fontFamily:'Liberation Mono', fontSize:15, lineHeight:1.15,
  });
  const page = await browser.newPage({ viewport:{width,height}, locale:'ko-KR',
    colorScheme:theme, deviceScaleFactor:1, serviceWorkers:'block', timezoneId:'Asia/Seoul' });
  const errors=[], assetLoads=[];
  const close = async () => {
    await page.close();
    fs.rmSync(dir,{recursive:true,force:true});
    assert.deepEqual(errors, [], 'only listed local renderer resources are served; no renderer error or outbound request');
  };
  try {
    page.setDefaultTimeout(3700);
    page.on('pageerror', e => errors.push(e.message));
    await page.routeWebSocket(/.*/, ws => { errors.push(ws.url()); ws.close(); });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { errors.push(url.href); return route.abort(); }
      if (missing && url.pathname.endsWith('/themes/'+missing+'.css')) return route.fulfill({status:404,body:''});
      const response = await server(new Request('sessiondock://app'+url.pathname+url.search,
        { method:route.request().method() }));
      if (response.status !== 200) errors.push(url.pathname+' '+response.status);
      assetLoads.push(url.pathname);
      await route.fulfill({status:response.status, headers:Object.fromEntries(response.headers),
        body:Buffer.from(await response.arrayBuffer())});
    });
    const data=JSON.stringify({profiles:empty?[]:profiles,folders:empty?[]:fixture.folders,settings,version});
    await page.addInitScript('('+fixture.init+')('+data+');' + `
      sessionDock.clearBatchPreview = async () => null;
      demoIPC.writes = [];
      for (const k of ['runAutomation','runBatch','runPython','saveSession','saveFolder','upload','download']) {
        sessionDock[k] = async () => { demoIPC.writes.push(k); throw new Error('Application writes disabled in UI fixture'); };
      }
    `);
    await page.goto(origin+'/src/renderer/index.html');
    await page.locator('body[data-ready=true]').waitFor();
    await steady(page);
    if (from === root) assert.ok(assetLoads.includes('/src/renderer/unslop-polish.css'),'live packaged CSS is loaded');
    return {page,close};
  } catch (err) {
    await page.close();
    fs.rmSync(dir,{recursive:true,force:true});
    throw new Error(err.message+' | '+errors.join(' | '),{cause:err});
  }
}
async function withPage(config, fn) {
  const {page,close}=await open(config);
  try { return await fn(page); }
  finally { await close(); }
}
function steady(p) {
  return p.evaluate(async()=>{
    await document.fonts.ready;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
  });
}
async function snap(p,name) {
  if (!evidence) return;
  await p.mouse.move(1,1);await steady(p);
  await p.screenshot({path:path.join(evidence,name+'.png'),animations:'disabled',caret:'hide'});
}
function tab(p,name) {
  return p.locator('#tabs .terminal-tab[data-connection-id="demo-'+name+'"]');
}
async function connect(p, list = devices) {
  for (const name of list) {
    const profile=fixture.profiles.find(s=>s.name===name);
    await p.locator('.session-row[data-session-id="'+profile.id+'"] .session-name').dblclick();
    await p.locator('.terminal-pane[data-connection-id="demo-'+name+'"][data-status=connected]').waitFor();
    const data=fixture.output(name,true);
    await p.evaluate(({name,data})=>demoIPC.send(name,data),{name,data});
  }
  await tab(p,list[0]).click();
  await steady(p);
}
async function menu(p,action) {
  const item=p.locator('.menu-popup [data-command="'+action+'"]');
  const menu=p.locator('.menubar .menu').filter({has:item});
  await menu.locator('.menu-trigger').click();
  await menu.locator('.menu-popup [data-command="'+action+'"]').click();
}
const inputs = p => p.evaluate(() => demoIPC.inputs);
const serviceWrites = p => p.evaluate(() => demoIPC.writes);
const isFocused = (p,selector) => p.waitForFunction(s=>document.activeElement.matches(s), selector);
async function dialogClosed(p,selector){await p.locator(selector+'[open]').waitFor({state:'hidden'});}
async function openCommand(p, value=command, scope='all') {
  const field=p.locator('#command-input');
  await p.locator('#command-target').selectOption(scope);
  await field.fill(value);
  await field.focus();
  await p.keyboard.press('Enter');
  const dialog=p.locator('#message-dialog[open]');
  await dialog.waitFor();
  return dialog;
}
async function exactDraftAfterCancel(p) {
  await dialogClosed(p,'#message-dialog');
  await isFocused(p,'#command-input');
  assert.equal(await p.locator('#command-input').inputValue(),command);
}
async function assertLabel(dialog, name) {
  const a=await dialog.ariaSnapshot();
  assert.ok(a.split('\n')[0].includes(name),a.split('\n')[0]);
}

test('broadcast confirmations in all 14 modes block held Enter, name the scope, and restore unsent input', async () => {
  for (const uiTheme of themes) for(const theme of modes) await withPage({uiTheme,theme},async p=>{
    const key=uiTheme+'-'+theme;
    await connect(p);
    const entry=p.locator('#command-input');
    await p.locator('#command-target').selectOption('all');
    await entry.fill(command);
    await entry.evaluate(el=>{el.focus();el.setSelectionRange(2,5);});
    await p.keyboard.down('Enter');
    const d=p.locator('#message-dialog[open]');
    await d.waitFor();await isFocused(p,'#message-cancel');
    await assertLabel(d,'명령어 전송');
    assert.match(await p.locator('#message-ok').innerText(), /4개.*전송/,key);
    const description=await p.locator('#message-body').innerText();
    for (const device of devices) assert.ok(description.includes(device),key+': '+device);
    assert.match(description, /192\.0\.2\./,key);
    for(let i=0;i<4;i++)await p.keyboard.down('Enter');
    assert.deepEqual(await inputs(p),[],key+' repeated Enter while Cancel focused');
    assert.equal(await d.count(),1,key+' repeated Enter must not dismiss or approve');
    await p.keyboard.press('ArrowRight');await isFocused(p,'#message-ok');
    for(let i=0;i<4;i++)await p.keyboard.down('Enter');
    await p.keyboard.up('Enter');
    await steady(p);
    assert.equal(await d.count(),1,key+' release is not approval');
    assert.deepEqual(await inputs(p),[],key+' repeated Enter while approve focused');
    await p.keyboard.press('ArrowLeft');await isFocused(p,'#message-cancel');
    if(key==='graphite-teal-dark')await snap(p,'after-broadcast-focus');
    await p.keyboard.press('Escape');
    await exactDraftAfterCancel(p);
    assert.equal(await entry.evaluate(e=>[e.selectionStart,e.selectionEnd].join(':')),'2:5',key+' selection');
    assert.deepEqual(await inputs(p),[]);
    assert.deepEqual(await serviceWrites(p),[]);
    checks.push({kind:'broadcast',mode:key,focus:'cancel',heldEnter:0,mockSends:0});
  });
});

test('explicit mouse and keyboard confirmations send once only to mocked recipients',async()=>{
  for (const method of ['pointer','keyboard']) await withPage({},async p=>{
    await connect(p,devices.slice(0,3));
    const d=await openCommand(p);
    await isFocused(p,'#message-cancel');
    if(method==='pointer')await d.locator('#message-ok').click();
    else {await p.keyboard.press('ArrowRight');await isFocused(p,'#message-ok');await p.keyboard.press('Enter');}
    await dialogClosed(p,'#message-dialog');
    await p.waitForFunction(()=>demoIPC.inputs.length===3);
    const actual=await inputs(p);
    assert.deepEqual(actual.map(r=>r.id).sort(),devices.slice(0,3).map(n=>'demo-'+n).sort());
    assert.equal(new Set(actual.map(x=>x.s)).size,1);
    assert.ok(actual.every(item=>item.s===command+'\r'));
    assert.deepEqual(await serviceWrites(p),[]);
    checks.push({kind:'explicit-confirmation',method,mockSends:actual.length});
  });
});

test('if a receiver goes offline during the confirmation, do not send to any remaining target',async()=>{
  await withPage({},async p=>{
    await connect(p,devices.slice(0,3));
    const d=await openCommand(p);
    await p.evaluate(()=>sessionDockTest.simulateStatus('demo-FW-HA-01','disconnected',{reason:'모의 연결 종료'}));
    await p.locator('.terminal-pane[data-connection-id=demo-FW-HA-01][data-status=disconnected]').waitFor({state:'attached'});
    await d.locator('#message-ok').click();
    await dialogClosed(p,'#message-dialog');
    await p.getByText('확인 중 전송 대상이 변경되었습니다. 다시 확인해 주세요.',{exact:true}).waitFor();
    assert.deepEqual(await inputs(p),[]);
    assert.equal(await p.locator('#command-input').inputValue(),command);
    assert.deepEqual(await serviceWrites(p),[]);
  });
});

test('closing keyboard-opened settings, session, and folder restores address focus, plus sidebar navigation',async()=>{
  for(const uiTheme of themes)for(const theme of modes)await withPage({uiTheme,theme,width:960,height:640},async p=>{
    const address=p.locator('#connection-address');
    for(const [keys,id,label] of [
      [['Alt+t','Enter'],'settings-dialog','전체 설정'],
      [['Alt+f','Enter'],'session-dialog','새 세션'],
      [['Alt+f','ArrowDown','Enter'],'folder-dialog','새 폴더'],
    ]){
      await address.focus();
      for(const key of keys)await p.keyboard.press(key);
      const d=p.locator('#'+id+'[open]');
      await d.waitFor();await assertLabel(d,label);
      await p.keyboard.press('Escape');
      await dialogClosed(p,'#'+id);
      await isFocused(p,'#connection-address');
    }
    await p.locator('#hide-sidebar').focus();
    await p.keyboard.press('Enter');
    await p.waitForFunction(()=>document.body.classList.contains('sidebar-hidden'));
    await p.waitForFunction(()=>document.activeElement!==document.body &&
      document.activeElement.checkVisibility()&&!document.activeElement.closest('.sidebar'));
    await menu(p,'toggle-sidebar');await p.waitForFunction(()=>!document.body.classList.contains('sidebar-hidden'));
    await p.waitForFunction(()=>document.activeElement!==document.body&&document.activeElement.checkVisibility());
    checks.push({kind:'keyboard-return',mode:uiTheme+'-'+theme,dialogs:3,hideRestore:true});
    assert.deepEqual(await inputs(p),[]);
  });
});

test('group membership is announced independently of active tab, including within split',async()=>{
  await withPage({},async p=>{
    await connect(p,devices.slice(0,2));
    for(const split of [false,true]){
      if(split)await menu(p,'split-columns');
      const t=tab(p,devices[0]);
      await t.focus();
      const a=await t.ariaSnapshot();
      const active=await t.getAttribute('aria-selected');
      const getDescription=()=>t.evaluate(e=>[e.getAttribute('aria-label'),e.getAttribute('aria-description'),
        e.getAttribute('aria-describedby')?.split(' ').map(id=>document.getElementById(id)?.textContent).join(' ')].join(' '));
      const initial=await getDescription();
      await p.keyboard.press('Control+Space');
      await p.waitForFunction(()=>document.activeElement.classList.contains('command-selected'));
      assert.equal(await t.getAttribute('aria-selected'),active);
      assert.notEqual(await getDescription(),initial,a);
      assert.match(await getDescription(),/전송.*그룹|그룹.*전송/);
      await p.keyboard.press('Control+Space');
      await p.waitForFunction(()=>!document.activeElement.classList.contains('command-selected'));
      assert.equal(await getDescription(),initial);
    }
    assert.deepEqual(await inputs(p),[]);
  });
});

function visual(p){
  return p.evaluate(()=>{
    const q=s=>document.querySelector(s), c=n=>getComputedStyle(n);
    const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    const rgba=v=>{ ctx.clearRect(0,0,1,1);ctx.fillStyle='#000';ctx.fillStyle=v;
      ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].map((v,i)=>i===3?v/255:v);};
    const over=(f,b)=>f.slice(0,3).map((v,i)=>v*f[3]+b[i]*(1-f[3])).concat(1);
    const L=values=>values.slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
      .reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    const metas=[...document.querySelectorAll('.terminal-pane .pane-heading .pane-meta')].filter(n=>n.checkVisibility()).map(n=>{
      const parents=[];for(let e=n;e;e=e.parentElement)parents.unshift(e);
      const css=parents.map(c),fg=rgba(c(n).color);
      fg[3]*=css.reduce((a,s)=>a*Number(s.opacity),1);
      const bg=css.reduce((v,s)=>over(rgba(s.backgroundColor),v),document.body.classList.contains('light')?[255,255,255,1]:[0,0,0,1]);
      const values=[L(bg),L(over(fg,bg))].sort((a,b)=>b-a);
      return {text:n.textContent,active:!!n.closest('.terminal-pane.active'),ratio:(values[0]+.05)/(values[1]+.05)};
    });
    function reading(selector){
      const n=q(selector);if(!n?.checkVisibility())return null;
      const r=n.getBoundingClientRect(), range=document.createRange();range.selectNodeContents(n);
      const t=range.getBoundingClientRect();
      return {text:n.innerText,box:[r.left,r.top,r.right,r.bottom],content:[t.left,t.top,t.right,t.bottom],
        full:n.scrollWidth<=n.clientWidth+1 && t.left>=r.left-1 && t.right<=r.right+1 && t.bottom<=r.bottom+1};
    }
    return {metas, width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth-innerWidth,
      warning:reading('#command-target-label'), protocol:reading('#status-protocol'),
      fields:['#command-input','#send-command','#command-target','.statusbar'].map(reading),
      rows:sessionDockTest.colors().rows};
  });
}

test('14 arrangements are stable at four widths; light pane labels and narrow safety text stay readable', {timeout:120000}, async()=>{
  for(const uiTheme of themes)for(const theme of modes)await withPage({uiTheme,theme},async p=>{
    const key=uiTheme+'-'+theme;
    await connect(p,devices.slice(0,2));
    await menu(p,'split-columns');
    await p.locator('.split-tab-group[data-split-axis=columns]').waitFor();
    const states=[];
    for(const [width,height] of sizes){
      await p.setViewportSize({width,height});await steady(p);
      const m=await visual(p);
      assert.equal(m.metas.length,2,key+' two pane headings');assert.ok(m.overflow<=1,key+' document overflow');
      if(theme==='light')for(const text of m.metas)assert.ok(text.ratio>=4.5,key+' '+width+' '+JSON.stringify(text));
      states.push({size:[width,height],ratios:m.metas.map(x=>Math.round(x.ratio*100)/100)});
      if(key==='sage-light'&&width===960)await snap(p,'after-sage-light-split');
    }
    for(const scope of ['split','all','selected','sensitive']){
      if(scope==='sensitive'){await p.locator('#command-target').selectOption('active');await p.locator('#command-sensitive').check();}
      else await p.locator('#command-target').selectOption(scope);
      await steady(p);
      const m=await visual(p);
      assert.ok(m.warning?.full,key+' 640×360 '+scope+' '+JSON.stringify(m.warning));
      if(scope==='sensitive'){
        assert.equal(await p.locator('#command-input').getAttribute('type'),'password');
        assert.ok(await p.locator('#command-target').isDisabled());
      }
      for(const cell of m.fields.filter(Boolean))assert.ok(cell.box[0]>=-1&&cell.box[2]<=641&&cell.box[3]<=361,key+' mandatory control in view');
      if(key==='graphite-teal-light'&&scope==='all')await snap(p,'after-narrow-command-warning');
    }
    await p.locator('#command-sensitive').uncheck();
    await menu(p,'split-rows');await p.locator('.split-tab-group[data-split-axis=rows]').waitFor();
    await steady(p);states[3].stackedRows=(await visual(p)).rows;
    assert.ok(states[3].stackedRows>=1,key+' stacked panes keep output visible at minimum size');
    await menu(p,'split-off');
    await connect(p,[devices[3]]);
    await p.evaluate(()=>sessionDockTest.simulateStatus('demo-LAB-RTR-01','disconnected',{reason:'모의 네트워크 응답 시간 초과'}));
    await steady(p);
    const telnet=await visual(p);
    assert.ok(telnet.protocol?.full,key+' disconnected Telnet warning '+JSON.stringify(telnet.protocol));
    assert.match(telnet.protocol.text,/평문|암호화 없음/i);
    if(key==='graphite-teal-dark')await snap(p,'after-narrow-telnet-warning');
    assert.deepEqual(await inputs(p),[]);
    checks.push({kind:'responsive',mode:key,states,telnet:telnet.protocol.text});
  });
});

test('first-run action opens a named editor; import/export jump works from keyboard without performing a write',async()=>{
  await withPage({empty:true,width:960,height:640},async p=>{
    const create=p.locator('#empty-create-session');
    await create.waitFor();await create.focus();await p.keyboard.press('Enter');
    await assertLabel(p.locator('#session-dialog[open]'),'새 세션');
    await p.keyboard.press('Escape');await dialogClosed(p,'#session-dialog');
    await isFocused(p,'#empty-create-session');
    await snap(p,'after-first-run');
    await p.locator('#open-settings').click();
    await p.locator('[data-settings-page=sessions]').click();
    for(const target of ['session-export','session-import']){
      const jump=p.locator('#session-data-nav [data-session-data-jump='+target+']');
      await jump.focus();await p.keyboard.press('Enter');
      await isFocused(p,'#'+target);
      const label=p.locator('#'+target);
      const view=await label.evaluate(n=>{
        const r=n.getBoundingClientRect();const s=n.closest('.session-options-body').getBoundingClientRect();
        const nav=document.querySelector('#session-data-nav').getBoundingClientRect();
        return r.top>=Math.max(s.top,nav.bottom)-1 && r.bottom<=s.bottom+1;
      });
      assert.ok(view,target+' heading is in the scroll viewport');
      if(target==='session-export')assert.ok(await p.locator('#export-sessions').isVisible());
    }
    await snap(p,'after-import-export-navigation');
    assert.deepEqual(await inputs(p),[]);assert.deepEqual(await serviceWrites(p),[]);
  });
});

test('compact external-free settings keep a real first row of theme names and the apply action initially visible',async()=>{
  await withPage({uiTheme:'ice',theme:'light',width:640,height:360},async p=>{
    await p.locator('#open-settings').click();await p.locator('[data-settings-page=appearance]').click();
    await steady(p);
    const geometry=await p.locator('.ui-theme-card-name').first().evaluate(n=>{
      const r=n.getBoundingClientRect();const s=n.closest('.session-options-body').getBoundingClientRect();
      return { nameVisible:r.top>=s.top-1&&r.bottom<=s.bottom+1, label:n.innerText,
        overflow:document.documentElement.scrollWidth-innerWidth };
    });
    assert.ok(geometry.nameVisible,JSON.stringify(geometry));
    assert.match(geometry.label,/Graphite Teal/);
    assert.ok(geometry.overflow<=1);
    assert.ok(await p.locator('#settings-apply').isVisible());
    await snap(p,'after-narrow-appearance');
  });
});

test('advanced renderer dialogs have bound, visible headings and close without action',async()=>{
  await withPage({width:960,height:640},async p=>{
    await connect(p,devices.slice(0,2));
    for(const [action,name] of [['keymap','키 매핑'],['automation','자동화'],['batch-run','장비 일괄 실행']]){
      await menu(p,action);
      const d=p.locator('dialog[open]').first();
      await d.waitFor();await assertLabel(d,name);
      const hasTitle=await d.evaluate(n=>document.getElementById(n.getAttribute('aria-labelledby'))?.matches('h2'));
      assert.ok(hasTitle,action);
      await p.keyboard.press('Escape');await d.waitFor({state:'hidden'});
    }
    assert.deepEqual(await inputs(p),[]);
    assert.deepEqual(await serviceWrites(p),[]);
  });
});

test('compact Cobalt and Ice sidebar controls, Classic brand name, and terminal context navigation',async()=>{
  for (const uiTheme of ['cobalt','ice']) await withPage({uiTheme,theme:'light',width:960,height:640},async p=>{
    await p.locator('#sidebar-resizer').focus();
    await p.keyboard.press('Home');
    for(let i=0;i<14;i++)await p.keyboard.press('ArrowLeft');
    await steady(p);
    const geometry=await p.locator('.sidebar-header').evaluate(n=>{
      const title=n.querySelector('#sidebar-title');
      const tools=[...n.querySelectorAll('.sidebar-header-tools .icon-button')].filter(b=>b.checkVisibility());
      return {width:n.closest('.sidebar').clientWidth,title:[title.clientWidth,title.scrollWidth],
        tools:tools.map(b=>[b.getBoundingClientRect().width,b.getBoundingClientRect().height])};
    });
    assert.ok(geometry.width<=191,uiTheme+JSON.stringify(geometry));
    assert.ok(geometry.title[0]>=geometry.title[1]-1,uiTheme+' title clipped '+JSON.stringify(geometry));
    assert.ok(geometry.tools.length>=5 && geometry.tools.every(([w,h])=>w>=24&&h>=24),JSON.stringify(geometry));
    const brand=p.locator('.brand');
    assert.equal(await brand.locator('.cb-wordmark').count(),0);
    assert.equal(((await brand.ariaSnapshot()).match(/SessionDock/g)||[]).length,1);
  });
  await withPage({width:640,height:360},async p=>{
    await connect(p,devices.slice(0,2));
    const work=p.locator('.terminal-pane.active .xterm-helper-textarea');
    await work.focus();
    const rect=await p.locator('.terminal-pane.active .xterm-screen').boundingBox();
    await p.mouse.click(rect.x+Math.min(15,rect.width/2),rect.y+Math.min(15,rect.height/2),{button:'right'});
    const ctx=p.locator('#context-menu:not(.hidden)');await ctx.waitFor();
    const ordered=await ctx.locator('[role=menuitem]').evaluateAll(items=>items.slice(0,3).map(e=>e.getAttribute('aria-label')));
    assert.deepEqual(ordered,['복사','붙여넣기','터미널 찾기…']);
    assert.equal(await ctx.locator('[role=menuitem]').count(),21);
    assert.ok(await ctx.locator('hr').count()>=4);
    assert.ok(await ctx.evaluate(n=>n.scrollHeight>n.clientHeight));
    await snap(p,'after-terminal-context');
    const expected=await ctx.locator('button[role=menuitem]:not(:disabled)').last().getAttribute('aria-label');
    await p.keyboard.press('End');
    assert.equal(await p.evaluate(()=>document.activeElement.getAttribute('aria-label')),expected);
    await p.keyboard.press('Escape');await ctx.waitFor({state:'hidden'});
    await isFocused(p,'.terminal-pane.active .xterm-helper-textarea');
    assert.deepEqual(await inputs(p),[]);assert.deepEqual(await serviceWrites(p),[]);
  });
});

test('capture exact before scenes from the previous copy, with no action',{skip:!baseline||!evidence},async()=>{
  await withPage({from:baseline},async p=>{
    await connect(p);await openCommand(p);
    await snap(p,'before-broadcast-focus');
    await p.keyboard.press('Escape');await dialogClosed(p,'#message-dialog');
    assert.deepEqual(await inputs(p),[]);
  });
  await withPage({from:baseline,uiTheme:'sage',theme:'light',width:960,height:640},async p=>{
    await connect(p,devices.slice(0,2));await menu(p,'split-columns');
    await p.locator('.split-tab-group[data-split-axis=columns]').waitFor();
    const theme=await p.locator('body').getAttribute('data-ui-theme');
    await snap(p,theme==='sage'?'before-sage-light-split':'before-graphite-light-split');
    assert.deepEqual(await inputs(p),[]);
  });
  await withPage({from:baseline,theme:'light',width:1600,height:960},async p=>{
    await connect(p,devices.slice(0,2));await menu(p,'split-columns');
    await p.locator('.split-tab-group[data-split-axis=columns]').waitFor();
    await p.setViewportSize({width:640,height:360});
    await p.locator('#command-target').selectOption('all');
    await snap(p,'before-narrow-command-warning');
    assert.deepEqual(await inputs(p),[]);
  });
  await withPage({from:baseline,width:640,height:360},async p=>{
    await connect(p,[devices[3]]);
    await p.evaluate(()=>sessionDockTest.simulateStatus('demo-LAB-RTR-01','disconnected',{reason:'모의 네트워크 응답 시간 초과'}));
    await snap(p,'before-narrow-telnet-warning');
    assert.deepEqual(await inputs(p),[]);
  });
  await withPage({from:baseline,uiTheme:'ice',theme:'light',width:640,height:360},async p=>{
    await p.locator('#open-settings').click();
    const hasAppearance=await p.locator('[data-settings-page=appearance]').count();
    const section=hasAppearance?'appearance':'general';
    await p.locator('[data-settings-page="'+section+'"]').click();
    await p.locator('[data-settings-panel="'+section+'"]').waitFor();
    await snap(p,'before-narrow-'+section);
    assert.deepEqual(await inputs(p),[]);
  });
});

for (const uiTheme of themes) for (const theme of modes) {
  test('compact broadcast review '+uiTheme+' '+theme, async()=>withPage({uiTheme,theme,width:1280,height:720},async p=>{
    await connect(p,fixture.profiles.map(x=>x.name));
    await p.setViewportSize({width:640,height:360});
    const body=p.locator('#message-body');
    const top=()=>body.evaluate(b=>b.scrollTop);
    for(const value of ['show clock','show '+ 'a'.repeat(1200),'show clock']){
      await openCommand(p,value);
      await steady(p);
      await isFocused(p,'#message-cancel');
      assert.equal(await top(),0);
      const preview=body.locator('.message-command');
      assert.equal(await preview.textContent(),value);
      if(value==='show clock'){
        await snap(p,'broadcast-'+uiTheme+'-'+theme);
        assert.ok(await preview.evaluate(c=>{
          const b=c.parentElement.getBoundingClientRect(),r=c.getBoundingClientRect();
          return c.clientHeight>=c.scrollHeight && r.top>=b.top && r.bottom<=b.bottom;
        }),'whole command visible on open');
      }
      await p.keyboard.press('ArrowDown');
      assert.ok(await top()>0);
      await isFocused(p,'#message-cancel');
      await p.keyboard.press('End');
      assert.ok(await body.evaluate(b=>b.scrollTop+b.clientHeight>=b.scrollHeight-1 && b.scrollWidth<=b.clientWidth));
      await p.keyboard.press('Escape');
      await dialogClosed(p,'#message-dialog');
    }
    assert.deepEqual(await inputs(p),[]);
  }));
}

test('command Enter repeats stop at terminal handoff until release',async()=>withPage({},async p=>{
  await connect(p,devices.slice(0,1));
  await p.locator('#command-input').fill(command);
  const key=p.keyboard;
  await key.down('Enter');
  await isFocused(p,'.xterm-helper-textarea');
  await key.down('Enter');await key.down('Enter');await key.up('Enter');
  await steady(p);
  assert.deepEqual((await inputs(p)).map(i=>i.s),[command+'\r']);
  await key.type('x');
  await key.down('Enter');await key.down('Enter');await key.up('Enter');
  await steady(p);
  assert.equal((await inputs(p)).map(i=>i.s).join(''),command+'\rx\r\r');
}));

for(const uiTheme of themes.slice(1)) test('missing stylesheet '+uiTheme,async()=>withPage({
  uiTheme,missing:uiTheme,width:960,height:640
},async p=>{
  await snap(p,'missing-'+uiTheme);
  assert.equal(await p.locator('body').getAttribute('data-ui-theme'),null);
  assert.equal(await p.locator('body.cb-ui').count(),0);
  await connect(p,devices.slice(0,1));
}));

test('Ice address field remains clickable with sidebar open and folded at narrow widths',async()=>{
  for(const theme of modes)await withPage({uiTheme:'ice',theme},async p=>{
    for(const width of [426,460,480,512,600,625,626,640,800]){
      await p.setViewportSize({width,height:Math.max(240,Math.round(width*9/16))});
      for(const folded of [false,true]){
        await steady(p);
        const valid=await p.evaluate(()=>{
          const addr=document.getElementById('connection-address').getBoundingClientRect();
          return addr.width>=60 && addr.right<=document.getElementById('address-connect').getBoundingClientRect().left &&
            ['connection-address','connection-protocol','address-connect','open-settings','quick-options'].every(id=>{
              const el=document.getElementById(id),r=el.getBoundingClientRect();
              return r.left>=0 && r.right<=innerWidth && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
            });
        });
        assert.ok(valid,JSON.stringify({theme,width,folded}));
        if(width===426&&!folded)await snap(p,'ice-426-'+theme);
        await p.evaluate(()=>document.querySelector('.menubar [data-command="toggle-sidebar"]').click());
      }
    }
  });
});

test('Ctrl+K reveals a collapsed search before any subsequent terminal input',async()=>{
  for(const uiTheme of themes)await withPage({uiTheme},async p=>{
    await connect(p,devices.slice(0,1));
    await menu(p,'toggle-sidebar');
    await p.click('.terminal-pane .xterm-screen');
    await p.keyboard.press('Control+k');
    await p.keyboard.type('xyz');
    assert.deepEqual(await inputs(p),[]);
    assert.equal(await p.inputValue('#session-search'),'xyz');
    await isFocused(p,'#session-search');
  });
});

test('quick connect requires fresh Enter for a candidate and blocks repeats through terminal handoff',async()=>withPage({},async p=>{
  const key=p.keyboard, field=p.locator('#connection-address');
  await p.evaluate(()=>{demoIPC.direct=[];sessionDock.connectAddress=async address=>{demoIPC.direct.push(address);return null;};});
  for(const shift of [false,true]){
    await field.fill('127.0.0.1:2222');
    if(shift)await key.down('Shift');
    for(let n=0;n<5;n++)await key.down('Enter');
    await key.up('Enter');
    if(shift)await key.up('Shift');
  }
  assert.equal(await p.evaluate(()=>demoIPC.direct.length),2);
  await field.fill('CORE-SW');
  await key.down('Enter');await key.down('Enter');await key.up('Enter');
  assert.deepEqual(await p.evaluate(()=>demoIPC.opened),[]);
  await key.press('ArrowDown');await key.down('Enter');
  await isFocused(p,'.xterm-helper-textarea');
  await key.down('Enter');await key.down('Enter');await key.up('Enter');
  assert.deepEqual(await p.evaluate(()=>demoIPC.opened),['CORE-SW-02']);
  assert.deepEqual(await inputs(p),[]);
  await key.press('Enter');
  assert.equal((await inputs(p)).map(i=>i.s).join(''),'\r');
}));

test('tree delete submits the original single and multi selection versions',async()=>{
  const profiles=fixture.profiles.slice(0,2).map((s,i)=>({...s,updatedAt:new Date(1700000000000+i).toISOString()}));
  for(const count of [1,2])await withPage({profiles},async p=>{
    await p.evaluate(()=>{sessionDock.deleteSessions=async(...args)=>{demoIPC.deleteArgs=args;};});
    const selected=profiles.slice(0,count);
    for(const {id} of selected)await p.locator('.session-row[data-session-id="'+id+'"]').click({modifiers:['Control']});
    await p.keyboard.press('Delete');
    await p.locator('#message-dialog[open]').waitFor();
    await p.evaluate(async()=>{const data=await sessionDock.bootstrap();data.sessions[0].updatedAt='changed';});
    await p.click('#message-ok');
    assert.deepEqual(await p.evaluate(()=>demoIPC.deleteArgs),[
      selected.map(s=>s.id),Object.fromEntries(selected.map(s=>[s.id,s.updatedAt]))
    ]);
  });
});

test('inactive theme sheets are idle while the selected design stays enabled',async()=>{
  for(const uiTheme of ['graphite-teal','neon','ice'])await withPage({uiTheme},async p=>{
    const enabled=await p.evaluate(()=>Array.from(document.querySelectorAll('link[href^="themes/"]'))
      .filter(link=>!link.sheet.disabled).map(link=>link.getAttribute('href')));
    assert.deepEqual(enabled,uiTheme==='graphite-teal'?[]:['themes/'+uiTheme+'.css']);
  });
});
