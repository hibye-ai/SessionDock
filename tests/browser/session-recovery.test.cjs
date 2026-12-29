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
      '\nwindow.qa={get finder(){return sessionFinder;},state,restoreWorkspace,activateTerminal,setSplit,closeTerminals,closeTerminal,openSession,refreshData,reconnectTerminal,pasteClipboard,openSnippet,openSettings,applySettings,connectSession,sendCommand,openFolder,openSessionRename,openSessionMove,importSessions};' },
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

test('automatic scrollback survives a large write, reflow, settings and reconnect', async t => {
  const { page } = await open(t);
  const result = await page.evaluate(async () => {
    await qa.restoreWorkspace({ sessionIds: [qa.state.sessions[0].id], activeIndex: 0 });
    const c = [...qa.state.connections.values()][0], term = c.terminal;
    term.resize(117, 5);
    const record = 'FIRST' + 'x'.repeat(175);
    await new Promise(resolve => term.write((record + '\r\n').repeat(55000), resolve));
    const normal = () => term._core._bufferService.buffers.normal;
    const snapshot = () => ({ length: normal().lines.length, first: normal().lines.get(0).translateToString(true), early: Array.from({length: Math.min(20, normal().lines.length)}, (_, i) => normal().lines.get(i).translateToString(true)).join('\n'), capacity: normal().lines.maxLength });
    const before = snapshot();
    term.resize(78, 5);
    const narrow = snapshot();
    term.resize(117, 5);
    const wide = snapshot();
    qa.applySettings();
    const afterSettings = snapshot();
    await qa.reconnectTerminal(c);
    await new Promise(resolve => term.write('', resolve));
    const afterReconnect = snapshot();
    return { before, narrow, wide, afterSettings, afterReconnect };
  });
  assert.ok(result.before.length > 100000, JSON.stringify(result));
  assert.ok(result.narrow.length > result.before.length, JSON.stringify(result));
  for (const key of ['before', 'narrow', 'wide', 'afterSettings', 'afterReconnect']) {
    assert.equal(result[key].first, result.before.first, key);
    assert.match(result[key].early, /FIRST/, key);
  }
  assert.ok(result.afterSettings.length >= result.wide.length);
  assert.ok(result.afterReconnect.length >= result.wide.length);
});

test('automatic scrollback does not grow capacity on repeated height changes with no history', async t => {
  const { page } = await open(t);
  const result = await page.evaluate(async () => {
    await qa.restoreWorkspace({ sessionIds: [qa.state.sessions[0].id], activeIndex: 0 });
    const term = [...qa.state.connections.values()][0].terminal;
    term.resize(117, 5);
    const initial = term.options.scrollback;
    for (let i = 0; i < 50; i++) { term.resize(117, 50); term.resize(117, 5); }
    return { initial, final: term.options.scrollback };
  });
  assert.equal(result.final, result.initial);
});

