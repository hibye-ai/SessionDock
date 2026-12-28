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
  assert.doesNotMatch(main, /(?:settings|next)\.updateSnoozeUntil\s*>/);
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
function desktopFixture(t, { chooseOpen, chooseSave, writeResult, automation: automationDouble, confirmExit = false, answer, timers = { setTimeout, clearTimeout } } = {}) {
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
    showOpenDialog: (_window, options) => chooseOpen ? chooseOpen(options) : Promise.resolve({ filePaths:[output] }),
    showSaveDialog: (_window, options) => chooseSave ? chooseSave(options) : Promise.resolve({ filePath: output }),
    showMessageBox: async (_window, options) => { state.dialogs.push(options.title); return answer ? answer(options) : { response: 1 }; },
    showErrorBox: (title, message) => state.errors.push({ title, message })
  };
  const shell = { async openPath() { state.shellOpens++; return ''; } };
  const defaults = { theme: 'dark', confirmAppExit: confirmExit };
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
    async applyGlobalLogging() { return []; },
    connect(name, options) {
      state.connectOptions = options;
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
    ['./lib/update-service.cjs', { updateLocation: require('../src/lib/update-service.cjs').updateLocation }],
    ['electron', { app, BrowserWindow: MainWindow, ipcMain, dialog, shell,
      session: { defaultSession: { setSpellCheckerEnabled() {} } }, protocol: { registerSchemesAsPrivileged() {} } }],
    ['node:fs', fs], ['node:path', path], ['node:crypto', require('node:crypto')], ['node:buffer', require('node:buffer')],
    ['./lib/app-protocol.cjs', { APP_SCHEME: 'sessiondock', APP_URL: page }],
    ['./lib/clipboard-write.cjs', { createClipboardWriter: () => ({}) }],
    ['./lib/terminal-output.cjs', { TerminalOutput }],
    ['./lib/window-geometry.cjs', { displayAtCursor() {}, geometryForDisplay: () => ({}), installWindowGeometry() {} }],
    ['./lib/service-shutdown.cjs', { createServiceShutdown }],
    ['./lib/automation-service.cjs', require('../src/lib/automation-service.cjs')],
    ['./lib/session-file.cjs', { ...require('../src/lib/session-file.cjs'), assertOutputPathAsync: async filename => filename }],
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
    '  ask, expireBatchPrompts, pending: () => requests.size,',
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
    console, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, Buffer
  }, { filename: 'mock-desktop-main.cjs' });
  const window = hooks.init();
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  return {
    state, batch, updater, app, window, output, events, closedIds, hooks, connections, shared, store, ssh,
    invokeFrame: (senderFrame, name, ...args) => handlers.get(name)({ ...event, senderFrame }, ...args),
    invoke: (name, ...args) => handlers.get(name)(event, ...args),
    acknowledge: (id, sequence) => listeners.get('terminal:ack')(event, id, sequence)
  };
}

function promptFixture(t) {
  const timers = new Map();
  const f = desktopFixture(t, { timers: {
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); }
  } });
  const wc = f.window.webContents, job = f.batch.job;
  const row = { ...job.rows[0], status: 'running', phase: '연결', connectionId: 'row-a',
    authPausedMs: 0, wake: t.mock.fn() };
  const other = { ...row, id: '1', connectionId: 'row-b', wake: t.mock.fn() };
  Object.assign(job, { active: true, cancelled: false, rows: [row, other], counts: { running: 2 } });
  for (const item of job.rows) f.batch.connections.set(item.connectionId, item);
  f.batch.ask = f.hooks.ask;
  f.batch.onDisconnect = f.hooks.expireBatchPrompts;
  f.batch.notify = () => {};
  f.batch.transport.disconnect = t.mock.fn();
  f.updater.startupReady = () => {};
  const begin = () => wc.emit('did-start-navigation', { isMainFrame: true });
  const commit = () => wc.emit('did-navigate', {}, wc.mainFrame.url);
  const ready = () => f.invokeFrame(wc.mainFrame, 'app:renderer-ready');
  const ask = () => f.batch.askRow(job, row, { kind: 'fixture', connectionId: row.connectionId });
  const reply = id => f.invokeFrame(wc.mainFrame, 'ssh:reply', id, { accept: false });
  const prompts = () => f.events.filter(e => e.type === 'prompt');
  const empty = () => {
    assert.equal(f.hooks.pending(), 0);
    assert.equal(timers.size, 0);
  };
  begin(); commit(); wc.emit('did-finish-load');
  return { ...f, wc, job, row, other, timers, begin, commit, ready, ask, reply, prompts, empty };
}

