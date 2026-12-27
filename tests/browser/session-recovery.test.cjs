'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const { SessionStore } = require('../../src/lib/session-store.cjs');
const fixture = require('./theme-switch-fixture.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-recovery-'));
const renderer = path.join(root, 'src/renderer');
let browser;
before(async () => {
  // Expose lifecycle functions in the temporary test bundle only.
  const source = path.resolve(__dirname, '../../src/renderer');
  fs.cpSync(source, renderer, { recursive: true });
  const css = 'node_modules/@xterm/xterm/css';
  fs.cpSync(path.resolve(__dirname, '../..', css), path.join(root, css), { recursive: true });
  require('esbuild').buildSync({
    stdin: { resolveDir: source, contents: fs.readFileSync(path.join(source, 'app.js'), 'utf8') +
      '\nwindow.qa={get finder(){return sessionFinder;},state,restoreWorkspace,activateTerminal,setSplit,closeTerminals,closeTerminal,openSession,refreshData,reconnectTerminal,pasteClipboard,openSnippet,openSettings,connectSession,sendCommand,openFolder,openSessionRename,openSessionMove,importSessions};' },
    bundle: true, outfile: path.join(renderer, 'bundle.js')
  });
  browser = await chromium.launch({ args: ['--enable-begin-frame-control',
    '--run-all-compositor-stages-before-draw', '--disable-gpu', '--disable-webgl'] });
});
after(async () => {
  await browser?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function open(t, runner = browser) {
  const page = await runner.newPage({ viewport: { width: 1440, height: 900 } });
  t.after(() => page.close());
  const store = new SessionStore(fs.mkdtempSync(path.join(root, 'store-')));
  for (let i = 0; i < 8; i++) store.saveSession({ name: '장비' + i, host: '192.0.2.' + (i + 1) });
  await page.addInitScript(fixture.init, {
    profiles: store.listSessions(), folders: [], version: require('../../package.json').version,
    settings: { ...store.getSettings(), fontFamily: 'Liberation Mono', confirmTabClose: false }
  });
  await page.goto(pathToFileURL(path.join(renderer, 'index.html')).href);
  await page.waitForFunction(() => document.body.dataset.ready, null, { polling: 10 });
  return { page, store };
}

test('failed group close restores only the live owner and sends its latest PTY size', async t => {
  const { page } = await open(t);
  const result = await page.evaluate(async () => {
    await qa.restoreWorkspace({ sessionIds: qa.state.sessions.slice(0, 4).map(s => s.id), activeIndex: 1 });
    const [a,b,c,d] = [...qa.state.connections.values()];
    const sent = [], calls = [];
    sessionDock.resize = async (...args) => sent.push(args);
    let reject;
    sessionDock.disconnect = id => {
      calls.push(id);
      if (id !== a.id) return new Promise((_, fail) => { reject = () => fail(Error('IPC')); });
    };
    const close = (...ids) => qa.closeTerminals(ids).catch(e => e.message);
    const pending = close(a.id, b.id, c.id);
    while (!reject) await new Promise(resolve => setTimeout(resolve, 1));
    await qa.closeTerminal(b.id);
    await qa.reconnectTerminal(b);
    b.terminal.resize(93, 28);
    reject();
    const error = await pending;
    const restored = !b.manualDisconnect && !b.cancelReconnect && !b.closePending && !b.closing;
    b.terminal.resize(94, 29);
    const late = close(c.id);
    sessionDockTest.simulateStatus(c.id, 'disconnected');
    reject();
    await late;
    const old = close(d.id);
    qa.state.connections.delete(d.id);
    d.id = 'replacement';
    qa.state.connections.set(d.id, d);
    reject();
    await old;
    return { error, restored, count: calls.length, sizes: sent.filter(x => x[0] === b.id).map(x => x.slice(1)),
      stale: sent.some(x => x[0] === c.id || x[0] === d.id), closed: c.manualDisconnect && c.status === 'disconnected' };
  });
  assert.deepEqual(result, { error:'IPC', restored:true, count:4, sizes:[[93,28],[94,29]], stale:false, closed:true });
});

test('session editor preserves the draft on conflict and reopens the latest version', async t => {
  const { page, store } = await open(t);
  const [session] = store.listSessions();
  await page.exposeFunction('saveLocal', input => store.saveSession(input));
  await page.exposeFunction('listLocal', () => store.listSessions());
  await page.evaluate(() => {
    const boot = sessionDock.bootstrap;
    sessionDock.bootstrap = async () => ({ ...await boot(), sessions: await listLocal() });
    sessionDock.saveSession = saveLocal;
    qa.openSession(qa.state.sessions[0]);
    document.querySelector('#session-form').elements.name.value = '내 초안';
  });
  store.saveSession({ id: session.id, name: '다른 변경' });
  await page.evaluate(async () => {
    await qa.refreshData();
    document.querySelector('#session-form').requestSubmit();
  });
  await page.waitForFunction(() => !document.querySelector('#save-session').disabled, null, { polling: 10 });
  assert.equal(store.listSessions()[0].name, '다른 변경');
  assert.match(await page.textContent('#session-form-error'), /변경.*다시 열/);
  if (process.env.SD_UNSLOP_SCREENSHOTS) {
    const frame = await page.context().newCDPSession(page);
    const { screenshotData } = await frame.send('HeadlessExperimental.beginFrame', { screenshot:{ format:'png' } });
    fs.writeFileSync(path.join(process.env.SD_UNSLOP_SCREENSHOTS, 'edit-conflict.png'), Buffer.from(screenshotData, 'base64'));
  }
  assert.equal(await page.inputValue('#session-form [name=name]'), '내 초안');
  assert.equal(await page.evaluate(() => {
    const dialog = document.querySelector('#session-dialog');
    if (!dialog.open) return false;
    dialog.close();
    qa.openSession(qa.state.sessions[0]);
    const form = document.querySelector('#session-form');
    const name = form.elements.name.value;
    form.elements.name.value = '최종';
    form.requestSubmit();
    return name;
  }), '다른 변경');
  await page.waitForFunction(() => !document.querySelector('#session-dialog').open, null, { polling:10, timeout:3000 });
  assert.equal(store.listSessions()[0].name, '최종');
});

test('hidden Korean output is complete in the first composited PNG', async t => {
  const { page } = await open(t);
  const cdp = await page.context().newCDPSession(page);
  const { PNG } = require(path.resolve(__dirname, '../../node_modules/playwright-core/lib/utilsBundle.js'));
  async function frame() {
    // Ensure compositor damage even for the unchanged reference frame.
    await page.evaluate(() => {
      const dot = document.createElement('div');
      dot.style.cssText = 'position:fixed;top:0;left:0;width:4px;height:4px;z-index:99999;background:#123456';
      document.body.append(dot);
    });
    const { screenshotData } = await cdp.send('HeadlessExperimental.beginFrame', { screenshot:{ format:'png' } });
    const { data } = PNG.sync.read(Buffer.from(screenshotData, 'base64'));
    let blue = 0;
    for (let i=0; i<data.length; i+=4) if (data[i]<10 && data[i+1]<10 && data[i+2]>240) blue++;
    return blue;
  }
  await page.evaluate(async () => {
    await qa.restoreWorkspace({ sessionIds: qa.state.sessions.map(s => s.id), activeIndex:7 });
    qa.setSplit('columns');
  });
  await frame();
  const ack = await page.evaluate(async () => {
    const tabs = [...qa.state.connections.values()];
    const received = new Set();
    sessionDock.acknowledgeOutput = id => received.add(id);
    for (const c of tabs) demoIPC.send(c.name, ('\x1b[48;2;0;0;255m한글완료 장비 출력\x1b[0m\r\n').repeat(100));
    const start = performance.now();
    while (received.size < tabs.length && performance.now()-start < 5000) await new Promise(r => setTimeout(r,5));
    for (const c of tabs) qa.activateTerminal(c.id);
    qa.activateTerminal(tabs[0].id);
    return received.size;
  });
  assert.equal(ack, 8);
  const first = await frame();
  const reference = await frame();
  assert.ok(reference > 10000);
  assert.equal(first, reference);
});

test('quick connect reuses a visible match only for the same text, protocol and catalog', async t => {
  const { page } = await open(t);
  await page.evaluate(() => {
    window.lookups = [];
    window.direct = [];
    const finder = qa.finder;
    const search = finder.search.bind(finder);
    finder.search = (...args) => { lookups.push(args); return search(...args); };
    sessionDock.connectAddress = async (value, protocol) => { direct.push([value, protocol]); return null; };
  });
  const field = page.locator('#connection-address');
  await field.fill('장비1');
  const count = await page.evaluate(() => lookups.length);
  await field.press('Enter');
  await page.waitForFunction(() => demoIPC.opened.length === 1, null, { polling: 10 });
  assert.deepEqual(await page.evaluate(() => [lookups.length, demoIPC.opened]), [count, ['장비1']]);

  // Programmatic changes do not fire the usual input/change listener.
  await field.fill('장비2');
  await field.evaluate(e => { e.value = '장비3'; });
  await field.press('Enter');
  assert.deepEqual(await page.evaluate(() => demoIPC.opened), ['장비1','장비3']);
  await field.fill('장비4');
  await page.evaluate(() => { document.getElementById('connection-protocol').value = 'telnet'; });
  await field.press('Enter');
  assert.deepEqual(await page.evaluate(() => direct), [['장비4','telnet']]);

  // Focus on the submit button leaves the suggestions visible across refresh.
  await page.selectOption('#connection-protocol', 'auto');
  await field.fill('장비5');
  await page.evaluate(async () => {
    document.getElementById('address-connect').focus();
    const boot = sessionDock.bootstrap;
    sessionDock.bootstrap = async () => ({ ...await boot(), catalogToken: 'test-revision' });
    await qa.refreshData();
    const edited = qa.state.sessions.find(s => s.name === '장비5');
    sessionDock.bootstrap = async () => ({ ...await boot(), catalogToken:'next',
      editedSession: { ...edited, name:'다른 이름' } });
    await qa.refreshData();
    document.getElementById('connection-bar').requestSubmit();
  });
  assert.deepEqual(await page.evaluate(() => [demoIPC.opened, direct.at(-1), demoIPC.inputs]),
    [['장비1','장비3'], ['장비5','auto'], []]);
});

test('held tree Enter never reaches a new terminal but a fresh Enter still works', async t => {
  const { page } = await open(t);
  const row = page.locator('.session-row').first();
  await row.evaluate(element => {element.click(); element.focus();});
  await page.keyboard.down('Enter');
  await page.waitForFunction(() => document.querySelector('.terminal-pane[data-status=connected]'), null, {polling:10,timeout:3000});
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.deepEqual(await page.evaluate(() => demoIPC.inputs), []);
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => demoIPC.inputs.map(input => input.s)), ['\r']);
});

