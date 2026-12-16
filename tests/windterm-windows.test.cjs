'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const io = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { saveWindTermFile } = require('../src/lib/windterm-export-file.cjs');

const existing = Object.freeze({
  id: '9182a520-4d1f-4f24-8437-31cbfc1a421f', name: '원본', host: '192.0.2.7', protocol: 'telnet'
});
const incoming = Object.freeze({
  id: 'bf15e2f8-9a2f-4a78-b8a1-e3816a87c116', name: '추가', host: 'node.example', protocol: 'ssh'
});
const prefix = '\uFEFF[\r\n  {"session.uuid":"' + existing.id + '","session.label":"원본",' +
  '"session.protocol":"TELNET","session.target":"192.0.2.7","opaque":9007199254740993123}';
const suffix = '\r\n]\r\n';
const expectedRow = {
  'session.uuid': incoming.id, 'session.label': incoming.name, 'session.group': '',
  'session.protocol': 'SSH', 'session.target': incoming.host, 'session.port': 22,
  'session.icon': 'session::square-darkturquoise'
};

async function fixture(t, seed = true) {
  const root = await io.mkdtemp(path.join(tmpdir(), 'sd-wt-'));
  t.after(() => io.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const dir = await io.realpath(root);
  const file = path.join(dir, '시험 세션.sessions');
  if (seed) await io.writeFile(file, prefix + suffix, { flag: 'wx' });

  async function snapshot() {
    // No stale backup, work directory, symlink or extra hard link after success/cancel.
    assert.deepEqual(await io.readdir(dir), [path.basename(file)]);
    const stat = await io.lstat(file, { bigint: true });
    assert.ok(stat.isFile());
    assert.equal(stat.nlink, 1n);
    return { ino: stat.ino, mtime: stat.mtimeNs, bytes: await io.readFile(file) };
  }

  async function save(sessions, { canceled = false, response } = {}) {
    let choices = 0, reads = 0;
    const messages = [];
    // Never inject replace or patch child_process/fs. Restrict this context to the fixture.
    const result = await saveWindTermFile({
      validate() { t.signal.throwIfAborted(); },
      async checkOutput(target) { assert.equal(target, file); return file; },
      getSessions() { reads++; return sessions; },
      dialog: {
        async showSaveDialog() { choices++; return { canceled, filePath: file }; },
        async showMessageBox(_, { type, buttons, defaultId, cancelId }) {
          messages.push({ type, buttons, defaultId, cancelId });
          return { response };
        }
      }
    });
    assert.equal(choices, 1);
    assert.deepEqual(messages, response === undefined ? [] : [{
      type: 'warning', buttons: ['병합', '덮어쓰기', '취소'], defaultId: 0, cancelId: 2
    }]);
    assert.equal(reads, canceled || response === 2 ? 0 : 1);
    return result;
  }
  return { dir, save, snapshot };
}

test('WindTerm: save a new single-link file without replacement', async t => {
  const { save, snapshot } = await fixture(t, false);
  assert.deepEqual(await save([incoming]), { added: 1, skipped: 0, duplicates: 0, merged: false });
  assert.deepEqual(JSON.parse((await snapshot()).bytes.toString('utf8')), [expectedRow]);
});

test('WindTerm: cancel file selection without creating anything', async t => {
  const { dir, save } = await fixture(t, false);
  assert.equal(await save([incoming], { canceled: true }), null);
  assert.deepEqual(await io.readdir(dir), []);
});

test('WindTerm: cancel the existing-file prompt without touching the original', async t => {
  const { save, snapshot } = await fixture(t);
  const before = await snapshot();
  assert.equal(await save([incoming], { response: 2 }), null);
  assert.deepEqual(await snapshot(), before);
});

test('WindTerm: duplicate-only merge leaves original bytes, identity and mtime intact', async t => {
  const { save, snapshot } = await fixture(t);
  const before = await snapshot();
  assert.deepEqual(await save([existing], { response: 0 }),
    { added: 0, skipped: 0, duplicates: 1, merged: true });
  assert.deepEqual(await snapshot(), before);
});

const windowsOnly = { skip: process.platform === 'win32' ? false : 'requires Windows File.Replace' };

// Fail rather than silently counting a non-NTFS run as Windows/NTFS coverage.
async function ntfsFixture(t) {
  const context = await fixture(t);
  const { systemPowerShell } = require('../src/lib/windows-system-tools.cjs');
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const root = process.env.SystemRoot;
  const { stdout } = await exec(systemPowerShell(root), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::Out.Write(([System.IO.DriveInfo]::new($env:SD_DRIVE)).DriveFormat)'
  ], {
    windowsHide: true, timeout: 15000,
    env: { SystemRoot: root, WINDIR: root, SD_DRIVE: path.parse(context.dir).root }
  });
  assert.equal(stdout.trim(), 'NTFS', 'Run the Windows replacement tests on a local NTFS temp drive');
  return context;
}

test('WindTerm Windows: real merge preserves original text and appends each new row once', windowsOnly, async t => {
  const { save, snapshot } = await ntfsFixture(t);
  const before = await snapshot();
  assert.deepEqual(await save([existing, incoming, incoming], { response: 0 }),
    { added: 1, skipped: 0, duplicates: 2, merged: true });
  const after = await snapshot();
  assert.notEqual(after.ino, before.ino);
  const text = after.bytes.toString('utf8');
  assert.ok(text.startsWith(prefix + ',') && text.endsWith(suffix));
  const rows = JSON.parse(text.slice(1));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], expectedRow);
  assert.deepEqual(await save([existing, incoming], { response: 0 }),
    { added: 0, skipped: 0, duplicates: 2, merged: true });
  assert.deepEqual(await snapshot(), after);
});

test('WindTerm Windows: explicit overwrite replaces the original with only the new rows', windowsOnly, async t => {
  const { save, snapshot } = await ntfsFixture(t);
  const before = await snapshot();
  assert.deepEqual(await save([incoming], { response: 1 }),
    { added: 1, skipped: 0, duplicates: 0, merged: false });
  const after = await snapshot();
  assert.notEqual(after.ino, before.ino);
  assert.deepEqual(JSON.parse(after.bytes.toString('utf8')), [expectedRow]);
});
