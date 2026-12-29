'use strict';

// Offline contracts for the batch 2 renderer changes. Real renderer modules,
// deterministic parser/DOM/GPU doubles, no network, package installs or app writes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { SemanticColorAddon } = require('../src/renderer/semantic-color-addon.js');
const { TerminalStreamController, createStreamScheduler } = require('../src/renderer/terminal-stream-controller.js');
const { installTerminalDockUI } = require('../src/renderer/terminal-dock-ui.js');
const { TerminalGutterAddon } = require('../src/renderer/terminal-gutter-addon.js');
const { TimestampRanges } = require('../src/renderer/terminal-gutter-metadata.js');
const { installFontPicker } = require('../src/renderer/font-picker.js');
const { createLayoutPersistence, createOperationsReads, createSessionIndex } = require('../src/renderer/layout-persistence.cjs');
const { installAdvancedTerminalUI } = require('../src/renderer/advanced-terminal-ui.js');
const { createTerminalResourceManager } = require('../src/renderer/terminal-resource-manager.js');

test('bulk reflow maps timestamps across retained ranges, gaps and wrapped boundaries', () => {
  for (const kind of [1, -1]) for (let seed = 1; seed <= 40; seed++) {
    const ranges = new TimestampRanges({ maxRanges: 3, maxRetainedRanges: Infinity, maxRetainedRows: Infinity });
    const rows = [];
    for (let i = 0; i < 80; i++) {
      const timestamp = (i + seed) % 7 ? 100 + i : undefined;
      rows.push(timestamp);
      if (timestamp) ranges.add(i + 10, i + 11, timestamp, i % 11 === 0 ? { firstWrappedTimestamp: timestamp + 1000 } : {});
      if (timestamp && i % 11 === 0) rows[i] += 1000;
    }
    const events = [];
    let offset = 0;
    for (let original = 2; original < 75; original += 2 + (seed + original) % 4) {
      const index = original + offset;
      events.push({ index, amount: kind });
      if (kind > 0) { rows.splice(index, 0, rows[index - 1]); offset++; }
      else { rows.splice(index, 1); offset--; }
    }
    ranges.reflow(events, 10);
    assert.deepEqual(rows.map((_, i) => ranges.timestampAt(i + 10)), rows, `kind=${kind} seed=${seed}`);
    ranges.trimStart(25);
    assert.equal(ranges.timestampAt(24), undefined);
    assert.equal(ranges.timestampAt(25), rows[15]);
  }
});

test('gutter keeps timestamps beyond the old retention limits and releases trimmed history', t => {
  clock(t);
  const gutter = new TerminalGutterAddon(dom(t).doc.createElement('div'), {});
  for (let i = 0; i < 105000; i++) gutter.ranges.add(i, i + 1, i + 1);
  assert.equal(gutter.ranges.timestampAt(0), 1);
  gutter.ranges.add(105000, 370000, 200000);
  assert.equal(gutter.ranges.timestampAt(0), 1);
  gutter.ranges.trimStart(104999);
  assert.equal(gutter.ranges.timestampAt(0), undefined);
  assert.equal(gutter.ranges.timestampAt(104999), 105000);
});

function replace(t, object, key, value) {
  const previous = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { value, configurable: true, writable: true });
  t.after(() => previous ? Object.defineProperty(object, key, previous) : delete object[key]);
}

function clock(t) {
  let serial = 0, now = 1000;
  const frames = new Map(), timers = new Map();
  replace(t, globalThis, 'performance', { now: () => now });
  replace(t, Date, 'now', () => now);
  replace(t, globalThis, 'requestAnimationFrame', cb => { const id = serial++; frames.set(id, cb); return id; });
  replace(t, globalThis, 'cancelAnimationFrame', id => frames.delete(id));
  replace(t, globalThis, 'setTimeout', (cb, delay = 0) => {
    const id = serial++;
    timers.set(id, { at: now + delay, cb });
    return id;
  });
  replace(t, globalThis, 'clearTimeout', id => timers.delete(id));
  function frame() {
    const batch = [...frames.values()];
    frames.clear();
    batch.forEach(fn => fn(now));
  }
  function drain(max = 12) {
    let n = 0;
    while (frames.size) {
      assert.ok(++n <= max, 'animation frames must converge');
      frame();
    }
    return n;
  }
  function tick(ms = 0) {
    const until = now + ms;
    for (let n = 0; ; n++) {
      const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first || first[1].at > until) break;
      assert.ok(n < 256, 'timer spin');
      const [id, timer] = first;
      timers.delete(id);
      now = timer.at;
      timer.cb();
    }
    now = until;
  }
  return { frame, drain, tick, frames, timers, now: () => now };
}

