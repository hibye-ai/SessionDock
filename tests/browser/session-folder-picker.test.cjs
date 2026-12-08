'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');

test('session folder popup scrolls and submits the selected folder', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const html = fs.readFileSync('src/renderer/index.html', 'utf8');
    const dialog = html.match(/<dialog id="session-dialog"[\s\S]*?<\/dialog>/)[0];
    await page.setContent(`<style>${fs.readFileSync('src/renderer/desktop.css', 'utf8')}</style>${dialog}`);
    const source = fs.readFileSync('src/renderer/font-picker.js', 'utf8').replace('export function installFontPicker', 'function installFontPicker');
    await page.addScriptTag({ content: `${source}\nwindow.installFontPicker = installFontPicker;` });
    await page.evaluate(() => {
      const form = document.querySelector('#session-form');
      window.installFontPicker(form.elements.folder, {
        getFamilies: () => ['', ...Array.from({length: 100}, (_, i) => `folder/${String(i).padStart(3, '0')}`)],
        label: '폴더', allowEmpty: true, openOnClick: true,
        emptyOptionLabel: '최상위 (미분류)',
        emptyMessage: '일치하는 폴더가 없습니다. 새 폴더 경로를 직접 입력하세요.',
        noItemsHint: '등록된 폴더가 없습니다. 새 폴더 경로를 직접 입력할 수 있습니다.',
      });
      document.querySelector('#session-dialog').showModal();
      form.addEventListener('submit', event => { event.preventDefault(); window.savedFolder = new FormData(form).get('folder'); });
    });
    const input = page.locator('#session-form input[name=folder]');
    await input.click();
    const list = page.getByRole('listbox', { name: '폴더 목록' });
    assert(await list.isVisible());
    assert.equal(await list.locator('[role="option"]').first().textContent(), '최상위 (미분류)');
    const initial = await list.evaluate(el => ({ height: el.clientHeight, total: el.scrollHeight, top: el.scrollTop }));
    assert(initial.total > initial.height);
    await list.hover();
    for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 4);
    await page.waitForTimeout(150);
    assert((await list.evaluate(el => el.scrollTop)) > initial.top);
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.getByRole('option', { name: 'folder/099' }).click();
    assert.equal(await input.inputValue(), 'folder/099');
    await page.locator('#session-form input[name=name]').fill('test');
    await page.locator('#session-form input[name=host]').fill('example.test');
    await page.locator('#session-form').evaluate(form => form.requestSubmit());
    assert.equal(await page.evaluate(() => window.savedFolder), 'folder/099');
    await input.click();
    await input.press('Home');
    await input.press('Enter');
    assert.equal(await input.inputValue(), '');
    await input.type('최상위');
    assert.equal(await list.locator('[role="option"]').first().textContent(), '최상위 (미분류)');
    await input.fill('');
    await input.type('없는폴더');
    assert.equal(await list.locator('.font-picker-empty').textContent(), '일치하는 폴더가 없습니다. 새 폴더 경로를 직접 입력하세요.');
    await input.press('Escape');
    assert.equal(await list.isVisible(), false);
  } finally { await browser.close(); }
});
