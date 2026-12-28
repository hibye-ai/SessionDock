'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {build}=require('esbuild');

test('retry requires an explicit decision, new approval and fresh password',async t=>{
  const bundle=await build({entryPoints:['src/renderer/batch-ui.js'],bundle:true,write:false,globalName:'batchUI'});
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.setContent('<html><body></body></html>');
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.evaluate(async()=>{
    const summary={id:'mixed',active:false,counts:{success:1,error:2},total:3,autoSave:{status:'saved',path:'/tmp/example.txt'}};
    const group={name:'장비',index:0,protocol:'ssh',commands:['first','second','last']};
    const row={id:'1',host:'127.0.0.1',port:2222,groupIndex:0,commandIndex:2};
    window.starts=[];window.historyChecks=[];
    const api={
      listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'empty'}),
      batchSummary:async()=>summary,batchRows:async()=>({rows:[],total:0}),clearBatchPreview:async()=>{},
      exportBatch:async request=>{window.manual=request;return {devices:1};},
      openBatchResults:async(...args)=>{historyChecks.push(args);return false;},
      previewBatch:async input=>{
        historyChecks.push(input);
        if(!input.choices)return {groups:[group,{...group,index:1,enableCommand:'enable'}],rows:[row,{...row,id:'2',groupIndex:1,commandIndex:0,enablePending:true}]};
        return {token:'fresh',deviceCount:1,commandCount:1,concurrency:1,needsPassword:true,
          groups:[{...group,targets:[row],commands:['last']}]};
      },
      startBatch:async(...args)=>{starts.push(args);return {id:'done',active:false,counts:{success:1},total:1,autoSave:{status:'failed',directory:'/tmp/new'}};}
    };
    window.ui=batchUI.installBatchUI({api,toast:()=>{}});
    await ui.open();
  });
  const click=id=>page.click('#batch-'+id);
  assert.match(await page.innerText('#batch-auto'),/전체 결과를 TXT로 저장했습니다/);
  assert.equal(await page.getAttribute('#batch-auto','title'),'/tmp/example.txt');
  await click('open-results');
  assert.match(await page.innerText('#batch-auto'),/폴더를 열지 못했습니다/);
  await page.selectOption('#batch-status','success');
  await page.check('#batch-export-filter');
  await click('export-txt');
  assert.equal(await page.evaluate(()=>manual.status),'success');
  await click('failed');
  await click('retry-preview');
  assert.match(await page.innerText('#batch-retry-error'),/선택/);
  assert.match(await page.innerText('#batch-retry-body'),/권한 전환.*건너뛸 수 없습니다/);
  assert.equal(await page.locator('select[data-id="2"] option[value="skip"]').count(),0);
  await page.selectOption('select[data-id="2"]','exclude');
  await page.selectOption('select[data-id="1"]','skip');
  await click('retry-preview');
  assert.deepEqual(await page.evaluate(()=>historyChecks),[['mixed'],{retryJobId:'mixed'},
    {retryJobId:'mixed',choices:[{id:'1',action:'skip'},{id:'2',action:'exclude'}],keys:[]}]);
  assert.match(await page.innerText('#batch-retry-title'),/승인 대상 1대/);
  assert.equal(await page.innerText('#batch-retry-body pre'),'last');
  assert.match(await page.innerText('#batch-retry-body'),/TXT 파일에 남습니다/);
  assert.equal(await page.isDisabled('#batch-retry-run'),true);
  await page.check('#batch-retry-confirm');
  await click('retry-run');
  await page.fill('#batch-run-password','temporary');
  await click('password-cancel');
  assert.deepEqual(await page.evaluate(()=>starts),[]);
  await click('failed');
  assert.match(await page.innerText('#batch-retry-body'),/권한 전환.*건너뛸 수 없습니다/);
  assert.equal(await page.locator('select[data-id="2"] option[value="skip"]').count(),0);
  await page.selectOption('select[data-id="2"]','exclude');
  await page.selectOption('select[data-id="1"]','skip');
  await click('retry-preview');
  await page.check('#batch-retry-confirm');
  await page.locator('#batch-retry-run').evaluate(el=>{el.click();el.click();});
  assert.equal(await page.inputValue('#batch-run-password'),'');
  await click('password-confirm');
  await page.waitForFunction(()=>starts.length===1);
  assert.deepEqual(await page.evaluate(()=>starts),[['fresh',{password:''}]]);
  assert.equal(await page.isHidden('#batch-failed'),true);
  assert.equal(await page.isHidden('#batch-open-results'),true);
  assert.equal(await page.getAttribute('#batch-auto','title'),'/tmp/new');
  assert.match(await page.innerText('#batch-auto'),/자동 저장에 실패.*검색·필터/);
  assert.match(await page.innerText('#batch-auto'),/해제.*TXT 저장/);
  await page.uncheck('#batch-export-filter');
  await click('export-txt');
  assert.deepEqual(await page.evaluate(()=>manual),{jobId:'done',format:'txt'});
  await page.evaluate(()=>ui.onEvent({type:'batch',summary:{id:'off',total:1,counts:{success:1}}}));
  assert.equal(await page.getAttribute('#batch-auto','title'),'');
  assert.equal(await page.getAttribute('#batch-open-results','title'),'');
  assert.match(await page.innerText('#batch-auto'),/자동 저장 꺼짐/);
});

