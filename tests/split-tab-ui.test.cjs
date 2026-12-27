'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { renderSplitTabBar, syncSplitTabSelection } = require('../src/renderer/split-tab-bar.js');
const { installTerminalDockUI } = require('../src/renderer/terminal-dock-ui.js');
const { dockIds } = require('../src/renderer/terminal-docking.cjs');

const TAB = 'application/x-sessiondock-tab';
const GROUP = 'application/x-sessiondock-split-group';
const SESSION = 'application/x-sessiondock-session';
const flush = () => new Promise(resolve => setImmediate(resolve));

function dom(t) {
  const frames = new Map(), observers = [];
  let nextFrame = 0, doc;
  class Node {
    constructor(tagName) {
      this.tagName = tagName; this.nodeType = 1; this.ownerDocument = doc;
      this.children = []; this.parentElement = null; this.attrs = new Map(); this.listeners = new Map();
      this.dataset = {}; this.textContent = ''; this.scrollLeft = 0;
      this.clientWidth = 1004; this.clientHeight = 500;
      this.style = { removeProperty: key => { delete this.style[key]; } };
      this.classes = new Set(); this.capture = new Set();
      this.classList = {
        add: (...values) => values.forEach(value => this.classes.add(value)),
        remove: (...values) => values.forEach(value => this.classes.delete(value)),
        contains: value => this.classes.has(value),
        toggle: (value, force = !this.classes.has(value)) => {
          if (force) this.classes.add(value); else this.classes.delete(value);
          return force;
        }
      };
    }
    get className() { return [...this.classes].join(' '); }
    set className(value) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
    get firstChild() { return this.children[0]; }
    append(...items) {
      for (const node of items) {
        if (node.tagName === '#fragment') { this.append(...node.children); continue; }
        node.remove(); node.parentElement = this; this.children.push(node);
      }
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(node => node !== this);
      this.parentElement = null;
    }
    replaceChildren(...items) {
      for (const child of [...this.children]) child.remove();
      this.append(...items);
    }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    matches(selector) {
      return selector.split(',').some(part => {
        part = part.trim();
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        if (part.startsWith('#')) return this.id === part.slice(1);
        return part === 'dialog[open]' ? this.tagName === 'dialog' && this.open : this.tagName === part;
      });
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    setAttribute(key, value) { this.attrs.set(key, String(value)); }
    getAttribute(key) { return this.attrs.get(key) ?? null; }
    addEventListener(type, callback) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(callback);
    }
    fire(type, fields = {}) {
      let stopped = false;
      const event = { type, target: this, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; }, ...fields };
      for (let node = event.target; node && !stopped; node = node.parentElement) {
        event.currentTarget = node;
        for (const callback of node.listeners.get(type) || []) callback(event);
      }
      return event;
    }
    getBoundingClientRect() {
      const { left = 0, top = 0, width = this.clientWidth, height = this.clientHeight } = this.rect || {};
      return { left, top, width, height, right: left + width, bottom: top + height };
    }
    focus(options) { doc.activeElement = this; this.focusOptions = options; }
    scrollIntoView(options) { this.scrollOptions = options; }
    setPointerCapture(id) { this.capture.add(id); }
    hasPointerCapture(id) { return this.capture.has(id); }
    releasePointerCapture(id) { this.capture.delete(id); }
  }
  doc = new Node('document');
  doc.createElement = name => new Node(name);
  doc.createDocumentFragment = () => new Node('#fragment');
  doc.getElementById = id => doc.querySelector('#' + id);
  const win = new Node('window');
  for (const [name, value] of Object.entries({
    document: doc, window: win,
    requestAnimationFrame: fn => { frames.set(++nextFrame, fn); return nextFrame; },
    cancelAnimationFrame: id => frames.delete(id),
    ResizeObserver: class { constructor(fn) { observers.push(fn); } observe() {} }
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]);
  }
  return { doc, frames, observers, tick() {
    const work = [...frames.values()]; frames.clear();
    for (const fn of work) fn(1);
  } };
}

function transfer(kind) {
  const data = new Map(kind ? [[kind, 'move']] : []);
  return { get types() { return [...data.keys()]; }, setData(key, value) { data.set(key, value); },
    getData(key) { return this.protectedPayload ? '' : data.get(key) || ''; } };
}

function stripHarness(t) {
  const { doc } = dom(t);
  const tabbarEl = doc.createElement('div'), tabsEl = doc.createElement('div');
  tabbarEl.className = 'tabbar hidden'; tabsEl.id = 'tabs';
  doc.append(tabbarEl); tabbarEl.append(tabsEl);
  const groups = [
    { id: 'solo', paneIds: ['a'], isSplit: false, activeId: 'a' },
    { id: 'pair', paneIds: ['b', 'c'], isSplit: true, axis: 'rows', activeId: 'c' }
  ];
  const connections = new Map([['a', { id: 'a', session: { name: '단독' } }],
    ['b', { id: 'b', name: '상단', status: 'connected' }], ['c', { id: 'c', name: '하단' }]]);
  const calls = [];
  let state;
  const options = { tabsEl, tabbarEl, groups, connections, activeId: 'c', activeGroupId: 'pair', emptyWorkspace: false,
    tabVisualState(c) { return { key: c.id === 'a' ? 'auth-waiting' : 'connected',
      label: c.id === 'a' ? '인증 대기' : '', commandSelected: c.id === 'b', automationRunning: c.id === 'c' }; },
    icon: name => '<svg data-test-icon="' + name + '"></svg>',
    onActivate: id => calls.push(['activate', id]),
    onToggleCommandSelect: (c, tab) => calls.push(['toggle', c.id, tab]),
    onClose: id => calls.push(['close', id]),
    onContextMenu: (_ev, c) => calls.push(['context', c.id]),
    onDragStart: (_ev, id, details) => { state = { id, ...details }; calls.push(['start', id, details]); },
    onDragEnd: () => { state = null; calls.push(['end']); },
    onDropOnTab: (...args) => calls.push(['tabDrop', ...args]),
    onDropOnGroup: (...args) => calls.push(['groupDrop', ...args]),
    onDropDetachToStrip: id => calls.push(['detach', id]),
    getDragState: () => state,
    onUpdateControls: () => calls.push(['controls'])
  };
  renderSplitTabBar(options);
  return { doc, tabsEl, tabbarEl, options, calls, setDrag(value) { state = value; },
    tab: id => tabsEl.querySelectorAll('.terminal-tab').find(item => item.dataset.connectionId === id) };
}

