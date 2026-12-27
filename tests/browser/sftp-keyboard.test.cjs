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
      remoteProperties:async(id,name)=>{rec('properties',id,name);return {type:'file',size:112,mode:0o644,mtime:0};},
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
test('SFTP targeting and responsive controls, workspace, split and log regressions', async () => {
  browser = await chromium.launch({headless:true});
  try {
    {
      const page=await launch();
      await files(page);
      const uploadState=status=>page.evaluate(status=>qa.emit({
        type:'transfer',id:'connection-1',transferId:'uploading',direction:'upload',
        status,remotePath:'/home/demo/source',processed:196608,transferred:0,total:196608
      }),status);
      await uploadState('progress');
      assert.match(await page.innerText('#transfer-status'),/로컬 처리 100%.*원격 완료 미확인/);
      assert.match(await page.innerText('#transfer-jobs'),/원격 완료 미확인/);
      await uploadState('completed');
      assert.equal(await page.innerText('#transfer-status'),'업로드 완료');
      await page.evaluate(()=>{sessionDock.upload=async()=>({count:0,warning:'원격 임시 파일을 확인하세요. .sessiondock-test.part'});});
      await page.click('#remote-upload');
      await page.waitForSelector('#toasts .toast.error');
      assert.match(await page.innerText('#transfer-status'),/임시 파일.*\.part/);
      await page.close();
    }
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
    assert.match(await page.locator('#transfer-status').innerText(),/두 번 클릭하거나 Enter/);
    await page.locator('#remote-properties').click();
    assert.match(await page.locator('#message-body').innerText(),/유형: 파일/);
    await page.locator('#message-ok').click();
    await page.locator('#remote-filter').fill('');
    await row('subfolder').dblclick();
    assert.deepEqual((await calls(page,'ls')).at(-1),['ls','connection-1','/home/demo/subfolder']);
    for (const [width,height] of [[640,360],[512,288],[426,240]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(()=>qa.emit({type:'transfer',id:'connection-1',status:'progress',transferId:'fixture',direction:'download',remotePath:'/home/demo/test.txt',transferred:1,total:2}));
      const cancel=page.locator('#transfer-jobs button');
      assert.equal(await cancel.getAttribute('aria-label'),'test.txt 전송 취소');
      await cancel.click();
      assert.deepEqual((await calls(page,'cancelTransfer')).at(-1),['cancelTransfer','connection-1','fixture']);
      await page.locator('#command-input').click();
      assert.equal(await page.locator('#command-input').evaluate(e=>e===document.activeElement),true);
      await page.locator('#command-target').scrollIntoViewIfNeeded();
      assert.ok((await page.locator('#command-target').boundingBox()).width>=84);
      await page.locator('.command-private-toggle input').scrollIntoViewIfNeeded();
      assert.ok(await page.locator('.command-private-toggle input').isVisible());
      await page.getByRole('button',{name:'도움말(H)',exact:true}).click();
      const popup=page.locator('.menu-popup:not(.hidden)');
      const box=await popup.boundingBox();
      assert.ok(box.x>=0 && box.x+box.width<=width);
      await page.keyboard.press('Escape');
    }
    for(const [width,height] of [[853,480],[910,512]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(()=>{for(let i=1;i<=8;i++)qa.emit({type:'transfer',id:'connection-1',status:'progress',transferId:'job-'+i,direction:'download',remotePath:'/home/demo/file'+i,transferred:1,total:2});});
      assert.ok((await page.locator('#remote-files').boundingBox()).height>=70);
      for(let i=0;i<8;i++)await page.locator('#transfer-jobs button').nth(i).click();
      await page.locator('.remote-file[data-name="alpha.txt"]').click();
    }
    await page.setViewportSize({width:1100,height:700});
    await page.locator('#terminal-search').click();
    await page.locator('#search-case').focus();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#terminal-search-box').isVisible(),false);
    assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('xterm-helper-textarea')),true);
    assert.ok((await page.locator('#remote-files').boundingBox()).height>70);
    await page.close();
    const workspace=ids=>({sessionIds:ids,activeIndex:0,split:false,splitDirection:'columns',splitColumns:[1,1],splitRows:[1]});
    const layout={...base.layout,workspace:workspace(profiles.slice(0,2).map(p=>p.id)),workspaces:[{id:'11111111-1111-4111-8111-111111111111',name:'Named',workspace:workspace([profiles[2].id])}],selectedWorkspaceId:'11111111-1111-4111-8111-111111111111'};
    const namedPage=await launch({settings:{layout}});
    await tools(namedPage,'named-workspaces');
    await namedPage.locator('#operations-workspace-list option').waitFor();
    await namedPage.locator('[data-action="workspace-open"]').click();
    await namedPage.locator('#workspaces-dialog').waitFor({state:'hidden'});
    assert.deepEqual((await calls(namedPage,'connect')).map(c=>c[1]),[profiles[2].id]);
    await tools(namedPage,'restore-workspace');
    await namedPage.waitForFunction(()=>qa.calls.filter(c=>c[0]==='connect').length===3);
    assert.deepEqual((await calls(namedPage,'connect')).map(c=>c[1]),[profiles[2].id,profiles[0].id,profiles[1].id]);
    assert.equal(await namedPage.locator('.terminal-pane').count(),3);
    await namedPage.close();
    const splitPage=await launch();
    await connect(splitPage,0);await connect(splitPage,1);
    await view(splitPage,'split-columns');
    let divider=splitPage.locator('.split-divider[data-axis="columns"]');
    await divider.focus();for(let i=0;i<5;i++)await splitPage.keyboard.press('ArrowRight');
    const ratio=await divider.getAttribute('aria-valuenow');
    assert.ok(Number(ratio)>50);
    await view(splitPage,'split-rows');await view(splitPage,'split-columns');
    divider=splitPage.locator('.split-divider[data-axis="columns"]');
    assert.equal(await divider.getAttribute('aria-valuenow'),ratio);
    await tools(splitPage,'save-workspace');
    await splitPage.waitForFunction(async()=>{const s=await readSettings();return s.layout.workspace.sessionIds.length===2;});
    await splitPage.reload();await splitPage.waitForSelector('body[data-ready=true]');
    await tools(splitPage,'restore-workspace');
    divider=splitPage.locator('.split-divider[data-axis="columns"]');
    assert.equal(await divider.getAttribute('aria-valuenow'),ratio);
    await splitPage.evaluate(()=>{qa.logMode='failure'});await tools(splitPage,'open-logs');
    await splitPage.getByText('로그 폴더를 열지 못했습니다. 폴더와 연결 상태를 확인해 주세요.').waitFor();
    assert.equal(await splitPage.getByText('RAW_SECRET_PATH').count(),0);
    await splitPage.evaluate(()=>{qa.logMode='reject'});await splitPage.setViewportSize({width:640,height:360});await splitPage.locator('#open-settings').click();
    await splitPage.locator('#settings-form [name=quickUsername]').fill('unsaved-fixture');await splitPage.locator('[data-settings-page="logging"]').click();await splitPage.locator('#settings-open-logs').click();
    await splitPage.locator('#settings-open-logs-error').getByText('로그 폴더를 열지 못했습니다. 폴더와 연결 상태를 확인해 주세요.').waitFor();
    assert.equal(await splitPage.locator('#settings-open-logs').evaluate(e=>e===document.activeElement),true);
    assert.equal(await splitPage.locator('#settings-open-logs-error').evaluate(e=>{const a=e.getBoundingClientRect(),b=e.closest('.session-options-body').getBoundingClientRect();return a.top>=b.top&&a.bottom<=b.bottom}),true);
    assert.equal(await splitPage.evaluate(()=>[document.documentElement.scrollTop,document.body.scrollTop,document.querySelector('#settings-dialog').scrollTop].every(n=>n===0)),true);
    assert.equal(await splitPage.getByText('RAW_SECRET_PATH').count(),0);
    await splitPage.evaluate(()=>{qa.logMode='success'});await splitPage.locator('#settings-open-logs').click();
    assert.equal((await calls(splitPage,'showLogs')).length,3);
    await splitPage.waitForFunction(()=>document.querySelector('#settings-open-logs-error').textContent==='');
    assert.equal(await splitPage.locator('#settings-form [name=quickUsername]').inputValue(),'unsaved-fixture');
    assert.equal(await splitPage.locator('.toast.error').count(),1);
    await splitPage.close();
  } finally { await browser.close(); }
});