test('line-number gutter keeps the grid stable while long records cross digit boundaries', async t => {
  const { page } = await open(t);
  const result = await page.evaluate(async () => {
    await qa.restoreWorkspace({ sessionIds: [qa.state.sessions[0].id], activeIndex: 0 });
    const c = [...qa.state.connections.values()][0], term = c.terminal, gutter = c.gutter;
    gutter.configure({ terminalLineNumbers: true, terminalTimestamps: false });
    const settle = () => new Promise(resolve => setTimeout(resolve, 50));
    gutter.render(); c.fit.fit(); await settle();
    const initialCols = term.cols, width = gutter.element.style.width, widths = [];
    const write = text => new Promise(resolve => term.write(text, resolve));
    const record = n => `ID${String(n).padStart(5, '0')}` + 'x'.repeat(170) + 'SUFFIX\r\n';
    let done = 0;
    for (const target of [4, 49, 499, 4999, 55000]) {
      let batch = '';
      while (done < target) batch += record(++done);
      await write(batch + 'SPLIT' + 'z'.repeat(115));
      gutter.render(); c.fit.fit(); await settle();
      widths.push([term.cols, gutter.element.style.width]);
      await write('z'.repeat(60) + 'TAIL\r\n');
    }
    const b = term.buffer.normal;
    let text = '';
    for (let i = 0; i < b.length; i++) text += b.getLine(i).translateToString(true);
    const ids = (text.match(/ID\d{5}/g) || []).length;
    const suffixes = (text.match(/SUFFIX/g) || []).length;
    const tails = (text.match(/TAIL/g) || []).length;
    gutter.trimmedRows = 10000000; gutter.revision++; gutter.render();
    const large = { width: gutter.element.style.width, text: gutter.rows[0].numberTextNode.textContent, transform: gutter.rows[0].numberTextNode.style.transform };
    gutter.configure({ terminalLineNumbers: false, terminalTimestamps: true });
    gutter.render();
    const timeOnly = gutter.element.style.width;
    return { initialCols, width, widths, ids, suffixes, tails, large, timeOnly };
  });
  assert.equal(result.width, '8ch');
  for (const [cols, width] of result.widths) { assert.equal(cols, result.initialCols); assert.equal(width, result.width); }
  assert.equal(result.ids, 55000); assert.equal(result.suffixes, 55000); assert.equal(result.tails, 5);
  assert.equal(result.large.width, result.width); assert.match(result.large.text, /^\d{8,}$/); assert.match(result.large.transform, /scaleX/);
  assert.notEqual(result.timeOnly, result.width);
});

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
    fs.mkdirSync(process.env.SD_UNSLOP_SCREENSHOTS,{recursive:true});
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
    window.writes=[];window.names=[a.name,b.name];
    sessionDock.input=async(id,cmd)=>{if(id===b.id)throw Error('IPC');writes.push(cmd);};
    window.send=cmd=>{window.sending=qa.sendCommand(cmd,true).catch(e=>e.message);};
    send('show clock');
  });
  await page.evaluate(()=>document.querySelector("#message-ok").click());
  assert.match(await page.evaluate(()=>sending),/전송 수락/);
  await page.evaluate(async()=>{
    const a=[...qa.state.connections.values()][0];
    sessionDock.connect=async()=>({id:'replacement'});
    await qa.reconnectTerminal(a);a.status='connected';window.rec=a;qa.activateTerminal(a.id);
  });
  for(const [override,command,warning] of [[{},'show clock',true],[{},'show time',false],[{host:'127.0.0.8'},'show clock',false],
    [{port:2222},'show clock',false],[{protocol:'telnet'},'show clock',false],[{sessionId:'other'},'show clock',false]]){
    await page.evaluate(({override,command})=>{
      window.original??={sessionId:rec.sessionId,host:rec.host,port:rec.port,protocol:rec.protocol};
      Object.assign(rec,original,override);send(command);
    },{override,command});
    await page.waitForSelector('#message-dialog[open]');
    const [first,second]=await page.evaluate(()=>names);
    const statuses=await page.locator('#message-body .command-recipient').evaluateAll(rows=>Object.fromEntries(
      rows.map(row=>[row.querySelector('.recipient-name').textContent,row.querySelector('.recipient-result')?.textContent||''])));
    assert.deepEqual(statuses,{[first]:warning?'이전 전송 수락':'',[second]:command==='show clock'?'이전 전송 미확인':''});
    assert.equal((await page.innerText('#message-body')).includes('중복 실행'),command==='show clock');
    await page.locator('#message-cancel').evaluate(e=>e.click());await page.evaluate(()=>sending);
    await page.evaluate(cmd=>{window.sending=qa.sendCommand(cmd,false,'active','전송 확인',true);},command);
    await page.waitForSelector('#message-dialog[open]');
    assert.deepEqual(await page.locator('#message-body .recipient-name').allTextContents(),[first]);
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

test('safety: duplicate tabs require a clear notice and do not lose separate delivery results',async t=>{
  const {page}=await open(t);
  await page.evaluate(async()=>{
    const id=qa.state.sessions[0].id;
    let index=0;sessionDock.connect=async()=>({id:'tab-'+(++index)});
    await qa.restoreWorkspace({sessionIds:[id,id],activeIndex:0});
    const [a,b]=[...qa.state.connections.values()];
    a.status=b.status='connected';window.firstId=a.id;
    window.writes=[];
    sessionDock.input=async(key,cmd)=>{writes.push([key,cmd]);if(key===b.id)throw Error('IPC');};
    window.send=(all=true)=>{window.sending=qa.sendCommand('once',all).catch(e=>e.message);};
    send();
  });
  const body=page.locator('#message-body');
  assert.match(await body.innerText(),/같은 대상.*2회/);
  assert.deepEqual(await page.evaluate(()=>writes),[]);
  await page.locator('#message-ok').evaluate(e=>e.click());assert.match(await page.evaluate(()=>sending),/미확인/);
  await page.evaluate(()=>send());await page.waitForSelector('#message-dialog[open]');
  assert.deepEqual(await body.locator('.recipient-result').allTextContents(),['이전 전송 수락','이전 전송 미확인']);
  await page.locator('#message-cancel').evaluate(e=>e.click());await page.evaluate(()=>sending);
  await page.evaluate(()=>{qa.activateTerminal(firstId);send(false);});
  await page.locator('#message-ok').evaluate(e=>e.click());await page.evaluate(()=>sending);
  await page.evaluate(()=>send());await page.waitForSelector('#message-dialog[open]');
  assert.match(await body.innerText(),/중복 실행/);
  assert.match(await body.locator('.command-recipient').nth(1).innerText(),/미확인/);
  await page.locator('#message-cancel').evaluate(e=>e.click());await page.evaluate(()=>sending);
  assert.equal(await page.evaluate(()=>writes.length),3);
});

test('safety: changing only the recipient name while reviewing cancels the command',async t=>{
  const {page}=await open(t);
  await page.evaluate(async()=>{
    await qa.restoreWorkspace({sessionIds:[qa.state.sessions[0].id],activeIndex:0});
    const a=qa.state.connections.get(qa.state.active);a.status='connected';
    window.writes=[];sessionDock.input=async(id,cmd)=>writes.push(cmd);
    window.sending=qa.sendCommand('once',false,'active','전송 확인',true).catch(e=>e.message);
    a.name='다른 장비';
  });
  await page.locator('#message-ok').evaluate(e=>e.click());
  assert.match(await page.evaluate(()=>sending),/변경/);assert.deepEqual(await page.evaluate(()=>writes),[]);
});


test('safety: different profiles sharing a route show repeat counts and synchronous IPC errors stay visible',async t=>{
  const {page}=await open(t);
  await page.evaluate(async()=>{
    await qa.restoreWorkspace({sessionIds:qa.state.sessions.slice(0,2).map(s=>s.id),activeIndex:0});
    const [a,b]=[...qa.state.connections.values()];
    a.status=b.status='connected';b.host=a.host;b.username=a.username;
    window.writes=[];sessionDock.input=id=>{writes.push(id);throw Error('IPC');};
    window.send=()=>{window.sending=qa.sendCommand('once',true).catch(e=>e.message);};send();
  });
  const body=page.locator('#message-body');
  assert.match(await body.innerText(),/같은 대상.*2회/);
  assert.equal(await body.locator('.recipient-duplicate').count(),2);
  await page.locator('#message-ok').evaluate(e=>e.click());
  const error=await page.evaluate(()=>sending);
  assert.doesNotMatch(error,/일부|IPC/);assert.match(error,/미확인.*장비0.*장비1/);
  await page.evaluate(()=>send());await page.waitForSelector('#message-dialog[open]');
  assert.deepEqual(await body.locator('.recipient-result').allTextContents(),['이전 전송 미확인','이전 전송 미확인']);
  await page.locator('#message-cancel').evaluate(e=>e.click());await page.evaluate(()=>sending);
  assert.equal(await page.evaluate(()=>writes.length),2);
});

for(const mutate of ['host','username','jumpSessionId'])test('workspace restore rechecks the initial '+mutate+' before opening the next tab',async t=>{
  const {page}=await open(t);
  const state=await page.evaluate(async field=>{
    const sessionIds=qa.state.sessions.slice(0,2).map(s=>s.id),calls=[];
    const base=sessionDock.connect;
    sessionDock.connect=async(id,options)=>{
      calls.push(id);
      if(id===sessionIds[0])qa.state.sessions[1][field]='changed.example';
      return base(id,options);
    };
    let message='';
    try{await qa.restoreWorkspace({sessionIds,activeIndex:1});}catch(e){message=e.message;}
    return {calls,first:sessionIds[0],message,restoring:qa.state.restoringWorkspace};
  },mutate);
  assert.deepEqual(state.calls,[state.first]);assert.match(state.message,/변경|바뀌/);assert.equal(state.restoring,false);
});

test('workspace restore surfaces a concurrent request instead of claiming a second restore',async t=>{
  const {page}=await open(t);
  const message=await page.evaluate(async()=>{
    const sessionIds=qa.state.sessions.slice(0,2).map(s=>s.id);
    const gate=Promise.withResolvers(),base=sessionDock.connect;
    sessionDock.connect=async(...args)=>{await gate.promise;return base(...args);};
    const first=qa.restoreWorkspace({sessionIds,activeIndex:0});
    let message='';
    try{await qa.restoreWorkspace({sessionIds:sessionIds.slice(1),activeIndex:0});}catch(e){message=e.message;}
    gate.resolve();await first;return message;
  });
  assert.match(message,/복원.*중|열고 있/);
});

for (const [button,method,name] of [['browse-log-directory','chooseLogDirectory','logDirectory'],['browse-update-directory','chooseUpdateDirectory','updateDirectory'],['browse-key','chooseKey','privateKeyPath']]) {
  for (const scenario of ['reopen','manual edit','newer selection','save']) test('settings draft protects '+name+' from a delayed picker after '+scenario, async t => {
    const { page } = await open(t);
    const result=await page.evaluate(async ({button,method,name,scenario})=>{
      const key=name==='privateKeyPath', editor=key?'session':'settings';
      const dialog=document.getElementById(editor+'-dialog'), form=document.getElementById(editor+'-form');
      const field=form.elements[name], pick=()=>document.getElementById(button).click();
      const begin=()=>{
        if(key) qa.openSession({authType:'key',privateKeyPath:'/current'});
        else { qa.openSettings(); if(name==='updateDirectory') document.getElementById('update-local-folder').click(); }
      };
      let release;
      sessionDock[method]=()=>new Promise(resolve=>{release=resolve;});
      begin(); pick();
      if(scenario==='reopen'){dialog.close(); begin();}
      if(scenario==='manual edit'){field.value='/new';field.dispatchEvent(new Event('input',{bubbles:true}));}
      if(scenario==='newer selection'){sessionDock[method]=async()=>'/new';pick();await Promise.resolve();}
      if(scenario==='save')form.inert=true;
      const expected=field.value;
      release('/stale'); await new Promise(resolve=>setTimeout(resolve,0));
      return {expected,actual:field.value};
    },{button,method,name,scenario});
    if(scenario==='newer selection')assert.equal(result.expected,'/new');
    assert.equal(result.actual,result.expected);
  });
}

test('settings draft invalidates log preview immediately and toggles timestamps before the next request',async t=>{
  const {page}=await open(t);
  const result=await page.evaluate(async()=>{
    let release;
    sessionDock.logPreview=()=>new Promise(resolve=>{release=resolve;});
    qa.openSettings();
    const form=document.getElementById('settings-form');
    const edit=(name,value)=>{const f=form.elements[name];f.value=value;f.dispatchEvent(new Event('input',{bubbles:true}));};
    sessionDock.logPreview=async input=>input.logDirectory+'/current.log';
    edit('logDirectory','/updated'); edit('logFormat','raw');
    release('/old/secret.log'); await Promise.resolve();
    return {disabled:form.elements.logTimestamps.disabled,preview:document.getElementById('log-filename-preview').textContent};
  });
  assert.doesNotMatch(result.preview,/secret/);
  assert.equal(result.disabled,true);
  await page.waitForFunction(()=>document.getElementById('log-filename-preview').textContent==='/updated/current.log',null,{polling:20,timeout:2500});
});

test('settings draft suppresses delayed errors from opening the previous log folder', async t=>{
  const {page}=await open(t);
  const message=await page.evaluate(async()=>{
    let reject;
    sessionDock.showLogs=()=>new Promise((_,fail)=>{reject=fail;});
    qa.openSettings(); document.getElementById('settings-open-logs').click();
    document.getElementById('settings-dialog').close(); qa.openSettings();
    reject(Error('/private/data')); await new Promise(resolve=>setTimeout(resolve,0));
    return document.getElementById('settings-open-logs-error').textContent;
  });
  assert.equal(message,'');
});

test('settings draft reveals the first invalid tab and accepts stored scrollback values',async t=>{
  const {page}=await open(t);
  const state=await page.evaluate(()=>{
    qa.openSettings(); const form=document.getElementById('settings-form'), fields=form.elements;
    fields.fontSize.value=''; fields.logFilenameTemplate.value='';
    form.requestSubmit();
    const first=document.activeElement.name,page=document.querySelector('[data-settings-page].selected').dataset.settingsPage;
    fields.scrollback.value='';const empty=fields.scrollback.validity.valid;
    fields.scrollback.value='2500';const custom=fields.scrollback.validity.valid;
    return {page,first,empty,custom};
  });
  assert.deepEqual(state,{page:'terminal',first:'fontSize',empty:false,custom:true});
});

for (const [message,tab,field,pattern] of [
  ['지원하지 않는 로그 변수: {date2}','logging','logFilenameTemplate',/로그 변수/],
  ['로그 저장 폴더는 절대 경로로 지정해 주세요.','logging','logDirectory',/로그 저장/],
  ['업데이트 폴더에 접근할 수 없습니다. 경로와 접근 권한을 확인하세요.','updates','updateDirectory',/접근/],
  ['EACCES: permission denied, rename /private/a.json',null,null,/권한/],
  ['ENOSPC: no space left on device, write /private/a.json',null,null,/공간/]
]) test('settings draft routes save errors without exposing OS paths '+message.split(':')[0],async t=>{
  const {page}=await open(t);
  await page.evaluate(message=>{
    sessionDock.saveSettings=async()=>{throw Error("Error invoking remote method 'settings:save': Error: "+message);};
    qa.openSettings(); document.getElementById('update-local-folder').click();
    document.getElementById('settings-form').requestSubmit();
  },message);
  await page.waitForFunction(()=>document.getElementById('settings-form-error').textContent,null,{polling:20,timeout:2500});
  const error=await page.textContent('#settings-form-error');
  assert.doesNotMatch(error,/private|Error invoking/);assert.match(error,pattern);
  if(tab){
    assert.equal(await page.locator('[data-settings-page].selected').getAttribute('data-settings-page'),tab);
    assert.equal(await page.evaluate(()=>document.activeElement.name),field);
  }
});

test('settings draft does not reuse the previous update source after applying a folder during a check', async t=>{
  const {page}=await open(t);
  await page.evaluate(()=>{
    sessionDock.checkUpdate=()=>new Promise(resolve=>{window.complete=()=>resolve({folder:null,candidate:{name:'old.zip',version:'9.9.9'},generation:1});});
    qa.openSettings();document.getElementById('update-check').click();
    document.getElementById('update-local-folder').click(); document.getElementById('update-directory').value='/source';
    document.getElementById('settings-form').requestSubmit();
  });
  await page.waitForFunction(()=>!document.getElementById('settings-dialog').open,null,{polling:20,timeout:3000});
  await page.evaluate(()=>{
    sessionDock.updateStatus=async()=>({folder:'/source',candidate:null,generation:2});
    qa.openSettings();complete();
  });
  await page.waitForFunction(()=>!document.getElementById('update-check').disabled,null,{polling:20,timeout:3000});
  assert.equal(await page.locator('#update-install').evaluate(e=>e.hidden),true);
  assert.doesNotMatch(await page.textContent('#update-result'),/9\.9\.9|확인 중/);
});

test('session editor focuses the host in quick connect and shows the timer fields used by Telnet', async t => {
  const { page } = await open(t);
  const result = await page.evaluate(() => {
    qa.openSession(null, true);
    const form = document.getElementById('session-form'), f = form.elements;
    const focused = document.activeElement.name;
    f.protocol.value = 'telnet'; f.protocol.dispatchEvent(new Event('change'));
    form.querySelector('details').open = true;
    return {focused, visible:[f.keepaliveInterval,f.handshakeTimeout,f.jumpSessionId].map(el=>!!el.offsetWidth),
      label:f.handshakeTimeout.labels[0].textContent.trim(), disabled:f.jumpSessionId.disabled};
  });
  assert.equal(result.focused, 'host');
  assert.deepEqual(result.visible,[true,true,false]);
  assert.doesNotMatch(result.label,/SSH/);
  assert.equal(result.disabled, true);
});

for (const protocol of ['ssh','telnet']) {
  test('session editor accepts the full Keepalive range and imported fractional spacing for '+protocol, async t => {
    const { page, store } = await open(t);
    const result = await page.evaluate(async protocol => {
      let writes = [];
      sessionDock.saveSession = async input => { writes.push(input); return qa.state.sessions[0]; };
      qa.openSession({protocol, name:'단말', host:'test.example', keepaliveInterval:86400, lineHeight:1.22, letterSpacing:0.25});
      document.getElementById('session-form').requestSubmit();
      return writes;
    },protocol);
    assert.equal(result.length,1);
    const saved = store.saveSession(result[0]);
    assert.equal(saved.keepaliveInterval,86400);
    assert.equal(saved.lineHeight,1.22); assert.equal(saved.letterSpacing,0.25);
  });
  test('session editor reveals an invalid time in collapsed advanced settings after switching to '+protocol, async t => {
    const { page } = await open(t);
    await page.evaluate(protocol=>{
      qa.openSession(qa.state.sessions[0]);
      const form = document.getElementById('session-form'), f = form.elements;
      f.handshakeTimeout.value = 1;
      f.protocol.value = protocol; f.protocol.dispatchEvent(new Event('change'));
      document.querySelector('[data-session-page="terminal"]').click();
      form.requestSubmit();
    },protocol);
    assert.ok(await page.locator('#session-form [name=handshakeTimeout]').isVisible());
    assert.equal(await page.evaluate(()=>document.activeElement.name),'handshakeTimeout');
  });
}

for(const [field, value, caption] of [
  ['name','   ','이름'],['host','user@example.test','호스트'], ['fontSize','7','크기'], ['lineHeight','0.5','줄 간격'],
  ['letterSpacing','-0.5','글자 간격'], ['scrollback','500','보관'], ['fontFamily','bad,font','글꼴'],
  ['tags','가'.repeat(129),'태그'], ['tags',Array(65).fill('항목').join(','),'태그']
]) test('session editor exposes the invalid field before saving '+field+' '+value.length, async t => {
  const { page } = await open(t);
  const result = await page.evaluate(([field,value])=>{
    window.calls = 0;
    sessionDock.saveSession = async () => {calls++; return qa.state.sessions[0];};
    qa.openSession(qa.state.sessions[0]);
    const form = document.getElementById('session-form');
    form.elements[field].value = value;
    form.requestSubmit();
    return {calls, active:document.activeElement.name, text:document.getElementById('session-form-error').innerText,
      visible:!!form.elements[field].offsetWidth};
  },[field,value]);
  assert.equal(result.calls,0); assert.equal(result.visible,true); assert.equal(result.active,field); assert.ok(result.text.includes(caption));
});

test('session editor marks duplicate forwarding endpoints, permits the other loopback and preserves focus on deletion', async t => {
  const { page } = await open(t);
  const result = await page.evaluate(()=>{
    const by = id=>document.getElementById(id), form = by('session-form'); let writes=[];
    sessionDock.saveSession = async input=>{writes.push(input); return qa.state.sessions[0];};
    qa.openSession(qa.state.sessions[0]);
    form.querySelector('details').open = true;
    const more = by('add-forward'), rows = by('forward-list').children;
    const add = () => {
      more.click(); const fields = rows[rows.length-1].querySelectorAll('input');
      fields[1].value = 4400; fields[3].value = 22;
      return fields;
    };
    const first=add(), last=add(); const focus = last[0] === document.activeElement;
    form.requestSubmit();
    const blocked = !writes.length && document.activeElement === last[1];
    last[0].value = '::1';
    const labels = [...last].map(el=>el.getAttribute('aria-label'));
    rows[1].querySelector('button').click(); const after = rows[0].contains(document.activeElement);
    rows[0].querySelector('button').click(); const back = document.activeElement===more;
    add(); add()[0].value='::1'; form.requestSubmit();
    return {focus,blocked,labels,after,back,writes:writes.map(s=>s.forwards.map(f=>f.bindHost))};
  });
  assert.deepEqual(result,{focus:true,blocked:true,labels:['로컬 주소','로컬 포트','대상 호스트','대상 포트'],
    after:true,back:true,writes:[['127.0.0.1','::1']]});
});

test('session editor rejects non-loopback binding, offers a correction, and caps forwarding rows', async t=>{
  const {page} = await open(t);
  const result = await page.evaluate(()=>{
    const by = id=>document.getElementById(id), form=by('session-form'); let calls=0;
    sessionDock.saveSession=async input=>{calls++; return qa.state.sessions[0];};
    qa.openSession(qa.state.sessions[0]);
    const more=by('add-forward'), list=by('forward-list');more.click();
    const fields=list.querySelectorAll('input'); fields[0].value='0.0.0.0'; fields[1].value=4022; fields[3].value=22;
    form.requestSubmit();
    const focused=fields[0]===document.activeElement, text=by('session-form-error').innerText;
    for(let i=0;i<33;i++) more.click();
    const count=list.children.length, disabled=more.disabled;
    list.lastElementChild.querySelector('button').click();
    return {calls,focused,text,count,disabled,enabled:!more.disabled};
  });
  assert.equal(result.calls,0); assert.ok(result.focused); assert.match(result.text,/127\.0\.0\.1/);
  assert.equal(result.count,32); assert.ok(result.disabled&&result.enabled);
});

for(const [code, hint] of [['ENOSPC','저장 공간'],['EACCES','권한'],['EIO','다시']]) {
  test('session editor preserves a failed draft without revealing local paths '+code, async t=>{
    const {page}=await open(t);
    await page.evaluate(code=>{
      sessionDock.saveSession = async()=>{throw Error("Error invoking remote method 'sessions:save': Error: "+code+": rename 'C:\\secret\\db'");};
      qa.openSession(qa.state.sessions[0]);
      const form=document.getElementById('session-form');form.elements.name.value='그대로';form.requestSubmit();
    },code);
    await page.waitForFunction(()=>!document.getElementById('session-form').inert,null,{polling:15,timeout:3000});
    const message=await page.innerText('#session-form-error');
    assert.ok(message.includes(hint),message);assert.doesNotMatch(message,/secret|rename|Error/);
    assert.equal(await page.inputValue('#session-form [name=name]'),'그대로');
  });
}


test('settings and session editor keep all pages, full port numbers and the footer reachable in small windows', async t => {
  const { page } = await open(t);
  for (const [width, height] of [[1280,800],[760,480],[640,360],[520,450],[420,420],[320,450]]) {
    await page.setViewportSize({ width, height });
    const problems = await page.evaluate(async () => {
      await document.fonts.ready;
      const problems = [];
      for (const section of ['settings','session']) {
        if (section === 'settings') qa.openSettings(); else qa.openSession();
        const dialog = document.getElementById(section + '-dialog');
        for (const tab of dialog.querySelectorAll('[data-' + section + '-page]')) {
          tab.click();
          const title = tab.textContent.trim();
          if (!tab.offsetWidth) problems.push(title + ' tab');
          if (section === 'session' && tab.dataset.sessionPage === 'connection') {
            dialog.querySelector('details').open = true;
            document.getElementById('add-forward').click();
            for (const input of document.querySelectorAll('#forward-list input')) {
              if (input.type === 'number') input.value = '65535';
              if (input.clientWidth < (input.type === 'number' ? 68 : 96) || input.scrollWidth > input.clientWidth + 1) {
                problems.push(input.dataset.field + ' input ' + input.clientWidth);
              }
            }
          }
          const footer = dialog.querySelector('[type=submit]').getBoundingClientRect();
          if (!footer.width || footer.right > innerWidth || footer.bottom > innerHeight || footer.top < 0) problems.push(title + ' footer');
          if (dialog.querySelector('.session-options-body').clientHeight < 60) problems.push(title + ' height');
          for (const el of [dialog,...dialog.querySelectorAll('*')]) {
            if (el.clientWidth && el.scrollWidth > el.clientWidth + 1 && !el.matches('input,select,option,textarea,pre')) {
              problems.push(title + ' overflow ' + (el.id || el.className || el.tagName));
            }
          }
        }
        dialog.close();
      }
      return problems;
    });
    assert.deepEqual(problems, [], width + 'x' + height + ' ' + JSON.stringify(problems));
  }
});


async function quickKeyFixture(t, change = '') {
  const { page, store } = await open(t);
  const savedInputs=[];
  await page.exposeFunction('saveLocal',input=>{savedInputs.push(input);return store.saveSession(input);});
  await page.exposeFunction('listLocal',()=>store.listSessions());
  const info=await page.evaluate(async change=>{
    const boot=sessionDock.bootstrap;
    sessionDock.bootstrap=async()=>{
      const data=await boot(), sessions=await listLocal(), last=sessions.at(-1);
      if (change==='missing') sessions.pop();
      if (change==='jump') sessions[0].host='192.0.2.199';
      if (change==='host') last.host='192.0.2.200';
      if (change==='username') last.username='another';
      if (change==='version') last.updatedAt='2020-01-02T00:00:00.000Z';
      if (change==='key') last.privateKeyPath='other.key';
      if (change==='auth') last.authType='agent';
      if (change==='account') last.credentialId=sessions[1].id;
      return {...data,sessions};
    };
    sessionDock.saveSession=saveLocal;
    window.sent=[];
    sessionDock.connect=async(id,options)=>{sent.push({id,options});return{id:'t1',sessionId:id};};
    qa.openSession(null,true);
    const form=document.getElementById('session-form'),f=form.elements;
    f.saveQuickSession.checked=true; f.saveQuickSession.dispatchEvent(new Event('change'));
    f.name.value='새 장비'; f.host.value='192.0.2.9'; f.username.value='once';
    f.authType.value='key'; f.authType.dispatchEvent(new Event('change'));
    f.privateKeyPath.value='local.key'; f.passphrase.value='one-use-fixture';
    if (change==='jump') f.jumpSessionId.value=qa.state.sessions[0].id;
    f.rememberPassphrase.checked=false;
    form.requestSubmit();
    return {secretDisabled:f.passphrase.disabled};
  },change);
  assert.equal(info.secretDisabled,false);
  await page.waitForFunction(()=>window.sent.length||document.querySelector('#toasts .error')||document.querySelector('#session-form-error')?.textContent||document.querySelector('#toasts .toast'),null,{polling:10,timeout:3000});
  await page.waitForFunction(()=>!document.querySelector('#session-form').inert,null,{polling:10,timeout:3000});
  const result=await page.evaluate(()=>{
    const c=qa.state.connections.get('t1');
    return {sent,profile:c?.profile,target:c?.openedTarget,field:document.querySelector('#session-form').elements.passphrase.value,
      error:document.querySelector('#toasts .error')?.textContent||document.querySelector('#session-form-error')?.textContent};
  });
  assert.equal(savedInputs.length,1,result.error);
  assert.equal(Object.hasOwn(savedInputs[0],'passphrase'),false);
  assert.equal(fs.readFileSync(store.filePath,'utf8').includes('one-use-fixture'),false);
  assert.equal(result.field,'');
  return {...result,saved:store.listSessions().find(s=>s.host==='192.0.2.9')};
}

test('saved quick key: use an unsaved passphrase exactly once and keep it out of tab metadata', async t=>{
  const {sent,saved,profile,target}=await quickKeyFixture(t);
  assert.equal(sent.length,1);assert.equal(sent[0].id,saved.id);
  assert.equal(sent[0].options.passphrase,'one-use-fixture');
  assert.equal(sent[0].options.expectedTarget.updatedAt,saved.updatedAt);
  assert.equal(sent[0].options.expectedTarget.privateKeyPath,'local.key');
  assert.ok(profile&&target);assert.doesNotMatch(JSON.stringify({profile,target,saved}),/one-use-fixture/);
});
for(const change of ['host','username','version','key','auth','account','jump','missing']) {
  test('saved quick key: block changed '+change+' between save and connect', async t=>{
    const {sent,saved,error}=await quickKeyFixture(t,change);
    assert.ok(saved);assert.equal(sent.length,0);assert.match(error,/저장.*연결/);
  });
}

test('saved quick key: a key path is required before submitting either form',async t=>{
  const {page}=await open(t);
  for (const quick of [true,false]) {
    const result=await page.evaluate(quick=>{
      qa.openSession(null,quick);
      const form=document.getElementById('session-form'),f=form.elements;
      f.name.value='Key';f.host.value='192.0.2.9';f.authType.value='key';f.authType.dispatchEvent(new Event('change'));
      f.privateKeyPath.value='  ';form.requestSubmit();
      const focus=document.activeElement.name,error=document.getElementById('session-form-error').textContent;
      document.getElementById('session-dialog').close();return {focus,error};
    },quick);
    assert.equal(result.focus,'privateKeyPath');assert.match(result.error,/개인키/);
  }
});

let editorBrowser;
after(async () => editorBrowser?.close());
async function interactiveEditor(t) {
  // Native clicks and checkbox changes require consecutive animation frames.
  editorBrowser ??= await chromium.launch({args:['--disable-gpu','--disable-webgl']});
  return open(t, editorBrowser);
}
async function sessionKeyEditor(t, {existing=true,available=true,quick=false}={}) {
  const {page}=await interactiveEditor(t);
  await page.evaluate(({existing,available,quick})=>{
    qa.state.encryptionAvailable=available;
    const data={...qa.state.sessions[0],authType:'key',privateKeyPath:'mock.key',rememberPassphrase:true,hasPassphrase:true};
    qa.openSession(existing?data:null,quick);
    const f=document.querySelector('#session-form').elements;
    if(!existing){f.authType.value='key';f.authType.dispatchEvent(new Event('change'));}
    window.saved=[];
    sessionDock.saveSession=async value=>{saved.push(value); return {...qa.state.sessions[0],...value};};
  },{existing,available,quick});
  const pick=name=>page.locator('#session-form [name='+name+']');
  const hint=()=>page.evaluate(()=>document.getElementById('session-key-hint')?.textContent || '');
  return {page,pick,hint};
}
test('key replacement: editing a session explains retention, removal and replacement while typing',async t=>{
  const {pick,hint}=await sessionKeyEditor(t);
  assert.match(await hint(),/유지/);
  await pick('privateKeyPath').fill('new.key');assert.match(await hint(),/경로.*삭제/);
  assert.doesNotMatch(await pick('passphrase').getAttribute('placeholder'),/유지/);
  await pick('privateKeyPath').fill(' mock.key ');assert.match(await hint(),/유지/);
  await pick('passphrase').fill('fixture-new');assert.match(await hint(),/암호 변경/);assert.doesNotMatch(await hint(),/fixture-new/);
  await pick('rememberPassphrase').uncheck();assert.match(await hint(),/삭제/);
  assert.equal(await pick('passphrase').isDisabled(),true);
  await pick('rememberPassphrase').check();assert.equal(await pick('passphrase').isEnabled(),true);
});
test('key replacement: explicitly removing a stored passphrase never submits the disabled secret',async t=>{
  const {page,pick,hint}=await sessionKeyEditor(t);
  await pick('passphrase').fill('fixture-new');
  await page.locator('#key-fields .password-toggle-button').click();
  await pick('clearPassphrase').evaluate(node=>{node.checked=true;node.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.equal(await pick('passphrase').isDisabled(),true);assert.equal(await pick('passphrase').getAttribute('type'),'password');
  assert.match(await hint(),/삭제/);
  await page.locator('#save-session').click();
  const inputs=await page.evaluate(()=>saved);
  assert.equal(inputs[0].clearPassphrase,true);assert.equal('passphrase' in inputs[0],false);
});
test('key replacement: new profile only accepts secrets for encrypted storage',async t=>{
  const {pick,hint}=await sessionKeyEditor(t,{existing:false});
  assert.equal(await pick('passphrase').isDisabled(),true);assert.match(await hint(),/연결할 때/);
  await pick('rememberPassphrase').check();assert.equal(await pick('passphrase').isEnabled(),true);
});
test('key replacement: unavailable encryption leaves the previous key intact and rejects new secrets',async t=>{
  const {pick,hint}=await sessionKeyEditor(t,{available:false});
  assert.equal(await pick('rememberPassphrase').isDisabled(),true);assert.equal(await pick('passphrase').isDisabled(),true);
  assert.match(await hint(),/유지/);assert.match(await hint(),/저장할 수 없/);
  await pick('privateKeyPath').fill('new.key');assert.match(await hint(),/삭제/);
});
test('key replacement: quick connection keeps one-use input available even without encryption',async t=>{
  const {pick,hint}=await sessionKeyEditor(t,{existing:false,available:false,quick:true});
  assert.equal(await pick('passphrase').isEnabled(),true);assert.match(await hint(),/이번 연결/);
  await pick('saveQuickSession').check();assert.equal(await pick('passphrase').isEnabled(),true);assert.match(await hint(),/이번 연결/);
  assert.equal(await pick('rememberPassphrase').isDisabled(),true);
});

async function sharedEditor(t) {
  const {page}=await interactiveEditor(t);
  await page.evaluate(() => {
    const boot=sessionDock.bootstrap;
    window.registry={ sources:[], adds:[], reads:0, picks:0, removes:[], refreshes:[] };
    sessionDock.bootstrap=async()=>{
      registry.reads++;
      if (registry.unavailable) throw Error('EACCES D:/private/store.json');
      return {...await boot(),sharedSources:structuredClone(registry.sources)};
    };
    sessionDock.addSharedSource=async input=>{
      registry.adds.push(input);
      if (registry.addDelay) await new Promise(resolve=>registry.finish=resolve);
      if (registry.error) throw Error(registry.error);
      const source={...input,id:'s'+registry.adds.length,count:2};
      registry.sources.push(source); return source;
    };
    sessionDock.chooseSharedFile=async()=>{registry.picks++;return new Promise(resolve=>registry.pick=resolve);};
    sessionDock.refreshSharedSource=async id=>{
      registry.refreshes.push(id);
      if (registry.error) {registry.sources.find(s=>s.id===id).error='파일을 읽을 수 없습니다.';throw Error(registry.error);}
      delete registry.sources.find(s=>s.id===id).error;
    };
    sessionDock.removeSharedSource=async id=>{registry.removes.push(id);registry.sources=[];return registry.removeResult??true;};
    window.editor=()=>{qa.openSettings();document.querySelector('[data-settings-page="shared"]').click();};
    window.draft=(name='운영',path='D:/shared/team.json')=>{
      for (const [key,value] of Object.entries({name,path})) {
        const field=document.getElementById('shared-source-'+key);
        field.value=value;field.dispatchEvent(new Event('input',{bubbles:true}));
      }
    };
    window.readDraft=()=>['name','path'].map(k=>document.getElementById('shared-source-'+k).value);
    window.press=(id='shared-add')=>document.getElementById(id).click();
    window.idle=()=>!document.getElementById('shared-add').disabled || !document.getElementById('shared-reload')?.classList.contains('hidden') && !!document.getElementById('shared-reload');
    editor();draft();
  });
  return page;
}

test('shared lists: late registration retains the next draft and blocks parallel submissions', async t=>{
  const page=await sharedEditor(t);
  await page.evaluate(()=>{registry.addDelay=true;press();press();draft('운영 2','D:/second.json');registry.finish();});
  await page.waitForFunction(()=>registry.reads===1&&idle());
  assert.deepEqual(await page.evaluate(()=>[readDraft(),registry.adds,qa.state.sharedSources.length]),
    [['운영 2','D:/second.json'],[{name:'운영',path:'D:/shared/team.json'}],1]);
});

for (const kind of ['input','reopen','cancel','name','long']) {
  test('shared lists: file picker '+kind,async t=>{
    const page=await sharedEditor(t);
    const result=await page.evaluate(async kind=>{
      draft('','');press('shared-browse');press('shared-browse');
      if (kind==='input') draft('','D:/typed.json');
      if (kind==='name') document.getElementById('shared-source-name').value='직접 입력';
      if (kind==='reopen') {document.getElementById('settings-dialog').close();editor();}
      registry.pick(kind==='cancel'?null:kind==='long'?'D:/'+'가'.repeat(184)+'.JSON':'D:/선택.json');
      await new Promise(resolve=>setTimeout(resolve,0));
      return [registry.picks,readDraft(),document.getElementById('shared-browse').disabled];
    },kind);
    assert.deepEqual(result,[1,({input:['','D:/typed.json'],reopen:['',''],cancel:['',''],name:['직접 입력','D:/선택.json'],long:['가'.repeat(184),'D:/'+'가'.repeat(184)+'.JSON']})[kind],false]);
  });
}

for(const [name,path,invalid] of [['  ','D:/팀.json','name'],['팀','../x.json','path'],['팀','C:/목록.csv','path'],['팀','\\\\?\\D:\\목록.json','path'],['팀','D:/'+'x'.repeat(4095)+'.json','path']]){
  test('shared lists: check the first invalid field '+invalid+' '+path.slice(0,18),async t=>{
    const page=await sharedEditor(t);
    const result=await page.evaluate(async ({name,path})=>{
      draft(name,path);press();await new Promise(resolve=>setTimeout(resolve,0));
      return [registry.adds.length,document.activeElement.id,document.activeElement.getAttribute('aria-invalid'),readDraft()];
    },{name,path});
    assert.deepEqual(result,[0,'shared-source-'+invalid,'true',[name,path]]);
  });
}

test('shared lists: composition and held Enter never submit, a single Enter registers UNC once',async t=>{
  const page=await sharedEditor(t);
  await page.evaluate(async()=>{
    draft('  서울  ','\\\\본사\\목록\\서울.JSON');
    const field=document.getElementById('shared-source-path');
    for(const options of [{isComposing:true},{keyCode:229},{repeat:true}]) {
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,...options}));
      await new Promise(resolve=>setTimeout(resolve,0));
    }
  });
  assert.equal(await page.evaluate(()=>registry.adds.length),0);
  await page.locator('#shared-source-path').press('Enter');
  await page.waitForFunction(()=>registry.reads===1&&idle());
  assert.deepEqual(await page.evaluate(()=>[registry.adds,readDraft()]),[[{name:'서울',path:'\\\\본사\\목록\\서울.JSON'}],['','']]);
});