test('an activation key held across authentication prompts cannot approve another host key', async t => {
  const { page } = await open(t);
  await page.evaluate(() => {
    demoIPC.answers = [];
    sessionDock.reply = async (id, answer) => demoIPC.answers.push([id, answer.accept]);
    for (const requestId of ['first', 'second']) demoIPC.emit({
      type: 'prompt', kind: 'host-key', requestId, host: 'example.test', port: 22, fingerprint: requestId
    });
  });
  await page.keyboard.down('Enter');
  await page.getByText('second', { exact: true }).waitFor({timeout:2500});
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.deepEqual(await page.evaluate(() => demoIPC.answers), [['first', true]]);
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => demoIPC.answers), [['first', true], ['second', true]]);
});

test('folder chooser requires a fresh activation for each open or choice and stages only the chosen path', async t => {
  const { page } = await open(t);
  await page.evaluate(() => {
    qa.state.folders = ['서울', '서울/백본'];
    qa.openSession(qa.state.sessions[0]);
  });
  await page.locator('#edit-folder').evaluate(button => {button.focus(); button.click();});
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await page.locator('#folder-choice').isVisible(), false);
  assert.equal(await page.inputValue('#session-form [name=folder]'), '서울/백본');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await page.locator('#folder-choice').isVisible(), true);
  await page.keyboard.press('Home');
  await page.keyboard.press('Escape');
  assert.equal(await page.inputValue('#session-form [name=folder]'), '서울/백본');
});