test('download cancellation waits for cleanup and stale replies cannot mask its warning',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    const page=await launch();
    await files(page);
    await page.evaluate(()=>{
      qa.event={type:'transfer',direction:'download',id:'connection-1',remotePath:'/home/demo/test.txt',transferred:3,total:7};
      qa.warn='파일 전송을 취소했습니다. 저장 폴더에서 숨김 파일 .sessiondock-one.part 확인';
      sessionDock.cancelTransfer=async()=>({cancelled:true,status:'cancelled'});
      qa.emit({...qa.event,transferId:'one',status:'progress'});
    });
    const cancel=page.locator('#transfer-jobs button');
    await cancel.click();
    assert.equal(await cancel.isDisabled(),true);
    assert.match(await page.innerText('#transfer-jobs'),/취소 처리 중/);
    await page.evaluate(()=>qa.emit({...qa.event,transferId:'one',status:'cancelled',cleanupIncomplete:true,message:qa.warn}));
    assert.equal(await cancel.count(),0);
    assert.match(await page.innerText('#transfer-status'),/취소.*\.sessiondock-one\.part/);
    assert.equal(await page.locator('#toasts .toast').count(),0);
    await page.evaluate(()=>{
      qa.emit({...qa.event,transferId:'two',status:'started'});
      sessionDock.cancelTransfer=async()=>{
        qa.emit({...qa.event,transferId:'two',status:'cancelled',cleanupIncomplete:true,message:qa.warn.replace('one','two')});
        return {cancelled:true,status:'cancelled'};
      };
    });
    await cancel.click();
    assert.equal(await cancel.count(),0);
    assert.match(await page.innerText('#transfer-status'),/\.sessiondock-two\.part/);
    await page.click('#toggle-files');
    await page.evaluate(()=>qa.emit({...qa.event,transferId:'three',status:'cancelled',cleanupIncomplete:true,message:qa.warn.replace('one','three')}));
    assert.equal(await page.locator('#toasts .toast.error').count(),1);
    assert.match(await page.innerText('#toasts'),/\.sessiondock-three\.part/);
  }finally{await browser.close();}
});

