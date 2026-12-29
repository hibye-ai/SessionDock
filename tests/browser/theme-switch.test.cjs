'use strict';

// Real product renderer and xterm, real temporary SessionStore, fixture IPC.
// No Electron/Windows claims, no remote device connections, no SSH/Telnet sockets.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const { SessionStore } = require('../../src/lib/session-store.cjs');
const fixture = require('./theme-switch-fixture.cjs');
const { terminalTheme } = require('../../src/renderer/terminal-colors.cjs');

const renderer = path.resolve(__dirname, '../../src/renderer');
const version = require('../../package.json').version;
const original = process.env.SD_BASELINE_RENDERER;
const DEFAULT = 'graphite-teal';
const VARIANTS = ['cobalt', 'amber', 'ice', 'sage', 'plum', 'neon'];
const THEMES = [DEFAULT, ...VARIANTS];
const THEME_NAMES = ['Graphite Teal', 'Cobalt', 'Amber', 'Ice', 'Sage Dusk', 'Plum Night','Neon'];
const RADIO = '#settings-ui-theme input[type=radio][name=uiTheme]';
const CARD = '#settings-ui-theme .ui-theme-card';
const BRIGHTNESS = '#settings-ui-brightness input[type=radio][name=theme]';
const SHELL = ['.titlebar', '.menubar', '#connection-bar', '.sidebar', '.sidebar-header',
  '#session-list', '#tabbar', '#terminal-workspace', '#command-bar', '.statusbar'];
const connections = ['CORE-SW-01', 'EDGE-RTR-01', 'FW-HA-01', 'LEAF-01'];
const currentTheme = p => p.locator('body').getAttribute('data-ui-theme');
const savedState = (dir) => new SessionStore(dir).getSettings();
const digest = b => createHash('sha256').update(b).digest('hex');
let browser;

