'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { build } = require('esbuild');
const { AutomationService } = require('../../src/lib/automation-service.cjs');

async function editor(t, steps) {
  const bundle = await build({ entryPoints: ['src/renderer/advanced-terminal-ui.js'],
    bundle: true, write: false, globalName: 'advanced' });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.addStyleTag({ content: '.hidden { display: none }' });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(steps => {
    const tab = { id: 'demo', name: '테스트', status: 'connected', host:'192.0.2.1', port:2022, authenticationPrompt:{sensitive:false} };
    const state = { active: tab.id, connections: new Map([[tab.id, tab]]) };
    window.first=tab;window.model=state;window.reviews=[];window.approval=()=>true;
    state.connections.set('other',{...tab,id:'other',name:'다른 장비',host:'192.0.2.2'});
    window.file = JSON.stringify({ version: 1, name: '조회', steps });
    window.runs = [];
    const api = {
      openAutomationFlow: async () => JSON.parse(window.file),
      saveAutomationFlow: async flow => { window.file = JSON.stringify({ version: 1, ...flow }); return true; },
      startAutomation: async request => { window.runs.push(request); return 'job'; }
    };
    window.editorApi = api;
    window.notices = [];
    window.ui = advanced.installAdvancedTerminalUI({ state, api, toast(message) { notices.push(message); },
      message: async (title,text) => { reviews.push({title,text}); return approval(); }, showError: error => { throw error; } });
    ui.openAutomation();
  }, steps);
  const dialog = page.locator('#automation-dialog');
  const click = name => dialog.getByRole('button', { name, exact: true }).click();
  await click('불러오기…');
  return { page, click, row: index => dialog.locator('.automation-step').nth(index),
    savedSteps: () => page.evaluate(() => JSON.parse(window.file).steps) };
}

// Exercise the actual compiler, regex worker, wait/response ordering and terminal input.
async function replay(request) {
  const sent = [];
  const done = Promise.withResolvers();
  const service = new AutomationService({
    getConnectionInfo: () => ({ status: 'connected', sessionId: 'fixture' }),
    input(id, text) {
      sent.push(text);
      service.onData({ id, data: sent.length === 1 ? 'status\r\nONLINE\r\n' : 'Done: version.#Ready' });
    },
    emit: event => { if (event.status !== 'running') done.resolve(event); }
  });
  try {
    service.start(request);
    assert.equal((await done.promise).status, 'completed');
    assert.deepEqual(sent, ['show status\r', 'show version\r']);
  } finally { await service.close(); }
}

test('automation: imported regex, literal and plain edits reach execution before and after JSON reload', async t => {
  const original = [
    { type: 'sendLine', text: 'show status' },
    { type: 'expectSend', pattern: { regex: 'offline$', flags: 'im' }, text: 'show clock',
      token: 'state', sendLine: true, waitFor: { literal: 'Done:' }, timeoutMs: 8000 },
    { type: 'capture', pattern: { literal: 'old' }, includeMatch: true, token: 'data', timeoutMs: 2000 },
    { type: 'waitFor', pattern: 'End', timeoutMs: 2000 },
    { type: 'sleep', durationMs: 3500 }
  ];
  const { page, click, row, savedSteps } = await editor(t, original);
  const field = (index, name) => row(index).locator('[name=' + name + ']');
  assert.equal(await field(1, 'pattern').inputValue(), 'offline$');
  assert.match(await row(1).innerText(), /정규식.*im/);
  assert.equal(await field(2, 'pattern').inputValue(), 'old');
  assert.equal(await field(4, 'timeout').inputValue(), '3.5');
  await click('저장…');
  assert.deepEqual(await savedSteps(), original);
  await field(1, 'pattern').fill('^online$');
  await field(1, 'text').fill('show version');
  await field(1, 'timeout').fill('5');
  await field(2, 'pattern').fill('.#');
  await field(3, 'pattern').fill('Ready');
  await field(4, 'timeout').fill('0.025');
  const edited = [original[0],
    { ...original[1], pattern: { regex: '^online$', flags: 'im' }, text: 'show version', timeoutMs: 5000 },
    { ...original[2], pattern: { literal: '.#' } },
    { ...original[3], pattern: 'Ready' }, { type: 'sleep', durationMs: 25 }];
  await click('현재 탭에서 실행');
  await page.evaluate(() => ui.openAutomation());
  await click('저장…');
  assert.deepEqual(await savedSteps(), edited);
  await field(1, 'text').fill('show interfaces');
  await click('불러오기…');
  assert.equal(await field(1, 'text').inputValue(), 'show version');
  await click('현재 탭에서 실행');
  const requests = await page.evaluate(() => runs);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(request.steps, edited);
    await replay(request);
  }
});

