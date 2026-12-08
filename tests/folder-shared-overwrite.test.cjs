'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerFolderSharedExport } = require('../src/lib/folder-shared-export-ipc.cjs');

test('publish selects and confirms replacement once, keeps cancellations and protects files', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'publish-test-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'shared.json'), internal = path.join(dir, 'settings.json');
  await fs.writeFile(target, 'old bytes'); await fs.writeFile(internal, 'settings');
  const handlers = {};
  let selected = target, response = 1, prompts = 0, opens = 0, saves = 0, canceled = false, onConfirm = async () => {};
  let epoch = 1, host = 'example';
  const store = { listFolders: () => ['Team'], listSessions: () => [{ id: 'a', name: 'A', folder: 'Team', host, protocol: 'ssh', port: 22, password: 'secret' }] };
  registerFolderSharedExport({ handle: (name, fn) => { handlers[name] = fn; }, store, getWindow: () => null, owner: () => epoch,
    protectedFiles: () => [internal], sharedSourceFiles: () => [target], platform: 'win32', dialog: {
      showOpenDialog: async (_window, options) => { opens++; assert.deepEqual(options.properties, ['openFile']); return { canceled, filePaths: canceled ? [] : [selected] }; },
      showSaveDialog: async () => { saves++; return { canceled, filePath: selected }; },
      showMessageBox: async (_window, options) => { prompts++; assert.ok(options.message.includes(path.basename(selected))); assert.ok(options.detail.includes(selected)); assert.match(options.detail, /병합하지 않음/); assert.match(options.detail, /취소/); await onConfirm(); return { response }; }
    } });
  const preview = () => handlers['folders:shared-export-preview']('Team');
  const save = (plan, mode) => handlers['folders:shared-export-save']({ token: plan.token, confirm: true, mode });
  const publish = mode => save(preview(), mode);
  assert.equal(await publish('replace'), null);
  assert.equal(await fs.readFile(target, 'utf8'), 'old bytes');
  response = -1; assert.equal(await publish('replace'), null); // Esc / close
  assert.equal(await fs.readFile(target, 'utf8'), 'old bytes');
  canceled = true; assert.equal(await publish('replace'), null); canceled = false;
  assert.equal(prompts, 2); assert.equal(opens, 3); assert.equal(saves, 0);
  canceled = true; assert.equal(await publish('new'), null); canceled = false;
  assert.equal(await fs.readFile(target, 'utf8'), 'old bytes');
  await fs.unlink(target);
  await assert.rejects(publish('new'), { code: 'ERR_PROTECTED_OUTPUT' });
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  await fs.writeFile(target, 'old bytes');
  response = 0;
  assert.equal((await publish('replace')).path, target);
  assert.equal(prompts, 3);
  const bytes = await fs.readFile(target), exported = JSON.parse(bytes);
  assert.equal(exported.sessions[0].id, 'a'); assert.equal(exported.sessions[0].password, undefined);
  await assert.rejects(publish('new'), { code: 'ERR_FILE_EXISTS' });
  assert.deepEqual(await fs.readFile(target), bytes);
  selected = path.join(dir, 'new.json'); await publish('new');
  assert.deepEqual(await fs.readFile(selected), bytes);
  selected = internal; await assert.rejects(publish('replace'), { code: 'ERR_PROTECTED_OUTPUT' });
  assert.equal(await fs.readFile(internal, 'utf8'), 'settings');
  selected = target;
  onConfirm = async () => { await fs.writeFile(target, 'concurrent change'); };
  await assert.rejects(publish('replace'), { code: 'ERR_OUTPUT_CHANGED' });
  assert.equal(await fs.readFile(target, 'utf8'), 'concurrent change');
  onConfirm = async () => { await fs.unlink(target); };
  await assert.rejects(publish('replace'), { code: 'ERR_OUTPUT_CHANGED' });
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  await fs.writeFile(target, 'unchanged');
  onConfirm = async () => { await fs.rename(target, path.join(dir, 'old.json')); await fs.writeFile(target, 'replacement'); };
  await assert.rejects(publish('replace'), { code: 'ERR_OUTPUT_CHANGED' });
  assert.equal(await fs.readFile(target, 'utf8'), 'replacement');
  await fs.writeFile(target, 'unchanged');
  onConfirm = async () => { host = 'changed'; };
  await assert.rejects(publish('replace'), { code: 'ERR_STALE_PLAN' });
  assert.equal(await fs.readFile(target, 'utf8'), 'unchanged');
  host = 'example';
  onConfirm = async () => { epoch++; };
  await assert.rejects(publish('replace'), { code: 'ERR_STALE_PLAN' });
  assert.equal(await fs.readFile(target, 'utf8'), 'unchanged');
  let release; const waiting = new Promise(resolve => { release = resolve; });
  let entered; const started = new Promise(resolve => { entered = resolve; });
  onConfirm = async () => { entered(); await waiting; };
  const plan = preview(), first = save(plan, 'replace'); await started;
  await assert.rejects(save(plan, 'replace'), { code: 'ERR_BUSY' });
  release(); await first;
});