function terminalFixture(rows, { base = 0, wrapped = false, cols = 8 } = {}) {
  const hooks = {}, csi = {}, markers = new Set(), decorations = new Set(), ansi = new Set();
  const texts = Array(rows + base).fill(' ERROR  '.padEnd(cols));
  const hook = key => fn => { hooks[key] = fn; return { dispose() { delete hooks[key]; } }; };
  function track(set, data) {
    const resource = { ...data, isDisposed: false, dispose() { this.isDisposed = true; set.delete(this); } };
    set.add(resource);
    return resource;
  }
  const buffer = {
    type: 'normal', baseY: base, viewportY: 0, cursorY: rows - 1, length: texts.length,
    getLine(row) {
      if (row < 0 || row >= texts.length) return;
      return {
        isWrapped: wrapped && row > 0, length: cols,
        translateToString(trim) { return trim ? texts[row].trimEnd() : texts[row]; },
        getCell(i) {
          if (i < 0 || i >= cols) return;
          return {
            getChars: () => texts[row][i] || '', getWidth: () => 1, getCode: () => texts[row].charCodeAt(i),
            isFgDefault: () => !ansi.has(row), isBgDefault: () => true, isInverse: () => false,
            isItalic: () => false, isBlink: () => false, isStrikethrough: () => false, isOverline: () => false,
            isProtected: () => false, isFgRGB: () => false, isFgPalette: () => false,
            isInvisible: () => false, isDim: () => false, isBold: () => false, isUnderline: () => false,
          };
        },
      };
    },
  };
  const lines = { get: i => buffer.getLine(i), length: texts.length, onTrim: hook('trim') };
  const terminal = {
    cols, rows, element: { offsetParent: {} },
    buffer: { active: buffer, normal: buffer, onBufferChange: hook('buffer') },
    _core: { _bufferService: { buffers: { normal: { lines } } } },
    parser: {
      registerCsiHandler({ final }, fn) { csi[final] = fn; return { dispose() {} }; },
      registerEscHandler() { return { dispose() {} }; },
    },
    onWriteParsed: hook('parsed'), onScroll: hook('scroll'), onResize: hook('resize'), onRender: hook('render'),
    registerMarker(offset) { return track(markers, { line: buffer.baseY + buffer.cursorY + offset }); },
    registerDecoration(options) { return track(decorations, options); },
  };
  return { terminal, buffer, texts, hooks, csi, markers, decorations, ansi };
}

function semantic(rows, options) {
  const fixture = terminalFixture(rows, options);
  const addon = new SemanticColorAddon({ semanticColoring: true });
  addon.activate(fixture.terminal);
  return { ...fixture, addon };
}

