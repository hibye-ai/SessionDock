'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const { EventEmitter } = require('node:events');
const { saveWindTermFile } = require('../src/lib/windterm-export-file.cjs');

const source = name => fs.readFileSync(path.join(__dirname, '..', 'src', name), 'utf8');
const row = {
  id: '4ee64b19-0a49-40ef-865f-58982ac1baf4', protocol: 'ssh', host: '192.0.2.5',
  port: 22, username: 'demo', name: '검증용', folder: 'A/B', password: 'not-for-export'
};

// Only used on disposable fixtures. Preserve the prior inode like the Windows
// replacement helper without invoking any external process or reading a profile.
async function mockReplace({ target, staged, backup }, beforeCommit) {
  await beforeCommit();
  fs.linkSync(target, backup);
  fs.renameSync(staged, target);
}

function fixture(t, initial = null) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-wt-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'user.sessions');
  if (initial !== null) fs.writeFileSync(target, initial);
  const state = { choice: 0, reads: 0, rows: [row], valid: true };
  const context = {
    parent: {},
    dialog: {
      async showSaveDialog(parent, options) {
        state.chooser = { parent, options };
        return { canceled: false, filePath: target };
      },
      async showMessageBox(parent, options) {
        state.question = { parent, options };
        return { response: state.choice };
      }
    },
    checkOutput: async file => file,
    getSessions() { state.reads++; return state.rows; },
    validate() { if (!state.valid) throw new Error('stale'); }
  };
  return { dir, target, state, context,
    save: (replace = mockReplace) => saveWindTermFile(context, { replace }),
    files: () => fs.readdirSync(dir),
    read: () => fs.readFileSync(target, 'utf8') };
}

test('fresh user.sessions, native chooser, converter and counts only', async t => {
  const f = fixture(t);
  f.state.rows.push({ ...row }, { protocol: 'unsupported' });
  assert.deepEqual(await f.save(), { added: 1, skipped: 1, duplicates: 1, merged: false });
  assert.equal(f.state.chooser.parent, f.context.parent);
  assert.equal(f.state.chooser.options.defaultPath, 'user.sessions');
  assert.deepEqual(f.state.chooser.options.filters[0].extensions, ['*']);
  assert.equal(f.state.question, undefined);
  assert.deepEqual(f.files(), ['user.sessions']);
  const [out] = JSON.parse(f.read());
  assert.equal(out['session.target'], 'demo@192.0.2.5');
  assert.equal(out['session.group'], 'A>B');
  assert.ok(!f.read().includes('not-for-export'));
});

test('default merge preserves UTF-8 BOM, CRLF and untouched original properties; duplicate does not write', async t => {
  const original = '\uFEFF[\r\n  {"unknown":9007199254740993}\r\n]\r\n';
  const f = fixture(t, original);
  assert.deepEqual(await f.save(), { added: 1, skipped: 0, duplicates: 0, merged: true });
  const { options } = f.state.question;
  assert.deepEqual(options.buttons, ['병합', '덮어쓰기', '취소']);
  assert.equal(options.defaultId, 0);
  assert.equal(options.cancelId, 2);
  assert.ok(f.read().startsWith(original.slice(0, original.indexOf('}') + 1)));
  const before = fs.statSync(f.target, { bigint: true });
  const data = f.read();
  assert.deepEqual(await f.save(assert.fail), { added: 0, skipped: 0, duplicates: 1, merged: true });
  assert.equal(f.read(), data);
  assert.equal(fs.statSync(f.target, { bigint: true }).ino, before.ino);
  assert.deepEqual(f.files(), ['user.sessions']);
});

test('overwrite is explicit; 0 additions never erase or create a file', async t => {
  const f = fixture(t, 'broken-json');
  f.state.choice = 1;
  f.state.rows = [{ protocol: 'invalid' }];
  assert.deepEqual(await f.save(assert.fail), { added: 0, skipped: 1, duplicates: 0, merged: false });
  assert.equal(f.read(), 'broken-json');
  f.state.rows = [row];
  assert.deepEqual(await f.save(), { added: 1, skipped: 0, duplicates: 0, merged: false });
  assert.equal(JSON.parse(f.read()).length, 1);
  const fresh = fixture(t);
  fresh.state.rows = [];
  assert.equal((await fresh.save()).added, 0);
  assert.deepEqual(fresh.files(), []);
});

