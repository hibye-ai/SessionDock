const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const project = process.cwd();
const test = require('node:test');
const os = require('node:os');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-sftp-test-'));
const {chromium} = require(project + '/node_modules/playwright');
const {SessionStore} = require(project + '/src/lib/session-store.cjs');
const {logLocation} = require(project + '/src/lib/logging-settings.cjs');
const evidence = root;
const fixture = new SessionStore(fs.mkdtempSync(path.join(root, 'store-')));
const profiles = ['Alpha SSH', 'Bravo SSH', 'Charlie Telnet'].map((name,i)=>fixture.saveSession({
  name, host:'192.0.2.'+(10+i), protocol:i===2?'telnet':'ssh', folder:''
}));
fixture.saveSettings({confirmTabClose:false,updateCheckOnStartup:false});
const base = fixture.getSettings();
let browser;
const cases = {};
async function launch({width=1100,height=700,deviceScaleFactor=1,settings={}}={}) {
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor, locale:'ko-KR'});
  page.setDefaultTimeout(2500);
  page.on('pageerror',err=>console.error('PAGE ERROR',err.message));
  const store = new SessionStore(fs.mkdtempSync(path.join(root, 'store-')));
  store.saveSettings({...base,...settings});
  await page.exposeFunction('writeSettings', next=>store.saveSettings(next));
  await page.exposeFunction('readSettings', ()=>store.getSettings());
  await page.exposeFunction('makePreview', input=>logLocation({...store.getSettings(),...input},path.join(root,'logs'),{name:'예시 세션 1',host:'192.0.2.10',port:22,username:'example-user',protocol:'ssh'},'preview1',new Date('2026-12-12T10:00:00Z')).filename);
  await page.addInitScript(({profiles,defaultLogDirectory})=>{
    let emit, index=0;
    const calls=[];
    const control={calls,emit:e=>emit(e),listError:null};
    const rec=(name,...args)=>calls.push([name,...args]);
    const noop=async()=>null;
    window.qa=control;
    window.sessionDock={
      bootstrap:async()=>({version:'0.1.9',sessions:profiles,folders:[],credentials:[],sharedSources:[],snippets:[{id:'active',name:'활성',command:'test-active',target:'active'},{id:'selected',name:'그룹',command:'test-group',target:'selected'},{id:'all',name:'전체',command:'test-all',target:'all'}],settings:await readSettings(),defaultLogDirectory,encryptionAvailable:true,platform:'win32',testMode:true}),
      windowState:async()=>({maximized:false,focused:true,runtimeTransparent:false}),
      systemFonts:async()=>['DejaVu Sans Mono','Noto Sans CJK KR'],
      onEvent:cb=>{emit=cb;return()=>{};},rendererReady:noop,
      updateStatus:async()=>({}),updateRestartPending:async()=>false,updateResult:noop,takeUpdateNotice:noop,takeSharedStartupNotice:noop,
      readLayout:async()=>(await readSettings()).layout,saveLayout:async layout=>{rec('saveLayout',layout);return (await writeSettings({layout})).layout;},
      saveSettings:async data=>{rec('saveSettings',data);return writeSettings(data);},
      logPreview:makePreview,chooseLogDirectory:async()=> defaultLogDirectory+'/chosen',showLogs:async()=>{rec('showLogs');if(control.logMode==='reject')throw Error('RAW_SECRET_PATH');return control.logMode==='failure'?'RAW_SECRET_PATH':'';},
      connect:async sessionId=>{const id='connection-'+(++index);rec('connect',sessionId,id);emit({type:'status',id,status:'connected'});return {id};},
      disconnect:async id=>{rec('disconnect',id);return null;},input:async(id,value)=>{rec('input',id,value);},resize:noop,resizeMany:noop,outputAck:noop,
      listDirectory:async(id,pathname)=>{
        rec('ls',id,pathname);
        if(control.listError)throw Error(control.listError);
        return {path:pathname==='.'?'/home/demo':pathname,entries:[
          {name:'alpha.txt',type:'file',size:112},{name:'bravo.txt',type:'file',size:344},
          {name:'아주긴파일이름'.repeat(14)+'.txt',type:'file',size:4600},{name:'.hidden',type:'file',size:1024},
          {name:'subfolder',type:'directory'},
          ...Array.from({length:20},(_,i)=>({name:'entry-'+i+'.txt',type:'file',size:1200})),
        ]};
      },
      download:async(id,name)=>{rec('download',id,name);return false;},
      removeRemote:async(id,name)=>{rec('removeRemote',id,name);return false;},
      cancelTransfer:async(id,job)=>rec('cancelTransfer',id,job),
      writeClipboard:async value=>rec('clipboard',value),
      previewCsv:async opts=>{rec('previewCsv',opts);return {token:'local-qa',mapping:'수동',sessions:Array.from({length:18},(_,i)=>({folder:'긴폴더/'.repeat(14),name:'긴 세션 이름'.repeat(12),host:'192.0.2.'+i,protocol:'ssh',port:22}))};},
      applyCsv:async request=>{rec('applyCsv',request);return {added:18};},
      saveSampleCsv:async()=>{rec('sample');return true;},
      importSessions:async kind=>{rec('importSessions',kind);return {added:1};},exportSessions:async()=>{rec('exportSessions');return true;},
    };
  },{profiles,defaultLogDirectory:path.join(root,'logs')});
  await page.goto(pathToFileURL(project+'/src/renderer/index.html').href);
  await page.waitForSelector('body[data-ready=true]');
  await page.evaluate(()=>document.fonts.ready);
  return page;
}
const shot=(page,name)=>page.screenshot({path:path.join(evidence,name+'.png'),animations:'disabled'});
const calls=(page,name)=>page.evaluate(name=>qa.calls.filter(call=>call[0]===name),name);
const rects=(page,selectors)=>page.evaluate(selectors=>Object.fromEntries(selectors.map(selector=>{
  const e=document.querySelector(selector), r=e.getBoundingClientRect(), center=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
  return [selector,{x:r.x,y:r.y,w:r.width,h:r.height,bottom:r.bottom,right:r.right,cw:e.clientWidth,sw:e.scrollWidth,ch:e.clientHeight,sh:e.scrollHeight,top:e.scrollTop,hit:center?.closest('button,input,select')?.id||center?.className||null}];
})),selectors);
const menu=async(page,title,command)=>{
  const trigger=page.getByRole('button',{name:title,exact:true});
  await trigger.click();
  await page.locator('.menu-popup:visible [data-command="'+command+'"]').click();
};
const tools=(p,c)=>menu(p,'도구(T)',c);
const view=(p,c)=>menu(p,'보기(V)',c);
async function connect(page,i){
  await page.locator('.session-row').filter({hasText:profiles[i].name}).dblclick();
  await page.waitForFunction(n=>document.querySelectorAll('.terminal-pane').length===n,(await calls(page,'connect')).length);
}
async function files(page){
  await connect(page,0);
  await page.locator('#toggle-files').click();
  await page.locator('.remote-file[data-name="alpha.txt"]').waitFor();
}
test('saved commands show and send only their confirmed targets', async()=>{
  browser=await chromium.launch({headless:true});
  try {
    const p=await launch(); await connect(p,0); await connect(p,1); await view(p,'nav-snippets');
    const card=id=>p.locator('.snippet-card[data-snippet-id="'+id+'"]');
    assert.match(await card('all').innerText(),/연결된 모든 세션/);
    assert.match(await card('all').getAttribute('title'),/전송 대상: 연결된 모든 세션/);
    assert.match(await card('selected').getAttribute('aria-label'),/선택한 탭 그룹/);
    assert.equal(await card('selected').getAttribute('aria-disabled'),'true');
    await card('all').click(); assert.match(await p.locator('#message-body').innerText(),/전송 범위: 연결된 모든 세션/);
    await p.locator('#message-cancel').click(); assert.equal((await calls(p,'input')).length,0);
    await card('active').focus(); await p.keyboard.press('Enter');
    assert.match(await p.locator('#message-body').innerText(),/전송 범위: 현재 세션/);
    await p.locator('#message-ok').click(); await p.waitForFunction(()=>qa.calls.some(x=>x[0]==='input'));
    assert.deepEqual((await calls(p,'input')).map(x=>x.slice(1)),[['connection-2','test-active\r']]);
    await p.locator('.terminal-tab[data-connection-id="connection-1"]').click({modifiers:['Control']});
    assert.equal(await card('selected').getAttribute('aria-disabled'),'false');
    await card('selected').click({button:'right'});
    await p.getByRole('menuitem',{name:'선택한 탭 그룹에 전송'}).click();
    assert.match(await p.locator('#message-body').innerText(),/Alpha SSH/);
    await p.locator('#message-ok').click(); await p.waitForFunction(()=>qa.calls.filter(x=>x[0]==='input').length===2);
    assert.deepEqual((await calls(p,'input')).at(-1).slice(1),['connection-1','test-group\r']);
    await card('all').click();
    assert.match(await p.locator('#message-body').innerText(),/Alpha SSH, Bravo SSH/);
    await p.locator('#message-ok').click(); await p.waitForFunction(()=>qa.calls.filter(x=>x[0]==='input').length===4);
    assert.deepEqual((await calls(p,'input')).slice(2).map(x=>x.slice(1)),[['connection-1','test-all\r'],['connection-2','test-all\r']]);
    // A disconnected active tab does not prevent a saved group/all target from
    // reaching other connected sessions. The active-only target stays disabled.
    await p.evaluate(()=>qa.emit({type:'status',id:'connection-2',status:'disconnected'}));
    assert.equal(await card('active').getAttribute('aria-disabled'),'true');
    assert.match(await card('active').getAttribute('aria-label'),/현재 탭이 연결되어 있지 않습니다/);
    for(const id of ['selected','all'])assert.equal(await card(id).getAttribute('aria-disabled'),'false');
    await card('all').dispatchEvent('contextmenu',{clientX:50,clientY:50,bubbles:true});
    await p.getByRole('menuitem',{name:'연결된 모든 세션에 전송'}).click();
    assert.match(await p.locator('#message-body').innerText(),/Alpha SSH/);
    await p.locator('#message-ok').click();await p.waitForFunction(()=>qa.calls.filter(x=>x[0]==='input').length===5);
    assert.deepEqual((await calls(p,'input')).at(-1).slice(1),['connection-1','test-all\r']);
    await card('selected').focus();await p.keyboard.press('Enter');await p.locator('#message-ok').click();
    await p.waitForFunction(()=>qa.calls.filter(x=>x[0]==='input').length===6);
    assert.deepEqual((await calls(p,'input')).at(-1).slice(1),['connection-1','test-group\r']);
    await p.evaluate(()=>qa.emit({type:'status',id:'connection-2',status:'connected'}));
    await p.locator('#command-sensitive').check();
    assert.equal(await card('all').getAttribute('aria-disabled'),'true');
    assert.match(await card('all').getAttribute('aria-label'),/민감 입력 또는 인증 중/);
    assert.equal(await card('active').getAttribute('aria-disabled'),'false');
    await p.locator('#command-sensitive').uncheck();
    assert.equal(await card('all').getAttribute('aria-disabled'),'false');
    await card('selected').click();
    await p.locator('.terminal-tab[data-connection-id="connection-2"]').evaluate(e=>e.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true})));
    await p.locator('#message-ok').click(); await p.waitForTimeout(50);
    assert.equal((await calls(p,'input')).length,6);
    assert.match(await p.locator('#toasts').innerText(),/전송 대상이 변경/);
    await card('all').click();
    await p.evaluate(()=>qa.emit({type:'status',id:'connection-1',status:'disconnected'}));
    await p.locator('#message-ok').click(); await p.waitForTimeout(50);
    assert.equal((await calls(p,'input')).length,6);
    assert.match(await p.locator('#toasts').innerText(),/전송 대상이 변경/);
    await p.evaluate(()=>qa.emit({type:'status',id:'connection-2',status:'disconnected'}));
    assert.equal(await card('all').getAttribute('aria-disabled'),'true');
    await p.close();
  } finally { await browser.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('saved command confirmation is cancelled when a target begins authentication', async()=>{
  fs.mkdirSync(root,{recursive:true});
  browser=await chromium.launch({headless:true});
  try {
    const p=await launch(); await connect(p,0); await connect(p,1); await view(p,'nav-snippets');
    const card=id=>p.locator('.snippet-card[data-snippet-id="'+id+'"]');
    await p.locator('.terminal-tab[data-connection-id="connection-1"]').click({modifiers:['Control']});
    for (const [scope,id] of [['active','connection-2'],['selected','connection-1'],['all','connection-1']]) {
      assert.equal(await card(scope).getAttribute('aria-disabled'),'false');
      await card(scope).click(); await p.locator('#message-dialog[open]').waitFor();
      await p.evaluate(id=>qa.emit({type:'data',id,data:btoa('Password:')}),id);
      await p.waitForFunction(()=>!document.querySelector('#message-dialog').open);
      assert.equal((await calls(p,'input')).length,0);
      assert.equal(await card('all').getAttribute('aria-disabled'),'true');
      assert.match(await card('all').getAttribute('aria-label'),/민감 입력 또는 인증 중/);
      assert.equal(await card('selected').getAttribute('aria-disabled'),'true');
      assert.equal(await card('active').getAttribute('aria-disabled'),'false');
      await p.evaluate(id=>qa.emit({type:'data',id,data:btoa('\r\nrouter#')}),id);
      await p.waitForFunction(()=>document.querySelector('.snippet-card[data-snippet-id="all"]').getAttribute('aria-disabled')==='false');
      assert.equal(await card('selected').getAttribute('aria-disabled'),'false');
    }
    // The active tab is not in the selected group. A real asynchronous prompt
    // from that tab must also cancel a pending group confirmation.
    await card('selected').click();await p.locator('#message-dialog[open]').waitFor();
    await p.evaluate(()=>qa.emit({type:'data',id:'connection-2',data:btoa('Password:')}));
    await p.waitForFunction(()=>!document.querySelector('#message-dialog').open);
    assert.equal((await calls(p,'input')).length,0);
    await card('selected').dispatchEvent('contextmenu',{button:2,clientX:50,clientY:50,bubbles:true});
    assert.equal(await p.getByRole('menuitem',{name:'선택한 탭 그룹에 전송'}).isDisabled(),true);
    await p.keyboard.press('Escape');await card('selected').focus();await p.keyboard.press('Enter');
    assert.equal(await p.locator('#message-dialog').evaluate(e=>e.open),false);
    assert.equal((await calls(p,'input')).length,0);
    await p.evaluate(()=>qa.emit({type:'data',id:'connection-2',data:btoa('\r\nrouter#')}));
    await p.waitForFunction(()=>document.querySelector('.snippet-card[data-snippet-id="selected"]').getAttribute('aria-disabled')==='false');
    // A synthetic toggle covers the same transition even though the modal
    // prevents pointer access to the control while it is open.
    await card('selected').click();await p.locator('#message-dialog[open]').waitFor();
    await p.evaluate(()=>{const control=document.querySelector('#command-sensitive');control.checked=true;control.dispatchEvent(new Event('change',{bubbles:true}));});
    await p.waitForFunction(()=>!document.querySelector('#message-dialog').open);
    assert.equal((await calls(p,'input')).length,0);
    assert.equal(await card('selected').getAttribute('aria-disabled'),'true');
    await p.locator('#command-sensitive').uncheck();
    assert.equal(await card('selected').getAttribute('aria-disabled'),'false');
    assert.equal(await p.locator('#message-dialog').evaluate(e=>e.open),false);
    assert.equal((await calls(p,'input')).length,0);
    await card('selected').click();await p.locator('#message-dialog[open]').waitFor();
    await p.locator('#message-ok').click();await p.waitForFunction(()=>qa.calls.filter(x=>x[0]==='input').length===1);
    assert.deepEqual((await calls(p,'input')).map(x=>x.slice(1)),[['connection-1','test-group\r']]);
    await p.close();
  } finally { await browser.close(); fs.rmSync(root,{recursive:true,force:true}); }
});
