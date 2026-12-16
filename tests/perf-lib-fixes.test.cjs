'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TerminalOutput, DEFAULTS } = require('../src/lib/terminal-output.cjs');
const { findOffset, foldRanges } = require('../src/lib/batch-search.cjs');

function outputHarness(t, options = {}) {
  const events = [];
  const output = new TerminalOutput({ now: () => 1, send: event => events.push(event), ...options });
  t.after(() => output.close());
  return { output, events };
}

test('2 MiB: another tab ACK delivers a 3-byte prompt once, before the busy tab refills', t => {
  const { output, events } = outputHarness(t);
  for (let i = 0; i < 8; i++) output.push(i, Buffer.alloc(DEFAULTS.inFlightBytes, 65 + i));
  assert.equal(output.snapshot().inFlightBytes, 2 * 1024 * 1024);
  output.push(0, Buffer.alloc(DEFAULTS.batchBytes, 90));
  output.push(8, 'R# ');
  const prompts = () => events.filter(e => e.id === 8 && e.type === 'data');
  assert.equal(prompts().length, 0);
  assert.equal(output.acknowledge(0, events[0].sequence), true);
  assert.deepEqual(prompts().map(e => e.data.toString()), ['R# ']);
  assert.ok(output.snapshot().inFlightBytes <= DEFAULTS.globalInFlightBytes);
  assert.equal(output.acknowledge(0, events[0].sequence), false);
  output.finish({ type: 'status', id: 8, status: 'disconnected' });
  assert.equal(events.some(e => e.type === 'status'), false);
  output.acknowledge(8, prompts()[0].sequence);
  output.pump();
  assert.deepEqual(events.filter(e => e.id === 8).map(e => e.type), ['data', 'status']);
});

test('shared ACK credit rotates across three busy tabs and preserves their bytes', t => {
  const { output, events } = outputHarness(t, { batchBytes: 8, inFlightBytes: 8, globalInFlightBytes: 8 });
  for (const id of ['a', 'b', 'c']) output.push(id, (id + '1234567').repeat(4));
  for (let i = 0; i < 12; i++) {
    assert.equal(events.length, i + 1);
    assert.equal(events[i].id, 'abc'[i % 3]);
    assert.equal(events[i].data.toString(), events[i].id + '1234567');
    assert.ok(output.acknowledge(events[i].id, events[i].sequence));
  }
  assert.equal(output.snapshot().inFlightBytes, 0);
  assert.equal(output.snapshot().queuedBytes, 0);
});

test('wire reservations survive split conversion and release exactly once', t => {
  const { output } = outputHarness(t);
  const grants = [];
  const lease = output.attachReceiveSource('a', {
    reserveBytes: 0, maxChunkBytes: 4, setPaused() {},
    windowControl: { ready: () => !grants.length, grant: n => grants.push(n) }
  });
  assert.deepEqual(grants, [4]);
  assert.equal(output.snapshot().receiveReservedBytes, 80);
  lease.consume(4, () => {
    output.push('a', 'A');
    output.push('a', 'BC');
    assert.equal(output.snapshot().receiveReservedBytes, 77);
  });
  assert.equal(output.snapshot().receiveReservedBytes, 64);
  lease.release(); lease.release();
  assert.equal(output.snapshot().receiveReservedBytes, 0);
});

test('automation uses the supplied screen only, preserving split, earliest and equal-index matches', async t => {
  const { AutomationService } = require('../src/lib/automation-service.cjs');
  const sent = [];
  const service = new AutomationService({
    getConnectionInfo: id => ({ id, sessionId: 'test', status: 'connected' }),
    input: (id, text) => sent.push(text), readScreen: async () => 'external'
  });
  t.after(() => service.close());
  const job = service._create('p', undefined, 'python');
  assert.equal(job.screen, null);
  const wait = service._arm(job, ['late', 'END', 'END!'].map(literal => ({ literal })), 1000);
  for (const data of ['원문😀', 'E', 'N', 'D! late']) service.onData({ id: 'p', data });
  const selected = await wait;
  assert.deepEqual([selected.caseIndex, selected.before, selected.text], [1, '원문😀', 'END']);
  assert.equal(job.screen, null);
  const id = service.start({ connectionId: 'f', steps: [
    { type: 'capture', pattern: '끝!', token: 'raw', timeoutMs: 1000 },
    { type: 'send', text: '{{raw}}' }
  ] });
  assert.equal(service.jobs.get(id).screen, null);
  await new Promise(resolve => setImmediate(resolve));
  for (const data of ['가\r\n', '나끝', '!']) service.onData({ id: 'f', data });
  await Promise.all([...service.runs]);
  assert.deepEqual(sent, ['가\r\n나']);
});