test('a stale move dialog retains its destination and never overwrites a later move', async t => {
  const { page, store } = await open(t);
  const [one] = store.listSessions();
  store.saveFolder({name:'서울'});
  store.saveFolder({name:'부산'});
  await page.exposeFunction('readMoveData', () => ({folders:store.listFolders(),sessions:store.listSessions()}));
  await page.exposeFunction('moveLocal', input => store.moveSessions(input));
  await page.evaluate(async () => {
    const boot = sessionDock.bootstrap;
    sessionDock.bootstrap = async () => ({ ...await boot(), ...await readMoveData() });
    sessionDock.moveSessions = moveLocal;
    await qa.refreshData();
  });
  await page.locator('.session-row[data-session-id="'+one.id+'"]').dispatchEvent('contextmenu');
  await page.locator('#context-menu button').filter({hasText:'폴더로 이동…'}).evaluate(button => button.click());
  await page.evaluate(() => { document.querySelector('#move-session-form').elements.folder.value = '서울'; });
  store.moveSessions({ids:[one.id],folder:'부산',expectedUpdatedAt:{[one.id]:one.updatedAt}});
  await page.evaluate(async () => {
    await qa.refreshData();
    document.querySelector('#move-session-form').requestSubmit();
  });
  await page.waitForFunction(() => !document.querySelector('#move-session-form [type=submit]').disabled, null, {polling:10,timeout:3000});
  assert.equal(store.listSessions()[0].folder,'부산');
  assert.equal(await page.locator('#move-session-dialog').isVisible(),true);
  assert.equal(await page.inputValue('#move-session-form [name=folder]'),'서울');
  assert.match(await page.textContent('#move-session-error'),/변경/);
});

test('tree drop submits the versions captured at drag start and refreshes on conflict', async t => {
  const { page, store } = await open(t);
  const [a, b] = store.listSessions();
  store.saveFolder({name:'대상'});
  await page.exposeFunction('treeSnapshot', () => ({folders:store.listFolders(),sessions:store.listSessions()}));
  await page.exposeFunction('moveTreeLocal', input => store.moveSessions(input));
  await page.evaluate(async () => {
    const boot = sessionDock.bootstrap;
    sessionDock.bootstrap = async () => ({ ...await boot(), ...await treeSnapshot() });
    sessionDock.moveSessions = moveTreeLocal;
    await qa.refreshData();
  });
  const begin = () => page.evaluate(ids => {
    const row = document.querySelector('.session-row[data-session-id="'+ids[0]+'"]');
    qa.state.selection = new Set(ids);
    window.dragTransfer = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', {bubbles:true, cancelable:true, dataTransfer:dragTransfer}));
  }, [a.id,b.id]);
  const drop = async () => {
    await page.evaluate(() => {
      document.querySelector('[data-folder-path="대상"]').dispatchEvent(
        new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dragTransfer}));
    });
    await page.waitForFunction(() => !qa.state.treeMoveBusy, null, {polling:10,timeout:3000});
  };
  await begin();
  store.saveSession({id:b.id, folder:'다른 위치'});
  await drop();
  assert.deepEqual(store.listSessions().slice(0,2).map(s=>s.folder),['','다른 위치']);
  assert.equal(await page.evaluate(() => qa.state.sessions[1].folder),'다른 위치');
  await begin();
  await drop();
  assert.deepEqual(store.listSessions().slice(0,2).map(s=>s.folder),['대상','대상']);
});

test('desktop first grid comes from the restored split, including hidden groups and Telnet', async t => {
  const { page } = await open(t);
  const result = await page.evaluate(async () => {
    const reports = {};
    const ids = qa.state.sessions.slice(0, 4).map(s => s.id);
    qa.state.sessions[1].protocol = 'telnet';
    qa.state.settings.focusNewTab = false;
    sessionDock.resize = async (id, cols, rows) => { (reports[id] ||= []).push([cols,rows]); };
    const split = (a,b,axis) => ({layout:{axis,ratio:0.5,first:{tabIndex:a},second:{tabIndex:b}}});
    await qa.restoreWorkspace({ sessionIds:ids, activeIndex:2, splitGroups:[split(0,1,'columns'),split(2,3,'rows')] });
    const first = structuredClone(reports), final = {};
    for (const c of [...qa.state.connections.values()]) {
      qa.activateTerminal(c.id);
      c.fit.fit();
      final[c.id] = [c.terminal.cols,c.terminal.rows];
    }
    return {first,final,inputs:demoIPC.inputs};
  });
  assert.equal(Object.keys(result.final).length,4);
  for (const [id,size] of Object.entries(result.final)) assert.deepEqual(result.first[id]?.[0],size,id);
  assert.deepEqual(result.inputs,[]);
});

