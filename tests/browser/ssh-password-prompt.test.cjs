'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

test('SSH password prompt explains empty submit vs cancel and submits empty string distinctly', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
    await page.addInitScript(() => {
      let emit;
      window.__promptTest = { replies: [], emit: e => emit?.(e) };
      const noop = async () => null;
      window.sessionDock = {
        bootstrap: async () => ({ version: '0.1.9', sessions: [], folders: [], credentials: [], snippets: [], sharedSources: [], settings: {}, encryptionAvailable: true, platform: 'win32', shortcuts: {} }),
        rendererReady: noop, systemFonts: async () => ['Consolas'], windowState: async () => ({ maximized: false, focused: true, runtimeTransparent: false }),
        readLayout: async () => null, saveLayout: noop, updateRestartPending: async () => false, updateResult: async () => null,
        takeUpdateNotice: async () => null, takeSharedStartupNotice: async () => null,
        reply: async (requestId, answer) => { window.__promptTest.replies.push({ requestId, answer }); },
        onEvent: cb => { emit = cb; return () => {}; },
      };
    });
    await page.goto(pathToFileURL(path.resolve('src/renderer/index.html')).href);
    await page.waitForSelector('#session-list');
    await page.evaluate(() => window.__promptTest.emit({
      type: 'prompt', requestId: 'ssh-empty', kind: 'credentials', connectionId: 'c1', fields: ['password'],
      session: { name: 'Switch-01', host: '192.0.2.10', port: 22, username: 'admin', authType: 'password' },
    }));
    await page.waitForSelector('#prompt-dialog[open]');
    const body = await page.locator('#prompt-body').textContent();
    assert.match(body, /빈 비밀번호를 허용하는 장비에서만 동작합니다/);
    assert.match(body, /취소하면 연결을 중단합니다/);
    assert.equal(await page.locator('#prompt-submit').textContent(), '연결');
    await page.locator('#prompt-submit').click();
    await page.waitForFunction(() => window.__promptTest.replies.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__promptTest.replies[0]), { requestId: 'ssh-empty', answer: { password: '' } });
    await page.evaluate(() => window.__promptTest.emit({
      type: 'prompt', requestId: 'ssh-cancel', kind: 'credentials', connectionId: 'c1', fields: ['password'],
      session: { name: 'Switch-01', host: '192.0.2.10', port: 22, username: 'admin', authType: 'password' },
    }));
    await page.waitForSelector('#prompt-dialog[open]');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__promptTest.replies.length === 2);
    assert.deepEqual(await page.evaluate(() => window.__promptTest.replies[1]), { requestId: 'ssh-cancel', answer: { accept: false, cancelled: true } });
  } finally { await browser.close(); }
});
