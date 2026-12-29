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
async function launch({width=1100,height=700,deviceScaleFactor=1,settings={},sessions=profiles}={}) {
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
      bootstrap:async()=>({version:'0.1.9',sessions:profiles,folders:[],credentials:[],sharedSources:[],snippets:[{id:'active',name:'활성',command:'test-active',target:'active'},{id:'selected',name:'그룹',command:'test-group',target:'selected'},{id:'all',name:'전체',command:'test-all',target:'all'},{id:'multi',name:'여러 줄',command:'show clock\nshow version',target:'active'}],settings:await readSettings(),defaultLogDirectory,encryptionAvailable:true,platform:'win32',testMode:true}),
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
  },{profiles:sessions,defaultLogDirectory:path.join(root,'logs')});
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
  const expected = (await calls(page,'connect')).length+1;
  await page.locator('.session-row').filter({hasText:profiles[i].name}).dblclick();
  await page.waitForFunction(n=>document.querySelectorAll('.terminal-pane').length===n,expected);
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
    assert.deepEqual(await p.locator('#message-body .recipient-name').allTextContents(),['Alpha SSH','Bravo SSH']);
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

const loginPrompt = 'Password:';
function commandCase(name, run, settings={}) {
  test('command guard: '+name,async()=>{
    fs.mkdirSync(root,{recursive:true});
    browser=await chromium.launch({headless:true});
    try {
      const p=await launch({settings}); await connect(p,0); await connect(p,1);
      const input=p.locator('#command-input'), target=p.locator('#command-target');
      if(!await input.isVisible())await view(p,'toggle-command');
      const tab=i=>p.locator('.terminal-tab[data-connection-id="connection-'+i+'"]').click();
      const emit=(i,value)=>p.evaluate(([i,value])=>qa.emit({type:'data',id:'connection-'+i,data:btoa(value)}),[i,value]);
      const paste=value=>p.locator('.terminal-pane:visible .xterm-helper-textarea').last().evaluate((node,value)=>{
        const clipboardData=new DataTransfer();clipboardData.setData('text/plain',value);
        node.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
      },value);
      const ready=()=>p.waitForFunction(()=>!document.getElementById('command-input').disabled);
      await run({p,input,target,tab,emit,paste,ready});
    } finally {await browser.close();fs.rmSync(root,{recursive:true,force:true});}
  });
}
commandCase('switching tabs never redirects Enter or a broadcast draft',async({p,input,target,tab})=>{
  await input.fill('show version');await tab(1);await input.press('Enter');
  assert.deepEqual(await calls(p,'input'),[]);
  await input.fill('show cpu');await target.selectOption('all');await tab(2);
  assert.equal(await input.inputValue(),'show version');assert.equal(await target.inputValue(),'active');
  await tab(1);assert.equal(await input.inputValue(),'show cpu');assert.equal(await target.inputValue(),'all');
  await target.selectOption('active');await input.press('Enter');
  assert.deepEqual(await calls(p,'input'),[['input','connection-1','show cpu\r']]);
});
commandCase('no private or disconnected draft can return after a tab change',async({p,input,target,tab,emit})=>{
  await input.fill('show version');await tab(1);await emit(2,loginPrompt);await emit(2,'\r\nrouter#');await tab(2);
  assert.equal(await input.inputValue(),'');
  await p.locator('#command-sensitive').check();await input.fill('sample');await tab(1);await tab(2);
  assert.equal(await input.inputValue(),'');await p.locator('#command-sensitive').uncheck();
  await input.fill('show version');await target.selectOption('all');
  await p.evaluate(()=>qa.emit({type:'status',id:'connection-2',status:'disconnected'}));
  assert.equal(await input.inputValue(),'');assert.equal(await target.inputValue(),'active');
});
commandCase('a late reply only clears the sending tab and a saved command does not consume a draft',async({p,input,tab,ready})=>{
  await input.fill('show version');await tab(1);await input.fill('show version');
  await p.evaluate(()=>{const send=sessionDock.input;sessionDock.input=async(...args)=>{await send(...args);await new Promise(r=>qa.release=r);sessionDock.input=send;};});
  await input.press('Enter');await p.waitForFunction(()=>!!qa.release);await tab(2);
  await p.evaluate(()=>qa.release());await ready();assert.equal(await input.inputValue(),'show version');
  await tab(1);assert.equal(await input.inputValue(),'');
  await input.fill('test-active');await view(p,'nav-snippets');await p.locator('[data-snippet-id="active"].snippet-card').click();
  await p.locator('#message-ok').click();await ready();assert.equal(await input.inputValue(),'test-active');
});
commandCase('retrying just one accepted destination still asks after two different partial sends',async({p,input,target,tab,ready})=>{
  await p.evaluate(()=>{const send=sessionDock.input;sessionDock.input=async(id,s)=>{if(id==='connection-2')throw Error('closed');return send(id,s);};});
  await target.selectOption('all');
  for(const line of ['first','second']) {
    await input.fill(line);await input.press('Enter');await p.locator('#message-ok').click();await ready();
  }
  await tab(1);await target.selectOption('active');
  for(const line of ['second','first']) {
    await input.fill(line);await input.press('Enter');
    await p.waitForFunction(()=>document.getElementById('message-dialog').open||qa.calls.filter(x=>x[0]==='input').length>2);
    assert.equal((await calls(p,'input')).length,2);
    assert.match(await p.locator('#message-body').innerText(),/중복 실행/);
    await p.locator('#message-cancel').click();await ready();assert.equal(await input.inputValue(),line);
  }
  await input.press('Enter');await p.locator('#message-ok').click();await ready();
  assert.deepEqual((await calls(p,'input')).at(-1),['input','connection-1','first\r']);
});
commandCase('private terminal pastes never display a multiline secret',async({p,emit,paste})=>{
  await emit(2,loginPrompt);await paste('private-line\nsecond');
  assert.equal(await p.locator('#message-dialog').evaluate(e=>e.open),false);
  assert.doesNotMatch(await p.locator('body').textContent(),/private-line/);
  assert.deepEqual(await calls(p,'input'),[]);await paste('one-line');
  assert.deepEqual(await calls(p,'input'),[['input','connection-2','one-line']]);
},{confirmMultilinePaste:true});
commandCase('even with confirmation disabled private pastes are limited to one line',async({p,paste})=>{
  await p.locator('#command-sensitive').check();await paste('private-line\rsecond');
  assert.deepEqual(await calls(p,'input'),[]);
  assert.doesNotMatch(await p.locator('body').textContent(),/private-line/);
},{confirmMultilinePaste:false});
commandCase('a prompt appearing during paste cancels and removes the preview',async({p,emit,paste})=>{
  await paste('line-one\nline-two');await p.locator('#message-dialog[open]').waitFor();
  assert.match(await p.locator('.message-command').innerText(),/line-two/);
  await emit(2,loginPrompt);assert.equal(await p.locator('#message-dialog').evaluate(e=>e.open),false);
  assert.doesNotMatch(await p.locator('body').textContent(),/line-two/);assert.deepEqual(await calls(p,'input'),[]);
  await emit(2,'\r\nrouter#');await paste('line-one\nline-two');await p.locator('#message-ok').click();
  assert.deepEqual(await calls(p,'input'),[['input','connection-2','line-one\rline-two']]);
},{confirmMultilinePaste:true});

