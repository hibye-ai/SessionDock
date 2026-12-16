'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const io = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { saveWindTermFile } = require('../src/lib/windterm-export-file.cjs');

const session = Object.freeze({
  id: '8924dfb7-69a8-4fa0-85b4-725fac8d98eb',
  name: 'Link fixture', protocol: 'ssh', host: 'node.example', port: 22
});

for (const [code, failures, expectedCalls] of [
  ['EBUSY', 1, 2], ['EACCES', 1, 2], ['EPERM', 2, 3],
  ['EBUSY', Infinity, 3], ['EIO', Infinity, 1]
]) {
  test('new file: staging unlink ' + code + ' (' + failures + ' failures)', async t => {
    const dir = await io.realpath(await io.mkdtemp(path.join(os.tmpdir(), 'sd-wt-link-')));
    t.after(() => io.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'user.sessions');
    const unlink = io.unlink.bind(io);
    let attempts = 0;
    const mock = t.mock.method(io, 'unlink', async p => {
      if (path.basename(p) === 'new.tmp' && path.dirname(path.dirname(p)) === dir) {
        attempts++;
        if (attempts <= failures) throw Object.assign(new Error('fixture-only'), { code });
      }
      return unlink(p);
    });
    try {
      const save = saveWindTermFile({
        validate() {}, checkOutput: async f => f, getSessions: () => [session],
        dialog: { showSaveDialog: async () => ({ canceled: false, filePath: file }) }
      });
      if (Number.isFinite(failures)) {
        assert.equal((await save).added, 1);
        assert.equal((await io.stat(file)).nlink, 1);
        assert.deepEqual(await io.readdir(dir), ['user.sessions']);
      } else {
        await assert.rejects(save, /링크/);
        assert.equal((await io.stat(file)).nlink, 2);
      }
      assert.equal(attempts, expectedCalls);
      const rows = JSON.parse(await io.readFile(file, 'utf8'));
      assert.equal(rows.length, 1);
      assert.equal(rows[0]['session.uuid'], session.id);
    } finally { mock.mock.restore(); }
  });
}