test.after(()=>fs.rmSync(root,{recursive:true,force:true}));

test('reconnection retires old transfer buttons but a delayed cleanup warning survives',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    const page=await launch();
    await files(page);
    await page.evaluate(()=>{
      sessionDock.disconnectAndWaitClosed=async()=>true;
      qa.old={type:'transfer',direction:'download',id:'connection-1',remotePath:'/home/demo/prior.txt',transferId:'prior'};
      qa.emit({...qa.old,status:'progress',transferred:3,total:7});
      document.querySelector('#reconnect-active').click();
    });
    await page.waitForSelector('.terminal-pane[data-connection-id="connection-2"]');
    await page.evaluate(()=>qa.emit({...qa.old,status:'cancelled',cleanupIncomplete:true,message:'임시 파일 .sessiondock-prior.part 확인'}));
    assert.equal(await page.locator('#transfer-jobs button').count(),0);
    assert.equal(await page.locator('#toasts .toast.error').count(),1);
    assert.match(await page.innerText('#toasts'),/\.sessiondock-prior\.part/);
    assert.doesNotMatch(await page.innerText('#transfer-status'),/prior/);
  }finally{await browser.close();}
});

test('same-tab cleanup stays identifiable without replacing a newer transfer or its controls',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    const page=await launch();
    await files(page);
    await page.evaluate(()=>{
      qa.transfer=(transferId,status,extra={})=>qa.emit({
        type:'transfer',id:'connection-1',direction:'download',transferId,status,
        remotePath:'/private/source.txt',localPath:'/private/destination',transferred:3,total:7,...extra
      });
      qa.warn=id=>qa.transfer(id,'cancelled',{cleanupIncomplete:true,
        message:'취소했습니다. 숨김 파일을 표시하고 .sessiondock-'+id+'.part 로 끝나는 파일을 확인하세요.'});
      sessionDock.cancelTransfer=async(id,transferId)=>{
        qa.calls.push(['cancelled',id,transferId]);
        if(transferId==='a')return new Promise(resolve=>{qa.finishCancel=()=>resolve({status:'committing'});});
        return {cancelled:true};
      };
      qa.transfer('a','started');
    });
    const jobs=page.locator('#transfer-jobs button'),status=page.locator('#transfer-status');
    await jobs.click();
    assert.equal(await jobs.isDisabled(),true);
    await page.evaluate(()=>{qa.transfer('b','started');qa.transfer('b','progress');qa.finishCancel();});
    await page.waitForTimeout(20);
    assert.equal(await status.innerText(),'다운로드 43%');
    await page.evaluate(()=>qa.warn('a'));
    assert.equal(await status.innerText(),'다운로드 43%');
    const warnings=page.locator('#transfer-warnings');
    assert.match(await warnings.innerText(),/숨김 파일.*\.sessiondock-a\.part/);
    assert.equal(await jobs.count(),1);
    await jobs.click();
    assert.deepEqual(await calls(page,'cancelled'),[['cancelled','connection-1','a'],['cancelled','connection-1','b']]);
    await page.evaluate(()=>qa.transfer('b','progress'));
    assert.equal(await jobs.isDisabled(),true);
    await page.evaluate(()=>{
      qa.transfer('c','started');qa.transfer('c','completed');qa.warn('b');
      qa.transfer('d','started');qa.transfer('e','started');qa.transfer('e','error',{message:'공간 부족'});
      qa.transfer('d','cancelled',{message:'취소했습니다.'});
    });
    assert.equal(await status.innerText(),'공간 부족');
    assert.equal(await jobs.count(),0);
    assert.equal((await warnings.innerText()).match(/\.part/g).length,2);
    assert.doesNotMatch(await warnings.innerText(),/private|source.txt|destination/);
    assert.equal(await page.locator('#toasts .toast').count(),0);
    await page.click('#remote-refresh');
    await page.waitForSelector('.remote-file');
    await page.evaluate(()=>{qa.transfer('f','started');qa.transfer('f','completed');});
    assert.equal(await status.innerText(),'다운로드 완료');
    assert.equal(await warnings.locator('button').count(),2);
    await warnings.locator('button').first().click();
    assert.equal(await warnings.locator('button').count(),1);
    await warnings.locator('button').click();
    assert.equal(await warnings.innerText(),'');
    assert.equal(await status.innerText(),'다운로드 완료');
  }finally{await browser.close();}
});

