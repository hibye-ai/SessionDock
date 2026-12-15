'use strict';

// Run after integrating the app entry point and rebuilding src/renderer/bundle.js.
// This exercises the real Chromium renderer and only replaces its Electron IPC.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const { SessionStore } = require('../../src/lib/session-store.cjs');

const renderer = path.resolve(__dirname, '../../src/renderer');
const names = ['Split A', 'Split B', 'Split C', 'Split D', 'Split E'];
const groups = page => page.locator('#tabs .split-tab-group');
const tabSelector = id => '.terminal-tab[data-connection-id="' + id + '"]';
const tab = (page, id) => page.locator('#tabs ' + tabSelector(id));
const pane = (page, id) => page.locator('.terminal-pane[data-connection-id="' + id + '"]');
const divider = (page, axis) => page.locator('#terminal-panes .split-divider[data-axis="' + axis + '"][role="separator"]:visible');

async function launch(t, { theme } = {}) {
  assert.ok(fs.existsSync(path.join(renderer, 'bundle.js')), 'Build the integrated renderer bundle before running the E2E suite.');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-split-tabs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  const profiles = names.map((name, i) => store.saveSession({
    name, host: '192.0.2.' + (10 + i), protocol: 'ssh', port: 22, autoReconnect: false
  }));
  store.saveSettings({ focusNewTab: true, updateCheckOnStartup: false, ...(theme ? { theme } : {}) });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'uncaught browser exceptions'));
  await page.route(/^https?:\/\//i, route => route.abort());
  let serial = 0;
  // Exposed functions survive reload and keep actual SessionStore validation
  // for workspace layout. Connection handles deliberately do not survive.
  await page.exposeFunction('__sdNextConnection', () => 'split-fixture-' + ++serial);
  await page.exposeFunction('__sdGetSettings', () => store.getSettings());
  await page.exposeFunction('__sdReadLayout', () => store.getSettings().layout);
  await page.exposeFunction('__sdSaveLayout', layout => store.saveSettings({ layout }).layout);
  await page.exposeFunction('__sdSaveSettings', input => store.saveSettings(input));

  await page.addInitScript(({ profiles }) => {
    const listeners = new Set(), connections = new Map();
    const qa = window.splitQA = {
      inputs: [], opens: [], ready: [], saved: [], disconnected: [],
      emit(event) { for (const listener of listeners) listener(event); }
    };
    const noop = async () => null, empty = async () => [], ack = () => {};
    const windowState = async () => ({ maximized: false, focused: true, runtimeTransparent: false });
    async function connect(sessionId) {
      const session = profiles.find(profile => profile.id === sessionId);
      if (!session) throw new Error('Unexpected fixture session');
      const id = await window.__sdNextConnection();
      const connection = { id, sessionId, protocol: 'ssh', status: 'connecting' };
      connections.set(id, connection);
      qa.opens.push({ id, name: session.name, sessionId });
      // Emit the same connection status as Electron once the real renderer
      // mounts its pane. This also works if restore opens sessions serially.
      const observer = new MutationObserver(mounted);
      observer.observe(document.documentElement, { childList: true, subtree: true });
      function mounted() {
        const element = document.querySelector('.terminal-pane[data-connection-id="' + id + '"]');
        if (!element) return;
        observer.disconnect();
        queueMicrotask(() => {
          if (!element.isConnected || connections.get(id) !== connection) return;
          connection.status = 'connected';
          qa.emit({ type: 'status', ...connection });
          qa.ready.push(id);
        });
      }
      mounted();
      return { id };
    }
    function close(id) {
      if (!connections.delete(id)) return;
      qa.disconnected.push(id);
      qa.emit({ type: 'status', id, status: 'disconnected' });
    }
    window.sessionDock = {
      bootstrap: async () => ({
        version: '0.2.1', settings: await window.__sdGetSettings(), sessions: profiles,
        folders: [], snippets: [], credentials: [], sharedSources: [],
        defaultLogDirectory: '', defaultConfigPath: '', encryptionAvailable: false,
        testMode: true, windowState: await windowState()
      }),
      listSnippets: empty, listCredentials: empty, listBatchTemplates: empty,
      listSessionsByIds: async ids => [...new Set(ids)].flatMap(id => {
        const profile = profiles.find(item => item.id === id);
        return profile ? [profile] : [];
      }),
      input: async (id, text) => { qa.inputs.push([id, text]); },
      readLayout: () => window.__sdReadLayout(),
      saveLayout: async layout => {
        const saved = await window.__sdSaveLayout(layout);
        qa.saved.push(saved);
        return saved;
      },
      saveSettings: async input => {
        const saved = await window.__sdSaveSettings(input);
        qa.saved.push(saved.layout);
        return saved;
      },
      onEvent(callback) { listeners.add(callback); return () => listeners.delete(callback); },
      connect, disconnect: async id => { close(id); },
      disconnectAndWaitClosed: async id => { close(id); return true; },
      connectionInfo: async id => connections.get(id) ?? null,
      resize: noop, resizeMany: noop, outputAck: ack, acknowledgeOutput: ack, rendererReady: noop,
      updateStatus: async () => ({ folder: null, candidate: null, generation: 0, prepared: false, busy: false }),
      updateRestartPending: async () => false, updateResult: noop, takeUpdateNotice: noop,
      takeSharedStartupNotice: noop, windowState,
      batchSummary: noop, automationJobs: empty,
      systemFonts: async () => ({ families: [], available: false })
    };
  }, { profiles });
  await page.goto(pathToFileURL(path.join(renderer, 'index.html')).href);
  await page.waitForSelector('body[data-ready=true]');
  return page;
}