test('batch prompt: retire at top-level navigation only; never transfer or replay', async t => {
  const f = promptFixture(t), { wc, job, row, other } = f;
  await f.ready();
  const gone = { code: 'RENDERER_GONE', message: /다시 실행/ };
  const old = assert.rejects(f.ask(), gone);
  const first = f.prompts()[0].requestId;
  wc.emit('did-start-navigation', { isMainFrame: false });
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(f.hooks.pending(), 1);
  assert.deepEqual([...f.timers.values()], [120000]);
  assert.equal(row.authWaiting, true);
  f.begin();
  f.empty();
  await old;
  assert.equal(row.authWaiting, false);
  assert.equal(row.endAuth, undefined);
  assert.equal(row.phase, '연결');
  assert.equal(row.wake.mock.callCount(), 2);
  assert.equal(job.active, true);
  assert.equal(job.cancelled, false);
  assert.equal(f.batch.connections.get('row-b'), other);
  assert.equal(other.wake.mock.callCount(), 0);
  assert.equal(f.batch.transport.disconnect.mock.callCount(), 0);
  await f.ready(); // A signal before commit must not open the gate.
  await assert.rejects(f.ask(), gone);
  wc.mainFrame = { url: wc.mainFrame.url };
  f.commit();
  await assert.rejects(f.ask(), gone);
  f.empty();
  await f.ready(); await f.ready();
  wc.emit('did-finish-load');
  assert.equal(f.prompts().length, 1);
  assert.equal(f.events.filter(e => e.type === 'prompt-expired' && e.requestId === first).length, 1);
  assert.equal(await f.reply(first), false);
  const next = f.ask(), id = f.prompts()[1].requestId;
  assert.notEqual(id, first);
  assert.equal(await f.invoke('ssh:reply', id, { accept: false }), false); // retired frame
  assert.equal(await f.reply(id), true);
  assert.deepEqual(await next, { accept: false });
  assert.equal(await f.reply(id), false);
  f.empty();
});

