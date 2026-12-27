'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionStore } = require('../src/lib/session-store.cjs');
const { DEFAULT_UI_THEME, UI_THEMES, normalizeUiTheme } = require('../src/lib/ui-themes.cjs');

const device = { name: 'Sample router', host: '192.0.2.10', username: 'netops' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-ui-theme-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, open: () => new SessionStore(root) };
}

test('new and legacy settings keep the previous default UI and original data', t => {
  const { open } = fixture(t);
  const fresh = open();
  assert.equal(fresh.getSettings().uiTheme, 'graphite-teal');
  assert.equal(fs.existsSync(fresh.filePath), false);
  const saved = fresh.saveSession(device);
  fresh.saveSettings({ theme: 'light', terminalColorScheme: 'securecrt', fontSize: 17 });
  const legacy = JSON.parse(fs.readFileSync(fresh.filePath, 'utf8'));
  delete legacy.settings.uiTheme;
  const legacyBytes = JSON.stringify(legacy);
  fs.writeFileSync(fresh.filePath, legacyBytes);

  const reopened = open();
  const settings = reopened.getSettings();
  assert.equal(settings.uiTheme, 'graphite-teal');
  assert.equal(settings.theme, 'light');
  assert.equal(settings.terminalColorScheme, 'securecrt');
  assert.equal(settings.fontSize, 17);
  assert.deepEqual(reopened.listSessions(), [saved]);
  assert.equal(fs.readFileSync(fresh.filePath, 'utf8'), legacyBytes, 'loading does not rewrite a legacy document');
});

test('all UI themes round-trip independently of the terminal and legacy light/dark options', t => {
  const { open } = fixture(t);
  const store = open();
  const legacy = store.saveSettings({ theme: 'light', terminalColorScheme: 'classic', fontSize: 20, terminalTransparency: 10 });
  assert.deepEqual(UI_THEMES, ['graphite-teal', 'cobalt', 'amber', 'ice', 'sage', 'plum', 'neon']);
  for (const uiTheme of [...UI_THEMES.slice(1), DEFAULT_UI_THEME]) {
    assert.deepEqual(store.saveSettings({ uiTheme }), { ...legacy, uiTheme });
    assert.deepEqual(open().getSettings(), { ...legacy, uiTheme });
  }
});

test('unrelated and legacy partial saves preserve the chosen UI theme', t => {
  const { open } = fixture(t);
  const store = open();
  store.saveSettings({ uiTheme: 'amber' });
  store.saveSettings({ layout: { sidebarWidth: 301 } });
  store.saveSettings({ theme: 'light', uiTheme: undefined });
  const current = open().getSettings();
  assert.equal(current.uiTheme, 'amber');
  assert.equal(current.layout.sidebarWidth, 301);
  assert.equal(current.theme, 'light');
});

test('an unsupported, malformed or future ID safely falls back rather than blocking settings', t => {
  const { open } = fixture(t);
  const store = open();
  const saved = store.saveSession(device);
  store.saveSettings({ quickUsername: 'local-user', uiTheme: 'ice' });
  const disk = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
  disk.settings.uiTheme = 'future-skin';
  const raw = JSON.stringify(disk);
  fs.writeFileSync(store.filePath, raw);

  const reopened = open();
  assert.equal(reopened.getSettings().uiTheme, DEFAULT_UI_THEME);
  assert.equal(reopened.getSettings().quickUsername, 'local-user');
  assert.deepEqual(reopened.listSessions(), [saved]);
  assert.equal(fs.readFileSync(reopened.filePath, 'utf8'), raw);

  for (const malformed of [null, 2, true, '', 'future-skin', 'Cobalt', ' cobalt ', '../cobalt.css', '__proto__', ['amber'], { id: 'ice' }]) {
    assert.equal(normalizeUiTheme(malformed), DEFAULT_UI_THEME);
    reopened.saveSettings({ uiTheme: 'ice' });
    assert.equal(reopened.saveSettings({ uiTheme: malformed }).uiTheme, DEFAULT_UI_THEME);
  }
});

test('UI theme stays in the local profile rather than sessions, credentials, exports or import data', t => {
  const primary = fixture(t).open();
  const secondary = fixture(t).open();
  const account = primary.saveCredential({ name: 'Sample account', username: 'test' });
  primary.saveSession({ ...device, credentialId: account.id });
  const bindings = { '67b796ce-ab80-426f-8de1-a974cf0b25a2': account.id };
  primary.saveSettings({ sharedCredentialBindings: bindings });
  const diskBefore = JSON.parse(fs.readFileSync(primary.filePath, 'utf8'));
  primary.saveSettings({ uiTheme: 'cobalt' });
  const diskAfter = JSON.parse(fs.readFileSync(primary.filePath, 'utf8'));
  assert.deepEqual(diskAfter, { ...diskBefore, settings: { ...diskBefore.settings, uiTheme: 'cobalt' } });
  assert.equal(secondary.getSettings().uiTheme, DEFAULT_UI_THEME);
  secondary.saveSettings({ uiTheme: 'ice' });
  assert.equal(primary.getSettings().uiTheme, 'cobalt');
  assert.deepEqual(primary.getSettings().sharedCredentialBindings, bindings);

  const exported = primary.exportData();
  assert.equal(Object.hasOwn(exported, 'settings'), false);
  assert.equal(Object.hasOwn(exported.sessions[0], 'uiTheme'), false);
  secondary.importData({ ...exported, settings: { uiTheme: 'amber' } });
  assert.equal(secondary.getSettings().uiTheme, 'ice');
});

test('failing the atomic settings write leaves the previous theme on disk and in memory', t => {
  const { open, root } = fixture(t);
  const store = open();
  store.saveSession(device);
  store.saveSettings({ uiTheme: 'amber' });
  const before = fs.readFileSync(store.filePath);
  const originalRename = fs.renameSync;
  const failingRename = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination !== store.filePath) return originalRename(source, destination);
    throw Object.assign(new Error('simulated write failure'), { code: 'EIO' });
  });
  assert.throws(() => store.saveSettings({ uiTheme: 'ice' }), { code: 'EIO' });
  assert.deepEqual(fs.readFileSync(store.filePath), before);
  assert.equal(store.getSettings().uiTheme, 'amber');
  assert.equal(open().getSettings().uiTheme, 'amber');
  assert.deepEqual(fs.readdirSync(root), ['session-store.json']);
  failingRename.mock.restore();
  assert.equal(store.saveSettings({ uiTheme: 'ice' }).uiTheme, 'ice');
  assert.equal(open().getSettings().uiTheme, 'ice');
});

test('a stale profile cannot overwrite a newer UI theme or settings revision', t => {
  const { open } = fixture(t);
  const first = open();
  first.saveSettings({ uiTheme: 'cobalt' });
  const stale = open();
  first.saveSettings({ uiTheme: 'ice', fontSize: 18 });
  const newest = fs.readFileSync(first.filePath);
  assert.throws(() => stale.saveSettings({ uiTheme: 'amber' }), { code: 'ERR_STORE_CHANGED' });
  assert.equal(stale.getSettings().uiTheme, 'cobalt');
  assert.equal(open().getSettings().uiTheme, 'ice');
  assert.deepEqual(fs.readFileSync(first.filePath), newest);
});