async function connectionId(page, name) {
  await page.waitForFunction(name => window.splitQA.opens.some(row => row.name === name && window.splitQA.ready.includes(row.id)), name);
  return page.evaluate(name => window.splitQA.opens.find(row => row.name === name && window.splitQA.ready.includes(row.id)).id, name);
}

async function openSession(page, name) {
  await page.locator('#session-list').getByText(name, { exact: true }).dblclick();
  return connectionId(page, name);
}

async function menu(page, command) {
  const selector = '.menu-popup [data-command="' + command + '"]';
  const group = page.locator('.menubar .menu').filter({ has: page.locator(selector) });
  await group.locator('.menu-trigger').click();
  await group.locator(selector).click();
}

async function joined(page, ids, axis) {
  const group = groups(page).filter({ has: page.locator(tabSelector(ids[0])) });
  await group.waitFor({ state: 'visible' });
  for (const id of ids) await group.locator(tabSelector(id)).waitFor({ state: 'attached' });
  assert.equal(await group.locator('.terminal-tab').count(), ids.length);
  assert.equal(await group.getAttribute('data-split-axis'), axis);
  return group;
}

async function independent(page, id) {
  const element = tab(page, id);
  await element.waitFor({ state: 'visible' });
  assert.equal(await element.evaluate(el => el.closest('.split-tab-group') === null), true);
}

async function splitPair(page, first, second, axis) {
  // Give both the adjacent-tab and previous-active selection paths the same
  // intended partner before invoking the real menu command.
  await tab(page, second).click();
  await tab(page, first).click();
  await menu(page, axis === 'columns' ? 'split-columns' : 'split-rows');
  return joined(page, [first, second], axis);
}

async function visiblePanes(page, ids) {
  await page.waitForFunction(expected => {
    const actual = [...document.querySelectorAll('#terminal-panes .terminal-pane')]
      .filter(el => {
        const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.visibility !== 'collapse';
      })
      .map(el => el.dataset.connectionId).sort();
    return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
  }, [...ids].sort());
}

async function changeRatio(page, axis, key, count) {
  const grip = divider(page, axis);
  await grip.waitFor({ state: 'visible' });
  let value = await grip.getAttribute('aria-valuenow');
  assert.match(value || '', /^\d+$/);
  for (let i = 0; i < count; i++) {
    await grip.press(key);
    await page.waitForFunction(({ axis, previous }) =>
      [...document.querySelectorAll('#terminal-panes .split-divider')].some(el =>
        el.dataset.axis === axis && el.getClientRects().length > 0 &&
        Number(el.getAttribute('aria-valuenow')) > Number(previous)), { axis, previous: value });
    value = await grip.getAttribute('aria-valuenow');
  }
  assert.match(value || '', /^\d+$/);
  return value;
}

async function showPair(page, ids, axis, ratio) {
  await tab(page, ids[0]).click();
  await joined(page, ids, axis);
  await visiblePanes(page, ids);
  const grip = divider(page, axis);
  await grip.waitFor({ state: 'visible' });
  assert.equal(await grip.getAttribute('aria-orientation'), axis === 'columns' ? 'vertical' : 'horizontal');
  if (ratio !== undefined) assert.equal(await grip.getAttribute('aria-valuenow'), ratio);
}

