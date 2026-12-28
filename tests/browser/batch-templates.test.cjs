'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {build}=require('esbuild');

async function setup(t,options={}){
  const bundle=await build({entryPoints:['src/renderer/batch-ui.js'],bundle:true,write:false,globalName:'batchUI'});
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.setContent('<html lang="ko"><body></body></html>');
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.evaluate(async config=>{
    const item={id:'a',name:'야간 점검',targets:'127.0.0.1',protocol:'ssh',username:'operator',port:22,
      credentialId:config.credentialId||'',commands:'show clock',prompt:'',enableCommand:'',
      timeoutMs:30000,connectTimeoutMs:30000,quietMs:1000,pager:true,pagingMode:'none'};
    const summary={id:'old',active:false,counts:{success:1},total:1};
    window.state={...config,items:[item],writes:[],prompts:[],plans:[],notes:[],version:1,
      accounts:[{id:'team',name:'팀 공통',authType:'agent',username:'team-user'}]};
    const s=state;
    const api={
      listCredentials:async()=>{
        if(s.holdAccounts)await new Promise(resolve=>{s.finishAccounts=resolve;});
        if(s.failAccounts)throw new Error('accounts unavailable');
        return structuredClone(s.accounts);
      },
      listBatchTemplates:async()=>{
        if(s.failList)throw new Error('list unavailable');
        const answer=structuredClone({templates:s.items,revision:'revision-'+s.version});
        if(s.holdList)await new Promise(resolve=>{s.finishList=resolve;});
        return answer;
      },
      batchSummary:async()=>{
        if(s.holdSummary)await new Promise(resolve=>{s.finishSummary=resolve;});
        return s.holdSummary||s.hasResult?summary:null;
      },
      batchRows:async()=>({rows:[],total:0}),clearBatchPreview:async()=>{},
      previewBatch:async input=>{
        s.plans.push(input);
        if(s.reviewLayout)return {needsPassword:true,token:'review',deviceCount:1,commandCount:1,concurrency:1,
          groups:[{...input.groups[0],deviceCount:1,targets:[{host:'127.0.0.1',port:22}],commands:['show clock']}]};
        return {needsPassword:true,token:'current',deviceCount:1,groups:[],commandCount:1,concurrency:1};
      },
      startBatch:async()=>({ ...summary,id:'new',total:4,counts:{success:4} }),
      saveBatchTemplate:async input=>{
        s.writes.push(structuredClone(input));
        if(input.revision!=='revision-'+s.version)throw new Error('ERR_TEMPLATE_CHANGED');
        const saved={...input,id:input.id||'b'};
        delete saved.revision;
        if(s.holdSave)await new Promise(resolve=>{s.finishSave=resolve;});
        s.items=s.items.filter(i=>i.id!==saved.id).concat(saved);s.version++;
        return saved;
      },
      deleteBatchTemplate:async(id,revision)=>{
        s.writes.push({id,revision});
        if(revision!=='revision-'+s.version)throw new Error('ERR_TEMPLATE_CHANGED');
        s.items=s.items.filter(i=>i.id!==id);s.version++;return true;
      }
    };
    window.ui=batchUI.installBatchUI({api,toast:text=>s.notes.push(text),message:async(title,text,opts)=>{
      s.prompts.push({title,text,opts});return !!s.approve;
    }});
    window.opening=ui.open().catch(error=>{s.openFailure=error.message;});
    if(!s.holdAccounts&&!s.holdList&&!s.holdSummary)await opening;
  },options);
  return page;
}

async function selectTemplate(page){await page.selectOption('#batch-template-select','a');}
async function loadTemplate(page){await selectTemplate(page);await page.click('#batch-template-load');}
async function invoke(page,id){
  await page.evaluate(async key=>{
    document.getElementById('batch-template-'+key).click();
    await new Promise(resolve=>setTimeout(resolve,0));
  },id);
}