test('a late upload response or an older download never takes ownership of the newer status',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    const page=await launch();
    await files(page);
    await page.evaluate(()=>{
      qa.send=(transferId,status,direction,extra={})=>qa.emit({type:'transfer',id:'connection-1',
        transferId,status,direction,remotePath:'/test',processed:3,transferred:3,total:7,...extra});
      sessionDock.upload=async()=>new Promise(resolve=>{
        qa.send('upload','started','upload');
        qa.finishUpload=()=>resolve({count:0,warning:'원격 임시 파일 .sessiondock-upload.part 확인'});
      });
    });
    await page.click('#remote-upload');
    await page.evaluate(()=>{
      qa.send('download','started','download');
      qa.send('download','completed','download');
      qa.send('upload','error','upload',{cleanupIncomplete:true,message:'원격 임시 파일 .sessiondock-upload.part 확인'});
      qa.finishUpload();
    });
    await page.waitForSelector('#toasts .toast.error');
    assert.equal(await page.innerText('#transfer-status'),'다운로드 완료');
    assert.equal(await page.locator('#toasts .toast.error').count(),1);
    assert.match(await page.innerText('#transfer-warnings'),/이전 업로드.*\.sessiondock-upload\.part/);
    await page.evaluate(()=>{
      qa.send('d','started','download');qa.send('u','started','upload');
      qa.send('u','progress','upload');qa.send('d','progress','download');
      qa.send('d','cancelled','download',{cleanupIncomplete:true,message:'숨김 파일 .sessiondock-d.part 확인'});
    });
    assert.match(await page.innerText('#transfer-status'),/업로드.*43%.*원격 완료 미확인/);
    await page.evaluate(()=>qa.send('u','completed','upload'));
    assert.equal(await page.innerText('#transfer-status'),'업로드 완료');
    assert.match(await page.innerText('#transfer-warnings'),/\.sessiondock-d\.part/);
    assert.equal(await page.locator('#transfer-jobs button').count(),0);
  }finally{await browser.close();}
});

test('compact SFTP keeps current actions and status visible and keyboard focus follows the same job',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    const page=await launch({width:960,height:540});
    await files(page);
    await page.evaluate(()=>{
      qa.send=(transferId,status,extra={})=>qa.emit({type:'transfer',id:'connection-1',direction:'download',
        transferId,status,remotePath:'/demo/'+transferId,transferred:3,total:7,...extra});
      for(let i=0;i<3;i++){
        const id=crypto.randomUUID();
        qa.send(id,'started');
        qa.send(id,'cancelled',{cleanupIncomplete:true,message:'임시 파일을 정리하지 못했습니다. 저장 폴더에서 숨김 파일을 표시하고 .sessiondock-'+id+'.part 로 끝나는 파일을 확인해 주세요.'});
      }
      qa.send('current','started');
    });
    const cancel=page.locator('#transfer-jobs button'),status=page.locator('#transfer-status');
    const visible=locator=>locator.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    });
    for(const [width,height] of [[960,540],[760,480],[640,360]]){
      await page.setViewportSize({width,height});
      assert.ok(await visible(status),'status '+width);
      assert.ok(await visible(cancel),'cancel '+width);
    }
    await cancel.focus();
    await page.evaluate(()=>{
      qa.send('other','started');
      qa.send('current','progress',{transferred:5});
      qa.send('other','completed');
    });
    assert.equal(await cancel.evaluate(b=>b===document.activeElement),true);
    await page.keyboard.press('Enter');
    assert.deepEqual(await calls(page,'cancelTransfer'),[['cancelTransfer','connection-1','current']]);
    assert.equal(await status.innerText(),'다운로드 완료');
    assert.equal(await page.locator('#transfer-warnings button').count(),3);
    await page.locator('#transfer-warnings button').last().click();
    assert.ok(await visible(status));
  }finally{await browser.close();}
});