for(const action of ['resend','restart'])test('small retry dialog requires approval before '+action,async t=>{
  const restart=action==='restart';
  const {BatchService}=require('../../src/lib/batch-service.cjs');
  const {batchFixture}=require('../../scripts/batch-fixture.cjs');
  const peer=await batchFixture({replyToCommand:(line,id)=>id===1&&line==='show interfaces'?null:undefined});
  const service=new BatchService({autoTrustHostKey:true,ask:()=>({password:peer.privilegePassword})});
  t.after(async()=>{await service.close();await peer.close();});
  const plan=service.preview({groups:[{name:'test',username:peer.username,targets:peer.host+':'+peer.port,
    commands:restart?'show clock\nscreen-length 0 temporary\nshow interfaces':'show clock\nshow interfaces',
    useEnable:restart,pagingMode:'cisco',quietMs:150,timeoutMs:2000,responseTimeoutMs:1200}]});
  service.start(plan.token,{password:peer.password});
  await service.job.finished;
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:426,height:300}});
  page.setDefaultTimeout(5000);
  await page.setContent('<!DOCTYPE html><html lang="ko"><body></body></html>');
  for(const file of ['desktop','batch'])await page.addStyleTag({path:'src/renderer/'+file+'.css'});
  const bundle=await build({entryPoints:['src/renderer/batch-ui.js'],bundle:true,write:false,globalName:'batchUI'});
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.exposeFunction('previewBatch',input=>service.preview(input));
  await page.exposeFunction('clearBatchPreview',()=>service.clearPreview());
  await page.exposeFunction('startBatch',(token,args)=>service.start(token,args));
  await page.evaluate(async summary=>{
    const api={previewBatch,clearBatchPreview,startBatch:async(...args)=>{
      const job=await window.startBatch(...args);window.started=job.id;return job;
    },listCredentials:async()=>[],
      listBatchTemplates:async()=>({templates:[],revision:'empty'}),batchSummary:async()=>summary,
      batchRows:async()=>({rows:[],total:0})};
    await batchUI.installBatchUI({api,toast:()=>{}}).open();
  },service.summary());
  const click=id=>page.click('#batch-'+id);
  await click('failed');
  const select='#batch-retry-body select';
  if(restart){
    assert.deepEqual(await page.locator(select+' option').evaluateAll(all=>all.map(x=>x.value)),['','restart','exclude']);
    assert.match(await page.innerText('#batch-retry-body'),/완료한 명령도[\s\S]*enable\nterminal length 0\nshow clock\nscreen-length 0 temporary\nshow interfaces/);
    await page.selectOption(select,'exclude');
    await click('retry-preview');
    await page.waitForSelector('#batch-retry-error:not(:empty)');
    await page.selectOption(select,action);
    assert.equal(await page.innerText('#batch-retry-error'),'');
    await click('retry-preview');
    await page.waitForSelector('#batch-retry-confirm');
    await click('retry-cancel');
    await click('failed');
    assert.equal(await page.inputValue(select),'');
  }
  await page.selectOption(select,action);
  await click('retry-preview');
  await page.waitForSelector('#batch-retry-confirm');
  const body=await page.innerText('#batch-retry-body');
  if(restart)assert.match(body,/전체 재실행[\s\S]*중복 실행 위험[\s\S]*1\. enable[\s\S]*2\. terminal length 0[\s\S]*show clock\nscreen-length 0 temporary\nshow interfaces/);
  else{
    assert.match(body,/명령 2회 · 동시 접속 한도 5대[\s\S]*미확인 명령부터 재전송[\s\S]*새 연결 준비[\s\S]*terminal length 0[\s\S]*실행할 명령[\s\S]*show interfaces/);
    assert.doesNotMatch(body,/show clock/);
  }
  assert(await page.locator('#batch-retry-body').evaluate(el=>el.scrollWidth<=el.clientWidth));
  assert.equal(await page.isDisabled('#batch-retry-run'),true);
  assert.equal(peer.metrics.connections.length,1);
  await page.check('#batch-retry-confirm');
  await click('retry-run');
  await page.fill('#batch-run-password',peer.password);
  await click('password-confirm');
  await page.waitForFunction(()=>!!window.started);
  await service.job.finished;
  assert.equal(service.summary().counts.success,1);
  const original=['enable',...plan.groups[0].commands];
  assert.deepEqual(peer.metrics.connections,restart?[original,original]:
    [['terminal length 0','show clock','show interfaces'],['terminal length 0','show interfaces']]);
});

