'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const { chromium } = require('playwright');
test('batch start asks once per run and cancellation starts nothing', async () => {
  const bundle=await esbuild.build({stdin:{contents:"import {installBatchUI} from './src/renderer/batch-ui.js'; window.installBatchUI=installBatchUI;",resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'iife'});
  const browser=await chromium.launch({headless:true});
  try {
    const page=await browser.newPage();await page.setContent('<html><body></body></html>');await page.addScriptTag({content:bundle.outputFiles[0].text});
    await page.evaluate(async()=>{
      window.starts=[];const api={listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'empty'}),batchSummary:async()=>null,clearBatchPreview:async()=>{},previewBatch:async()=>({token:'approved',needsPassword:true,deviceCount:2,commandCount:2,concurrency:2,duplicates:0,groups:[]}),startBatch:async(...args)=>{window.starts.push(args);return {id:'x',active:false,counts:{success:2},total:2};},batchRows:async()=>({rows:[],total:0}),batchDetail:async()=>null};
      window.ui=window.installBatchUI({api,toast:()=>{},showError:()=>{}});await window.ui.open();
    });
    await page.locator('#batch-preview-plan').click();await page.locator('#batch-run').click();
    let modal=page.getByRole('dialog').filter({has:page.getByText('일괄 실행 비밀번호')});
    assert.equal(await modal.locator('input').getAttribute('type'),'password');
    await modal.getByRole('button',{name:'취소'}).click();assert.equal(await page.evaluate(()=>starts.length),0);
    await page.locator('#batch-run').click();await modal.locator('input').fill('synthetic');await modal.getByRole('button',{name:'실행',exact:true}).click();
    await page.waitForFunction(()=>starts.length===1);assert.deepEqual(await page.evaluate(()=>starts[0]),['approved',{password:'synthetic'}]);
    await page.locator('#batch-config-tab').click();await page.locator('#batch-preview-plan').click();await page.locator('#batch-run').click();assert.equal(await modal.locator('input').inputValue(),'');await page.keyboard.press('Escape');assert.equal(await page.evaluate(()=>starts.length),1);
    await page.locator('#batch-run').click();await modal.locator('input').fill('synthetic');await page.locator('#batch-dialog').evaluate(el=>el.close());await page.waitForFunction(()=>!document.querySelector('#batch-dialog').open);await page.waitForTimeout(30);assert.equal(await page.evaluate(()=>starts.length),1);assert.equal(await page.locator('input[name=runPassword]').inputValue(),'');
  } finally {await browser.close();}
});