before(async () => {
  const args = ['--disable-gpu', '--disable-webgl', '--disable-dev-shm-usage',
    '--disable-background-networking', '--font-render-hinting=none', '--disable-lcd-text'];
  const executablePath = process.env.SD_CHROMIUM;
  browser = await chromium.launch({ headless: true, args, ...(executablePath ? { executablePath } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t, { width = 1600, height = 960, start = {}, from = renderer, override } = {}) {
  assert.ok(fs.existsSync(path.join(from, 'bundle.js')), 'Run npm run build:renderer before browser tests.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-ui-switch-test-'));
  const store = new SessionStore(dir);
  const initial = store.saveSettings({
    updateCheckOnStartup: false, focusNewTab: true, fontFamily: 'Liberation Mono',
    fontSize: 15, lineHeight: 1.15, ...start,
  });
  const p = await browser.newPage({
    viewport: { width, height }, deviceScaleFactor: 1, locale: 'ko-KR',
    timezoneId: 'Asia/Seoul', serviceWorkers: 'block', colorScheme: 'dark',
  });
  const failures = [], saves = [], media = [];
  let nextFailure, saveGate;
  t.after(async () => {
    await p.close();
    fs.rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(failures, [], 'renderer error or attempted outbound request');
  });
  p.setDefaultTimeout(6000);
  p.on('pageerror', e => failures.push(e.message));
  p.on('request', request => {
    if (['image', 'media'].includes(request.resourceType())) {
      const url = new URL(request.url());
      media.push(url.protocol === 'file:' ? path.basename(url.pathname) : url.protocol);
    }
  });
  await p.routeWebSocket(/^wss?:/i, socket => {
    failures.push(socket.url());
    socket.close();
  });
  await p.route(/^https?:/i, async route => {
    failures.push(route.request().url());
    await route.abort();
  });

  await p.exposeFunction('fixtureReadSettings', () => {
    const read = savedState(dir);
    if (override === 'missing') delete read.uiTheme;
    else if (override === 'invalid') read.uiTheme = 'unknown-fixture-value';
    return read;
  });
  await p.exposeFunction('fixtureWriteSettings', async values => {
    saves.push(structuredClone(values));
    if (saveGate) {
      const gate = saveGate; saveGate = undefined;
      gate.arrive(); await gate.wait;
    }
    if (nextFailure) {
      const message = nextFailure; nextFailure = undefined;
      throw new Error(message);
    }
    return store.saveSettings(values);
  });
  await p.exposeFunction('fixtureWriteLayout', value => store.saveSettings({ layout: value }).layout);
  // Install the common comparison mock and our disk-backed settings bridge in
  // one init script; order of multiple Playwright init scripts is unspecified.
  const data = JSON.stringify({
    profiles: fixture.profiles, folders: fixture.folders, settings: initial, version,
  });
  await p.addInitScript(`(${fixture.init})(${data});
    const bootstrap = sessionDock.bootstrap;
    sessionDock.bootstrap = async () => ({ ...(await bootstrap()), settings: await fixtureReadSettings() });
    sessionDock.readLayout = async () => (await fixtureReadSettings()).layout;
    sessionDock.saveLayout = (value) => fixtureWriteLayout(value);
    sessionDock.saveSettings = (values) => fixtureWriteSettings(values);
    demoIPC.fitCalls = [];
    for (const name of ['resize', 'resizeMany']) {
      const resize = sessionDock[name];
      sessionDock[name] = (...args) => {
        demoIPC.fitCalls.push({ name, args });
        return resize(...args);
      };
    }
  `);
  await p.goto(pathToFileURL(path.join(from, 'index.html')).href);
  await ready(p);
  return {
    p, dir, saves, media, failNext: message => { nextFailure = message; },
    holdNext() {
      assert.equal(saveGate, undefined);
      let release, arrive;
      const entered = new Promise(resolve => { arrive = resolve; });
      const wait = new Promise(resolve => { release = resolve; });
      saveGate = { arrive, wait };
      return { entered, release };
    },
  };
}

async function steady(p) {
  await p.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}
async function ready(p) {
  await p.waitForSelector('body[data-ready=true]');
  await steady(p);
}
async function showAppearance(p) {
  await p.locator('#open-settings').click();
  await p.locator('[data-settings-page=appearance]').click();
  const control = p.locator('#settings-ui-theme');
  await control.waitFor({ state: 'visible' });
  return control;
}
const radio = (p, theme) => p.locator(RADIO + '[value="' + theme + '"]');
const card = (p, theme) => p.locator(CARD).filter({ has: p.locator('input[name=uiTheme][value="' + theme + '"]') });
const brightness = (p, mode) => p.locator(BRIGHTNESS + '[value="' + mode + '"]');
const currentBrightness = p => p.locator(BRIGHTNESS + ':checked').inputValue();
const stagedTheme = p => p.locator(RADIO + ':checked').inputValue();
const appliedCard = p => p.locator(CARD).filter({
  has: p.locator('[data-current=true]'),
}).or(p.locator(CARD + '[data-current=true]'));
async function expectTheme(p, theme) {
  await p.waitForFunction(({ attr, theme }) => document.body.getAttribute(attr) === theme,
    { attr: 'data-ui-theme', theme: theme === DEFAULT ? null : theme });
  assert.equal(await currentTheme(p), theme === DEFAULT ? null : theme);
  await steady(p);
}
async function choose(p, theme) {
  const actualBefore = await currentTheme(p);
  await card(p, theme).click();
  assert.ok(await radio(p, theme).isChecked(), 'click the full card to stage its theme');
  assert.equal(await stagedTheme(p), theme);
  assert.equal(await currentTheme(p), actualBefore, 'a staged design must not re-theme or resize live terminals');
  await steady(p);
}
async function apply(p, theme) {
  const wrong = await p.locator('#settings-form').evaluate(e =>
    [...e.elements].filter(i => i.willValidate && !i.validity.valid).map(i => [i.name, i.value, i.validationMessage]));
  assert.deepEqual(wrong, [], 'expected settings form to be valid');
  await p.locator('#settings-apply').click();
  try { await p.locator('#settings-dialog').waitFor({ state: 'hidden' }); }
  catch (e) { throw new Error(e.message + '; notice: ' + await p.locator('#settings-form-error').textContent(), { cause: e }); }
  await expectTheme(p, theme);
}
async function snapshot(p) {
  return p.evaluate(selectors => selectors.map(s => {
    const node = document.querySelector(s), st = getComputedStyle(node), r = node.getBoundingClientRect();
    return {
      s, box: [r.x, r.y, r.width, r.height], light: document.body.classList.contains('light'),
      background: st.backgroundColor, color: st.color, border: st.borderColor,
      accent: st.getPropertyValue('--accent').trim(), display: st.display, font: st.fontFamily,
    };
  }), SHELL);
}

async function classicGeometry(p) {
  assert.equal(await p.locator('.na-rail, .cb-rail, .ice-product, .amber-frame, [data-ice-shell]').count(), 0);
  assert.equal(await p.locator('#connection-bar > #open-settings').count(), 1);
  const boxes = await p.evaluate(selectors => Object.fromEntries(selectors.map(s => {
    const { x, y, width, height } = document.querySelector(s).getBoundingClientRect();
    return [s, { x, y, width, height }];
  })), [...SHELL, '.app-layout', '#filter-all', '#filter-favorite', '#filter-online', '.folder-heading', '.session-row']);
  const menu = boxes['.menubar'], bar = boxes['#connection-bar'];
  assert.equal(menu.y, boxes['.titlebar'].height);
  assert.equal(menu.y + menu.height, bar.y);
  assert.equal(bar.y + bar.height, boxes['.app-layout'].y);
  assert.equal(bar.x, 0);
  assert.equal(bar.width, boxes['.app-layout'].width);
  assert.equal(boxes['.sidebar'].x, 0);
  assert.equal(boxes['#tabbar'].height, 0, 'no tabs before connecting');
  const filters = ['filter-all', 'filter-favorite', 'filter-online'];
  assert.deepEqual(await p.locator('.filter-tabs > button').evaluateAll(nodes => nodes.map(node => node.id)), filters);
  for (const id of filters) assert.ok(boxes['#' + id].width > 0, id);
  assert.equal(boxes['.folder-heading'].height, 26);
  assert.equal(boxes['.session-row'].height, 27);
  return boxes;
}

test('Classic keeps the session heading, folder controls and saved information shortcut functional', async t => {
  const { p } = await open(t, { start: { uiTheme: 'neon', shortcuts: { about: ['Ctrl+Shift+F8'] } } });
  assert.equal(await p.locator('#sidebar-title').evaluate(e => e.closest('button')), null);
  assert.equal(await p.locator('#app-version').textContent(), version);
  await p.keyboard.press('Control+Shift+F8');
  await p.waitForSelector('#message-dialog[open]');
  assert.ok((await p.locator('#message-body').innerText()).includes('SessionDock ' + version));
  await p.click('#message-ok');

  await p.locator('#session-list .session-name').first().click();
  await p.click('#tree-edit');
  await p.click('#session-form #edit-folder');
  await p.waitForSelector('#folder-choice[open] #folder-choices [role=treeitem]');
  await p.keyboard.press('Escape');
  await p.keyboard.press('Escape');
  await p.waitForSelector('#session-dialog', { state: 'hidden' });
  await p.locator('.menu-popup [data-command="new-snippet"]').evaluate(e => e.click());
  await p.fill('#snippet-form [name=folder]', 'commands/dev');
  assert.equal(await p.locator('#snippet-form').evaluate(f => new FormData(f).get('folder')), 'commands/dev');
  const ids = await p.locator('[id]').evaluateAll(nodes => nodes.map(n => n.id));
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
});

test('missing, invalid and saved Neon settings open Classic without rewriting settings', async t => {
  const fresh = await open(t, { override: 'missing' });
  const baseline = await classicGeometry(fresh.p);
  for (const override of ['invalid', undefined]) {
    const saved = await open(t, { start: { uiTheme: 'neon' }, override });
    await expectTheme(saved.p, override ? DEFAULT : 'neon');
    assert.deepEqual(await classicGeometry(saved.p), baseline);
    assert.equal(saved.saves.length, 0);
    assert.equal(savedState(saved.dir).uiTheme, 'neon');
  }
});

test('unconfigured and saved Graphite retain the original chrome with stored sessions', { skip: !original && 'set SD_BASELINE_RENDERER to the built original renderer' }, async t => {
  const before = await open(t, { from: original, override: 'missing' });
  const after = await open(t, { override: 'missing' });

  await expectTheme(after.p, DEFAULT);

  for (const p of [before.p, after.p]) {
    await p.mouse.move(1599, 0);
    await p.evaluate(() => document.activeElement?.blur());
    await steady(p);
  }
  assert.deepEqual(await snapshot(after.p), await snapshot(before.p), 'original shell geometry/computed styles');
  // This release intentionally adds a first-run CTA in the empty terminal;
  // compare the stable shell and top strip, excluding that in-workspace block.
  const clip = { x: 0, y: 0, width: 1600, height: 96 };
  assert.equal(digest(await after.p.screenshot({ clip, animations: 'disabled', caret: 'hide' })),
    digest(await before.p.screenshot({ clip, animations: 'disabled', caret: 'hide' })), 'original top chrome PNG pixels');
  assert.equal(await after.p.locator('#empty-create-session').isVisible(), false, 'stored sessions do not get the first-run action');
  assert.deepEqual([...after.media].sort(), [...before.media].sort(), 'no additional media on initial load');
  await showAppearance(after.p);
  assert.equal(await stagedTheme(after.p), DEFAULT);
  await after.p.keyboard.press('Escape');
  await after.p.locator('#settings-dialog').waitFor({ state: 'hidden' });
  assert.equal(after.saves.length, 0, 'opening/closing settings must not write');
});

test('each design previews without persisting, then escapes, cancels, and closes back to Graphite', async t => {
  const { p, dir, saves } = await open(t);
  await expectTheme(p, DEFAULT);
  const base = await snapshot(p);
  for (const [i, theme] of VARIANTS.entries()) {
    await showAppearance(p);
    assert.equal(await stagedTheme(p), DEFAULT);
    await choose(p, theme);
    assert.equal(await appliedCard(p).locator('input[name=uiTheme]').inputValue(), DEFAULT, 'current badge reflects applied setting');
    const terminal = indexes => indexes.filter(v => v.s === '#terminal-workspace').map(v => v.box);
    assert.deepEqual(terminal(await snapshot(p)), terminal(base), 'preview leaves workspace dimensions unchanged');
    assert.equal(savedState(dir).uiTheme, DEFAULT);
    assert.equal(saves.length, 0);
    if (i === 0) await p.keyboard.press('Escape');
    else if (i === 1) await p.locator('#settings-cancel').press('Enter');
    else await p.locator('#settings-dialog .modal-header .modal-close').click();
    await p.locator('#settings-dialog').waitFor({ state: 'hidden' });
    await expectTheme(p, DEFAULT);
    assert.deepEqual(await snapshot(p), base, 'closing preview restores all shell styles and positions');
  }
});

test('all seven comparison cards show different lightweight diagrams, support keyboard arrows and scroll naturally in narrow settings', async t => {
  const { p, dir, saves, media } = await open(t);
  const initialMedia = [...media];
  await showAppearance(p);
  assert.equal(await p.locator(CARD).count(), THEMES.length);
  assert.equal(await p.locator(RADIO).count(), THEMES.length);
  assert.equal(await appliedCard(p).count(), 1);
  assert.equal(await appliedCard(p).locator('input[name=uiTheme]').inputValue(), DEFAULT);
  for (const [i, theme] of THEMES.entries()) {
    const control = p.getByRole('radio', { name: new RegExp(THEME_NAMES[i], 'i') });
    assert.equal(await control.count(), 1, THEME_NAMES[i] + ' has an accessible radio name');
    assert.equal(await control.getAttribute('value'), theme);
    assert.ok(await card(p, theme).locator('.ui-theme-preview[data-preview-theme="' + theme + '"]').isVisible());
    const label = await card(p, theme).innerText();
    assert.ok(label.includes(THEME_NAMES[i]), THEME_NAMES[i] + ' text on the card');
    assert.equal(await card(p, theme).locator('.field-hint, [id^="ui-theme-detail-"]').count(), 0, THEME_NAMES[i] + ' is label-only');
    assert.equal(await control.getAttribute('aria-describedby'), null);
  }
  const colors = await p.locator(CARD + ' .ui-theme-preview').evaluateAll(minis => minis.map(e =>
    [e, ...e.querySelectorAll('*')].map(n => getComputedStyle(n).backgroundColor + '/' + getComputedStyle(n).color).join(' ')));
  assert.equal(new Set(colors).size, THEMES.length, 'seven simultaneous miniature renderings differ visually');
  const diagrams = await p.locator(CARD + ' .ui-theme-preview').evaluateAll(minis => minis.map(e => {
    const props = ['backgroundImage', 'maskImage', 'listStyleImage', 'content'];
    return {
      text: e.textContent.trim(),
      hidden: e.getAttribute('aria-hidden'),
      containsUrl: [e, ...e.children].some(n => ['', '::before', '::after'].some(pseudo =>
        props.some(prop => getComputedStyle(n, pseudo || null)[prop]?.includes('url(')))),
      parts: [...e.querySelectorAll('*')].map(n => n.tagName + '.' + n.className),
    };
  }));
  for (const [i, diagram] of diagrams.entries()) {
    assert.deepEqual(diagram, {
      text: '', hidden: 'true', containsUrl: false,
      parts: ['I.ui-preview-tools', 'I.ui-preview-sidebar', 'I.ui-preview-terminal', 'I.ui-preview-input'],
    }, THEME_NAMES[i] + ' uses four noninteractive inline CSS blocks, no image or fake labels');
  }

  await radio(p, DEFAULT).focus();
  for (const [key, theme] of [
    ['ArrowRight', 'cobalt'], ['ArrowRight', 'amber'], ['ArrowDown', 'ice'], ['ArrowRight', 'sage'],
    ['ArrowRight', 'plum'], ['ArrowRight', 'neon'], ['ArrowRight', DEFAULT], ['ArrowLeft', 'neon'],
  ]) {
    await p.keyboard.press(key);
    assert.equal(await stagedTheme(p), theme, key + ' picks ' + theme);
    assert.ok(await radio(p, theme).evaluate(e => e === document.activeElement && e.matches(':focus-visible')));
    assert.ok(await card(p, theme).evaluate(e => getComputedStyle(e).outlineStyle !== 'none'), 'keyboard focus ring is visible');
  }
  assert.ok(await p.locator('#settings-footer-note').evaluate(e => e.classList.contains('dirty')), 'a radio-only change marks settings dirty');
  assert.equal(await appliedCard(p).locator('input[name=uiTheme]').inputValue(), DEFAULT);
  await choose(p, DEFAULT);
  assert.ok(await p.locator('#settings-footer-note').evaluate(e => !e.classList.contains('dirty')), 'choosing the original card resets dirty state');

  const layouts = new Set();
  for (const [width, height] of [[1600,960], [1280,720], [960,640], [720,580], [580,520], [500,480], [500,640], [412,640], [320,640]]) {
    await p.setViewportSize({ width, height });
    await steady(p);
    const geometry = await p.locator(CARD).evaluateAll(cards => {
      const wrapper = cards[0].parentElement;
      const st = getComputedStyle(wrapper), pad = parseFloat(st.paddingLeft) + parseFloat(st.paddingRight);
      const x = cards.map(n => Math.round(n.getBoundingClientRect().left));
      const y = cards.map(n => Math.round(n.getBoundingClientRect().top));
      const modalBody = document.querySelector('#settings-dialog .session-options-body'), view = modalBody.getBoundingClientRect();
      return {
        width: wrapper.clientWidth - pad,
        columns: new Set(x).size,
        verticalOverflow: modalBody.scrollHeight - modalBody.clientHeight,
        rows: new Set(y).size,
        horizontalOverflow: Math.max(wrapper.scrollWidth - wrapper.clientWidth, modalBody.scrollWidth - modalBody.clientWidth),
        clipped: cards.flatMap(card => {
          const mini = card.querySelector('.ui-theme-preview');
          const parent = card.getBoundingClientRect(), inner = mini.getBoundingClientRect();
          return parent.left >= view.left - 1 && parent.right <= view.right + 1 &&
            inner.width > 0 && inner.height > 0 && inner.left >= parent.left - 1 && inner.right <= parent.right + 1
            ? [] : [card.querySelector('input').value];
        }),
      };
    });
    const cols = geometry.width > 554 ? 3 : geometry.width > 390 || (height <= 560 && geometry.width >= 256) ? 2 : 1;
    layouts.add(geometry.columns);
    assert.equal(geometry.columns, cols, `${width}×${height} (grid content ${geometry.width}px)`);
    assert.equal(geometry.rows, Math.ceil(THEMES.length / cols), `${width}×${height}`);
    assert.ok(geometry.horizontalOverflow <= 1, `${width}×${height} overflow ${geometry.horizontalOverflow}px`);
    assert.deepEqual(geometry.clipped, [], `${width}×${height} card / miniature clipping`);
    if (cols === 1) assert.ok(geometry.verticalOverflow > 0, 'stacked cards use one vertical scroll area');
  }
  assert.deepEqual([...layouts].sort(), [1, 2, 3], 'all three comparison layouts exercised');
  await choose(p, 'neon'); // last card remains reachable even in the narrow scroller
  const lastCardView = await card(p, 'neon').evaluate(e => {
    const scroll = e.closest('.session-options-body'), radio = e.querySelector('input');
    const view = scroll.getBoundingClientRect(), button = radio.getBoundingClientRect();
    return { top: scroll.scrollTop, inView: button.bottom <= view.bottom && button.top >= view.top };
  });
  assert.ok(lastCardView.top > 0 && lastCardView.inView, 'last radio scrolls inside the modal');
  assert.equal(await stagedTheme(p), 'neon');
  assert.equal(await currentTheme(p), null);
  assert.equal(savedState(dir).uiTheme, DEFAULT);
  assert.equal(saves.length, 0);
  assert.deepEqual(media, initialMedia, 'opening, scrolling and selecting cards requests no image or media');
});

test('all fourteen UI combinations save independently and reappear on reload', async t => {
  const { p, dir, saves } = await open(t, { start: { theme: 'light', terminalColorScheme: 'securecrt' } });
  const layout = await classicGeometry(p);
  const palettes = new Set();
  let count = 0;
  for (const mode of ['light', 'dark']) for (const theme of [...VARIANTS, DEFAULT]) {
    await showAppearance(p);
    const savedThemeBefore = await stagedTheme(p);
    const liveBefore = await p.locator('body').evaluate(e => e.classList.contains('light'));
    await brightness(p, mode).check();
    assert.equal(await stagedTheme(p), savedThemeBefore, 'brightness does not pick a color');
    assert.equal(await p.locator('body').evaluate(e => e.classList.contains('light')), liveBefore);
    await choose(p, theme);
    assert.equal(await currentBrightness(p), mode, 'choosing a color does not reset brightness');
    await apply(p, theme);
    assert.equal(saves.length, ++count);
    assert.equal(saves.at(-1).uiTheme, theme);
    const disk = savedState(dir);
    assert.equal(disk.uiTheme, theme);
    assert.equal(disk.theme, mode);
    assert.equal(disk.terminalColorScheme, 'securecrt');
    assert.equal(await p.locator('body').getAttribute('data-ui-default-terminal'), null);
    assert.equal(await p.locator('#terminal-workspace').evaluate(e => getComputedStyle(e).backgroundColor),
      mode === 'light' ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)', 'explicit opaque SecureCRT surface is not tinted by the UI');
    assert.deepEqual(await classicGeometry(p), layout, theme + ' / ' + mode);
    const applied = await snapshot(p);
    palettes.add(JSON.stringify(applied.map(v => [v.background, v.color, v.accent])));
    assert.ok(applied.every(v => v.light === (mode === 'light')));

    await p.reload();
    await ready(p);
    await expectTheme(p, theme);
    assert.deepEqual(await classicGeometry(p), layout, 'Classic after restart');
    assert.deepEqual(await snapshot(p), applied, 'bootstrap reapplies both saved settings');
    await showAppearance(p);
    assert.equal(await stagedTheme(p), theme);
    assert.equal(await currentBrightness(p), mode);
    assert.equal(await appliedCard(p).locator('input[name=uiTheme]').inputValue(), theme);
    await p.locator('#settings-cancel').click();
    await p.locator('#settings-dialog').waitFor({ state: 'hidden' });
  }
  assert.equal(palettes.size, THEMES.length*2, 'distinct live color combinations, not just preview cards');
});

test('save failure leaves the settings form inspectable and restores the applied theme; invalid bootstrap falls back', async t => {
  const { p, dir, saves, failNext } = await open(t, { start: { uiTheme: 'cobalt' } });
  await expectTheme(p, 'cobalt');
  await showAppearance(p);
  await p.locator('[data-settings-page=general]').click();
  const username = p.locator('#settings-form [name=quickUsername]');
  await username.fill('fixture-user');
  await p.locator('[data-settings-page=appearance]').click();
  await choose(p, 'plum');
  failNext('Fixture save failed');
  const wrong = await p.locator('#settings-form').evaluate(e =>
    [...e.elements].filter(i => i.willValidate && !i.validity.valid).map(i => [i.name, i.value, i.validationMessage]));
  assert.deepEqual(wrong, [], 'expected settings form to be valid');
  await p.locator('#settings-apply').click();
  await p.waitForFunction(() => document.querySelector('#settings-form-error')?.textContent.includes('Fixture save failed'));
  await expectTheme(p, 'cobalt');
  assert.ok(await p.locator('#settings-dialog').isVisible(), 'keep settings open so the failure is visible');
  assert.ok(await p.locator('#settings-apply').isEnabled());
  assert.equal(saves.length, 1);
  assert.equal(savedState(dir).uiTheme, 'cobalt');
  assert.notEqual(savedState(dir).quickUsername, 'fixture-user');
  assert.equal(await stagedTheme(p), 'plum');
  assert.equal(await username.inputValue(), 'fixture-user');
  await apply(p, 'plum');
  assert.equal(saves.length, 2, 'explicit retry writes once');
  assert.equal(savedState(dir).quickUsername, 'fixture-user');
  await p.reload();
  await ready(p);
  await expectTheme(p, 'plum');

  const stale = await open(t, { start: { uiTheme: 'ice' }, override: 'invalid' });
  await expectTheme(stale.p, DEFAULT);
  await showAppearance(stale.p);
  assert.equal(await stagedTheme(stale.p), DEFAULT);
  assert.equal(stale.saves.length, 0);
});

test('while saving, Escape or duplicate submit cannot commit again or dismiss settings', async t => {
  const { p, dir, saves, holdNext } = await open(t);
  await showAppearance(p);
  await choose(p, 'amber');
  const gate = holdNext();
  let timeout;
  try {
    await p.locator('#settings-apply').press('Enter');
    await Promise.race([gate.entered, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('save did not start')), 4000);
    })]);
    assert.equal(await p.locator('#settings-apply').isDisabled(), true);
    for (const theme of THEMES) assert.ok(await radio(p, theme).isDisabled(), 'cannot change card during persistence');
    for (const mode of ['light','dark']) assert.ok(await brightness(p, mode).isDisabled(), 'cannot change brightness during persistence');
    for (const mode of ['dark', 'light']) assert.ok(await brightness(p, mode).isDisabled(), 'cannot change brightness during persistence');
    await p.keyboard.press('Escape');
    assert.ok(await p.locator('#settings-dialog').isVisible());
    assert.equal(await currentTheme(p), null);
    assert.equal(savedState(dir).uiTheme, DEFAULT);
    await p.locator('#settings-form').evaluate(form => form.requestSubmit());
    await steady(p);
    assert.equal(saves.length, 1);
  } finally { clearTimeout(timeout); gate.release(); }
  await p.locator('#settings-dialog').waitFor({ state: 'hidden' });
  await expectTheme(p, 'amber');
  assert.equal(saves.length, 1);
  assert.equal(savedState(dir).uiTheme, 'amber');
});