test('late TXT failure stays actionable across tabs and reopen without applying the new job filters',async t=>{
  const bundle=await build({entryPoints:['src/renderer/batch-ui.js'],bundle:true,write:false,globalName:'batchUI'});
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.setContent('<html><body></body></html>');
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.evaluate(async()=>{
    const old={id:'old-job-01',status:'pending',startedAt:'2026-01-01T00:00:00Z'};
    const summary={id:'new-job-02',active:true,counts:{running:1},total:1,autoSave:{status:'pending'},previousAutoSaves:[old]};
    window.requests=[];window.messages=[];
    window.queueFull=full=>{
      summary.active=false;summary.counts={error:1};summary.recoveryFull=full;
      summary.previousAutoSaves=full?[{...old,status:'failed'},{...old,id:'other',status:'pending'}]:[];
      ui.onEvent({type:'batch',summary:structuredClone(summary)});
    };
    window.publish=status=>{
      summary.previousAutoSaves=status?[{...old,status}]:[];
      ui.onEvent({type:'batch',summary:structuredClone(summary)});
    };
    const api={
      listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'empty'}),
      batchSummary:async()=>structuredClone(summary),batchRows:async()=>({rows:[],total:0}),clearBatchPreview:async()=>{},
      exportBatch:async input=>{
        requests.push(input);
        if(requests.length===1)return null;
        if(requests.length===2)throw new Error('private path');
        publish(null);return {devices:2,opened:true};
      },
      discardBatchRecovery:async id=>{window.discardId=id;return false;}
    };
    window.ui=batchUI.installBatchUI({api,toast:message=>messages.push(message)});
    await ui.open();
  });
  const click=id=>page.click('#batch-'+id);
  assert.match(await page.innerText('#batch-recovery-info'),/저장 중/);
  assert.equal(await page.isVisible('#batch-recover-txt'),false);
  await click('hide');
  await page.evaluate(async()=>{publish('failed');await ui.open();});
  assert.match(await page.innerText('#batch-recovery-info'),/old-job-.*실패/);
  assert.match(await page.innerText('#batch-job-identity'),/new-job-/);
  assert.equal(await page.isDisabled('#batch-export-txt'),true);
  await page.selectOption('#batch-status','success');
  await page.check('#batch-export-filter');
  await click('config-tab');
  await click('discard-txt');
  assert.equal(await page.evaluate(()=>discardId),'old-job-01');
  assert.match(await page.innerText('#batch-recovery-feedback'),/폐기를 취소/);
  await click('recover-txt');
  const feedback=page.locator('#batch-dialog #batch-recovery-feedback');
  assert.match(await feedback.innerText(),/취소/);
  await click('recover-txt');
  assert.doesNotMatch(await page.innerText('#batch-dialog'),/private path/);
  assert.match(await feedback.innerText(),/저장하지 못/);
  assert.equal(await page.isEnabled('#batch-recover-txt'),true);
  await click('recover-txt');
  assert.deepEqual(await page.evaluate(()=>requests),Array(3).fill({jobId:'old-job-01',format:'txt',recoverAutoSave:true}));
  assert.equal(await page.isVisible('#batch-recovery'),false);
  assert.match(await feedback.innerText(),/old-job-.*TXT로 저장/);
  await click('results-tab');
  assert.equal(await page.inputValue('#batch-status'),'success');
  assert.match(await page.innerText('#batch-job-identity'),/new-job-/);
  await page.evaluate(()=>queueFull(true));
  assert.equal(await page.isDisabled('#batch-failed'),true);
  assert.equal(await page.isEnabled('#batch-export-txt'),true);
  assert.equal(await page.isEnabled('#batch-recover-txt'),true);
  await page.evaluate(()=>queueFull(false));
  assert.equal(await page.isEnabled('#batch-failed'),true);
  assert.equal(await page.isVisible('#batch-recovery'),false);
  await click('hide');
  await page.evaluate(()=>ui.open());
  assert.equal(await feedback.isVisible(),false);
});