test('standalone tab stays a direct child; split tabs preserve status, selection, selectors and callbacks', t => {
  const { tabsEl, tabbarEl, calls, tab } = stripHarness(t);
  assert.equal(tabbarEl.classList.contains('hidden'), false);
  const group = tabsEl.querySelector('.split-tab-group');
  assert.equal(tab('a').parentElement, tabsEl);
  assert.equal(tab('a').getAttribute('role'), 'tab');
  assert.equal(tab('a').getAttribute('aria-label'), '단독');
  assert.equal(tab('a').classList.contains('auth-waiting'), true);
  assert.equal(tab('a').querySelector('.tab-state-label').textContent, '인증 대기');
  assert.equal(group.dataset.groupId, 'pair');
  assert.equal(group.dataset.splitAxis, 'rows');
  assert.equal(group.getAttribute('role'), 'group');
  assert.equal(group.getAttribute('aria-label'), '분할 탭 · 상단, 하단');
  assert.equal(group.classList.contains('active'), true);
  assert.match(group.querySelector('.split-tab-badge').innerHTML, /splitRows/);
  assert.equal(group.querySelector('.split-tab-badge').getAttribute('aria-label'), '분할 탭 · 상단, 하단');
  assert.equal(tab('b').dataset.groupId, 'pair');
  assert.equal(tab('b').getAttribute('aria-selected'), 'false');
  assert.equal(tab('c').getAttribute('aria-selected'), 'true');
  assert.equal(tab('b').tabIndex, -1);
  assert.equal(tab('c').tabIndex, 0);
  assert.equal(tab('b').classList.contains('in-split-group'), true);
  assert.equal(tab('b').classList.contains('command-selected'), true);
  assert.equal(tab('c').classList.contains('automation-running'), true);
  for (const selector of ['.tiny-dot', '.tab-group-mark', '.tab-label', '.tab-close']) assert.ok(tab('a').querySelector(selector));
  tab('b').fire('click');
  tab('b').fire('click', { ctrlKey: true });
  tab('c').fire('click', { metaKey: true });
  assert.equal(tab('b').fire('contextmenu').defaultPrevented, true);
  tab('b').querySelector('.tab-close').fire('click');
  assert.deepEqual(calls, [['controls'], ['activate', 'b'], ['toggle', 'b', tab('b')],
    ['toggle', 'c', tab('c')], ['context', 'b'], ['close', 'b']]);
});

test('tabbar drag hints and drop routing handle split segments, group edges and an empty strip', t => {
  const { tabsEl, calls, tab, setDrag } = stripHarness(t);
  const dataTransfer = transfer(TAB);
  tab('b').fire('dragstart', { dataTransfer });
  assert.deepEqual(calls.at(-1), ['start', 'b', { groupId: 'pair', fromSplit: true }]);
  const dragOver = tab('a').fire('dragover', { dataTransfer, clientX: 90 });
  assert.equal(dragOver.defaultPrevented, true);
  assert.equal(tab('a').dataset.dropSide, 'before');
  tab('a').fire('drop', { dataTransfer, clientX: 900 });
  assert.deepEqual(calls.at(-1), ['tabDrop', 'b', 'a', true]);
  assert.equal(tab('a').dataset.dropSide, undefined);
  setDrag('a');
  const group = tabsEl.querySelector('.split-tab-group');
  const badge = group.querySelector('.split-tab-badge');
  badge.fire('dragover', { dataTransfer, clientX: 900 });
  assert.equal(group.dataset.dropSide, 'after');
  badge.fire('drop', { dataTransfer, clientX: 900 });
  assert.deepEqual(calls.at(-1), ['groupDrop', 'a', 'pair', true]);
  assert.equal(tabsEl.fire('dragover', { dataTransfer }).defaultPrevented, false);
  setDrag('b'); // A header may expose just its ID; group membership is sufficient.
  assert.equal(tabsEl.fire('dragover', { dataTransfer }).defaultPrevented, true);
  assert.equal(tabsEl.classList.contains('detach-drop-target'), true);
  tabsEl.fire('drop', { dataTransfer });
  assert.equal(tabsEl.classList.contains('detach-drop-target'), false);
  assert.deepEqual(calls.at(-1), ['detach', 'b']);
  tab('b').fire('dragend', { dataTransfer });
  assert.deepEqual(calls.at(-1), ['end']);
});

test('split badge is a button, opens its group or last pane, and passes the group context', t => {
  const { tabsEl, options, calls } = stripHarness(t);
  const badgeFor = () => tabsEl.querySelector('.split-tab-badge');
  assert.equal(badgeFor().tagName, 'button');
  assert.equal(badgeFor().type, 'button');
  assert.equal(badgeFor().tabIndex, -1);
  assert.equal(badgeFor().draggable, true);
  assert.equal(badgeFor().title, '상하 분할 탭 (2개) · 클릭해 활성화 · 드래그해 순서 이동 · 우클릭 메뉴');
  assert.equal(badgeFor().getAttribute('aria-hidden'), null);
  assert.equal(badgeFor().fire('contextmenu').defaultPrevented, false);
  badgeFor().fire('click');
  assert.deepEqual(calls.at(-1), ['activate', 'c']);

  const emptyActive = { ...options.groups[1], activeId: null };
  renderSplitTabBar({ ...options, groups: [options.groups[0], emptyActive] });
  badgeFor().fire('click');
  assert.deepEqual(calls.at(-1), ['activate', 'b']);

  let menu;
  renderSplitTabBar({ ...options,
    onActivateGroup: id => calls.push(['activateGroup', id]),
    onGroupContextMenu: (event, group, badge) => { menu = { event, group, badge }; }
  });
  badgeFor().fire('click');
  assert.deepEqual(calls.at(-1), ['activateGroup', 'pair']);
  const event = badgeFor().fire('contextmenu');
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(menu, { event, group: options.groups[1], badge: badgeFor() });
});

