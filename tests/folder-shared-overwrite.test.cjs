'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerFolderSharedExport } = require('../src/lib/folder-shared-export-ipc.cjs');

test('publish IPC confirms replacement, preserves cancellation and protects application files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'publish-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'shared.json');
  const internal = path.join(dir, 'settings.json');
  await fs.writeFile(target, 'old bytes');
  await fs.writeFile(internal, 'settings');
  const handlers = {};
  let selected = target, response = 1, prompts = 0, canceled = false;
  const store = { listFolders: () => ['Team'], listSessions: () => [{ id: 'a', name: 'A', folder: 'Team', host: 'example', protocol: 'ssh', port: 22, password: 'secret' }] };
  registerFolderSharedExport({ handle: (name, fn) => { handlers[name] = fn; }, store, getWindow: () => null, owner: () => 1,
    protectedFiles: () => [internal], sharedSourceFiles: () => [target], platform: 'linux',
    dialog: { showSaveDialog: async () => ({ canceled, filePath: selected }), showMessageBox: async (_window, options) => { prompts++; assert.match(options.detail, /shared\.json/); return { response }; } } });
  const publish = async () => { const plan = handlers['folders:shared-export-preview']('Team'); return handlers['folders:shared-export-save']({ token: plan.token, confirm: true }); };
  assert.equal(await publish(), null);
  assert.equal(await fs.readFile(target, 'utf8'), 'old bytes');
  assert.equal(prompts, 1);
  response = 0;
  assert.equal((await publish()).path, target);
  assert.equal(prompts, 2);
  const exported = JSON.parse(await fs.readFile(target, 'utf8'));
  assert.equal(exported.sessions[0].id, 'a');
  assert.equal(exported.sessions[0].password, undefined);
  const bytes = await fs.readFile(target);
  canceled = true;
  assert.equal(await publish(), null);
  assert.deepEqual(await fs.readFile(target), bytes);
  canceled = false;
  selected = path.join(dir, 'new.json');
  await publish();
  assert.deepEqual(await fs.readFile(selected), bytes);
  assert.equal(prompts, 2);
  selected = internal;
  await assert.rejects(publish(), { code: 'ERR_PROTECTED_OUTPUT' });
  assert.equal(await fs.readFile(internal, 'utf8'), 'settings');
});

test('native confirmation is not duplicated and a changed destination is preserved', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'publish-race-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'shared.json');
  await fs.writeFile(target, 'old');
  const handlers = {};
  let prompts = 0;
  const store = { listFolders: () => ['Team'], listSessions: () => [{ id: 'a', name: 'A', folder: 'Team', host: 'example', protocol: 'ssh', port: 22 }] };
  registerFolderSharedExport({ handle: (name, fn) => { handlers[name] = fn; }, store, getWindow: () => null, owner: () => 1,
    protectedFiles: () => [], platform: 'win32', dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: target }),
      showMessageBox: async () => { prompts++; return { response: 0 }; }
    }, sharedSourceFiles: () => [] });
  const preview = () => handlers['folders:shared-export-preview']('Team');
  let plan = preview();
  await handlers['folders:shared-export-save']({ token: plan.token, confirm: true });
  assert.equal(prompts, 0);
  const other = {};
  registerFolderSharedExport({ handle: (name, fn) => { other[name] = fn; }, store, getWindow: () => null, owner: () => 1,
    protectedFiles: () => [], platform: 'linux', dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: target }),
      showMessageBox: async () => { await fs.writeFile(target, 'concurrent change'); return { response: 0 }; }
    } });
  plan = other['folders:shared-export-preview']('Team');
  await assert.rejects(other['folders:shared-export-save']({ token: plan.token, confirm: true }), { code: 'ERR_OUTPUT_CHANGED' });
  assert.equal(await fs.readFile(target, 'utf8'), 'concurrent change');
});
