'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable, PassThrough } = require('node:stream');
const { SshService } = require('../src/lib/ssh-service.cjs');

// The remote side is a stub. Exercise the real download pipeline, staging file,
// terminal events and local commit/cleanup without starting an SSH server.
async function fixture(t, size, source) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sessiondock-download-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'report.txt');
  const events = [];
  const service = new SshService({
    lookupSession: () => null, ask: () => {}, knownHosts: new Map(),
    emit: event => events.push(event),
  });
  let opens = 0;
  const sftp = Object.assign(new EventEmitter(), {
    stat: (name, done) => done(null, { isFile: () => true, size }),
    open(name, flags, mode, done) { opens++; done(null, Buffer.from('handle')); },
    createReadStream: () => source,
  });
  const connection = { id: 'test', status: 'connected', sftp, pending: new Set(), jobs: new Map() };
  service.connections.set(connection.id, connection);
  return {
    target, events, get opens() { return opens; },
    start: () => service.download(connection.id, '/report.txt', target),
    cancel: () => service.cancelTransfer(connection.id, events[0].transferId),
    async check(status, expected) {
      const terminal = events.filter(e => ['completed', 'error', 'cancelled'].includes(e.status));
      assert.deepEqual(terminal.map(e => e.status), [status]);
      assert.equal(connection.jobs.size, 0);
      assert.equal(connection.pending.size, 0);
      assert.deepEqual(await fs.readdir(dir), expected === null ? [] : ['report.txt']);
      if (expected !== null) assert.deepEqual(await fs.readFile(target), expected);
    },
  };
}

for (const size of [2 ** 53, -1, 0.5, NaN, '3']) {
  test('download rejects invalid reported size ' + size + ' before opening the file', async t => {
    const f = await fixture(t, size, Readable.from([Buffer.from('abc')]));
    const original = Buffer.from('keep existing');
    await fs.writeFile(f.target, original);
    await assert.rejects(f.start(), { code: 'INVALID_REMOTE_ATTRIBUTES' });
    assert.equal(f.opens, 0);
    await f.check('error', original);
  });
}

for (const [label, size, content, existing] of [
  ['early EOF after log rotation', 10, 'abc', true],
  ['early EOF on a new download', 2, '', false],
  ['growth after an empty stat', 0, 'new data', true],
]) {
  test('download rejects ' + label + ' before replacing the destination', async t => {
    const bytes = Buffer.from(content);
    const f = await fixture(t, size, Readable.from([bytes]));
    const original = existing ? Buffer.from('keep existing') : null;
    if (existing) await fs.writeFile(f.target, original);
    await assert.rejects(f.start(), { code: 'DOWNLOAD_SIZE_MISMATCH' });
    await f.check('error', original);
    const last = f.events.at(-1);
    assert.equal(last.code, 'DOWNLOAD_SIZE_MISMATCH');
    assert.equal(last.total, size);
    assert.equal(last.transferred, bytes.length);
  });
}

for (const [label, chunks, size] of [
  ['exact multi-chunk', [Buffer.from('한글'), Buffer.from(' file')], 11],
  ['empty', [], 0],
  ['size omitted by server', [Buffer.from('other')], undefined],
  ['null size from server', [Buffer.from('other')], null],
]) {
  test('download commits ' + label + ' content', async t => {
    const bytes = Buffer.concat(chunks);
    const f = await fixture(t, size, Readable.from(chunks));
    await fs.writeFile(f.target, 'old data');
    const result = await f.start();
    assert.equal(result.transferred, bytes.length);
    await f.check('completed', bytes);
  });
}

test('cancelling a partial download is not a size error', { timeout: 5000 }, async t => {
  const source = new PassThrough();
  const f = await fixture(t, 10, source);
  const original = Buffer.from('keep existing');
  await fs.writeFile(f.target, original);
  const started = new Promise(resolve => source.once('resume', resolve));
  const pending = f.start();
  source.write(Buffer.from('abc'));
  await started;
  assert.equal(f.cancel().cancelled, true);
  await assert.rejects(pending, { code: 'TRANSFER_CANCELLED' });
  await f.check('cancelled', original);
});
