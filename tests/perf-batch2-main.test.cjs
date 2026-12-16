'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { UpdateService } = require('../src/lib/update-service.cjs');
const { registerFolderSharedExport } = require('../src/lib/folder-shared-export-ipc.cjs');
const exporter = require('../src/lib/folder-shared-export.cjs');
const { createShortcutLabels, effectiveBindings, shortcutLabel } = require('../src/lib/shortcut-overrides.cjs');
const { parseReaderOutput, parseReaderOutputAsync } = require('../src/lib/putty-registry.cjs');

function fixtureDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-batch2-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startupFixture(t) {
  const folder = fixtureDir(t), seen = [];
  const updater = new UpdateService({
    currentVersion: '0.2.1', deferStartup: true, requireRendererReady: true,
    worker: async (_python, _helper, command, input) => {
      assert.equal(command, 'scan');
      seen.push(input.folder);
      return { candidate: null };
    }
  });
  updater.setFolder(folder);
  t.after(() => updater.close());
  return { folder, seen, updater };
}

for (const first of ['window', 'renderer']) {
  test('startup requires both signals, first: ' + first, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { folder, seen, updater } = startupFixture(t);
    const other = first === 'window' ? 'renderer' : 'window';
    let published = 0;
    updater.scheduleStartupCheck(folder, () => published++);
    updater.startupReady(first);
    updater.startupReady(first);
    t.mock.timers.tick(3000);
    assert.deepEqual(seen, []);
    updater.startupReady(other);
    t.mock.timers.tick(999);
    assert.deepEqual(seen, []);
    updater.startupReady(other);
    t.mock.timers.tick(1);
    await Promise.all([...updater.operations]);
    assert.deepEqual(seen, [folder]);
    assert.equal(published, 1);
    updater.startupReady(first);
    t.mock.timers.tick(3000);
    assert.equal(seen.length, 1);
  });
}

test('settings are checked at execution, not registration; renderer reload resets readiness', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { folder, seen, updater } = startupFixture(t);
  let ready = true, examined = 0;
  updater.startupReady('window');
  updater.startupReady('renderer');
  updater.scheduleStartupCheck(folder, () => assert.fail('automatic check ran'), () => { examined++; return ready; });
  t.mock.timers.tick(500);
  updater.startupRendererUnready();
  t.mock.timers.tick(4000);
  assert.equal(examined, 0);
  updater.startupReady('renderer');
  ready = false;
  t.mock.timers.tick(1000);
  assert.equal(examined, 1);
  assert.deepEqual(seen, []);
});

test('manual check, source change, and close each cancel a queued automatic check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['manual', 'source', 'close']) {
    const { folder, seen, updater } = startupFixture(t);
    updater.startupReady('window');
    updater.startupReady('renderer');
    updater.scheduleStartupCheck(folder, () => assert.fail('automatic check ran'));
    if (action === 'manual') await updater.check(folder);
    if (action === 'source') updater.setFolder(path.join(folder, 'another-source'));
    if (action === 'close') await updater.close();
    t.mock.timers.tick(3000);
    assert.deepEqual(seen, action === 'manual' ? [folder] : []);
  }
});

