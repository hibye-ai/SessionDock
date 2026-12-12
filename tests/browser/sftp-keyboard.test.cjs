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
      bootstrap:async()=>({version:'0.1.9',sessions:profiles,folders:[],credentials:[],sharedSources:[],snippets:[],settings:await readSettings(),defaultLogDirectory,encryptionAvailable:true,platform:'win32',testMode:true}),
      windowState:async()=>({maximized:false,focused:true,runtimeTransparent:false}),
      systemFonts:async()=>['DejaVu Sans Mono','Noto Sans CJK KR'],
      onEvent:cb=>{emit=cb;return()=>{};},rendererReady:noop,
      updateStatus:async()=>({}),updateRestartPending:async()=>false,updateResult:noop,takeUpdateNotice:noop,takeSharedStartupNotice:noop,
      readLayout:async()=>(await readSettings()).layout,saveLayout:async layout=>{rec('saveLayout',layout);return (await writeSettings({layout})).layout;},
      saveSettings:async data=>{rec('saveSettings',data);return writeSettings(data);},
      logPreview:makePreview,chooseLogDirectory:async()=> defaultLogDirectory+'/chosen',showLogs:async()=>rec('showLogs',(await readSettings()).logDirectory),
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
test('SFTP keyboard operations follow the focused row and selection after filtering', async () => {
  browser = await chromium.launch({headless:true});
  try {
    const page=await launch();
    await files(page);
    const row=name=>page.locator('.remote-file[data-name="'+name+'"]');
    const alpha=row('alpha.txt'),bravo=row('bravo.txt');
    await alpha.focus();
    assert.equal(await alpha.getAttribute('aria-selected'),'true');
    await alpha.click();
    await page.keyboard.press('Tab');
    assert.equal(await bravo.evaluate(e=>e===document.activeElement),true);
    assert.equal(await bravo.getAttribute('aria-selected'),'true');
    assert.equal(await alpha.getAttribute('aria-selected'),'false');
    await page.keyboard.press('Enter');
    assert.deepEqual(await calls(page,'download'),[['download','connection-1','/home/demo/bravo.txt']]);
    await page.keyboard.press('F2');
    assert.equal(await page.locator('#remote-name-input').inputValue(),'bravo.txt');
    await page.keyboard.press('Escape');
    assert.equal(await bravo.evaluate(e=>e===document.activeElement),true);
    await page.keyboard.press('Delete');
    await page.locator('#message-dialog[open]').waitFor();
    assert.match(await page.locator('#message-body').innerText(),/bravo\.txt/);
    await page.keyboard.press('Escape');
    assert.equal((await calls(page,'removeRemote')).length,0);
    await page.locator('#remote-filter').fill('alpha');
    assert.equal(await alpha.getAttribute('aria-selected'),'false');
    await alpha.focus();
    assert.equal(await alpha.getAttribute('aria-selected'),'true');
    await page.keyboard.press('Enter');
    assert.deepEqual((await calls(page,'download')).at(-1),['download','connection-1','/home/demo/alpha.txt']);
    await page.locator('#remote-filter').fill('');
    await row('subfolder').dblclick();
    assert.deepEqual((await calls(page,'ls')).at(-1),['ls','connection-1','/home/demo/subfolder']);
    await page.close();
  } finally { await browser.close(); fs.rmSync(root,{recursive:true,force:true}); }
});