commandCase('a new login prompt cannot reuse a draft and a normal prompt cannot reuse credentials',async({p,input,target,emit})=>{
  await target.selectOption('all');await input.fill('show version');await emit(2,loginPrompt+' ');
  assert.equal(await input.getAttribute('type'),'password');assert.equal(await input.inputValue(),'');
  assert.equal(await target.inputValue(),'active');await input.fill('hidden-input');await emit(2,'\r\nrouter#');
  assert.equal(await input.getAttribute('type'),'text');assert.equal(await input.inputValue(),'');
  await input.press('Enter');assert.deepEqual(await calls(p,'input'),[]);
});
commandCase('a multi-line snippet never becomes a different command via single-line recall',async({p,input,ready})=>{
  await input.fill('show interfaces');await input.press('Enter');await ready();
  await view(p,'nav-snippets');await p.locator('.snippet-card[data-snippet-id="multi"]').click();
  await p.locator('#message-ok').click();await ready();
  assert.equal((await calls(p,'input')).at(-1)[2],'show clock\rshow version\r');
  await input.press('ArrowUp');assert.equal(await input.inputValue(),'show interfaces');
  await input.press('ArrowDown');assert.equal(await input.inputValue(),'');
});
commandCase('single-line input rejects unsafe clipboard and drop without printing or merging lines',async({p,input,emit})=>{
  const insert=(kind,value)=>input.evaluate((field,[kind,value])=>{
    const transfer=new DataTransfer();transfer.setData('text/plain',value);
    const init={bubbles:true,cancelable:true,clipboardData:transfer,dataTransfer:transfer};
    return field.dispatchEvent(kind==='paste'?new ClipboardEvent(kind,init):new DragEvent(kind,init));
  },[kind,value]);
  for(const secret of [false,true]){
    if(secret)await emit(2,loginPrompt);
    await input.fill('original');
    for(const kind of ['paste','drop']){
      for(const raw of ['QA_SAMPLE\nnext','QA_SAMPLE\rnext','QA_SAMPLE\x03','QA_SAMPLE\u2028next'])assert.equal(await insert(kind,raw),false);
      assert.equal(await insert(kind,'show clock'),true);
    }
    assert.equal(await input.inputValue(),'original');assert.equal(await p.locator('body').innerText().then(t=>t.includes('QA_SAMPLE')),false);
    assert.deepEqual(await calls(p,'input'),[]);
  }
});
commandCase('an unacknowledged single send also warns before a retry',async({p,input,ready})=>{
  await p.evaluate(()=>{const send=sessionDock.input;sessionDock.input=async(...args)=>{await send(...args);sessionDock.input=send;throw Error('connection dropped');};});
  await input.fill('do once');await input.press('Enter');await ready();await input.press('Enter');
  await p.waitForFunction(()=>document.querySelector('#message-dialog').open||qa.calls.filter(x=>x[0]==='input').length>1);
  assert.equal((await calls(p,'input')).length,1);assert.match(await p.locator('#message-body').innerText(),/미확인/);
  assert.match(await p.locator('#message-body').innerText(),/중복 실행/);await p.locator('#message-cancel').click();await ready();
});
commandCase('preview keeps addresses and names together even on narrow displays',async({p,input,target})=>{
  await target.selectOption('all');await input.fill('show interfaces');await p.setViewportSize({width:640,height:360});await input.press('Enter');
  const rows=p.locator('#message-body .command-recipient');assert.equal(await rows.count(),2);
  for(const [index,name] of ['Alpha SSH','Bravo SSH'].entries()){
    assert.equal(await rows.nth(index).locator('.recipient-name').textContent(),name);
    assert.equal(await rows.nth(index).locator('.recipient-address').textContent(),'ssh://192.0.2.1'+index+':22');
  }
  assert.equal(await p.locator('#message-cancel').evaluate(e=>document.activeElement===e),true);
  assert.equal(await p.locator('#message-body').evaluate(e=>e.scrollWidth<=e.clientWidth),true);
  await p.keyboard.press('Escape');assert.deepEqual(await calls(p,'input'),[]);
});
commandCase('a change back to the shell while reviewing a private snippet cancels it',async({p,emit})=>{
  await view(p,'nav-snippets');await emit(2,loginPrompt+' ');
  await p.locator('[data-snippet-id="active"].snippet-card').click();
  assert.equal(await p.locator('#message-dialog').evaluate(e=>e.open),true);
  assert.equal(await p.locator('.message-command').count(),0);
  await emit(2,'\r\nrouter#');assert.equal(await p.locator('#message-dialog').evaluate(e=>e.open),false);
  assert.deepEqual(await calls(p,'input'),[]);
});