async function pausedRetry(t, holdRows = false) {
  const bundle = await build({entryPoints:['src/renderer/batch-ui.js'],bundle:true,write:false,globalName:'batchUI'});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3500);
  await page.setContent('<html><body></body></html>');
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.evaluate(async lag => {
    const group = {name:'운영',index:0,protocol:'ssh',commands:['show clock']};
    const row = {id:'r',host:'127.0.0.1',port:2222,groupIndex:0,commandIndex:1};
    const summary = {id:'job',active:false,counts:{error:1},total:1};
    window.starts=[];
    window.requests=[];
    const api = {
      listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'empty'}),
      batchSummary:async()=>summary,batchRows:async()=>({rows:[],total:0}),clearBatchPreview:async()=>{},
      previewBatch:async input=>{
        const pending=!!input.choices;
        const answer=pending ? {token:'accepted',deviceCount:1,commandCount:1,concurrency:1,
          expires:Date.now()+60000,needsPassword:!!window.promptOnRetry,
          groups:[{...group,targets:[{...row,action:'resend'}]}]} : {groups:[group],rows:[row]};
        if(pending===lag)return answer;
        return new Promise((resolve,reject)=>requests.push(error=>error?reject(new Error('previous request')):resolve(answer)));
      },
      startBatch:async token=>{starts.push(token);return {...summary,id:'next',counts:{success:1}};}
    };
    window.ui=batchUI.installBatchUI({api,toast:()=>{}});
    await ui.open();
  },holdRows);
  return page;
}