test('shared publication forgets the preview and drops a save waiting in its dialog', async t => {
  const dir = fixtureDir(t), output = path.join(dir, 'shared.json');
  const handlers = {};
  let resolveDialog, dialogOpened;
  const opened = new Promise(resolve => { dialogOpened = resolve; });
  t.mock.method(exporter, 'inspectJsonDestination', async () => assert.fail('a cleared preview cannot inspect a destination'));
  t.mock.method(exporter, 'writeFreshJsonExclusive', async () => assert.fail('a cleared preview cannot write'));
  const publisher = registerFolderSharedExport({
    handle(name, fn, options) { assert.equal(options.mainFrame, true); handlers[name] = fn; },
    store: {
      listSessions: () => [{ id: 'one', name: 'Demo', folder: 'Local', host: '192.0.2.1', protocol: 'ssh', port: 22 }],
      listFolders: () => ['Local']
    },
    dialog: { showSaveDialog: () => new Promise(resolve => { resolveDialog = resolve; dialogOpened(); }) },
    getWindow: () => null, owner: () => 1, protectedFiles: () => []
  });
  const preview = () => handlers['folders:shared-export-preview']('Local').token;
  const save = token => handlers['folders:shared-export-save']({ token, confirm: true });
  const first = preview();
  publisher.clearPending();
  await assert.rejects(save(first), { code: 'ERR_STALE_PLAN' });
  const waiting = save(preview());
  await opened;
  publisher.clearPending();
  resolveDialog({ filePath: output });
  await assert.rejects(waiting, { code: 'ERR_STALE_PLAN' });
  assert.equal(fs.existsSync(output), false);
  assert.notEqual(preview(), first);
  publisher.clearPending();
});

test('shortcut labels share one validated index; live edits and shape errors remain visible', t => {
  const overrides = { 'toolbar-new': [], 'quick-connect': [] };
  const original = JSON.stringify;
  let versions = 0;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value && Object.hasOwn(value, 'toolbar-new') && Object.hasOwn(value, 'quick-connect')) versions++;
    return original(value, ...args);
  });
  const labels = createShortcutLabels(overrides);
  assert.equal(versions, 1);
  const bindings = effectiveBindings(overrides);
  for (let i = 0; i < 20; i++) {
    assert.equal(labels.labelForAction('toolbar-new'), '미지정');
    assert.equal(shortcutLabel('quick-connect', overrides), '미지정');
    assert.equal(effectiveBindings(overrides), bindings);
  }
  assert.equal(versions, 1);
  delete overrides['quick-connect'];
  assert.notEqual(effectiveBindings(overrides), bindings);
  assert.ok(effectiveBindings(overrides).some(row => row.actionId === 'quick-connect'));
  Object.defineProperty(overrides, 'toolbar-new', { get() { assert.fail('an accessor must not run'); } });
  assert.throws(() => shortcutLabel('toolbar-new', overrides), /접근자/);
  assert.throws(() => createShortcutLabels(overrides), /접근자/);
});

test('PuTTY large JSON parses in a real worker, keeping normalization and event-loop responsiveness', async () => {
  const records = Array.from({ length: 5000 }, (_, i) => ({
    name: 'Lab ' + i, values: { HostName: '192.0.2.1', Protocol: 'ssh', TerminalType: 'xterm', UserName: '예시' }
  }));
  const source = JSON.stringify({ missing: false, truncated: true, records });
  assert.ok(Buffer.byteLength(source) > 256 * 1024);
  const expected = parseReaderOutput(source);
  let turns = 0;
  const heartbeat = setInterval(() => { turns++; }, 1);
  try {
    const parsed = await parseReaderOutputAsync(source);
    assert.deepEqual(parsed, expected);
    assert.equal(parsed.truncated, true);
    assert.ok(turns > 0);
  } finally { clearInterval(heartbeat); }
  const missing = { stdout: Buffer.from('{"missing":true}') };
  assert.deepEqual(await parseReaderOutputAsync(missing), parseReaderOutput(missing));
});