test('safety: late paste and close cannot take focus from a different pane or search', async t => {
  const {page}=await open(t);
  const result=await page.evaluate(async()=>{
    await qa.restoreWorkspace({sessionIds:qa.state.sessions.slice(0,2).map(s=>s.id),activeIndex:0,
      splitGroups:[{layout:{axis:'columns',ratio:0.5,first:{tabIndex:0},second:{tabIndex:1}}}]});
    const [a,b]=[...qa.state.connections.values()];
    qa.activateTerminal(a.id);
    const clip=Promise.withResolvers();
    sessionDock.readClipboard=()=>clip.promise;
    const paste=qa.pasteClipboard(a);
    qa.activateTerminal(b.id);clip.resolve('old');await paste;
    const focus=b.pane.contains(document.activeElement);
    const gate=Promise.withResolvers();
    sessionDock.disconnect=()=>gate.promise;
    const close=qa.closeTerminal(a.id);
    const search=document.querySelector('#session-search');search.focus();
    gate.resolve();await close;
    return [focus,search===document.activeElement,demoIPC.inputs];
  });
  assert.deepEqual(result,[true,true,[]]);
});

test('safety: pending address request leaves new search input and address edits alone', async t=>{
  const {page}=await open(t);
  await page.evaluate(async()=>{
    await qa.connectSession(qa.state.sessions[0].id);
    const connect=sessionDock.connect;
    window.pending=Promise.withResolvers();
    sessionDock.connect=async(...args)=>{await pending.promise;return connect(...args);};
    const field=document.querySelector('#connection-address');field.focus();field.value=qa.state.sessions[1].name;
    document.querySelector('#connection-bar').requestSubmit();
    field.value='다음 접속';
    document.querySelector('#session-search').focus();
    pending.resolve();
  });
  await page.waitForFunction(()=>qa.state.connections.size===2,null,{polling:10});
  await page.keyboard.type('abc');
  assert.equal(await page.inputValue('#session-search'),'abc');
  assert.equal(await page.inputValue('#connection-address'),'다음 접속');
  assert.deepEqual(await page.evaluate(()=>demoIPC.inputs),[]);
});

test('safety: reconnect rejects a changed address while waiting for the previous transport',async t=>{
  const {page}=await open(t);
  const outcome=await page.evaluate(async()=>{
    const profile=qa.state.sessions[0];
    await qa.connectSession(profile.id);
    const c=qa.state.connections.get(qa.state.active);
    const closed=Promise.withResolvers();
    sessionDock.disconnectAndWaitClosed=()=>closed.promise;
    const done=qa.reconnectTerminal(c).catch(e=>e.message);
    profile.host='192.0.2.123';closed.resolve(true);
    return [await done,demoIPC.opened.length];
  });
  assert.match(outcome[0],/접속 대상이 변경/);
  assert.equal(outcome[1],1);
});

test('safety: reconnect clears the previous terminal modes but keeps normal buffer history',async t=>{
  const {page}=await open(t);
  const state=await page.evaluate(async()=>{
    await qa.connectSession(qa.state.sessions[0].id);
    const c=qa.state.connections.get(qa.state.active),term=c.terminal;
    const write=text=>new Promise(resolve=>term.write(text,resolve));
    await write('HISTORY\r\n\x1b[?1h\x1b[?2004h');
    const before=[term.modes.applicationCursorKeysMode,term.modes.bracketedPasteMode,term.options.fontSize];
    sessionDock.connect=async()=>({id:'replacement'});
    await qa.reconnectTerminal(c);
    await write('NEW');
    const buffer=term.buffer.active;
    const lines=Array.from({length:buffer.length},(_,i)=>buffer.getLine(i).translateToString(true)).join('\n');
    return [before,term.modes.applicationCursorKeysMode,term.modes.bracketedPasteMode,term.options.fontSize,lines,demoIPC.inputs];
  });
  assert.deepEqual(state[0].slice(0,2),[true,true]);
  assert.deepEqual(state.slice(1,4),[false,false,state[0][2]]);
  assert.match(state[4],/HISTORY[\s\S]*NEW/);
  assert.deepEqual(state[5],[]);
});

test('safety: pending snippet and settings saves own their drafts until the reply',async t=>{
  const {page}=await open(t);
  const result=await page.evaluate(async()=>{
    const saved=Promise.withResolvers();
    let calls=0;
    sessionDock.saveSnippet=()=>{calls++;return saved.promise;};
    qa.openSnippet();
    const form=document.querySelector('#snippet-form');
    form.elements.name.value='점검';form.elements.command.value='show clock';
    form.requestSubmit();form.requestSubmit();
    const locked=form.inert;
    saved.resolve();await new Promise(r=>setTimeout(r,15));
    qa.openSettings();
    const settings=document.querySelector('#settings-form'), preview=document.querySelector('#terminal-color-preview');
    const old=preview.style.backgroundColor;
    settings.elements.uiTheme.value='amber';
    settings.elements.uiTheme[0].dispatchEvent(new Event('change',{bubbles:true}));
    const changed=preview.style.backgroundColor!==old;
    const gate=Promise.withResolvers();sessionDock.saveSettings=()=>gate.promise;
    settings.requestSubmit();const busy=settings.inert;gate.resolve(qa.state.settings);
    return [calls,locked,busy,changed];
  });
  assert.deepEqual(result,[1,true,true,true]);
});

test('safety: closing the last tab leaves an address draft and its candidate list alone',async t=>{
  const {page}=await open(t);
  await page.evaluate(async()=>{
    const id=await qa.connectSession(qa.state.sessions[0].id);
    window.gate=Promise.withResolvers();
    sessionDock.disconnect=()=>gate.promise;
    window.closing=qa.closeTerminal(id);
  });
  await page.fill('#connection-address','장비');
  const before=await page.textContent('#address-suggestions');
  await page.evaluate(async()=>{gate.resolve();await closing;});
  assert.equal(await page.inputValue('#connection-address'),'장비');
  assert.ok(before.includes('장비'));
  assert.equal(await page.textContent('#address-suggestions'),before);
});