for (const mode of ['failed-load', 'crash', 'disconnect', 'cancel', 'deadline', 'lost-send']) {
  test('batch prompt settles once: ' + mode, async t => {
    const f = promptFixture(t);
    await f.ready();
    if (mode === 'lost-send') f.wc.send = () => { throw new Error('fixture closed'); };
    const rejected = assert.rejects(f.ask(), error =>
      mode === 'cancel' || mode === 'disconnect' ? /취소|종료/.test(error.message) :
        error.code === (mode === 'deadline' ? 'AUTH_RESPONSE_TIMEOUT' : 'RENDERER_GONE'));
    if (mode !== 'lost-send') {
      const [[fire, delay]] = f.timers;
      assert.equal(delay, 120000);
      await f.ready();
      assert.equal(f.timers.get(fire), 120000);
      if (mode === 'failed-load') f.wc.emit('did-fail-load', {}, -2, 'fixture', f.wc.mainFrame.url, true);
      if (mode === 'crash') f.wc.emit('render-process-gone', {}, { reason: 'fixture' });
      if (mode === 'disconnect') f.batch.onDisconnect({ id: f.row.connectionId });
      if (mode === 'cancel') assert.equal(await f.invoke('batch:cancel'), true);
      if (mode === 'deadline') fire();
      f.empty();
      f.batch.onDisconnect({ id: f.row.connectionId });
      assert.equal(f.events.filter(e => e.type === 'prompt-expired').length, 1);
      assert.equal(await f.reply(f.prompts()[0].requestId), false);
    }
    await rejected;
    f.empty();
    assert.equal(f.row.authWaiting, false);
    assert.equal(f.row.endAuth, undefined);
    assert.equal(f.row.phase, '연결');
    if (mode !== 'cancel') assert.equal(f.other.wake.mock.callCount(), 0);
  });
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

const { updateErrorText } = require('../src/renderer/update-error-feedback.cjs');
const currentTxt = { jobId: 'current', format: 'txt' };

function beginExit(f, mode) {
  if (mode === 'ordinary') {
    assert.equal(f.window.close(), false);
    return null;
  }
  const installing = f.invoke('update:install');
  installing.catch(() => {});
  return installing;
}

async function assertExitStopped(f, installing, expected) {
  if (installing) {
    await assert.rejects(installing, error => {
      const display = updateErrorText(new Error("Error invoking remote method 'update:install': Error: " + error.message));
      assert.equal(display, error.message);
      assert.match(display, expected);
      return true;
    });
  } else {
    await tick();
    assert.match(f.state.errors.at(-1)?.message, expected);
  }
  assert.equal(f.state.quitAccepted, 0);
  assert.equal(f.window.isDestroyed(), false);
  assert.equal(f.batch.closed, false);
  assert.equal(f.state.transportClosed, 0);
  assert.equal(!!f.updater.confirming, false);
  assert.deepEqual(f.state.exits, []);
  assert.deepEqual(f.state.install, []);
}

async function assertExitCompleted(f, installing) {
  if (installing) assert.equal(await installing, true);
  await tick();
  assert.equal(f.state.quitAccepted, 1);
  assert.equal(f.batch.closed, true);
  assert.equal(f.state.transportClosed, 1);
  assert.deepEqual(f.state.install, installing ? ['start', 'ready', 'approve'] : []);
}

for (const mode of ['ordinary', 'update']) {
  for (const outcome of ['failure', 'success', 'cancel']) {
    test(mode + ' confirmation: manual write settles before user answers (' + outcome + ')', async t => {
      const write = Promise.withResolvers(), confirmation = Promise.withResolvers();
      const entered = Promise.withResolvers(), shown = Promise.withResolvers();
      let attempts = 0;
      const f = desktopFixture(t, {
        confirmExit: true,
        answer: () => { shown.resolve(); return confirmation.promise; },
        async writeResult(filename, format, rows) {
          assert.equal(rows[0].output, '검증용 결과');
          if (++attempts === 1) { entered.resolve(); await write.promise; }
          return { path: filename };
        }
      });
      f.batch.autoSaveSnapshots.clear();
      f.connections.set('held', { status: 'connected' });
      const saving = f.invoke('batch:export', currentTxt);
      await entered.promise;
      const installing = beginExit(f, mode);
      await shown.promise;
      await assert.rejects(f.invoke('batch:start', 'other'), /종료/);
      await assert.rejects(f.invoke('ssh:connect', 'new'), /종료/);
      if (outcome === 'success') {
        write.resolve();
        await saving;
      } else {
        write.reject(new Error('mock write failed'));
        await assert.rejects(saving, /mock write failed/);
      }
      assert.equal(f.batch.hasManualSaves(), false);
      assert.equal(f.state.quitAccepted, 0);
      assert.equal(f.state.shellOpens, 0);
      confirmation.resolve({ response: outcome === 'cancel' ? 0 : 1 });
      if (outcome === 'success') return assertExitCompleted(f, installing);
      if (outcome === 'cancel') {
        if (installing) assert.equal(await installing, false);
        await tick();
        assert.equal(f.state.errors.length, 0);
        assert.equal(f.state.quitAccepted, 0);
      } else {
        await assertExitStopped(f, installing, /결과 파일을 저장하지 못했습니다.*다시 저장/);
      }
      assert.equal(f.batch.fileExportRows(currentTxt)[0].output, '검증용 결과');
      assert.equal((await f.invoke('batch:export', currentTxt)).path, f.output);
      assert.equal(attempts, 2);
      assert.equal(f.state.shellOpens, 1);
      if (outcome === 'failure') await assertExitCompleted(f, beginExit(f, mode));
    });
  }
}

function autoFixture(t, kind, options = {}) {
  const write = Promise.withResolvers(), worker = Promise.withResolvers(), copies = [];
  const f = desktopFixture(t, {
    ...options,
    async writeResult(filename, _format, rows) {
      copies.push(rows[0].output);
      return { path: filename };
    }
  });
  const { batch } = f, job = batch.job;
  batch.autoSaveSnapshots.clear();
  batch.saveResult = () => write.promise;
  job.autoSave = { status: 'pending', directory: 'fixture' };
  if (kind === 'after cancel') {
    job.active = true;
    job.finished = worker.promise.then(() => {
      assert.equal(job.cancelled, true);
      job.active = false;
      batch.queueAutoSave(job);
    });
  } else {
    batch.queueAutoSave(job);
    if (kind === 'previous') {
      batch.job = { id: 'next', active: false, counts: { success: 1 },
        rows: [{ ...job.rows[0], output: '다음 결과' }] };
    }
  }
  return { ...f, worker, write, copies, job };
}

for (const mode of ['ordinary', 'update']) {
  for (const kind of ['current', 'previous', 'after cancel']) {
    test(mode + ': failed auto TXT (' + kind + ') retains rows and allows full recovery and retry', async t => {
      const f = autoFixture(t, kind);
      const installing = beginExit(f, mode);
      await tick();
      if (kind === 'after cancel') {
        assert.equal(f.job.cancelled, true);
        assert.equal(f.batch.closed, false);
        assert.equal(f.batch.saves.size, 0);
        f.worker.resolve();
        await f.job.finished;
      }
      await tick();
      assert.equal(f.batch.saves.size, 1);
      assert.equal(f.state.transportClosed, 0);
      assert.deepEqual(f.state.install, []);
      await assert.rejects(f.invoke('batch:export', currentTxt), /종료/);
      await assert.rejects(f.invoke('batch:start', 'other'), /종료/);
      f.app.quit();
      assert.equal(f.window.close(), false);
      f.write.reject(new Error('mock disk full'));
      await assertExitStopped(f, installing, /TXT 자동 저장에 실패.*전체 TXT/);
      assert.equal(f.job.autoSave.status, 'failed');
      assert.equal(f.batch.saves.size, 0);
      if (kind === 'previous') {
        assert.equal(f.batch.previousSaveRows('current')[0].output, '검증용 결과');
        assert.equal(f.batch.fileExportRows({ jobId: 'next' })[0].output, '다음 결과');
      }
      await f.invoke('batch:export', { ...currentTxt, recoverAutoSave: kind === 'previous' });
      assert.deepEqual(f.copies, ['검증용 결과']);
      assert.equal(f.batch.autoSaveSnapshots.size, 0);
      await assertExitCompleted(f, beginExit(f, mode));
      assert.ok(!f.state.dialogs.includes('미저장 일괄 결과 확인'));
    });
  }

  test(mode + ': cancelled confirmation leaves worker active; successful TXT precedes close', async t => {
    let response = 0;
    const f = autoFixture(t, 'after cancel', { confirmExit: true, answer: () => ({ response }) });
    const first = beginExit(f, mode);
    if (first) assert.equal(await first, false);
    await tick();
    assert.equal(!!f.job.cancelled, false);
    assert.equal(f.batch.closed, false);
    response = 1;
    const installing = beginExit(f, mode);
    await tick();
    f.worker.resolve();
    await f.job.finished;
    await tick();
    assert.equal(f.state.transportClosed, 0);
    assert.deepEqual(f.state.install, []);
    f.write.resolve('done.txt');
    await assertExitCompleted(f, installing);
    assert.equal(f.job.autoSave.path, 'done.txt');
  });

  test(mode + ': timed-out auto TXT can fail safely; retry requires explicit discard', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let discard = false, prompts = 0;
    const f = autoFixture(t, 'current', { answer(options) {
      if (options.title !== '미저장 일괄 결과 확인') return { response: 1 };
      prompts++;
      assert.equal(options.defaultId, 0);
      assert.equal(options.cancelId, 0);
      assert.match(options.buttons[1], /폐기/);
      return { response: Number(discard) };
    } });
    const installing = beginExit(f, mode);
    await tick();
    t.mock.timers.tick(15000);
    await assertExitStopped(f, installing, /저장이 아직 끝나지 않았습니다.*다시 시도/);
    f.write.reject(new Error('mock late failure'));
    await tick();
    await f.invoke('batch:export', { ...currentTxt, format: 'xlsx' });
    const cancelled = beginExit(f, mode);
    if (cancelled) assert.equal(await cancelled, false);
    await tick();
    assert.equal(prompts, 1);
    assert.equal(f.batch.closed, false);
    assert.equal(f.batch.autoSaveSnapshots.get('current').rows[0].output, '검증용 결과');
    discard = true;
    await assertExitCompleted(f, beginExit(f, mode));
    assert.equal(prompts, 2);
  });
}