test('PuTTY worker enforces byte and record limits and supports cancellation', async () => {
  await assert.rejects(parseReaderOutputAsync('a'.repeat(20 * 1024 * 1024 + 1)), { code: 'ERR_PUTTY_REGISTRY_LIMIT' });
  const records = Array(15001).fill({ name: 'Fixture', values: {} });
  const source = JSON.stringify({ missing: false, records });
  assert.ok(Buffer.byteLength(source) > 256 * 1024);
  await assert.rejects(parseReaderOutputAsync(source), { code: 'ERR_PUTTY_REGISTRY_LIMIT' });
  const controller = new AbortController();
  const pending = parseReaderOutputAsync(source, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

function auditFixture(t) {
  const dir = fixtureDir(t), zip = path.join(dir, 'SessionDock.zip');
  const bytes = Buffer.alloc(1024 * 1024 + 3, 0x51);
  fs.writeFileSync(zip, bytes);
  const { version } = require('../package.json');
  const { captureZipAudit } = require('../scripts/release-manifest.cjs');
  // Only the bundled metadata process is replaced. Both digest reads and
  // the canonical manifest validation use the production implementations.
  t.mock.method(require('../scripts/publish-portable.cjs'), 'zipVersion', filename => {
    assert.equal(filename, zip);
    return version;
  });
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const flags = args[0];
    if (file === zip && (flags === 'r' || (typeof flags === 'number' && !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))))) reads++;
    return open(file, ...args);
  });
  return { dir, zip, bytes, audit: captureZipAudit(zip, version), reads: () => reads };
}

test('release audit uses one ZIP digest and one independent final read', t => {
  const f = auditFixture(t);
  const sha256 = createHash('sha256').update(f.bytes).digest('hex');
  assert.equal(f.reads(), 1);
  assert.deepEqual(f.audit.digest, { size: f.bytes.length, sha256 });
  assert.equal(f.audit.buildID, 'sha256-' + sha256);
  const manifest = f.audit.verify();
  assert.equal(f.reads(), 2);
  assert.deepEqual(manifest.zip, { file: 'SessionDock.zip', ...f.audit.digest });
});

test('release audit refuses changed bytes, and verifies before producing reports', t => {
  const f = auditFixture(t);
  // Benign local fixture update between observation and final verification.
  fs.writeFileSync(f.zip, Buffer.alloc(f.bytes.length, 0x52));
  assert.throws(() => f.audit.verify(), /ZIP changed during audit generation/);
  assert.equal(f.reads(), 2);
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'release-manifest.cjs'), 'utf8');
  assert.match(source, /audit\.verify\(\);\s*fs\.writeFileSync\(path\.join\(destination, 'release-manifest\.json'\)/);
});

test('after-pack preserves notice bytes without reading entire notice files', t => {
  const { relocateElectronNotices } = require('../scripts/after-pack.cjs');
  const root = fixtureDir(t), resources = path.join(root, 'resources');
  const fixtures = { 'LICENSE.electron.txt': 'fixture', 'LICENSES.chromium.html': 'notice'.repeat(240000) };
  fs.mkdirSync(resources);
  for (const [name, data] of Object.entries(fixtures)) fs.writeFileSync(path.join(root, name), data);
  const read = fs.readFileSync;
  const actual = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && Object.hasOwn(fixtures, path.basename(file))) assert.fail('notice read into memory');
    return read(file, ...args);
  });
  const result = relocateElectronNotices({ appOutDir: root });
  actual.mock.restore();
  for (const move of result.moved) {
    const name = path.basename(move.file);
    assert.equal(move.file, path.join(resources, 'licenses', name));
    assert.equal(move.bytes, Buffer.byteLength(fixtures[name]));
    assert.equal(move.sha256, createHash('sha256').update(fixtures[name]).digest('hex'));
    assert.equal(fs.readFileSync(move.file, 'utf8'), fixtures[name]);
    assert.equal(fs.existsSync(path.join(root, name)), false);
  }
});

test('main wires the narrow IPC, owner retirement and optional active-session helper', () => {
  const source = name => fs.readFileSync(path.join(__dirname, '..', 'src', name), 'utf8');
  const main = source('main.cjs');
  assert.match(main, /handle\('sessions:get-many', listPublicSessionsByIds, \{ mainFrame: true \}\)/);
  assert.match(source('preload.cjs'), /listSessionsByIds:\s*ids => ipcRenderer.invoke\('sessions:get-many', ids\)/);
  assert.match(main, /ssh\.hasAnyActiveSession\(ids\)\s*:\s*ssh\.listConnections\(\)/);
  assert.match(main, /clearPending\(\)/);
  assert.match(main, /startupReady\('window'\)/);
  assert.match(main, /startupReady\('renderer'\)/);
  assert.match(main, /settings\.updateSnoozeUntil > Date\.now\(\)/);
  assert.doesNotMatch(main, /orphanCandidates/);
});