const tab = (p, name) => p.locator('#tabs .terminal-tab[data-connection-id="demo-' + name + '"]');
async function showSplit(p) {
  for (const name of connections) {
    const id = fixture.profiles.find(prof => prof.name === name).id;
    await p.locator(`#session-list .session-row[data-session-id="${id}"] .session-name`).dblclick();
    await tab(p, name).waitFor({ state: 'visible' });
    await p.waitForFunction(name => document.querySelector('.terminal-pane[data-connection-id="demo-' + name + '"]')?.dataset.status === 'connected', name);
  }
  await tab(p, connections[1]).click();
  await tab(p, connections[0]).click();
  const split = '.menu-popup [data-command=split-columns]';
  await p.locator('.menubar .menu').filter({ has: p.locator(split) }).locator('.menu-trigger').click();
  await p.locator(split).click();
  await p.locator('#tabs .split-tab-group[data-split-axis=columns]').waitFor();
  for (const name of connections.slice(0, 2)) {
    // Short markers survive xterm reflows at the narrowest width.
    await p.evaluate(({ name, data }) => demoIPC.send(name, data),
      { name, data: fixture.output(name, true) + '\r\n' + name + '-fixture-history\r\n' });
    await p.waitForFunction(name => sessionDockTest.text('demo-' + name).includes(name + '-fixture-history'), name);
  }
  await steady(p);
}

