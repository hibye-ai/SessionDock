'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { build } = require('esbuild');

async function editor(t, mode = 'keymap') {
  const bundle = await build({ entryPoints: ['src/renderer/advanced-terminal-ui.js'],
    bundle: true, write: false, globalName: 'advanced' });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3500);
  await page.setContent('<!DOCTYPE html><html lang="ko"><body></body></html>');
  await page.addStyleTag({ path:'src/renderer/desktop.css' });
  await page.addStyleTag({ path:'src/renderer/advanced-terminal.css' });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(mode => {
    window.model = { sessionsVersion:1, sessions:Array.from({length:203},(_,i)=>({id:'s'+i,name:'장비 '+i,updatedAt:'v1',
      keymap:i===1 ? [{key:'F2',text:'router'}] : null})),
      settings:{keymap:[{key:'Ctrl+F2',text:'global'}],sharedCredentialBindings:{}},
      sharedSources:[{id:'team',name:'장비 목록'}],credentials:[{id:'c',name:'접속용',updatedAt:'v1'}] };
    window.calls = []; window.notices = []; window.confirmations = []; window.reads = 0;
    window.save = async value => { calls.push(value); };
    window.api = {saveSession:x=>save(x),saveSettings:x=>save(x),bindSharedCredential:x=>save(x)};
    window.ui = advanced.installAdvancedTerminalUI({state:model,api,toast:x=>notices.push(x),
      refreshData:async()=>{ if(++window.reads===1 && window.failRefresh) throw new Error('bad/raw/path'); },
      message:async(title,text)=>{ confirmations.push([title,text]); return !!window.allow; },showError:e=>{throw e;} });
    if(mode==='keymap') ui.openKeymap(); else ui.openSharedCredential(model.sharedSources[0]);
  },mode);
  const dialog = page.locator('dialog[open]');
  const pick = name=>dialog.locator('[name="'+name+'"]');
  const submit = ()=>dialog.locator('[type=submit]').click();
  const result = ()=>page.evaluate(()=>({calls,notices,reads,confirmations,open:!!document.querySelector('dialog[open]'),
    error:document.querySelector('dialog[open] .form-error')?.textContent||'',focus:document.activeElement.name}));
  if(mode==='shared') await pick('credentialId').selectOption('c');
  return {page,dialog,pick,submit,result};
}

test('keymap: keep edits when declining a scope change or Escape, then switch only on approval',async t=>{
  const {page,pick,result}=await editor(t);
  await pick('text').fill('pending');
  await pick('scope').selectOption('s1');
  assert.equal(await pick('scope').inputValue(),'global');
  assert.equal(await pick('text').inputValue(),'pending');
  await page.keyboard.press('Escape');
  assert.equal((await result()).open,true);
  assert.equal((await result()).confirmations.length,2);
  await page.evaluate(()=>{window.allow=true;});
  await pick('scope').selectOption('s1');
  assert.equal(await pick('text').inputValue(),'router');
  assert.equal((await result()).focus,'scope');
  assert.deepEqual((await result()).calls,[]);
});

test('keymap: searching a refreshed catalog cannot silently turn a removed session into global mappings',async t=>{
  const {page,pick,submit,result}=await editor(t);
  await pick('scope').selectOption('s1');
  await pick('text').fill('private');
  await page.evaluate(()=>{model.sessions=model.sessions.filter(x=>x.id!=='s1');model.sessionsVersion++;});
  await pick('scopeSearch').fill('장비 15');
  await submit();
  assert.deepEqual((await result()).calls,[]);
  assert.match((await result()).error,/변경|삭제|찾을 수 없/);
  assert.equal(await pick('scope').inputValue(),'s1');
  assert.equal(await pick('text').inputValue(),'private');
});

for (const change of ['session','global','source','credential','binding']) {
  test('stale '+change+' cannot overwrite newer mappings or bindings',async t=>{
    const {page,pick,submit,result}=await editor(t,['session','global'].includes(change)?'keymap':'shared');
    if(change==='session')await pick('scope').selectOption('s1');
    await page.evaluate(change=>{
      if(change==='session')model.sessions[1].updatedAt='v2';
      if(change==='global')model.settings.keymap[0].text='newer';
      if(change==='source')model.sharedSources=[];
      if(change==='credential')model.credentials=[];
      if(change==='binding')model.settings.sharedCredentialBindings.team='another';
    },change);
    await submit();
    assert.deepEqual((await result()).calls,[]);
    assert.match((await result()).error,/변경|삭제|찾을 수 없/);
  });
}

