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
      window.starts=[];window.failNextStart=false;const api={listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'empty'}),batchSummary:async()=>null,clearBatchPreview:async()=>{},previewBatch:async()=>({token:'approved',needsPassword:true,deviceCount:2,commandCount:2,concurrency:2,duplicates:0,groups:[]}),startBatch:async(...args)=>{if(window.failNextStart){window.failNextStart=false;throw new Error('실행 계획을 다시 확인해 주세요.');}window.starts.push(args);return {id:'x',active:false,counts:{success:2},total:2};},batchRows:async()=>({rows:[],total:0}),batchDetail:async()=>null};
      window.ui=window.installBatchUI({api,toast:()=>{},showError:()=>{}});await window.ui.open();
    });
    assert.match(await page.locator('#batch-auth-hint').textContent(),/비밀번호는 저장되지 않으며/);
    await page.locator('#batch-group-form select[name=authType]').selectOption('key');
    assert.match(await page.locator('#batch-auth-hint').textContent(),/개인키 파일로 인증합니다/);
    await page.locator('#batch-group-form select[name=authType]').selectOption('password');
    await page.locator('#batch-preview-plan').click();
    assert.match(await page.locator('#batch-plan').textContent(),/저장되지 않으며/);
    await page.locator('#batch-run').click();
    let modal=page.getByRole('dialog').filter({has:page.getByText('일괄 실행 비밀번호')});
    assert.equal(await modal.locator('input').getAttribute('type'),'password');
    assert.match(await modal.textContent(),/이번 실행에만 사용하며 저장되지 않습니다/);
    await modal.locator('#batch-run-password-toggle').click();
    assert.equal(await modal.locator('input').getAttribute('type'),'text');
    await modal.getByRole('button',{name:'취소'}).click();
    await page.waitForFunction(()=>!document.querySelector('#batch-run').disabled);
    assert.equal(await page.evaluate(()=>starts.length),0);
    await page.locator('#batch-run').click();
    await modal.getByRole('button',{name:'취소'}).focus();
    await page.keyboard.down('Enter');
    await page.waitForFunction(()=>!document.querySelector('#batch-run').disabled);
    await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');
    assert.equal(await modal.isVisible(),false);
    assert.equal(await page.evaluate(()=>starts.length),0);
    assert.equal(await page.locator('input[name=runPassword]').getAttribute('type'),'password');
    await page.locator('#batch-run').click();await modal.locator('input').fill('synthetic');await modal.getByRole('button',{name:'실행',exact:true}).click();
    await page.waitForFunction(()=>starts.length===1);assert.deepEqual(await page.evaluate(()=>starts[0]),['approved',{password:'synthetic'}]);
    await page.locator('#batch-config-tab').click();await page.locator('#batch-preview-plan').click();await page.locator('#batch-run').click();assert.equal(await modal.locator('input').inputValue(),'');await page.keyboard.press('Escape');assert.equal(await page.evaluate(()=>starts.length),1);
    await page.evaluate(()=>{window.failNextStart=true;});await page.locator('#batch-run').click();await modal.getByRole('button',{name:'실행',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#batch-error').textContent.includes('실행 계획을 다시 확인해 주세요.'));assert.equal(await page.locator('#batch-plan').isHidden(),true);assert.equal(await page.locator('#batch-run').isDisabled(),true);
    await page.locator('#batch-preview-plan').click();await page.locator('#batch-run').click();await modal.locator('input').fill('synthetic');await page.locator('#batch-dialog').evaluate(el=>el.close());await page.waitForFunction(()=>!document.querySelector('#batch-dialog').open);await page.waitForTimeout(30);assert.equal(await page.evaluate(()=>starts.length),1);assert.equal(await page.locator('input[name=runPassword]').inputValue(),'');
  } finally {await browser.close();}
});

