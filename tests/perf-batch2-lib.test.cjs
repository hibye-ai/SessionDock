'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { TerminalOutput } = require('../src/lib/terminal-output.cjs');
const { AutomationRegex } = require('../src/lib/automation-regex.cjs');
const { BatchService, clean } = require('../src/lib/batch-service.cjs');
const { ConnectionService } = require('../src/lib/connection-service.cjs');
const { AutomationService, LIMITS } = require('../src/lib/automation-service.cjs');

test('compaction starts at the unread head; data length, order and final status stay exact', t => {
  const events = [];
  const output = new TerminalOutput({
    now: () => 1, send: event => events.push(event), batchBytes: 5,
    inFlightBytes: 5, globalInFlightBytes: 5, slabBytes: 8, maxSourceFragments: 2
  });
  t.after(() => output.close());
  output.push('tab', 'abcdefgh');
  const channel = output.channels.get('tab');
  assert.equal(channel.headOffset, 5);
  assert.deepEqual(events.map(e => e.data.toString()), ['abcde']);
  output.push('tab', 'ijklmnop');
  output.push('tab', 'qrstuvwx');
  assert.equal(channel.headOffset, 0);
  assert.equal(output.snapshot().queuedBytes, 19);
  output.finish({ type: 'status', id: 'tab', status: 'disconnected' });
  for (let i = 0; i < 5; i++) {
    assert.equal(events[i].type, 'data');
    assert.equal(events.some(e => e.type === 'status'), false);
    assert.equal(output.acknowledge('tab', events[i].sequence), true);
  }
  assert.equal(events.at(-1).type, 'status');
  const actual = Buffer.concat(events.slice(0, -1).map(e => e.data));
  assert.equal(actual.length, 24);
  assert.equal(actual.toString(), 'abcdefghijklmnopqrstuvwx');
  assert.equal(output.snapshot().queuedBytes, 0);
  assert.equal(output.snapshot().inFlightBytes, 0);
});

class WorkerDouble extends EventEmitter {
  constructor() { super(); this.messages = []; this.terminations = 0; this.exited = false; }
  ref() {}
  unref() {}
  postMessage(message) { this.messages.push(message); }
  reply(request = this.messages.at(-1), match = null) { this.emit('message', { id: request.id, type: 'result', match }); }
  terminate() { this.terminations++; return Promise.resolve(0); }
  exit() { if (!this.exited) { this.exited = true; this.emit('exit', 0); } }
}

function workerHarness(t) {
  const regex = new AutomationRegex(), workers = [];
  regex._spawnWorker = () => { const worker = new WorkerDouble(); workers.push(worker); return worker; };
  t.after(async () => {
    const done = regex.close();
    for (const worker of workers) worker.exit();
    await done;
  });
  const match = options => regex.match([{ literal: 'ready' }], 'ready', options);
  return { regex, workers, match };
}

test('normal matches reuse one worker; a response from a previous request is not accepted', async t => {
  const { regex, workers, match } = workerHarness(t);
  const first = match();
  const worker = workers[0];
  worker.reply();
  await first;
  assert.equal(worker.terminations, 0);
  assert.equal([...regex.slots][0].timer.hasRef(), false);
  const second = match();
  const [oldRequest, newRequest] = worker.messages;
  assert.equal(workers.length, 1);
  assert.notEqual(oldRequest.id, newRequest.id);
  worker.reply(oldRequest, { value: 'old result' });
  worker.reply(newRequest, { value: 'new result' });
  assert.deepEqual(await second, { value: 'new result' });
  const closing = regex.close();
  assert.equal(worker.terminations, 1);
  assert.equal(regex.slots.size, 1);
  worker.exit();
  await closing;
  assert.equal(regex.slots.size, 0);
});

test('cancelled request terminates immediately but keeps its slot to actual exit', async t => {
  const { regex, workers, match } = workerHarness(t);
  const controller = new AbortController();
  const cancelled = match({ signal: controller.signal });
  const peer = match();
  const queued = match();
  controller.abort();
  await assert.rejects(cancelled, { code: 'ERR_AUTOMATION_CANCELLED' });
  assert.equal(workers[0].terminations, 1);
  assert.equal(workers.length, 2);
  assert.equal(regex.queue.length, 1);
  workers[0].exit();
  assert.equal(workers.length, 3);
  workers[1].reply(); workers[2].reply();
  await Promise.all([peer, queued]);
});