test('safety: a reconnected pane keeps its original slot and split size during workspace restore',async t=>{
  const {page}=await open(t);
  const outcome=await page.evaluate(async()=>{
    const sessionIds=qa.state.sessions.slice(0,3).map(s=>s.id);
    const base=sessionDock.connect,gate=Promise.withResolvers(),hit=Promise.withResolvers();
    const sent=[];
    sessionDock.resize=async(id,cols,rows)=>sent.push([id,cols,rows]);
    let count=0;
    sessionDock.connect=async(id,options)=>{
      if(++count===3){hit.resolve();await gate.promise;}
      if(count===4&&id===sessionIds[0])return {id:'new-first'};
      return base(id,options);
    };
    const opening=qa.restoreWorkspace({sessionIds,activeIndex:1,splitGroups:[
      {layout:{axis:'columns',ratio:0.5,first:{tabIndex:0},second:{tabIndex:1}}}
    ]});
    await hit.promise;
    const first=[...qa.state.connections.values()][0];
    await qa.reconnectTerminal(first);
    const early=sent.filter(([id])=>id==='new-first');
    gate.resolve();await opening;
    qa.activateTerminal(first.id);first.fit.fit();
    return {early,order:[...qa.state.connections.values()].map(c=>sessionIds.indexOf(c.sessionId)),
      first:sent.find(([id])=>id==='new-first')?.slice(1),actual:[first.terminal.cols,first.terminal.rows],
      split:document.querySelectorAll('.split-tab-group').length};
  });
  assert.deepEqual(outcome.early,[]);
  assert.deepEqual(outcome.order,[0,1,2]);
  assert.equal(outcome.split,1);
  assert.deepEqual(outcome.first,outcome.actual);
});

test('safety: changing to favorites removes hidden selected sessions from the move set',async t=>{
  const {page,store}=await open(t);
  store.saveSession({id:store.listSessions()[0].id,favorite:true});
  const kept=await page.evaluate(async profiles=>{
    const boot=sessionDock.bootstrap;
    sessionDock.bootstrap=async()=>({...await boot(),sessions:profiles});
    await qa.refreshData();
    const rows=document.querySelectorAll('.session-row');
    rows[0].click();rows[1].dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));
    const before=qa.state.selection.size;
    document.querySelector('#filter-favorite').click();
    return [before,...qa.state.selection];
  },store.listSessions());
  assert.deepEqual(kept,[2,store.listSessions()[0].id]);
});

test('safety: retrying an interrupted restore resumes only the previously opened slots',async t=>{
  const {page}=await open(t);
  const result=await page.evaluate(async()=>{
    const [a,b]=qa.state.sessions.map(s=>s.id);
    const plan={sessionIds:[a,b,a],activeIndex:1},connect=sessionDock.connect;
    let count=0;
    sessionDock.connect=async(...args)=>{
      if(++count===2)throw Error('IPC');
      return count===1?connect(...args):{id:'tab-'+count};
    };
    const error=await qa.restoreWorkspace(plan).catch(e=>e.message);
    const first=[...qa.state.connections.keys()][0];
    await qa.restoreWorkspace(plan);
    const ids=[...qa.state.connections.values()].map(c=>c.sessionId===a?'a':'b');
    await qa.connectSession(a);
    return {error,ids,firstStillOpen:qa.state.connections.has(first),size:qa.state.connections.size};
  });
  assert.deepEqual(result,{error:'IPC',ids:['a','b','a'],firstStillOpen:true,size:4});
});

test('safety: partial send warning follows only the approved session and endpoint across reconnect',async t=>{
  const {page}=await open(t);
  await page.evaluate(async()=>{
    const sessionIds=qa.state.sessions.slice(0,2).map(s=>s.id);
    await qa.restoreWorkspace({sessionIds,activeIndex:0});
    const [a,b]=[...qa.state.connections.values()];
    a.status=b.status='connected';
    window.writes=[];
    sessionDock.input=async(id,cmd)=>{if(id===b.id)throw Error('IPC');writes.push(cmd);};
    window.send=cmd=>{window.sending=qa.sendCommand(cmd,true).catch(e=>e.message);};
    send('show clock');
  });
  await page.evaluate(()=>document.querySelector("#message-ok").click());
  assert.match(await page.evaluate(()=>sending),/전송 수락/);
  await page.evaluate(async()=>{
    const a=[...qa.state.connections.values()][0];
    sessionDock.connect=async()=>({id:'replacement'});
    await qa.reconnectTerminal(a);a.status='connected';window.rec=a;
  });
  for(const [override,command,warning] of [[{},'show clock',true],[{},'show time',false],[{host:'127.0.0.8'},'show clock',false],
    [{port:2222},'show clock',false],[{protocol:'telnet'},'show clock',false],[{sessionId:'other'},'show clock',false]]){
    await page.evaluate(({override,command})=>{
      window.original??={sessionId:rec.sessionId,host:rec.host,port:rec.port,protocol:rec.protocol};
      Object.assign(rec,original,override);send(command);
    },{override,command});
    await page.waitForSelector('#message-dialog[open]');
    assert.equal((await page.innerText('#message-body')).includes('중복 실행'),warning);
    await page.evaluate(()=>document.querySelector("#message-cancel").click());
    await page.evaluate(()=>sending);
  }
  assert.deepEqual(await page.evaluate(()=>writes),['show clock\r']);
});

for (const [formId,method] of [['folder','saveFolder'],['rename-session','saveSession'],['move-session','moveSessions']]) {
  test('safety: '+formId+' keeps its pending draft and can cancel after a save error',async t=>{
    const {page}=await open(t);
    await page.evaluate(({formId,method})=>{
      window.form=document.getElementById(formId+'-form');
      window.modal=form.closest('dialog');
      window.pending=Promise.withResolvers();window.attempts=0;
      sessionDock[method]=async()=>{attempts++;return pending.promise;};
      const item=qa.state.sessions[0];
      if (formId==='folder') qa.openFolder();
      else if (formId==='rename-session') qa.openSessionRename(item);
      else qa.openSessionMove(item);
      if(form.elements.name)form.elements.name.value='입력한 제목';
      const submit=()=>form.dispatchEvent(new SubmitEvent('submit',{cancelable:true}));
      submit();submit();
    },{formId,method});
    await page.keyboard.press('Escape');
    const status=()=>page.evaluate(()=>[attempts,modal.open,form.inert,form.elements.name?.value??'']);
    const value=formId==='move-session'?'':'입력한 제목';
    assert.deepEqual(await status(),[1,true,true,value]);
    await page.evaluate(()=>pending.reject(Error('저장 실패')));
    await page.waitForFunction(()=>!form.inert,null,{polling:10});
    assert.deepEqual(await status(),[1,true,false,value]);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>modal.open),false);
  });
}

