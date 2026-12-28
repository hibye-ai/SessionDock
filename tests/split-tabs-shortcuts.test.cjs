'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ACTIONS, CONTEXTS, getAction } = require('../src/lib/shortcut-catalog.cjs');
const { createShortcutLabels, effectiveBindings, shortcutLabel } = require('../src/lib/shortcut-overrides.cjs');

const MASK = CONTEXTS.APP | CONTEXTS.TERMINAL;
const splitActions = [
  ['focus-pane-left', '왼쪽 분할 패인으로 이동', 'Ctrl+Alt+ArrowLeft'],
  ['focus-pane-right', '오른쪽 분할 패인으로 이동', 'Ctrl+Alt+ArrowRight'],
  ['focus-pane-up', '위쪽 분할 패인으로 이동', 'Ctrl+Alt+ArrowUp'],
  ['focus-pane-down', '아래쪽 분할 패인으로 이동', 'Ctrl+Alt+ArrowDown'],
  ['focus-next-pane', '다음 분할 패인으로 이동', 'Alt+KeyW then Alt+KeyW'],
  ['detach-pane', '현재 패인을 독립 탭으로 분리', 'Alt+KeyW then Alt+KeyO']
];

test('split navigation actions use the specified physical keys, order and contexts', () => {
  const start = ACTIONS.findIndex(action => action.id === 'split-off');
  assert.ok(start >= 0);
  assert.deepEqual(ACTIONS.slice(start + 1, start + 7).map(action => action.id), splitActions.map(row => row[0]));
  for (const [id, label, sequence] of splitActions) {
    assert.deepEqual(getAction(id), {
      id, label, group: '보기', contexts: MASK, repeat: false,
      defaults: [{ sequence, contexts: MASK }]
    });
  }
  assert.deepEqual(getAction('split-columns').defaults, [{ sequence: 'Alt+KeyW then Alt+KeyV', contexts: MASK }]);
  assert.deepEqual(getAction('split-rows').defaults, [{ sequence: 'Alt+KeyW then Alt+KeyH', contexts: MASK }]);
  assert.deepEqual(getAction('split-off').defaults, []);
});

test('all effective default shortcuts are unique in each context and prefixes remain reachable', () => {
  const bindings = effectiveBindings({});
  const masks = new Map();
  for (const { sequence, contexts, isDefault, actionId } of bindings) {
    const prior = masks.get(sequence) || 0;
    assert.equal(prior & contexts, 0, actionId + ' overlaps in ' + sequence);
    assert.equal(isDefault, true);
    masks.set(sequence, prior | contexts);
  }
  for (const { sequence, contexts } of bindings.filter(row => row.sequence.includes(' then '))) {
    const prefix = sequence.split(' then ')[0];
    assert.equal((masks.get(prefix) || 0) & contexts, 0, 'single stroke shadows ' + sequence);
  }
});

test('a user can disable the new actions in both label APIs without changing defaults', () => {
  const overrides = Object.fromEntries(splitActions.map(([id]) => [id, []]));
  const view = createShortcutLabels(overrides);
  const disabled = new Set(Object.keys(overrides));
  for (const id of disabled) {
    assert.equal(shortcutLabel(id, overrides), '미지정');
    assert.equal(view.labelForAction(id), '미지정');
  }
  assert.equal(effectiveBindings(overrides).some(row => disabled.has(row.actionId)), false);
  assert.equal(effectiveBindings({}).filter(row => disabled.has(row.actionId)).length, 6);
});

function loadKeys(t) {
  try { return require('../src/lib/shortcut-keys.cjs'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !/shortcut-keys\.cjs/.test(error.message)) throw error;
    t.skip('shortcut-keys.cjs is unavailable in the isolated workspace; run with the full checkout');
    return null;
  }
}

test('both label APIs format the real keyboard sequences; disabled overrides stay local', t => {
  const keys = loadKeys(t);
  if (!keys) return;
  const labels = createShortcutLabels({});
  for (const [id, , sequence] of splitActions) {
    assert.equal(keys.normalizeSequence(sequence), sequence);
    const formatted = keys.formatSequence(sequence);
    assert.ok(formatted);
    assert.equal(shortcutLabel(id), formatted);
    assert.equal(labels.labelForAction(id), formatted);
  }
  assert.equal(createShortcutLabels({ 'focus-pane-right': [] }).labelForAction('focus-pane-right'), '미지정');
  assert.notEqual(shortcutLabel('focus-pane-right'), '미지정');
});