function dom(t) {
  class Node {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.listeners = new Map();
      this.children = [];
      this.className = '';
      this.dataset = {};
      this.style = { removeProperty(k) { delete this[k]; } };
      this.attrs = new Map();
      this.value = '';
      this.textContent = '';
      this.isConnected = true;
      this.clientWidth = 1004; this.clientHeight = 300; this.scrollTop = 0; this.replacements = 0;
      this.classList = {
        contains: k => this.className.split(' ').includes(k),
        add: k => { if (!this.classList.contains(k)) this.className += ' ' + k; },
        remove: k => { this.className = this.className.split(' ').filter(x => x !== k).join(' '); },
        toggle: (k, on) => on ? this.classList.add(k) : this.classList.remove(k),
      };
    }
    get firstChild() { return this.children[0]; }
    get options() { return this.children; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k); }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }

    before(...nodes) {
      const parent = this.parentElement;
      if (!parent) return;
      for (const n of nodes) n.remove();
      const at = parent.children.indexOf(this);
      for (const n of nodes) n.parentElement = parent;
      parent.children.splice(at, 0, ...nodes);
    }
    prepend(...nodes) {
      for (const n of nodes) { n.remove(); n.parentElement = this; }
      this.children.unshift(...nodes);
    }
    add(n) { this.append(n); }
    append(...nodes) {
      for (const n of nodes) {
        if (n.tagName === 'FRAGMENT') { this.append(...n.children); continue; }
        n.remove(); n.parentElement = this; this.children.push(n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(n => n !== this);
      this.parentElement = null;
    }
    replaceChildren(...nodes) {
      this.replacements++;
      for (const n of this.children) n.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    contains(node) { return this === node || this.children.some(n => n.contains(node)); }
    find(match) {
      if (match(this)) return this;
      for (const n of this.children) { const found = n.find(match); if (found) return found; }
    }
    querySelectorAll(q) {
      const match = n => q.split(',').some(s => n.matches(s.trim()));
      const found = [];
      const visit = n => { if (match(n)) found.push(n); n.children.forEach(visit); };
      this.children.forEach(visit);
      return found;
    }
    querySelector(q) { return this.querySelectorAll(q)[0]; }
    addEventListener(key, fn) {
      if (!this.listeners.has(key)) this.listeners.set(key, []);
      this.listeners.get(key).push(fn);
    }
    emit(key, data = {}) {
      const event = { target: this, preventDefault() {}, stopPropagation() {}, ...data };
      for (const fn of this.listeners.get(key) || []) fn(event);
    }
    dispatchEvent(e) { this.emit(e.type, { isTrusted: false }); }
    getBoundingClientRect() { return { left: 10, top: 10, bottom: 40, width: 300, height: 30 }; }
    getClientRects() { return [this.getBoundingClientRect()]; }
    setPointerCapture(id) { this.captured = id; }
    hasPointerCapture(id) { return this.captured === id; }
    releasePointerCapture(id) { if (this.captured === id) this.captured = null; }
    closest(q) { for (let el = this; el; el = el.parentElement) if (el.matches(q)) return el; return null; }
    matches(q) {
      if (q === ':disabled') return !!this.disabled;
      if (q.startsWith('.')) return this.classList.contains(q.slice(1));
      const attr = q.match(/^(.*)\[([-\w]+)(?:="?([^"\]]+)"?)?\]$/);
      if (attr) return (!attr[1] || this.tagName === attr[1].toUpperCase())
        && (attr[3] === undefined ? !!(this[attr[2]] ?? this.getAttribute(attr[2])) : String(this[attr[2]] ?? this.getAttribute(attr[2])) === attr[3]);
      return this.tagName === q.toUpperCase();
    }
    focus() { doc.activeElement = this; }
    scrollIntoView() {}
    showModal() { this.open = true; }
    close() { this.open = false; this.emit('close'); }
  }
  const doc = new Node('document'), win = new Node('window');
  const resize = [];
  class Observer { observe() {} disconnect() {} }
  class Resize extends Observer { constructor(fn) { super(); resize.push(fn); } }
  Object.assign(win, { innerHeight: 800, AbortController, Event, MutationObserver: Observer, ResizeObserver: Resize,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) });
  Object.assign(doc, { defaultView: win, body: new Node('body'), head: new Node('head'), documentElement: new Node('html'),
    baseURI: 'file:///frontend/', createElement: tag => Object.assign(new Node(tag), { ownerDocument: doc }),
    createDocumentFragment: () => new Node('fragment'), getElementById: id => doc.body.find(n => n.id === id) });
  replace(t, globalThis, 'document', doc);
  replace(t, globalThis, 'window', win);
  replace(t, globalThis, 'ResizeObserver', Resize);
  replace(t, globalThis, 'Option', class extends Node { constructor(text, value) { super('option'); this.textContent = text; this.value = value; } });
  return { doc, resize };
}