const { EventEmitter } = require('node:events');
const { runInNewContext } = require('node:vm');
const { BatchService } = require('../src/lib/batch-service.cjs');
const { TerminalOutput } = require('../src/lib/terminal-output.cjs');
const { createServiceShutdown } = require('../src/lib/service-shutdown.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise the real main IPC registrations and close/before-quit handlers.
// Native dialogs, install, sockets and the file encoder are in-process doubles.
function desktopFixture(t, { chooseSave, writeResult, automation: automationDouble } = {}) {
  const root = fixtureDir(t), output = path.join(root, 'result.txt'), events = [];
  const page = 'sessiondock://test/index.html';
  const handlers = new Map(), listeners = new Map(), connections = new Map(), closedIds = [];
  const state = { quitAccepted: 0, exits: [], dialogs: [], errors: [], install: [], shellOpens: 0, transportClosed: 0 };
  const app = new EventEmitter();
  Object.assign(app, {
    commandLine: { getSwitchValue: () => '' }, getPath: () => root, isPackaged: true,
    setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}),
    quit() {
      let prevented = false;
      this.emit('before-quit', { preventDefault: () => { prevented = true; } });
      if (!prevented) state.quitAccepted++;
    },
    exit(code) { state.exits.push(code); }
  });
  class MainWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: page }, send: (_channel, event) => events.push(event),
        setWindowOpenHandler() {}, isDestroyed: () => false
      });
    }
    loadURL(url) { assert.equal(url, page); }
    isDestroyed() { return this.destroyed === true; }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault: () => { prevented = true; } });
      if (!prevented) { this.destroyed = true; this.emit('closed'); }
      return !prevented;
    }
  }
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => listeners.set(name, fn) };
  const dialog = {
    showSaveDialog: (_window, options) => chooseSave ? chooseSave(options) : Promise.resolve({ filePath: output }),
    showMessageBox: async (_window, options) => { state.dialogs.push(options.title); return { response: 1 }; },
    showErrorBox: (title, message) => state.errors.push({ title, message })
  };
  const shell = { async openPath() { state.shellOpens++; return ''; } };
  const defaults = { theme: 'dark', confirmAppExit: false };
  const store = { getSettings: () => defaults };
  const shared = { filePath: path.join(root, 'shared.json') };
  const batch = new BatchService({ connectionFactory: () => ({ close: async () => {} }) });
  const row = { id: '0', host: 'fixture', group: 'demo', protocol: 'ssh', port: 22, status: 'success',
    commandIndex: 1, commandCount: 1, output: '검증용 결과', outputs: [] };
  batch.job = { id: 'current', active: false, rows: [row], counts: { success: 1 } };
  batch.autoSaveSnapshots.set('previous', { id: 'previous', status: 'failed',
    rows: [{ ...row, output: '복구할 결과' }] });
  let hooks;
  const ssh = {
    connections,
    connect(name) {
      const item = { id: name, sessionId: name, status: 'connected' };
      connections.set(name, item);
      return item;
    },
    getConnectionInfo(id) { if (!connections.has(id)) throw new Error('mock: not connected'); return connections.get(id); },
    listConnections: () => [...connections.values()],
    async disconnectAndWaitClosed(id) {
      closedIds.push(id);
      connections.delete(id);
      hooks.deliver({ type: 'status', id, status: 'disconnected' });
      return true;
    },
    async close() { state.transportClosed++; }
  };
  const updater = {
    prepared: {}, generation: 5, status: () => ({ busy: false }),
    cancelStartupCheck() {}, startupRendererUnready() {}, close: async () => {},
    async install() {
      state.install.push('start');
      return {
        assertReady() { state.install.push('ready'); },
        async approve() { state.install.push('approve'); },
        async cancel() { state.install.push('cancel'); }
      };
    }
  };
  const dep = new Map([
    ['electron', { app, BrowserWindow: MainWindow, ipcMain, dialog, shell,
      session: { defaultSession: { setSpellCheckerEnabled() {} } }, protocol: { registerSchemesAsPrivileged() {} } }],
    ['node:fs', fs], ['node:path', path], ['node:crypto', require('node:crypto')],
    ['./lib/app-protocol.cjs', { APP_SCHEME: 'sessiondock', APP_URL: page }],
    ['./lib/clipboard-write.cjs', { createClipboardWriter: () => ({}) }],
    ['./lib/terminal-output.cjs', { TerminalOutput }],
    ['./lib/window-geometry.cjs', { displayAtCursor() {}, geometryForDisplay: () => ({}), installWindowGeometry() {} }],
    ['./lib/service-shutdown.cjs', { createServiceShutdown }],
    ['./lib/session-file.cjs', { assertOutputPathAsync: async filename => filename }],
    ['./lib/folder-shared-export-ipc.cjs', { registerFolderSharedExport }],
    ['./lib/batch-export-ipc.cjs', {
      registerBatchExport: options => require('../src/lib/batch-export-ipc.cjs').registerBatchExport({ ...options, writeResult })
    }]
  ]);
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  hooks = runInNewContext(source + [
    '',
    '({',
    '  init() { store=test.store; shared=test.shared; ssh=test.ssh; batch=test.batch; updater=test.updater; automation=test.automation; installHandlers(); createWindow(); return window; },',
    '  deliver: send,',
    '  output() { terminalOutput = new TerminalOutput({send:sendDirect}); },',
    '  owners(id) { return [ownerEpochOf(id), connectionOwners.size, connectionOwnerHistory.size]; },',
    '  selected(filename) { return selectedAutomationOutputs.has(filename); }',
    '})'
  ].join('\n'), {
    require: name => dep.get(name) ?? {},
    test: { store, shared, ssh, batch, updater, automation: automationDouble },
    __dirname: path.join(__dirname, '..', 'src'),
    process: { env: {}, platform: 'fixture' },
    console, setTimeout, clearTimeout, Buffer
  }, { filename: 'mock-desktop-main.cjs' });
  const window = hooks.init();
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  return {
    state, batch, updater, app, window, output, events, closedIds, hooks, connections,
    invoke: (name, ...args) => handlers.get(name)(event, ...args),
    acknowledge: (id, sequence) => listeners.get('terminal:ack')(event, id, sequence)
  };
}