for(const kind of ['file','windterm','securecrt']){
  test('safety: '+kind+' import refresh retries only the catalog after a committed write',async t=>{
    const {page}=await open(t);
    const first=await page.evaluate(async kind=>{
      const bootstrap=sessionDock.bootstrap;
      window.reads=window.writes=0;
      sessionDock.importSessions=async()=>{writes++;return {added:1,skipped:[],warnings:['확인 필요']};};
      sessionDock.bootstrap=async(...args)=>{
        if(++reads===1)throw Error('일시 오류');
        const result=await bootstrap(...args);
        return {...result,sessions:[...result.sessions,{...result.sessions[0],id:'imported',name:'추가됨'}]};
      };
      window.importResult=qa.importSessions(kind).catch(e=>e.message);
      for(let i=0;i<50&&!document.getElementById('message-dialog').open;i++)await new Promise(r=>setTimeout(r,5));
      return document.getElementById('message-body').textContent;
    },kind);
    assert.match(first,/1개 세션을 가져왔/);
    assert.match(first,/중복/);assert.match(first,/확인 필요/);
    await page.evaluate(()=>document.getElementById('message-ok').click());
    await page.evaluate(()=>importResult);
    assert.deepEqual(await page.evaluate(()=>[reads,writes,qa.state.sessions.filter(s=>s.id==='imported').length]),[2,1,1]);
  });
}

test('safety: successive imports replace stale success on failure and cancel without sharing status across formats',async t=>{
  const {page}=await open(t);
  const states=await page.evaluate(async()=>{
    const result=document.getElementById('session-data-result'),csv=document.getElementById('csv-result');
    const snapshot=()=>[result.dataset.state,result.getAttribute('role'),result.textContent,csv.textContent];
    qa.openSettings();
    const gate=Promise.withResolvers(),calls=[];
    sessionDock.importSessions=async kind=>{
      calls.push(kind);
      if(calls.length===1)return {added:1};
      if(calls.length===2)return gate.promise;
      return null;
    };
    const first=qa.importSessions('file');
    while(!document.getElementById('message-dialog').open)await new Promise(r=>setTimeout(r,5));
    document.getElementById('message-ok').click();await first;
    const success=snapshot();
    csv.dataset.state='success';csv.textContent='이전 CSV 성공';
    const second=qa.importSessions('windterm').catch(()=>{});
    await qa.importSessions('file');
    const waiting=snapshot();
    gate.reject(Object.assign(Error('ENOSPC hidden-path'),{code:'ENOSPC'}));await second;
    document.getElementById('toasts').replaceChildren();
    const failure=snapshot();
    document.getElementById('settings-dialog').close();qa.openSettings();
    const reopened=snapshot();
    await qa.importSessions('file');
    const cancel=snapshot();
    return {success,waiting,failure,reopened,cancel,calls};
  });
  assert.equal(states.success[0],'success');
  assert.notEqual(states.waiting[0],'success');
  assert.deepEqual(states.failure.slice(0,2),['error','alert']);
  assert.match(states.failure[2],/공간/);
  assert.doesNotMatch(states.failure[2],/hidden-path/);
  assert.equal(states.failure[3],'');
  assert.notEqual(states.reopened[0],'success');
  assert.equal(states.cancel[0],'info');
  assert.match(states.cancel[2],/취소/);
  assert.deepEqual(states.calls,['file','windterm','file']);
});

test('safety: CSV disk errors replace a previous success and remain distinct from cancellation',async t=>{
  const {page}=await open(t);
  const results=await page.evaluate(async()=>{
    qa.openSettings();
    const result=document.getElementById('csv-result');
    const run=async id=>{
      document.getElementById(id).click();
      while(document.getElementById('import-csv').disabled)await new Promise(r=>setTimeout(r,5));
      return [result.dataset.state,result.textContent];
    };
    const disk=async()=>{throw Error("Error invoking remote method 'sessions:csv-apply': Error: ENOSPC: SECRET");};
    sessionDock.saveSampleCsv=async()=>({saved:true});
    const success=await run('save-sample-csv');
    sessionDock.previewCsv=async()=>({token:'test',sessions:[],mapping:'name'});
    await run('import-csv');
    sessionDock.applyCsv=disk;
    const error=await run('csv-apply');
    sessionDock.previewCsv=async()=>null;
    return [success,error,await run('import-csv')];
  });
  assert.equal(results[0][0],'success');
  assert.equal(results[1][0],'error');
  assert.match(results[1][1],/공간.*(실패|못했).*확보/);assert.doesNotMatch(results[1][1],/SECRET|형식|권한/);
  assert.equal(results[2][0],'info');assert.match(results[2][1],/취소/);
});

test('safety: import identifies read and write stages and ignores errno in a filename',async t=>{
  const {page}=await open(t);
  const stages=await page.evaluate(async()=>{
    qa.openSettings();
    const observed=[];
    for(const type of ['file','windterm']){
      for(const reason of ['ERR_SESSION_SOURCE_ACCESS','ERR_SESSION_STORE_ACCESS','ENOENT: missing SECRET/EACCES/ENOSPC.json']){
        sessionDock.importSessions=async()=>{throw Error("Error invoking remote method 'sessions:import': Error: "+reason);};
        await qa.importSessions(type);
        observed.push(document.getElementById('session-data-result').textContent);
      }
    }
    return observed;
  });
  for(let i=0;i<stages.length;i+=3){
    assert.match(stages[i],/원본.*읽기 권한.*다시 시도/);
    assert.match(stages[i+1],/세션 저장소.*쓰기 권한.*다시 시도/);
    assert.doesNotMatch(stages[i]+stages[i+1],/형식|공간|SECRET/);
    assert.doesNotMatch(stages[i+2],/권한|공간|SECRET/);
  }
});

