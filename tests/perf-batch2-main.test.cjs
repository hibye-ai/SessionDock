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