test('a complete manual TXT supersedes a late failed auto TXT without a discard prompt', async t => {
  const f = autoFixture(t, 'current');
  await f.invoke('batch:export', currentTxt);
  const installing = beginExit(f, 'update');
  await tick();
  f.write.reject(new Error('mock disk full'));
  await assertExitCompleted(f, installing);
  assert.deepEqual(f.copies, ['검증용 결과']);
  assert.equal(f.job.autoSave.status, 'failed');
  assert.deepEqual(f.state.dialogs, ['업데이트 후 다시 시작']);
});

for (const mode of ['ordinary', 'update']) {
  test(mode + ': a timed-out manual save still protects the only result', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const entered = Promise.withResolvers(), write = Promise.withResolvers();
    const f = desktopFixture(t, {
      writeResult: () => { entered.resolve(); return write.promise; }
    });
    f.batch.autoSaveSnapshots.clear();
    const start = t.mock.method(f.batch, 'start', () =>
      (f.batch.job = { id: 'next', active: false, rows: [] }));
    const saving = f.invoke('batch:export', currentTxt);
    const failed = assert.rejects(saving, /mock late manual failure/);
    try {
      await entered.promise;
      const installing = beginExit(f, mode);
      await tick();
      t.mock.timers.tick(15000);
      await assertExitStopped(f, installing, /아직 끝나지 않았습니다/);
      assert.equal(f.batch.hasManualSaves(), true);
      await assert.rejects(f.invoke('batch:start', 'next'), /저장/);
      assert.equal(start.mock.callCount(), 0);
    } finally {
      write.reject(new Error('mock late manual failure'));
      await failed;
    }
    assert.equal(f.batch.fileExportRows(currentTxt)[0].output, '검증용 결과');
    assert.equal((await f.invoke('batch:start', 'next')).id, 'next');
  });
}

test('desktop update: cleanup lost its renderer before approval, cancel the helper', async t => {
  const f = desktopFixture(t);
  f.batch.autoSaveSnapshots.clear();
  const stopping = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(f.batch, 'close', async () => { stopping.resolve(); await release.promise; });
  const installing = beginExit(f, 'update');
  await stopping.promise;
  f.window.webContents.emit('did-start-navigation', { isMainFrame: true });
  f.window.webContents.emit('did-finish-load');
  release.resolve();
  await assert.rejects(installing, /업데이트를 취소.*다시 실행/);
  assert.deepEqual(f.state.install, ['start','ready','cancel']);
  assert.equal(f.state.quitAccepted,0);
  // The old renderer that invoked install no longer exists to show its IPC error.
  assert.deepEqual(f.state.errors,[{title:'SessionDock 업데이트 취소',
    message:'종료 중 화면이나 설정이 변경되어 업데이트를 취소했습니다. 앱을 다시 실행한 뒤 시도해 주세요.'}]);
});

