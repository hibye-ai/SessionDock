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
      const api = { previewFolderSharedExport: async () => ({token:'test', folder:'Team', sessionCount:1, previewSessions:[]}),
        saveFolderSharedExport: async input => { calls.push(input); return null; }, cancelFolderSharedExport: async () => {} };
      const toast = () => {};
      ${functions}
      document.getElementById('folder-publish-confirm').onclick = () => confirmFolderPublish('new');
      document.getElementById('folder-publish-replace').onclick = () => confirmFolderPublish('replace');
      window.publishTest = {openFolderPublish, calls};
    ` });
    await page.evaluate(() => window.publishTest.openFolderPublish('Team'));
    await page.getByRole('button', { name: '기존 JSON 덮어쓰기…' }).click();
    await page.getByRole('button', { name: '새 JSON 저장…' }).click();
    assert.deepEqual(await page.evaluate(() => window.publishTest.calls.map(call => call.mode)), ['replace', 'new']);
  } finally { await browser.close(); }
});