test('silent worker reaches the absolute deadline and remains counted until exit', async t => {
  const { regex, workers, match } = workerHarness(t);
  await assert.rejects(match(), { code: 'ERR_AUTOMATION_TIMEOUT' });
  assert.equal(workers[0].terminations, 1);
  assert.equal(regex.slots.size, 1);
  const peer = match();
  const queued = match();
  assert.equal(workers.length, 2);
  assert.equal(regex.queue.length, 1);
  workers[0].exit();
  assert.equal(workers.length, 3);
  workers[1].reply(); workers[2].reply();
  await Promise.all([peer, queued]);
});

test('worker OOM and shutdown keep their existing errors and wait for exit', async t => {
  const { regex, workers, match } = workerHarness(t);
  const failed = match();
  workers[0].emit('error', { code: 'ERR_WORKER_OUT_OF_MEMORY' });
  await assert.rejects(failed, { code: 'ERR_AUTOMATION_LIMIT' });
  assert.equal(workers[0].terminations, 1);
  const active = match(), queued = match();
  const closing = regex.close();
  await assert.rejects(active, { code: 'ERR_AUTOMATION_CANCELLED' });
  await assert.rejects(queued, { code: 'ERR_AUTOMATION_CANCELLED' });
  assert.deepEqual(workers.map(worker => worker.terminations), [1, 1]);
  assert.equal(regex.slots.size, 2);
  workers[0].exit(); workers[1].exit();
  await closing;
});

test('mixed literal and regexp patterns keep earliest completion, index, ties and capture', async t => {
  const regex = new AutomationRegex();
  t.after(() => regex.close());
  const value = await regex.match([{ literal: 'finish' }, { regex: /(READY)$/ }], 'begin READY finish', {
    ends: [6, 11, 18]
  });
  assert.deepEqual(value, { index: 6, text: 'READY', value: 'READY', caseIndex: 1 });
  assert.deepEqual(await regex.match([{ regex: /alpha beta/ }, { literal: 'alpha' }], 'alpha beta', {
    ends: [5, 10]
  }), { index: 0, text: 'alpha', value: 'alpha', caseIndex: 1 });
  assert.equal((await regex.match([{ regex: /OK\b/ }, { literal: 'OK' }], 'OKAY next', { ends: [1, 2, 9] })).caseIndex, 0);
  assert.equal((await regex.match([{ literal: 'OK' }, { regex: /OK\b/ }], 'OKAY next', { ends: [1, 2, 9] })).caseIndex, 0);
  assert.equal((await regex.match([{ literal: 'next' }, { regex: /OK(?!AY)/ }], 'OKAY next', { ends: [2, 4, 9] })).caseIndex, 1);
  assert.deepEqual(await regex.match([{ literal: '😀' }, { regex: /end/ }], 'a😀end', {
    ends: [1, 2, 3, 6]
  }), { index: 1, text: '😀', value: '😀', caseIndex: 0 });
});

function launchPrompt(t, split, timing = {}) {
  const sent = [], sentAt = [];
  const service = new BatchService({ connectionFactory: ({ emit }) => {
    const data = part => emit({ type: 'data', id: 'mock', data: Buffer.from(part) });
    return {
      connect() {
        setImmediate(() => {
          emit({ type: 'status', id: 'mock', status: 'connected' });
          data('R#');
        });
        return { id: 'mock' };
      },
      input(_id, value) {
        const command = value.trim();
        sentAt.push(performance.now());
        sent.push(command);
        const parts = split(command)[Symbol.iterator]();
        const next = () => {
          const part = parts.next();
          if (!part.done) { data(part.value); setImmediate(next); }
        };
        setImmediate(next);
      },
      getConnectionInfo: () => ({ encoding: 'utf-8' }),
      disconnect() {}, disconnectAndWaitClosed: async () => true, close: async () => {}
    };
  } });
  t.after(() => service.close());
  const row = { id: '0', group: 'sample', host: 'mock', port: 22, protocol: 'ssh', status: 'queued',
    commandCount: 2, outputs: [] };
  const job = service.job = { id: 'job', active: true, bytes: 0, counts: { queued: 1 }, rows: [row], groupNames: [] };
  const group = {
    commands: ['alpha', 'beta'], setup: [], profile: {}, prompt: '#', completion: 'prompt', stopOnError: true,
    commandDelayMs: 2, quietMs: 20, loginTimeoutMs: 1000, connectTimeoutMs: 1000, timeoutMs: 1000, responseTimeoutMs: 500,
    ...timing
  };
  const done = service.runRow(job, row, group).then(() => { job.active = false; });
  return { service, job, group, row, sent, sentAt, done };
}