test('fallback Python screen keeps cells through CR, wrap and split CSI', async t => {
  const { AutomationService } = require('../src/lib/automation-service.cjs');
  const service = new AutomationService({ input() {},
    getConnectionInfo: () => ({ status: 'connected', sessionId: 'test', cols: 4, rows: 2 }) });
  t.after(() => service.close());
  const job = service._create('p', undefined, 'python');
  for (const data of ['가😀cd\rX\x1b[', '31mY😀dZ']) service.onData({ id: 'p', data });
  assert.equal(job.screen.get(1, 1, 2, 4), 'XY😀d\r\nZ   ');
});

test('search keeps original UTF-16 ranges for ASCII, expansions, Hangul, emoji and a page edge', () => {
  assert.equal(findOffset('xHELLO', 'hello', false), 1);
  assert.equal(findOffset('xHELLO', 'hello', true), -1);
  assert.deepEqual(foldRanges('AaaAA', 'aa', { limit: 2 }), [[0, 2], [2, 4]]);
  assert.deepEqual(foldRanges('xİ', 'xi'), [[0, 2]]);
  assert.deepEqual(foldRanges('İ한😀z', '한😀Z'), [[1, 5]]);
  assert.equal(findOffset('İ한😀z', 'Z'), 4);
  assert.deepEqual(foldRanges('İ한😀z', 'Z', { caseSensitive: true }), []);
  assert.deepEqual(foldRanges('İ한😀z', 'missing'), []);
  const n = 128 * 1024 - 1, page = 'a'.repeat(n) + '😀X';
  assert.equal(findOffset(page, '😀x'), n);
  assert.deepEqual(foldRanges(page, '😀x'), [[n, n + 3]]);
});

function batchHarness(t, overrides = {}) {
  const { BatchService } = require('../src/lib/batch-service.cjs');
  const service = new BatchService({ connectionFactory: ({ emit }) => ({
    close: async () => {}, disconnect() {}, disconnectAndWaitClosed: async () => true,
    getConnectionInfo: () => ({ encoding: 'utf-8' }), ...overrides, emit
  }) });
  t.after(() => service.close());
  return service;
}

test('confirmed line offsets match whole-prefix redaction across secret, CRLF and ANSI boundaries', t => {
  const service = batchHarness(t);
  const { clean, scrubStream } = require('../src/lib/batch-service.cjs');
  const row = { received: '', sequence: 0, secrets: ['demoValue'] };
  for (const part of ['initial\r', '\n한글 dem', 'o\x1b[3', '1mVa', 'lue\r', '\n',
    'pre\x1b]0;test\n', 'hidden\x1b', '\\ok\r\n', 'demoV\n', 'end😀']) {
    row.received += part; row.sequence++;
    const expected = scrubStream(clean(row.received), row.secrets);
    assert.equal(service.outputOffset(row), expected.length);
    assert.equal(service.outputOffset(row), expected.length);
  }
  assert.ok(!scrubStream(clean(row.received), row.secrets).includes('demoValue'));
  row.secrets[0] = 'initial\n한글';
  assert.equal(service.outputOffset(row), scrubStream(clean(row.received), row.secrets).length);
});

