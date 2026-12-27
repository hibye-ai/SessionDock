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
    const tab = { id: 'demo', name: '테스트', status: 'connected' };
    const state = { active: tab.id, connections: new Map([[tab.id, tab]]) };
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
      message: async () => true, showError: error => { throw error; } });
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
  const error=new Promise(resolve=>page.once('pageerror',e=>resolve(e.message)));
  await click('저장…');await click('불러오기…');
  assert.match(await error,/단계/);
  assert.deepEqual(await page.evaluate(()=>notices),[]);
  assert.equal(await row(0).locator('[name=text]').inputValue(),'draft');
  assert.equal(await page.inputValue('#automation-dialog [name=name]'),'조회');
});