test('prompt mode handles incremental complete lines and split ANSI/CRLF without changing output', async t => {
  const split = command => ['\r', '\n' + command, '\r', '\n처리\x1b[', '31m 완료\x1b[0m\r',
    '\n\x1b]0;title\n', 'continued\x1b', '\\two\r', '\nR#'];
  const { row, sent, done } = launchPrompt(t, split);
  await done;
  assert.equal(row.status, 'success', row.message);
  assert.deepEqual(sent, ['alpha', 'beta']);
  assert.equal(row.output, clean('R#' + sent.map(command => split(command).join('')).join('')));
  assert.deepEqual(row.outputs.map(item => item.output), sent.map(command => clean(split(command).join(''))));
});

test('an ordinary delayed device error after a prompt prevents the next command', async t => {
  const { row, sent, done } = launchPrompt(t, command => ['\r\n' + command + '\r\n', 'Working\r\nR#',
    '\r\n%\r', '\n', 'invalid ', 'input\r', '\nR#']);
  await done;
  assert.equal(row.status, 'error');
  assert.equal(row.failureCode, 'DEVICE_COMMAND_ERROR');
  assert.deepEqual(sent, ['alpha']);
});

test('runRow: spacing, interruption and retry', { concurrency: 6 }, async t => {
  const timing = { completion: 'prompt', commandDelayMs: 3000,
    timeoutMs: 1000, responseTimeoutMs: 1000, quietMs: 100 };
  const ok = command => ['\r\n' + command + '\r\nOK\r\nR#'];
  const cases = [['prompt', 1000], ['prompt', 3000], ['quiet', 3000]];
  const checks = cases.map(([completion, commandDelayMs]) =>
    t.test(completion + ' ' + commandDelayMs + 'ms: send once, in order', async t => {
      const { row, sent, sentAt, done } = launchPrompt(t, ok, { ...timing, completion, commandDelayMs });
      await done;
      assert.equal(row.status, 'success', row.message);
      assert.deepEqual(sent, ['alpha', 'beta']);
      assert.ok(sentAt[1] - sentAt[0] >= commandDelayMs);
      assert.deepEqual(row.outputs.map(item => item.index), [1, 2]);
      assert.equal(row.commandIndex, 2);
      if (completion === 'prompt') {
        assert.deepEqual(row.outputs.map(item => item.timing.completion), ['prompt', 'prompt']);
      }
    }));

  for (const action of ['cancel', 'late error']) {
    checks.push(t.test('prompt gap: ' + action, async t => {
      const { service, row, sent, done } = launchPrompt(t, ok, timing);
      let fired = false;
      service.emit = () => {
        if (fired || row.status !== 'running' || row.phase !== '명령 간 대기') return;
        fired = true;
        queueMicrotask(() => {
          if (action === 'cancel') service.cancel();
          else service.onEvent({ type: 'data', id: row.connectionId,
            data: Buffer.from('\r\n% invalid input\r\nR#') });
        });
      };
      await done;
      assert.ok(fired);
      assert.deepEqual(sent, ['alpha']);
      assert.equal(row.commandIndex, 1);
      assert.equal(row.outputs[0].timing.completion, 'prompt');
      if (action === 'cancel') assert.equal(row.status, 'cancelled');
      else {
        assert.equal(row.status, 'error');
        assert.equal(row.failureCode, 'DEVICE_COMMAND_ERROR');
        assert.match(row.outputs[0].output, /invalid input/);
      }
    }));
  }

  checks.push(t.test('prompt: only beta is unconfirmed and planned for resend', async t => {
    const { job, group, row, sent, sentAt, done } = launchPrompt(t,
      command => command === 'alpha' ? ok(command) : [], { ...timing, responseTimeoutMs: 500 });
    await done;
    assert.equal(row.status, 'error');
    assert.equal(row.failureCode, 'FIRST_RESPONSE_TIMEOUT');
    assert.deepEqual(sent, ['alpha', 'beta']);
    assert.ok(sentAt[1] - sentAt[0] >= timing.commandDelayMs);
    assert.equal(row.commandIndex, 2);
    assert.deepEqual(row.outputs.map(item => item.timing.completion), ['prompt', 'stopped']);

    const { failedSnapshot, retryPlan } = require('../src/lib/batch-retry.cjs');
    const source = { ...job, concurrency: 1, credentialBindings: new Map(),
      groups: [{ ...group, index: 0, name: row.group, profile: { protocol: row.protocol } }],
      rows: [{ ...row, groupIndex: 0 }] };
    source.failed = failedSnapshot(source);
    const { plan } = retryPlan(source, { choices: [{ id: row.id, action: 'resend' }] });
    assert.deepEqual(plan.groups.map(g => g.commands), [['beta']]);
    assert.deepEqual(plan.devices.map(d => d.groupIndex), [0]);
  }));
  await Promise.all(checks);
});