test('desktop update: overlapping exit cannot install and has actionable feedback', async t => {
  const f = savingFixture(t);
  const save = f.invoke('batch:export', recovered);
  await f.entered;
  f.app.quit();
  await tick();
  try {
    await assert.rejects(f.invoke('update:install'), e => {
      assert.match(updateErrorText(e), /종료.*다시 시도/);
      return true;
    });
    assert.deepEqual(f.state.install, []);
  } finally {
    f.write.resolve();
    await save;
  }
});

test('desktop update: unexpected save check failure blocks handoff without exposing exception text', async t => {
  const f = desktopFixture(t);
  f.batch.autoSaveSnapshots.clear();
  t.mock.method(f.batch,'waitForManualSaves',async () => { throw Error('internal fixture details'); });
  await assertExitStopped(f,beginExit(f,'update'),/결과.*확인.*다시 저장/);
});

test('desktop update: stalled auto TXT names the save and retry action', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = autoFixture(t,'current');
  const installing = beginExit(f,'update');
  await tick();
  t.mock.timers.tick(15000);
  try {
    await assertExitStopped(f,installing,/TXT 자동 저장이 아직 끝나지 않았습니다.*다시 시도/);
  } finally { f.write.resolve('fixture.txt'); }
  await tick();
  await assertExitCompleted(f,beginExit(f,'update'));
});

test('safety: a registered shared catalog survives ordinary JSON export and regular files can be replaced', async t=>{
  const f=desktopFixture(t);
  f.store.exportData=()=>({version:1,sessions:[],snippets:[],folders:[]});
  fs.writeFileSync(f.output,'original');
  f.shared.listSources=()=>[{path:f.output}];
  await assert.rejects(f.invoke('sessions:export'));
  assert.equal(fs.readFileSync(f.output,'utf8'),'original');
  f.shared.listSources=()=>[];
  await f.invoke('sessions:export');
  assert.equal(JSON.parse(fs.readFileSync(f.output,'utf8')).version,1);
});

test('safety: saving an automation file keeps the entire accepted name',async t=>{
  const f=desktopFixture(t);
  const name='기기-'+ 'x'.repeat(97)+'A';
  await f.invoke('automation:save-flow',{name,steps:[]});
  assert.equal(JSON.parse(fs.readFileSync(f.output,'utf8')).name,name);
});

test('safety: legacy blank waits reopen for editing but cannot run or replace an existing file',async t=>{
  const f=desktopFixture(t);
  const {validateFlowSteps,AutomationService}=require('../src/lib/automation-service.cjs');
  const steps=[{type:'sendLine',text:'show clock'},{type:'waitFor',pattern:''}];
  assert.doesNotThrow(()=>validateFlowSteps(steps,{editing:true}));
  assert.throws(()=>validateFlowSteps([...steps,null],{editing:true}));
  assert.throws(()=>validateFlowSteps(steps));
  const service=new AutomationService({getConnectionInfo:()=>({status:'connected'}),input:assert.fail});
  t.after(()=>service.close());
  assert.throws(()=>service.start({connectionId:'local',steps}),{code:'ERR_AUTOMATION_VALIDATION'});
  fs.writeFileSync(f.output,'keep existing');
  await assert.rejects(f.invoke('automation:save-flow',{name:'초안',steps}),/대기 문자/);
  assert.equal(fs.readFileSync(f.output,'utf8'),'keep existing');
  steps[1].pattern='#';
  await f.invoke('automation:save-flow',{name:'마침',steps});
  assert.deepEqual(JSON.parse(fs.readFileSync(f.output,'utf8')).steps,steps);
});


test('automation preflight: excessive Enter in any reply is caught before saving or sending earlier commands',async t=>{
  const f=desktopFixture(t), {validateFlowSteps,AutomationService}=require('../src/lib/automation-service.cjs');
  const sent=[];
  const service=new AutomationService({getConnectionInfo:()=>({status:'connected'}),input:(id,data)=>sent.push(data)});
  t.after(()=>service.close());
  const text='가'.repeat(21845)+'a';
  fs.writeFileSync(f.output,'old file');
  for (const step of [{type:'sendLine',text},{type:'expectSend',pattern:'go',text,sendLine:true},
    {type:'respond',cases:[{pattern:'go',text,sendLine:true}]},
    {type:'if',pattern:'ready',then:[],else:[{type:'sendLine',text}]}]) {
    const steps=[{type:'sendLine',text:'show clock'},step];
    assert.doesNotThrow(()=>validateFlowSteps(steps,{editing:true}));
    assert.throws(()=>service.start({connectionId:'test',steps}),{code:'ERR_AUTOMATION_VALIDATION'});
    await assert.rejects(f.invoke('automation:save-flow',{name:'검사',steps}));
  }
  assert.deepEqual(sent,[]);assert.equal(fs.readFileSync(f.output,'utf8'),'old file');
  assert.doesNotThrow(()=>validateFlowSteps([{type:'send',text},{type:'sendLine',text:text.slice(0,-1)}]));
  // Expanded values are bounded again after substitution at runtime.
  assert.doesNotThrow(()=>validateFlowSteps([{type:'sendLine',text:'{{last}}'+text.slice(8)}]));
});