test('prompt execution stores redacted command offsets and lightweight file rows', async t => {
  const service = batchHarness(t, {
    connect() {
      setImmediate(() => {
        this.emit({ type: 'status', id: 'mock', status: 'connected' });
        this.emit({ type: 'data', id: 'mock', data: Buffer.from('R#') });
      });
      return { id: 'mock' };
    },
    input(id, text) {
      setImmediate(() => {
        for (const part of ['\r\n' + text.trim() + '\r\n' + 'demo', 'Value\r', '\nR#']) {
          this.emit({ type: 'data', id, data: Buffer.from(part) });
        }
      });
    }
  });
  const row = { id: '0', group: 'sample', host: 'mock', port: 22, protocol: 'ssh',
    status: 'queued', commandCount: 2, outputs: [] };
  const job = service.job = { id: 'job', active: true,
    bytes: 0, counts: { queued: 1 }, rows: [row], groupNames: [] };
  const group = { commands: ['alpha', 'beta'], setup: [], profile: {},
    prompt: '#', completion: 'prompt', commandDelayMs: 2, quietMs: 5, loginTimeoutMs: 1000,
    connectTimeoutMs: 1000, timeoutMs: 1000, responseTimeoutMs: 500 };
  // Synthetic echo marker only. The fake transport has no credentials.
  const start = service.connectRow.bind(service);
  service.connectRow = (...args) => { row.secrets.push('demoValue'); return start(...args); };
  await service.runRow(job, row, group);
  job.active = false;
  assert.equal(row.status, 'success', row.message);
  assert.ok(!row.output.includes('demoValue'));
  assert.deepEqual(row.outputs.map(o => o.outputOffset), [2, 2 + row.outputs[0].output.length]);
  for (const entry of row.outputs) assert.equal(row.output.slice(entry.outputOffset, entry.outputOffset + entry.output.length), entry.output);
  const [file] = service.fileExportRows({ jobId: job.id });
  assert.equal(file.output, row.output);
  assert.equal('outputs' in file, false);
  assert.equal(service.exportRows({ jobId: job.id })[0].outputs.length, 2);
});

test('endpoint admission consumes the original shared connect budget', async t => {
  let now = 0, attempts = 0;
  const service = batchHarness(t, { connect() { attempts++; } });
  service.clock = () => now;
  service.awaitEndpointClear = async () => { now = 101; };
  const row = { host: 'mock', port: 22, protocol: 'ssh', timings: {} };
  await assert.rejects(service.connectRow({}, row, { connectTimeoutMs: 100 }, 'mock'), /접속 제한 시간/);
  assert.equal(row.failureCode, 'HANDSHAKE_TIMEOUT');
  assert.equal(attempts, 0);
});

test('Telnet ordinary payload is a view; IAC, CR-NUL and BINARY survive every split', () => {
  const { TelnetCodec } = require('../src/lib/telnet-service.cjs');
  const plain = Buffer.from('sample\r\n한글😀');
  const wire = Buffer.from([65, 13, 0, 255, 255, 66, 255, 251, 0, 13, 0, 255, 252, 0, 13, 0, 67]);
  for (let cut = 0; cut <= wire.length; cut++) {
    const chunks = [];
    const codec = new TelnetCodec({ write() {}, data: bytes => chunks.push(bytes) });
    codec.feed(plain);
    assert.equal(chunks[0].buffer, plain.buffer);
    assert.equal(chunks[0].byteOffset, plain.byteOffset);
    codec.feed(wire.subarray(0, cut)); codec.feed(wire.subarray(cut));
    assert.deepEqual(Buffer.concat(chunks.slice(1)), Buffer.from([65, 13, 255, 66, 13, 0, 13, 67]));
  }
});

test('Telnet keeps CP949 and UTF-8 byte sequences across chunk boundaries', () => {
  const { TelnetCodec } = require('../src/lib/telnet-service.cjs');
  const { AutomaticTerminalEncoding } = require('../src/lib/terminal-encoding.cjs');
  const ascii = Buffer.from('R# ');
  const auto = new AutomaticTerminalEncoding();
  assert.equal(auto.decode(ascii), ascii);
  for (const bytes of [Buffer.from([0xb0, 0xa1]), Buffer.from('가😀')]) {
    for (let cut = 0; cut <= bytes.length; cut++) {
      const chunks = [];
      const codec = new TelnetCodec({ write() {}, data: chunk => chunks.push(chunk) });
      codec.feed(bytes.subarray(0, cut)); codec.feed(bytes.subarray(cut));
      assert.deepEqual(Buffer.concat(chunks), bytes);
    }
  }
});