test('automation: imported send shows editable raw text and never appends Enter', async t => {
  const steps=[{type:'send',text:'old\r\nraw',waitFor:{literal:'ok'},timeoutMs:1000}];
  const { page, click, row, savedSteps } = await editor(t, steps);
  const field=row(0).locator('[name=text]');
  assert.equal(await field.isVisible(),true);
  assert.match(await row(0).locator('[name=type] option:checked').innerText(),/Enter 없음/);
  await field.fill('new\ntext');
  await click('저장…');
  const edited=[{...steps[0],text:'new\r\ntext'}];
  assert.deepEqual(await savedSteps(),edited);
  await click('현재 탭에서 실행');
  const [request]=await page.evaluate(()=>runs);
  assert.deepEqual(request.steps,edited);
  const sent=[],done=Promise.withResolvers();
  const service=new AutomationService({
    getConnectionInfo:()=>({status:'connected',sessionId:'fixture'}),
    input(id,text){sent.push(text);service.onData({id,data:'ok'});},
    emit:event=>{if(event.status!=='running')done.resolve(event);}
  });
  try{
    service.start(request);
    assert.equal((await done.promise).status,'completed');
    assert.deepEqual(sent,['new\r\ntext']);
  }finally{await service.close();}
});

test('automation: untouched options and branches survive; switching types drops obsolete fields', async t => {
  const steps = [
    { type: 'expectSend', pattern: { literal: 'Ready?' }, text: 'show clock\r', sendLine: false, timeoutMs: 0 },
    { type: 'waitFor', pattern: { regex: 'device\\s+#' }, token: 'prompt' },
    { type: 'if', token: 'prompt', pattern: { literal: '#' }, then: [{ type: 'sendLine', text: 'show version' }] },
    { type: 'respond', cases: [{ pattern: 'Ready', text: 'show version' }], timeoutMs: 1250 },
    { type: 'sleep', durationMs: 0 }
  ];
  const { click, row, savedSteps } = await editor(t, steps);
  assert.equal(await row(0).locator('[name=text]').inputValue(), 'show clock\n');
  assert.equal(await row(0).locator('[name=timeout]').inputValue(), '0');
  assert.equal(await row(1).locator('[name=timeout]').inputValue(), '30');
  assert.equal(await row(2).locator('[name=timeout]').isVisible(), false);
  await click('저장…');
  assert.deepEqual(await savedSteps(), steps);
  await row(0).locator('[name=text]').fill('show version');
  await row(0).locator('[name=timeout]').fill('1.125');
  await row(1).locator('[name=type]').selectOption('sleep');
  await row(1).locator('[name=timeout]').fill('0.5');
  await click('저장…');
  assert.deepEqual(await savedSteps(), [{ ...steps[0], text: 'show version', timeoutMs: 1125 },
    { type: 'sleep', durationMs: 500 }, ...steps.slice(2)]);
});
test('automation: editing imported multiline delimiters and replies preserves CRLF and terminal CR', async t => {
  const steps = [
    { type: 'sendLine', text: 'show status' },
    { type: 'expectSend', pattern: { literal: 'status\r\noffline\r' },
      text: 'show clock\r', sendLine: false, timeoutMs: 2000 }
  ];
  const { page, click, row, savedSteps } = await editor(t, steps);
  await row(1).locator('[name=pattern]').fill('status\nONLINE\n');
  await row(1).locator('[name=text]').fill('show version\n');
  await click('저장…');
  assert.deepEqual(await savedSteps(), [steps[0], { ...steps[1],
    pattern: { literal: 'status\r\nONLINE\r' }, text: 'show version\r' }]);
  await click('불러오기…');
  await click('현재 탭에서 실행');
  await replay(await page.evaluate(() => runs[0]));
});