async function twoGroups(page) {
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  const c = await openSession(page, names[2]), d = await openSession(page, names[3]);
  await splitPair(page, c, d, 'rows');
  assert.equal(await groups(page).count(), 2);
  return { a, b, c, d };
}

async function dragPaneToRight(page, id, targetId) {
  const source = tab(page, id), target = pane(page, targetId);
  const rect = await target.boundingBox();
  assert.ok(rect && rect.width > 0 && rect.height > 0);
  const clientX = rect.x + rect.width * .88, clientY = rect.y + rect.height * .5;
  // Shared DataTransfer, real app listeners; no manual changes to the group
  // model. Dispatch matching dragover and drop to satisfy preview validation.
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await source.dispatchEvent('dragstart', { dataTransfer });
    await target.dispatchEvent('dragover', { dataTransfer, clientX, clientY });
    await target.dispatchEvent('drop', { dataTransfer, clientX, clientY });
    await source.dispatchEvent('dragend', { dataTransfer });
  } finally { await dataTransfer.dispose(); }
}

test('switching to a normal tab preserves the split and adjusted divider', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]), c = await openSession(page, names[2]);
  await splitPair(page, a, b, 'columns');
  await independent(page, c);
  await visiblePanes(page, [a, b]);
  const ratio = await changeRatio(page, 'columns', 'ArrowRight', 4);
  await tab(page, c).click();
  await visiblePanes(page, [c]);
  await joined(page, [a, b], 'columns');
  await showPair(page, [a, b], 'columns', ratio);
});

test('independent column and row groups survive switching in both directions', async t => {
  const page = await launch(t);
  const { a, b, c, d } = await twoGroups(page);
  await showPair(page, [a, b], 'columns');
  await showPair(page, [c, d], 'rows');
  await showPair(page, [a, b], 'columns');
  assert.equal(await groups(page).count(), 2);
});

test('detach dissolves a pair, but keeps the other two members of a three-pane group', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  await pane(page, a).locator('.pane-unsplit').click();
  await independent(page, a);
  await independent(page, b);
  assert.equal(await groups(page).count(), 0);

  await splitPair(page, a, b, 'columns');
  const c = await openSession(page, names[2]);
  await showPair(page, [a, b], 'columns');
  await dragPaneToRight(page, c, b);
  await joined(page, [a, b, c], 'columns');
  await visiblePanes(page, [a, b, c]);
  await pane(page, c).locator('.pane-unsplit').click();
  await independent(page, c);
  assert.equal(await groups(page).count(), 1);
  await showPair(page, [a, b], 'columns');
  assert.deepEqual(await page.evaluate(() => window.splitQA.disconnected), []);
});

test('split command target sends only to visible group members, never the background tab', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  const c = await openSession(page, names[2]);
  await independent(page, c);
  await showPair(page, [a, b], 'columns');
  const entry = page.locator('#command-input');
  if (!await entry.isVisible()) await menu(page, 'toggle-command');
  await page.locator('#command-target').selectOption('split');
  assert.equal(await page.locator('.tabbar').getAttribute('data-broadcast'), 'split');
  const broadcast = page.locator('#terminal-panes[data-broadcast="split"]');
  await broadcast.waitFor({ state: 'visible' });
  for (const id of [a, b]) {
    await broadcast.locator('.terminal-pane.broadcast-target[data-connection-id="' + id + '"]').waitFor({ state: 'visible' });
  }
  const targets = await broadcast.locator('.terminal-pane.broadcast-target').evaluateAll(nodes =>
    nodes.map(node => node.dataset.connectionId).sort());
  assert.deepEqual(targets, [a, b].sort());
  assert.equal(await broadcast.locator('.terminal-pane.broadcast-target[data-connection-id="' + c + '"]').count(), 0);
  await page.evaluate(() => { window.splitQA.inputs.length = 0; });
  await entry.fill('show clock');
  await page.locator('#send-command').click();
  const confirmation = page.locator('#message-dialog[open]');
  await confirmation.waitFor({ state: 'visible' });
  const recipients = await confirmation.locator('#message-body').innerText();
  assert.match(recipients, /\bSplit A\b/);
  assert.match(recipients, /\bSplit B\b/);
  assert.doesNotMatch(recipients, /\bSplit C\b/);
  assert.equal(await page.evaluate(() => window.splitQA.inputs.length), 0, 'no input before approval');
  await confirmation.locator('#message-ok').click();
  await page.waitForFunction(() => window.splitQA.inputs.length >= 2);
  const sent = await page.evaluate(() => window.splitQA.inputs);
  assert.deepEqual(sent.map(([id]) => id).sort(), [a, b].sort());
  assert.deepEqual(sent.map(([, text]) => text.trimEnd()), ['show clock', 'show clock']);
});