for(const mode of ['save','delete'])test('templates: '+mode+' requires an explicit, named approval and preserves cancelled edits',async t=>{
  const page=await setup(t);
  await selectTemplate(page);
  await page.fill('[name=commands]','show version');
  await page.fill('#batch-template-name',' 야간 점검 ');
  await invoke(page,mode);
  const first=await page.evaluate(()=>({prompts:state.prompts,writes:state.writes}));
  assert.equal(first.writes.length,0);
  assert.equal(first.prompts.length,1);
  assert.equal(first.prompts[0].opts.confirm,true);
  assert.equal(first.prompts[0].opts.danger,true);
  assert.match(first.prompts[0].text,/야간 점검/);
  assert.equal(await page.inputValue('[name=commands]'),'show version');
  assert.equal(await page.inputValue('#batch-template-name'),' 야간 점검 ');
  await page.evaluate(()=>{state.approve=true;});
  await invoke(page,mode);
  const writes=await page.evaluate(()=>state.writes);
  assert.equal(writes.length,1);assert.equal(writes[0].id,'a');
  assert.equal(writes[0].revision,'revision-1');
  if(mode==='save')assert.equal(writes[0].commands,'show version');
});

for(const mode of ['save','delete'])test('templates: '+mode+' succeeds but refresh fails, only retry the list',async t=>{
  const page=await setup(t,{approve:true});
  await selectTemplate(page);
  await page.fill('#batch-template-name','새 점검');
  await page.fill('[name=commands]','show version');
  await page.evaluate(()=>{state.failList=true;});
  await invoke(page,mode);
  const status=await page.evaluate(()=>document.getElementById('batch-template-feedback')?.textContent||'');
  assert.match(status,mode==='save'?/저장했/:/삭제했/);
  assert.match(status,/목록/);
  assert.equal(await page.isDisabled('#batch-template-save'),true);
  assert.equal(await page.isDisabled('#batch-template-load'),true);
  assert.equal(await page.isDisabled('#batch-template-delete'),true);
  assert.equal(await page.isDisabled('#batch-template-update'),true);
  assert.equal(await page.isDisabled('#batch-template-refresh'),false);
  await invoke(page,'refresh');
  assert.equal(await page.textContent('#batch-template-feedback'),status);
  await page.evaluate(()=>{state.failList=false;});
  await invoke(page,'refresh');
  assert.equal(await page.inputValue('[name=commands]'),'show version');
  assert.equal(await page.isDisabled('#batch-template-save'),false);
  assert.equal(await page.locator('#batch-template-select option').count(),mode==='save'?3:1);
  assert.equal(await page.evaluate(()=>state.writes.length),1);
});

test('templates: stale list on reopen cannot write from the last revision',async t=>{
  const page=await setup(t);
  await loadTemplate(page);
  await page.click('#batch-close');
  await page.evaluate(()=>{state.holdList=true;window.reopen=ui.open();});
  await page.waitForFunction(()=>!!state.finishList);
  assert.equal(await page.isDisabled('#batch-template-load'),true);
  assert.equal(await page.isDisabled('#batch-template-update'),true);
  assert.equal(await page.isDisabled('#batch-template-save'),true);
  await page.evaluate(async()=>{state.finishList();await reopen;});
  assert.equal(await page.isDisabled('#batch-template-update'),false);
});

test('templates: concurrent change refreshes the list, keeps edits and invalidates old update binding',async t=>{
  const page=await setup(t,{approve:true});
  await loadTemplate(page);
  await page.fill('[name=commands]','show interfaces');
  await page.evaluate(()=>{state.items[0].commands='show version';state.version++;});
  await invoke(page,'update');
  assert.match(await page.textContent('#batch-dialog'),/다른 창|변경되/);
  assert.equal(await page.inputValue('[name=commands]'),'show interfaces');
  assert.equal(await page.isDisabled('#batch-template-update'),true);
  await page.click('#batch-template-load');
  assert.equal(await page.inputValue('[name=commands]'),'show version');
  assert.equal(await page.isDisabled('#batch-template-update'),false);
});