test('split groups expose pane counts and directional badge titles for two, three, and four panes', t => {
  const { tabsEl, options, tab } = stripHarness(t);
  const group = () => tabsEl.querySelector('.split-tab-group');
  const badge = () => group().querySelector('.split-tab-badge');
  assert.equal(group().dataset.paneCount, '2');
  assert.equal(tab('a').dataset.paneCount, undefined);
  assert.match(badge().title, /^상하 분할 탭 \(2개\) · 클릭해 활성화/);

  options.connections.set('d', { id: 'd', name: '새 패인' });
  options.groups[1] = { ...options.groups[1], axis: 'columns', paneIds: ['b', 'c', 'd'] };
  renderSplitTabBar(options);
  assert.equal(group().dataset.paneCount, '3');
  assert.equal(group().dataset.splitAxis, 'columns');
  assert.equal(group().querySelectorAll('.terminal-tab').length, 3);
  assert.equal(badge().title, '좌우 분할 탭 (3개) · 클릭해 활성화 · 드래그해 순서 이동 · 우클릭 메뉴');

  options.connections.set('e', { id: 'e', name: '네 번째 패인' });
  options.groups[1] = { ...options.groups[1], paneIds: ['b', 'c', 'd', 'e'] };
  renderSplitTabBar(options);
  assert.equal(group().dataset.paneCount, '4');
  assert.match(badge().title, /^좌우 분할 탭 \(4개\)/);
});

test('badge drag reorders the entire group against a standalone tab, not panes or the empty strip', t => {
  const { tabsEl, options, calls, setDrag, tab } = stripHarness(t);
  renderSplitTabBar({ ...options,
    onGroupDragStart: (_event, id) => calls.push(['startGroup', id]),
    onReorderGroup: (...args) => calls.push(['reorderGroup', ...args]),
    onDragEnd: (_event, id) => calls.push(['endGroup', id])
  });
  const group = tabsEl.querySelector('.split-tab-group'), badge = group.querySelector('.split-tab-badge');
  const dataTransfer = transfer();
  badge.fire('dragstart', { dataTransfer });
  assert.equal(group.classList.contains('dragging'), true);
  assert.deepEqual(dataTransfer.types, [GROUP]);
  assert.equal(dataTransfer.getData(GROUP), 'pair');
  assert.equal(dataTransfer.effectAllowed, 'move');
  assert.deepEqual(calls.at(-1), ['startGroup', 'pair']);

  // Native dragover can read the MIME type but not the payload yet.
  dataTransfer.protectedPayload = true;
  assert.equal(tab('a').fire('dragover', { dataTransfer, clientX: 900 }).defaultPrevented, true);
  assert.equal(tab('a').dataset.dropSide, 'after');
  assert.equal(tab('b').fire('dragover', { dataTransfer, clientX: 900 }).defaultPrevented, false);
  assert.equal(group.dataset.dropSide, undefined);
  assert.equal(tab('a').dataset.dropSide, undefined);

  setDrag('c'); // A stale pane drag may not interpret a group MIME as a detach.
  assert.equal(tabsEl.fire('dragover', { dataTransfer }).defaultPrevented, false);
  assert.equal(tabsEl.fire('drop', { dataTransfer }).defaultPrevented, false);
  assert.equal(tabsEl.classList.contains('detach-drop-target'), false);

  dataTransfer.protectedPayload = false;
  assert.equal(tab('a').fire('drop', { dataTransfer, clientX: 900 }).defaultPrevented, true);
  assert.deepEqual(calls.at(-1), ['reorderGroup', 'pair', 'solo', true]);
  assert.equal(tab('a').dataset.dropSide, undefined);
  badge.fire('dragend', { dataTransfer });
  assert.equal(group.classList.contains('dragging'), false);
  assert.deepEqual(calls.at(-1), ['endGroup', 'pair']);
  assert.equal(calls.some(([type]) => ['start', 'detach', 'tabDrop', 'groupDrop'].includes(type)), false);
});

test('group MIME is handled by the group even over its child tab, via app state or drop data', t => {
  const { tabsEl, options, calls, tab } = stripHarness(t);
  options.groups.push({ id: 'other', paneIds: ['d', 'e'], isSplit: true, axis: 'columns', activeId: 'd' });
  options.connections.set('d', { id: 'd', name: '왼쪽' });
  options.connections.set('e', { id: 'e', name: '오른쪽' });
  let drag = null;
  renderSplitTabBar({ ...options,
    getGroupDragState: () => drag,
    onReorderGroup: (...args) => calls.push(['reorderGroup', ...args])
  });
  const [pair, other] = tabsEl.querySelectorAll('.split-tab-group');
  const dataTransfer = transfer();
  pair.querySelector('.split-tab-badge').fire('dragstart', { dataTransfer });
  assert.equal(tab('e').fire('dragover', { dataTransfer, clientX: 90 }).defaultPrevented, true);
  assert.equal(other.dataset.dropSide, 'before');
  assert.equal(tab('e').dataset.dropSide, undefined);
  tab('e').fire('drop', { dataTransfer, clientX: 90 });
  assert.deepEqual(calls.at(-1), ['reorderGroup', 'pair', 'other', false]);
  pair.querySelector('.split-tab-badge').fire('dragend', { dataTransfer });

  drag = { groupId: 'other' };
  const appTransfer = transfer(GROUP);
  appTransfer.protectedPayload = true;
  assert.equal(tab('a').fire('dragover', { dataTransfer: appTransfer, clientX: 900 }).defaultPrevented, true);
  tab('a').fire('drop', { dataTransfer: appTransfer, clientX: 900 });
  assert.deepEqual(calls.at(-1), ['reorderGroup', 'other', 'solo', true]);

  drag = null;
  const payload = transfer();
  payload.setData(GROUP, 'other');
  assert.equal(tab('a').fire('drop', { dataTransfer: payload, clientX: 90 }).defaultPrevented, true);
  assert.deepEqual(calls.at(-1), ['reorderGroup', 'other', 'solo', false]);
  payload.setData(GROUP, 'stale-group');
  assert.equal(tab('a').fire('drop', { dataTransfer: payload, clientX: 90 }).defaultPrevented, false);
  assert.equal(calls.filter(([type]) => type === 'reorderGroup').length, 3);
});