test('directional shortcuts set the active pane and the active tab segment', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  await showPair(page, [a, b], 'columns');
  const ordered = await page.locator('#terminal-panes .terminal-pane:visible').evaluateAll(nodes =>
    nodes.map(node => ({ id: node.dataset.connectionId, x: node.getBoundingClientRect().x }))
      .sort((left, right) => left.x - right.x).map(node => node.id));
  assert.equal(ordered.length, 2);
  const [left, right] = ordered;
  await tab(page, left).click();
  await pane(page, left).locator('.xterm-helper-textarea').focus();
  for (const [key, target] of [['ArrowRight', right], ['ArrowLeft', left]]) {
    await page.keyboard.press('Control+Alt+' + key);
    await page.locator('#terminal-panes .terminal-pane.active[data-connection-id="' + target + '"]').waitFor({ state: 'visible' });
    await page.locator('#tabs ' + tabSelector(target) + '.active').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#terminal-panes .terminal-pane.active:visible').count(), 1);
    assert.equal(await page.locator('#tabs .terminal-tab.active').count(), 1);
  }
});

test('save and restore after reload recreates both groups and their exact ratios', async t => {
  const page = await launch(t);
  const { a, b, c, d } = await twoGroups(page);
  await showPair(page, [a, b], 'columns');
  const columns = await changeRatio(page, 'columns', 'ArrowRight', 4);
  await showPair(page, [c, d], 'rows');
  const rows = await changeRatio(page, 'rows', 'ArrowDown', 3);
  const previousSaves = await page.evaluate(() => window.splitQA.saved.length);
  await menu(page, 'save-workspace');
  await page.waitForFunction(start => window.splitQA.saved.slice(start)
    .some(layout => layout?.workspace?.splitGroups?.length === 2), previousSaves);
  await page.reload();
  await page.waitForSelector('body[data-ready=true]');
  await menu(page, 'restore-workspace');
  const next = await Promise.all(names.slice(0, 4).map(name => connectionId(page, name)));
  assert.equal(next.some(id => [a, b, c, d].includes(id)), false);
  const [nextA, nextB, nextC, nextD] = next;
  await showPair(page, [nextA, nextB], 'columns', columns);
  await showPair(page, [nextC, nextD], 'rows', rows);
  assert.equal(await groups(page).count(), 2);
});

test('two split tabs and a normal tab fit at 1280×800 and 960×640', async t => {
  for (const theme of ['dark', 'light']) {
    await t.test(theme, async fixture => {
      const page = await launch(fixture, { theme });
      await page.locator(theme === 'light' ? 'body.light' : 'body:not(.light)').waitFor({ state: 'visible' });
      const { a, b, c, d } = await twoGroups(page);
      const e = await openSession(page, names[4]);
      for (const [width, height] of [[1280, 800], [960, 640]]) {
        const context = theme + ' at ' + width + '×' + height;
        await page.setViewportSize({ width, height });
        await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, { width, height });
        await joined(page, [a, b], 'columns');
        await joined(page, [c, d], 'rows');
        await independent(page, e);
        assert.equal(await groups(page).count(), 2);
        for (const [ids, axis] of [[[a, b], 'columns'], [[c, d], 'rows']]) {
          await showPair(page, ids, axis);
          for (const id of ids) {
            await pane(page, id).locator('.pane-heading').waitFor({ state: 'visible' });
            await pane(page, id).locator('.terminal-body .xterm').waitFor({ state: 'visible' });
          }
          const geometry = await page.evaluate(ids => {
            function bounds(node) {
              if (!node) return null;
              const { width, height, top, bottom } = node.getBoundingClientRect();
              return { width, height, top, bottom };
            }
            return {
              width: innerWidth,
              scroll: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth),
              tabbarHeight: document.getElementById('tabbar').getBoundingClientRect().height,
              panes: ids.map(id => {
                const node = document.querySelector('.terminal-pane[data-connection-id="' + id + '"]');
                return {
                  id, pane: bounds(node), header: bounds(node?.querySelector('.pane-heading')),
                  body: bounds(node?.querySelector('.terminal-body')), terminal: bounds(node?.querySelector('.terminal-body .xterm'))
                };
              })
            };
          }, ids);
          assert.ok(geometry.scroll <= geometry.width, 'horizontal overflow: ' + context);
          assert.ok(geometry.tabbarHeight >= 32 && geometry.tabbarHeight <= 40, 'expected a compact 32px tab bar: ' + context);
          for (const { id, pane, header, body, terminal } of geometry.panes) {
            assert.ok(pane && pane.width >= 96 && pane.height >= 64, 'collapsed pane ' + id + ': ' + context);
            for (const area of [header, body, terminal]) {
              assert.ok(area && area.width > 0 && area.height > 0, 'empty pane region ' + id + ': ' + context);
            }
            assert.ok(header.bottom <= body.top && header.bottom <= terminal.top,
              'pane header overlaps its terminal ' + id + ': ' + context);
          }
        }
      }
    });
  }
});