async function openSearch(p,emit,value='TOKEN') {
  await emit(2,'LEFT TOKEN right TOKEN\r\n');
  await p.waitForFunction(()=>sessionDockTest.text().includes('LEFT TOKEN right TOKEN'));
  await p.locator('#terminal-search').click();
  const input=p.locator('#terminal-search-input'), count=p.locator('#search-result');
  await input.fill(value);
  return {input,count};
}
async function copySelection(p) {
  await p.locator('.terminal-pane:visible .xterm-helper-textarea').last().press('Control+Shift+c');
  return (await calls(p,'clipboard')).at(-1)?.[1];
}
commandCase('search leaves the clipboard intact until the user copies or selects text',async({p,emit})=>{
  const {input,count}=await openSearch(p,emit);
  const start=await count.textContent();assert.match(start,/^[12] \/ 2$/);
  await input.press('F3');assert.notEqual(await count.textContent(),start);
  await input.press('Shift+F3');assert.equal(await count.textContent(),start);
  await emit(2,'TOKEN\r\n');await p.waitForFunction(()=>document.getElementById('search-result').textContent.endsWith('/ 3'));
  assert.deepEqual(await calls(p,'clipboard'),[]);
  assert.equal(await copySelection(p),'TOKEN');
  await p.evaluate(()=>sessionDockTest.select(0,sessionDockTest.text().split('\n').findIndex(line=>line.includes('LEFT TOKEN')),4));
  assert.deepEqual(await calls(p,'clipboard'),[['clipboard','TOKEN'],['clipboard','LEFT']]);
  assert.deepEqual(await calls(p,'input'),[]);
},{copyOnSelect:true});
commandCase('search refresh on output preserves a manual selection and its clipboard',async({p,emit})=>{
  await openSearch(p,emit);await p.evaluate(()=>sessionDockTest.select(0,sessionDockTest.text().split('\n').findIndex(line=>line.includes('LEFT TOKEN')),4));
  assert.equal((await calls(p,'clipboard')).at(-1)?.[1],'LEFT');
  await emit(2,'TOKEN more\r\n');await p.waitForFunction(()=>sessionDockTest.text().includes('TOKEN more'));
  await p.waitForTimeout(320); // xterm defers output-triggered search by 200 ms
  assert.equal((await calls(p,'clipboard')).at(-1)?.[1],'LEFT');
  await p.locator('#close-terminal-search').click();
  assert.equal(await copySelection(p),'LEFT');
},{copyOnSelect:true});
commandCase('search callback already queued at close cannot clear the next selection',async({p,emit})=>{
  await openSearch(p,emit);await emit(2,'NEXT\r\n');
  await p.waitForFunction(()=>sessionDockTest.text().includes('NEXT'));
  await p.evaluate(()=>{document.getElementById('close-terminal-search').click();sessionDockTest.select(0,sessionDockTest.text().split('\n').findIndex(line=>line.includes('LEFT TOKEN')),4);});
  await p.waitForTimeout(320);
  assert.equal(await copySelection(p),'LEFT');
});
commandCase('search reopens with working results and clears stale error styling on new data',async({p,emit,tab})=>{
  const {input,count}=await openSearch(p,emit,'arrived');
  assert.equal(await count.textContent(),'결과 없음');
  await emit(2,'arrived\r\n');await p.waitForFunction(()=>document.getElementById('search-result').textContent==='1 / 1');
  assert.equal(await input.evaluate(node=>node.style.borderColor),'');
  await input.press('Escape');assert.equal(await input.isVisible(),false);
  await p.locator('#terminal-search').click();assert.equal(await input.inputValue(),'arrived');
  assert.equal(await count.textContent(),'1 / 1');
  await tab(1);assert.equal(await count.textContent(),'결과 없음');
  await tab(2);assert.equal(await count.textContent(),'1 / 1');
});
commandCase('search ignores Enter and Escape during IME composition including key code 229',async({p,emit})=>{
  const {input,count}=await openSearch(p,emit), initial=await count.textContent();
  for(const init of [{isComposing:true},{keyCode:229}]) for(const key of ['Enter','Escape']) {
    await input.dispatchEvent('keydown',{key,code:key,bubbles:true,cancelable:true,...init});
    assert.equal(await input.isVisible(),true); assert.equal(await count.textContent(),initial);
  }
  await input.press('Enter');assert.notEqual(await count.textContent(),initial);
  await input.press('Shift+Enter');assert.equal(await count.textContent(),initial);
  await input.press('Escape');assert.equal(await input.isVisible(),false);
  assert.deepEqual(await calls(p,'input'),[]);
});
commandCase('search invalid pattern fits small panes and clears the message after correction',async({p,emit})=>{
  const {input,count}=await openSearch(p,emit,'[');await p.locator('#search-regex').click();
  assert.match(await count.textContent(),/패턴/);
  for(const width of [720,520,412,320]){
    await p.setViewportSize({width,height:410});
    const box=await p.locator('#terminal-search-box').evaluate(el=>{
      const parent=el.getBoundingClientRect();return {sw:el.scrollWidth,cw:el.clientWidth,left:parent.left,right:parent.right,
        clipped:[...el.children].filter(n=>{const r=n.getBoundingClientRect();return r.left<parent.left-1||r.right>parent.right+1||r.bottom>parent.bottom+1;}).map(n=>n.id)};
    });
    assert.ok(box.sw<=box.cw+1 && box.left>=0 && box.right<=width+1 && !box.clipped.length,JSON.stringify({width,box}));
  }
  assert.equal(await input.getAttribute('aria-invalid'),'true');
  await input.fill('TOKEN');assert.match(await count.textContent(),/\/ 2$/);
  assert.notEqual(await input.getAttribute('aria-invalid'),'true');
  await input.fill('');assert.equal(await count.textContent(),'');
});

