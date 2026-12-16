'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const crt = require('../src/lib/securecrt-import.cjs');
const { fileDigest } = require('../scripts/release-integrity.cjs');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-perf-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('SecureCRT: worker preserves sorted skips and leaves the event loop available', async t => {
  const dir = tempRoot(t);
  const unsupported = 'S:"Protocol Name"=Serial\n';
  for (let i = 99; i >= 0; --i) fs.writeFileSync(path.join(dir, i + '.ini'), unsupported);
  fs.writeFileSync(path.join(dir, 'Default.ini'), unsupported);
  const sync = crt.importSecureCrtDirectory(dir);
  assert.equal(sync.skipped.length, 100);
  assert.deepEqual(sync.skipped.slice(0, 3).map(row => row.name), ['0', '1', '10']);
  let turns = 0;
  const beat = setInterval(() => { turns++; }, 1);
  try {
    const result = await crt.importSecureCrtDirectoryAsync(dir);
    assert.ok(turns > 0);
    assert.deepEqual(result, sync);
  } finally { clearInterval(beat); }
});

test('SecureCRT: a linked entry is excluded and a linked root is rejected', async t => {
  const root = tempRoot(t), dir = path.join(root, 'Sessions');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(root, 'fixture.ini'), 'S:"Protocol Name"=Serial\n');
  fs.symlinkSync(path.join(root, 'fixture.ini'), path.join(dir, 'linked.ini'), 'file');
  const result = await crt.importSecureCrtDirectoryAsync(root);
  assert.deepEqual(result, crt.importSecureCrtDirectory(root));
  assert.equal(result.skipped.length, 0);
  assert.match(result.warnings[0], /linked.ini.*심볼릭/);
  const linked = path.join(root, 'alias');
  fs.symlinkSync(dir, linked, 'dir');
  await assert.rejects(crt.importSecureCrtDirectoryAsync(linked), /심볼릭/);
});

test('SecureCRT: directory depth, XML bounds and cancellation are preserved', async t => {
  const root = tempRoot(t);
  fs.mkdirSync(path.join(root, ...Array(33).fill('sub')), { recursive: true });
  await assert.rejects(crt.importSecureCrtDirectoryAsync(root), /깊이/);
  await assert.rejects(crt.importSecureCrtXmlAsync(Buffer.alloc(16 * 1024 * 1024 + 1)), /크기 제한/);
  const invalid = Buffer.from([0, 65]);
  assert.throws(() => crt.importSecureCrtXml(invalid), /허용되지 않는 문자/);
  await assert.rejects(crt.importSecureCrtXmlAsync(invalid), /허용되지 않는 문자/);
  const controller = new AbortController();
  const job = crt.importSecureCrtDirectoryAsync(root, { signal: controller.signal });
  controller.abort();
  await assert.rejects(job, { code: 'ABORT_ERR' });
});

test('SecureCRT: XML worker preserves the parser outcome', async t => {
  const xml = '<VanDyke><key name="Sessions"><key name="Serial"><string name="Protocol Name">Serial</string></key></key></VanDyke>';
  let expected;
  try { expected = crt.importSecureCrtXml(xml); }
  catch (error) {
    assert.equal(error.code, 'ERR_XML_DEPENDENCY');
    t.diagnostic('saxes not installed: checking identical missing-dependency behavior, not a successful XML parse');
    await assert.rejects(crt.importSecureCrtXmlAsync(xml), { code: 'ERR_XML_DEPENDENCY' });
    return;
  }
  assert.deepEqual(await crt.importSecureCrtXmlAsync(xml), expected);
});

test('release: digest matches reference across 1 MiB boundaries without whole-file reads', t => {
  const file = path.join(tempRoot(t), 'data.bin'), mib = 1024 * 1024;
  const original = fs.readSync, buffers = new Set();
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    assert.equal(length, mib);
    buffers.add(buffer);
    return original(fd, buffer, offset, length, position);
  });
  for (const size of [0, mib - 1, mib, mib + 1, 2 * mib + 13]) {
    const data = Buffer.alloc(size, 0xA5);
    if (size) data[size - 1] = 0x33;
    fs.writeFileSync(file, data);
    assert.deepEqual(fileDigest(file), { size, sha256: createHash('sha256').update(data).digest('hex') });
  }
  assert.equal(buffers.size, 1);
});