test('cancel in either dialog never reads local sessions or touches the original', async t => {
  const f = fixture(t, '[]');
  f.state.choice = 2;
  assert.equal(await f.save(), null);
  f.context.dialog.showSaveDialog = async () => ({ canceled: true, filePath: f.target });
  assert.equal(await f.save(), null);
  assert.equal(f.state.reads, 0);
  assert.equal(f.read(), '[]');
  assert.deepEqual(f.files(), ['user.sessions']);
});

test('refuse invalid UTF-8, damaged/non-array JSON and oversized files without disclosing input', async t => {
  for (const contents of [Buffer.from([91, 34, 0xff, 34, 93]), '["private-contents"', '{}']) {
    const f = fixture(t, contents);
    await assert.rejects(f.save(), error => !error.message.includes('private-contents'));
    assert.deepEqual(fs.readFileSync(f.target), Buffer.from(contents));
    assert.deepEqual(f.files(), ['user.sessions']);
  }
  const f = fixture(t, '[]');
  fs.truncateSync(f.target, 8 * 1024 * 1024 + 1);
  await assert.rejects(f.save(), /8/);
  assert.equal(f.state.reads, 0);
});

test('reject wrong suffix, relative or redirected output, protected file and hard-linked file', async t => {
  const f = fixture(t, '[]');
  const choose = f.context.dialog.showSaveDialog;
  for (const filePath of ['user.sessions', f.target + '.json', f.target + ':log.sessions'].slice(0, process.platform === 'win32' ? 3 : 2)) {
    f.context.dialog.showSaveDialog = async () => ({ filePath });
    await assert.rejects(f.save());
  }
  f.context.dialog.showSaveDialog = choose;
  f.context.checkOutput = async file => file + '.sessions';
  await assert.rejects(f.save());
  f.context.checkOutput = async () => { throw new Error('protected-private-path'); };
  await assert.rejects(f.save(), error => !error.message.includes('private-path'));
  f.context.checkOutput = async file => file;
  fs.linkSync(f.target, path.join(f.dir, 'other.sessions'));
  await assert.rejects(f.save());
  assert.equal(f.read(), '[]');
  assert.equal(f.state.reads, 0);
});

test('recheck after confirmation and before commit, including a same-length replacement', async t => {
  const f = fixture(t, '[]');
  f.context.dialog.showMessageBox = async () => {
    const other = path.join(f.dir, 'other');
    fs.writeFileSync(other, '{}');
    fs.renameSync(other, f.target);
    return { response: 1 };
  };
  await assert.rejects(f.save(), /변경/);
  assert.equal(f.read(), '{}');
  const g = fixture(t, '[]');
  await assert.rejects(g.save(async (paths, ready) => {
    fs.writeFileSync(g.target, '[{"changed":1}]');
    await mockReplace(paths, ready);
  }), /변경/);
  assert.equal(g.read(), '[{"changed":1}]');
  assert.deepEqual(g.files(), ['user.sessions']);
});

test('stale renderer or replacement failure stops the write and cleans staging data', async t => {
  for (const stale of [true, false]) {
    const f = fixture(t, '[]');
    await assert.rejects(f.save(async (_paths, ready) => {
      f.state.valid = !stale;
      await ready();
      throw new Error('private-file-error');
    }), error => !error.message.includes('private-file-error'));
    assert.equal(f.read(), '[]');
    assert.deepEqual(f.files(), ['user.sessions']);
  }
});

test('late creation of a new destination is never clobbered', async t => {
  const f = fixture(t);
  const link = fs.promises.link;
  t.mock.method(fs.promises, 'link', async (from, to) => {
    fs.writeFileSync(to, 'other-writer', { flag: 'wx' });
    return link(from, to);
  });
  await assert.rejects(f.save(), /변경/);
  assert.equal(f.read(), 'other-writer');
  assert.deepEqual(f.files(), ['user.sessions']);
});

test('a race inside the replacement retains the actual displaced file; no automatic overwrite', async t => {
  const f = fixture(t, '[]');
  let recovery;
  await assert.rejects(f.save(async (paths, ready) => {
    recovery = paths.backup;
    await ready();
    fs.writeFileSync(f.target, 'concurrent-version');
    await mockReplace(paths, async () => {});
    fs.writeFileSync(f.target, 'newer-version');
  }), /original\.sessions/);
  assert.equal(fs.readFileSync(recovery, 'utf8'), 'concurrent-version');
  assert.equal(f.read(), 'newer-version');
});