test('safety: cancelled saves and malformed imports leave the automation draft intact',async t=>{
  const {page,click,row}=await editor(t,[{type:'sendLine',text:'draft'}]);
  await page.evaluate(()=>{
    editorApi.saveAutomationFlow=async()=>null;
    editorApi.openAutomationFlow=async()=>({name:'bad',steps:[{type:'send',text:'replacement'},null]});
  });
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await click('저장…');await click('불러오기…');
  assert.match(await page.textContent('#automation-dialog .form-error'),/단계/);
  assert.deepEqual(errors,[]);
  assert.deepEqual(await page.evaluate(()=>notices),[]);
  assert.equal(await row(0).locator('[name=text]').inputValue(),'draft');
  assert.equal(await page.inputValue('#automation-dialog [name=name]'),'조회');
});

const deviceSteps = [{ type:'sendLine', text:'show clock' }];
for (const stage of ['open', 'approval', 'reconnect', 'address', 'auth']) {
  test('automation target stays bound to the reviewed tab during '+stage,async t=>{
    const {page, click}=await editor(t,deviceSteps);
    await page.evaluate(stage=>{
      if(stage==='open') model.active='other';
      else if(stage==='reconnect') model.connections.set('demo',{...first});
      else approval=()=>{
        if(stage==='approval')model.active='other';
        if(stage==='address')first.host='192.0.2.7';
        if(stage==='auth')first.authenticationPrompt.sensitive=true;
        return true;
      };
    },stage);
    await click('현재 탭에서 실행');
    assert.deepEqual(await page.evaluate(()=>runs),[]);
    assert.match(await page.locator('#automation-dialog .form-error').textContent(),/대상|연결|인증/);
    assert.equal(await page.locator('#automation-dialog').isVisible(),true);
  });
}

test('automation names the address, saved output and imported branches without echoing response text',async t=>{
  const {page,click}=await editor(t,[...deviceSteps,{type:'if',pattern:'ok',then:[{type:'send',text:'hiddenReply'}]}]);
  await page.evaluate(()=>{editorApi.chooseAutomationOutput=async()=>'/tmp/first.txt';approval=()=>false;});
  await click('저장 위치…');
  await click('현재 탭에서 실행');
  const preview=await page.evaluate(()=>reviews.at(-1).text);
  assert.match(preview,/192\.0\.2\.1:2022/);assert.match(preview,/first\.txt/);
  assert.match(preview,/분기/);assert.doesNotMatch(preview,/hiddenReply/);
  assert.equal(await page.evaluate(()=>runs.length),0);
});

test('a chosen output belongs to one tab and is cleared after dispatch',async t=>{
  const {page,click}=await editor(t,deviceSteps);
  await page.evaluate(()=>{editorApi.chooseAutomationOutput=async()=>'/tmp/first.txt';});
  await click('저장 위치…');await page.locator('#automation-dialog .modal-footer').getByText('닫기').click();
  await page.evaluate(()=>{model.active='other';ui.openAutomation()});
  const file=page.locator('#automation-dialog [name=outputFile]');
  assert.equal(await file.inputValue(),'');
  await click('저장 위치…');await click('현재 탭에서 실행');
  await page.evaluate(()=>ui.openAutomation());
  assert.equal(await file.inputValue(),'');
  assert.equal(await page.evaluate(()=>runs[0].outputFile),'/tmp/first.txt');
});

