'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { UpdateService, updateLocation, createUpdateNotice } = require('../src/lib/update-service.cjs');
const source = file => readFileSync(path.resolve(__dirname, '../src', file), 'utf8');
const main = source('main.cjs');
const future = Date.now() + 7 * 24 * 60 * 60 * 1000;

// Exercise the app's startup, settings and manual IPC paths with synthetic
// offers only. No renderer, real network, profile, worker process or install.
function launch(t, saved) {
  const calls = [], events = [], handlers = {}, writes = [];
  let version = '0.2.3';
  const offer = () => ({ name: 'SessionDock.zip', version });
  const updater = new UpdateService({
    currentVersion: '0.2.2', deferStartup: true, requireRendererReady: true,
    worker: async (_python, _helper, command, input) => {
      if (command === 'pending') return { pending: false };
      assert.equal(command, 'scan');
      calls.push(input.folder);
      return { candidate: offer() };
    }
  });
  t.after(() => updater.close());
  updater.internet = { latest: async () => { calls.push(null); return offer(); } };
  const store = {
    getSettings: () => ({ ...saved }),
    saveSettings(input) { writes.push(input); Object.assign(saved, input); return { ...saved }; }
  };
  updater.setFolder(updateLocation(saved));
  const ctx = vm.createContext({
    store, updater, updateLocation, createUpdateNotice, updateNotice: null,
    startupUpdateGeneration: 0, settingsSaveGeneration: 0, rendererEpoch: 1,
    ownerIsCurrent: () => true, exitInProgress: () => false, quitting: false, updateShutdown: false,
    sendDirect: event => events.push(event.type), ssh: { applyGlobalLogging: async () => [] },
    handle: (channel, handler) => { handlers[channel] = handler; }
  });
  function run(start, end) {
    const begin = main.indexOf(start), limit = main.indexOf(end, begin + 1);
    assert.ok(begin >= 0 && limit > begin, start);
    vm.runInContext(main.slice(begin, limit), ctx);
  }
  run("  handle('settings:save',", "  handle('settings:layout',");
  run("  handle('update:notice',", "  handle('update:result',");
  run("  handle('update:check',", '  const updateProgressIds');
  run('  updateNotice = createUpdateNotice(', "  app.on('activate'");
  updater.startupReady('renderer');
  updater.startupReady('window');
  return {
    calls, events, writes, updater, notice: ctx.updateNotice,
    setVersion(next) { version = next; },
    peek: handlers['update:notice'], respond: handlers['update:respond'],
    manual: handlers['update:check'], save: handlers['settings:save'],
    async ready() {
      t.mock.timers.tick(1000);
      await Promise.all([...updater.operations]);
    }
  };
}

test('disabled on start or disabled before timer fires: no automatic call, immediate manual check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const startup of [false, true]) for (const updateSnoozeUntil of [0, future]) {
    const app = launch(t, { updateCheckOnStartup: startup, updateSnoozeUntil });
    if (startup) await app.save({ updateCheckOnStartup: false });
    await app.ready();
    assert.deepEqual(app.calls, []);
    const result = await app.manual();
    assert.equal(result.candidate.version, '0.2.3');
    assert.deepEqual(app.calls, [null]);
    assert.deepEqual(app.events, []);
    assert.equal(app.peek(), null);
  }
});

test('stale replies cannot defer a valid notice; normal response retains the exact approval tuple', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = launch(t, { updateCheckOnStartup: true });
  await app.ready();
  const first = app.peek(), { candidate, generation } = app.updater.status();
  assert.equal(app.notice.publish(candidate, null, generation), true);
  const second = app.peek();
  assert.notEqual(second.id, first.id);
  assert.equal(app.respond({ id: first.id, snooze: true }), null);
  assert.throws(() => app.respond({ id: second.id, snooze: 'yes' }), /응답/);
  assert.deepEqual(app.respond({ id: second.id, snooze: false }),
    { name: candidate.name, version: candidate.version, generation });
  assert.equal(app.respond({ id: second.id, snooze: true }), null);
  assert.equal(app.notice.publish(candidate, null, generation), true);
  const third = app.peek();
  app.updater.invalidate();
  assert.equal(app.respond({ id: third.id, snooze: true }), null);
  assert.equal(app.peek(), null);
  assert.deepEqual(app.writes, []);
});

test('equal and older versions remain ineligible from the official feed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const version of ['0.2.2', '0.2.1']) {
    const app = launch(t, { updateCheckOnStartup: true, updateSnoozeUntil: future });
    app.setVersion(version);
    await app.ready();
    assert.deepEqual(app.calls, [null]);
    assert.equal(app.peek(), null);
    assert.equal((await app.manual()).candidate, null);
    assert.deepEqual(app.events, []);
  }
});

test('a manual check supersedes the pending startup timer on either source', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const local of [false, true]) {
    const saved = { updateCheckOnStartup: true, updateFromLocalFolder: local,
      updateDirectory: path.resolve(__dirname, 'fixture') };
    const app = launch(t, saved);
    const result = await app.manual();
    assert.equal(result.candidate.version, '0.2.3');
    await app.ready();
    assert.deepEqual(app.calls, [updateLocation(saved)]);
    assert.deepEqual(app.events, []);
    assert.equal(app.peek(), null);
    assert.deepEqual(app.writes, []);
  }
});

test('a same or older local ZIP cannot become an update offer', async t => {
  for (const version of ['0.2.2', '0.2.1']) {
    const app = launch(t, { updateCheckOnStartup: false,
      updateFromLocalFolder: true, updateDirectory: path.resolve(__dirname, 'fixture') });
    app.setVersion(version);
    await assert.rejects(app.manual(), /업데이트 응답이 올바르지 않습니다/);
    assert.equal(app.updater.status().candidate, null);
    assert.equal(app.peek(), null);
    assert.deepEqual(app.events, []);
  }
});

test('reminder label promises the next launch, never a time interval', () => {
  const html = source('renderer/index.html');
  assert.match(html, /id="update-notice-snooze"[^>]*>\s*다음에 다시 알리기\s*<\/label>/u);
  assert.doesNotMatch(html, /7일 (?:뒤 다시 알리기|동안 알림 숨기기)/u);
});

for (const local of [false, true]) {
  test('legacy timestamp cannot delay startup; defer only until relaunch: ' + (local ? 'local' : 'official'), async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const saved = { updateCheckOnStartup: true, updateSnoozeUntil: future,
      updateFromLocalFolder: local, updateDirectory: path.resolve(__dirname, 'fixture') };
    const app = launch(t, saved);
    await app.save({ theme: 'dark' });
    await app.ready();
    assert.deepEqual(app.calls, [updateLocation(saved)]);
    assert.deepEqual(app.events, ['update-notice']);
    const { id } = app.peek();
    app.respond({ id, snooze: true });
    assert.equal(app.peek(), null);
    assert.deepEqual(app.writes, [{ theme: 'dark' }]);
    app.notice.clear();
    app.setVersion('0.2.4');
    const result = await app.manual();
    assert.equal(result.candidate.version, '0.2.4');
    assert.equal(app.calls.length, 2);
    assert.equal(app.notice.publish(result.candidate, updateLocation(saved), result.generation), false);
    assert.equal(app.peek(), null);
    assert.equal(app.events.length, 1);
    await app.updater.close();
    const reopened = launch(t, saved);
    await reopened.ready();
    assert.equal(reopened.peek()?.version, '0.2.3');
    assert.deepEqual(reopened.events, ['update-notice']);
  });
}