test('resolver keeps new pane chords and existing split chords distinct across contexts', t => {
  if (!loadKeys(t)) return;
  const { createShortcutResolver } = require('../src/lib/shortcut-resolver.cjs');
  const resolver = createShortcutResolver(effectiveBindings({}), { now: () => 100 });
  t.after(() => resolver.dispose());
  const stroke = (code, { ctrl = false, alt = false, repeat = false } = {}) => ({
    type: 'keydown', code, key: code.startsWith('Key') ? code.at(-1).toLowerCase() : code,
    ctrlKey: ctrl, altKey: alt, shiftKey: false, metaKey: false, repeat,
    getModifierState: () => false
  });
  for (const [id, , sequence] of splitActions.slice(0, 4)) {
    const code = sequence.split('+').at(-1), press = stroke(code, { ctrl: true, alt: true });
    for (const context of [{}, { terminal: true }]) {
      assert.deepEqual(resolver.resolve(press, context), { action: id, consume: true, prefix: false });
    }
    assert.equal(resolver.resolve(press, { editable: true }).consume, false);
    assert.equal(resolver.resolve(press, { terminal: true, dialog: true }).action, null);
    assert.equal(resolver.resolve(stroke(code, { ctrl: true, alt: true, repeat: true }), { terminal: true }).action, null);
  }
  for (const [second, action] of [['KeyW', 'focus-next-pane'], ['KeyO', 'detach-pane'],
    ['KeyV', 'split-columns'], ['KeyH', 'split-rows']]) {
    const context = { terminal: true };
    assert.deepEqual(resolver.resolve(stroke('KeyW', { alt: true }), context), { action: null, consume: true, prefix: true });
    assert.deepEqual(resolver.resolve(stroke(second, { alt: true }), context), { action, consume: true, prefix: false });
  }
});

const operationsFile = path.join(__dirname, '..', 'src', 'renderer', 'operations-ui.js');
function loadSummary(t, source) {
  try { return require(operationsFile).workspaceLayoutSummary; }
  catch (error) {
    if (!['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(error.code) || !/password-visibility\.js/.test(error.message)) throw error;
    // The full module needs a separate UI helper. Run the actual pure function
    // from the allowed operations source, with no dependency or DOM stubs.
    t.diagnostic('password-visibility.js unavailable: testing the production summary function only');
    const start = source.indexOf('export function workspaceLayoutSummary(');
    const end = source.indexOf('\n}\n', start) + 2;
    assert.ok(start >= 0 && end > start, 'missing workspace summary function');
    const formatter = source.slice(start + 'export '.length, end);
    const { runInNewContext } = require('node:vm');
    return runInNewContext('(' + formatter + ')', {}, { filename: operationsFile, timeout: 500 });
  }
}

test('workspace details show counts for one or two split tabs and preserve legacy labels', t => {
  const source = fs.readFileSync(operationsFile, 'utf8');
  assert.match(source, /'operations-workspace-summary', workspaceLayoutSummary\(item\.workspace\)/);
  assert.match(source, /workspaceDetails\.append\(summary, targets\)/);
  const format = loadSummary(t, source);
  const descriptors = [
    [{ sessionIds: ['a', 'b', 'c', 'd'], splitGroups: [{}, {}] }, '탭 4개 · 분할 탭 2개'],
    [{ sessionIds: ['a', 'b', 'c'], splitGroups: [{}] }, '탭 3개 · 분할 탭 1개'],
    [{ sessionIds: ['a', 'b'], split: true }, '탭 2개 · 좌우 분할'],
    [{ sessionIds: ['a', 'b'], splitDirection: 'rows', split: true, splitGroups: [] }, '탭 2개 · 위아래 분할'],
    [{ sessionIds: ['a'] }, '탭 1개 · 일반 탭 보기'],
    [undefined, '탭 0개 · 일반 탭 보기']
  ];
  for (const [descriptor, expected] of descriptors) assert.equal(format(descriptor), expected);
});