test('automation files: a UTF-8 marker opens without changing the flow or an intentional blank name', async t => {
  const f = desktopFixture(t);
  const flow = {name:'',steps:[{type:'sendLine',text:'장비\r\n확인'}]};
  fs.writeFileSync(f.output,'\uFEFF'+JSON.stringify({version:1,...flow}));
  const result = await f.invoke('automation:open-flow');
  assert.deepEqual(structuredClone(result),flow);
});

test('automation files: malformed JSON and non-UTF8 input cannot echo data or replace commands with fallback characters', async t => {
  const f = desktopFixture(t);
  for (const bytes of ['incorrect_PRIVATE_CONTENT', Buffer.concat([Buffer.from('{"version":1,"steps":[{"type":"send","text":"'),Buffer.from([0x81,0xc0]),Buffer.from('"}]}')])]) {
    fs.writeFileSync(f.output,bytes);
    await assert.rejects(f.invoke('automation:open-flow'),{message:'자동화 작업 파일 형식이 올바르지 않습니다.'});
  }
});

test('automation files: missing source, protected destination and missing folder use fixed diagnostics', async t => {
  let dest;
  const f = desktopFixture(t,{chooseSave:async()=>({filePath:dest}),chooseOpen:async()=>({filePaths:[dest]})});
  dest=path.join(path.dirname(f.output),'EACCES-PRIVATE-ENOSPC','ERR_AUTOMATION_DISCONNECTED.json');
  await assert.rejects(f.invoke('automation:open-flow'),{message:'ERR_AUTOMATION_FILE_MISSING'});
  await assert.rejects(f.invoke('automation:choose-python'),{message:'ERR_AUTOMATION_FILE_MISSING'});
  const flow = {name:'info',steps:[{type:'sleep',durationMs:10}]};
  await assert.rejects(f.invoke('automation:save-flow',flow),{message:'ERR_AUTOMATION_FOLDER_MISSING'});
  dest=f.shared.filePath;
  fs.writeFileSync(dest,'keep');
  await assert.rejects(f.invoke('automation:save-flow',flow),{message:'ERR_AUTOMATION_FILE_PROTECTED'});
  assert.equal(fs.readFileSync(dest,'utf8'),'keep');
});

test('automation files: an oversized selection, directory and cancellation remain distinguishable', async t => {
  let choice;
  const f = desktopFixture(t,{chooseOpen:async()=>choice});
  fs.writeFileSync(f.output,Buffer.alloc(512*1024+1));
  choice={filePaths:[f.output]};
  await assert.rejects(f.invoke('automation:open-flow'),{message:'자동화 작업 파일이 너무 큽니다.'});
  choice={filePaths:[path.dirname(f.output)]};
  await assert.rejects(f.invoke('automation:open-flow'),{message:'ERR_AUTOMATION_FILE_TYPE'});
  choice={canceled:true};
  assert.equal(await f.invoke('automation:open-flow'),null);
});

function mappingFixture(t) {
  const {invoke, store, shared, updater} = desktopFixture(t);
  const settings = { updateCheckOnStartup:true, keymap:[{key:'F2',text:'original',enabled:true}], sharedCredentialBindings:{other:'saved'} };
  const credential = {id:'c1',name:'운영',updatedAt:'v1'};
  const source = {id:'team',name:'공유 목록'};
  const writes = [];
  store.getSettings = () => structuredClone(settings);
  store.saveSettings = changes => { writes.push(structuredClone(changes)); Object.assign(settings,changes); return settings; };
  store.listCredentials = () => [credential];
  shared.listSources = () => [source];
  updater.setFolder = () => {};
  const choose = (id='c1',previous='') => invoke('shared:credential',{sourceId:'team',credentialId:id},
    {sourceName:'공유 목록',previous,credential:id ? {name:'운영',updatedAt:'v1'} : undefined});
  return {invoke,choose,settings,source,credential,writes};
}

test('editor IPC: prevent global mappings from overwriting a later change', async t => {
  const {invoke,settings,writes}=mappingFixture(t);
  const options={expectedKeymap:structuredClone(settings.keymap)};
  await invoke('settings:save',{keymap:[]},options);
  await assert.rejects(invoke('settings:save',{keymap:options.expectedKeymap},options), /키 매핑.*변경/);
  assert.deepEqual(settings.keymap,[]);
  assert.equal(writes.length,1);
});

for (const change of ['name','revision','removal','source','assignment']) {
  test('editor IPC: reject a stale shared account '+change, async t => {
    const {credential,source,settings,choose,writes}=mappingFixture(t);
    if(change==='name')credential.name='다른 계정';
    if(change==='revision')credential.updatedAt='v2';
    if(change==='removal')credential.id='different';
    if(change==='source')source.name='새 공유 목록';
    if(change==='assignment')settings.sharedCredentialBindings.team='other';
    await assert.rejects(choose(), /변경|찾을 수 없/);
    assert.equal(writes.length,0);
  });
}