async function activePaneAndTab(page, id) {
  await page.locator('#terminal-panes .terminal-pane.active[data-connection-id="' + id + '"]').waitFor({ state: 'visible' });
  await page.locator('#tabs ' + tabSelector(id) + '.active').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#terminal-panes .terminal-pane.active:visible').count(), 1);
  assert.equal(await page.locator('#tabs .terminal-tab.active').count(), 1);
}

async function dragOnTabStrip(page, source, target, point) {
  // Keep the original node through drop: the strip redraws, but dragend
  // belongs to the node that actually started the drag.
  const origin = await source.elementHandle();
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await origin.dispatchEvent('dragstart', { dataTransfer });
    await target.dispatchEvent('dragover', { dataTransfer, ...point });
    await target.dispatchEvent('drop', { dataTransfer, ...point });
  } finally {
    try { await origin.dispatchEvent('dragend', { dataTransfer }); }
    finally { await dataTransfer.dispose(); await origin.dispose(); }
  }
}

async function paneChord(page, id, secondKey) {
  await pane(page, id).locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Alt+w');
  await page.keyboard.press('Alt+' + secondKey);
}

async function stripOrder(page) {
  return page.locator('#tabs').evaluate(strip => [...strip.children]
    .filter(child => child.matches('.split-tab-group, .terminal-tab'))
    .map(child => ({
      groupId: child.dataset.groupId,
      axis: child.dataset.splitAxis ?? null,
      panes: child.matches('.split-tab-group')
        ? [...child.querySelectorAll('.terminal-tab')].map(segment => segment.dataset.connectionId)
        : [child.dataset.connectionId]
    })));
}

test('a group badge restores the last active pane after visiting a standalone tab', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  const c = await openSession(page, names[2]);

  await tab(page, b).click();
  await visiblePanes(page, [a, b]);
  await activePaneAndTab(page, b);
  await tab(page, c).click();
  await visiblePanes(page, [c]);
  await activePaneAndTab(page, c);

  const group = await joined(page, [a, b], 'columns');
  await group.locator('.split-tab-badge').click();
  await visiblePanes(page, [a, b]);
  await activePaneAndTab(page, b);
});

test('pane chords cycle and detach, and a drop on the empty strip detaches the dragged pane', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  await tab(page, a).click();
  await visiblePanes(page, [a, b]);
  await activePaneAndTab(page, a);
  await paneChord(page, a, 'w');
  await activePaneAndTab(page, b);

  const strip = page.locator('#tabs');
  const rect = await strip.boundingBox();
  assert.ok(rect && rect.width > 4 && rect.height > 0);
  // Dispatch on the strip itself, not on a child/segment. The drop target
  // must be exactly #tabs for the detach-to-empty-space action.
  await dragOnTabStrip(page, tab(page, b), strip, {
    clientX: rect.x + rect.width - 2, clientY: rect.y + rect.height / 2
  });
  await page.locator('#tabs > ' + tabSelector(b)).waitFor({ state: 'visible' });
  await independent(page, a);
  await independent(page, b);
  assert.equal(await groups(page).count(), 0);

  await splitPair(page, a, b, 'columns');
  await tab(page, b).click();
  await visiblePanes(page, [a, b]);
  await activePaneAndTab(page, b);
  await paneChord(page, b, 'o');
  await page.locator('#tabs > ' + tabSelector(b)).waitFor({ state: 'visible' });
  await independent(page, a);
  await independent(page, b);
  assert.equal(await groups(page).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.splitQA.disconnected), []);
  assert.equal(await page.evaluate(() => window.splitQA.opens.length), 2);
});