test('a script selection cannot follow an active tab change or send to the former tab',async t=>{
  const {page,click}=await editor(t,deviceSteps);
  await page.locator('#automation-dialog .modal-footer').getByText('닫기').click();
  const outcome=await page.evaluate(async()=>{
    editorApi.choosePythonScript=async()=>{model.active='other';return 'example.py';};
    editorApi.startPython=editorApi.startAutomation;
    try { await ui.openPython(); } catch(error) { return error.message; }
    return '';
  });
  assert.deepEqual(await page.evaluate(()=>runs),[]);assert.match(outcome,/대상|연결/);
});

test('cancel always refers to the job displayed when clicked, including a delayed jobs response',async t=>{
  const {page}=await editor(t,deviceSteps);
  const cancelled=await page.evaluate(async()=>{
    const sent=[];
    editorApi.automationJobs=async()=>{model.active='other';return [{connectionId:'other',jobId:'second'},{connectionId:'demo',jobId:'first'}];};
    editorApi.cancelAutomation=async id=>{sent.push(id);return true;};
    await ui.cancelActive();return sent;
  });
  assert.deepEqual(cancelled,['first']);
});

test('automation: a delayed completion must not clear another job or report the wrong tab as finished',async t=>{
  const {page}=await editor(t,deviceSteps);
  const observations=await page.evaluate(()=>{
    const notify=(connectionId,jobId,status)=>ui.onEvent({connectionId,jobId,status,step:1});
    const label=()=>document.querySelector('.automation-status').textContent;
    notify('demo','first','running');notify('demo','first','completed');
    notify('demo','next','running');const activeLabel=label();
    notify('other','second','completed');const otherLabel=label();
    notify('demo','first','completed');
    return {running:first.automationRunning,activeLabel,otherLabel,end:label(),last:notices.at(-1)};
  });
  assert.equal(observations.running,true);
  assert.match(observations.activeLabel,/실행 중/);assert.equal(observations.otherLabel,observations.activeLabel);
  assert.equal(observations.end,observations.activeLabel);assert.match(observations.last,/다른 장비/);
});

test('automation errors explain the failed step and do not leave working status behind',async t=>{
  const {page,click}=await editor(t,deviceSteps);
  await page.evaluate(()=>{
    editorApi.startAutomation=async request=>{
      runs.push(request);
      ui.onEvent({connectionId:'demo',status:'running',jobId:'fast'});
      ui.onEvent({connectionId:'demo',status:'error',jobId:'fast',step:2,code:'ERR_AUTOMATION_TIMEOUT'});
      return 'fast';
    };
  });
  await click('현재 탭에서 실행');await page.evaluate(()=>ui.openAutomation());
  assert.match(await page.textContent('.automation-status'),/2단계.*시간/);
  assert.match(await page.evaluate(()=>notices.at(-1)),/2단계.*시간/);
  assert.equal(await page.evaluate(()=>first.automationRunning),false);
});


async function styles(page) {
  for (const name of ['desktop','operations','advanced-terminal','batch','unslop-polish']) {
    await page.addStyleTag({path:'src/renderer/'+name+'.css'});
  }
}

test('automation editor: duplicate, move, delete and number steps without rewriting imported options',async t=>{
  const branch={type:'if',pattern:{literal:'OK'},then:[{type:'send',text:'go\r\n'}]};
  const reply={ type:'expectSend', pattern:{regex:'ready',flags:'im'}, text:'yes\r', token:'response',waitFor:'OK', sendLine:false };
  const {page,click,row,savedSteps}=await editor(t,[...deviceSteps,branch,reply]);
  const act=(i,action)=>row(i).getByRole('button',{name:action,exact:true});
  assert.equal(await act(0,'위로 이동').isDisabled(),true);
  assert.equal(await act(2,'아래로 이동').isDisabled(),true);
  await act(2,'위로 이동').click();await act(1,'복제').click();
  assert.equal(await page.locator('.automation-step').count(),4);
  await row(2).locator('[name=text]').fill('no');
  await row(2).locator('[name=sendLine]').check();
  await act(0,'삭제').click();await act(1,'아래로 이동').click();
  assert.equal(await row(0).getAttribute('aria-label'),'1단계');
  assert.equal(await row(2).getAttribute('aria-label'),'3단계');
  await click('저장…');
  assert.deepEqual(await savedSteps(),[reply,branch,{...reply,text:'no',sendLine:true}]);
});

