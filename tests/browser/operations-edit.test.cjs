'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { build } = require('esbuild');

async function operations(t, mode='credentials', options={}) {
  const bundle = await build({entryPoints:['src/renderer/operations-ui.js'],bundle:true,write:false,globalName:'operations'});
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.route('http://127.0.0.1/**',route=>route.fulfill({contentType:'text/css',body:''}));
  await page.route('http://127.0.0.1/',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><head><meta charset="utf-8"><base href="http://127.0.0.1/"></head><body><button id="opener">관리</button></body></html>'}));
  await page.goto('http://127.0.0.1/');
  for(const name of ['desktop','operations']) await page.addStyleTag({path:'src/renderer/'+name+'.css'});
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.evaluate(({mode,options})=>{
    window.model={settings:{sharedCredentialBindings:{}},sessions:[],sharedSources:[],credentials:[
      {id:'a',name:'백업 계정',username:'svc',authType:'key',privateKeyPath:'mock.key',updatedAt:'v1',hasPassphrase:true},
      {id:'b',name:'조회 계정',username:'reader',authType:'password',updatedAt:'v3'}]};
    if(mode==='bulk'||mode==='workspaces')model.sessions=Array.from({length:options.count||2},(_,i)=>({id:'s'+i,name:'같은 이름',host:'192.0.2.'+(i+1),folder:'서울 '+(i+1),protocol:'ssh',port:22,username:i?'ops':'svc',updatedAt:'t'+i}));
    if(mode==='workspaces') {
      model.settings.layout={selectedWorkspaceId:'a',workspaces:[
        {id:'a',name:'야간 점검',workspace:{sessionIds:options.ids||model.sessions.map(s=>s.id),activeIndex:0,split:true,splitDirection:'rows'}},
        {id:'b',name:'월말',workspace:{sessionIds:['s1'],activeIndex:0,split:false}}]};
      window.capture={sessionIds:options.tabs||['s1'],activeIndex:0,split:false};
    }
    window.events=[];window.reads=0;window.messages=[];
    window.remote=structuredClone(model);
    window.api={
      async bootstrap(){
        if(++window.reads===options.failedRead)throw new Error('read private/location');
        return structuredClone(remote);
      },
      async readLayout(){return (await api.bootstrap()).settings.layout;},
      async saveLayout(next){
        events.push(['layout',structuredClone(next)]);
        if(options.writeFailure&&events.length===1)throw new Error(options.writeFailure);
        if(window.waitWrite)await new Promise(r=>window.releaseWrite=r);
        remote.settings.layout={...remote.settings.layout,...structuredClone(next)};return structuredClone(remote.settings.layout);
      },
      async planSessionUpdates(input){
        if(window.failPlan)throw new Error(window.failPlan);
        if(window.waitPlan)await new Promise(r=>window.releasePlan=r);
        const sessions=remote.sessions.filter(s=>input.ids.includes(s.id));
        if(sessions.length!==input.ids.length)throw new Error('ERR_NOT_FOUND');
        if(input.patch.credentialId&&!remote.credentials.some(item=>item.id===input.patch.credentialId))throw new Error('ERR_CREDENTIAL_CHANGED');
        return structuredClone({...input,sessions,credentials:remote.credentials,revision:JSON.stringify([sessions,remote.credentials,input.patch])});
      },
      async updateSessions(input){
        events.push(['bulk',input]);
        if(options.writeFailure&&events.length===1)throw new Error(options.writeFailure);
        if(window.waitWrite)await new Promise(r=>window.releaseWrite=r);
        for(const row of remote.sessions)if(input.ids.includes(row.id))Object.assign(row,input.patch);
        return remote.sessions;
      },
      async chooseKey(){return 'chosen.key';},
      async saveCredential(value){
        const {passphrase,...data}=value;
        events.push(['save',data,passphrase==='new sample']);
        if(events.length===1&&options.saveFailure)throw new Error('EACCES: private/location '+passphrase);
        const saved={...data,id:data.id||'c',updatedAt:'v2',hasPassphrase:!!passphrase};
        remote.credentials=remote.credentials.filter(row=>row.id!==saved.id).concat(saved);return saved;
      },
      async planCredentialDeletion(id){return {id,name:'백업 계정',updatedAt:options.moved?'v2':'v1',revision:'approved',
        sessionCount:1,sessionNames:['장비 A'],sharedCount:1,sharedNames:['공유 B'],templateCount:1,templateNames:['야간 작업']};},
      async deleteCredential(id,opts){events.push(['delete',id,opts]);remote.credentials=remote.credentials.filter(row=>row.id!==id);return true;}
    };
    window.ui=operations.installOperationsUI({state:model,api,
      captureWorkspace:()=>structuredClone(window.capture),restoreWorkspace:async workspace=>{
        events.push(['restore',workspace]);
        if(options.restoreFailure)throw new Error('EACCES: private/location');
      },toast:text=>messages.push(text),refreshData:async()=>api.bootstrap()});
    document.querySelector('#opener').focus();
    if(mode==='credentials') ui.openCredentials();
    if(mode==='workspaces') ui.openWorkspaces();
    if(mode==='bulk') ui.openBulk(model.sessions.map(s=>s.id));
  },{mode,options});
  const dialog=page.locator('dialog.operations-modal:not(.operations-confirm)[open]');
  const confirmation=page.locator('#operations-confirm-dialog[open]');
  const ready=()=>page.waitForFunction(()=>!document.querySelector('dialog[open][aria-busy="true"]'));
  const action=name=>dialog.locator('[data-action="'+name+'"]').last().click();
  const pick=name=>dialog.locator('[name="'+name+'"]');
  const error=()=>dialog.locator('.operations-error').textContent();
  const result=()=>page.evaluate(()=>({events,messages,reads,focus:document.activeElement.name||document.activeElement.dataset.action}));
  const answer=async yes=>{assert.ok(await confirmation.count(),'expected a confirmation');await confirmation.locator('[data-action="'+(yes?'confirm':'cancel')+'"]').click();await ready();};
  await ready();
  return {page,dialog,confirmation,ready,action,pick,error,result,answer};
}

for(const leave of ['select','credential-new','credential-refresh','close','escape']) {
  test('credentials: cancelling '+leave+' preserves the selected account and its unsaved draft',async t=>{
    const {page,pick,action,confirmation,answer,result}=await operations(t);
    await pick('username').fill('changed');await pick('passphrase').fill('new sample');
    await action('credential-toggle-passphrase');
    const change=()=>leave==='select'?pick('credentialList').selectOption('b'):leave==='escape'?page.keyboard.press('Escape'):action(leave);
    await change();
    assert.equal(await confirmation.count(),1);
    assert.doesNotMatch(await confirmation.textContent(),/new sample/);
    assert.equal((await result()).focus,'cancel');
    await answer(false);
    assert.equal(await pick('credentialList').inputValue(),'a');
    assert.equal(await pick('username').inputValue(),'changed');
    assert.equal(await pick('passphrase').inputValue(),'new sample');
    assert.equal(await pick('passphrase').getAttribute('type'),'password');
    assert.equal((await result()).reads,1);
    await change();await answer(true);
    assert.equal(await page.locator('#credentials-dialog [name=passphrase]').inputValue(),'');
    if(leave==='select')assert.equal(await pick('username').inputValue(),'reader');
    else if(leave==='credential-new')assert.equal(await pick('name').inputValue(),'');
    else if(leave==='credential-refresh')assert.equal((await result()).reads,2);
    else assert.equal(await page.locator('dialog[open]').count(),0);
    assert.deepEqual((await result()).events,[]);
  });
}

test('credentials: write failure conceals the secret but a retry still sends the intended value once',async t=>{
  const {page,pick,action,ready,error,result}=await operations(t,'credentials',{saveFailure:true});
  await pick('passphrase').fill('new sample');await action('credential-toggle-passphrase');
  await action('credential-save');await ready();
  assert.equal(await pick('passphrase').inputValue(),'new sample');
  assert.equal(await pick('passphrase').getAttribute('type'),'password');
  assert.doesNotMatch(await error(),/private|location|new sample/);assert.match(await error(),/권한/);
  await action('credential-save');await ready();
  assert.deepEqual((await result()).events.map(([,data,pp])=>[data.expectedUpdatedAt,pp]),[['v1',true],['v1',true]]);
  assert.equal(await pick('passphrase').inputValue(),'');
  assert.equal(await page.evaluate(()=>model.credentials.find(c=>c.id==='a').updatedAt),'v2');
  assert.equal(await page.evaluate(()=>JSON.stringify(model).includes('new sample')),false);
});

test('credentials: committed save with read failure offers a read-only retry',async t=>{
  const {pick,action,ready,error,result}=await operations(t,'credentials',{failedRead:2});
  await action('credential-new');await pick('name').fill('새 계정 이름');
  await action('credential-save');await ready();
  assert.match(await error(),/저장.*목록/);assert.doesNotMatch(await error(),/private/);
  assert.equal(await pick('name').inputValue(),'새 계정 이름');
  assert.equal((await result()).focus,'credential-refresh');
  await action('credential-refresh');await ready();
  assert.equal((await result()).events.length,1);assert.equal(await pick('credentialList').inputValue(),'c');
});

test('credentials: initial read failure does not leave an editable empty form or an indefinite loading notice',async t=>{
  const {dialog,pick,error,result,ready,action}=await operations(t,'credentials',{failedRead:1});
  assert.doesNotMatch(await error(),/private/);assert.match(await error(),/새로고침/);
  assert.doesNotMatch(await dialog.locator('.operations-status').textContent(),/불러오는 중/);
  assert.equal(await pick('name').isDisabled(),true);assert.equal((await result()).focus,'credential-refresh');
  await action('credential-refresh');await ready();assert.equal(await pick('credentialList').inputValue(),'a');
});

test('credentials: deletion explains the current usage including templates and carries the preview revision',async t=>{
  const {pick,action,confirmation,answer,result}=await operations(t);
  await pick('username').fill('draft');await action('credential-delete');
  const text=await confirmation.textContent();for(const name of ['장비 A','공유 B','야간 작업','저장하지 않은'])assert.ok(text.includes(name));
  await answer(false);assert.equal(await pick('username').inputValue(),'draft');
  await action('credential-delete');await answer(true);
  assert.deepEqual((await result()).events,[['delete','a',{detach:true,revision:'approved'}]]);
  assert.equal(await pick('credentialList').inputValue(),'b');
});

test('credentials: a changed account cannot be deleted using an old selection',async t=>{
  const {action,confirmation,ready,error,result}=await operations(t,'credentials',{moved:true});
  await action('credential-delete');assert.equal(await confirmation.count(),0);await ready();
  assert.match(await error(),/변경|새로고침/);assert.deepEqual((await result()).events,[]);
});

test('credentials: choosing a key counts as an edit and a missing key is actionable',async t=>{
  const {pick,action,ready,error,result,answer}=await operations(t);
  await action('credential-browse-key');await ready();await action('credential-new');await answer(false);
  assert.equal(await pick('privateKeyPath').inputValue(),'chosen.key');
  await pick('privateKeyPath').fill('  ');await action('credential-save');await ready();
  assert.match(await error(),/개인키/);assert.equal((await result()).focus,'privateKeyPath');
  assert.deepEqual((await result()).events,[]);
});

test('credentials: the preview names all affected groups before the scrollable details',async t=>{
  const {page,action,confirmation}=await operations(t);
  await page.setViewportSize({width:360,height:340});await action('credential-delete');
  const text=await confirmation.textContent();
  assert.ok(text.includes('세션 1개 · 공유 목록 1개 · 템플릿 1개'));
  assert.ok(text.indexOf('템플릿 1개')<text.indexOf('장비 A'));
});

test('credentials: unsaved and secret changes are visible without exposing the entered value',async t=>{
  const {dialog,pick,action,ready}=await operations(t);
  const status=()=>dialog.locator('.operations-status').textContent();
  const summary=()=>dialog.locator('.operations-metadata').textContent();
  assert.match(await summary(),/유지/);assert.doesNotMatch(await status(),/저장하지 않은/);
  await pick('passphrase').fill('new sample');assert.match(await status(),/저장하지 않은/);
  assert.match(await summary(),/변경/);assert.doesNotMatch(await summary(),/new sample/);
  await pick('clearPassphrase').check();assert.match(await summary(),/삭제/);
  await pick('clearPassphrase').uncheck();await pick('authType').selectOption('password');
  assert.match(await summary(),/유지/);assert.match(await summary(),/입력한.*저장되지/);
  await pick('authType').selectOption('key');await pick('passphrase').fill('');
  assert.doesNotMatch(await status(),/저장하지 않은/);
  await action('credential-browse-key');await ready();assert.match(await status(),/저장하지 않은/);
});

test('credentials: filtering and keyboard selection never change a draft or submit the form unintentionally',async t=>{
  const {dialog,pick,answer,ready,result}=await operations(t);
  const filter=pick('credentialFilter');assert.equal(await filter.count(),1);
  await pick('username').fill('새 이름');await filter.fill(' Reader  ');
  assert.equal(await pick('credentialList').locator('option').count(),1);
  assert.equal(await pick('username').inputValue(),'새 이름');
  assert.match(await dialog.locator('.operations-status').textContent(),/백업 계정/);
  await filter.press('Enter');await answer(false);assert.equal(await pick('username').inputValue(),'새 이름');
  await filter.fill('없는 계정');await filter.press('Enter');assert.equal((await result()).events.length,0);
  assert.match(await dialog.locator('.operations-status').textContent(),/검색 결과가 없습니다/);
  await filter.press('Escape');assert.equal(await filter.inputValue(),'');assert.equal(await pick('credentialList').inputValue(),'a');
  await filter.fill('조회');await filter.press('Enter');await answer(true);await ready();
  assert.equal(await pick('credentialList').inputValue(),'b');assert.equal(await pick('username').inputValue(),'reader');
  assert.deepEqual((await result()).events,[]);
});


async function bulkSettings(t,options={}) {
  const f=await operations(t,'bulk',options);
  const {pick,ready,action,dialog}=f;
  async function set(field,value){
    await pick('apply-'+field).check();
    const target=pick(field);
    if(await target.evaluate(e=>e.tagName==='SELECT'))await target.selectOption(value);
    else await target.fill(value);
  }
  const preview=async()=>{await action('bulk-preview');await ready();};
  const apply=async()=>{await action('bulk-apply');await ready();};
  return {...f,set,preview,apply,screen:dialog.locator('.operations-preview'),saveButton:dialog.locator('[data-action=bulk-apply]')};
}

test('bulk editor: preview identifies duplicate names, reveals remaining targets and focuses the summary',async t=>{
  const {page,set,preview,screen,apply,result,dialog,action}=await bulkSettings(t,{count:15});
  await page.setViewportSize({width:360,height:340});
  await set('port','2222');await preview();
  const text=await screen.textContent();
  assert.match(text,/192\.0\.2\.1:22/);assert.match(text,/서울 1/);
  assert.equal(await screen.locator('.operations-preview-session').count(),12);
  assert.ok(await screen.evaluate(el=>{const top=el.getBoundingClientRect().top,b=el.closest('.modal-body').getBoundingClientRect();return el.contains(document.activeElement)&&top>=b.top-2&&top<b.bottom-24;}));
  await action('bulk-more');
  assert.equal(await screen.locator('.operations-preview-session').count(),15);
  await apply();assert.equal(await dialog.count(),0);
  const {events}=await result();assert.equal(events.length,1);assert.ok(events[0][1].revision);
});
for(const change of ['host','credential','ignoredField','accountOnly']) {
  test('bulk editor: fresh approval after '+change,async t=>{
    const {page,set,preview,apply,screen,error,result,pick}=await bulkSettings(t);
    await set('fontSize','14');await set('port','22');
    if(change==='credential'||change==='accountOnly')await set('credentialId','a');
    await preview();
    await page.evaluate(change=>{
      if(change==='host')Object.assign(remote.sessions[0],{host:'192.0.2.77',updatedAt:'t3'});
      if(change==='credential')remote.credentials[0].name='교체한 계정';
      if(change==='accountOnly')remote.credentials[0].updatedAt='v2';
      if(change==='ignoredField')Object.assign(remote.sessions[1],{port:23,updatedAt:'t4'});
    },change);
    await apply();assert.deepEqual((await result()).events,[]);
    assert.match((await error())+await screen.textContent(),/미리보기 이후/);
    if(change==='credential'){
      assert.match(await screen.textContent(),/교체한 계정/);
      assert.match(await pick('credentialId').locator('option:checked').textContent(),/교체한 계정/);
    }
    if(change==='host')assert.match(await screen.textContent(),/192\.0\.2\.77/);
    if(change==='ignoredField')assert.match(await screen.textContent(),/23 → 22/);
    await apply();const {events}=await result();assert.equal(events.length,1);
    assert.ok(events[0][1].revision);assert.equal(events[0][1].patch.port,22);
  });
}

test('bulk editor: failed replacement preview disarms an older approval and keeps the draft',async t=>{
  const {page,set,preview,saveButton,pick,error,screen}=await bulkSettings(t);
  await set('fontSize','14');await preview();
  await page.evaluate(()=>window.failPlan='private/location');await preview();
  assert.ok(await saveButton.isDisabled());assert.ok(!await screen.isVisible());
  assert.match(await error(),/미리보기/);assert.doesNotMatch(await error(),/private/);
  assert.equal(await pick('fontSize').inputValue(),'14');
});

test('bulk editor: removing a selected account invalidates the approval and keeps other changes', async t=>{
  const {page,set,preview,apply,error,saveButton,pick,result}=await bulkSettings(t);
  await set('fontSize','14');await set('credentialId','a');await preview();
  await page.evaluate(()=>remote.credentials.shift());await apply();
  assert.ok(await saveButton.isDisabled());assert.match(await error(),/계정/);assert.equal(await pick('fontSize').inputValue(),'14');
  await pick('credentialId').selectOption('b');await preview();await apply();
  const {events}=await result();assert.equal(events.length,1);assert.equal(events[0][1].patch.credentialId,'b');
});

for(const [status,expected] of [['ERR_STALE_PLAN',/변경/],['ERR_BULK_SPACE',/공간/],['ERR_BULK_ACCESS',/권한/],['EIO private/location',/저장/]]){
  test('bulk editor: '+status+' never leaves a live approval',async t=>{
    const {set,preview,apply,error,saveButton,pick}=await bulkSettings(t,{writeFailure:status});
    await set('port','2200');await preview();await apply();
    assert.ok(await saveButton.isDisabled());assert.match(await error(),expected);assert.doesNotMatch(await error(),/private|ERR_/);
    assert.equal(await pick('port').inputValue(),'2200');
  });
}

test('bulk editor: loading and saved-list retries have distinct outcomes and never submit twice',async t=>{
  const {page,action,ready,dialog,error,pick,result}=await bulkSettings(t,{failedRead:1});
  assert.doesNotMatch(await error(),/private|location/);assert.match(await error(),/불러/);
  await action('bulk-refresh');await ready();assert.ok(await pick('apply-port').isEnabled());
  await page.evaluate(()=>window.reads=0);
  await pick('apply-port').check();await pick('port').fill('2200');
  await action('bulk-preview');await ready();await action('bulk-apply');await ready();
  assert.match(await error(),/저장.*목록/);assert.doesNotMatch(await error(),/private/);
  assert.ok(await pick('apply-port').isDisabled());await action('bulk-refresh');await ready();
  assert.equal((await result()).events.length,1);assert.equal(await dialog.count(),0);
});

test('bulk editor: reject implicit username clearing, allow explicit deletion with a visible preview',async t=>{
  const {pick,preview,screen,saveButton,error,action,apply,result}=await bulkSettings(t);
  await pick('apply-username').check();await preview();assert.ok(await saveButton.isDisabled());
  assert.match(await error(),/사용자 이름/);await action('bulk-clear-username');await preview();
  assert.match(await screen.textContent(),/지움/);await apply();assert.equal((await result()).events[0][1].patch.username,'');
});

test('bulk editor: keep a draft on Escape and prevent dismissal or duplicate writes while applying',async t=>{
  const {page,dialog,set,pick,preview,action,answer,ready,result}=await bulkSettings(t);
  await set('fontSize','18');await page.keyboard.press('Escape');await answer(false);
  assert.equal(await pick('fontSize').inputValue(),'18');await preview();
  await page.evaluate(()=>window.waitWrite=true);await action('bulk-apply');await page.keyboard.press('Escape');
  await page.evaluate(()=>document.querySelector('[data-action=bulk-apply]').click());
  assert.equal(await dialog.count(),1);assert.equal((await result()).events.length,1);
  await page.evaluate(()=>window.releaseWrite());await ready();assert.equal(await dialog.count(),0);
});

test('bulk editor: each selected device is reachable before editing, including unchanged devices',async t=>{
  const {dialog,page,action,pick}=await bulkSettings(t,{count:25});
  await page.setViewportSize({width:320,height:320});
  const list=dialog.locator('.operations-selection');
  await list.locator('summary').click({timeout:1800});
  await action('selection-more');await action('selection-more');
  assert.equal(await list.locator('li').count(),25);
  assert.match(await list.textContent(),/192\.0\.2\.25/);
  assert.equal(await list.locator('li').last().evaluate(el=>el===document.activeElement),true);
  await list.locator('summary').click();await pick('apply-port').check();
});

test('bulk editor: feedback stays clear of a reapproval, even on a short screen',async t=>{
  const {page,dialog,set,preview,apply,screen}=await bulkSettings(t,{count:15});
  await page.setViewportSize({width:320,height:320});
  await set('port','2222');await preview();
  await page.evaluate(()=>remote.sessions[0].host='192.0.2.77');await apply();
  assert.equal(((await dialog.innerText()).match(/미리보기 이후/g)||[]).length,1);
  const geometry=await screen.evaluate(el=>{
    const box=el.querySelector('h3').getBoundingClientRect(),d=el.closest('dialog');
    return [box.top,box.bottom,d.querySelector('.operations-error').getBoundingClientRect().bottom,d.querySelector('.modal-footer').getBoundingClientRect().top];
  });
  assert.ok(geometry[0]>=geometry[2]&&geometry[1]<geometry[3],JSON.stringify(geometry));
});

test('bulk editor: failed loads end the pending indicator and restore keyboard access',async t=>{
  const {dialog,result}=await bulkSettings(t,{failedRead:1});
  assert.doesNotMatch(await dialog.innerText(),/확인하는 중/);
  assert.equal((await result()).focus,'bulk-refresh');
});

for (const trigger of ['switch','refresh','escape','close','open','delete']) test('workspaces keep the unsaved name when cancelling '+trigger,async t=>{
  const {page,dialog,confirmation,pick,action,result,answer}=await operations(t,'workspaces');
  assert.equal(await dialog.locator('.operations-workspace-summary').textContent(), '탭 2개 · 위아래 분할');
  const list=pick('workspaceList'),name=pick('workspaceName');
  await name.fill('야간 작업 초안');
  if(trigger==='switch')await list.selectOption('b');
  else if(trigger==='escape')await page.keyboard.press('Escape');
  else await action(trigger==='close'?'close':'workspace-'+trigger);
  assert.equal(await confirmation.count(),1);
  assert.match(await confirmation.textContent(),/이름.*저장하지|저장하지 않은 이름/);
  await answer(false);
  assert.equal(await dialog.count(),1);
  assert.equal(await name.inputValue(),'야간 작업 초안');
  assert.equal(await list.inputValue(),'a');
  assert.deepEqual((await result()).events,[]);
  await list.selectOption('b');await answer(true);
  assert.equal(await name.inputValue(),'월말');
  assert.equal(await list.inputValue(),'b');
});

test('workspaces show ordered repeated targets including the last and ask before skipping missing sessions',async t=>{
  const ids=['s1','gone-private',...Array.from({length:15},(_,i)=>'s'+i)];
  const {dialog,action,confirmation,answer,result}=await operations(t,'workspaces',{ids,count:15});
  assert.equal((await result()).focus,'workspaceList');
  const rows=dialog.locator('.operations-workspace-details li');
  assert.equal(await rows.count(),ids.length);
  assert.match(await rows.nth(0).textContent(),/서울 2.*192\.0\.2\.2:22/);
  assert.equal(await rows.nth(0).getAttribute('aria-current'),'true');
  assert.match(await rows.nth(1).textContent(),/없는 세션|삭제된 세션/);
  assert.doesNotMatch(await dialog.textContent(),/gone-private/);
  assert.match(await rows.last().textContent(),/192\.0\.2\.15:22/);
  await action('workspace-open');
  assert.match(await confirmation.textContent(),/1개.*제외/);
  await answer(false);assert.deepEqual((await result()).events,[]);
  await action('workspace-open');await answer(true);
  const rowsOut=(await result()).events;
  assert.equal(rowsOut.at(-1)[0],'restore');assert.deepEqual(rowsOut.at(-1)[1].sessionIds,ids);
  assert.equal(rowsOut.length,1,'opening the selected workspace does not require a write');
});

test('workspaces never start an empty restore and disable redundant rename',async t=>{
  const {dialog,pick}=await operations(t,'workspaces',{ids:['gone']});
  assert.equal(await dialog.locator('.operations-missing[aria-current]').count(),0);
  assert.ok(await dialog.locator('[data-action="workspace-open"]').isDisabled());
  assert.ok(await dialog.locator('[data-action="workspace-rename"]').isDisabled());
  await pick('workspaceName').fill('이름만 바꿀 수 있음');
  assert.ok(await dialog.locator('[data-action="workspace-rename"]').isEnabled());
});

test('workspaces report load failure and focus retry without leaking paths',async t=>{
  const {dialog,action,pick,result,ready,error}=await operations(t,'workspaces',{failedRead:1});
  assert.doesNotMatch(await dialog.textContent(),/불러오는 중|private/);
  assert.match(await error(),/새로고침/);assert.equal((await result()).focus,'workspace-refresh');
  await action('workspace-refresh');await ready();assert.equal(await pick('workspaceList').inputValue(),'a');
});

test('workspaces explain save failures and preserve the draft through a retry',async t=>{
  const {action,pick,result,ready,error}=await operations(t,'workspaces',{writeFailure:'EACCES: private/location'});
  await pick('workspaceName').fill('유지');await action('workspace-rename');await ready();
  assert.doesNotMatch(await error(),/private|EACCES/);assert.match(await error(),/권한/);
  assert.equal(await pick('workspaceName').inputValue(),'유지');
  await action('workspace-rename');await ready();assert.equal(await error(),'');
  assert.equal((await result()).events[1][1].workspaces[0].name,'유지');
});

test('workspaces switch the selected ID without rewriting the collection or leaking a restore failure',async t=>{
  const {action,pick,result,ready,error}=await operations(t,'workspaces',{restoreFailure:true});
  await pick('workspaceList').selectOption('b');await action('workspace-open');await ready();
  assert.match(await error(),/열지 못|복원하지 못/);assert.doesNotMatch(await error(),/private|EACCES/);
  const events=(await result()).events;
  assert.deepEqual(events.map(e=>e[0]),['layout','restore']);
  assert.equal(events[0][1].selectedWorkspaceId,'b');assert.ok(!Object.hasOwn(events[0][1],'workspaces'));
  assert.equal(await pick('workspaceList').inputValue(),'b');
});

test('workspaces require the same sessions between preview and start',async t=>{
  const {page,action,result,ready,error}=await operations(t,'workspaces');
  await page.evaluate(()=>{model.sessions[1].host='changed.example';});
  await action('workspace-open');await ready();
  assert.match(await error(),/변경|바뀌/);assert.deepEqual((await result()).events,[]);
});

test('workspaces check session changes while selecting the workspace on disk',async t=>{
  const {page,action,pick,result,ready,error}=await operations(t,'workspaces');
  await pick('workspaceList').selectOption('b');
  await page.evaluate(()=>{window.waitWrite=true;});await action('workspace-open');
  await page.waitForFunction(()=>!!window.releaseWrite);
  await page.evaluate(()=>{model.sessions[1].port=2222;window.releaseWrite();});await ready();
  assert.match(await error(),/변경|바뀌/);assert.equal((await result()).events.length,1);
});

test('workspaces confirm both the new name and tab count before overwriting and reject newer data',async t=>{
  const {page,pick,action,confirmation,result,answer,error}=await operations(t,'workspaces');
  await pick('workspaceName').fill('본사 점검');await action('workspace-update');
  const message=await confirmation.textContent();
  for(const value of ['야간 점검','본사 점검','탭 1개'])assert.ok(message.includes(value),value);
  await page.evaluate(()=>{remote.settings.layout.workspaces[0].name='변경됨';});
  await answer(true);assert.match(await error(),/변경/);assert.deepEqual((await result()).events,[]);
  assert.equal(await pick('workspaceName').inputValue(),'본사 점검');
});

test('workspaces add and duplicate keep the original layout and reject name conflicts with focus',async t=>{
  const {page,pick,action,result,error,ready}=await operations(t,'workspaces');
  const name=pick('workspaceName');
  await name.fill(' 월말 ');await action('workspace-add');await ready();
  assert.match(await error(),/같은 이름/);assert.equal((await result()).focus,'workspaceName');
  await name.fill('신규');await action('workspace-add');await ready();
  await action('workspace-duplicate');await ready();
  assert.equal(await name.inputValue(),'신규 복사');
  const entries=await page.evaluate(()=>remote.settings.layout.workspaces);
  assert.equal(entries.length,4);assert.deepEqual(entries[2].workspace,entries[3].workspace);
  assert.notEqual(entries[2].id,entries[3].id);assert.equal(entries[0].name,'야간 점검');
});

test('key replacement: account summary names removal and only promises retention for the same file', async t => {
  const {dialog,pick,action,ready}=await operations(t);
  const summary=()=>dialog.locator('.operations-metadata').textContent();
  await action('credential-browse-key');await ready();
  assert.match(await summary(), /경로.*삭제/);assert.doesNotMatch(await summary(),/유지/);
  await pick('privateKeyPath').fill('  mock.key  ');assert.match(await summary(),/유지/);
  await pick('privateKeyPath').fill('new.key');assert.match(await summary(),/경로.*삭제/);
  await pick('passphrase').fill('new sample');assert.match(await summary(),/암호 변경/);
  assert.doesNotMatch(await summary(),/new sample|삭제|유지/);
});