for (const transition of ['close','switch','reopen']) commandCase('search protects the manual selection on '+transition+' with a late IME commit', async({p,emit,tab})=>{
  await emit(1,'LEFT TOKEN right TOKEN\r\n');
  const {input,count}=await openSearch(p,emit);
  await input.dispatchEvent('compositionstart', {bubbles:true});
  if(transition==='switch') await tab(1);
  else await p.locator('#close-terminal-search').click();
  await p.waitForFunction(()=>sessionDockTest.text().includes('LEFT TOKEN'));
  await p.evaluate(()=>sessionDockTest.select(0,sessionDockTest.text().split('\n').findIndex(line=>line.includes('LEFT TOKEN')),4));
  await input.dispatchEvent('compositionend',{bubbles:true,data:'TOKEN'});
  if(transition==='reopen')await p.locator('#terminal-search').click();
  if(transition==='close')assert.equal(await count.textContent(),'');
  else assert.match(await count.textContent(),/\/ 2$/);
  assert.equal(await copySelection(p),'LEFT');
  assert.deepEqual(await calls(p,'input'),[]);
});

commandCase('compact windows keep a named active tab, all send controls and the scope warning visible',async({p,input,target})=>{
  await input.fill('show version'); await target.selectOption('all');
  for(const [width,height] of [[320,240],[352,390],[412,410],[426,240],[455,256],[512,288],[520,380],[568,308],[590,330],[640,360]]) {
    await p.setViewportSize({width,height});
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))));
    const issues=await p.evaluate(()=>{
      const errors=[];
      for (const el of document.querySelectorAll('.menu-trigger,.tab-tools button,#command-input,#command-sensitive,#command-target,#send-command,#close-command,#command-target-label,#terminal-panes,#compact-sessions')) {
        const b=el.getBoundingClientRect(); if(!b.width&&el.matches('.tab-tools button,#compact-sessions'))continue;
        if(!b.width||b.x<-.1||b.right>innerWidth+.1||b.bottom>innerHeight+.1||el.scrollHeight>el.clientHeight+1&&el.matches('.menu-trigger,#command-target-label')||el.id==='command-input'&&b.width<65||el.id==='terminal-panes'&&b.height<36)errors.push(el.id||el.textContent);
      }
      const active=document.querySelector('.terminal-tab.active .tab-label').getBoundingClientRect(),tabs=document.getElementById('tabs').getBoundingClientRect();
      if(Math.min(active.right,tabs.right)-Math.max(active.left,tabs.left)<42)errors.push('active tab');
      return errors;
    });
    assert.deepEqual(issues,[],width+'px');
  }
  assert.equal(await input.inputValue(),'show version');assert.equal(await target.inputValue(),'all');
  assert.equal((await calls(p,'input')).length,0);
});
commandCase('compact session drawer can be opened by mouse, menu and keyboard without changing the saved layout',async({p,input,target})=>{
  const drawer=p.locator('.sidebar'),toggle=p.locator('#compact-sessions'),search=p.locator('#session-search');
  await input.fill('draft text');await p.setViewportSize({width:426,height:310});
  await drawer.waitFor({state:'hidden'});await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'),'true');
  assert.equal(await search.evaluate(n=>document.activeElement===n),true);
  const saves=(await calls(p,'saveLayout')).length;
  await view(p,'toggle-command');
  await p.waitForFunction(n=>qa.calls.filter(c=>c[0]==='saveLayout').length>n&&qa.calls.filter(c=>c[0]==='saveLayout').at(-1)[1].commandVisible===false,saves);
  assert.equal(await drawer.isVisible(),true);
  await view(p,'toggle-command');
  await p.waitForFunction(()=>qa.calls.filter(c=>c[0]==='saveLayout').at(-1)?.[1].commandVisible===true);
  assert.equal(await input.inputValue(),'draft text');
  await search.fill('Alpha');await p.keyboard.press('Escape');
  assert.equal(await drawer.isVisible(),false);assert.equal(await toggle.evaluate(n=>document.activeElement===n),true);
  await p.keyboard.press('Control+k');await drawer.waitFor();assert.equal(await search.inputValue(),'Alpha');
  await p.locator('#hide-sidebar').click();assert.equal(await drawer.isVisible(),false);
  await view(p,'toggle-sidebar');await drawer.waitFor();await search.fill('');
  await p.locator('#connection-address').click();assert.equal(await drawer.isVisible(),false);
  await toggle.click();await connect(p,2);await drawer.waitFor({state:'hidden'});
  await p.setViewportSize({width:1100,height:700});await drawer.waitFor();
  assert.equal(await toggle.isVisible(),false);
  for (const [,layout] of await calls(p,'saveLayout')) {
    assert.equal(layout.sidebarVisible,true);assert.equal(layout.sidebarWidth,380);
  }
  assert.equal((await calls(p,'input')).length,0);
},{layout:{sidebarVisible:true,sidebarWidth:380,commandVisible:true}});
commandCase('compact sessions preserve a hidden desktop sidebar and never strand keyboard focus',async({p,input})=>{
  await view(p,'toggle-sidebar');await p.locator('.sidebar').waitFor({state:'hidden'});
  await p.setViewportSize({width:520,height:350});await p.locator('#compact-sessions').waitFor();
  await p.keyboard.press('Control+k');await p.locator('#session-search').waitFor();
  await p.setViewportSize({width:1024,height:640});await p.locator('#compact-sessions').waitFor({state:'hidden'});
  assert.equal(await p.locator('.sidebar').isVisible(),false);
  assert.equal(await p.evaluate(()=>document.activeElement?.matches('.terminal-tab.active')),true);
  await view(p,'toggle-sidebar');await p.locator('#session-search').focus();
  await p.setViewportSize({width:426,height:256});
  await p.waitForFunction(()=>document.getElementById('compact-sessions')?.getAttribute('aria-expanded')==='true');
  assert.equal(await p.evaluate(()=>document.activeElement?.id),'session-search');
  await p.keyboard.press('Escape');await p.locator('#compact-sessions').waitFor();
  assert.equal((await calls(p,'input')).length,0);
});