test('both rows of split words keep semantic color, never duplicate or retain markers', t => {
  const time = clock(t);
  const { addon, hooks, markers, decorations, texts } = semantic(40, { wrapped: true });
  for (const end of [15, 31]) {
    texts[end] = '      ER';
    texts[end + 1] = 'ROR     ';
  }
  for (let i = 0; i < 10; i++) {
    hooks.parsed();
    time.drain();
    const snapshot = new Map(addon.snapshot().map(row => [row.row, row.runs]));
    for (const end of [15, 31]) {
      assert.deepEqual(snapshot.get(end).map(({ x, width, kind }) => [x, width, kind]), [[6, 2, 'error']]);
      assert.deepEqual(snapshot.get(end + 1).map(({ x, width, kind }) => [x, width, kind]), [[0, 3, 'error']]);
    }
    assert.equal(markers.size, 40);
    assert.equal(new Set([...markers].map(m => m.line)).size, 40);
  }
  // The same right-hand context must also prevent a false end-of-word match.
  texts[15] = '      UP';
  texts[16] = 'LOAD    ';
  hooks.parsed(); time.drain();
  assert.equal(addon.snapshot().some(row => row.row === 15 || row.row === 16), false);
  addon.dispose();
  assert.equal(markers.size + decorations.size, 0);
});

test('alternate buffer round trip discards old redraw only; new normal text in the same batch gets a new timestamp', t => {
  const time = clock(t);
  const { terminal, buffer, hooks, csi, texts } = terminalFixture(10);
  const element = { classList: { toggle() {} }, addEventListener() {}, removeEventListener() {}, replaceChildren() {} };
  const gutter = new TerminalGutterAddon(element, {});
  gutter.activate(terminal);
  hooks.parsed();
  const first = time.now();
  time.tick(100);
  csi.H([2]); // old pending normal snapshot; must not be applied to the new one
  terminal.buffer.active = { type: 'alternate' }; hooks.buffer();
  terminal.buffer.active = buffer; hooks.buffer();
  csi.H([3]); buffer.cursorY = 2; texts[2] = 'NEW     '; hooks.parsed();
  assert.equal(gutter.timestamp(2), first + 100);
  for (const row of [0, 1, 3, 4, 8]) assert.equal(gutter.timestamp(row), first);
  time.tick(50);
  csi.H([2]); terminal.buffer.active = { type: 'alternate' }; hooks.buffer(); hooks.parsed();
  terminal.buffer.active = buffer; hooks.buffer(); hooks.parsed();
  assert.equal(gutter.timestamp(1), first);
  assert.equal(gutter.timestamp(2), first + 100);
  gutter.dispose();
});

test('repaintMany finds intersections logarithmically and keeps prefix references, wrapped times and coverage', () => {
  const ranges = new TimestampRanges();
  for (let i = 0; i < 4000; i++) ranges.add(i * 5, i * 5 + 4, i + 10, { firstWrappedTimestamp: 9 });
  ranges.trimStart(24);
  const origin = ranges.head, prefix = ranges.ranges, spot = prefix[100];
  let comparisons = 0;
  for (let i = origin; i < 3800; i++) {
    const record = prefix[i], end = record.end;
    Object.defineProperty(record, 'end', { get() { comparisons++; return end; }, configurable: true });
  }
  const recount = ranges._recount.bind(ranges);
  ranges._recount = delta => { assert.ok(Number.isFinite(delta), 'repaint must pass the exact coverage delta'); return recount(delta); };
  const start = 3990 * 5;
  assert.equal(ranges.repaintMany([[start + 1, start + 2], [start + 3, start + 7]], 9999), 5);
  assert.ok(comparisons < 20, 'read only binary search probes in the live prefix');
  assert.equal(ranges.head, origin);
  assert.equal(ranges.ranges, prefix); assert.equal(ranges.ranges[100], spot);
  assert.equal(ranges.timestampAt(start), 9);
  assert.equal(ranges.timestampAt(start + 1), 9999);
  assert.equal(ranges.timestampAt(start + 2), 4000, 'new right fragment is not first-wrapped');
  assert.equal(ranges.timestampAt(start + 4), 9999, 'a painted gap gains a timestamp');
  assert.equal(ranges.timestampAt(start + 7), 4001);
  const covered = ranges.coveredRows;
  assert.equal(covered, recount());
});