test('safety: a pending session deletion protects the draft, then unlocks on rejection', async t => {
  const {page} = await open(t);
  page.setDefaultTimeout(4000);
  await page.evaluate(() => {
    window.pending = Promise.withResolvers();
    window.deletes = [];
    sessionDock.deleteSession = (...args) => { deletes.push(args); return pending.promise; };
    qa.openSession(qa.state.sessions[0]);
  });
  await page.fill('#session-form [name=name]', '편집 중');
  await page.locator('#delete-session').evaluate(node => node.click());
  await page.locator('#message-ok').evaluate(node => node.click());
  await page.waitForFunction(() => deletes.length === 1, null, {polling:10, timeout:4000});
  await page.keyboard.press('Escape');
  const protectedDraft = await page.evaluate(() => {
    const dialog = document.getElementById('session-dialog');
    const form = document.getElementById('session-form');
    const result = [dialog.open, form.inert, deletes[0][0] === qa.state.sessions[0].id, deletes[0][1] === qa.state.sessions[0].updatedAt];
    pending.reject(Error('삭제 실패'));
    return result;
  });
  assert.deepEqual(protectedDraft, [true, true, true, true]);
  await page.waitForFunction(() => !document.getElementById('session-form').inert, null, {polling:10, timeout:4000});
  assert.equal(await page.innerText('#session-form-error'), '삭제 실패');
  assert.equal(await page.inputValue('#session-form [name=name]'), '편집 중');
  await page.locator('#delete-session').evaluate(node => node.click());
  await page.locator('#message-cancel').evaluate(node => node.click());
  assert.equal(await page.evaluate(() => deletes.length), 1);
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#session-dialog'), false);
});

test('safety: session deletion retries a failed catalog refresh without repeating the deletion', async t => {
  const {page} = await open(t);
  page.setDefaultTimeout(4000);
  await page.evaluate(() => {
    const bootstrap = sessionDock.bootstrap;
    window.reads = window.writes = 0;
    sessionDock.deleteSession = async () => { writes++; };
    sessionDock.bootstrap = async () => {
      if (++reads === 1) throw Error('일시적 오류');
      const data = await bootstrap();
      return {...data, sessions:data.sessions.slice(1)};
    };
    qa.openSession(qa.state.sessions[0]);
  });
  await page.locator('#delete-session').evaluate(node => node.click());
  await page.locator('#message-ok').evaluate(node => node.click());
  await page.waitForFunction(() => reads > 0 && !document.getElementById('session-form').inert, null, {polling:10, timeout:4000});
  assert.deepEqual(await page.evaluate(() => [writes,reads,qa.state.sessions.length,document.getElementById('session-dialog').open]), [1,2,7,false]);
});

test('safety: a late tree deletion keeps the next selection', async t => {
  const {page} = await open(t);
  page.setDefaultTimeout(4000);
  await page.evaluate(() => {
    const bootstrap = sessionDock.bootstrap;
    window.pending = Promise.withResolvers();
    sessionDock.deleteSessions = async ids => {
      await pending.promise;
      sessionDock.bootstrap = async () => {
        const data = await bootstrap();
        return {...data,sessions:data.sessions.filter(s => !ids.includes(s.id))};
      };
    };
  });
  const rows = page.locator('.session-row');
  await rows.nth(0).evaluate(node => node.click());
  await rows.nth(0).press('Delete');
  await page.locator('#message-ok').evaluate(node => node.click());
  await rows.nth(1).evaluate(node => node.click());
  const next = await page.evaluate(() => {const selected=qa.state.selected; pending.resolve(); return selected;});
  await page.waitForFunction(() => qa.state.sessions.length === 7, null, {polling:10, timeout:4000});
  assert.ok(next);
  assert.deepEqual(await page.evaluate(() => [qa.state.selected,...qa.state.selection]), [next,next]);
});

test('safety: a delayed folder deletion retains a newly selected folder and retries only the read', async t => {
  const {page} = await open(t);
  await page.evaluate(async () => {
    const bootstrap = sessionDock.bootstrap;
    window.pending = Promise.withResolvers();
    window.reads = window.writes = 0;
    sessionDock.bootstrap = async () => ({...await bootstrap(), folders:['서울','부산']});
    await qa.refreshData();
    sessionDock.planFolderDeletion = async path => ({path, folderCount:0, sessionCount:0, sessionIds:[], revision:'v1'});
    sessionDock.deleteFolder = async (path, rev) => {
      if (path !== '서울' || rev !== 'v1') throw Error('잘못된 폴더');
      writes++;
      await pending.promise;
      sessionDock.bootstrap = async () => {
        if (++reads === 1) throw Error('목록 오류');
        return {...await bootstrap(), folders:['부산']};
      };
    };
  });
  const old = page.locator('.folder-heading[data-folder-path="서울"]');
  await old.evaluate(node => node.click());
  await old.press('Delete');
  await page.locator('#message-ok').evaluate(node => node.click());
  await page.locator('.folder-heading[data-folder-path="부산"]').evaluate(node => node.click());
  await page.evaluate(() => pending.resolve());
  await page.waitForFunction(() => reads > 0, null, {polling:10, timeout:4000});
  assert.deepEqual(await page.evaluate(() => [writes,reads,qa.state.selectedFolder,qa.state.folders]), [1,2,'부산',['부산']]);
});

