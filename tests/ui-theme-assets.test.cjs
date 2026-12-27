'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { APP_URL, createAppProtocol } = require('../src/lib/app-protocol.cjs');
const { DEFAULT_UI_THEME, UI_THEMES } = require('../src/lib/ui-themes.cjs');

test('packaged app protocol serves each theme stylesheet referenced by the renderer', async () => {
  const root = path.resolve(__dirname, '..');
  const request = createAppProtocol(root);
  const index = await request(new Request(APP_URL));
  assert.equal(index.status, 200);
  const html = await index.text();
  for (const theme of UI_THEMES.filter(name => name !== DEFAULT_UI_THEME)) {
    const asset = 'themes/' + theme + '.css';
    assert.ok(html.includes('href="' + asset + '"'));
    const css = await request(new Request(new URL(asset, APP_URL)));
    assert.equal(css.status, 200, asset);
    assert.equal(css.headers.get('Content-Type'), 'text/css; charset=utf-8');
    assert.equal(await css.text(), fs.readFileSync(path.join(root, 'src', 'renderer', asset), 'utf8'));
    assert.equal((await request(new Request(new URL('themes/' + theme + '.js', APP_URL)))).status, 404);
  }
});


test('UI polish asset is packaged explicitly without widening the resource allowlist', async () => {
  const root = path.resolve(__dirname, '..');
  const request = createAppProtocol(root);
  const html = await (await request(new Request(APP_URL))).text();
  const asset = './unslop-polish.css';
  const cssPath = new URL(asset, APP_URL);
  assert.ok(html.includes('href="' + asset + '"'));
  assert.ok(html.indexOf('href="' + asset + '"') > html.indexOf('href="themes/plum.css"'),
    'polish styles must load after themes');
  const css = await request(new Request(cssPath));
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('Content-Type'), 'text/css; charset=utf-8');
  assert.equal(await css.text(), fs.readFileSync(path.join(root, 'src', 'renderer', asset), 'utf8'));
  assert.equal((await request(new Request(cssPath, {method:'HEAD'}))).status, 200);
  assert.equal((await request(new Request(cssPath, {method:'PUT'}))).status, 405);
  assert.equal((await request(new Request(cssPath + '?test=1'))).status, 404);
  for (const asset of ['app.js', 'unslop-navigation.js', 'unused.css', '../../package.json'])
    assert.equal((await request(new Request(new URL(asset, APP_URL)))).status, 404);
});