for (const empty of [true, false]) test('compact startup keeps quick connect and guidance readable '+(empty?'with an empty store':'before connecting'),async()=>{
  fs.mkdirSync(root,{recursive:true});
  browser=await chromium.launch({headless:true});
  try {
    const p=await launch({width:320,height:240,sessions:empty?[]:profiles,settings:{layout:{sidebarVisible:true,sidebarWidth:380,commandVisible:true}}});
    for (const width of [320,360,390,412,426,568]) {
      await p.setViewportSize({width,height:240});
      await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      const errors=await p.evaluate(()=>{
        const issues=[];
        const addr=document.getElementById('connection-address'), style=getComputedStyle(addr);
        const ctx=document.createElement('canvas').getContext('2d');ctx.font=style.font;
        const room=addr.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
        if(ctx.measureText(addr.placeholder).width>room+1||room<82)issues.push('address');
        const main=document.getElementById('empty-workspace');
        if(main.scrollHeight>main.clientHeight+1||main.scrollWidth>main.clientWidth+1)issues.push('intro');
        if(document.getElementById('empty-workspace-title').clientHeight>23)issues.push('title');
        // This control is available only while the SSH file panel is open.
        const sessions=document.getElementById('sftp-sessions');
        if(!sessions || getComputedStyle(sessions).display!=='none')issues.push('sftp-sessions');
        for(const node of document.querySelectorAll('#connection-bar button:not(#sftp-sessions),#connection-protocol,#empty-create-session:not(.hidden)')){
          const r=node.getBoundingClientRect(); if(!node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))issues.push(node.id);
        }
        return issues;
      });
      assert.deepEqual(errors,[],width+'px');
    }
    await p.setViewportSize({width:320,height:240});
    if(empty){await p.locator('#empty-create-session').click();await p.locator('#session-dialog[open]').waitFor();return;}
    await connect(p,0);await p.locator('#session-sidebar').waitFor({state:'hidden'});
    assert.equal(await p.locator('#command-input').isVisible(),true);
    assert.equal((await calls(p,'input')).length,0);
    assert.equal(await p.locator('#terminal-panes').evaluate(node=>node.clientWidth),320);
  } finally {await browser.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('compact address search stays inside the viewport, allows the session drawer and keeps the keyboard selection reachable',async()=>{
  fs.mkdirSync(root,{recursive:true});
  browser=await chromium.launch({headless:true});
  try {
    const matches=Array.from({length:18},(_,i)=>({...profiles[1],id:'match-'+i,name:'검색대상 '+i+'-'+'x'.repeat(105),host:'very-long-host-name-'+i+'.datacenter.example.org',folder:'아주 긴 폴더 '.repeat(8).trim()}));
    const p=await launch({width:1100,height:600,sessions:[...profiles,...matches]});
    await connect(p,0);
    const field=p.locator('#connection-address'),box=p.locator('#address-suggestions');
    for(const [width,height] of [[320,240],[360,256],[400,280],[401,310],[426,310],[480,310],[481,310],[568,320],[570,360],[1100,600]]) {
      await p.setViewportSize({width,height});
      await field.fill('검색대상');await field.press('ArrowUp');
      assert.equal(await field.getAttribute('aria-activedescendant'),'address-match-11');
      const issues=await p.evaluate(()=>{
        const problems=[];
        const box=document.getElementById('address-suggestions').getBoundingClientRect();
        if(box.x<0||box.right>innerWidth||box.bottom>innerHeight)problems.push('off screen');
        for(const el of document.querySelectorAll('#address-suggestions,#address-options,.address-suggestion,#address-match-status')){
          if(el.scrollWidth>el.clientWidth+1)problems.push(el.id);
        }
        const opts=document.getElementById('address-options').getBoundingClientRect();
        const selected=document.querySelector('.address-suggestion.selected').getBoundingClientRect();
        if(selected.y<opts.y-1||selected.bottom>opts.bottom+1)problems.push('active option');
        if(innerWidth<=568){const btn=document.getElementById('compact-sessions'),r=btn.getBoundingClientRect();if(!btn.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)))problems.push('blocked drawer');}
        return problems;
      });
      assert.deepEqual(issues,[],width+'px '+issues.join(','));
      await field.press('Escape');assert.equal(await box.isVisible(),false);
      await field.fill('');
    }
    await field.fill('검색대상');await field.press('Tab');await p.waitForTimeout(125);
    assert.equal(await p.evaluate(()=>document.activeElement.id),'address-connect');
    assert.equal(await box.isVisible(),true);
    await p.keyboard.press('Tab');await box.waitFor({state:'hidden'});
    assert.equal((await calls(p,'connect')).length,1);
    await p.setViewportSize({width:320,height:240});await field.fill('검색대상');await field.press('ArrowUp');
    const expected=await p.locator('.address-suggestion.selected').getAttribute('data-session-id');
    await field.press('Enter');await p.waitForFunction(()=>qa.calls.filter(c=>c[0]==='connect').length===2);
    assert.equal((await calls(p,'connect'))[1][1],expected);
    assert.equal((await calls(p,'input')).length,0);
  } finally {await browser.close();fs.rmSync(root,{recursive:true,force:true});}
});