test('selection sync is immediate, and descriptor-driven rerender preserves focus and scroll', t => {
  const { doc, tabsEl, options, tab } = stripHarness(t);
  syncSplitTabSelection(tabsEl, { activeId: 'b', activeGroupId: 'pair' });
  assert.equal(tab('b').classList.contains('active'), true);
  assert.equal(tab('c').classList.contains('active'), false);
  assert.deepEqual(tab('b').scrollOptions, { block: 'nearest', inline: 'nearest' });
  syncSplitTabSelection(tabsEl, { activeId: 'b', activeGroupId: 'pair', emptyWorkspace: true });
  assert.equal(tab('b').tabIndex, -1);
  assert.equal(tabsEl.querySelector('.split-tab-group').classList.contains('active'), false);

  tab('c').focus();
  tabsEl.scrollLeft = 83;
  renderSplitTabBar(options);
  assert.equal(doc.activeElement, tab('c'));
  assert.deepEqual(doc.activeElement.focusOptions, { preventScroll: true });
  assert.equal(tabsEl.scrollLeft, 83);

  options.connections.set('d', { id: 'd', name: '재연결됨' });
  options.groups[1] = { ...options.groups[1], paneIds: ['b', 'd'], activeId: 'd' };
  renderSplitTabBar({ ...options, activeId: 'd' });
  assert.equal(doc.activeElement, tab('d'));
  assert.equal(tabsEl.scrollLeft, 83);

  const outside = doc.createElement('input'); doc.append(outside); outside.focus();
  renderSplitTabBar(options);
  assert.equal(doc.activeElement, outside);
});

function dockHarness(t, opts = {}) {
  const mock = dom(t), { doc } = mock;
  const root = doc.createElement('div'); root.id = 'terminal-panes'; doc.append(root);
  const connections = new Map();
  const add = (id, hidden = false) => {
    const pane = doc.createElement('div'); pane.className = hidden ? 'terminal-pane hidden' : 'terminal-pane';
    pane.dataset.connectionId = id; pane.rect = { left: 0, top: 0, width: 1004, height: 500 };
    root.append(pane); connections.set(id, { pane }); return pane;
  };
  const a = add('a'), b = add('b', true), c = add('c', true), x = add('foreign', true);
  const commits = [], opened = [], dragMeta = [];
  let tree = opts.tree || null, group = 'active', dragId = null, sessionDragId = null, fits = 0;
  const ctx = {
    tree: () => tree && (opts.cloneTree ? structuredClone(tree) : tree),
    activeGroupId: () => group,
    split: () => !!tree,
    setTree: value => { tree = value; },
    legacyTree: () => { throw Error('A standalone tab must not read a workspace-wide tree'); },
    fit: () => fits++,
    connections: () => connections,
    dragId: () => dragId,
    setDragId: (id, meta) => { dragId = id; dragMeta.push([id, meta]); },
    endDrag: () => { dragId = null; },
    commit: (value, id, meta) => commits.push({ tree: value, id, meta }),
    sessionDragId: () => sessionDragId, sessionExists: id => id === 'session',
    endSessionDrag: () => { sessionDragId = null; },
    async openSession(id) {
      opened.push(id);
      const key = 'new-' + opened.length;
      add(key, true);
      if (opts.activateOnOpen) { tree = null; group = key; }
      return key;
    },
    onError: error => { throw error; },
    ...opts.ctx
  };
  const ui = installTerminalDockUI(ctx);
  const drop = (target, clientX, clientY, type = TAB) => {
    const dataTransfer = transfer(type);
    const args = { target, dataTransfer, clientX, clientY };
    const over = target.fire('dragover', args);
    const dropped = target.fire('drop', args);
    return [over.defaultPrevented, dropped.defaultPrevented];
  };
  return { ...mock, root, a, b, c, x, connections, ctx, ui, drop, commits, dragMeta, opened,
    tree: () => tree, fits: () => fits, setActualTree: value => { tree = value; },
    setGroup: value => { group = value; }, drag: value => { dragId = value; }, dragSession: () => { sessionDragId = 'session'; } };
}

test('dropping an external tab on a standalone pane creates a two-pane split', t => {
  const h = dockHarness(t);
  h.drag('b');
  assert.deepEqual(h.drop(h.a, 1, 240), [true, true]);
  assert.deepEqual(h.commits, [{ tree: { axis: 'columns', ratio: .5, first: { id: 'b' }, second: { id: 'a' } },
    id: 'b', meta: { targetId: 'a', originalSourceId: 'b', edge: 'left' } }]);
  assert.equal(h.ctx.dragId(), null);
});

test('self drag chooses only fallbackTarget; an explicit null does not take a protected tab', t => {
  let fallback = 'c';
  const h = dockHarness(t, { ctx: { fallbackTarget(source) { assert.equal(source, 'a'); return fallback; } } });
  h.drag('a');
  assert.deepEqual(h.drop(h.a, 502, 495), [true, true]);
  assert.deepEqual(h.commits[0].tree, { axis: 'rows', ratio: .5, first: { id: 'c' }, second: { id: 'a' } });
  fallback = null;
  h.drag('a');
  assert.deepEqual(h.drop(h.a, 502, 495), [false, false]);
  assert.equal(h.commits.length, 1);
});

test('current split accepts an outside pane and reorders existing panes without including hidden unrelated ones', t => {
  const tree = { axis: 'columns', ratio: .5, first: { id: 'a' }, second: { id: 'b' } };
  const h = dockHarness(t, { tree });
  h.b.classList.remove('hidden');
  h.drag('c');
  assert.deepEqual(h.drop(h.a, 510, 5), [true, true]);
  assert.deepEqual(dockIds(h.commits[0].tree), ['c', 'a', 'b']);
  assert.equal(h.commits[0].tree.first.axis, 'rows');
  h.drag('b');
  assert.deepEqual(h.drop(h.a, 502, 496), [true, true]);
  assert.equal(h.commits[1].tree.axis, 'rows');
  assert.deepEqual(dockIds(h.commits[1].tree), ['a', 'b']);

  h.root.clientWidth = 140;
  h.drag('c');
  assert.deepEqual(h.drop(h.a, 1, 250), [false, false]);
  assert.equal(h.commits.length, 2);
});

