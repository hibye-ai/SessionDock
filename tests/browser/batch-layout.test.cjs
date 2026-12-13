'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const project=process.cwd();
const test=require('node:test');
const os=require('node:os');
const testRoot=fs.mkdtempSync(path.join(os.tmpdir(),'sessiondock-batch-ui-'));
const {chromium}=require(project+'/node_modules/playwright');
const {SessionStore}=require(project+'/src/lib/session-store.cjs');
const {normalizePlan,publicPlan}=require(project+'/src/lib/batch-plan.cjs');
const {registerFolderSharedExport}=require(project+'/src/lib/folder-shared-export-ipc.cjs');
const evidence=testRoot;
const longGroup='격리 검증 교대 근무 네트워크 장비 그룹 '.repeat(4).trim();
const failureMessage='SSH 인증 응답 대기 시간이 초과되었습니다. 다시 실행해 주세요.';
const publishFolder='검증용 공유 목록';
const sizes=[[1280,720,1],[1024,576,1.25],[853,480,1.5],[640,360,1],[512,360,1],[426,240,1.5]];
let browser;
const cases={};
const shot=(p,name)=>p.screenshot({path:path.join(evidence,name+'.png'),animations:'disabled'});
async function setup(width=1024,height=576,deviceScaleFactor=1.25) {
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor,locale:'ko-KR'});
  page.setDefaultTimeout(2500);
  page.on('pageerror',e=>console.error('PAGE ERROR',e.message));
  const root=fs.mkdtempSync(path.join(testRoot,'fixture-'));
  const store=new SessionStore(root);
  store.saveFolder({name:publishFolder});
  const longSession=store.saveSession({name:'국문 장비 이름 확인용 '.repeat(13),folder:publishFolder+'/긴한글폴더이름'.repeat(16),host:'192.0.2.10',username:'fixture-demo'});
  store.saveSession({name:'짧은 장비 이름',folder:publishFolder,host:'192.0.2.11',protocol:'telnet'});
  const sharedFile=path.join(root,'검증공유.json'),newFile=path.join(root,'새공유.json');
  fs.writeFileSync(sharedFile,JSON.stringify({marker:'이전 파일'}));
  let choice={},latestPlan;
  const bridge={};
  registerFolderSharedExport({handle:(name,fn)=>bridge[name]=fn,store,owner:()=>1,getWindow:()=>null,protectedFiles:()=>[store.filePath],
    dialog:{
      showOpenDialog:async()=>choice.open?{filePaths:[sharedFile]}:{canceled:true},
      showSaveDialog:async()=>choice.save?{filePath:choice.save==='exists'?sharedFile:newFile}:{canceled:true},
      showMessageBox:async()=>{if(choice.mutateDest){choice.mutateDest=false;fs.writeFileSync(sharedFile,JSON.stringify({marker:'선택 중 변경'}));}return {response:choice.confirm?0:1};}
    }});
  await page.exposeFunction('fixtureRead',()=>({sessions:store.listSessions(),folders:store.listFolders(),settings:store.getSettings()}));
  await page.exposeFunction('localPublish',async (op,input)=>bridge['folders:shared-export-'+op](input));
  await page.exposeFunction('localPreview',input=>{
    latestPlan=null;
    latestPlan={...publicPlan(normalizePlan(input)),token:'example-plan'};
    return latestPlan;
  });
  await page.exposeFunction('approveMockStart',token=>assert.equal(token,latestPlan?.token));
  await page.addInitScript(({longGroup,failureMessage})=>{
    let emit,job=null,serial=0;
    const history=[];
    const finished={id:'job-done',active:false,total:2,counts:{error:1,success:1},startedAt:'2026-12-12T04:00:00Z',groups:[longGroup]};
    const row=(id,short)=>({id,host:'192.0.2.'+id,port:22,protocol:'ssh',group:short?'짧은 그룹':longGroup,status:short?'success':'error',statusText:short?'완료':'실패',message:short?'':failureMessage,commandIndex:short?2:0,commandCount:2});
    const rows=[row(10,false),row(11,true)];
    const noop=async()=>null;
    const record=(name,...args)=>history.push([name,...args]);
    window.qa={history,pendingRows:[],emit:e=>emit(e),setFinished:()=>{job=finished;emit({type:'batch',summary:job});},newJob:()=>{job={...finished,id:'new-job-'+(++serial)};emit({type:'batch',summary:job});},rejectStart:false};
    window.sessionDock={
      bootstrap:async()=>({...await fixtureRead(),version:'0.1.9',credentials:[],sharedSources:[],snippets:[],defaultLogDirectory:'/tmp/local-log-fixture',encryptionAvailable:true,platform:'win32'}),
      onEvent:fn=>{emit=fn;return ()=>{};},rendererReady:noop,windowState:async()=>({maximized:false,focused:true}),
      readLayout:async()=>(await fixtureRead()).settings.layout,saveLayout:async layout=>layout,
      systemFonts:async()=>['DejaVu Sans Mono'],takeUpdateNotice:noop,takeSharedStartupNotice:noop,updateRestartPending:async()=>false,updateResult:noop,
      listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'fixture'}),
      chooseKey:async()=>'/tmp/격리검증/'+('예시폴더/'.repeat(20))+'sample-key',
      importBatchTargets:async()=>'192.0.2.10\n192.0.2.11\n192.0.2.10',
      previewBatch:async input=>{record('previewBatch',input);return localPreview(input);},clearBatchPreview:noop,
      startBatch:async(token,opts)=>{
        record('startBatch',token,{passwordLength:opts.password?.length,hasPassword:Object.hasOwn(opts,'password')});
        await approveMockStart(token);
        if(qa.rejectStart){qa.rejectStart=false;throw Error('실행 계획이 만료되었습니다. 실행 계획을 다시 확인해 주세요.');}
        job={...finished,id:'mock-job-'+(++serial),active:true,counts:{running:2}};
        emit({type:'batch',summary:job});return job;
      },
      batchSummary:async()=>job,
      cancelBatch:async()=>{record('cancelBatch');job={...job,active:false,cancelled:true,counts:{cancelled:2}};emit({type:'batch',summary:job});return job;},
      batchRows:async filter=>{record('batchRows',filter);if(qa.delayRows)return new Promise(resolve=>qa.pendingRows.push(resolve));let items=filter.status?rows.filter(r=>r.status===filter.status):rows;if(filter.query==='192.0.2.11')items=items.filter(r=>r.host===filter.query);else if(filter.query&&!/192|검증|확인|show/.test(filter.query))items=[];return {rows:items,total:items.length};},
      batchDetail:async({rowId,offset})=>{
        if(qa.failDetail)throw Error('현재 상세 요청 실패');if(qa.delayDetail)return new Promise((resolve,reject)=>{qa.rejectDetail=reject});
        const target=rows.find(r=>r.id===rowId)||{id:rowId,host:'192.0.2.50',port:2200,group:'새 그룹',statusText:'완료'},output=rowId===11?'장비 확인 결과\nshow version\n버전 예시\nshow interfaces\n예시 포트 업\n'.repeat(3000):'';
        return {...target,...(rowId===11?{message:'출력 안정화 조건으로 완료했습니다.',transport:{authType:'password',enterKey:'cr'}}:{}),output:output.slice(offset,offset+65536),offset,requestedOffset:offset,totalChars:output.length,commands:rowId===11?[{index:1,command:'show version',outputOffset:8},{index:2,command:'show interfaces',outputOffset:30}]:[]};
      },
      exportBatch:async opts=>{record('exportBatch',opts);if(qa.exportMode==='deferred')return new Promise((resolve,reject)=>{qa.resolveExport=resolve;qa.rejectExport=reject});if(qa.exportMode==='reject')throw Error('RAW_PATH');if(qa.exportMode==='excel-limit')throw Error("Error invoking remote method 'batch:export': Error: Excel의 행 제한을 초과했습니다. 장비를 나눠 저장하거나 TXT로 저장해 주세요.");if(qa.exportMode==='cancel')return null;return {devices:2,opened:qa.exportMode==='success',openError:'RAW_PATH',path:'/tmp/검증용결과.xlsx'};},
      writeClipboard:async value=>record('writeClipboard',value.length),
      previewFolderSharedExport:async input=>{record('publishPreview',input);return localPublish('preview',input);},
      saveFolderSharedExport:async input=>{record('publishSave',input.mode);return localPublish('save',input);},
      cancelFolderSharedExport:async input=>{record('publishCancel');return localPublish('cancel',input);},
      reply:async (id,answer)=>{record('reply',id,{keys:Object.keys(answer),empty:answer.password==='',cancelled:answer.cancelled,replace:answer.replace,answers:answer.answers?.map(s=>s.length)});return true;},
    };
  },{longGroup,failureMessage});
  await page.goto(pathToFileURL(project+'/src/renderer/index.html').href);
  await page.waitForSelector('body[data-ready=true]');
  await page.evaluate(()=>document.fonts.ready);
  return {page,store,root,longSession,sharedFile,newFile,setNative:(options={})=>choice=options};
}
async function openBatch(p) {
  await p.keyboard.press('Alt+T');
  await p.locator('.menu-popup:visible [data-command=batch-run]').click();
  await p.locator('#batch-dialog[open]').waitFor();
}
async function openPublish(p) {
  const folder=p.locator('.folder-heading').filter({hasText:publishFolder}).first();
  await folder.click({button:'right'});
  await p.getByRole('menuitem',{name:'공유 세션 게시…'}).click();
  await p.locator('#folder-publish-dialog[open]').waitFor();
}
const history=(p,type)=>p.evaluate(type=>qa.history.filter(x=>x[0]===type),type);
const measure=(p,selectors)=>p.evaluate(selectors=>Object.fromEntries(selectors.map(s=>{
  const e=document.querySelector(s),r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
  return [s,{x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom,cw:e.clientWidth,sw:e.scrollWidth,ch:e.clientHeight,sh:e.scrollHeight,hit:hit===e||e.contains(hit),focused:e===document.activeElement}];
})),selectors);
const trial=(p,selector)=>p.locator(selector).click({trial:true,timeout:450}).then(()=>true,()=>false);
const emit=(p,event)=>p.evaluate(event=>qa.emit(event),event);
async function checkRecoveryLayout(width,height,scale){
  const {page:p}=await setup(width,height,scale);
  try{
    await p.evaluate(()=>qa.setFinished());
    await openBatch(p);
    await p.evaluate(()=>{
      const job={id:'job-done',active:false,total:2,counts:{error:1,success:1}};
      window.qa.emit({type:'batch',summary:{...job,previousAutoSaves:[
        {id:'abcdef12-old',status:'failed'},{id:'12345678-old',status:'pending'}
      ],recoveryFull:true}});
      window.sessionDock.exportBatch=async input=>{
        qa.history.push(['recover',input]);
        qa.emit({type:'batch',summary:{...job,previousAutoSaves:[],recoveryFull:false}});
        return {opened:false,openError:'DO_NOT_DISPLAY'};
      };
    });
    const notice=p.locator('#batch-recovery-info');
    assert.match(await notice.innerText(),/abcdef12.*실패/);
    assert.ok(await notice.evaluate(el=>{
      const r=el.getBoundingClientRect(),box=el.parentElement.getBoundingClientRect();
      return r.top>=box.top&&r.bottom<=box.bottom&&r.left>=box.left&&r.right<=box.right;
    }),'the recovery message must fit its parent at '+width);
    await p.locator('#batch-recover-txt').click();
    const result=p.locator('#batch-dialog #batch-recovery-feedback');
    await result.waitFor();
    assert.match(await result.innerText(),/abcdef12.*저장했지만.*열지 못/);
    assert.doesNotMatch(await p.innerText('#batch-dialog'),/DO_NOT_DISPLAY/);
    assert.ok(await result.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return r.top>=0&&r.bottom<=innerHeight&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }),'the recovery result must be visible without scrolling at '+width);
    assert.deepEqual(await p.evaluate(()=>qa.history.find(item=>item[0]==='recover')[1]),
      {jobId:'abcdef12-old',format:'txt',recoverAutoSave:true});
  }finally{await p.close();}
}
test('batch results stay reachable and display failure details in small windows',async()=>{
  browser=await chromium.launch({headless:true});
  try{
    for(const size of [sizes[0],sizes[4],sizes[5]])await checkRecoveryLayout(...size);
    const {page:p,setNative,sharedFile}=await setup(1280,720,1);
    await p.evaluate(()=>qa.setFinished());await openBatch(p);
    await p.locator('#batch-rows tr').first().waitFor();
    await p.locator('#batch-device-error').getByText(failureMessage).waitFor();
    assert.equal(await p.locator('#batch-device-error').evaluate(e=>e.classList.contains('error')),true);
    assert.equal(await p.locator('#batch-output-page').textContent(),'출력 없음');
    assert.equal(await p.locator('#batch-output-range').textContent(),'');
    for(const [w,h] of [[640,360],[512,360],[426,240],[853,480],[1280,720]]){
      await p.setViewportSize({width:w,height:h});
      await p.locator('#batch-device-error').scrollIntoViewIfNeeded();
      assert.equal(await p.locator('#batch-device-error').innerText(),failureMessage);
      await p.locator('#batch-result-table-wrap').focus();await p.keyboard.press('ArrowDown');
      await p.waitForFunction(()=>document.querySelector('#batch-output').textContent.includes('장비 확인 결과'));
      assert.equal(await p.locator('#batch-device-error').evaluate(e=>e.classList.contains('error')),false);
      assert.match(await p.locator('#batch-device-error').innerText(),/일정 시간 새 출력이 없어/);
      assert.equal(await p.locator('#batch-device-meta').isHidden(),true);
      await p.locator('#batch-connection').click();
      assert.match(await p.locator('#batch-device-meta').innerText(),/인증 비밀번호/);
      await p.locator('#batch-connection').click();
      await p.locator('#batch-output').scrollIntoViewIfNeeded();
      const output=await p.locator('#batch-output').boundingBox();assert.ok(output.height>=100);
      await p.locator('#batch-output').focus();assert.equal(await p.locator('#batch-output').evaluate(e=>e===document.activeElement),true);
      await p.locator('#batch-hit-next').scrollIntoViewIfNeeded();assert.equal(await p.locator('#batch-hit-next').isVisible(),true);
      for(const selector of ['#batch-search','#batch-export-xlsx','#batch-hide'])assert.equal(await trial(p,selector),true,selector+' '+w+'x'+h);
      await p.locator('#batch-search').fill('');await p.locator('#batch-result-table-wrap').focus();await p.keyboard.press('ArrowUp');
      await p.locator('#batch-device-error').getByText(failureMessage).waitFor();
    }
    for(const [mode,format,expected] of [['openfail','xlsx','파일은 저장했지만 열지 못했습니다'],['reject','txt','결과를 저장하지 못했습니다'],['excel-limit','xlsx','Excel의 행 제한을 초과했습니다. TXT로 저장해 주세요.'],['cancel','xlsx','결과 저장을 취소했습니다'],['success','txt','저장하고 열었습니다']]){
      await p.evaluate(mode=>{qa.exportMode=mode},mode);await p.locator('#batch-export-'+format).click();await p.waitForFunction(text=>document.querySelector('#batch-export-feedback').textContent.includes(text),expected);
      assert.equal(await p.getByText('RAW_PATH').count(),0);
    }
    for(const [width,height] of [[1280,720],[512,360]]) {
      await p.setViewportSize({width,height});
      await p.locator('#batch-search').fill('192.0.2.11');
      await p.locator('#batch-status').selectOption('success');
      await p.waitForFunction(()=>document.querySelectorAll('#batch-rows tr').length===1&&document.querySelector('#batch-rows').textContent.includes('192.0.2.11'));
      const filter=p.locator('#batch-export-filter');
      await filter.scrollIntoViewIfNeeded();
      const checkbox=await filter.boundingBox(),label=await filter.locator('..').boundingBox();
      assert.ok(checkbox.width>=10&&label.width>checkbox.width,'export filter is visible');
      await filter.check();assert.equal(await filter.isChecked(),true);
      await filter.focus();await p.keyboard.press('Space');assert.equal(await filter.isChecked(),false);
      await p.keyboard.press('Space');assert.equal(await filter.isChecked(),true);
      assert.equal(await filter.evaluate(e=>e===document.activeElement),true);
      await p.locator('#batch-export-txt').click();
      await p.waitForFunction(()=>window.qa.history.filter(x=>x[0]==='exportBatch').at(-1)?.[1]?.query==='192.0.2.11');
      const filteredExport=await p.evaluate(()=>window.qa.history.filter(x=>x[0]==='exportBatch').at(-1)[1]);
      assert.equal(filteredExport.format,'txt');assert.equal(filteredExport.status,'success');
      assert.match(await p.locator('#batch-rows').innerText(),/192\.0\.2\.11/);
      assert.doesNotMatch(await p.locator('#batch-rows').innerText(),/192\.0\.2\.10/);
      await p.locator('#batch-search').fill('');await p.locator('#batch-status').selectOption('');await filter.uncheck();
    }
    await p.setViewportSize({width:1280,height:720});
    await p.locator('#batch-config-tab').click();await p.locator('#batch-results-tab').click();
    assert.match(await p.locator('#batch-export-feedback').innerText(),/저장하고 열었습니다/);
    await p.locator('#batch-status').selectOption('success');assert.match(await p.locator('#batch-export-feedback').innerText(),/저장하고 열었습니다/);
    await p.evaluate(()=>qa.newJob());await p.waitForFunction(()=>document.querySelector('#batch-export-feedback').textContent==='');
    await p.evaluate(()=>{qa.exportMode='deferred'});await p.locator('#batch-export-xlsx').click();await p.waitForFunction(()=>typeof qa.resolveExport==='function');
    await p.evaluate(()=>qa.newJob());await p.waitForFunction(()=>document.querySelector('#batch-export-feedback').textContent==='');
    await p.evaluate(()=>qa.resolveExport({devices:2,opened:true}));await p.waitForTimeout(100);assert.equal(await p.locator('#batch-export-feedback').innerText(),'');
    await p.evaluate(()=>{qa.resolveExport=null});await p.locator('#batch-export-txt').click();await p.waitForFunction(()=>typeof qa.rejectExport==='function');
    await p.evaluate(()=>qa.newJob());await p.evaluate(()=>qa.rejectExport(Error('RAW_PATH')));await p.waitForTimeout(100);assert.equal(await p.locator('#batch-export-feedback').innerText(),'');
    await p.locator('#batch-status').selectOption('');await p.waitForTimeout(200);
    await p.evaluate(()=>{qa.delayRows=true;document.querySelector('#batch-search').dispatchEvent(new Event('input',{bubbles:true}))});await p.waitForFunction(()=>qa.pendingRows.length===1);
    const cleared=await p.evaluate(()=>{qa.newJob();return {rows:document.querySelectorAll('#batch-rows tr').length,title:document.querySelector('#batch-device-title').textContent,error:document.querySelector('#batch-device-error').textContent,output:document.querySelector('#batch-output').textContent}});
    assert.deepEqual(cleared,{rows:0,title:'장비별 실행 결과',error:'',output:''});assert.equal(await p.locator('#batch-copy').isDisabled(),true);assert.equal(await p.locator('#batch-command-jump').isDisabled(),true);
    await p.evaluate(()=>qa.pendingRows.shift()({rows:[{id:10,host:'192.0.2.10',port:22,group:'old',status:'error',statusText:'실패',commandIndex:0,commandCount:1}],total:1}));
    await p.waitForFunction(()=>qa.pendingRows.length===1);assert.equal(await p.locator('#batch-rows tr').count(),0);
    await p.evaluate(()=>{qa.delayRows=false;qa.pendingRows.shift()({rows:[{id:50,host:'192.0.2.50',port:2200,group:'new',status:'success',statusText:'완료',commandIndex:1,commandCount:1}],total:1})});
    await p.getByText('192.0.2.50:2200',{exact:true}).waitFor();assert.equal(await p.locator('#batch-rows').getByText('192.0.2.10:22').count(),0);
    await p.locator('#batch-dialog').evaluate(e=>e.close());
    await p.setViewportSize({width:853,height:480});await p.evaluate(()=>qa.setFinished());await openBatch(p);
    await p.locator('#batch-rows tr').first().waitFor();await p.waitForFunction(()=>document.querySelector('#batch-device-error').textContent.includes('초과'));
    await p.locator('#batch-result-table-wrap').focus();await p.keyboard.press('ArrowDown');await p.waitForFunction(()=>document.querySelector('#batch-output-last').disabled===false);
    await p.evaluate(()=>{qa.delayDetail=true});await p.locator('#batch-output-last').click();await p.waitForFunction(()=>typeof qa.rejectDetail==='function');
    await p.evaluate(()=>{qa.delayDetail=false;qa.newJob()});await p.waitForFunction(()=>document.querySelector('#batch-output').textContent.includes('장비 확인 결과')||document.querySelector('#batch-device-error').textContent.includes('초과'));
    const beforeReject=await p.evaluate(()=>({title:document.querySelector('#batch-device-title').textContent,copy:document.querySelector('#batch-copy').disabled,export:document.querySelector('#batch-export-xlsx').disabled}));
    await p.evaluate(()=>qa.rejectDetail(Error('오래된 상세 요청 실패')));await p.waitForTimeout(100);
    assert.equal(await p.locator('#batch-error').innerText(),'');assert.deepEqual(await p.evaluate(()=>({title:document.querySelector('#batch-device-title').textContent,copy:document.querySelector('#batch-copy').disabled,export:document.querySelector('#batch-export-xlsx').disabled})),beforeReject);
    await p.evaluate(()=>{qa.failDetail=true});await p.locator('#batch-result-table-wrap').focus();await p.keyboard.press('ArrowDown');await p.waitForFunction(()=>document.querySelector('#batch-error').textContent.includes('현재 상세 요청 실패'));
    await p.locator('#batch-dialog').evaluate(e=>e.close());
    await p.setViewportSize({width:1024,height:576});await openPublish(p);await p.keyboard.press('Escape');
    await p.setViewportSize({width:426,height:240});await openPublish(p);
    for(const selector of ['#folder-publish-title','#folder-publish-summary','#folder-publish-cancel','#folder-publish-replace','#folder-publish-confirm']){const b=await p.locator(selector).boundingBox(),d=await p.locator('#folder-publish-dialog').boundingBox();assert.ok(b.y>=d.y&&b.y+b.height<=d.y+d.height,selector);}
    const preview=p.locator('.folder-publish-scroll');
    assert.ok((await preview.boundingBox()).height>=60);
    await preview.scrollIntoViewIfNeeded();await preview.focus();
    assert.ok(await preview.evaluate(e=>e.scrollWidth>e.clientWidth));
    await preview.evaluate(e=>{e.scrollLeft=e.scrollWidth;e.scrollTop=e.scrollHeight});
    assert.ok(await preview.evaluate(e=>e.scrollLeft>0));
    assert.equal(await preview.locator('tbody tr').count(),2);
    setNative({open:true,confirm:true,mutateDest:true});await p.locator('#folder-publish-replace').click();await p.waitForFunction(()=>document.querySelector('#folder-publish-error').textContent.includes('다시 선택'));
    assert.equal(JSON.parse(fs.readFileSync(sharedFile,'utf8')).marker,'선택 중 변경');
    for(const selector of ['#folder-publish-summary','#folder-publish-error','#folder-publish-replace']){const b=await p.locator(selector).boundingBox(),d=await p.locator('#folder-publish-dialog').boundingBox();assert.ok(b.y>=d.y&&b.y+b.height<=d.y+d.height,selector);}
    assert.ok((await preview.boundingBox()).height>=60);await preview.scrollIntoViewIfNeeded();await preview.focus();
    await preview.evaluate(e=>{e.scrollLeft=0;e.scrollTop=0});
    const cell=preview.locator('tbody tr:first-child td:first-child');await cell.scrollIntoViewIfNeeded();
    assert.equal(await cell.evaluate(e=>{const r=e.getBoundingClientRect(),x=Math.max(r.left,0)+3,y=(Math.max(r.top,0)+Math.min(r.bottom,innerHeight))/2;return e.contains(document.elementFromPoint(x,y));}),true);
    await preview.hover();await p.mouse.wheel(0,100);await p.keyboard.press('End');
    assert.equal(await trial(p,'#folder-publish-replace'),true);
    await p.keyboard.press('Escape');

    for(const [w,h] of [[426,240],[455,256],[512,288],[640,360]]){
      await p.setViewportSize({width:w,height:h});
      await emit(p,{type:'prompt',kind:'host-key-changed',connectionId:'fixture-host',requestId:'host-'+w,host:'192.0.2.11',port:2222,previousFingerprint:'SHA256:'+'a'.repeat(43),fingerprint:'SHA256:'+'b'.repeat(43)});
      await p.locator('#prompt-dialog[open]').waitFor();
      for(const selector of ['#prompt-title','#prompt-body p:first-child','#prompt-body p:nth-child(2)','#prompt-cancel','#prompt-submit']){
        const box=await p.locator(selector).boundingBox();const dialog=await p.locator('#prompt-dialog').boundingBox();assert.ok(box.y>=dialog.y&&box.y+box.height<=dialog.y+dialog.height,selector+' '+w);
      }
      assert.equal(await p.locator('#prompt-cancel').evaluate(e=>e===document.activeElement),true);
      await p.keyboard.press('ArrowRight');assert.equal(await p.locator('#prompt-submit').evaluate(e=>e===document.activeElement),true);
      await p.locator('.prompt-fingerprints').focus();await p.keyboard.press('End');await p.waitForTimeout(150);assert.ok(await p.locator('.prompt-fingerprints').evaluate(e=>e.scrollHeight<=e.clientHeight||e.scrollTop>0));
      await p.keyboard.press('Escape');await p.locator('#prompt-dialog').waitFor({state:'hidden'});
    }
    await p.setViewportSize({width:426,height:240});
    await emit(p,{type:'prompt',kind:'host-key',batch:true,connectionId:'batch-host',requestId:'first-trust',host:'very-long-device-name-'.repeat(8)+'.example',port:22,fingerprint:'SHA256:'+'c'.repeat(43)});
    await p.locator('#prompt-dialog[open]').waitFor();assert.equal(await p.locator('#prompt-submit').evaluate(e=>e===document.activeElement),true);
    assert.ok((await p.locator('#prompt-body p:first-child').boundingBox()).height>0);
    await p.keyboard.press('Escape');await p.locator('#prompt-dialog').waitFor({state:'hidden'});
    await p.close();
  }finally{await browser.close();fs.rmSync(testRoot,{recursive:true,force:true});}
});
