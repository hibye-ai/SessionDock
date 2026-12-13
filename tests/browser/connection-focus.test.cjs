'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const { SessionStore } = require('../../src/lib/session-store.cjs');

async function launch(t, { autoReconnect = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-focus-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  const profile = store.saveSession({ name: 'Alpha SSH', host: '192.0.2.10', protocol: 'ssh',
    autoReconnect, reconnectDelay: 1, reconnectAttempts: 1 });
  const settings = store.saveSettings({ updateCheckOnStartup: false, focusNewTab: true });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(({ profile, settings }) => {
    let seq = 0;
    const noop = async () => null;
    const qa = window.qa = { inputs: [], opens: [] };
    window.sessionDock = {
      bootstrap: async () => ({ version: '0.2.0', settings, sessions: [profile], snippets: [],
        folders: [], credentials: [], sharedSources: [], defaultLogDirectory: '', testMode: true }),
      onEvent: callback => { qa.emit = callback; },
      windowState: async () => ({ maximized: false, focused: true, runtimeTransparent: false }),
      rendererReady: noop, updateRestartPending: noop, updateResult: noop, takeUpdateNotice: noop,
      takeSharedStartupNotice: noop, readLayout: async () => settings.layout,
      saveLayout: async layout => ({ ...settings.layout, ...layout }), resize: noop,
      disconnectAndWaitClosed: async () => true,
      connect: async () => { qa.opens.push('saved'); return { id: 'c' + ++seq }; },
      connectAddress: async address => {
        qa.opens.push('direct:' + address);
        return { id: 'c' + ++seq, session: { ...profile, id: 'temporary', temporary: true } };
      },
      input: async (id, text) => qa.inputs.push([id, text])
    };
  }, { profile, settings });
  await page.goto(pathToFileURL(path.resolve('src/renderer/index.html')).href);
  await page.waitForSelector('body[data-ready=true]');
  return page;
}

async function connect(page, key = 'Enter') {
  const address = page.locator('#connection-address');
  await address.fill('192.0.2.10');
  await address.press(key);
  await page.waitForSelector('.terminal-pane.active .xterm-helper-textarea:focus', { state: 'attached' });
}

const status = (page, id, status = 'connected') => page.evaluate(
  ({ id, status }) => qa.emit({ type: 'status', id, status }), { id, status });

test('late connection completion cannot redirect search input to the remote terminal', async t => {
  const page = await launch(t);
  await connect(page);
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Al');
  await status(page, 'c1');
  await page.keyboard.type('ph');
  assert.equal(await page.locator('#session-search').inputValue(), 'Alph');
  assert.deepEqual(await page.evaluate(() => qa.inputs), []);

  await status(page, 'c1', 'disconnected');
  await page.locator('.connection-overlay button').first().click();
  await page.waitForSelector('.terminal-pane[data-connection-id="c2"]');
  await status(page, 'c2');
  await page.keyboard.type('z');
  assert.deepEqual(await page.evaluate(() => qa.inputs), [['c2', 'z']]);
});

test('an automatic reconnect preserves edits in the quick address bar', async t => {
  const page = await launch(t, { autoReconnect: true });
  await connect(page);
  await status(page, 'c1');
  await status(page, 'c1', 'disconnected');
  const address = page.locator('#connection-address');
  await address.fill('192.0.2.');
  await page.waitForSelector('.terminal-pane[data-connection-id="c2"]');
  await status(page, 'c2');
  await page.keyboard.type('11');
  assert.equal(await address.inputValue(), '192.0.2.11');
  assert.deepEqual(await page.evaluate(() => qa.inputs), []);
});

test('explicit connections focus the terminal; late status respects tabs and direct Shift+Enter', async t => {
  const page = await launch(t);
  await connect(page);
  await status(page, 'c1');
  await page.keyboard.type('a');
  await connect(page, 'Shift+Enter');
  assert.deepEqual(await page.evaluate(() => qa.opens), ['saved', 'direct:192.0.2.10']);
  await status(page, 'c1');
  await status(page, 'c2');
  await page.keyboard.type('b');
  assert.deepEqual(await page.evaluate(() => qa.inputs), [['c1', 'a'], ['c2', 'b']]);

  await page.locator('.terminal-tab.active').focus();
  await status(page, 'c2');
  assert.equal(await page.locator('.terminal-tab.active:focus').count(), 1);
});

test('focused tab survives a reconnect that replaces its connection ID', async t => {
  const page = await launch(t, { autoReconnect: true });
  await connect(page);
  await status(page, 'c1');
  await status(page, 'c1', 'disconnected');
  await page.locator('.terminal-tab.active').focus();
  await page.waitForSelector('.terminal-pane[data-connection-id="c2"]');
  await status(page, 'c2');
  assert.equal(await page.locator('.terminal-tab.active:focus').count(), 1);
});