test('badge drag moves the whole split group after a standalone tab without changing its panes', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  const c = await openSession(page, names[2]);
  await independent(page, c);
  await showPair(page, [a, b], 'columns');
  const ratio = await divider(page, 'columns').getAttribute('aria-valuenow');
  assert.match(ratio || '', /^\d+$/);

  const before = await stripOrder(page);
  assert.equal(before.length, 2);
  assert.deepEqual([...before[0].panes].sort(), [a, b].sort());
  assert.equal(before[0].axis, 'columns');
  assert.deepEqual(before[1].panes, [c]);
  const badge = (await joined(page, [a, b], 'columns')).locator('.split-tab-badge');
  const target = tab(page, c);
  const rect = await target.boundingBox();
  assert.ok(rect && rect.width > 0 && rect.height > 0);
  await dragOnTabStrip(page, badge, target, {
    clientX: rect.x + rect.width * .75, clientY: rect.y + rect.height / 2
  });
  await page.waitForFunction(c => {
    const children = document.querySelector('#tabs').children;
    return children[0]?.matches('.terminal-tab') && children[0].dataset.connectionId === c &&
      children[1]?.matches('.split-tab-group');
  }, c);
  assert.deepEqual(await stripOrder(page), [before[1], before[0]]);
  await showPair(page, [a, b], 'columns', ratio);
});

const connectedPaneHeading = (page, id) => page.locator(
  '#terminal-panes .terminal-pane[data-connection-id="' + id + '"][data-status="connected"] .pane-heading');

test('split pane headers show live status and host, and closing one pane keeps the other two connected', async t => {
  const page = await launch(t);
  const a = await openSession(page, names[0]), b = await openSession(page, names[1]);
  await splitPair(page, a, b, 'columns');
  const c = await openSession(page, names[2]);
  await showPair(page, [a, b], 'columns');
  await dragPaneToRight(page, c, b);

  const three = await joined(page, [a, b, c], 'columns');
  await visiblePanes(page, [a, b, c]);
  assert.equal(await three.getAttribute('data-pane-count'), '3');
  const groupId = await three.getAttribute('data-group-id');
  assert.ok(groupId);
  for (const [index, id] of [a, b, c].entries()) {
    const header = connectedPaneHeading(page, id);
    await header.waitFor({ state: 'visible' });
    await header.locator(':scope > .tiny-dot').waitFor({ state: 'visible' });
    const meta = header.locator('.pane-meta');
    await meta.waitFor({ state: 'visible' });
    const identity = await meta.innerText();
    assert.match(identity, /\bSSH\b/i);
    assert.ok(identity.includes('192.0.2.' + (10 + index)), 'wrong host in pane metadata: ' + id);
    await header.locator('.pane-actions .pane-unsplit.pane-detach').waitFor({ state: 'visible' });
    await header.locator('.pane-actions .pane-close').waitFor({ state: 'visible' });
  }

  await pane(page, c).locator('.pane-heading .pane-close').click();
  const confirmation = page.locator('#message-dialog[open]');
  // Allow the existing close preference to request confirmation. Approve
  // through the renderer if shown; do not bypass the close UI.
  await page.waitForFunction(id => !!document.querySelector('#message-dialog[open]') ||
    !document.querySelector('.terminal-pane[data-connection-id="' + id + '"]'), c);
  if (await confirmation.isVisible()) {
    assert.deepEqual(await page.evaluate(() => window.splitQA.disconnected), [], 'no disconnect before confirmation');
    await confirmation.locator('#message-ok').click();
  }
  await pane(page, c).waitFor({ state: 'detached' });
  await tab(page, c).waitFor({ state: 'detached' });
  const remaining = await joined(page, [a, b], 'columns');
  assert.equal(await remaining.getAttribute('data-pane-count'), '2');
  assert.equal(await remaining.getAttribute('data-group-id'), groupId);
  assert.equal(await groups(page).count(), 1);
  await visiblePanes(page, [a, b]);
  for (const id of [a, b]) await connectedPaneHeading(page, id).waitFor({ state: 'visible' });
  assert.deepEqual(await page.evaluate(() => window.splitQA.disconnected), [c]);
  assert.equal(await page.evaluate(() => window.splitQA.opens.length), 3);
});