test('WindTerm maps approved options and keeps one warning per category in original order', () => {
  const { applyWindTermOptions, parseWindTermFile, importWindTermSessions } = require('../src/lib/windterm-import.cjs');
  const item = { 'session.label': 'Demo', 'session.port': 2222, 'session.group': 'A > B',
    'session.startupCommand': 'fixture-only', 'ssh.authAgent': true, 'ssh.proxyDns': true,
    'ssh.proxyWorkingDirectory': 'fixture-only', 'jump.autoLogin': true };
  const draft = {};
  applyWindTermOptions(item, draft);
  const [parsed] = parseWindTermFile(Buffer.from(JSON.stringify([item])));
  const second = {};
  applyWindTermOptions(parsed, second);
  assert.deepEqual(second, draft);
  assert.deepEqual([draft.name, draft.folder, draft.port, draft.rememberPassword], ['Demo', 'A/B', 2222, false]);
  assert.deepEqual(draft.importWarnings.map(w => w.split(' ')[0]), ['저장된', '프록시', '개인키·에이전트', '스크립트·자동']);
  assert.doesNotMatch(JSON.stringify(draft), /fixture-only/);
  applyWindTermOptions({ ...item, 'jump.autoLogin': 'off' }, second);
  assert.equal(second.importWarnings.length, 2);
  assert.throws(() => importWindTermSessions(Array(5001)), /5,000/);
});

test('shortcut binding index: reuse, in-place invalidation, empty labels and descriptor checks', () => {
  const { effectiveBindings, shortcutLabel } = require('../src/lib/shortcut-overrides.cjs');
  const id = 'toolbar-new', map = {};
  const original = effectiveBindings(map);
  assert.ok(Object.isFrozen(original));
  assert.equal(effectiveBindings(map), original);
  assert.deepEqual(original.filter(b => b.actionId === id).map(b => b.sequence), ['Alt+KeyN', 'Ctrl+KeyN']);
  map[id] = [];
  assert.equal(shortcutLabel(id, map), '미지정');
  const disabled = effectiveBindings(map);
  assert.notEqual(disabled, original);
  assert.equal(disabled.some(b => b.actionId === id), false);
  assert.equal(shortcutLabel(id, map), '미지정');
  assert.equal(effectiveBindings(map), disabled);
  delete map[id];
  assert.deepEqual(effectiveBindings(map), original);
  Object.defineProperty(map, id, { get() { assert.fail('getter called'); } });
  assert.throws(() => shortcutLabel(id, map), /접근자/);
});

test('shared IPC: unchanged public projection builds once; store/owner changes refuse stale plans', async t => {
  const exporter = require('../src/lib/folder-shared-export.cjs');
  const { registerFolderSharedExport } = require('../src/lib/folder-shared-export-ipc.cjs');
  const build = t.mock.method(exporter, 'buildFolderSharedExport');
  const destination = path.join(tempRoot(t), 'out.json');
  const handlers = {}, protectedFiles = [path.join(path.dirname(destination), 'protected.json')];
  const sessions = [{ id: 'one', name: 'Demo', folder: 'Local', protocol: 'ssh', host: '192.0.2.1', port: 22, notes: 'local-only' }];
  const folders = ['Local', 'Local/Empty'];
  let epoch = 1, reads = 0, saves = 0, onDialog, onCommit;
  // Isolate IPC from native dialogs and disk; real projection and live
  // revision comparisons run at every checkpoint, including the last one.
  t.mock.method(exporter, 'inspectJsonDestination', async (name, files) => {
    assert.equal(name, destination);
    assert.deepEqual(files, protectedFiles);
    return { target: name, stamp: null };
  });
  t.mock.method(exporter, 'writeFreshJsonExclusive', async (name, bytes, files, validate) => {
    assert.deepEqual(files, protectedFiles);
    assert.equal(name, destination);
    assert.doesNotMatch(bytes.toString(), /local-only/);
    assert.equal(JSON.parse(bytes).sessions.length, 1);
    onCommit?.();
    validate();
    saves++;
    return { path: name };
  });
  registerFolderSharedExport({
    store: { listSessions() { reads++; return sessions; }, listFolders: () => folders },
    protectedFiles: () => protectedFiles, owner: () => epoch, getWindow: () => null,
    dialog: { async showSaveDialog() { onDialog?.(); return { filePath: destination }; } },
    handle(name, handler, options) { assert.equal(options.mainFrame, true); handlers[name] = handler; }
  });
  const preview = () => handlers['folders:shared-export-preview']('Local').token;
  const save = token => handlers['folders:shared-export-save']({ token, confirm: true });
  const token = preview();
  sessions[0].notes = 'also-local-only';
  assert.equal((await save(token)).sessionCount, 1);
  assert.equal(build.mock.callCount(), 1);
  assert.ok(reads >= 5);
  const changed = preview();
  sessions[0].host = '192.0.2.2';
  await assert.rejects(save(changed), { code: 'ERR_STALE_PLAN' });
  onDialog = () => folders.push('Local/New');
  await assert.rejects(save(preview()), { code: 'ERR_STALE_PLAN' });
  onDialog = () => epoch++;
  await assert.rejects(save(preview()), { code: 'ERR_STALE_PLAN' });
  onDialog = null;
  onCommit = () => { sessions[0].name = 'Changed'; };
  await assert.rejects(save(preview()), { code: 'ERR_STALE_PLAN' });
  assert.equal(build.mock.callCount(), 5);
  assert.equal(saves, 1);
});