test('shared lists: saved once, retry reads only and keeps the replacement draft',async t=>{
  const page=await sharedEditor(t);
  await page.evaluate(()=>{registry.unavailable=true;press();});
  await page.waitForFunction(()=>registry.reads===1&&idle());
  const note=await page.locator('#shared-result').innerText();
  assert.match(note,/등록했.*(갱신|불러오|표시)/);assert.doesNotMatch(note,/private|EACCES/);
  assert.equal(await page.locator('#shared-add').isDisabled(),true);
  await page.evaluate(()=>{draft('새 초안','D:/next.json');registry.unavailable=false;press('shared-reload');});
  await page.waitForFunction(()=>registry.reads===2&&idle());
  assert.deepEqual(await page.evaluate(()=>[registry.adds.length,qa.state.sharedSources.length,readDraft()]),[1,1,['새 초안','D:/next.json']]);
});

for(const [reason,re] of [['ERR_SHARED_DUPLICATE',/이미 등록/],['ERR_SHARED_WRITE_SPACE',/공간/],['ERR_SHARED_FORMAT',/형식|JSON/],['EACCES D:/private/secret.json',/등록하지 못/]]){
  test('shared lists: safe registration failure '+reason,async t=>{
    const page=await sharedEditor(t);
    await page.evaluate(reason=>{registry.error=`Error invoking remote method 'shared:add': Error: ${reason}`;press();},reason);
    await page.waitForFunction(()=>idle());
    const note=await page.locator('#shared-result').innerText();
    assert.match(note,re); assert.doesNotMatch(await page.locator('body').innerText(),/private|EACCES|ERR_SHARED_/);
    assert.deepEqual(await page.evaluate(()=>[readDraft(),registry.reads]),[['운영','D:/shared/team.json'],0]);
  });
}