test('a device error on the second command identifies that command, not its completed predecessor', async t => {
  const { row, sent, done } = launchPrompt(t, command => [
    '\r\n' + command + '\r\n' + (command === 'alpha' ? 'OK' : '% invalid input') + '\r\nR#'
  ]);
  await done;
  assert.equal(row.status, 'error');
  assert.equal(row.failureCode, 'DEVICE_COMMAND_ERROR');
  assert.deepEqual(sent, ['alpha', 'beta']);
  assert.equal(row.commandIndex, 2);
  assert.equal(row.outputs[0].timing.completion, 'prompt');
  assert.equal(row.outputs[1].timing.completion, 'stopped');
});

test('map-only connection lookups preserve active-state and retired-profile contracts', () => {
  const service = Object.create(ConnectionService.prototype);
  let listings = 0;
  const transport = records => ({
    connections: new Map(records.map(record => [record.id, record])),
    listConnections() { listings++; return [...this.connections.values()]; }
  });
  const profile = 'temporary_demo';
  service.temporarySessions = new Map([[profile, {}]]);
  service.retiredTemporary = new Set();
  service.ssh = transport([{ id: 'a', sessionId: profile, status: 'disconnecting' },
    { id: 'b', sessionId: 'connecting', status: 'connecting' }]);
  service.telnet = transport([{ id: 'c', sessionId: 'telnet', status: 'connected' }]);
  assert.equal(service.hasConnection('c'), true);
  assert.equal(service.hasConnection('missing'), false);
  assert.equal(service.hasActiveSession(profile), false);
  assert.equal(service.hasActiveSession('connecting'), true);
  assert.equal(service.hasAnyActiveSession(new Set([profile, 'telnet'])), true);
  assert.equal(service.hasAnyActiveSession(new Set([profile, 'missing'])), false);
  assert.throws(() => service.releaseTemporary(profile), /임시 세션의 연결을 먼저 종료/);
  assert.deepEqual(service.releaseTemporaryForRetiredOwner(profile), { released: true, retainedFor: 'a' });
  service._pruneRetiredTemporary();
  assert.equal(service.temporarySessions.has(profile), true);
  const snapshot = service.connections;
  service.ssh.connections.delete('a');
  service._pruneRetiredTemporary();
  assert.equal(service.temporarySessions.has(profile), false);
  assert.equal(listings, 0);
  assert.deepEqual([...snapshot.keys()], ['a', 'b', 'c']);
  assert.deepEqual(service.listConnections().map(value => value.id), ['b', 'c']);
});

test('broker requests accept split Hangul and an exact 256 KiB frame, including the newline', async t => {
  const sent = [], replies = [], events = [];
  const service = new AutomationService({ input: (_id, text) => sent.push(text), emit: event => events.push(event),
    getConnectionInfo: () => ({ status: 'connected', sessionId: 'mock' }) });
  service._killTree = async () => {}; // in-process pipes only
  t.after(() => service.close());
  const job = service._create('pipe', undefined, 'python');
  job.child = { stdin: { writableLength: 0, write: value => replies.push(value.toString()) } };
  job.rpcParts = []; job.rpcBlocks = []; job.rpcBytes = job.rpcPartBytes = 0; job.rpcBusy = false;
  const line = Buffer.from(JSON.stringify({ id: 1, method: 'send', args: ['한글😀'] }));
  const padding = Buffer.alloc(LIMITS.rpc - line.length - 1, 0x20);
  const bytes = Buffer.concat([line, padding, Buffer.from('\n')]);
  for (let i = 0; i < 96; i++) service._onPythonData(job, bytes.subarray(i, i + 1));
  assert.equal(job.rpcBlocks.length, 1);
  service._onPythonData(job, bytes.subarray(96, bytes.length - 1));
  assert.deepEqual(sent, []);
  service._onPythonData(job, bytes.subarray(bytes.length - 1));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ['한글😀']);
  assert.deepEqual(replies.map(value => JSON.parse(value)), [{ id: 1, result: null }]);
  assert.equal(job.rpcBytes, 0);
  for (let id = 2; id <= 21; id++) {
    service._onPythonData(job, Buffer.from(JSON.stringify({ id, method: 'connected', args: [] }) + '\n'));
  }
  assert.equal(job.step, 21);
  assert.ok(events.filter(event => event.operation === 'python').length < job.step);

  service._onPythonData(job, Buffer.alloc(LIMITS.rpc, 0x20));
  service._onPythonData(job, Buffer.from('\n'));
  assert.equal(job.status, 'error');
  assert.equal(events.at(-1).code, 'ERR_AUTOMATION_LIMIT');
  assert.equal(replies.length, 21);
});