test('real preload + main IPC use only main-frame, no arguments, ordinary local export and guarded paths', async t => {
  const f = fixture(t);
  const main = source('main.cjs');
  function section(start, end) {
    const left = main.indexOf(start), right = main.indexOf(end, left + start.length);
    assert.ok(left >= 0 && right > left);
    return main.slice(left, right);
  }
  const handlers = {};
  const pageUrl = 'sessiondock://test/index.html';
  const window = { isDestroyed: () => false, webContents: { mainFrame: { url: pageUrl } } };
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  let exiting = false, checked;
  const fixtureMain = {
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    pageUrl, window, dialog: f.context.dialog, rendererEpoch: 1, quitting: false, updateShutdown: false,
    ownerIsCurrent: epoch => epoch === fixtureMain.rendererEpoch, exitInProgress: () => exiting,
    staleOwnerError: () => new Error('stale'),
    store: { exportData: () => ({ sessions: f.context.getSessions() }) },
    protectedOutputFiles: () => ['local-protected'], shared: { listSources: () => [{ path: 'shared-protected' }] },
    assertOutputPathAsync: async (file, protectedFiles) => { checked = protectedFiles; return file; },
    require: name => {
      assert.equal(name, './lib/windterm-export-file.cjs');
      return { saveWindTermFile };
    }
  };
  // Isolate the exact production registrations, without starting Electron or loading a store.
  runInNewContext([
    section('function authorized(', 'function assertLocalSessions('),
    section('function assertFileOwner(', 'async function checkSelectedFile('),
    section('let windTermExportBusy', "handle('snippets:list'")
  ].join('\n'), fixtureMain);
  const invoke = handlers['sessions:export-windterm'];
  assert.equal(await invoke({ ...event, senderFrame: { url: pageUrl } }), false);
  await assert.rejects(invoke(event, f.target, [row]), /인자/);
  exiting = true;
  await assert.rejects(invoke(event), /종료/);
  exiting = false;
  let bridge;
  const electron = {
    contextBridge: { exposeInMainWorld(name, api) { assert.equal(name, 'sessionDock'); bridge = api; } },
    ipcRenderer: { invoke(channel, ...args) {
      assert.equal(channel, 'sessions:export-windterm');
      assert.deepEqual(args, []);
      return invoke(event, ...args);
    } }
  };
  runInNewContext(source('preload.cjs'), { require: () => electron });
  const request = bridge.exportWindTermSessions('ignored.sessions', []);
  await assert.rejects(invoke(event), /이미/);
  assert.equal((await request).added, 1);
  assert.deepEqual(Array.from(checked), ['local-protected', 'shared-protected']);
  assert.equal(f.state.reads, 1);
  assert.equal(JSON.parse(f.read())[0]['session.label'], row.name);
});

test('Windows helper uses a literal script and requires live owner approval (process double only)', async () => {
  for (const allow of [false, true]) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = new EventEmitter();
    let sent, announced;
    child.stdin.end = value => { sent = value; child.emit('close', value ? 0 : 2); };
    const target = "C:\\fixtures\\a' $name; (example).sessions";
    const spawn = (_file, args, options) => {
      assert.equal(options.shell, false);
      assert.equal(args.join(' ').includes(target), false);
      assert.ok(args.at(-1).includes('[System.IO.File]::Replace('));
      assert.equal(options.env.SD_TARGET, target);
      queueMicrotask(() => { announced = true; child.stdout.emit('data', Buffer.from('R')); });
      return child;
    };
    const runner = { require: name => name === 'node:child_process' ? { spawn }
      : name === './windows-system-tools.cjs' ? require('../src/lib/windows-system-tools.cjs') : require(name),
      module: { exports: {} }, process: { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } } };
    const execute = runInNewContext(source('lib/windterm-export-file.cjs') + '\nwindowsReplace;', runner);
    const commit = execute({ target, staged: 'stage', backup: 'backup' }, () => {
      assert.equal(announced, true);
      if (!allow) throw new Error('stale');
    });
    if (allow) await commit;
    else await assert.rejects(commit, /stale/);
    assert.equal(sent, allow ? 'commit\n' : undefined);
  }
});