test('live connection owner survives 4096 finished IDs and its close waits for the real output ACK', async t => {
  const f = desktopFixture(t);
  f.hooks.output();
  t.after(() => {
    const data = f.events.find(event => event.type === 'data' && event.id === 'long-lived');
    if (data) f.acknowledge(data.id, data.sequence);
  });
  const active = await f.invoke('ssh:connect', 'long-lived');
  f.hooks.deliver({ type: 'status', id: active.id, status: 'connected' });
  f.hooks.deliver({ type: 'data', id: active.id, data: Buffer.from('last line') });
  for (let i = 0; i < 4100; i++) {
    const item = await f.invoke('ssh:connect', 'short-' + i);
    f.connections.delete(item.id);
    f.hooks.deliver({ type: 'status', id: item.id, status: 'disconnected' });
  }
  assert.deepEqual(Array.from(f.hooks.owners(active.id)), [0, 1, 4096]);
  let closed = false;
  const closing = f.invoke('ssh:disconnect-and-wait-closed', active.id).then(value => { closed = value; return value; });
  await tick();
  assert.equal(closed, false, 'the last bytes have not reached the xterm parser yet');
  assert.deepEqual(f.closedIds, [active.id]);
  assert.equal(f.hooks.owners(active.id)[1], 1);
  const data = f.events.find(event => event.type === 'data' && event.id === active.id);
  f.acknowledge(data.id, data.sequence);
  assert.equal(await closing, true);
  assert.deepEqual(Array.from(f.hooks.owners(active.id)), [0, 0, 4096]);
  assert.deepEqual(f.events.filter(event => event.id === active.id).map(event => event.type), ['status', 'data', 'status']);

  const stale = await f.invoke('ssh:connect', 'stale');
  f.window.webContents.emit('did-start-navigation', { isMainFrame: true });
  assert.equal(await f.invoke('ssh:disconnect-and-wait-closed', stale.id), false);
  assert.deepEqual(f.closedIds, [active.id]);
});