test('SecureCRT worker enforces total input size independently of per-file limit', async t => {
  const root = tempRoot(t);
  // Sparse files with no usable settings; no session or credential fixtures.
  for (let i = 0; i < 33; ++i) {
    const file = path.join(root, i + '.ini');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 2 * 1024 * 1024);
  }
  await assert.rejects(crt.importSecureCrtDirectoryAsync(root), { code: 'ERR_IMPORT_LIMIT' });
});

test('update: first paint is the earliest start; manual, setting and close paths cancel the timer', async t => {
  const { UpdateService } = require('../src/lib/update-service.cjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const folder = tempRoot(t), calls = [];
  const updater = new UpdateService({
    currentVersion: '0.2.1', deferStartup: true,
    worker: async (_python, _helper, command, input) => {
      assert.equal(command, 'scan');
      calls.push(input.folder);
      return { candidate: null };
    }
  });
  updater.setFolder(folder);
  let published = 0;
  updater.scheduleStartupCheck(folder, () => published++);
  t.mock.timers.tick(2000);
  assert.equal(calls.length, 0);
  updater.startupReady();
  updater.startupReady();
  t.mock.timers.tick(999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await Promise.all([...updater.operations]);
  assert.deepEqual(calls, [folder]);
  assert.equal(published, 1);
  await updater.close();
  for (const action of ['manual', 'settings', 'close']) {
    const service = new UpdateService({ currentVersion: '0.2.1', deferStartup: true,
      worker: async () => { calls.push(action); return { candidate: null }; } });
    service.setFolder(folder);
    service.scheduleStartupCheck(folder, () => published++);
    service.startupReady();
    if (action === 'manual') await service.check(folder);
    if (action === 'settings') service.setFolder(path.join(folder, 'other'));
    if (action === 'close') await service.close();
    t.mock.timers.tick(2000);
    await service.close();
  }
  assert.deepEqual(calls, [folder, 'manual']);
  assert.equal(published, 1);
});

test('shared replace: confirmation and the last writer check still reject changed projections', async t => {
  const exporter = require('../src/lib/folder-shared-export.cjs');
  const { registerFolderSharedExport } = require('../src/lib/folder-shared-export-ipc.cjs');
  const build = t.mock.method(exporter, 'buildFolderSharedExport');
  const destination = path.join(tempRoot(t), 'replace.json');
  const handlers = {}, session = { id: 'entry', name: 'A', folder: 'Local', protocol: 'telnet', host: '192.0.2.8', port: 23 };
  let phase = '', writes = 0;
  t.mock.method(exporter, 'inspectJsonDestination', async name => ({ target: name, stamp: 'fixture' }));
  t.mock.method(exporter, 'replaceConfirmedJson', async (name, bytes, expected, protections, validate) => {
    assert.equal(name, destination);
    assert.equal(expected.stamp, 'fixture');
    assert.deepEqual(protections(), ['protected.json']);
    validate();
    if (phase === 'rename') session.localEcho = true;
    validate();
    writes++;
    return { path: name };
  });
  registerFolderSharedExport({
    store: { listSessions: () => [session], listFolders: () => ['Local'] },
    protectedFiles: () => ['protected.json'], sharedSourceFiles: () => [destination],
    owner: () => 1, getWindow: () => null, handle(name, fn) { handlers[name] = fn; },
    dialog: {
      async showOpenDialog() { return { filePaths: [destination] }; },
      async showMessageBox() {
        if (phase === 'confirm') session.name = 'B';
        return { response: 0 };
      }
    }
  });
  const save = () => handlers['folders:shared-export-save']({
    token: handlers['folders:shared-export-preview']('Local').token, confirm: true, mode: 'replace'
  });
  await save();
  assert.equal(build.mock.callCount(), 1);
  phase = 'confirm';
  await assert.rejects(save(), { code: 'ERR_STALE_PLAN' });
  phase = 'rename';
  await assert.rejects(save(), { code: 'ERR_STALE_PLAN' });
  assert.equal(build.mock.callCount(), 3);
  assert.equal(writes, 1);
});

test('SecureCRT: entry limit applies even to ignored file types', t => {
  const root = tempRoot(t);
  const name = 'ignored.txt';
  fs.writeFileSync(path.join(root, name), '');
  const [entry] = fs.readdirSync(root, { withFileTypes: true });
  t.mock.method(fs, 'readdirSync', () => Array(20001).fill(entry));
  assert.throws(() => crt.importSecureCrtDirectory(root), /항목이 너무/);
});

test('ZIP: reuse only matching content within the same scope; final checks extract again', t => {
  const { verifyZip } = require('../scripts/publish-portable.cjs');
  const root = tempRoot(t), sourceDirectory = path.join(root, 'source');
  const zip = path.join(root, 'fixture.zip'), copy = path.join(root, 'stage.zip');
  const makeTree = dir => {
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'SessionDock.exe'), 'test application');
    fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'test data');
  };
  makeTree(sourceDirectory);
  fs.writeFileSync(zip, 'test archive');
  fs.copyFileSync(zip, copy);
  // The extractor is a test double. No external process or real build is used.
  let extractions = 0;
  t.mock.method(require('node:child_process'), 'execFileSync', (_cmd, args, options) => {
    const destination = options.env?.SESSIONDOCK_VERIFY_DIR ?? args.at(-1);
    extractions++;
    makeTree(destination);
  });
  const verificationScope = {};
  const initial = verifyZip({ sourceDirectory, zip, verificationScope });
  assert.deepEqual(verifyZip({ sourceDirectory, zip: copy, verificationScope }), initial);
  assert.equal(extractions, 1);
  assert.deepEqual(verifyZip({ sourceDirectory, zip }), initial);
  assert.equal(extractions, 2);
  fs.writeFileSync(copy, 'another test archive');
  assert.notEqual(verifyZip({ sourceDirectory, zip: copy, verificationScope }).sha256, initial.sha256);
  assert.equal(extractions, 3);
  fs.writeFileSync(path.join(sourceDirectory, 'resources', 'app.asar'), 'different data');
  assert.throws(() => verifyZip({ sourceDirectory, zip: copy, verificationScope }), /SHA256/);
  assert.equal(extractions, 4);
});