test('automation editor: Enter option matches the actual terminal reply and survives re-opening',async t=>{
  const {page,row,click,savedSteps}=await editor(t,[{type:'sendLine',text:'show status'},{type:'expectSend',pattern:'ONLINE',text:'show version'}]);
  const field=row(1).locator('[name=sendLine]');
  assert.equal(await field.isChecked(),false);
  await field.check();await click('저장…');assert.equal((await savedSteps())[1].sendLine,true);
  await click('불러오기…');assert.equal(await field.isChecked(),true);
  await click('현재 탭에서 실행');await replay(await page.evaluate(()=>runs[0]));
});

test('automation editor: an imported incomplete wait can be fixed before execution without losing other steps',async t=>{
  const {page,click,row}=await editor(t,[...deviceSteps,{type:'waitFor',pattern:{literal:''}}]);
  await click('현재 탭에서 실행');
  assert.deepEqual(await page.evaluate(()=>[runs,reviews]),[[],[]]);
  assert.match(await page.textContent('#automation-dialog .form-error'),/2단계.*기다릴 문자/);
  assert.equal(await row(1).locator('[name=pattern]').evaluate(e=>e===document.activeElement),true);
  await click('저장…');
  assert.match(await page.textContent('#automation-dialog .form-error'),/저장하지 않았습니다.*2단계.*기다릴 문자/);
  assert.equal(await row(1).locator('[name=pattern]').evaluate(e=>e===document.activeElement),true);
  await row(1).locator('[name=pattern]').fill('ready');await click('현재 탭에서 실행');
  assert.deepEqual(await page.evaluate(()=>runs[0].steps),[...deviceSteps,{type:'waitFor',pattern:{literal:'ready'}}]);
});

test('automation editor: empty duration is not silently interpreted as no waiting',async t=>{
  const {page,click,row,savedSteps}=await editor(t,[{type:'sleep',durationMs:1200}]);
  const timeout=row(0).locator('[name=timeout]');
  await timeout.fill('');await click('저장…');
  assert.deepEqual(await savedSteps(),[{type:'sleep',durationMs:1200}]);
  assert.match(await page.textContent('#automation-dialog .form-error'),/1단계.*시간/);
  await timeout.fill('0');await click('저장…');
  assert.deepEqual(await savedSteps(),[{type:'sleep',durationMs:0}]);
});

test('automation editor: deleting the final row and reopening never restores example commands',async t=>{
  const {page,click,row}=await editor(t,deviceSteps);
  await row(0).getByRole('button',{name:'삭제'}).click();
  await page.locator('#automation-dialog .modal-footer').getByText('닫기').click();
  await page.evaluate(()=>ui.openAutomation());
  assert.equal(await page.locator('.automation-step').count(),0);
  await click('현재 탭에서 실행');assert.equal(await page.evaluate(()=>runs.length),0);
  await click('단계 추가');
  assert.equal(await row(0).locator('[name=text]').inputValue(),'');
  assert.equal(await row(0).locator('[name=type]').evaluate(e=>e===document.activeElement),true);
});