test('keymap scopes cap 6,001 local sessions, preserve selection during filtering, IME and inheritance', async t => {
  const { doc } = dom(t);
  let idReads = 0;
  const rows = Array.from({ length: 6001 }, (_, i) => ({ get id() { idReads++; return 'id-' + i; }, name: '장비 ' + i }));
  rows.push({ id: 'shared', name: '장비 공유', sharedSourceId: 'source' });
  const saved = [];
  const app = installAdvancedTerminalUI({ api: { saveSession: async entry => saved.push(entry), saveSettings: async entry => saved.push(entry) },
    state: { sessions: rows, sessionsVersion: 1, settings: { keymap: [{ key: 'Ctrl+F3', text: 'show' }] } },
    refreshData: async () => {}, toast() {}, showError(error) { throw error; } });
  app.openKeymap();
  const dialog = doc.getElementById('keymap-dialog');
  const scope = dialog.find(n => n.name === 'scope'), query = dialog.find(n => n.name === 'scopeSearch');
  assert.equal(scope.value, 'global');
  assert.equal(scope.options.length, 201);
  assert.ok(!query.parentElement.hidden);
  const before = scope.replacements;
  query.emit('compositionstart');
  query.value = '장비 5999';
  query.emit('input', { isComposing: true });
  query.emit('keydown', { key: 'Enter', keyCode: 229, isComposing: true });
  assert.equal(scope.replacements, before);
  query.emit('compositionend');
  assert.deepEqual(scope.options.map(n => n.value), ['global', 'id-5999']);
  const readsBeforeChoice = idReads;
  scope.value = 'id-5999'; scope.emit('change');
  assert.ok(idReads - readsBeforeChoice <= 2, 'lookup must not scan the catalog');
  const inherit = dialog.find(n => n.name === 'inherit');
  assert.ok(inherit.checked);
  assert.ok(dialog.find(n => n.tagName === 'CODE' && n.textContent === 'show'));
  query.value = 'no match'; query.emit('input');
  assert.deepEqual(scope.options.map(n => n.value), ['global', 'id-5999']);
  assert.equal(scope.value, 'id-5999');
  query.emit('keydown', { key: 'ArrowDown' });
  assert.equal(doc.activeElement, scope);
  dialog.find(n => n.tagName === 'FORM').emit('submit');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved, [{ id: 'id-5999', keymap: null }]);
  assert.equal(dialog.open, false);
  app.openKeymap();
  assert.equal(scope.value, 'global');
  scope.value = 'id-13'; scope.emit('change'); dialog.close();
  app.openKeymap();
  assert.equal(scope.value, 'global', 'reopening resets native scope even with a reusable list');
});

test('operations reads use narrow current data, reuse one credential response, and keep old-API fallback', async () => {
  const calls = [];
  const initial = { id: 'a', updatedAt: 'v1', name: 'first' };
  let latest = initial;
  const data = { sessions: [initial], credentials: [{ id: 'c' }], settings: { layout: { workspaces: [] } } };
  const primary = {
    bootstrap: async () => { calls.push('bootstrap'); return data; },
    listCredentials: async () => { calls.push('credentials'); return data.credentials; },
    listSessionsByIds: async ids => { calls.push(['sessions', ids]); return ids.includes('a') ? [latest] : []; },
  };
  const narrow = createOperationsReads({ api: primary });
  assert.equal((await narrow.readCredentials()).credentialData, data.credentials);
  assert.deepEqual(calls, ['bootstrap']);
  calls.length = 0;
  assert.deepEqual(await narrow.readBulk(['a']), { data: { sessions: [initial] }, credentialData: data.credentials });
  latest = { ...initial, updatedAt: 'v2', name: 'changed' };
  const fresh = await narrow.readSessions(['a']);
  assert.equal(fresh.sessions[0].updatedAt, 'v2');
  assert.deepEqual(calls, [['sessions', ['a']], 'credentials', ['sessions', ['a']]]);
  calls.length = 0;
  await narrow.readCredentials(data); assert.deepEqual(calls, []);
  const legacy = createOperationsReads({ api: { ...primary, listSessionsByIds: undefined } });
  assert.equal((await legacy.readBulk(['a'])).credentialData, data.credentials);
  assert.deepEqual(calls, ['bootstrap']);
  const older = createOperationsReads({ api: { ...primary, listSessionsByIds: undefined, bootstrap: async () => ({ sessions: [initial] }) } });
  assert.equal((await older.readBulk(['a'])).credentialData, data.credentials);
  const broken = createOperationsReads({ api: { ...primary, listSessionsByIds: async () => { throw Error('current read failed'); } } });
  await assert.rejects(broken.readSessions(['a']), /current read failed/);
  assert.deepEqual(calls, ['bootstrap', 'credentials']);
});

