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