test('preview changes only its panel, preserving xterm selection, size and transport', async t => {
  const { p, saves } = await open(t);
  await showSplit(p);
  const paint = '.terminal-pane.active .xterm-selection > div';
  await p.evaluate(() => {
    const row = sessionDockTest.colors().lines.find(v => v.text.trim()).row;
    sessionDockTest.select(0, row, 8);
  });
  await p.locator(paint).first().waitFor({ state: 'visible' });
  await p.waitForTimeout(220); // let the previously requested fit settle
  const state = () => p.evaluate(paint => ({
    selection: [...document.querySelectorAll(paint)].map(e => e.getAttribute('style')),
    fits: demoIPC.fitCalls,
    options: sessionDockTest.options(),
    xterm: sessionDockTest.viewport(),
    opened: demoIPC.opened,
    writes: demoIPC.inputs,
  }), paint);
  const initial = await state();
  await showAppearance(p);
  for (const theme of [...VARIANTS, DEFAULT, 'amber']) await choose(p, theme);
  await brightness(p, 'light').check();
  assert.equal(await stagedTheme(p), 'amber');
  assert.equal(await appliedCard(p).count(), 0, 'a different brightness preview is not applied');
  await p.keyboard.press('Escape');
  await p.locator('#settings-dialog').waitFor({ state: 'hidden' });
  await expectTheme(p, DEFAULT);
  assert.deepEqual(await state(), initial, 'selection and transport do not change during preview');
  assert.equal(saves.length, 0);
});