test('layout read prefers its narrow queued channel; missing session hits cache until the version changes', async () => {
  let reads = 0, bootstrap = 0;
  let layout = { workspaces: [] };
  const api = {
    readLayout: async () => { reads++; return layout; },
    bootstrap: async () => { bootstrap++; return { settings: { layout } }; },
    saveLayout: async next => { layout = next; return layout; },
  };
  const persistence = createLayoutPersistence({ api });
  const first = persistence.save({ workspaces: [{ id: 'one' }] });
  const second = persistence.readLayout();
  await first;
  assert.deepEqual(await second, { workspaces: [{ id: 'one' }] });
  assert.equal(reads, 2); assert.equal(bootstrap, 0);
  const fallback = createLayoutPersistence({ api: { bootstrap: api.bootstrap } });
  assert.deepEqual(await fallback.readLayout(), layout);
  assert.equal(bootstrap, 1);

  let indexed = 0;
  const state = { sessionsVersion: 1, sessions: [{ get id() { indexed++; return 'present'; } }] };
  const index = createSessionIndex(state);
  for (let i = 0; i < 25; i++) assert.equal(index(['deleted']).get('deleted'), undefined);
  assert.equal(indexed, 1);
  state.sessions[0] = { id: 'deleted', name: 'new' }; state.sessionsVersion++;
  assert.equal(index(['deleted']).get('deleted').name, 'new');
  const olderState = { sessions: [{ id: 'first' }] }, olderIndex = createSessionIndex(olderState);
  assert.equal(olderIndex(['missing']).get('missing'), undefined);
  olderState.sessions[0] = { id: 'missing', name: 'in-place' };
  assert.equal(olderIndex(['missing']).get('missing').name, 'in-place');
});

test('12 simultaneously visible panes have at most 8 contexts and brief focus changes do not reallocate', async t => {
  const time = clock(t);
  const { doc } = dom(t);
  const records = Array.from({ length: 12 }, (_, id) => ({ id, pane: doc.createElement('div') }));
  const live = new Set();
  let creates = 0, peak = 0;
  const manager = createTerminalResourceManager({ maxWebgl: 8, createRenderer(record) {
    creates++;
    const renderer = { record, dispose() { live.delete(renderer); } };
    live.add(renderer); peak = Math.max(peak, live.size);
    return renderer;
  } });
  const focus = record => {
    for (const row of records) row.pane.classList.toggle('active', row === record);
    return manager.syncVisible(records);
  };
  await focus(records[0]);
  assert.equal(creates, 8);
  assert.equal(records[0].pane.dataset.renderer, 'webgl');
  assert.equal(records.filter(row => row.pane.dataset.renderer === 'dom').length, 4);
  const fallback = records.filter(row => !row.webgl);
  for (const row of fallback.slice(0, 3)) {
    await focus(row); time.tick(40);
  }
  assert.equal(creates, 8);
  await focus(fallback[3]); time.tick(119);
  assert.equal(creates, 8); assert.equal(fallback[3].pane.dataset.renderer, 'dom');
  time.tick(1);
  assert.equal(creates, 9); assert.equal(peak, 8);
  assert.equal(fallback[3].pane.dataset.renderer, 'webgl');
  const newestFallback = records.find(row => !row.webgl);
  await focus(newestFallback);
  await manager.close();
  assert.equal(live.size, 0);
  assert.equal(time.timers.size, 0);
});