// A preview belongs to one visible plan, including across asynchronous IPC.
test('batch approval lifecycle', async t => {
  const bundle=await esbuild.build({stdin:{contents:"import {installBatchUI} from './src/renderer/batch-ui.js'; window.installBatchUI=installBatchUI;",resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'iife'});
  const browser=await chromium.launch({headless:true});
  t.after(()=>browser.close());
  async function scenario(name,check){
    await t.test(name,async t=>{
      const page=await browser.newPage();t.after(()=>page.close());page.setDefaultTimeout(2500);
      await page.addScriptTag({content:bundle.outputFiles[0].text});
      await page.evaluate(async()=>{
        window.started=[];window.plan={token:'approved',needsPassword:false,deviceCount:1,commandCount:1,concurrency:1,duplicates:0,
          groups:[{name:'East',protocol:'ssh',username:'operator',deviceCount:1,commands:['show clock'],targets:[{host:'192.0.2.6',port:22}]}]};
        window.job={id:'one',active:false,counts:{success:1},total:1};
        window.api={listCredentials:async()=>[],listBatchTemplates:async()=>({templates:[],revision:'empty'}),batchSummary:async()=>null,
          clearBatchPreview:async()=>{},previewBatch:async()=>plan,startBatch:async key=>{started.push(key);return job;},batchRows:async()=>({rows:[],total:0})};
        window.ui=window.installBatchUI({api,toast:()=>{},showError:()=>{}});await ui.open();
      });
      const click=id=>page.locator('#batch-'+id).click();
      await check(page,click);
    });
  }
  await scenario('rechecking immediately retires the previous approval',async(p,click)=>{
    await click('preview-plan');assert.equal(await p.isEnabled('#batch-run'),true);
    await p.evaluate(()=>{api.previewBatch=()=>new Promise((resolve,reject)=>window.refuse=reject);});
    await click('preview-plan');await p.waitForFunction(()=>!!window.refuse);
    assert.equal(await p.isEnabled('#batch-run'),false);assert.equal(await p.isVisible('#batch-plan'),false);
    await p.evaluate(()=>refuse(Error('계획 확인 실패')));
    await p.waitForFunction(()=>document.querySelector('#batch-error').textContent.includes('계획 확인 실패'));
    assert.equal(await p.isVisible('#batch-plan'),false);assert.equal(await p.isEnabled('#batch-preview-plan'),true);
  });
  await scenario('results tab cannot execute a hidden plan',async(p,click)=>{
    await click('preview-plan');await click('results-tab');
    assert.equal(await p.isEnabled('#batch-run'),false);
    await click('preview-plan');assert.equal(await p.isVisible('#batch-plan'),true);
    assert.equal(await p.isEnabled('#batch-run'),true);
  });
  await scenario('editing while a preview is pending unlocks recheck without reviving the old plan',async(p,click)=>{
    await p.evaluate(()=>{api.previewBatch=()=>new Promise(resolve=>window.finishPreview=resolve);});
    await click('preview-plan');await p.waitForFunction(()=>!!window.finishPreview);
    assert.equal(await p.isEnabled('#batch-preview-plan'),false);
    await p.fill('#batch-group-form [name=commands]','show version');
    assert.equal(await p.isEnabled('#batch-preview-plan'),true);
    await p.evaluate(async()=>{api.previewBatch=async()=>({...plan,token:'new',deviceCount:8});});
    await click('preview-plan');await p.evaluate(()=>finishPreview(plan));
    assert.match(await p.textContent('#batch-plan'),/8개 장비/);await click('run');
    assert.deepEqual(await p.evaluate(()=>started),['new']);
  });
  await scenario('successful start consumes the visible plan',async(p,click)=>{
    await click('preview-plan');await click('run');await click('config-tab');
    assert.equal(await p.isVisible('#batch-plan'),false);assert.equal(await p.isEnabled('#batch-run'),false);
  });
  await scenario('prior result save event cannot swallow a new start failure',async(p,click)=>{
    await p.evaluate(()=>{ui.onEvent({type:'batch',summary:job});api.startBatch=async()=>{
      ui.onEvent({type:'batch',summary:{...job,autoSave:{status:'saved'}}});throw Error('승인 대상을 다시 확인하세요.');
    };});
    await click('preview-plan');await click('run');
    assert.match(await p.textContent('#batch-error'),/승인 대상을/);assert.equal(await p.isEnabled('#batch-run'),false);
  });
  await scenario('expired preview never asks for a password',async(p,click)=>{
    await p.evaluate(()=>{plan.expires=Date.now()-1;plan.needsPassword=true;});await click('preview-plan');
    assert.equal(await p.isEnabled('#batch-run'),false);assert.match(await p.textContent('#batch-error'),/만료/);
  });
  await scenario('expiry during the password prompt clears input without starting',async(p,click)=>{
    await p.clock.install();await p.evaluate(()=>{plan.expires=Date.now()+60000;plan.needsPassword=true;});
    await click('preview-plan');await click('run');await p.fill('#batch-run-password','synthetic');
    await p.clock.fastForward(61000);await p.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
    assert.equal(await p.isVisible('#batch-password-dialog'),false);assert.equal(await p.inputValue('#batch-run-password'),'');
    assert.equal(await p.isEnabled('#batch-run'),false);assert.match(await p.textContent('#batch-error'),/만료/);
    assert.deepEqual(await p.evaluate(()=>started),[]);
  });
});