function luminance(color) {
  const parts = color.startsWith('#') ? color.slice(1).match(/../g).map(part => parseInt(part, 16))
    : color.match(/\d+(?:\.\d+)?/g).map(Number);
  const [r, g, b] = parts.slice(0, 3).map(byte => {
    const v = byte / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

async function livePalette(p) {
  const view = p.getByRole('button', { name: '보기(V)', exact: true });
  await view.click();
  const menu = p.locator('.menu .menu-popup:visible');
  await menu.waitFor();
  const colors = await p.evaluate(() => {
    const background = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
    return {
      title: background('.titlebar'),
      menu: background('.menu .menu-popup:not(.hidden)'),
      sidebar: background('.sidebar'),
      terminal: background('#terminal-workspace'),
      foreground: sessionDockTest.colors().theme.foreground,
      light: document.body.classList.contains('light'),
    };
  });
  await view.click();
  return colors;
}

test('all fourteen live console and chrome variants contrast correctly at 960×640', async t => {
  const { p, dir, saves } = await open(t, {
    width: 960, height: 640,
    start: { theme: 'dark', terminalColorScheme: 'wind', terminalTransparency: 20 },
  });
  await showSplit(p);
  const active = await p.evaluate(() => sessionDockTest.activeId());
  const refs = await p.evaluateHandle(() => [...document.querySelectorAll('.terminal-pane')]
    .map(pane => [pane, pane.querySelector('.xterm')]));
  await p.locator('#open-settings').click();
  await p.locator('#settings-open-appearance').press('Enter');
  await p.locator('#settings-ui-brightness').waitFor();
  assert.ok(await brightness(p, 'dark').evaluate(e => e === document.activeElement), 'General shortcut focuses the saved brightness control');
  await p.keyboard.press('ArrowRight');
  assert.equal(await currentBrightness(p), 'light');
  assert.equal(await stagedTheme(p), DEFAULT);
  await p.keyboard.press('Escape');
  await p.locator('#settings-dialog').waitFor({ state: 'hidden' });
  assert.equal(savedState(dir).theme, 'dark', 'cancel does not write brightness');
  assert.equal(saves.length, 0);

  const ratio = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
  for (const mode of ['dark','light']) for (const theme of [...VARIANTS, DEFAULT]) {
    await showAppearance(p);
    const colorBefore = await stagedTheme(p);
    const appliedBefore = await snapshot(p);
    await brightness(p, mode).check();
    assert.equal(await stagedTheme(p), colorBefore, 'choosing brightness does not reset theme');
    await choose(p, theme);
    assert.equal(await currentBrightness(p), mode, 'choosing theme leaves brightness');
    const minis = await p.locator(CARD + ' .ui-theme-preview').evaluateAll(cards => cards.map(card => ({
      name: card.dataset.previewTheme,
      mode: card.dataset.previewBrightness,
      console: getComputedStyle(card.querySelector('.ui-preview-terminal')).backgroundColor,
      sidebar: getComputedStyle(card.querySelector('.ui-preview-sidebar')).backgroundColor,
    })));
    for (const mini of minis) {
      assert.equal(mini.mode, mode);
      const expected = terminalTheme({ uiTheme: mini.name, theme: mode }).background;
      const rgb = expected.slice(1).match(/../g).map(channel => parseInt(channel, 16));
      assert.equal(mini.console, 'rgb(' + rgb.join(', ') + ')', mini.name + ' preview uses the opaque Wind background');
      for (const role of ['console','sidebar']) {
        if (mode === 'light') assert.ok(luminance(mini[role]) >= 0.70, role + ' bright in every light preview');
        else assert.ok(luminance(mini[role]) <= 0.20, role + ' dark in every dark preview');
      }
    }
    assert.deepEqual(await snapshot(p), appliedBefore, 'the brightness and theme preview leave the live shell untouched');
    assert.deepEqual(await bounds(p, ['#settings-dialog', '#settings-ui-brightness', '#settings-apply', '#settings-cancel']),
      { errors: [], document: [0, 0] }, 'dialog and actions fit 960×640');
    assert.ok(await p.locator('#settings-dialog .session-options-body').evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    await apply(p, theme);
    const paint = await livePalette(p);
    assert.equal(paint.light, mode === 'light');
    assert.equal(paint.sidebar, minis.find(mini => mini.name === theme).sidebar, 'sidebar matches its preview');
    for (const role of ['menu','sidebar','terminal']) {
      if (mode === 'light') assert.ok(luminance(paint[role]) >= 0.62, theme + ' light ' + role + ' ' + paint[role]);
      else assert.ok(luminance(paint[role]) <= 0.22, theme + ' dark ' + role + ' ' + paint[role]);
    }
    assert.ok(ratio(paint.foreground, paint.terminal) >= 4.5, theme + ' actual terminal text meets contrast');
    const disk = savedState(dir);
    assert.equal(disk.uiTheme, theme);
    assert.equal(disk.theme, mode);
    assert.equal(disk.terminalColorScheme, 'wind');
    assert.equal(disk.fontSize, 15);
    assert.equal(disk.terminalTransparency, 20);
    t.diagnostic(theme + ' ' + mode + ': ' + JSON.stringify(paint));
  }
  assert.ok(await refs.evaluate(list => list.every(([pane, term]) =>
    pane.isConnected && pane.querySelector('.xterm') === term)), 'the same pane and xterm instances survive all switches');
  await refs.dispose();
  assert.equal(await p.evaluate(() => sessionDockTest.activeId()), active);
  assert.equal(await p.locator('#tabs .split-tab-group[data-split-axis=columns] .terminal-tab').count(), 2);
  assert.deepEqual(await p.evaluate(() => demoIPC.opened), connections, 'no session reconnects');
  assert.deepEqual(await p.evaluate(() => demoIPC.inputs), [], 'theme actions send no commands');
  for (const name of connections.slice(0,2)) {
    assert.ok(await p.evaluate(name => sessionDockTest.text('demo-' + name).includes(name + '-fixture-history'), name));
  }
});

async function bounds(p, selectors) {
  return p.evaluate(selectors => {
    const errors = [];
    for (const s of selectors) {
      const node = document.querySelector(s);
      const r = node?.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0 || getComputedStyle(node).visibility === 'hidden' ||
          r.x < -1 || r.y < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) errors.push(s);
    }
    return { errors, document: [document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight] };
  }, selectors);
}

test('theme transitions preserve live panes, histories and confirmed split recipients; controls fit 1600, 1280 and 960 widths', async t => {
  const { p, saves } = await open(t);
  await showSplit(p);
  const command = p.locator('#command-input'), target = p.locator('#command-target');
  await target.selectOption('split');
  await command.fill('show clock');
  const savedPanes = await p.evaluateHandle(ids => ids.map(name => {
    const pane = document.querySelector('.terminal-pane[data-connection-id="demo-' + name + '"]');
    return [pane, pane.querySelector('.xterm'), pane.querySelector('.terminal-mount')];
  }), connections);
  const initialOptions = await p.evaluate(() => sessionDockTest.options());
  const selectedId = await p.evaluate(() => sessionDockTest.activeId());
  for (const theme of [...VARIANTS, DEFAULT]) {
    await showAppearance(p);
    await choose(p, theme);
    await apply(p, theme);
    for (const [width, height] of [[1600, 960], [1280, 720], [960, 640]]) {
      assert.equal((await p.locator('#tabbar').boundingBox()).height, 32, 'compact Classic tabs');
      await p.setViewportSize({ width, height });
      await showAppearance(p);
      await choose(p, theme);
      await radio(p, theme).focus();
      await p.keyboard.press('Tab');
      assert.ok(await p.evaluate(() => document.querySelector('#settings-dialog').contains(document.activeElement)),
        'keyboard focus stays inside modal');
      assert.deepEqual(await bounds(p, ['#settings-dialog', '#settings-apply', '#settings-cancel']),
        { errors: [], document: [0, 0] }, `${theme} settings at ${width}×${height}`);
      const settingsOverflow = await p.locator('#settings-dialog .session-options-body').evaluate(e => e.scrollWidth - e.clientWidth);
      assert.ok(settingsOverflow <= 1, `${theme}: no horizontal settings overflow`);
      await p.keyboard.press('Escape');
      await p.locator('#settings-dialog').waitFor({ state: 'hidden' });
      await expectTheme(p, theme);
      assert.deepEqual(await bounds(p, [...SHELL, '#open-settings', '#send-command', '#command-input',
        '#command-target', '#command-target-label']), { errors: [], document: [0, 0] },
        `${theme} live main window at ${width}×${height}`);
    }
    assert.equal(await p.evaluate(() => sessionDockTest.activeId()), selectedId);
    const expectedOptions = {
      ...initialOptions,
      minimumContrastRatio: ['ice', 'sage'].includes(theme) ? 4.8 : initialOptions.minimumContrastRatio,
    };
    assert.deepEqual(await p.evaluate(() => sessionDockTest.options()), expectedOptions,
      'only the opaque default palette display contrast may change; font, cursor, and input settings stay intact');
    assert.deepEqual(await p.evaluate(() => demoIPC.opened), connections, 'does not reconnect');
    assert.deepEqual(await p.evaluate(() => demoIPC.inputs), [], 'switching sends no command');
    assert.ok(await savedPanes.evaluate(refs => refs.every(([pane, xterm, mount]) =>
      pane.isConnected && pane.querySelector('.xterm') === xterm && pane.querySelector('.terminal-mount') === mount)),
      'existing panes and xterm instances stay mounted');
    assert.equal(await p.locator('#tabs .split-tab-group[data-split-axis=columns] .terminal-tab').count(), 2);
    assert.equal(await target.inputValue(), 'split');
    assert.equal(await command.inputValue(), 'show clock');
    for (const name of connections.slice(0, 2)) {
      assert.ok(await p.evaluate(name => sessionDockTest.text('demo-' + name).includes(name + '-fixture-history'), name));
    }
  }
  assert.equal(saves.length, THEMES.length);
  assert.equal(await p.locator('.cb-rail,.ice-product,.amber-keys-heading').count(), 0, 'transient chrome was removed');
  await savedPanes.dispose();
  for (const accept of [false, true]) {
    await p.locator('#send-command').press('Enter');
    await p.locator('#message-dialog').waitFor({ state: 'visible' });
    assert.deepEqual((await p.locator('#message-body .recipient-name').allTextContents()).sort(), ['CORE-SW-01','EDGE-RTR-01']);
    assert.equal(await p.evaluate(() => demoIPC.inputs.length), 0, 'confirmation is still required');
    await p.locator(accept ? '#message-ok' : '#message-cancel').press('Enter');
    await p.locator('#message-dialog').waitFor({ state: 'hidden' });
  }
  await p.waitForFunction(() => demoIPC.inputs.length === 2);
  assert.deepEqual(await p.evaluate(() => demoIPC.inputs.sort((a, b) => a.id.localeCompare(b.id))),
    connections.slice(0, 2).map(name => ({ id: 'demo-' + name, s: 'show clock\r' })));
});

test('hidden DOM output reaches ACK without zero-width measurement and repaints Hangul on activation', async t => {
  const { p } = await open(t);
  for (const profile of fixture.profiles.slice(0, 2)) {
    await p.locator(`#session-list .session-row[data-session-id="${profile.id}"] .session-name`).dblclick();
    await tab(p, profile.name).waitFor();
  }
  const name = fixture.profiles[0].name;
  await tab(p, name).click();
  assert.equal((await p.evaluate(() => sessionDockTest.options())).scrollback, 1000);
  await tab(p, fixture.profiles[1].name).click();
  const pane = p.locator(`.terminal-pane[data-connection-id="demo-${name}"]`);
  await pane.waitFor({ state: 'hidden' });
  const count = await pane.evaluate((element, name) => {
    const probes = element.querySelectorAll('.xterm-width-cache-measure-container .xterm-char-measure-element');
    const read = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth').get;
    window.zeroWidths = 0;
    for (const probe of probes) Object.defineProperty(probe, 'offsetWidth', {
      get() {
        const width = read.call(this);
        if (!width) window.zeroWidths++;
        return width;
      }
    });
    sessionDock.acknowledgeOutput = (id, n) => { if (id === 'demo-' + name) window.lastAck = n; };
    for (let i = 0; i < 8; i++) demoIPC.send(name, (i === 0 ? '보관시작\r\n' : '') + 'router 장비 123\r\n'.repeat(256) + '한글완료\r\n');
    return probes.length;
  }, name);
  assert.ok(count);
  await p.waitForFunction(() => window.lastAck === 8);
  await steady(p);
  assert.equal(await p.evaluate(() => window.zeroWidths), 0);
  const history = await p.evaluate(name => sessionDockTest.text('demo-' + name, 3000), name);
  assert.ok(history.includes('보관시작'));
  assert.equal((history.match(/router 장비 123/g) || []).length, 2048);
  await tab(p, name).click();
  assert.equal((await p.evaluate(() => sessionDockTest.options())).scrollback, 2250);
  await pane.locator('.xterm-rows').filter({ hasText: '한글완료' }).waitFor();
});

test('Classic with the Neon palette keeps the address row between menus and workspace on resize and sidebar changes',async t=>{
  const {p}=await open(t,{start:{uiTheme:'neon'}});
  const address=p.locator('#connection-address');
  const longHost='core-'+('building-a.'.repeat(12))+'example.invalid';
  await address.fill(longHost);
  for(const [width,height] of [[1440,900],[1201,720],[1200,720],[961,640],[960,640],
    [800,540],[641,461],[640,360],[639,460],[512,360],[426,240]]){
    await p.setViewportSize({width,height});
    await steady(p);
    const box=async selector=>p.locator(selector).boundingBox();
    const bar=await box('#connection-bar'),menu=await box('.menubar'),layout=await box('.app-layout');
    assert.ok(menu.y+menu.height<=bar.y && bar.y+bar.height<=layout.y);
    const controls=await box('.window-controls');
    if(menu.y<controls.y+controls.height)assert.ok(controls.x-menu.x-menu.width>=48);
    for(const selector of ['#connection-protocol','#connection-address','#address-connect','#quick-options']){
      const r=await box(selector);
      assert.ok(r.height>=24 && r.x>=0 && r.x+r.width<=width,selector+' at '+width);
      await p.locator(selector).click({trial:true});
    }
    await p.keyboard.press('Alt+d');
    assert.equal(await address.inputValue(),longHost);
    assert.ok(await address.evaluate(e=>e===document.activeElement && e.selectionEnd===e.value.length));
    const before=await address.boundingBox();
    await p.evaluate(() => document.querySelector('.menubar [data-command="toggle-sidebar"]').click());
    await steady(p);
    assert.equal(await p.locator('body.sidebar-hidden').count(), 1);
    assert.deepEqual(await address.boundingBox(),before);
    await p.evaluate(() => document.querySelector('.menubar [data-command="toggle-sidebar"]').click());
  }
});