test('context slots are not reused before asynchronous disposal finishes', async t => {
  const { doc } = dom(t);
  const records = Array.from({ length: 3 }, (_, id) => ({ id, pane: doc.createElement('div') }));
  let created = 0, activeCount = 0, peak = 0, disposals = [];
  const manager = createTerminalResourceManager({ maxRenderers: 2, createRenderer() {
    created++; activeCount++; peak = Math.max(activeCount, peak);
    return { dispose() { activeCount--; } };
  }, disposeRenderer(renderer) { return new Promise(resolve => disposals.push(() => { renderer.dispose(); resolve(); })); } });
  await manager.syncVisible(records);
  const hidden = records.find(row => row.webgl);
  hidden.pane.classList.add('hidden');
  const idle = manager.syncVisible(records);
  assert.equal(created, 2);
  assert.equal(disposals.length, 1);
  disposals.shift()();
  await idle;
  assert.equal(created, 3); assert.equal(peak, 2);
  const closed = manager.close();
  for (const release of disposals.splice(0)) release();
  await closed;
  assert.equal(activeCount, 0);
});

test('settling coalesces repeated small writes but never delays writes or ACKs', t => {
  const time = clock(t), scheduler = createStreamScheduler({ preferMessageChannel: false });
  const callbacks = [], ack = [];
  const controller = new TerminalStreamController({
    terminal: { write(_slice, done) { done(); } },
    semantic: { completeSettling(done) { callbacks.push(done); } },
    scheduler, now: time.now, acknowledge: sequence => ack.push(sequence),
  });
  controller.setPressure({ burst: true }); controller.setPressure({ burst: false });
  time.tick(200);
  assert.equal(callbacks.length, 1);
  for (let sequence = 1; sequence <= 8; sequence++) {
    controller.enqueue({ bytes: Uint8Array.of(1), sequence });
    time.tick();
    assert.equal(ack.at(-1), sequence);
    time.tick(50);
    assert.equal(callbacks.length, 1);
  }
  time.tick(150);
  assert.equal(callbacks.length, 2);
  callbacks[0](); assert.equal(controller.state, 'settling');
  callbacks[1](); assert.equal(controller.state, 'normal');
  assert.deepEqual(ack, [1, 2, 3, 4, 5, 6, 7, 8]);
  controller.dispose(); scheduler.dispose();
  assert.equal(time.timers.size, 0);
});

test('dragging cannot write to a reused divider after a topology change (including in-place changes)', t => {
  const time = clock(t);
  const { doc } = dom(t);
  const root = doc.createElement('div');
  root.id = 'terminal-panes'; doc.body.append(root);
  const tree = { axis: 'columns', ratio: .5, first: { id: 'a' }, second: { id: 'b' } };
  let current = tree, writes = 0;
  const connections = new Map(['a', 'b', 'c', 'd'].map(id => [id, { pane: doc.createElement('div') }]));
  const dock = installTerminalDockUI({ tree: () => current, setTree: next => { current = next; writes++; },
    connections: () => connections, fit() {} });
  dock.renderLayout();
  const divider = root.querySelector('.dock-divider');
  divider.emit('pointerdown', { button: 0, pointerId: 1, clientX: 500 });
  divider.emit('pointermove', { pointerId: 1, clientX: 620 });
  tree.first.id = 'c';
  time.drain();
  assert.equal(writes, 0); assert.equal(current.ratio, .5);
  assert.equal(root.querySelector('.dock-divider'), divider);
  assert.equal(divider.hasPointerCapture(1), false);
  divider.emit('pointermove', { pointerId: 1, clientX: 710 });
  assert.equal(time.frames.size, 0);
  divider.emit('pointerdown', { button: 0, pointerId: 2, clientX: 500 });
  divider.emit('pointermove', { pointerId: 2, clientX: 600 });
  time.drain();
  assert.equal(writes, 1); assert.equal(current.ratio, .6);
  dock.reset();
});