test('templates: a late write cannot mark a different group or discard a newer name',async t=>{
  const page=await setup(t,{holdSave:true});
  await page.fill('#batch-template-name','새 점검');
  await invoke(page,'save');
  await page.click('#batch-add');
  await page.fill('#batch-template-name','다음 점검');
  await page.evaluate(()=>state.finishSave());
  await page.waitForFunction(()=>!document.getElementById('batch-template-save').disabled);
  assert.equal(await page.inputValue('#batch-template-name'),'다음 점검');
  assert.equal(await page.isDisabled('#batch-template-update'),true);
  assert.equal(await page.inputValue('#batch-template-select'),'');
  assert.equal(await page.evaluate(()=>state.writes.length),1);
});

async function press(page,id){
  await page.evaluate(async key=>{
    document.getElementById('batch-'+key).click();
    await new Promise(resolve=>setTimeout(resolve,0));
  },id);
}

test('opening: accounts can arrive after numeric edits without resetting fields',async t=>{
  const page=await setup(t,{holdAccounts:true});
  await page.fill('[name=port]','');
  await page.evaluate(async()=>{state.finishAccounts();await opening;});
  assert.equal(await page.inputValue('[name=port]'),'');
  assert.equal(await page.evaluate(()=>document.activeElement.name),'port');
  assert.equal(await page.locator('[name=credentialId] option').count(),2);
});

test('opening: unavailable accounts do not block unrelated templates and history',async t=>{
  const page=await setup(t,{failAccounts:true,hasResult:true});
  assert.equal(await page.evaluate(()=>state.openFailure),undefined);
  assert.equal(await page.isVisible('#batch-results'),true);
  await page.click('#batch-config-tab');
  assert.match(await page.textContent('#batch-dialog'),/공통 계정.*(다시|불러오지)/);
  await loadTemplate(page);
  assert.equal(await page.inputValue('[name=commands]'),'show clock');
  await press(page,'preview-plan');
  assert.equal(await page.evaluate(()=>state.plans.length),1);
});

test('opening: template with missing account never falls back to former inline identity',async t=>{
  const page=await setup(t,{credentialId:'missing'});
  await loadTemplate(page);
  assert.equal(await page.inputValue('[name=credentialId]'),'missing');
  assert.equal(await page.isDisabled('[name=username]'),true);
  await page.fill('[name=commands]','show version');
  await press(page,'preview-plan');
  await invoke(page,'update');
  assert.deepEqual(await page.evaluate(()=>[state.plans.length,state.writes.length]),[0,0]);
  assert.match(await page.innerText('#batch-dialog'),/공통 계정.*선택/);
  await page.selectOption('[name=credentialId]','');
  assert.equal(await page.inputValue('[name=username]'),'');
  await page.fill('[name=username]','reviewed');
  await press(page,'preview-plan');
  assert.equal(await page.evaluate(()=>state.plans[0].groups[0].username),'reviewed');
});

test('opening: removing a common account between sessions blocks every group still referencing it',async t=>{
  const page=await setup(t);
  await page.selectOption('[name=credentialId]','team');
  await page.click('#batch-add');
  await press(page,'close');
  await page.evaluate(async()=>{state.accounts=[];await ui.open();});
  await press(page,'preview-plan');
  assert.equal(await page.evaluate(()=>state.plans.length),0);
  assert.equal(await page.inputValue('[name=credentialId]'),'team');
  assert.equal(await page.evaluate(()=>document.activeElement.name),'credentialId');
});