test('shared lists: failed source refresh immediately marks the list unavailable and restores row focus',async t=>{
  const page=await sharedEditor(t);
  await page.evaluate(()=>press());await page.waitForFunction(()=>registry.reads===1&&idle());
  await page.evaluate(()=>registry.error='ERR_SHARED_READ');
  await page.locator('.shared-source-row [title="새로고침"]').click();
  await page.waitForFunction(()=>idle());
  assert.deepEqual(await page.evaluate(()=>[registry.reads,qa.state.sharedSources[0]?.error,document.activeElement.title]),[2,'파일을 읽을 수 없습니다.','새로고침']);
  assert.match(await page.locator('#shared-result').innerText(),/읽|원본/);
});

test('shared lists: unlink confirmation includes the path and reports partial credential cleanup',async t=>{
  const page=await sharedEditor(t);
  await page.evaluate(()=>{registry.removeResult={removed:true,bindingPending:true};press();});
  await page.waitForFunction(()=>registry.reads===1&&idle());
  await page.locator('.shared-source-row [title="등록 해제"]').click();
  assert.match(await page.locator('#message-body').innerText(),/D:\/shared\/team.json/);
  await page.locator('#message-cancel').click();
  assert.deepEqual(await page.evaluate(()=>registry.removes),[]);
  await page.locator('.shared-source-row [title="등록 해제"]').click();await page.locator('#message-ok').click();
  await page.waitForFunction(()=>registry.reads===2&&idle());
  assert.match(await page.locator('#shared-result').innerText(),/해제했.*계정.*(남|정리)/);
  assert.deepEqual(await page.evaluate(()=>[registry.removes,qa.state.sharedSources]),[['s1'],[]]);
});