for (const rejected of [false,true]) test('retry lifecycle: late device list '+(rejected?'error':'result')+' cannot clear a reopened approval', async t => {
  const page=await pausedRetry(t,true);
  await page.click('#batch-failed');
  await page.waitForFunction(()=>requests.length===1);
  await page.evaluate(async()=>{
    document.querySelector('#batch-close').click();
    await Promise.resolve();
    await ui.open();
  });
  await page.click('#batch-failed');
  await page.evaluate(()=>requests[1]());
  await page.selectOption('#batch-retry-body select','resend');
  await page.click('#batch-retry-preview');
  await page.check('#batch-retry-confirm');
  await page.evaluate(error=>requests[0](error),rejected);
  assert.equal(await page.locator('#batch-retry-confirm:checked').count(),1);
  assert.equal(await page.textContent('#batch-error'),'');
  await page.click('#batch-retry-run');
  assert.deepEqual(await page.evaluate(()=>starts),['accepted']);
});

test('retry lifecycle: cancelling a delayed plan restores editing and isolates later plan requests',async t=>{
  const page=await pausedRetry(t);
  await page.click('#batch-failed');
  await page.selectOption('#batch-retry-body select','resend');
  await page.click('#batch-retry-preview');
  await page.waitForFunction(()=>requests.length===1);
  await page.click('#batch-retry-cancel');
  await page.click('#batch-failed');
  assert.equal(await page.locator('#batch-retry-body').evaluate(el=>el.inert),false);
  await page.selectOption('#batch-retry-body select','resend');
  await page.click('#batch-retry-preview');
  await page.waitForFunction(()=>requests.length===2);
  await page.evaluate(()=>requests[0]());
  assert.equal(await page.isDisabled('#batch-retry-preview'),true);
  assert.equal(await page.locator('#batch-retry-body').evaluate(el=>el.inert),true);
  await page.evaluate(()=>requests[1]());
  await page.check('#batch-retry-confirm');
  await page.click('#batch-retry-run');
  assert.deepEqual(await page.evaluate(()=>starts),['accepted']);
});

test('retry lifecycle: Esc cancels loading failed devices without closing batch results',async t=>{
  const page=await pausedRetry(t,true);
  await page.click('#batch-failed');
  await page.waitForFunction(()=>requests.length===1);
  assert.equal(await page.isVisible('#batch-retry-dialog'),true);
  assert.equal(await page.isDisabled('#batch-retry-preview'),true);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#batch-retry-dialog',{state:'hidden'});
  await page.evaluate(()=>requests[0]());
  assert.equal(await page.isVisible('#batch-results'),true);
  assert.equal(await page.locator('#batch-retry-body select').count(),0);
  assert.deepEqual(await page.evaluate(()=>starts),[]);
});

for(const prompt of [false,true]) test('retry lifecycle: approval expires '+(prompt?'during password entry':'while reviewing the plan'),async t=>{
  const page=await pausedRetry(t);
  await page.clock.install();
  await page.evaluate(value=>{window.promptOnRetry=value;},prompt);
  await page.click('#batch-failed');
  await page.selectOption('#batch-retry-body select','resend');
  await page.click('#batch-retry-preview');
  await page.waitForFunction(()=>requests.length===1);
  await page.evaluate(()=>requests[0]());
  await page.check('#batch-retry-confirm');
  if(prompt){
    await page.click('#batch-retry-run');
    await page.fill('#batch-run-password','pending');
    await page.click('#batch-run-password-toggle');
  }
  await page.clock.fastForward(61000);
  await page.waitForSelector('#batch-failed',{state:'visible'});
  assert.equal(await page.isVisible('#batch-retry-dialog'),false);
  assert.equal(await page.isVisible('#batch-password-dialog'),false);
  assert.match(await page.textContent('#batch-error'),/만료/);
  assert.equal(await page.inputValue('#batch-run-password'),'');
  assert.equal(await page.getAttribute('#batch-run-password','type'),'password');
  assert.equal(await page.isDisabled('#batch-run'),true);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'batch-failed');
  assert.deepEqual(await page.evaluate(()=>starts),[]);
  await page.click('#batch-failed');
  assert.equal(await page.isDisabled('#batch-retry-run'),true);
});
