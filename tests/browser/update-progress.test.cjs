'use strict';

// Real Chromium renderer; only its Electron updater IPC is represented by a
// synthetic, in-memory fixture. No package is downloaded, verified or installed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

const renderer = path.resolve(__dirname, '../../src/renderer');
const enforced = process.env.SESSIONDOCK_REQUIRE_UPDATE_PROGRESS_UI === '1';
const captureDir = process.env.SESSIONDOCK_UPDATE_UI_CAPTURE_DIR;
const noticeSelector = '#update-notice-dialog';
const progressSelector = '#update-progress-dialog';
const barSelector = '#update-progress-bar';
const detailSelector = '#update-progress-detail';

test('update preparation remains an accessible progress dialog', () => {
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const match = /<dialog\b([^>]*\bid="update-progress-dialog"[^>]*)>([\s\S]*?)<\/dialog>/i.exec(html);
  assert.ok(match, 'update progress dialog missing');
  assert.match(match[1], /aria-labelledby="update-progress-title"/);
  const status = /<[^>]+\bid="update-progress-status"[^>]*>/i.exec(match[2]);
  const progress = /<progress\b[^>]*\bid="update-progress-bar"[^>]*>/i.exec(match[2]);
  assert.ok(status && progress, 'progress dialog needs a status and a progress element');
  assert.match(status[0], /\brole="status"/);
  assert.match(progress[0], /\bmax="100"/);
  assert.doesNotMatch(match[2], /<button\b[^>]*>[^<]*(?:취소|중단)/);
  if (enforced) {
    assert.match(match[2], /\bid="update-progress-next"/);
    assert.match(match[2], /\bid="update-progress-note"/);
  }
});

function unavailable(t, message) {
  if (enforced) assert.fail(message);
  t.skip(message);
  return null;
}

async function launch(t, theme, viewport = { width: 1100, height: 700 }) {
  const file = path.join(renderer, 'bundle.js');
  if (!fs.existsSync(file)) return unavailable(t, 'Build the real renderer bundle before this browser test.');
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.includes("'playwright'")) throw error;
    return unavailable(t, 'Playwright is unavailable in this runner.');
  }
  const { SessionStore } = require('../../src/lib/session-store.cjs');
  const { version } = require('../../package.json');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-update-ui-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = new SessionStore(root).saveSettings({ theme, updateCheckOnStartup: false });
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, [], 'uncaught browser errors');
  });
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
  await context.route(/^https?:\/\//i, route => route.abort());
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.addInitScript(({ settings, version }) => {
    const listeners = new Set();
    const noop = async () => null, empty = async () => [];
    const windowState = async () => ({ maximized: false, focused: true, runtimeTransparent: false });
    let notice = { id: 'ui-notice', version: '0.2.3', notes: '업데이트 준비 화면을 정리했습니다.' };
    const expected = { name: 'SessionDock.zip', version: notice.version, generation: 1 };
    let settle;
    const qa = window.updateUiFixture = {
      responses: [], prepares: [], installs: 0,
      emit(event) { for (const listener of listeners) listener(event); },
      settlePrepare(ok) {
        if (!settle) throw new Error('The presentation fixture has no pending prepare call.');
        const { resolve, reject } = settle;
        settle = undefined;
        if (ok) resolve({ version: expected.version });
        else reject(new Error('업데이트 작업 시간이 초과되었습니다.'));
      }
    };
    window.sessionDock = {
      bootstrap: async () => ({ version, settings, sessions: [], snippets: [], folders: [],
        credentials: [], sharedSources: [], defaultLogDirectory: '', defaultConfigPath: '',
        encryptionAvailable: false, testMode: true, windowState: await windowState() }),
      windowState, rendererReady: noop, updateRestartPending: async () => false, updateResult: noop,
      takeSharedStartupNotice: noop, readLayout: async () => settings.layout,
      saveLayout: async layout => ({ ...settings.layout, ...layout }), listSnippets: empty,
      listCredentials: empty, listBatchTemplates: empty, batchSummary: noop, automationJobs: empty,
      systemFonts: async () => ({ families: [], available: false }),
      onEvent(callback) { listeners.add(callback); return () => listeners.delete(callback); },
      updateStatus: async () => ({ folder: null, candidate: null, generation: 1, prepared: false, busy: false }),
      takeUpdateNotice: async () => notice,
      respondUpdateNotice: async payload => {
        if (!notice || payload.id !== notice.id) throw new Error('Unexpected notice fixture response.');
        qa.responses.push(payload);
        notice = null;
        return expected;
      },
      prepareUpdate: async (offer, opId) => {
        qa.prepares.push({ offer, opId });
        return new Promise((resolve, reject) => { settle = { resolve, reject }; });
      },
      installUpdate: async () => {
        qa.installs++;
        // A UI presentation fixture, not the native install or its approval.
        return false;
      }
    };
  }, { settings, version });
  await page.goto(pathToFileURL(path.join(renderer, 'index.html')).href);
  await page.waitForSelector('body[data-ready="true"]');
  await page.locator(noticeSelector).waitFor({ state: 'visible' });
  return page;
}