test('session center drops open a separate tab, while an edge preserves the original target through connection', async t => {
  const targetTree = { axis: 'columns', ratio: .54, first: { id: 'a' }, second: { id: 'b' } };
  const h = dockHarness(t, { tree: targetTree, activateOnOpen: true, ctx: { treeForConnection: () => targetTree,
    groupIdForConnection: target => target === 'a' ? 'active' : null } });
  h.dragSession();
  assert.deepEqual(h.drop(h.a, 510, 255, SESSION), [true, true]);
  await flush();
  assert.deepEqual(h.opened, ['session']);
  assert.equal(h.commits.length, 0);

  h.setActualTree(targetTree); h.setGroup('active');
  h.dragSession();
  assert.deepEqual(h.drop(h.a, 510, 4, SESSION), [true, true]);
  await flush();
  assert.deepEqual(h.opened, ['session', 'session']);
  assert.deepEqual(dockIds(h.commits[0].tree), ['new-2', 'a', 'b']);
  assert.equal(h.commits[0].tree.ratio, .54);
  assert.equal(h.commits[0].meta.targetId, 'a');
});

test('header detach/close affordances cannot start pane dragging', t => {
  const h = dockHarness(t);
  const heading = h.doc.createElement('div');
  heading.className = 'pane-heading'; h.a.append(heading);
  for (const className of ['pane-detach', 'pane-unsplit', 'pane-close', 'tab-close']) {
    const control = h.doc.createElement('button'); control.className = className; heading.append(control);
    let prevented = false;
    h.ui.startDrag({ target: control, currentTarget: heading, dataTransfer: transfer(), preventDefault() { prevented = true; } }, 'a');
    assert.equal(prevented, true, className);
  }
  assert.deepEqual(h.dragMeta, []);
  const dataTransfer = transfer(), meta = { groupId: 'active', fromSplit: true };
  h.ui.startDrag({ target: heading, currentTarget: heading, dataTransfer, preventDefault() {} }, 'a', meta);
  assert.deepEqual(h.dragMeta, [['a', meta]]);
  assert.deepEqual(dataTransfer.types, [TAB]);
});

test('both divider axes support keyboard and pointer ratio updates on cloned trees and leave hidden panes untouched', t => {
  const tree = { axis: 'columns', ratio: .5, first: { id: 'a' },
    second: { axis: 'rows', ratio: .5, first: { id: 'b' }, second: { id: 'c' } } };
  const h = dockHarness(t, { cloneTree: true, tree });
  h.b.classList.remove('hidden'); h.c.classList.remove('hidden');
  h.x.style.left = '17px';
  h.ui.renderLayout();
  const [columns, rows] = h.root.querySelectorAll('.split-divider');
  assert.equal(columns.dataset.axis, 'columns');
  assert.equal(columns.getAttribute('role'), 'separator');
  assert.equal(columns.getAttribute('aria-orientation'), 'vertical');
  assert.equal(rows.dataset.axis, 'rows');
  assert.equal(rows.getAttribute('aria-orientation'), 'horizontal');
  columns.fire('keydown', { key: 'ArrowLeft' });
  columns.fire('keydown', { key: 'ArrowRight' });
  rows.fire('keydown', { key: 'ArrowUp' });
  rows.fire('keydown', { key: 'ArrowDown' });
  assert.equal(h.tree().ratio, .5);
  assert.equal(h.tree().second.ratio, .5);
  assert.equal(h.fits(), 5);
  columns.fire('pointerdown', { button: 0, pointerId: 1, clientX: 500 });
  columns.fire('pointermove', { pointerId: 1, clientX: 600 });
  columns.fire('pointerup', { pointerId: 1 });
  h.tick();
  assert.equal(h.tree().ratio, .6);
  assert.equal(columns.getAttribute('aria-valuenow'), '60');
  assert.equal(h.fits(), 6);
  assert.equal(h.x.style.left, '17px');

  h.b.classList.add('hidden'); h.c.classList.add('hidden');
  const saved = h.b.style.left;
  h.setActualTree(null);
  h.ui.renderLayout();
  assert.equal(h.root.querySelectorAll('.split-divider').length, 0);
  assert.equal(h.a.style.left, undefined);
  assert.equal(h.b.style.left, saved);
  assert.equal(h.x.style.left, '17px');
});

test('divider ignores handled and modified arrows while taking ordinary resize arrows', t => {
  const h = dockHarness(t, { tree: { axis: 'columns', ratio: .5, first: { id: 'a' }, second: { id: 'b' } } });
  h.ui.renderLayout();
  const divider = h.root.querySelector('.split-divider');
  for (const options of [{ ctrlKey: true, altKey: true }, { ctrlKey: true }, { altKey: true },
    { metaKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }]) {
    const event = divider.fire('keydown', { key: 'ArrowRight', ...options });
    assert.equal(event.defaultPrevented, !!options.defaultPrevented);
    assert.equal(h.tree().ratio, .5);
    assert.equal(h.fits(), 1);
  }
  assert.equal(divider.fire('keydown', { key: 'ArrowRight' }).defaultPrevented, true);
  assert.equal(h.tree().ratio, .525);
  assert.equal(h.fits(), 2);
});

test('plain arrows and pointer drags enforce the same pixel bounds on both panes and axes', t => {
  const h = dockHarness(t);
  for (const [axis, decrease, increase, position, extent, minimum] of [
    ['rows', 'ArrowUp', 'ArrowDown', 'clientY', 'height', 64],
    ['columns', 'ArrowLeft', 'ArrowRight', 'clientX', 'width', 96],
  ]) {
    const tree = { axis, ratio: .5, first: { id: 'a' }, second: { id: 'b' } };
    if (axis === 'rows') h.root.clientHeight = 320;
    else h.root.clientWidth = 320;
    h.b.classList.remove('hidden');
    h.setActualTree(tree); h.ui.renderLayout();
    const arrows = (key, pane) => {
      const divider = h.root.querySelector('.split-divider');
      for (let n = 0; n < 60; n++) divider.fire('keydown', { key });
      assert.ok(Math.abs(Number.parseFloat(pane.style[extent]) - minimum) < 1e-8, 'keyboard ' + axis);
      return h.tree().ratio;
    };
    const pointer = (direction, pane) => {
      h.setActualTree(tree); h.ui.renderLayout();
      const divider = h.root.querySelector('.split-divider');
      divider.fire('pointerdown', { button: 0, pointerId: 1, [position]: 160 });
      divider.fire('pointermove', { pointerId: 1, [position]: 160 + 500 * direction });
      divider.fire('pointerup', { pointerId: 1 });
      h.tick();
      assert.ok(Math.abs(Number.parseFloat(pane.style[extent]) - minimum) < 1e-8, 'pointer ' + axis);
      return h.tree().ratio;
    };
    const low = arrows(decrease, h.a), high = arrows(increase, h.b);
    assert.equal(pointer(-1, h.a), low);
    assert.equal(pointer(1, h.b), high);
  }
});