test('automation editor: failed IPC does not echo operating system details or leave a blocked editor',async t=>{
  const {page,click}=await editor(t,deviceSteps);
  await page.evaluate(()=>{editorApi.saveAutomationFlow=async()=>{throw new Error('EACCES: access /home/sample/private-file.json');};});
  await click('저장…');
  const error=await page.textContent('#automation-dialog .form-error');
  assert.match(error,/권한/);assert.doesNotMatch(error,/EACCES|private-file/);
  assert.equal(await page.locator('#automation-dialog form').evaluate(f=>f.inert),false);
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),'저장…');
});

for (const width of [520,640,900]) test('automation editor: stays usable in a small window at '+width,async t=>{
  const {page,click,row}=await editor(t,Array.from({length:12},()=>({type:'expectSend',text:'yes',pattern:'ok'})));
  await page.setViewportSize({width,height:360});await styles(page);
  await click('단계 추가');
  const metrics=await page.evaluate(()=>{
    const d=document.querySelector('#automation-dialog'),body=d.querySelector('.modal-body');
    const controls=[...d.querySelectorAll('input,select,button,textarea')].filter(e=>e.offsetWidth);
    const overflows=controls.filter(e=>e.getBoundingClientRect().right>d.getBoundingClientRect().right+1).map(e=>e.outerHTML.slice(0,90));
    const last=d.querySelector('.automation-step:last-child select').getBoundingClientRect();
    return {overflows,scroll:body.scrollWidth-body.clientWidth,footer:d.querySelector('[type=submit]').getBoundingClientRect().bottom,
      last:last.top>=body.getBoundingClientRect().top&&last.bottom<=body.getBoundingClientRect().bottom+1};
  });
  assert.ok(metrics.scroll<2&&metrics.footer<=360&&metrics.last,JSON.stringify(metrics));
  assert.deepEqual(metrics.overflows,[]);
  assert.equal(await row(12).locator('[name=timeout]').isVisible(),false);
});


test('automation preview: new command and wait fields preserve pasted lines through save and dispatch',async t=>{
  const {page,click,row,savedSteps}=await editor(t,[]);
  await click('단계 추가');
  const command=row(0).locator('[name=text]');
  await command.focus();await page.keyboard.insertText('show clock\nshow status\n');
  await click('단계 추가');await row(1).locator('[name=type]').selectOption('waitFor');
  await row(1).locator('[name=pattern]').fill('status\nONLINE');
  await click('저장…');
  const saved=await savedSteps();
  assert.equal(saved[0].text,'show clock\nshow status\n');assert.equal(saved[1].pattern,'status\nONLINE');
  assert.ok(await command.evaluate(e=>e.rows>=3));
  await click('불러오기…');await click('현재 탭에서 실행');
  assert.deepEqual(await page.evaluate(()=>runs[0].steps),saved);
  const review=await page.evaluate(()=>reviews[0].text);
  assert.match(review,/1단계.*여러 줄.*Enter/);assert.doesNotMatch(review,/show clock|ONLINE/);
});

test('automation preview: distinguishes Enter only, no data, token substitution and imported waits without leaking replies',async t=>{
  const steps=[{type:'sendLine',text:''},{type:'send',text:''},{type:'send',text:'{{last}}',waitFor:'secret-wait'},
    {type:'respond',cases:[{pattern:'secret1',text:'hidden\nhidden',sendLine:true},{pattern:'secret2',text:'',sendLine:true}]},
    {type:'if',pattern:'secret3',then:[{type:'send',text:'\x1btext'}]}];
  const {page,click}=await editor(t,steps);
  await page.evaluate(()=>{approval=()=>false;});await click('현재 탭에서 실행');
  const preview=await page.evaluate(()=>reviews.at(-1).text);
  assert.match(preview,/1단계.*Enter만/);assert.match(preview,/2단계.*전송할 문자 없음/);
  assert.match(preview,/3단계.*값.*응답 대기/);assert.match(preview,/4단계.*여러 줄/);assert.match(preview,/5단계.*제어 문자/);
  assert.doesNotMatch(preview,/secret|hidden|last|\x1b/);assert.deepEqual(await page.evaluate(()=>runs),[]);
});