async function startPrepare(page) {
  await page.locator('#update-notice-install').click();
  await page.locator(progressSelector).waitFor({ state: 'visible' });
  await page.waitForFunction(() => window.updateUiFixture.prepares.length === 1);
  assert.equal(await page.locator(noticeSelector).isVisible(), false);
  assert.equal(await page.locator(progressSelector).evaluate(dialog => dialog.contains(document.activeElement)), true);
  assert.equal(await page.locator(barSelector).getAttribute('value'), null);
  assert.deepEqual(await page.evaluate(() => window.updateUiFixture.responses), [{ id: 'ui-notice', snooze: false }]);
  assert.deepEqual(await page.evaluate(() => window.updateUiFixture.prepares[0].offer),
    { name: 'SessionDock.zip', version: '0.2.3', generation: 1 });
}

const installs = page => page.evaluate(() => window.updateUiFixture.installs);
const settle = (page, ok) => page.evaluate(ok => window.updateUiFixture.settlePrepare(ok), ok);
async function stage(page, phase, sequence, completed, total, unit = 'bytes', stale = false) {
  await page.evaluate(({ phase, sequence, completed, total, unit, stale }) => {
    const qa = window.updateUiFixture;
    qa.emit({ type: 'stage-progress', phase, sequence, completed, total, unit,
      opId: stale ? 'older-preparation' : qa.prepares[0].opId });
  }, { phase, sequence, completed, total, unit, stale });
}

test('next-launch reminder with cancel sends one deferral without preparing or installing', async t => {
  const page = await launch(t, 'dark');
  if (!page) return;
  await page.getByLabel('다음에 다시 알리기', { exact: true }).check();
  await page.locator('#update-notice-cancel').click();
  await page.locator(noticeSelector).waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.updateUiFixture.responses), [{ id: 'ui-notice', snooze: true }]);
  assert.equal(await page.evaluate(() => window.updateUiFixture.prepares.length), 0);
  assert.equal(await installs(page), 0);
});

test('preparation uses real event totals, ignores stale progress and does not install early', async t => {
  const page = await launch(t, 'dark');
  if (!page) return;
  await startPrepare(page);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator(progressSelector).isVisible(), true);
  assert.equal(await installs(page), 0);
  await stage(page, 'copy', 2, 1, 3);
  assert.equal(await page.locator(barSelector).getAttribute('value'), '33');
  assert.match(await page.locator('#update-progress-status').innerText(), /복사/);
  await stage(page, 'extract', 9, 9, 9, 'files', true);
  await stage(page, 'copy', 1, 3, 3);
  assert.equal(await page.locator(barSelector).getAttribute('value'), '33');
  await stage(page, 'verify', 3, 0, 0);
  assert.equal(await page.locator(barSelector).getAttribute('value'), null);
  assert.equal(await installs(page), 0);
  await settle(page, true);
  await page.locator(progressSelector).waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.updateUiFixture.installs === 1);
  await stage(page, 'extract', 4, 1, 1, 'files');
  assert.equal(await page.locator(progressSelector).isVisible(), false);
});