test('compact dividers preserve both pixel minima whenever two panes fit', t => {
  const h = dockHarness(t);
  h.b.classList.remove('hidden');
  for (const [axis, size, extent, minimum, decrease, position] of [
    ['rows', 'clientHeight', 'height', 64, 'ArrowUp', 'clientY'],
    ['columns', 'clientWidth', 'width', 96, 'ArrowLeft', 'clientX'],
  ]) {
    const tree = { axis, ratio: .5, first: { id: 'a' }, second: { id: 'b' } };
    for (const slack of [0, 8]) {
      h.root[size] = 2 * minimum + 4 + slack; // Four pixels belong to the divider.
      h.setActualTree(tree); h.ui.renderLayout();
      const divider = h.root.querySelector('.split-divider');
      const verify = input => {
        const actual = [h.a, h.b].map(pane => Math.round(Number.parseFloat(pane.style[extent]) * 1000) / 1000);
        assert.deepEqual(actual, [minimum, minimum + slack], input + ' ' + axis + ' at ' + h.root[size] + 'px');
      };
      for (let n = 0; n < 20; n++) divider.fire('keydown', { key: decrease });
      verify('keyboard');
      h.setActualTree(tree); h.ui.renderLayout();
      divider.fire('pointerdown', { button: 0, pointerId: 1, [position]: minimum + 2 });
      divider.fire('pointermove', { pointerId: 1, [position]: 0 });
      divider.fire('pointerup', { pointerId: 1 });
      h.tick();
      verify('pointer');
    }
  }
});

test('desktop entry preserves stable menu selectors and the split command target order', () => {
  const html = readFileSync('src/renderer/index.html', 'utf8');
  const css = readFileSync('src/renderer/desktop.css', 'utf8');
  for (const command of ['split-columns', 'split-rows', 'split-off']) assert.ok(html.includes('data-command="' + command + '"'));
  const select = html.match(/<select id="command-target"[^>]*>(.*?)<\/select>/s)?.[1] || '';
  assert.match(select, /value="active".*value="split">현재 분할 화면 전체.*value="all"/s);
  assert.match(css, /body\.light \.split-tab-group\.active/);
  assert.match(css, /#tabs\.detach-drop-target/);
  assert.match(css, /\.split-tab-badge \{[^}]*cursor: grab/);
  assert.match(css, /\.split-tab-group\.dragging \{ opacity: \.55; \}/);
  assert.match(css, /\.split-tab-group\[data-pane-count\]:not\(\[data-pane-count="2"\]\) > \.terminal-tab \{[^}]*min-width: 72px; max-width: 132px;/);
  assert.match(css, /\.terminal-pane\[data-status="connected"\] \.pane-heading > \.tiny-dot \{[^}]*var\(--success\)/);
  assert.match(css, /\.terminal-panes\[data-broadcast="split"\] \.terminal-pane\.in-split\.broadcast-target \.pane-heading \{[^}]*box-shadow: inset 0 2px var\(--broadcast\)/);
  assert.match(css, /\.split-divider\[data-axis="columns"\]::after \{ width: 2px; height: 28px;/);
  assert.match(css, /\.split-divider\[data-axis="rows"\]::after \{ width: 28px; height: 2px;/);
  assert.match(css, /\.tabbar\[data-broadcast=split\] \.split-tab-group\.active \.terminal-tab\.connected/);
});


function cssBlocks(css) {
  // The terminal shell contracts below are simple declaration blocks, not
  // computed styles. Strip comments so commented-out selectors can't pass.
  return [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selectors, body]) => ({ selectors: selectors.trim().replace(/\s+/g, ' '), body }));
}

function declarations(blocks, selector) {
  return Object.fromEntries(blocks.filter(block => block.selectors === selector)
    .flatMap(block => [...block.body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)]
      .map(([, property, value]) => [property, value.trim()])));
}

