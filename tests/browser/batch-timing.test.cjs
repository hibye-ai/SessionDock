'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const esbuild=require('esbuild');
const { chromium }=require('playwright');

test('invalid timing focuses the first group without starting a job and preserves edits',async()=>{
  const bundle=await esbuild.build({stdin:{contents:"import {installBatchUI} from './src/renderer/batch-ui.js'; window.installBatchUI=installBatchUI;",resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'iife'});
  const browser=await chromium.launch({headless:true});
  try{
    const p=await browser.newPage({viewport:{width:512,height:360}});await p.setContent('<html><body></body></html>');
    for(const path of ['src/renderer/desktop.css','src/renderer/batch.css'])await p.addStyleTag({content:require('node:fs').readFileSync(path,'utf8')});
    await p.addScriptTag({content:bundle.outputFiles[0].text});
    await p.evaluate(async()=>{window.calls=[];const noop=async()=>null,api={listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'empty'}),batchSummary:noop,clearBatchPreview:noop,previewBatch:async input=>{calls.push(input);return {token:'approved',needsPassword:false,deviceCount:1,commandCount:1,concurrency:1,duplicates:0,groups:[]};},startBatch:async()=>{calls.push('start');}};window.ui=installBatchUI({api,toast:()=>{},showError:()=>{}});await ui.open();});
    assert.equal(await p.locator('[name=targets]').inputValue(), '');
    assert.equal(await p.locator('[name=commands]').inputValue(), '');
    await p.locator('.batch-options summary').click();
    await p.locator('[name=targets]').fill('192.0.2.10');await p.locator('[name=commands]').fill('show version');
    await p.locator('[name=timeoutMs]').fill('1000');await p.locator('[name=quietMs]').fill('2000');
    await p.locator('#batch-preview-plan').click();
    assert.equal(await p.locator('#batch-timing-error').innerText(),'응답 제한 시간(1,000ms) 이하로 입력하세요.');
    assert.equal(await p.locator('[name=quietMs]').evaluate(e=>e===document.activeElement),true);
    for(const selector of ['[name=quietMs]','#batch-timing-error']){
      const rect=await p.locator(selector).boundingBox();assert.ok(rect.y>=0&&rect.y+rect.height<=360,`${selector} outside viewport`);
    }
    assert.equal(await p.locator('[name=targets]').inputValue(),'192.0.2.10');assert.equal(await p.evaluate(()=>calls.length),0);
    await p.locator('[name=quietMs]').fill('1000');assert.equal(await p.locator('#batch-timing-error').count(),0);
    await p.locator('[name=prompt]').fill('#');await p.locator('#batch-preview-plan').click();
    assert.match(await p.locator('#batch-timing-error').innerText(),/1,000ms\)보다 작게/);assert.equal(await p.evaluate(()=>calls.length),0);
    await p.locator('[name=prompt]').fill('');await p.locator('[name=connectTimeoutMs]').fill('1000');await p.locator('#batch-preview-plan').click();
    assert.match(await p.locator('#batch-timing-error').innerText(),/연결 제한 시간\(1,000ms\)보다 작게/);
    await p.locator('[name=quietMs]').fill('999');await p.locator('#batch-preview-plan').click();
    assert.equal(await p.evaluate(()=>calls.length),1);assert.equal(await p.locator('#batch-run').isDisabled(),false);
    await p.locator('[name=quietMs]').fill('2000');await p.locator('#batch-preview-plan').click();
    assert.equal(await p.locator('#batch-run').isDisabled(),true);await p.locator('#batch-hide').click();await p.evaluate(()=>ui.open());
    assert.equal(await p.locator('#batch-timing-error').count(),0);assert.equal(await p.locator('[name=quietMs]').inputValue(),'2000');
    await p.locator('#batch-add').click();await p.locator('[name=quietMs]').fill('3000');await p.locator('#batch-preview-plan').click();
    assert.equal(await p.locator('#batch-group-list button.selected').innerText(),'그룹 1');
    assert.equal(await p.locator('[name=quietMs]').inputValue(),'2000');assert.equal(await p.evaluate(()=>calls.length),1);
  }finally{await browser.close();}
});