for (const file of ['D:\\팀 문서\\네트워크.json','\\\\파일 서버\\공유\\네트워크.JSON']) {
  test('shared list view: use only the filename from a Windows picker '+file.slice(0,2),async t=>{
    const page=await sharedEditor(t);
    await page.evaluate(path=>{draft('','');press('shared-browse');registry.pick(path);},file);
    await page.waitForFunction(()=>idle(),null,{polling:10});
    assert.deepEqual(await page.evaluate(()=>readDraft()),['네트워크',file]);
  });
}

for (const width of [480,640,1280]) {
  test('shared list view: keep the last operation in view, and expand long paths at '+width,async t=>{
    const page=await sharedEditor(t);
    await page.setViewportSize({width,height:width===480?360:width===640?400:720});
    const path='D:/'+'운영망 공유/'.repeat(120)+'팀 목록.json';
    await page.evaluate(async path=>{
      registry.sources=Array.from({length:8},(_,i)=>({id:'s'+i,name:'팀 '+i,count:3,path:i===7?path:'D:/'+i+'.json'}));
      await qa.refreshData();registry.error='ERR_SHARED_READ';
    },path);
    const last=page.locator('.shared-source-row').last();
    assert.ok((await last.boundingBox()).height<130);
    assert.equal(await last.locator('code').textContent(),path);
    await last.locator('summary').focus();await page.keyboard.press('Enter');
    assert.equal(await last.locator('code').isVisible(),true);
    await page.keyboard.press('Enter');
    assert.equal(await last.locator('code').isVisible(),false);
    for (const fail of [true,false]) {
      if (!fail) await page.evaluate(()=>registry.error=null);
      await last.locator('[title="새로고침"]').click();
      await page.waitForFunction(()=>idle(),null,{polling:10});
      const result=page.locator('#shared-result');
      assert.match(await result.innerText(),fail?/읽기 권한/:/새로고침했/);
      assert.equal(await result.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return [r.top+2,r.bottom-2].every(y=>document.elementFromPoint(r.left+8,y)===el);
      }),true);
      assert.equal(await page.evaluate(()=>document.activeElement.title),'새로고침');
    }
    await page.evaluate(()=>draft());
    assert.equal(await page.locator('#shared-result').count(),1);
    assert.equal(await page.locator('#shared-result').textContent(),'');
  });
}