test('Graphite Teal is confined to dark chrome and retains the light and terminal overrides', () => {
  const blocks = cssBlocks(readFileSync('src/renderer/desktop.css', 'utf8'));
  const dark = declarations(blocks, 'body:not(.light)');
  for (const [token, value] of Object.entries({
    '--bg': '#15181d', '--sidebar-surface': '#1b1f26', '--rail': '#16191f', '--panel': '#20252d',
    '--terminal': '#111419', '--line': '#303640', '--accent-bg': '#21393c', '--accent': '#58c9bb',
    '--text': '#e3e7ed', '--muted': '#99a6b5', '--success': '#77d5a1'
  })) assert.equal(dark[token], value, token);
  const darkSidebar = blocks.find(block => /^body:not\(\.light\)\s+:is\(\.sidebar,/.test(block.selectors) &&
    /background(?:-color)?:\s*var\(--sidebar-surface\)/.test(block.body));
  assert.ok(darkSidebar, 'the dark sidebar must use its own surface');
  const light = declarations(blocks, 'body.light');
  for (const [token, value] of Object.entries({
    '--bg': '#e8edf3', '--rail': '#e3e8ef', '--panel': '#f2f5f8', '--terminal': '#fff',
    '--line': '#aeb9c7', '--accent-bg': '#c5e1e4', '--accent': '#075e64', '--text': '#17212e',
    '--muted': '#344358', '--success': '#28704e', '--broadcast': '#8a5d00', '--broadcast-bg': '#c98a0a17'
  })) assert.equal(light[token], value, token);
  const root = declarations(blocks, ':root');
  assert.equal(dark['--broadcast'] ?? root['--broadcast'], '#e2bd62');
  assert.equal(dark['--broadcast-bg'] ?? root['--broadcast-bg'], '#e2bd621c');
  assert.equal(declarations(blocks, '.terminal-workspace').background, 'var(--terminal-surface, var(--terminal))');
  const stockBackdrop = blocks.find(block => block.selectors.startsWith('body:not(.light):not(:has(> dialog[open]))') &&
    block.selectors.includes('.terminal-workspace') && block.body.includes('style(--terminal-surface:'));
  assert.ok(stockBackdrop, 'only the dark opaque stock backdrop should be substituted');
  assert.match(stockBackdrop.selectors, /\.empty-workspace:not\(\.session-drop-target\)/);
  assert.match(stockBackdrop.body, /if\(style\(--terminal-surface: #1c1c1cff\): var\(--terminal\);\s*else:\s*var\(--terminal-surface,\s*var\(--terminal\)\)\)/);
});

test('Graphite Teal keeps selection, pane focus and amber broadcast visibly distinct', () => {
  const css = readFileSync('src/renderer/desktop.css', 'utf8');
  const blocks = cssBlocks(css);
  const dark = blocks.filter(block => block.selectors.includes('body:not(.light)'));
  const hasDarkRule = (selector, body) => dark.some(rule => selector(rule.selectors) && body(rule.body));
  const leftStripe = /inset\s+3px\s+0(?:px)?\s+var\(--accent\)/;
  assert.ok(hasDarkRule(selector => selector.includes('.session-list') && selector.includes('.selected'),
    body => /background(?:-color)?:\s*var\(--accent-bg\)/.test(body) && leftStripe.test(body)),
    'selected sessions need the dark tint and a 3px left stripe');
  assert.ok(hasDarkRule(selector => selector.includes('.filter-tabs .selected'),
    body => /inset\s+0(?:px)?\s+-1px\s+var\(--accent\)/.test(body)),
    'selected filters need a thin underline');
  assert.ok(hasDarkRule(selector => selector.includes('.terminal-pane.in-split.active') && selector.includes('.pane-heading') &&
    !selector.includes('data-broadcast'),
    body => leftStripe.test(body)), 'active pane needs a 3px teal left stripe');
  assert.ok(hasDarkRule(selector => selector.includes('data-broadcast="split"') && selector.includes('.broadcast-target') &&
    selector.includes('.active') && selector.includes('.pane-heading'),
  body => leftStripe.test(body) && /inset\s+0(?:px)?\s+2px\s+var\(--broadcast\)/.test(body)),
  'an active broadcasting pane needs both focus and amber cues');

  for (const selector of ['.terminal-tab.active::after', '.split-tab-group.active > .terminal-tab.active::after']) {
    const indicator = declarations(blocks, selector);
    assert.equal(indicator.top, '-1px', selector);
    assert.equal(indicator.background, 'var(--accent)', selector);
  }
  assert.match(css, /button:focus-visible,\s*\[tabindex\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/);
  for (const [selector, height] of Object.entries({
    '.titlebar': '30px', '.menubar': '28px', '.connection-bar': '38px', '.tabbar': '32px',
    '.pane-heading': '24px', '.command-sender': '38px', '.statusbar': '24px'
  })) {
    const baseRule = blocks.find(rule => rule.selectors === selector);
    assert.ok(baseRule, 'missing main layout rule: ' + selector);
    assert.equal(declarations([baseRule], selector).height, height, selector);
  }
  // The narrow command bar may wrap; the fixed 38px expectation above is
  // for its main rule, not the existing responsive override.
  assert.ok(blocks.some(rule => rule.selectors === '.command-sender' &&
    /(?:^|;)\s*height:\s*auto;\s*min-height:\s*38px;/.test(rule.body)));
});

test('light split headers keep an active focus cue alongside the broadcast cue', () => {
  const rules = cssBlocks(readFileSync('src/renderer/desktop.css', 'utf8'));
  const broadcast = '.terminal-panes[data-broadcast="split"] .terminal-pane.in-split.broadcast-target';
  const combined = declarations(rules, 'body.light ' + broadcast + '.active .pane-heading');
  assert.match(combined['box-shadow'] ?? '', /inset 3px 0 var\(--accent\),\s*inset 0 2px var\(--broadcast\)/);
  // The other mock pane (send target but not active), and the ordinary active
  // pane when sending is off, each retain just their original single cue.
  assert.equal(declarations(rules, broadcast + ' .pane-heading')['box-shadow'], 'inset 0 2px var(--broadcast)');
  assert.equal(declarations(rules, '.terminal-pane.active .pane-heading')['box-shadow'], 'inset 0 2px var(--accent)');
});

test('outer arrows and drags reserve the nested divider and both leaves on either side of each axis', t => {
  const h = dockHarness(t, { cloneTree: true });
  h.b.classList.remove('hidden'); h.c.classList.remove('hidden');
  for (const [axis, dimension, extent, minimum, position, decrease, increase] of [
    ['columns', 'clientWidth', 'width', 96, 'clientX', 'ArrowLeft', 'ArrowRight'],
    ['rows', 'clientHeight', 'height', 64, 'clientY', 'ArrowUp', 'ArrowDown']
  ]) {
    h.root[dimension] = 5 * minimum + 8;
    for (const nestedFirst of [true, false]) {
      const pair = { axis, ratio: .05, first: { id: 'b' }, second: { id: 'c' } };
      const tree = { axis, ratio: .5, first: nestedFirst ? pair : { id: 'a' }, second: nestedFirst ? { id: 'a' } : pair };
      const expected = (nestedFirst ? 2 * minimum + 4 : 3 * minimum) / (h.root[dimension] - 4);
      for (const input of ['keyboard', 'pointer']) {
        h.setActualTree(tree); h.ui.renderLayout();
        const root = h.root.querySelectorAll('.dock-divider').find(node => node.dataset.dockPath === '[]');
        if (input === 'keyboard') {
          for (let i = 0; i < 40; i++) root.fire('keydown', { key: nestedFirst ? decrease : increase });
        } else {
          root.fire('pointerdown', { button: 0, pointerId: 1, [position]: 200 });
          root.fire('pointermove', { pointerId: 1, [position]: nestedFirst ? -800 : 1200 });
          root.fire('pointerup', { pointerId: 1 });
          h.tick();
        }
        assert.deepEqual([h.a, h.b, h.c].map(p => Number.parseFloat(p.style[extent])),
          [3 * minimum, minimum, minimum], axis + ' ' + input);
        assert.ok(Math.abs(h.tree().ratio - expected) < 1e-8);
        assert.equal(h.tree()[nestedFirst ? 'first' : 'second'].ratio, .05);
        assert.equal(root.getAttribute('aria-valuenow'), String(Math.round(100 * expected)));
        assert.equal(root.getAttribute(nestedFirst ? 'aria-valuemin' : 'aria-valuemax'), root.getAttribute('aria-valuenow'));
      }
    }
  }
});

test('resize and blocked input preserve preferred ratios; the next effective move starts at the visible divider', t => {
  const tree = { axis: 'columns', ratio: .95, first: { id: 'a' },
    second: { axis: 'columns', ratio: .05, first: { id: 'b' }, second: { id: 'c' } } };
  const h = dockHarness(t, { tree });
  h.b.classList.remove('hidden'); h.c.classList.remove('hidden');
  const resize = width => { h.root.clientWidth = width; h.observers[0](); h.tick(); };
  const widths = () => [h.a, h.b, h.c].map(p => Math.round(Number.parseFloat(p.style.width) * 1000) / 1000);
  h.ui.renderLayout();
  const outer = h.root.querySelector('.dock-divider');
  const move = delta => {
    const start = Number.parseFloat(outer.style.left);
    outer.fire('pointerdown', { button: 0, pointerId: 2, clientX: start });
    outer.fire('pointermove', { pointerId: 2, clientX: start + delta });
    outer.fire('pointerup', { pointerId: 2 }); h.tick();
  };
  for (const width of [296, 212]) {
    resize(width);
    const expected = Array(3).fill((width - 8) / 3);
    assert.deepEqual(widths(), expected);
    outer.fire('keydown', { key: 'ArrowLeft' });
    move(75);
    assert.deepEqual(widths(), expected);
    assert.equal(h.tree(), tree);
  }
  resize(404);
  assert.deepEqual(widths(), [204, 96, 96]);
  assert.equal(outer.getAttribute('aria-valuenow'), '51');
  outer.fire('keydown', { key: 'ArrowRight' }); move(5);
  assert.equal(h.tree(), tree);
  resize(4004);
  assert.deepEqual(widths(), [3800, 96, 100]);
  resize(404);
  outer.fire('keydown', { key: 'ArrowLeft' });
  assert.deepEqual(widths(), [194, 96, 106]);
  h.setActualTree(tree); h.ui.renderLayout();
  move(-12);
  assert.deepEqual(widths(), [192, 96, 108]);
  resize(296);
  outer.fire('dblclick');
  assert.equal(h.tree().ratio, .5);
  assert.deepEqual(widths(), [96, 96, 96]);
  resize(604);
  assert.deepEqual(widths(), [300, 96, 200]);
});

test('a nested drop preview borrows available space and rejects a genuine one-pixel deficit', t => {
  const h = dockHarness(t, { tree: { axis: 'columns', ratio: .1, first: { id: 'a' }, second: { id: 'b' } } });
  h.b.classList.remove('hidden');
  h.root.clientWidth = 295;
  h.drag('c');
  assert.deepEqual(h.drop(h.a, 1, 250), [false, false]);
  h.root.clientWidth = 296;
  const event = { dataTransfer: transfer(TAB), clientX: 1, clientY: 250 };
  assert.equal(h.a.fire('dragover', event).defaultPrevented, true);
  const preview = h.root.querySelector('.terminal-dock-preview');
  assert.equal(preview.style.width, '96px');
  assert.equal(h.a.fire('drop', event).defaultPrevented, true);
  assert.equal(h.commits[0].tree.ratio, .1);
  h.setActualTree(h.commits[0].tree); h.ui.renderLayout();
  assert.equal(h.c.style.left, preview.style.left);
  assert.equal(h.c.style.width, preview.style.width);
});

test('an in-flight resize invalidates a captured drag and updates keyboard bounds before the next frame', t => {
  const tree = { axis: 'columns', ratio: .4, first: { id: 'a' },
    second: { axis: 'columns', ratio: .5, first: { id: 'b' }, second: { id: 'c' } } };
  const h = dockHarness(t, { tree });
  h.root.clientWidth = 604; h.ui.renderLayout();
  const outer = h.root.querySelector('.dock-divider');
  outer.fire('pointerdown', { button: 0, pointerId: 1, clientX: 240 });
  outer.fire('pointermove', { pointerId: 1, clientX: 300 });
  h.root.clientWidth = 296; h.observers[0](); h.tick();
  assert.equal(h.tree(), tree);
  assert.equal(outer.hasPointerCapture(1), false);
  outer.fire('pointermove', { pointerId: 1, clientX: 380 }); h.tick();
  assert.equal(h.tree(), tree);
  h.root.clientWidth = 604; h.observers[0]();
  outer.fire('keydown', { key: 'ArrowRight' }); h.tick();
  assert.ok(Math.abs(h.tree().ratio - .425) < 1e-8);
  h.root.clientWidth = 296; h.observers[0]();
  outer.fire('keydown', { key: 'ArrowRight' }); h.tick();
  assert.ok(Math.abs(h.tree().ratio - .425) < 1e-8);
  assert.equal(h.a.style.width, '96px');
});

test('release before the resize frame discards a drag based on the old viewport', t => {
  const tree = { axis: 'columns', ratio: .4, first: { id: 'a' },
    second: { axis: 'columns', ratio: .5, first: { id: 'b' }, second: { id: 'c' } } };
  const h = dockHarness(t, { tree });
  h.b.classList.remove('hidden'); h.c.classList.remove('hidden');
  h.root.clientWidth = 604; h.ui.renderLayout();
  const outer = h.root.querySelector('.dock-divider');
  const widths = () => [h.a, h.b, h.c].map(p => Number.parseFloat(p.style.width));
  assert.deepEqual(widths(), [240, 178, 178]);
  outer.fire('pointerdown', { button: 0, pointerId: 1, clientX: 240 });
  h.root.clientWidth = 296; h.observers[0]();
  outer.fire('pointermove', { pointerId: 1, clientX: 300 });
  outer.fire('pointerup', { pointerId: 1 });
  h.tick();
  assert.deepEqual(widths(), [96, 96, 96]);
  assert.equal(h.tree(), tree);
  h.root.clientWidth = 604; h.observers[0](); h.tick();
  assert.deepEqual(widths(), [240, 178, 178]);
});