test('SecureCRT abort rejects promptly but directory and XML-file imports share the worker-exit lease', async t => {
  const { EventEmitter } = require('node:events');
  const threads = require('node:worker_threads'), workers = [];
  class WorkerDouble extends EventEmitter {
    constructor(_file, { workerData }) {
      super();
      this.kind = workerData.kind;
      this.stops = 0;
      workers.push(this);
    }
    terminate() { this.stops++; return Promise.resolve(0); }
  }
  t.mock.method(threads, 'Worker', function makeWorker(...args) { return new WorkerDouble(...args); });
  t.after(() => { for (const worker of workers) worker.emit('exit', 0); });
  const controller = new AbortController();
  const first = crt.importSecureCrtDirectoryAsync('/fixture/sessions', { signal: controller.signal });
  controller.abort();
  await assert.rejects(first, { code: 'ABORT_ERR' });
  assert.equal(workers[0].stops, 1);

  await assert.rejects(crt.importSecureCrtXmlFileAsync('/fixture/sessions.xml'), { code: 'ERR_SECURECRT_IMPORT_BUSY' });
  workers[0].emit('message', { type: 'result', result: { unwanted: true } });
  await assert.rejects(crt.importSecureCrtDirectoryAsync('/fixture/next'), { code: 'ERR_SECURECRT_IMPORT_BUSY' });
  assert.equal(workers.length, 1);
  workers[0].emit('exit', 0);

  const next = crt.importSecureCrtXmlFileAsync('/fixture/sessions.xml');
  assert.equal(workers[1].kind, 'xml-file');
  const result = { sessions: [], skipped: [], warnings: [] };
  workers[1].emit('message', { type: 'result', result });
  assert.equal(workers[1].stops, 1);
  await assert.rejects(crt.importSecureCrtDirectoryAsync('/fixture/next'), { code: 'ERR_SECURECRT_IMPORT_BUSY' });
  workers[1].emit('exit', 0);
  assert.deepEqual(await next, result);
});
