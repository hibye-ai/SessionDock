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
const profiles = ['가나다 한글 장비 1', '가나다 한글 장비 2', '가나다 한글 장비 3'].map((name,i)=>fixture.saveSession({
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
      bootstrap:async()=>({version:'0.1.9',sessions:profiles,folders:[],credentials:[],sharedSources:[],snippets:[],settings:await readSettings(),defaultLogDirectory,encryptionAvailable:true,platform:'win32',testMode:true}),
      windowState:async()=>({maximized:false,focused:true,runtimeTransparent:false}),
      systemFonts:async()=>['DejaVu Sans Mono','Noto Sans CJK KR'],
      onEvent:cb=>{emit=cb;return()=>{};},rendererReady:noop,
      updateStatus:async()=>({}),updateRestartPending:async()=>false,updateResult:noop,takeUpdateNotice:noop,takeSharedStartupNotice:noop,
      readLayout:async()=>(await readSettings()).layout,saveLayout:async layout=>{rec('saveLayout',layout);return (await writeSettings({layout})).layout;},
      saveSettings:async data=>{rec('saveSettings',data);return writeSettings(data);},
      logPreview:makePreview,chooseLogDirectory:async()=> defaultLogDirectory+'/chosen',showLogs:async()=>{rec('showLogs');if(control.logMode==='reject')throw Error('RAW_SECRET_PATH');return control.logMode==='failure'?'RAW_SECRET_PATH':'';},
      connect:async sessionId=>{const id='connection-'+(++index);rec('connect',sessionId,id);emit({type:'status',id,status:'connected'});return {id};},
      disconnect:async id=>{rec('disconnect',id);return null;},resize:noop,resizeMany:noop,outputAck:noop,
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
test('compact sidebar keeps the focused session and its details reachable',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    const p=await launch({width:1024,height:768});
    const row=i=>p.locator('.session-row').filter({hasText:profiles[i].name});
    for(const [width,height] of [[426,240],[455,256],[512,288],[512,360]]){
      await p.setViewportSize({width,height});await p.waitForTimeout(100);
      const list=p.locator('#session-list');assert.ok(await list.evaluate(e=>e.clientHeight)>=33);
      await row(0).click();await p.waitForTimeout(100);
      const isFullyShown=()=>p.evaluate(()=>{const e=document.activeElement,r=e.getBoundingClientRect(),list=document.querySelector('#session-list').getBoundingClientRect();return e.classList.contains('session-row')&&r.top>=list.top&&r.bottom<=list.bottom});
      assert.equal(await isFullyShown(),true,'selected '+width+'x'+height);
      await p.keyboard.press('ArrowDown');await p.waitForTimeout(100);assert.equal(await isFullyShown(),true,'keyboard '+width+'x'+height);
      assert.match(await p.evaluate(()=>document.activeElement.textContent),/장비 2/);
      const details=p.locator('.session-properties');const box=await details.boundingBox();assert.ok(box.y>=0&&box.y+box.height<=height);
      await details.focus();await details.evaluate(e=>{e.scrollTop=e.scrollHeight});assert.ok(await details.evaluate(e=>e.scrollHeight<=e.clientHeight||e.scrollTop>0));
      await list.hover();await p.mouse.wheel(0,300);await p.waitForTimeout(100);await row(2).click();assert.equal(await isFullyShown(),true,'wheel '+width+'x'+height);
      if(width<=480){for(const protocol of ['auto','ssh','telnet']){await p.locator('#connection-protocol').selectOption(protocol);assert.equal(await p.locator('#connection-address').getAttribute('placeholder'),'이름·주소 입력')}await p.locator('#connection-protocol').selectOption('auto');}
    }
    await p.setViewportSize({width:1024,height:768});await p.waitForTimeout(100);
    assert.equal(await p.locator('#connection-address').getAttribute('placeholder'),'장비 이름 검색 또는 주소 입력');
    assert.ok(await p.locator('#session-list').evaluate(e=>e.clientHeight)>300);
    assert.match(await p.evaluate(()=>document.activeElement.textContent),/장비 3/);
    await p.locator('#session-search').fill('장비 2');await p.waitForTimeout(100);assert.equal(await p.locator('.session-row').count(),1);
    await p.locator('#session-search').fill('');await p.locator('#filter-favorite').click();assert.equal(await p.locator('.session-row').count(),0);
    await p.locator('#filter-all').click();assert.equal(await p.locator('.session-row').count(),3);
    const folder=p.locator('.folder-heading').first();await folder.dblclick();assert.equal(await p.locator('.session-row').count(),0);await folder.dblclick();assert.equal(await p.locator('.session-row').count(),3);
    await p.close();
  }finally{await browser.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('CSV preview respects mode controls and invalidates changed or cancelled options',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    const p=await launch({width:512,height:360});
    await p.locator('#open-settings').click();await p.locator('[data-settings-page=sessions]').click();
    const count=p.locator('#csv-folder-count'),header=p.locator('#csv-header'),id=p.locator('#csv-has-id');
    assert.equal(await header.isDisabled(),true);assert.equal(await id.isDisabled(),true);
    await count.selectOption('1');assert.equal(await header.isEnabled(),true);assert.equal(await id.isEnabled(),true);
    await header.uncheck();await id.check();await count.selectOption('auto');
    assert.equal(await header.isDisabled(),true);assert.equal(await id.isDisabled(),true);
    await count.selectOption('1');assert.equal(await header.isChecked(),false);assert.equal(await id.isChecked(),true);
    await header.check();await id.uncheck();
    await p.evaluate(()=>{window.qa.csvCalls=[];window.sessionDock.previewCsv=async options=>{window.qa.csvCalls.push(['preview',options]);return {token:'preview-token',mapping:'수동: 폴더 1열',sessions:[{folder:'rack',name:'Alpha',host:'192.0.2.10',protocol:'ssh',port:22}]};};window.sessionDock.applyCsv=async options=>{window.qa.csvCalls.push(['apply',options]);return {added:1};};});
    const start=p.locator('#import-csv');await start.click();await p.locator('#csv-preview:not(.hidden)').waitFor();
    assert.match(await p.locator('#csv-preview-rows').innerText(),/Alpha/);
    await count.selectOption('0');assert.equal(await p.locator('#csv-preview').isHidden(),true);
    assert.match(await p.locator('#csv-result').innerText(),/설정이 변경/);
    assert.deepEqual(await p.evaluate(()=>qa.csvCalls.filter(c=>c[0]==='apply')),[]);
    await count.selectOption('1');await start.click();await p.locator('#csv-cancel').click();
    assert.equal(await p.locator('#csv-preview').isHidden(),true);
    assert.deepEqual(await p.evaluate(()=>qa.csvCalls.filter(c=>c[0]==='apply').map(c=>c[1].confirm)),[false]);
    await p.evaluate(()=>{window.sessionDock.previewCsv=options=>new Promise(resolve=>{qa.resolveCsv=()=>resolve({token:'late-token',mapping:'수동',sessions:[{folder:'rack',name:'Alpha',host:'192.0.2.10',protocol:'ssh',port:22}]});});});
    await start.click();await p.waitForFunction(()=>typeof qa.resolveCsv==='function');await count.selectOption('0');await p.evaluate(()=>qa.resolveCsv());
    await p.waitForFunction(()=>document.querySelector('#csv-result').textContent.includes('설정이 변경'));
    assert.equal(await p.locator('#csv-preview').isHidden(),true);
    assert.deepEqual(await p.evaluate(()=>qa.csvCalls.filter(c=>c[0]==='apply').map(c=>c[1])),[{token:'preview-token',confirm:false},{token:'late-token',confirm:false}]);
    await start.scrollIntoViewIfNeeded();await start.focus();assert.equal(await p.evaluate(()=>document.activeElement.id),'import-csv');
    await p.locator('#settings-cancel').click();await p.close();
  }finally{await browser.close();fs.rmSync(root,{recursive:true,force:true});}
});