for(const mode of ['agent','team','telnet'])test('opening: private key material stays out of unused '+mode+' fields',async t=>{
  const page=await setup(t);
  await page.fill('[name=username]','old-user');
  await page.selectOption('[name=authType]','key');
  await page.evaluate(()=>{
    const field=document.querySelector('[name=privateKeyPath]');
    field.value='sample.key';field.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await page.fill('[name=passphrase]','temporary sample');
  const target=mode==='agent'?'authType':mode==='telnet'?'protocol':'credentialId';
  await page.selectOption('[name='+target+']',mode);
  await press(page,'preview-plan');
  const plan=await page.evaluate(()=>state.plans[0].groups[0]);
  assert.equal(plan.passphrase||'','');assert.equal(plan.privateKeyPath||'','');
  assert.equal(plan.authType,mode==='agent'?'agent':'password');
  assert.equal(plan.username,mode==='team'?'':'old-user');
  await page.fill('#batch-template-name','새 작업');
  await invoke(page,'save');
  const saved=await page.evaluate(()=>state.writes[0]);
  assert.equal(saved.username,mode==='team'?'':'old-user');
  assert.equal('passphrase' in saved,false);assert.equal('privateKeyPath' in saved,false);
  assert.equal(await page.inputValue('[name=passphrase]'),'');
});

for(const stage of ['edit','approval','password','started'])test('opening: late job information cannot switch '+stage+' context',async t=>{
  const page=await setup(t,{holdSummary:true});
  await page.waitForFunction(()=>!!state.finishSummary);
  await page.fill('[name=commands]','show users');
  if(stage!=='edit')await page.click('#batch-preview-plan');
  if(stage==='password'||stage==='started')await press(page,'run');
  if(stage==='started'){
    await page.click('#batch-password-confirm');
    await page.waitForFunction(()=>document.getElementById('batch-progress').textContent.includes('4/4'));
  }
  await page.evaluate(async()=>{state.finishSummary();await opening;});
  if(stage==='started'){
    assert.match(await page.innerText('#batch-progress'),/4\/4/);
  }else{
    assert.equal(await page.isVisible('#batch-config'),true);
    assert.equal(await page.inputValue('[name=commands]'),'show users');
    if(stage==='password')assert.equal(await page.isVisible('#batch-password-dialog'),true);
    if(stage==='approval')assert.equal(await page.isDisabled('#batch-run'),false);
  }
});


test('templates: updating a loaded target needs a named approval, cancellation keeps focus',async t=>{
  const page=await setup(t);
  await loadTemplate(page);
  await page.fill('[name=commands]','show version');
  await page.fill('#batch-template-name','새 이름');
  await page.click('#batch-template-update');
  const first=await page.evaluate(()=>({prompts:state.prompts,writes:state.writes}));
  assert.equal(first.writes.length,0);
  assert.equal(first.prompts.length,1);
  assert.equal(first.prompts[0].opts.confirm,true);
  assert.match(first.prompts[0].text,/야간 점검/);
  assert.equal(await page.inputValue('[name=commands]'),'show version');
  assert.equal(await page.inputValue('#batch-template-name'),'새 이름');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'batch-template-update');
  await page.evaluate(()=>{state.approve=true;});
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>state.writes.length===1);
  const [write]=await page.evaluate(()=>state.writes);
  assert.equal(write.id,'a');assert.equal(write.name,'야간 점검');
  assert.equal(write.commands,'show version');
});

for(const field of ['name','select','refresh'])test('templates: late history does not interrupt template '+field,async t=>{
  const page=await setup(t,{holdSummary:true});
  await page.waitForFunction(()=>!!state.finishSummary);
  if(field==='select')await selectTemplate(page);
  else if(field==='name')await page.fill('#batch-template-name','작업 중');
  else await page.click('#batch-template-refresh');
  await page.evaluate(async()=>{state.finishSummary();await opening;});
  assert.equal(await page.isVisible('#batch-config'),true);
  if(field==='name')assert.equal(await page.inputValue('#batch-template-name'),'작업 중');
  if(field==='select')assert.equal(await page.inputValue('#batch-template-select'),'a');
});