const recovered = { jobId: 'previous', recoverAutoSave: true, format: 'txt' };
function savingFixture(t) {
  const entered = Promise.withResolvers(), write = Promise.withResolvers();
  t.after(() => write.resolve());
  const f = desktopFixture(t, {
    async writeResult(filename, format, rows) {
      assert.equal(format, 'txt');
      assert.equal(rows[0].output, '복구할 결과');
      entered.resolve();
      await write.promise;
      fs.writeFileSync(filename, rows[0].output);
      return { path: filename, devices: rows.length };
    }
  });
  return { ...f, entered: entered.promise, write };
}

for (const mode of ['ordinary', 'update']) {
  for (const fail of [false, true]) {
    test('manual result: ' + mode + ' quit ' + (fail ? 'keeps recovery after save failure' : 'waits for the approved write'), async t => {
      const f = savingFixture(t);
      const saving = f.invoke('batch:export', recovered);
      saving.catch(() => {});
      await Promise.race([f.entered, saving.then(() => assert.fail('the write completed before it was released'))]);

      let quitting;
      if (mode === 'ordinary') assert.equal(f.window.close(), false, 'the window must remain usable during the save');
      else {
        quitting = f.invoke('update:install');
        quitting.catch(() => {});
      }
      await tick();
      assert.deepEqual(f.state.install, []);
      assert.equal(f.state.quitAccepted, 0);
      assert.equal(f.batch.closed, false);
      assert.equal(fs.existsSync(f.output), false);
      if (fail) {
        f.write.reject(new Error('mock disk write failure'));
        await assert.rejects(saving, /mock disk write failure/);
        if (quitting) await assert.rejects(quitting, /결과 파일을 저장하지 못했습니다/);
        else {
          await tick();
          assert.equal(f.state.errors[0]?.title, 'SessionDock 종료 취소');
          assert.match(f.state.errors[0]?.message, /결과 파일을 저장하지 못했습니다/);
        }
        assert.equal(f.batch.previousSaveRows('previous')[0].output, '복구할 결과');
        assert.equal(f.window.isDestroyed(), false);
        assert.equal(f.batch.closed, false);
        assert.equal(f.state.quitAccepted, 0);
        assert.deepEqual(f.state.install, []);
        assert.equal(f.state.transportClosed, 0);
      } else {
        f.write.resolve();
        assert.equal((await saving).path, f.output);
        if (quitting) assert.equal(await quitting, true);
        await tick();
        assert.equal(f.state.quitAccepted, 1);
        assert.equal(f.batch.closed, true);
        assert.equal(fs.readFileSync(f.output, 'utf8'), '복구할 결과');
        assert.deepEqual(f.state.install, mode === 'update' ? ['start', 'ready', 'approve'] : []);
        assert.equal(f.state.shellOpens, 0, 'finish the save, but do not open another app during quit');
      }
    });
  }
}

test('ordinary quit timeout is visible and leaves the approved write running', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = savingFixture(t), saving = f.invoke('batch:export', recovered);
  await Promise.race([f.entered, saving.then(() => assert.fail('the write completed before it was released'))]);
  assert.equal(f.window.close(), false);
  await tick();
  t.mock.timers.tick(15000);
  await tick();
  assert.match(f.state.errors[0]?.message, /아직 끝나지 않았습니다/);
  assert.equal(f.state.quitAccepted, 0);
  assert.equal(f.batch.closed, false);
  assert.equal(f.batch.hasManualSaves(), true);
  f.write.resolve();
  await saving;
  assert.equal(fs.readFileSync(f.output, 'utf8'), '복구할 결과');
});