test('cancellation and disconnect wake a pending predicate without a polling timer', async t => {
  const service = batchHarness(t);
  for (const cancel of [false, true]) {
    const job = service.job = { id: 'mock', active: true, rows: [], counts: {}, groupNames: [] };
    const row = { connectionId: 'mock', sequence: 0, authPausedMs: 0 };
    service.connections.set('mock', row);
    let checks = 0;
    const pending = service.wait(job, row, () => { checks++; return false; }, 3000);
    assert.equal(typeof row.wake, 'function');
    if (cancel) service.cancel();
    else service.onEvent({ type: 'status', id: 'mock', status: 'disconnected' });
    await assert.rejects(pending);
    assert.equal(checks, 1);
    assert.equal(row.wake, undefined);
    service.connections.clear(); job.active = false;
  }
});

test('split UTF-8 and CP949 reconstruct the original character with iconv-lite', t => {
  try { require.resolve('iconv-lite'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('iconv-lite is not installed in this offline runner');
  }
  const { TerminalEncoding } = require('../src/lib/terminal-encoding.cjs');
  for (const encoding of ['utf-8', 'cp949']) {
    const decoder = new TerminalEncoding(encoding);
    const bytes = Buffer.from(encoding === 'utf-8' ? [0xea, 0xb0, 0x80] : [0xb0, 0xa1]);
    const display = [...bytes].map(b => decoder.decode(Buffer.from([b])));
    assert.equal(Buffer.concat([...display, decoder.end()]).toString(), '가');
  }
});

function automationOutputHarness(t) {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { AutomationService } = require('../src/lib/automation-service.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-automation-output-'));
  const events = [];
  const service = new AutomationService({
    getConnectionInfo: id => ({ id, sessionId: id, status: 'connected' }),
    input() { assert.fail('these export-only flows must not send terminal input'); },
    logDirectory: directory, emit: event => events.push(event)
  });
  t.after(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return {
    fs, path, directory, service,
    start(connectionId, outputFile) {
      return service.start({ connectionId, outputFile, steps: [{ type: 'waitFor', pattern: ' export ready', timeoutMs: 1000 }] });
    },
    receive(connectionId, text) { service.onData({ id: connectionId, data: text + ' export ready' }); },
    async drain() { await Promise.all([...service.runs]); },
    final: jobId => events.filter(event => event.jobId === jobId && event.status !== 'running').at(-1),
    names: () => fs.readdirSync(directory).sort()
  };
}

test('automation reserves only the selected output path across normal flows', async t => {
  const h = automationOutputHarness(t);
  const first = h.start('a', 'shared.txt');
  assert.throws(() => h.start('b', h.path.join(h.directory, 'shared.txt')), { code: 'ERR_AUTOMATION_OUTPUT' });
  const second = h.start('b', 'second.txt');
  const secondRun = [...h.service.runs].at(-1);
  h.receive('b', 'second');
  await secondRun;
  assert.equal(h.final(first), undefined);
  h.receive('a', 'first');
  await h.drain();
  assert.equal(h.final(first).saved, true);
  assert.equal(h.final(second).saved, true);
  assert.equal(h.fs.readFileSync(h.path.join(h.directory, 'shared.txt'), 'utf8'), 'first export ready');
  assert.equal(h.fs.readFileSync(h.path.join(h.directory, 'second.txt'), 'utf8'), 'second export ready');
  assert.deepEqual(h.names(), ['second.txt', 'shared.txt']);
});

test('automation protects files created during a normal export and releases after save failure', async t => {
  const h = automationOutputHarness(t), destination = h.path.join(h.directory, 'report.txt');
  assert.equal(h.service.rememberOutputSelection(destination), destination);
  const id = h.start('a', destination);
  h.fs.writeFileSync(destination, 'another finished export');
  h.receive('a', 'original');
  await h.drain();
  assert.equal(h.final(id).status, 'error');
  assert.equal(h.final(id).code, 'ERR_AUTOMATION_OUTPUT');
  assert.notEqual(h.final(id).saved, true);
  assert.equal(h.fs.readFileSync(destination, 'utf8'), 'another finished export');
  assert.deepEqual(h.names(), ['report.txt']);
  assert.throws(() => h.start('b', destination), { code: 'ERR_AUTOMATION_OUTPUT' });
  h.service.rememberOutputSelection(destination);
  const retry = h.start('b', destination);
  h.receive('b', 'explicit replacement');
  await h.drain();
  assert.equal(h.final(retry).saved, true);
  assert.equal(h.fs.readFileSync(destination, 'utf8'), 'explicit replacement export ready');
});

test('automation rechecks the file approved in the picker before admission and before saving', async t => {
  const h = automationOutputHarness(t), destination = h.path.join(h.directory, 'report.txt');
  h.fs.writeFileSync(destination, 'approved old contents');
  h.service.rememberOutputSelection(destination);
  h.fs.writeFileSync(destination, 'contents edited before starting');
  assert.throws(() => h.start('a', destination), { code: 'ERR_AUTOMATION_OUTPUT' });
  assert.deepEqual(h.service.listJobs(), []);

  h.service.rememberOutputSelection(destination);
  const id = h.start('a', destination);
  h.service.clearOutputSelections(); // Renderer retired; admitted jobs keep their own snapshot.
  h.fs.writeFileSync(destination, 'contents edited during the export');
  h.receive('a', 'stale export');
  await h.drain();
  assert.equal(h.final(id).code, 'ERR_AUTOMATION_OUTPUT');
  assert.equal(h.fs.readFileSync(destination, 'utf8'), 'contents edited during the export');
  assert.deepEqual(h.names(), ['report.txt']);
});

test('automation releases cancelled reservations after the temporary file cleanup', async t => {
  const h = automationOutputHarness(t), target = h.path.join(h.directory, 'output.txt');
  const idle = h.start('idle', target);
  assert.equal(h.service.cancel(idle), true);

  let resume, firstPartOpened;
  const paused = new Promise(resolve => { resume = resolve; });
  const opened = new Promise(resolve => { firstPartOpened = resolve; });
  const open = h.fs.promises.open.bind(h.fs.promises);
  let pauseNext = true;
  t.mock.method(h.fs.promises, 'open', async (filename, ...args) => {
    const handle = await open(filename, ...args);
    if (pauseNext && h.path.basename(filename).startsWith('.sessiondock-automation-')) {
      pauseNext = false; firstPartOpened(); await paused;
    }
    return handle;
  });
  const writing = h.start('writing', target);
  const writingRun = [...h.service.runs].at(-1);
  h.receive('writing', 'cancelled');
  try {
    assert.equal(await Promise.race([opened.then(() => true), writingRun.then(() => false)]), true);
    assert.equal(h.service.cancel(writing), true);
    assert.throws(() => h.start('retry', target), { code: 'ERR_AUTOMATION_OUTPUT' });
    assert.equal(h.fs.existsSync(target), false);
  } finally { resume(); }
  await h.drain();
  assert.deepEqual(h.names(), []);
  assert.equal(h.final(writing).status, 'cancelled');

  const retry = h.start('retry', target);
  h.receive('retry', 'retry');
  await h.drain();
  assert.equal(h.final(retry).saved, true);
  assert.equal(h.fs.readFileSync(target, 'utf8'), 'retry export ready');
  assert.deepEqual(h.names(), ['output.txt']);
});

test('automation still saves a new file on a filesystem without hard links', async t => {
  const h = automationOutputHarness(t);
  t.mock.method(h.fs, 'linkSync', () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); });
  const id = h.start('fallback', 'plain.txt');
  h.receive('fallback', 'normal local output');
  await h.drain();
  assert.equal(h.final(id).saved, true);
  assert.equal(h.fs.readFileSync(h.path.join(h.directory, 'plain.txt'), 'utf8'), 'normal local output export ready');
  assert.deepEqual(h.names(), ['plain.txt']);
});