// Exercise log requests that outlive the selected tab or the SSH connection.
async function delayRecording(p) {
  await p.evaluate(()=>{
    sessionDock.disconnectAndWaitClosed=async()=>true;
    sessionDock.setLogging=(id,enabled)=>new Promise((resolve,reject)=>{
      qa.calls.push(['record',id,enabled]);
      qa.finishLog=(error)=>error?reject(Error(error)):resolve({enabled,path:enabled?'old.log':null});
    });
    qa.record=(enabled,source='manual',extra={})=>qa.emit({type:'log',id:'connection-2',enabled,source,path:enabled?'old.log':null,...extra});
    qa.toggleLog=()=>document.getElementById('toggle-log').click();
  });
}
async function reconnectSecond(p) {
  await p.evaluate(()=>document.getElementById('reconnect-active').click());
  await p.waitForSelector('.terminal-tab[data-connection-id="connection-3"]');
}
commandCase('logging requests are single flight per tab and notices identify the right session',async({p,tab})=>{
  await delayRecording(p);
  await tools(p,'toggle-log');
  await p.evaluate(()=>qa.toggleLog());
  assert.deepEqual(await calls(p,'record'),[['record','connection-2',true]]);
  const toggle=p.locator('#toggle-log');
  assert.equal(await toggle.isDisabled(),true);
  await tab(1);
  assert.equal(await toggle.isEnabled(),true);
  await p.evaluate(()=>{qa.record(true);qa.finishLog();});
  assert.match(await p.locator('#toasts').textContent(),/Bravo SSH.*로그 저장/);
  assert.doesNotMatch(await p.locator('#status-terminal').textContent(),/LOG/);
  await tab(2);
  assert.match(await p.locator('#status-terminal').textContent(),/LOG/);
  assert.equal(await toggle.isEnabled(),true);
});
commandCase('logging never reports success after a newer disk error',async({p})=>{
  await delayRecording(p);
  await p.evaluate(()=>{qa.toggleLog();qa.record(true);qa.record(false,undefined,{incomplete:true,droppedLogBytes:27});
    qa.emit({type:'log-error',id:'connection-2',message:'쓰기 실패'});qa.finishLog();});
  assert.doesNotMatch(await p.locator('#status-terminal').textContent(),/LOG/);
  assert.match(await p.locator('#status-terminal').textContent(),/로그 불완전/);
  assert.match(await p.locator('#toasts').textContent(),/Bravo SSH.*쓰기 실패/);
  assert.doesNotMatch(await p.locator('#toasts').textContent(),/시작했습니다/);
  assert.equal(await p.locator('#toggle-log').isEnabled(),true);
});
commandCase('logging late start reply belongs only to the old connection',async({p})=>{
  await delayRecording(p);
  await p.evaluate(()=>qa.toggleLog());
  await reconnectSecond(p);
  await p.evaluate(()=>qa.finishLog());
  assert.doesNotMatch(await p.locator('#status-terminal').textContent(),/LOG/);
  assert.doesNotMatch(await p.locator('#toasts').textContent(),/시작했습니다/);
  assert.equal(await p.locator('#toggle-log').isEnabled(),true);
});
commandCase('logging stop request beats an immediate reconnect even while the writer is draining',async({p})=>{
  await delayRecording(p);
  await p.evaluate(()=>{qa.record(true);qa.toggleLog();});
  await reconnectSecond(p);
  assert.deepEqual(await calls(p,'record'),[['record','connection-2',false]]);
  await p.evaluate(()=>qa.finishLog());
  assert.doesNotMatch(await p.locator('#toggle-log').getAttribute('title'),/old\.log/);
});
for(const source of ['session','global','manual'])commandCase('logging reconnect respects '+source+' ownership',async({p})=>{
  await delayRecording(p);
  await p.evaluate(source=>qa.record(true,source),source);
  await reconnectSecond(p);
  assert.deepEqual(await calls(p,'record'),source==='manual'?[['record','connection-3',true]]:[]);
  assert.doesNotMatch(await p.locator('#toggle-log').getAttribute('title'),/old\.log/);
  if(source==='manual'){
    assert.equal(await p.locator('#toggle-log').isDisabled(),true);
    await p.evaluate(()=>{qa.emit({type:'log',id:'connection-3',enabled:true,path:'new.log',source:'manual'});qa.finishLog();});
    assert.match(await p.locator('#toggle-log').getAttribute('title'),/new\.log/);
    assert.match(await p.locator('#status-terminal').textContent(),/LOG/);
  }
});