test('a preparation failure reports an error without handing off to installation', async t => {
  const page = await launch(t, 'dark');
  if (!page) return;
  await startPrepare(page);
  await settle(page, false);
  await page.locator(progressSelector).waitFor({ state: 'hidden' });
  await page.getByText('업데이트 작업 시간이 초과되었습니다.', { exact: true }).first().waitFor({ state: 'visible' });
  assert.equal(await installs(page), 0);
});

async function capture(locator, prefix, stageName) {
  if (!captureDir) return;
  fs.mkdirSync(captureDir, { recursive: true });
  await locator.screenshot({ path: path.join(captureDir, prefix + '-' + stageName + '.png'), animations: 'disabled' });
}

const headerStyle = (page, selector) => page.locator(selector + ' .modal-header').evaluate(node => {
  const color = getComputedStyle(node);
  const title = getComputedStyle(node.querySelector('h2'));
  return [color.backgroundColor, color.borderBottomColor, title.fontFamily, title.fontWeight];
});

for (const theme of ['dark', 'light']) {
  test('redesigned update progression is truthful and uses the notification style: ' + theme, async t => {
    if (!enforced) return t.skip('Enable SESSIONDOCK_REQUIRE_UPDATE_PROGRESS_UI=1 after the new markup and bundle are integrated.');
    const page = await launch(t, theme, theme === 'dark' ? { width: 1100, height: 700 } : { width: 650, height: 500 });
    const notice = page.locator(noticeSelector), dialog = page.locator(progressSelector);
    const header = await headerStyle(page, noticeSelector);
    const noticeRect = await notice.boundingBox();
    await capture(notice, theme, 'notice');
    await startPrepare(page);
    assert.deepEqual(await headerStyle(page, progressSelector), header);
    assert.equal(await dialog.getAttribute('data-update-phase'), 'prepare');
    assert.equal(await page.locator('#update-progress-next').isVisible(), false);
    assert.match(await page.locator('#update-progress-note').innerText(), /설치 확인 창/);
    await capture(dialog, theme, 'prepare');
    await stage(page, 'download', 1, 0, 0);
    assert.equal(await dialog.getAttribute('data-update-phase'), 'download');
    assert.equal(await page.locator(barSelector).getAttribute('value'), null);
    assert.match(await page.locator(detailSelector).innerText(), /진행률 정보 없음/);
    await capture(dialog, theme, 'unknown');
    await stage(page, 'verify', 2, 1, 3);
    assert.equal(await dialog.getAttribute('data-update-phase'), 'verify');
    assert.equal(await page.locator(barSelector).getAttribute('value'), '33');
    assert.match(await page.locator(detailSelector).innerText(), /현재 단계\s*33\s*%/);
    assert.match(await page.locator('#update-progress-next').innerText(), /이후:.*압축/);
    const bar = await dialog.locator(barSelector).boundingBox();
    const note = await dialog.locator('#update-progress-note').boundingBox();
    assert.ok(Math.abs(bar.x - note.x) < 1 && Math.abs(bar.width - note.width) < 1,
      'the progress bar and installation note share the dialog body margins');
    await stage(page, 'extract', 3, 2, 3, 'files');
    assert.equal(await dialog.getAttribute('data-update-phase'), 'extract');
    assert.equal(await page.locator(barSelector).getAttribute('value'), '66');
    assert.match(await page.locator(detailSelector).innerText(), /2\s*\/\s*3/);
    assert.equal(await page.locator('#update-progress-next').isVisible(), false);
    const size = await dialog.boundingBox(), viewport = page.viewportSize();
    assert.ok(Math.abs(size.width - noticeRect.width) < 2, 'notification and progress cards use the same width');
    assert.ok(size.x >= 0 && size.y >= 0 && size.x + size.width <= viewport.width &&
      size.y + size.height <= viewport.height, 'dialog must fit the viewport');
    assert.equal(await installs(page), 0);
    await capture(dialog, theme, 'determinate');
    await settle(page, true);
    await page.waitForFunction(() => window.updateUiFixture.installs === 1);
  });
}