test('a still-open chooser is not a confirmed save and cannot start writing behind quit', async t => {
  const chooser = Promise.withResolvers(), shown = Promise.withResolvers();
  const f = desktopFixture(t, { chooseSave: () => { shown.resolve(); return chooser.promise; },
    writeResult: async () => assert.fail('an unconfirmed write started after quit') });
  const pending = f.invoke('batch:export', recovered);
  await shown.promise;
  f.app.quit();
  await tick();
  assert.equal(f.state.quitAccepted, 1);
  chooser.resolve({ filePath: f.output });
  assert.equal(await pending, null);
  assert.equal(fs.existsSync(f.output), false);
});

test('automation path selection records the approved file before exposing it; cancel and validation failure do not add it', async t => {
  let choice = { canceled: true }, reject = false;
  const seen = [];
  const f = desktopFixture(t, {
    chooseSave: async () => choice,
    automation: {
      async rememberOutputSelection(filename) {
        seen.push(filename);
        if (reject) throw new Error('부적합한 결과 위치');
        return filename;
      },
      clearOutputSelections() { seen.push('clear'); },
      async close() {}
    }
  });
  assert.equal(await f.invoke('automation:choose-output'), null);
  assert.deepEqual(seen, []);
  choice = { filePath: f.output };
  reject = true;
  await assert.rejects(f.invoke('automation:choose-output'), /부적합한 결과 위치/);
  assert.equal(f.hooks.selected(f.output), false);
  reject = false;
  assert.equal(await f.invoke('automation:choose-output'), f.output);
  assert.equal(f.hooks.selected(f.output), true);
  f.window.webContents.emit('did-start-navigation', { isMainFrame: true });
  assert.deepEqual(seen, [f.output, f.output, 'clear']);
  assert.equal(f.hooks.selected(f.output), false);
});

for (const mode of ['ordinary', 'update']) {
  test('manual result: ' + mode + ' quit prevents replacing the current result while the write is pending', async t => {
    const entered = Promise.withResolvers(), write = Promise.withResolvers();
    const f = desktopFixture(t, {
      async writeResult(_filename, format, rows) {
        assert.equal(format, 'txt');
        assert.equal(rows[0].output, '검증용 결과');
        entered.resolve();
        return write.promise;
      }
    });
    // An ordinary result with automatic TXT saving disabled exists only in
    // the current job. The real main IPC must not let a new job replace it.
    f.batch.autoSaveSnapshots.clear();
    const start = t.mock.method(f.batch, 'start', () => {
      f.batch.job = { id: 'next', active: false, rows: [] };
      return f.batch.job;
    });
    const saving = f.invoke('batch:export', { jobId: 'current', format: 'txt' });
    saving.catch(() => {});
    let updating;
    try {
      await Promise.race([entered.promise, saving.then(() => assert.fail('the write was not held'))]);
      if (mode === 'ordinary') assert.equal(f.window.close(), false);
      else {
        updating = f.invoke('update:install');
        updating.catch(() => {});
      }
      await tick();
      await assert.rejects(f.invoke('batch:start', 'next'), /종료/);
      assert.equal(start.mock.callCount(), 0);
      assert.equal(f.batch.fileExportRows({ jobId: 'current' })[0].output, '검증용 결과');
    } finally {
      write.reject(new Error('mock local save failed'));
      await assert.rejects(saving, /mock local save failed/);
      if (updating) await assert.rejects(updating, /결과 파일을 저장하지 못했습니다/);
      else await tick();
    }
    assert.equal(f.state.quitAccepted, 0);
    assert.equal(f.batch.fileExportRows({ jobId: 'current' })[0].output, '검증용 결과');
    assert.equal((await f.invoke('batch:start', 'next')).id, 'next');
    assert.equal(start.mock.callCount(), 1);
  });
}