async function snippetFixture(t) {
  const {page}=await interactiveEditor(t);
  await page.evaluate(async()=>{
    const orig=sessionDock.bootstrap;
    const snippets=Array.from({length:9},(_,i)=>({id:'cmd'+i,name:'연결 점검 '+i,command:'show interfaces '+i,
      folder:'백본/운영 장비/장비별 유지보수/공통 명령어',target:'selected'}));
    sessionDock.bootstrap=async(...args)=>({...await orig(...args),snippets});
    await qa.refreshData();
    qa.state.snippetsVisible=false;
    document.getElementById('nav-snippets').click();
    window.saves=[];
    sessionDock.saveSnippet=async(...args)=>{window.saves.push(args);throw new Error('Error invoking remote method: ERR_SNIPPET_SPACE');};
  });
  return page;
}
for(const method of ['취소','닫기','Escape']){
  test('command library: protect changed draft on '+method,async t=>{
    const p=await snippetFixture(t);
    await p.click('#new-snippet');
    await p.fill('#snippet-form textarea','show clock');
    if(method==='Escape') await p.keyboard.press('Escape');
    else await p.locator('#snippet-dialog').getByRole('button',{name:method,exact:true}).click();
    assert.equal(await p.isVisible('#message-dialog'),true);
    await p.click('#message-cancel');
    assert.equal(await p.inputValue('#snippet-form textarea'),'show clock');
    await p.keyboard.press('Escape');await p.click('#message-ok');
    assert.equal(await p.isVisible('#snippet-dialog'),false);
    assert.equal(await p.evaluate(()=>saves.length),0);
  });
}
for(const [field,text] of [['name','   '],['command',' \t\n'],['command','a\x07'],['folder','A/ .. /B']]) {
  test('command library: focus invalid '+field+' '+JSON.stringify(text),async t=>{
    const p=await snippetFixture(t);
    const answer=await p.evaluate(([field,value])=>{
      qa.openSnippet(qa.state.snippets[0]);
      const form=document.querySelector('#snippet-form');form.elements[field].value=value;form.requestSubmit();
      return [saves.length,document.activeElement?.name,form.elements[field].getAttribute('aria-invalid')];
    },[field,text]);
    assert.deepEqual(answer,[0,field,'true']);
  });
}
for(const [width,height] of [[1280,720],[640,400],[569,410],[568,410],[520,360],[426,310],[360,320],[320,300]]) {
  test('command library: controls, errors and save remain accessible at '+width,async t=>{
    const p=await snippetFixture(t);await p.setViewportSize({width,height});
    const measurements=await p.evaluate(()=>['#snippet-search','#snippet-folder-filter','#new-snippet','#close-snippets','.snippet-card'].map(s=>{
      const e=document.querySelector(s),r=e.getBoundingClientRect();
      return [e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),r.width];
    }));
    assert.ok(measurements.every(m=>m[0])&&measurements[0][1]>79&&measurements[1][1]>72,JSON.stringify(measurements));
    await p.focus('.snippet-card');await p.keyboard.press('F2');
    assert.equal(await p.isVisible('#snippet-dialog'),true);
    await p.fill('#snippet-form textarea','show clock');await p.click('#snippet-form button[type=submit]');
    assert.match(await p.innerText('#snippet-form'),/저장 공간/);
    const result=await p.evaluate(()=>['#snippet-error','#snippet-form button[type=submit]','#snippet-form .modal-footer .modal-close'].every(s=>{
      const e=document.querySelector(s),r=e.getBoundingClientRect();
      return r.y>=0&&r.bottom<=innerHeight&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }));
    assert.equal(result,true);assert.equal(await p.inputValue('#snippet-form textarea'),'show clock');
  });
}
test('command library: reload list without replaying save, ignore an older bootstrap and keep command whitespace',async t=>{
  const p=await snippetFixture(t);
  await p.evaluate(async()=>{
    const gate=Promise.withResolvers(),original=sessionDock.bootstrap;
    sessionDock.bootstrap=async(...args)=>{const data=await original(...args);await gate.promise;return data;};
    window.oldLoad=qa.refreshData();window.releaseOld=gate.resolve;
    sessionDock.saveSnippet=async(...args)=>{saves.push(args);return args[0];};
    sessionDock.listSnippets=async()=>{throw new Error('private/file');};
    qa.openSnippet(qa.state.snippets[0]);
  });
  await p.fill('#snippet-form textarea','  show clock\n');await p.click('#snippet-form button[type=submit]');
  await p.evaluate(async()=>{releaseOld();await oldLoad;});
  assert.deepEqual(await p.evaluate(()=>[qa.state.snippets[0].command,saves[0][1]?.command]),['  show clock\n','show interfaces 0']);
  assert.equal(await p.isVisible('#snippet-reload'),true);
  await p.evaluate(()=>{sessionDock.listSnippets=async()=>qa.state.snippets.slice();});
  await p.click('#snippet-reload');
  assert.equal(await p.isVisible('#snippet-reload'),false);assert.equal(await p.evaluate(()=>saves.length),1);
});
test('command library: deletion shows the exact scope, blocks a stale command and leaves other results usable',async t=>{
  const p=await snippetFixture(t);
  await p.evaluate(()=>{
    sessionDock.deleteSnippet=async(...args)=>{saves.push(args);return true;};
    sessionDock.listSnippets=async()=>{throw new Error('private/file');};
  });
  await p.focus('.snippet-card');await p.keyboard.press('Delete');
  assert.equal(await p.isVisible('#message-dialog'),true);
  assert.match(await p.innerText('#message-body'),/선택한 탭 그룹/);assert.match(await p.innerText('#message-body'),/공통 명령어/);
  await p.click('#message-ok');
  assert.deepEqual(await p.evaluate(()=>[saves[0][0],saves[0][1]?.id,qa.state.snippets.length]),['cmd0','cmd0',8]);
  assert.equal(await p.isVisible('[data-snippet-id="cmd0"]'),false);
  assert.doesNotMatch(await p.innerText('#toasts'),/private/);
  await p.fill('#snippet-search','없는 명령');assert.match(await p.innerText('#snippet-list'),/없습니다/);
});