test('templates: late save cannot steal focus from a newer edit',async t=>{
  const page=await setup(t,{holdSave:true,approve:true});
  await loadTemplate(page);
  await page.fill('[name=commands]','show version');
  await page.click('#batch-template-update');
  await page.waitForFunction(()=>!!state.finishSave);
  await page.fill('[name=commands]','show users');
  await page.evaluate(()=>state.finishSave());
  await page.waitForFunction(()=>!document.getElementById('batch-template-update').disabled);
  assert.equal(await page.evaluate(()=>document.activeElement.name),'commands');
  assert.equal(await page.inputValue('[name=commands]'),'show users');
  assert.equal(await page.evaluate(()=>state.writes[0].commands),'show version');
});


test('templates: close and reopen during a save fetches the committed revision and keeps newer fields',async t=>{
  const page=await setup(t,{holdSave:true});
  await page.fill('#batch-template-name','새 점검');
  await page.click('#batch-template-save');
  await page.waitForFunction(()=>!!state.finishSave);
  await page.click('#batch-close');
  await page.evaluate(()=>ui.open());
  await page.fill('#batch-template-name','다음 점검');
  assert.equal(await page.isDisabled('#batch-template-save'),true);
  await page.evaluate(()=>state.finishSave());
  await page.waitForFunction(()=>!document.getElementById('batch-template-save').disabled);
  assert.equal(await page.inputValue('#batch-template-name'),'다음 점검');
  assert.equal(await page.locator('#batch-template-select option').count(),3);
  assert.equal(await page.evaluate(()=>state.writes.length),1);
  await page.evaluate(()=>{state.holdSave=false;});
  await page.click('#batch-template-save');
  assert.equal(await page.evaluate(()=>state.writes[1].revision),'revision-2');
});

for(const [width,height] of [[640,360],[960,540],[1280,720]]){
  test('batch review keeps the footer and the full-width approval visible at '+width,async t=>{
    const p=await setup(t,{reviewLayout:true});
    await p.setViewportSize({width,height});
    for(const file of ['desktop','operations','batch','unslop-polish'])await p.addStyleTag({path:'src/renderer/'+file+'.css'});
    const inspect=()=>p.evaluate(()=>{
      const el=id=>document.getElementById('batch-'+id),rect=id=>el(id).getBoundingClientRect();
      const footer=rect('run'),config=rect('config'),dialog=rect('dialog'),plan=rect('plan');
      return {inView:footer.bottom<=dialog.bottom&&footer.top>=dialog.top&&footer.right<=dialog.right,
        width:el('config').scrollWidth-el('config').clientWidth,aligned:Math.abs(plan.top-config.top)<2,
        full:plan.width>=config.width-24,form:config.height,scroll:el('config').scrollTop};
    });
    await loadTemplate(p);
    const form=await inspect();
    assert.ok(form.inView&&form.form>=110,JSON.stringify(form));
    assert.equal(form.width,0);
    await p.click('#batch-preview-plan');
    await p.waitForSelector('#batch-plan:not([hidden])');
    const plan=await inspect();
    assert.ok(plan.inView&&plan.aligned&&plan.full,JSON.stringify(plan));
    assert.equal(plan.width,0);
    assert.equal(await p.isEnabled('#batch-run'),true);
    assert.match(await p.innerText('#batch-plan'),/127\.0\.0\.1/);
    await p.click('#batch-edit-plan');
    assert.equal(await p.isDisabled('#batch-run'),true);
    assert.equal(await p.isVisible('#batch-plan'),false);
    assert.equal(await p.inputValue('[name=commands]'),'show clock');
    assert.equal((await inspect()).scroll,0);
    assert.equal(await p.evaluate(()=>document.activeElement.name),'name');
    await p.evaluate(()=>document.getElementById('batch-error').textContent='확인할 항목이 있습니다. '.repeat(100));
    const error=await inspect();
    assert.ok(error.inView&&error.form>=72,JSON.stringify(error));
  });
}