for (const mode of ['keymap','shared']) {
  test(mode+': only refresh again after successful write and failed list update',async t=>{
    const {page,pick,submit,result,dialog}=await editor(t,mode);
    if(mode==='keymap')await pick('text').fill('edited');
    await page.evaluate(()=>{window.failRefresh=true;});
    await submit();
    const first=await result();
    assert.match(first.error,/저장.*목록/);
    assert.doesNotMatch(first.error,/raw/);
    assert.ok(await pick(mode==='keymap'?'text':'credentialId').isDisabled());
    assert.match(await dialog.locator('[type=submit]').innerText(),/새로고침/);
    await submit();
    const last=await result();
    assert.equal(last.reads,2); assert.equal(last.calls.length,1); assert.equal(last.open,false);
  });
  test(mode+': block duplicate submits, edits and Escape until the write settles',async t=>{
    const {page,pick,submit,result}=await editor(t,mode);
    await page.evaluate(()=>{window.save=x=>new Promise(resolve=>{calls.push(x);window.finish=resolve;});});
    await submit();
    await page.evaluate(()=>document.querySelector('dialog[open] form').requestSubmit());
    await page.keyboard.press('Escape');
    assert.equal((await result()).calls.length,1);
    assert.ok((await result()).open);
    assert.ok(await pick(mode==='keymap'?'scope':'credentialId').isDisabled());
    await page.evaluate(()=>finish());
    assert.equal((await result()).open,false);
  });
  test(mode+': do not expose file paths or clear a draft on storage failure',async t=>{
    const {page,pick,submit,result}=await editor(t,mode);
    await page.evaluate(()=>{window.save=async()=>{throw new Error('EACCES bad/raw/path');};});
    await submit();
    assert.match((await result()).error,/권한/);
    assert.doesNotMatch((await result()).error,/raw/);
    assert.equal(await pick(mode==='keymap'?'text':'credentialId').inputValue(),mode==='keymap'?'global':'c');
  });
}


test('keymap: wide text fields on small screens, one scroller, and no dead search below the session limit',async t=>{
  const {page,pick,dialog,submit}=await editor(t);
  await pick('key').fill('F3');
  await submit();
  for (const [width,height] of [[320,320],[400,450],[540,375],[640,360],[820,500],[1280,720]]) {
    await page.setViewportSize({width,height});
    const layout=await dialog.evaluate(d=>{
      const rect=q=>d.querySelector(q).getBoundingClientRect();
      const body=d.querySelector('.modal-body');
      return {outer:d.scrollHeight-d.clientHeight, width:d.scrollWidth-d.clientWidth, inner:body.scrollWidth-body.clientWidth,
        text:rect('[name=text]').width, bottom:rect('.modal-footer').bottom, error:rect('.form-error').top-rect('.modal-body').bottom};
    });
    assert.ok(layout.text>=200, JSON.stringify({width,layout}));
    assert.ok(layout.outer<=1&&layout.width<=1&&layout.inner<=1&&layout.bottom<=height&&layout.error>=-0.5, JSON.stringify(layout));
  }
  await page.evaluate(()=>{model.sessions=model.sessions.slice(0,3);model.sessionsVersion++;window.allow=true;});
  await page.keyboard.press('Escape');
  await page.evaluate(()=>ui.openKeymap());
  assert.equal(await pick('scopeSearch').isVisible(),false);
  assert.equal(await pick('scope').evaluate(s=>s.options.length),4);
});

test('keymap: show the invalid field and clear its error after correction or deletion',async t=>{
  const {page,pick,submit,result,dialog}=await editor(t);
  await dialog.getByText('키 매핑 추가').click();
  assert.ok(await pick('key').last().evaluate(x=>x===document.activeElement));
  await pick('key').last().fill('control+f2');
  await submit();
  assert.equal((await result()).focus,'key');
  assert.equal(await pick('key').last().getAttribute('aria-invalid'),'true');
  assert.ok(await pick('key').last().evaluate(x=>document.getElementById(x.getAttribute('aria-errormessage'))?.textContent.includes('중복')));
  await pick('key').last().fill('F8');
  assert.equal((await result()).error,'');
  assert.equal(await pick('key').last().getAttribute('aria-invalid'),null);
  await pick('text').last().fill('\\z');
  await submit();
  assert.equal((await result()).focus,'text');
  await dialog.getByText('삭제',{exact:true}).last().click();
  assert.equal((await result()).error,'');
  assert.equal((await result()).focus,'key');
  await dialog.getByText('삭제',{exact:true}).click();
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),'키 매핑 추가');
});

test('keymap: inheriting once more needs approval before clearing saved or edited overrides',async t=>{
  const {page,pick,submit,result}=await editor(t);
  await pick('scope').selectOption('s1');
  await pick('text').fill('new');
  await pick('inherit').check();
  await submit();
  const first=await result();
  assert.equal(first.calls.length,0);assert.equal(first.reads,0);
  assert.equal(first.confirmations.length,1);assert.ok(first.open);
  assert.match(first.confirmations[0].join(' '),/장비 1/);
  await pick('inherit').uncheck();
  assert.equal(await pick('text').inputValue(),'new');
  await pick('inherit').check();
  await page.evaluate(()=>{window.allow=true;});
  await submit();
  assert.deepEqual((await result()).calls,[{id:'s1',expectedUpdatedAt:'v1',keymap:null}]);
});

test('keymap: retain existing multiline content and encode pasted line breaks in a new mapping',async t=>{
  const {page,pick,submit,result,dialog}=await editor(t);
  await page.evaluate(()=>{model.sessions[1].keymap[0].text='one\r\ntwo\n';});
  await pick('scope').selectOption('s1');
  assert.equal(await pick('text').inputValue(),'one\\r\\ntwo\\n');
  await dialog.getByText('키 매핑 추가').click();
  await pick('key').last().fill('f7');
  await pick('text').last().evaluate(input=>{
    const data=new DataTransfer(); data.setData('text/plain','one\ntwo\r');
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
  });
  assert.equal(await pick('text').last().inputValue(),'one\\ntwo\\r');
  await submit();
  assert.deepEqual((await result()).calls[0].keymap.map(x=>x.text),['one\r\ntwo\n','one\\ntwo\\r']);
});
