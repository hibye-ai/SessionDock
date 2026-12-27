'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const install = require('../../src/renderer/windterm-export-ui.js');
const read = name => fs.readFileSync(path.resolve(__dirname, '../../src/renderer', name), 'utf8');

test('WindTerm export is a separate, non-submit action in the original settings panel', () => {
  const html = read('index.html');
  const panel = html.match(/<section data-settings-panel="sessions"[^>]*>([\s\S]*?)<\/section>/)[1];
  for (const id of ['import-windterm', 'import-csv', 'export-sessions', 'export-windterm', 'session-data-result']) {
    assert.equal(html.split('id="' + id + '"').length, 2, id);
    assert.ok(panel.includes('id="' + id + '"'), id);
  }
  assert.match(panel, /id="export-sessions"[^]*?<button type="button" id="export-windterm" class="import-option"(?=[^>]*aria-label="WindTerm 파일 내보내기")(?=[^>]*aria-describedby="export-windterm-hint")[^>]*>[^]*?<strong>WindTerm user\.sessions<\/strong><p id="export-windterm-hint">WindTerm 종료 후 기존 파일 백업 · 비밀번호·개인키 제외<\/p>/);
  assert.match(panel, /id="session-data-result" role="status"/);
});

function fixture(exportWindTermSessions) {
  let click;
  const button = {
    dataset: {}, disabled: true,
    addEventListener(event, fn) { assert.equal(event, 'click'); assert.equal(click, undefined); click = fn; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; }
  };
  const output = { dataset: {}, textContent: '', scrollIntoView() {} };
  const nodes = { 'export-windterm': button, 'session-data-result': output };
  const view = { document: { getElementById: id => nodes[id], body: {} }, sessionDock: { exportWindTermSessions } };
  install(view);
  install(view);
  assert.equal(button.disabled, false);
  return { button, output, click };
}

test('uncertain save advises checking the target and backup without leaking IPC details', async () => {
  const { click, button, output } = fixture(async () => {
    throw new Error('synthetic-private-detail');
  });
  await click();
  assert.equal(output.dataset.state, 'error');
  assert.match(output.textContent, /다시 저장하기 전에 대상 파일과 백업/);
  assert.doesNotMatch(output.textContent, /synthetic-private-detail|저장 완료|병합 완료/);
  assert.equal(button.disabled, false);
  assert.equal(button['aria-busy'], undefined);
});

test('one zero-argument call at a time; added, skipped and duplicate counts stay separate', async () => {
  const calls = [];
  let resolve;
  const { click, button, output } = fixture((...args) => {
    calls.push(args);
    return new Promise(done => { resolve = done; });
  });
  const first = click();
  assert.equal(button.disabled, true);
  assert.equal(button['aria-busy'], 'true');
  await click();
  assert.deepEqual(calls, [[]]);
  resolve({ added: 4, skipped: 2, duplicates: 3, merged: true });
  await first;
  assert.equal(output.textContent, 'WindTerm 병합 완료 · 추가 4건 · 생략 2건 · 중복 3건');
  assert.equal(output.dataset.state, 'success');
  assert.equal(button.disabled, false);
  assert.equal(button['aria-busy'], undefined);
});

test('save, zero additions and cancellation replace stale success feedback', async () => {
  const replies = [
    { added: 1, skipped: 0, duplicates: 0, merged: false },
    { added: 0, skipped: 2, duplicates: 5, merged: true },
    null
  ];
  const { click, output, button } = fixture(async () => replies.shift());
  await click();
  assert.match(output.textContent, /저장 완료 · 추가 1건/);
  await click();
  assert.equal(output.textContent, 'WindTerm 변경 없음 · 추가 0건 · 생략 2건 · 중복 5건');
  assert.notEqual(output.dataset.state, 'success');
  await click();
  assert.match(output.textContent, /취소/);
  assert.doesNotMatch(output.textContent, /완료/);
  assert.equal(button.disabled, false);
});

test('failure, unavailable API and malformed results never expose raw IPC details', async () => {
  for (const api of [
    undefined,
    async () => { throw new Error('synthetic-private-detail'); },
    async () => ({ added: -1, skipped: 1, duplicates: 0, merged: true }),
    async () => ({ added: 'synthetic-private-detail', skipped: 0, duplicates: 0, merged: true })
  ]) {
    const { click, button, output } = fixture(api);
    await click();
    assert.equal(output.dataset.state, 'error');
    assert.doesNotMatch(output.textContent, /synthetic-private-detail|완료/);
    assert.equal(button.disabled, false);
  }
});

test('Chromium: use the real settings dialog, CSS and handler with only synthetic export IPC', async t => {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND' || !e.message.includes("'playwright'")) throw e;
    return t.skip('Playwright is not installed in this runner.');
  }
  const executablePath = process.env.SD_CHROMIUM;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, offline: true });
  page.setDefaultTimeout(4000);
  const dialog = read('index.html').match(/<dialog id="settings-dialog"[\s\S]*?<\/dialog>/)[0];
  await page.setContent('<style>' + read('desktop.css') + '</style>' + dialog);
  await page.evaluate(() => {
    window.calls = [];
    window.sessionDock = {
      exportWindTermSessions(...args) {
        window.calls.push(args);
        return new Promise(resolve => { window.finish = resolve; });
      }
    };
    document.querySelector('#settings-form').addEventListener('submit', event => {
      event.preventDefault();
      window.calls.push('unexpected submit');
    });
    document.querySelector('[data-settings-panel="general"]').classList.add('hidden');
    document.querySelector('[data-settings-panel="sessions"]').classList.remove('hidden');
    document.querySelector('#settings-dialog').showModal();
  });
  await page.evaluate(install);
  const button = page.locator('#export-windterm');
  const output = page.locator('#session-data-result');
  const size = () => page.locator('#settings-dialog').evaluate(el => [el.offsetWidth, el.offsetHeight]);
  const before = await size();
  const row = await button.boundingBox();
  const original = await page.locator('#export-sessions').boundingBox();
  assert.equal(row.width, original.width);
  assert.ok(Math.abs(row.height - original.height) < 1);
  await button.click();
  assert.ok(await button.isDisabled());
  await button.dispatchEvent('click');
  assert.deepEqual(await page.evaluate(() => window.calls), [[]]);
  await page.evaluate(() => window.finish({ added: 1, skipped: 2, duplicates: 3, merged: true }));
  await page.waitForFunction(() => !document.querySelector('#export-windterm').disabled);
  assert.equal(await output.textContent(), 'WindTerm 병합 완료 · 추가 1건 · 생략 2건 · 중복 3건');
  await button.press('Enter');
  await page.evaluate(() => window.finish(null));
  await page.waitForFunction(() => !document.querySelector('#export-windterm').disabled);
  assert.match(await output.textContent(), /취소/);
  assert.deepEqual(await page.evaluate(() => window.calls), [[], []]);
  assert.deepEqual(await size(), before);
  assert.ok(await page.locator('.session-options-body').evaluate(el => el.scrollWidth <= el.clientWidth));
});
