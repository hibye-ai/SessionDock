'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');

test('publish preview exposes both actions and sends the selected mode', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const html = fs.readFileSync('src/renderer/index.html', 'utf8');
    await page.setContent(html.match(/<dialog id="folder-publish-dialog"[\s\S]*?<\/dialog>/)[0]);
    const app = fs.readFileSync('src/renderer/app.js', 'utf8');
    const functions = app.slice(app.indexOf('function renderFolderPublishPreview('), app.indexOf('function openSessionMove('));
    await page.addScriptTag({ content: `
      const $ = id => document.getElementById(id);
      let folderPublishPlan = null, folderPublishBusy = false;
      const calls = [];
      let nextError = null;
      const api = { previewFolderSharedExport: async () => ({token:'test', folder:'Team', sessionCount:1, previewSessions:[]}),
        saveFolderSharedExport: async input => { calls.push(input); if (nextError) { const err = new Error(nextError); nextError = null; throw err; } return null; }, cancelFolderSharedExport: async () => {} };
      const toast = () => {};
      ${functions}
      document.getElementById('folder-publish-confirm').onclick = () => confirmFolderPublish('new');
      document.getElementById('folder-publish-replace').onclick = () => confirmFolderPublish('replace');
      window.publishTest = {openFolderPublish, calls, setNextError: msg => { nextError = msg; }};
    ` });
    await page.evaluate(() => window.publishTest.openFolderPublish('Team'));
    await page.getByRole('button', { name: '기존 JSON 덮어쓰기…' }).click();
    await page.getByRole('button', { name: '새 JSON 저장…' }).click();
    assert.deepEqual(await page.evaluate(() => window.publishTest.calls.map(call => call.mode)), ['replace', 'new']);
    await page.evaluate(() => window.publishTest.setNextError('선택한 파일이 확인 중 변경되었습니다. 내용을 확인한 뒤 덮어쓸 파일을 다시 선택해 주세요.'));
    await page.getByRole('button', { name: '기존 JSON 덮어쓰기…' }).click();
    await page.waitForFunction(() => document.getElementById('folder-publish-error').textContent.includes('다시 선택해 주세요'));
    assert.equal(await page.locator('#folder-publish-replace').isDisabled(), false);
    assert.equal(await page.locator('#folder-publish-confirm').isDisabled(), false);
    await page.evaluate(() => window.publishTest.setNextError('폴더 내용이 변경되었습니다. 창을 닫고 다시 확인해 주세요.'));
    await page.getByRole('button', { name: '기존 JSON 덮어쓰기…' }).click();
    await page.waitForFunction(() => document.getElementById('folder-publish-replace').disabled);
    assert.equal(await page.locator('#folder-publish-confirm').isDisabled(), true);
  } finally { await browser.close(); }
});