test('editor IPC: assign and unlink an account without losing a different source', async t => {
  const {choose,settings,writes}=mappingFixture(t);
  await choose();
  assert.equal(settings.sharedCredentialBindings.team,'c1');
  await assert.rejects(choose('','different'), /변경/);
  await choose('','c1');
  assert.deepEqual(writes,[{sharedCredentialBindings:{other:'saved',team:'c1'}},{sharedCredentialBindings:{other:'saved'}}]);
});


test('credential IPC: require a versioned edit and an approved deletion snapshot with current sources',async t=>{
  const {store,shared,invoke}=desktopFixture(t);
  const writes=[],source={id:'location',name:'Shared'};
  shared.listSources=()=>[source];
  store.saveCredential=(input,options)=>{writes.push([input,options]);return {id:'one'};};
  store.planCredentialDeletion=(id,sources)=>({id,sources,revision:'token'});
  store.deleteCredential=(...args)=>{writes.push(args);return true;};
  await invoke('credentials:save',{id:'one',expectedUpdatedAt:'1'});
  assert.deepEqual(structuredClone(writes),[[{id:'one',expectedUpdatedAt:'1'},{requireVersion:true}]]);
  assert.deepEqual(await invoke('credentials:delete-plan','one'),{id:'one',sources:[source],revision:'token'});
  for(const options of [null,{}, {detach:true}, {revision:''}])await assert.rejects(invoke('credentials:delete','one',options),/ERR_CREDENTIAL_CHANGED/);
  await invoke('credentials:delete','one',{revision:'token',detach:true});
  assert.deepEqual(structuredClone(writes.slice(1)),[['one',{revision:'token',detach:true},[source]]]);
});

for(const [code,marker] of [['ENOSPC','SPACE'],['EACCES','ACCESS'],['EIO','WRITE'],['ERR_CREDENTIAL_CHANGED','CHANGED']]) {
  test('credential IPC: only a safe status is returned for '+code,async t=>{
    const {store,invoke}=desktopFixture(t);
    store.saveCredential=()=>{throw Object.assign(new Error('account.key private/location'),{code});};
    await assert.rejects(invoke('credentials:save',{name:'sample'}),{message:'ERR_CREDENTIAL_'+marker});
  });
}


test('bulk settings IPC: require a plan revision and validate local ids before preview and apply',async t=>{
  const {store,invoke}=desktopFixture(t), calls=[];
  store.planSessionUpdates=input=>{calls.push(['plan',input]);return {revision:'valid'};};
  store.updateSessions=input=>{calls.push(['apply',input]);return [];};
  const input={ids:['one'],patch:{port:2222}};
  await assert.rejects(invoke('sessions:plan-update-many',{...input,ids:['shared_one']}),/공유/);
  for(const revision of [undefined,'',false])await assert.rejects(invoke('sessions:update-many',{...input,revision}),{message:'ERR_STALE_PLAN',code:'ERR_STALE_PLAN'});
  const {revision}=await invoke('sessions:plan-update-many',input);
  await invoke('sessions:update-many',{...input,revision});
  assert.deepEqual(calls,[['plan',input],['apply',{...input,revision:'valid'}]]);
});
for(const [code,status] of [['EACCES','ERR_BULK_ACCESS'],['ENOSPC','ERR_BULK_SPACE'],['EIO','ERR_BULK_WRITE'],['ERR_STALE_PLAN','ERR_STALE_PLAN'],['ERR_NOT_FOUND','ERR_NOT_FOUND'],['ERR_CREDENTIAL_CHANGED','ERR_CREDENTIAL_CHANGED']]){
  test('bulk settings IPC: safe error '+code,async t=>{
    const {store,invoke}=desktopFixture(t);
    store.updateSessions=()=>{throw Object.assign(new Error('secret private/location'),{code});};
    await assert.rejects(invoke('sessions:update-many',{ids:['one'],patch:{port:2222},revision:'approved'}),{message:status,code:status});
  });
}


test('saved quick key: dispatch a bounded one-use secret only for an explicitly pinned local key',async t=>{
  const f=desktopFixture(t);
  const expectedTarget={protocol:'ssh',host:'example.test',port:22,username:'user',jumpSessionId:'',authType:'key',
    privateKeyPath:'a.key',updatedAt:'2026-03-10T00:00:00.000Z',credentialId:''};
  const passphrase='one-use-fixture';
  await f.invoke('ssh:connect','saved',{expectedTarget,passphrase});
  assert.equal(f.state.connectOptions.passphrase,passphrase);
  for (const malformed of [null,1,{},'','\0','a'.repeat(16385)]) {
    await assert.rejects(f.invoke('ssh:connect','invalid',{expectedTarget,passphrase:malformed}));
  }
  for(const change of [{protocol:'telnet'},{authType:'agent'},{credentialId:'other'},{privateKeyPath:''},{updatedAt:undefined}]) {
    await assert.rejects(f.invoke('ssh:connect','invalid',{expectedTarget:{...expectedTarget,...change},passphrase}));
  }
  await assert.rejects(f.invoke('ssh:connect','invalid',{passphrase}));
  await f.invoke('ssh:connect','ordinary');assert.equal(f.state.connectOptions.passphrase,undefined);
});