for(const [error,expected] of [
  ["Error invoking remote method 'ssh:logging': Error: EACCES: open 'C:\\private\\ENOSPC.log'",/쓰기 권한/],
  ["Error invoking remote method 'ssh:logging': Error: 세션 로그 파일을 열지 못했습니다 (EDQUOT).",/공간을 확보/],
  ['Error: ETIMEDOUT: connection to private',/네트워크/],
  ['Error: Something unexpected in private (ENOSPC).',/로그 저장 폴더/],
]) commandCase('logging failure identifies the remedy without passing raw paths: '+expected,async({p})=>{
  await delayRecording(p);
  await p.evaluate(message=>{qa.toggleLog();qa.finishLog(message);},error);
  const notice=await p.locator('#toasts').textContent();
  assert.match(notice,/Bravo SSH.*시작하지 못했습니다/);
  assert.match(notice,expected);
  assert.doesNotMatch(notice,/private|Error|ENOSPC|EDQUOT|ETIMEDOUT|EACCES/);
  assert.equal(await p.locator('#toggle-log').isEnabled(),true);
});
for(const observed of [true,false])commandCase('logging restart resets the current error but retains past loss, event='+observed,async({p})=>{
  await delayRecording(p);
  await p.evaluate(()=>{
    qa.record(false,'manual',{incomplete:true,droppedLogBytes:31});
    qa.emit({type:'log-error',id:'connection-2',code:'ENOSPC',message:"ENOSPC: write 'private'"});
  });
  const status=p.locator('#status-terminal');
  assert.match(await status.getAttribute('title'),/공간을 확보/);
  assert.doesNotMatch(await p.locator('#toasts').textContent(),/private/);
  await p.evaluate(observed=>{qa.toggleLog();if(observed)qa.record(true);qa.finishLog();},observed);
  assert.match(await status.textContent(),/LOG.*로그 불완전/);
  assert.match(await status.getAttribute('title'),/31 바이트/);
  assert.doesNotMatch(await status.getAttribute('title'),/공간을 확보|private/);
  await p.evaluate(()=>qa.emit({type:'log-error',id:'connection-2',code:'LOG_ROTATION_CONTINUED',message:'새 로그 파일로 전환하지 못해 현재 파일에 계속 기록합니다 (ENOSPC).'}));
  assert.match(await p.locator('#toasts').textContent(),/현재 파일에 계속 기록합니다.*공간을 확보/);
  assert.match(await status.textContent(),/LOG/);
});

commandCase('logging rotation without an errno never implies the current log failed',async({p})=>{
  await delayRecording(p);
  await p.evaluate(()=>{
    qa.record(true);
    qa.emit({type:'log-error',id:'connection-2',code:'LOG_ROTATION_CONTINUED',message:'새 로그 파일로 전환하지 못해 현재 파일에 계속 기록합니다.'});
  });
  const notice=await p.locator('#toasts').textContent();
  assert.match(notice,/Bravo SSH.*현재 파일에 계속 기록합니다/);
  assert.doesNotMatch(notice,/실패|오류|누락|불완전/);
  const status=await p.locator('#status-terminal').textContent();
  assert.match(status,/LOG/);
  assert.doesNotMatch(status,/불완전/);
});