test('opening the font picker with a far selection draws its window exactly once', t => {
  const { doc } = dom(t);
  const input = doc.createElement('input'); doc.body.append(input); input.focus();
  const families = Array.from({ length: 800 }, (_, i) => 'Font ' + i);
  input.value = 'Font 799';
  const picker = installFontPicker(input, { getFamilies: () => families, openOnClick: true });
  input.emit('click');
  const popup = doc.body.querySelector('.font-picker-popup');
  assert.equal(popup.replacements, 1);
  assert.ok(popup.scrollTop > 20000);
  const selected = popup.querySelectorAll('.font-picker-option').at(-1);
  assert.equal(selected.textContent, 'Font 799');
  assert.equal(selected.dataset.active, 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), selected.id);
  popup.emit('scroll');
  picker.refresh();
  assert.equal(popup.replacements, 1);
});

test('a wide wrapped chunk constrained by MAX_TEXT keeps a context row', t => {
  const time = clock(t);
  const { addon, hooks, markers, texts } = semantic(24, { wrapped: true, cols: 512 });
  texts[14] = ' '.repeat(510) + 'ER';
  texts[15] = 'ROR'.padEnd(512);
  hooks.parsed(); time.drain();
  const snapshot = new Map(addon.snapshot().map(row => [row.row, row.runs]));
  assert.deepEqual(snapshot.get(14).map(r => [r.x, r.width, r.kind]), [[510, 2, 'error']]);
  assert.deepEqual(snapshot.get(15).map(r => [r.x, r.width, r.kind]), [[0, 3, 'error']]);
  assert.equal(markers.size, 24);
  addon.dispose(); assert.equal(markers.size, 0);
});

test('repaint keeps exactly the old-or-new timestamp for each row across varied boundaries', () => {
  const n = 256;
  let seed = 6719;
  const random = max => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max);
  const ranges = new TimestampRanges({ maxRanges: n });
  const wanted = Array(n).fill(undefined);
  for (let pos = 0; pos < n;) {
    const end = Math.min(n, pos + 1 + random(7));
    if (random(3)) { ranges.add(pos, end, 1000 + pos); wanted.fill(1000 + pos, pos, end); }
    pos = Math.min(n, end + random(4));
  }
  const limit = 30;
  ranges.trimStart(limit); wanted.fill(undefined, 0, limit);
  for (let pass = 0; pass < 75; pass++) {
    const spans = [];
    for (let pos = limit + random(25); pos < n;) {
      const end = Math.min(n, pos + 1 + random(8));
      spans.push([pos, end]); pos = end + random(40);
    }
    const stamp = pass + 1;
    ranges.repaintMany(spans, stamp);
    for (const [from, to] of spans) wanted.fill(stamp, from, to);
    assert.deepEqual(wanted.map((_, i) => ranges.timestampAt(i)), wanted);
    assert.equal(ranges.coveredRows, wanted.filter(x => x !== undefined).length);
  }
});

test('a validated no-op layout update reads after queued saves and skips disk and saved events', async () => {
  const actions = [];
  let layout = { workspaces: [], selectedWorkspaceId: '' };
  const persistence = createLayoutPersistence({
    api: {
      async readLayout() { actions.push('read'); return layout; },
      async saveLayout(next) { actions.push('save'); layout = next; return next; },
    },
    onSaved() { actions.push('notify'); },
  });
  const change = persistence.save({ workspaces: [{ id:'a' }], selectedWorkspaceId: 'a' });
  const check = persistence.update(current => {
    assert.equal(current.selectedWorkspaceId, 'a');
    current.workspaces.length = 0;
    return {patch:null, result:'unchanged'};
  });
  await change;
  const result = await check;
  assert.deepEqual(result, {layout, result:'unchanged'});
  assert.equal(result.layout.workspaces.length, 1);
  assert.deepEqual(actions, ['read', 'save', 'notify', 'read']);
});