test('log state: connected status reconciles policy changes without a second automatic open', t => {
  const f = desktopFixture(t), calls = [];
  f.ssh.setLogging = async (...args) => calls.push(args);
  function connected(id, enabled, logSource, logStream) {
    f.store.getSettings().logEnabled = enabled;
    f.connections.set(id, { id, logSource, logStream });
    f.hooks.deliver({ type: 'status', status: 'connected', id });
  }
  connected('no-attempt', true);
  connected('failed-policy', true, 'global');
  connected('failed-session', true, 'session');
  connected('live-session', false, 'session', {});
  connected('stop', false, 'global', {});
  connected('stop-failed', false, 'global');
  assert.deepEqual(calls, [['no-attempt', true, 'global'], ['stop', false, 'global'], ['stop-failed', false, 'global']]);
});

for (const [name, method] of [['add','addSource'],['remove','removeSource'],['refresh','refreshSource']]) {
  test('shared IPC: '+name+' masks filesystem details and only invalidates a replacement document', async t => {
    const f = desktopFixture(t);
    const changes = () => f.events.filter(event => event.type === 'shared-sessions-changed').length;
    f.shared[method] = async () => { throw Object.assign(Error('EACCES D:/private/store.json'), {code:'ERR_SHARED_READ'}); };
    await assert.rejects(f.invoke('shared:'+name,'a'), error => error.message === 'ERR_SHARED_READ');
    f.shared[method] = async () => false;
    await f.invoke('shared:'+name,'a');
    assert.equal(changes(),0);
    f.shared[method] = async () => { throw Error('EIO D:/private/source.json'); };
    await assert.rejects(f.invoke('shared:'+name,'a'), error => error.message === 'ERR_SHARED_OPERATION');
    f.shared[method] = async () => { throw Object.assign(Error('server name'),{code:'ERR_SHARED_PRIVATE'}); };
    await assert.rejects(f.invoke('shared:'+name,'a'), error => error.message === 'ERR_SHARED_OPERATION');
    let release;
    f.shared[method] = () => new Promise(resolve => {release = resolve;});
    const op = f.invoke('shared:'+name,'a');
    await Promise.resolve();
    f.window.webContents.emit('did-start-navigation',{isMainFrame:true});
    release(false);
    await op;
    assert.equal(changes(),1);
  });
}

for (const mode of ['ok','denied','absent','unbound','refused']) {
  test('shared IPC: removing a list handles the current binding only, '+mode, async t => {
    const {shared,store,invoke} = desktopFixture(t);
    const bindings = {other:'retain'};
    if (mode !== 'unbound') bindings.a = 'first';
    const writes = [];
    shared.removeSource = async id => {
      assert.equal(id,'a');
      if (mode === 'refused') throw Object.assign(Error('blocked'),{code:'ERR_SHARED_BUSY'});
      bindings.late = 'also retain';
      return mode !== 'absent';
    };
    store.getSettings = () => ({sharedCredentialBindings:{...bindings}});
    store.saveSettings = input => {
      writes.push(structuredClone(input));
      if (mode === 'denied') throw Error('private');
    };
    if (mode === 'refused') await assert.rejects(invoke('shared:remove','a'),/ERR_SHARED_BUSY/);
    else {
      const result = structuredClone(await invoke('shared:remove','a'));
      assert.deepEqual(result,mode === 'denied' ? {removed:true,bindingPending:true} : mode !== 'absent');
    }
    assert.deepEqual(writes,['ok','denied'].includes(mode) ? [{sharedCredentialBindings:{other:'retain',late:'also retain'}}] : []);
  });
}

for (const method of ['saveSnippet','deleteSnippet']) {
  for (const [code,status] of [['EACCES','ERR_SNIPPET_ACCESS'], ['ENOSPC','ERR_SNIPPET_SPACE'], ['EIO','ERR_SNIPPET_WRITE'], ['ERR_SNIPPET_CHANGED','ERR_SNIPPET_CHANGED']]) {
    test('command library IPC: ' + method + ' hides storage paths on ' + code, async t => {
      const {store,invoke}=desktopFixture(t);
      const before={id:'one',name:'시계',command:'show clock'};
      store[method]=(...args)=>{
        assert.deepEqual(args[1],before);
        throw Object.assign(new Error('private/path'),{code});
      };
      await assert.rejects(invoke(method === 'saveSnippet' ? 'snippets:save' : 'snippets:delete',method === 'saveSnippet' ? before : before.id,before),{message:status,code:status});
    });
  }
}