for(const [i,step] of [
  {type:'sendLine',text:'가'.repeat(21845)+'a'},
  {type:'expectSend',pattern:'ok',text:'가'.repeat(21845)+'a',sendLine:true},
  {type:'respond',cases:[{pattern:'ok',text:'a'.repeat(65536),sendLine:true}]},
  {type:'if',pattern:'ok',then:[{type:'sendLine',text:'a'.repeat(65536)}]}
].entries())test('automation preview: preflight includes appended CR before any earlier step runs '+i,async t=>{
  const {page,click}=await editor(t,[...deviceSteps,step]);
  await click('현재 탭에서 실행');
  assert.deepEqual(await page.evaluate(()=>[runs.length,reviews.length]),[0,0]);
  assert.match(await page.textContent('#automation-dialog .form-error'),/2단계.*Enter/);
});

test('automation preview: preserves the exact name including an intentionally blank imported name and full-length raw input',async t=>{
  const {page,click}=await editor(t,deviceSteps);
  for(const name of ['','  작업  ']) {
    await page.evaluate(name=>{file=JSON.stringify({version:1,name,steps:[{type:'send',text:'a'.repeat(65536)},{type:'sendLine',text:'a'.repeat(65535)}]});},name);
    await click('불러오기…');await click('저장…');
    assert.equal(await page.evaluate(()=>JSON.parse(file).name),name);
  }
  await click('현재 탭에서 실행');assert.equal(await page.evaluate(()=>runs[0].name),'  작업  ');
});

test('automation preview: empty state explains the next action and long reviews stay bounded',async t=>{
  const {page,click}=await editor(t,[]);
  assert.match(await page.innerText('#automation-dialog .automation-empty'),/단계 추가.*불러오기/);
  await page.evaluate(()=>{file=JSON.stringify({version:1,steps:Array.from({length:70},()=>({type:'sendLine',text:''}))});});
  await click('불러오기…');assert.ok(await page.locator('.automation-empty').isHidden());
  await click('현재 탭에서 실행');const review=await page.evaluate(()=>reviews[0].text);
  assert.ok(review.length<=512);assert.match(review,/70단계/);assert.match(review,/그 외|외 \d+단계/);
});


test('automation editor: file errors explain recovery, keep the draft and ignore words in a filename',async t=>{
  const {page,click,row}=await editor(t,deviceSteps);
  const draft=await row(0).locator('[name=text]').inputValue();
  const cases=[
    ['ERR_AUTOMATION_FILE_MISSING',/파일.*찾을 수 없/],['ERR_AUTOMATION_FOLDER_MISSING',/폴더.*찾을 수 없/],
    ['ERR_AUTOMATION_FILE_TYPE',/일반 파일/],['ERR_AUTOMATION_FILE_PROTECTED',/사용 중.*다른/],
    ['ERR_AUTOMATION_FILE_SPACE',/공간/],['ERR_AUTOMATION_FILE_WRITE',/저장.*못했/],
    ['ERR_AUTOMATION_FILE_ACCESS',/권한/],['ERR_AUTOMATION_FILE_BUSY',/잠시 후/],
    ['ENOENT: no such file, open /private/EACCES/ERR_AUTOMATION_OUTPUT',/찾을 수 없/]
  ];
  for (const [code,description] of cases) {
    await page.evaluate(code=>{editorApi.openAutomationFlow=async()=>{throw new Error("Error invoking remote method 'automation:open-flow': Error: "+code);};},code);
    await click('불러오기…');
    const problem=await page.textContent('#automation-dialog .form-error');
    assert.match(problem,description);
    assert.doesNotMatch(problem,/private|ERR_|EACCES/);
    assert.equal(await row(0).locator('[name=text]').inputValue(),draft);
    assert.equal(await page.locator('#automation-dialog form').evaluate(f=>f.inert),false);
  }
});