for (const [formId, method] of [['session', 'saveSession'], ['folder', 'saveFolder'],
  ['rename-session', 'saveSession'], ['move-session', 'moveSessions']]) {
  test('safety: a slow catalog refresh does not lock the next '+formId+' editor', async t => {
    const {page} = await open(t);
    await page.evaluate(({formId, method}) => {
      const bootstrap = sessionDock.bootstrap;
      window.reading = false;
      window.read = Promise.withResolvers();
      sessionDock.bootstrap = async (...args) => {
        reading = true;
        await read.promise;
        return bootstrap(...args);
      };
      sessionDock[method] = async () => formId === 'folder' ? '저장한 폴더' : qa.state.sessions[0];
      window.reopen = item => {
        if (formId === 'session') qa.openSession(item);
        else if (formId === 'folder') qa.openFolder();
        else if (formId === 'rename-session') qa.openSessionRename(item);
        else qa.openSessionMove(item);
      };
      window.form = document.getElementById(formId+'-form');
      reopen(qa.state.sessions[0]);
      if (form.elements.name) form.elements.name.value = '첫 편집';
      form.requestSubmit();
    }, {formId, method});
    await page.waitForFunction(() => reading && !form.closest('dialog').open, null, {polling:10, timeout:4000});
    const next = await page.evaluate(() => {
      reopen(qa.state.sessions[1]);
      const state = [form.inert, form.querySelector('[type=submit]').disabled];
      read.resolve();
      return state;
    });
    assert.deepEqual(next, [false, false]);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => form.closest('dialog').open), false);
  });
}

for (const kind of ['session', 'folder']) {
  test('a delayed ' + kind + ' drop keeps the next selection and search and retries only the catalog', async t => {
    const {page} = await open(t);
    const result = await page.evaluate(async kind => {
      const {state} = qa, bootstrap = sessionDock.bootstrap;
      sessionDock.bootstrap = async () => ({...await bootstrap(), folders:['서울','부산']});
      await qa.refreshData();
      const finish = Promise.withResolvers();
      let writes = 0, reads = 0;
      sessionDock[kind === 'session' ? 'moveSessions' : 'saveFolder'] = async () => {
        writes++;
        await finish.promise;
        sessionDock.bootstrap = async () => {
          if (++reads === 1) throw Error('목록 오류');
          const data = await bootstrap();
          if (kind === 'folder') return {...data,folders:['부산','부산/서울']};
          return {...data,folders:['서울','부산'],sessions:data.sessions.map((s,i) => i ? s : {...s,folder:'부산'})};
        };
        return '부산/서울';
      };
      const drag = {bubbles:true,cancelable:true,dataTransfer:new DataTransfer()};
      document.querySelector(kind === 'session' ? '.session-row' : '[data-folder-path="서울"]').dispatchEvent(new DragEvent('dragstart',drag));
      document.querySelector('[data-folder-path="부산"]').dispatchEvent(new DragEvent('drop',drag));
      const next = document.querySelectorAll('.session-row')[1];
      next.click();
      const selected = state.selected;
      const search = document.getElementById('session-search');
      search.value = '장비1';
      search.dispatchEvent(new Event('input'));
      finish.resolve();
      for (let i = 0; state.treeMoveBusy && i < 150; i++) await new Promise(resolve=>setTimeout(resolve,5));
      return {writes,reads,busy:state.treeMoveBusy,selected:!!selected && state.selected === selected && state.selection.has(selected),
        search:search.value, message:document.getElementById('toasts').textContent};
    },kind);
    assert.deepEqual(result,{writes:1,reads:2,busy:false,selected:true,search:'장비1',message:kind === 'session' ? '1개 세션을 이동했습니다.' : '폴더를 이동했습니다.'});
  });
}

test('a delayed session close cannot clear a newly opened key draft', async t => {
  const runner = await chromium.launch({args:['--disable-gpu','--disable-webgl']});
  t.after(() => runner.close());
  const {page} = await open(t, runner);
  const next = await page.evaluate(async () => {
    qa.openSession();
    const dialog = document.getElementById('session-dialog'), form = document.getElementById('session-form');
    const closed = new Promise(resolve => dialog.addEventListener('close', resolve, {once:true}));
    dialog.close();
    qa.openSession({authType:'key'});
    form.elements.passphrase.value = 'new-key-draft';
    await closed;
    return form.elements.passphrase.value;
  });
  assert.equal(next, 'new-key-draft');
});

for (const [method, action] of [['saveFolder','저장'], ['saveSession','변경'], ['moveSessions','이동'], ['deleteSession','삭제']]) {
  test('a committed '+method+' warns against repeating the specific action if both reads fail', async t => {
    const {page} = await open(t);
    await page.evaluate(method => {
      const session = qa.state.sessions[0];
      window.writes = window.reads = 0;
      sessionDock[method] = async () => { writes++; return method === 'saveFolder' ? '부산' : session; };
      sessionDock.bootstrap = async () => { reads++; throw Error('목록 오류'); };
      if (method === 'deleteSession') {
        qa.openSession(session);
        document.getElementById('delete-session').click();
        document.getElementById('message-ok').click();
        return;
      }
      if (method === 'saveFolder') qa.openFolder();
      else if (method === 'saveSession') qa.openSessionRename(session);
      else qa.openSessionMove(session);
      const form = document.querySelector('dialog[open] form');
      if (form.elements.name) form.elements.name.value = '부산';
      form.requestSubmit();
    }, method);
    await page.waitForFunction(() => document.getElementById('toasts').textContent.includes('목록을 갱신'), null, {polling:10, timeout:4000});
    const result = await page.evaluate(() => [writes,reads,document.getElementById('toasts').textContent]);
    assert.deepEqual(result.slice(0,2), [1,2]);
    assert.match(result[2], new RegExp(action+'했습니다.*다시 '+action+'하지 말고.*다시 실행'));
  });
}
