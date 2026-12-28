'use strict';

// Deterministic, offline renderer contracts. No Electron, network, real clock
// delays or installed fonts are needed. Exercise the shipped modules directly.
const test = require('node:test');
const assert = require('node:assert/strict');
const { SemanticColorAddon } = require('../src/renderer/semantic-color-addon.js');
const { TerminalStreamController, createStreamScheduler } = require('../src/renderer/terminal-stream-controller.js');
const { projectDock } = require('../src/renderer/terminal-docking.cjs');
const { installTerminalDockUI } = require('../src/renderer/terminal-dock-ui.js');
const { TerminalGutterAddon } = require('../src/renderer/terminal-gutter-addon.js');
const { TimestampRanges } = require('../src/renderer/terminal-gutter-metadata.js');
const { installFontPicker } = require('../src/renderer/font-picker.js');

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

function terminalFixture(rows, { base = 0, wrapped = false } = {}) {
  const hooks = {}, csi = {}, markers = new Set(), decorations = new Set(), ansi = new Set();
  const texts = Array(rows + base).fill(' ERROR  ');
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
        isWrapped: wrapped && row > 0, length: 8,
        translateToString(trim) { return trim ? texts[row].trimEnd() : texts[row]; },
        getCell(i) {
          if (i < 0 || i >= 8) return;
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
    cols: 8, rows, element: { offsetParent: {} },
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

test('off-screen cursor output stops rAF and scans; scrolling back restores the live rows', t => {
  const time = clock(t);
  const { addon, buffer, hooks, texts } = semantic(8, { base: 4 });
  time.drain();
  texts[11] = ' WARN   ';
  hooks.parsed();
  time.drain(2);
  const scans = addon.stats().textConversions;
  for (let i = 0; i < 10; i++) { time.frame(); addon.refreshBudgeted(); }
  assert.equal(time.frames.size, 0);
  assert.equal(addon.stats().dirtyRows, 0);
  assert.equal(addon.stats().textConversions, scans);
  buffer.viewportY = buffer.baseY;
  hooks.scroll();
  time.drain();
  assert.equal(addon.rowCache.get(11).text, ' WARN');
  addon.dispose();
});

test('visible semantic color follows a wrapped live row just outside scrollback', t => {
  const time = clock(t);
  const { addon, buffer, hooks, texts } = semantic(8, { base: 8, wrapped: true });
  texts[7] = '      ER';
  texts[8] = 'ROR     ';
  const getLine = buffer.getLine.bind(buffer);
  let connected = true;
  buffer.getLine = row => {
    const line = getLine(row);
    return row === 8 && !connected ? { ...line, isWrapped: false } : line;
  };
  const hasError = () => addon.snapshot().find(entry => entry.row === 7)?.runs.some(run => run.kind === 'error') ?? false;
  time.drain();
  assert.ok(hasError());
  const originalGeneration = addon.stats().textConversions;

  // The live text changes without moving the cursor or changing the viewport.
  texts[8] = 'ASE     ';
  hooks.parsed();
  time.drain();
  assert.equal(hasError(), false);
  assert.ok(addon.stats().textConversions > originalGeneration);

  texts[8] = 'ROR     ';
  hooks.parsed(); time.drain();
  assert.ok(hasError());
  // Removing the wrap itself also invalidates the previously used context.
  connected = false;
  hooks.parsed(); time.drain();
  assert.equal(hasError(), false);
  const disconnected = addon.stats().textConversions;
  texts[8] = 'WARN    ';
  hooks.parsed();
  assert.equal(time.frames.size, 0, 'an unrelated live line must not wake a history pass');
  assert.equal(addon.stats().textConversions, disconnected);

  connected = true; texts[8] = 'ROR     ';
  hooks.parsed(); time.drain();
  assert.ok(hasError(), 'a newly wrapped continuation must invalidate too');
  addon.dispose();
});

test('a wrap broken before the first multi-frame viewport commit drops stale coloring', t => {
  const time = clock(t);
  const { addon, buffer, hooks, texts } = semantic(17, { base: 17, wrapped: true });
  texts[15] = '       U';
  texts[16] = 'NREACHAB';
  texts[17] = 'LE      ';
  const getLine = buffer.getLine.bind(buffer);
  let continuation = true;
  buffer.getLine = row => {
    const line = getLine(row);
    return row === 17 && !continuation ? { ...line, isWrapped: false } : line;
  };
  time.frame(); // The first 16 emitted rows read the live word ending as lookahead.
  assert.ok(time.frames.size, 'the next chunk has not committed yet');
  assert.ok(addon.pending.some(entry => entry.row === 15 && entry.runs.some(run => run.kind === 'error')));
  continuation = false;
  hooks.parsed();
  time.drain();
  assert.equal(addon.snapshot().some(entry => entry.row === 15 && entry.runs.some(run => run.kind === 'error')), false);
  addon.dispose();
});

test('live writes beyond the wrap lookahead still leave a fully scrolled-back viewport idle', t => {
  const time = clock(t);
  const { addon, hooks, texts } = semantic(8, { base: 12, wrapped: true });
  time.drain();
  const scans = addon.stats().textConversions;
  texts[12] = ' WARN   ';
  hooks.parsed();
  assert.equal(time.frames.size, 0);
  assert.equal(addon.stats().textConversions, scans);
  addon.dispose();
});

test('a visible row dirtied again during a multi-frame pass is not lost', t => {
  const time = clock(t);
  const { addon, buffer, hooks, texts } = semantic(72);
  buffer.cursorY = 0;
  hooks.parsed();
  time.frame();
  assert.ok(time.frames.size);
  texts[0] = ' WARN   ';
  hooks.parsed();
  time.drain();
  assert.equal(addon.rowCache.get(0).text, ' WARN');
  assert.equal(addon.stats().dirtyRows, 0);
  addon.dispose();
});

for (const rows of [24, 40]) test(rows + ' wrapped rows emit once and release all markers and decorations', t => {
  const time = clock(t);
  const { addon, terminal, hooks, markers, decorations, texts } = semantic(rows, { wrapped: true });
  for (let pass = 0; pass < 12; pass++) {
    texts[0] = pass % 2 ? '  ERROR ' : ' ERROR  ';
    hooks.parsed();
    time.drain();
    assert.equal(markers.size, rows);
    assert.equal(new Set([...markers].map(marker => marker.line)).size, rows);
    assert.equal(decorations.size, rows);
  }
  // A pre-existing duplicate at a row (e.g. markers converged after reflow)
  // and duplicate pending rows cannot orphan a marker on the next commit.
  const marker = terminal.registerMarker(1 - rows);
  addon.entries.push({ marker, decorations: [terminal.registerDecoration({ marker })], key: 'old' });
  const item = { row: 0, runs: [{ x: 0, width: 1, kind: 'error' }], tokens: [], text: 'X', offset: 0 };
  addon.pending = [item, item];
  addon._finishViewport(0, rows);
  assert.equal(markers.size, 1);
  assert.equal(decorations.size, 1);
  addon.dispose();
  assert.equal(markers.size, 0);
  assert.equal(decorations.size, 0);
});

test('semantic settling completes on its last frame without a poll and cancels cleanly when hidden', t => {
  const time = clock(t);
  const { addon } = semantic(40);
  let completed = 0;
  addon.setStreamingMode('burst');
  addon.setStreamingMode('settling');
  addon.completeSettling(() => completed++);
  assert.equal(time.timers.size, 1);
  time.drain();
  assert.equal(completed, 1);
  assert.equal(time.timers.size, 0);
  addon.completeSettling(() => completed++);
  addon.setVisible(false);
  assert.equal(time.timers.size + time.frames.size, 0);
  assert.equal(completed, 1);
  addon.dispose();
});

function stream(time, options = {}) {
  const scheduler = createStreamScheduler({ preferMessageChannel: false });
  const writes = [], ack = [], completions = [];
  const semantic = { completeSettling(done) { completions.push(done); } };
  const controller = new TerminalStreamController({
    terminal: { write(_slice, done) { writes.push(done); } },
    scheduler, semantic, now: time.now, acknowledge: sequence => ack.push(sequence), ...options,
  });
  return { scheduler, controller, writes, ack, completions };
}

test('a stalled write never polls; a hidden tab drains and ACKs but settles visually only when shown', t => {
  const time = clock(t);
  const { controller, scheduler, writes, ack, completions } = stream(time);
  controller.setVisible(false);
  controller.enqueue({ bytes: new Uint8Array(128 * 1024), sequence: 9 });
  time.tick();
  assert.equal(writes.length, 1);
  assert.equal(time.timers.size, 0);
  time.tick(1000);
  assert.deepEqual(ack, []);
  while (writes.length) { writes.shift()(); time.tick(); }
  assert.deepEqual(ack, [9]);
  time.tick(1000);
  assert.equal(completions.length, 0);
  assert.equal(time.timers.size, 0);
  controller.setVisible(true);
  assert.equal(completions.length, 1);
  controller.setVisible(false);
  assert.equal(time.timers.size, 0);
  controller.setVisible(true);
  completions[0]();
  assert.equal(controller.state, 'settling');
  completions[1]();
  assert.equal(controller.state, 'normal');
  assert.equal(time.timers.size, 0);
  controller.dispose(); scheduler.dispose();
});

test('parser failure, reset, stale writes and disposal leave no ACK or residual timers', t => {
  const time = clock(t);
  let rejected;
  const { controller, scheduler, ack, completions } = stream(time, {
    terminal: { write(_slice, done) { rejected = done; throw Error('parser refused'); } },
  });
  function quiet() {
    controller.setPressure({ burst: true });
    controller.setPressure({ burst: false });
  }
  quiet();
  controller.enqueue({ bytes: Uint8Array.of(1), sequence: 7 });
  time.tick();
  assert.equal(controller.snapshot().failed, true);
  assert.equal(time.timers.size, 0);
  rejected();
  controller.reset('next');
  quiet();
  assert.equal(time.timers.size, 1);
  controller.reset('again');
  assert.equal(time.timers.size, 0);
  quiet(); time.tick(200);
  assert.equal(completions.length, 1);
  controller.reset('fresh');
  assert.equal(time.timers.size, 0);
  quiet(); time.tick(200);
  completions[0]();
  assert.equal(controller.state, 'settling');
  controller.dispose();
  completions[1]();
  assert.equal(time.timers.size, 0);
  assert.deepEqual(ack, []);
  scheduler.dispose();
});

test('ready queue deduplicates repeated wakes and rotates without scanning idle tabs', t => {
  const time = clock(t);
  const scheduler = createStreamScheduler({ preferMessageChannel: false });
  const turns = [];
  let probes = 0;
  for (let i = 0; i < 200; i++) scheduler.add({ runnable() { probes++; return false; } });
  probes = 0;
  for (const id of ['A', 'B', 'C']) {
    let left = 3;
    scheduler.add({
      runnable: () => left > 0,
      step() { left--; turns.push(id); scheduler.wake(this); scheduler.wake(this); },
    });
  }
  time.tick();
  assert.equal(turns.join(''), 'ABCABCABC');
  assert.equal(probes, 0);
  assert.equal(time.timers.size, 0);
  scheduler.dispose();
});

test('cursor-heavy repaint snapshots once, restamps changed rows only and preserves normal history across buffers', t => {
  const time = clock(t);
  const { terminal, buffer, hooks, csi, texts } = terminalFixture(10);
  const element = { classList: { toggle() {} }, addEventListener() {}, removeEventListener() {}, replaceChildren() {} };
  const gutter = new TerminalGutterAddon(element, {});
  gutter.activate(terminal);
  hooks.parsed();
  const initial = time.now();
  time.tick(100);
  let snapshots = 0, recounts = 0;
  const capture = gutter._snapshotRedrawText.bind(gutter);
  gutter._snapshotRedrawText = (...args) => { snapshots++; capture(...args); };
  const recount = gutter.ranges._recount.bind(gutter.ranges);
  gutter.ranges._recount = () => { recounts++; return recount(); };
  for (let i = 0; i < 300; i++) csi.H([1 + (i % 8)]);
  texts[2] = 'NEW A';
  texts[4] = 'NEW B';
  texts[6] = 'NEW C';
  csi.G([1]);
  buffer.cursorY = 2;
  hooks.parsed();
  assert.equal(snapshots, 1);
  assert.equal(recounts, 1);
  for (let i = 0; i < 9; i++) assert.equal(gutter.timestamp(i), [2, 4, 6].includes(i) ? time.now() : initial);
  time.tick(100);
  csi.A([1]); buffer.cursorY = 1; hooks.parsed();
  assert.equal(gutter.timestamp(1), initial);
  csi.H([2]);
  terminal.buffer.active = { type: 'alternate' }; hooks.buffer();
  terminal.buffer.active = buffer; hooks.buffer(); hooks.parsed();
  assert.equal(gutter.timestamp(1), initial);
  assert.equal(gutter.timestamp(2), initial + 100);
  gutter.dispose();
});

test('batched repaint handles gaps, fragments, trimmed prefixes and retained history', () => {
  const ranges = new TimestampRanges({ maxRanges: 64 });
  for (let i = 0; i < 72; i++) ranges.add(i * 4, i * 4 + 3, i + 1);
  ranges.trimStart(35);
  const before = Array.from({ length: 304 }, (_, row) => ranges.timestampAt(row));
  const spans = [[40, 41], [42, 43], [50, 52], [54, 75], [180, 200], [230, 234], [280, 301]];
  const expected = before.slice();
  for (const [start, end] of spans) expected.fill(999, start, end);
  assert.equal(ranges.repaintMany(spans, 999), spans.reduce((n, [a, b]) => n + b - a, 0));
  assert.deepEqual(expected.map((_, i) => ranges.timestampAt(i)), expected);
  assert.equal(ranges.coveredRows, ranges.ranges.slice(ranges.head).reduce((n, r) => n + r.end - r.start, 0));
  assert.equal(ranges.repaint(1, 1, 123), 0);
});

test('reused semantic tokens still respect ANSI cell changes with identical text', t => {
  const time = clock(t);
  const { addon, hooks, ansi, markers } = semantic(4);
  time.drain();
  const scans = addon.stats().tokenScans;
  assert.equal(markers.size, 4);
  ansi.add(3);
  hooks.parsed();
  time.drain();
  assert.equal(addon.stats().tokenScans, scans);
  assert.equal(markers.size, 3);
  ansi.clear();
  hooks.parsed();
  time.drain();
  assert.equal(markers.size, 4);
  addon.dispose();
});

// Small event/DOM double for the actual renderer entry points, including a
// counter for list replacement and a controllable ResizeObserver callback.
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
    before(node) { this.parentElement?.append(node); }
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
    querySelectorAll(q) { return this.children.filter(n => q.startsWith('.') && n.classList.contains(q.slice(1))); }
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
    setPointerCapture() {}
    closest() { return null; }
    matches() { return !!this.disabled; }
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
  return { doc, resize };
}

test('dock layout reuses path-indexed dividers, coalesces drag+resize and retains the final move on pointerup', t => {
  const time = clock(t);
  const { doc, resize } = dom(t);
  const root = doc.createElement('div');
  root.id = 'terminal-panes';
  doc.body.append(root);
  let tree = { axis: 'columns', ratio: .5, first: { id: 'a' },
    second: { axis: 'rows', ratio: .5, first: { id: 'b' }, second: { id: 'c' } } };
  const index = new Map();
  const layout = projectDock(tree, { x: 0, y: 0, width: 1004, height: 300 }, 4, [], index);
  assert.equal(index.get('["second"]'), layout.dividers[1]);
  assert.deepEqual(layout.panes.map(p => p.id), ['a', 'b', 'c']);
  const connections = new Map(layout.panes.map(({ id }) => [id, { pane: doc.createElement('div') }]));
  let fits = 0, sets = 0;
  const dock = installTerminalDockUI({ tree: () => tree, setTree: next => { sets++; tree = next; },
    connections: () => connections, fit: () => fits++ });
  dock.renderLayout();
  const [divider, nested] = root.querySelectorAll('.dock-divider');
  fits = 0;
  divider.emit('pointerdown', { button: 0, pointerId: 1, clientX: 500 });
  for (let x = 501; x <= 625; x++) divider.emit('pointermove', { pointerId: 1, clientX: x });
  resize[0]();
  divider.emit('pointerup', { pointerId: 1 });
  divider.emit('lostpointercapture', { pointerId: 1 });
  assert.equal(time.frames.size, 1);
  assert.equal(sets + fits, 0);
  time.drain(1);
  assert.equal(tree.ratio, .625);
  assert.equal(sets, 1);
  assert.equal(fits, 1);
  assert.equal(root.querySelectorAll('.dock-divider')[0], divider);
  assert.equal(root.querySelectorAll('.dock-divider')[1], nested);
  assert.equal(divider.getAttribute('aria-valuenow'), '63');
  divider.emit('keydown', { key: 'ArrowLeft' });
  assert.equal(tree.ratio, .6);
  assert.equal(fits, 2);
  nested.emit('keydown', { key: 'ArrowDown' });
  assert.equal(tree.second.ratio, .525);
  nested.emit('dblclick');
  assert.equal(tree.second.ratio, .5);
  divider.emit('pointerdown', { button: 0, pointerId: 2, clientX: 600 });
  divider.emit('pointermove', { pointerId: 2, clientX: 100 });
  dock.reset();
  assert.equal(time.frames.size, 0);
  assert.equal(root.querySelectorAll('.dock-divider').length, 0);
  assert.equal(tree.ratio, .6);
});

test('font picker caches folded keys and window DOM, refreshes changed lists and respects Korean composition', t => {
  const { doc } = dom(t);
  const input = doc.createElement('input');
  doc.body.append(input); input.focus();
  const names = Array.from({ length: 200 }, (_, i) => 'Mono ' + i);
  names.push('Mono 0', '한글 고딕', '한글 명조', '');
  let foldedNames = 0;
  const fold = String.prototype.toLocaleLowerCase;
  replace(t, String.prototype, 'toLocaleLowerCase', function (...args) {
    if (String(this).startsWith('Mono ')) foldedNames++;
    return fold.apply(this, args);
  });
  const picker = installFontPicker(input, { getFamilies: () => names, openOnClick: true });
  input.emit('click');
  const popup = doc.body.querySelector('.font-picker-popup');
  const options = () => popup.querySelectorAll('.font-picker-option');
  assert.equal(options()[0].getAttribute('aria-setsize'), '202');
  assert.equal(foldedNames, 200);
  input.value = 'mo'; input.emit('input', { isTrusted: true });
  const first = options()[0], count = popup.replacements;
  input.value = 'MONO'; input.emit('input', { isTrusted: true });
  popup.scrollTop = 1; popup.emit('scroll');
  input.emit('keydown', { key: 'ArrowDown' });
  assert.equal(foldedNames, 200);
  assert.equal(popup.replacements, count);
  assert.equal(options()[0], first);
  assert.equal(first.dataset.active, 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), first.id);
  input.emit('keydown', { key: 'End' });
  assert.equal(options().at(-1).textContent, 'Mono 199');
  names[199] = 'Mono Changed';
  picker.refresh();
  assert.equal(options().at(-1).getAttribute('aria-setsize'), '200');
  input.emit('keydown', { key: 'End' });
  assert.equal(options().at(-1).textContent, 'Mono Changed');
  input.emit('compositionstart');
  input.value = '한글';
  input.emit('input', { isTrusted: true, isComposing: true });
  input.emit('keydown', { key: 'Enter', keyCode: 229 });
  assert.equal(input.value, '한글');
  assert.equal(popup.hidden, false);
  input.emit('compositionend');
  assert.deepEqual(options().map(o => o.textContent), ['한글 고딕', '한글 명조']);
  input.emit('keydown', { key: 'ArrowDown' });
  input.emit('keydown', { key: 'Enter' });
  assert.equal(input.value, '한글 고딕');
  assert.equal(popup.hidden, true);
});

test('workspace selection reuses the display index; bulk preview/apply still checks fresh rows and versions', async t => {
  let installOperationsUI;
  try { ({ installOperationsUI } = require('../src/renderer/operations-ui.js')); }
  catch (error) {
    // The isolated source set can omit this UI dependency. Do not substitute
    // a fake module or conceal a different load error in a complete checkout.
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/src/renderer/password-visibility.js')) throw error;
    t.skip('isolated source set lacks password-visibility.js; operations UI could not load');
    return;
  }
  const { doc } = dom(t);
  const idle = () => new Promise(resolve => setImmediate(resolve));
  let reads = 0, bootstraps = 0;
  let live = { id: 'one', name: 'local', fontSize: 13, updatedAt: 'v1' };
  const state = { sessionsVersion: 1, sessions: [{ ...live }, { get id() { reads++; return 'other'; } }] };
  const saved = [];
  const ui = installOperationsUI({
    state,
    layoutPersistence: { readData: async () => ({ settings: { layout: {
      workspaces: [{ id: 'w', name: 'workspace', workspace: { sessionIds: ['one'] } }],
    } } }) },
    api: {
      bootstrap: async () => { bootstraps++; return { sessions: [{ ...live }] }; },
      listCredentials: async () => [],
      updateSessions: async request => saved.push(request),
    },
  });
  const workspace = ui.openWorkspaces();
  await idle();
  const list = doc.getElementById('operations-workspace-list');
  assert.equal(reads, 1);
  for (let i = 0; i < 20; i++) list.emit('change');
  assert.equal(reads, 1);
  state.sessions[0] = { ...live, name: 'updated' };
  state.sessionsVersion++;
  list.emit('change');
  assert.equal(reads, 2);
  const rows = workspace.find(n => n.classList.contains('operations-workspace-targets')).children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tagName, 'LI');
  assert.equal(rows[0].find(n => n.tagName === 'STRONG').textContent, 'updated');
  workspace.close();

  const bulk = ui.openBulk(['one']);
  await idle();
  assert.equal(reads, 2);
  const choose = bulk.find(n => n.name === 'apply-fontSize');
  choose.checked = true; choose.emit('change');
  const size = doc.getElementById('bulk-fontSize');
  size.value = '20'; size.emit('input');
  const action = key => bulk.find(n => n.dataset.action === key);
  action('bulk-preview').emit('click');
  await idle();
  assert.equal(action('bulk-apply').disabled, false);
  live = { ...live, fontSize: 15, updatedAt: 'v2' };
  action('bulk-apply').emit('click');
  await idle();
  assert.equal(saved.length, 0);
  assert.match(doc.getElementById('bulk-edit-dialog-error').textContent, /미리보기 이후/);
  action('bulk-apply').emit('click');
  await idle();
  assert.equal(bootstraps, 4);
  assert.deepEqual(saved, [{ ids: ['one'], patch: { fontSize: 20 }, expectedUpdatedAt: { one: 'v2' } }]);
});

test('a previous parser and quiet timer cannot mutate the new connection', t => {
  const time = clock(t);
  const { controller, scheduler, writes, ack, completions } = stream(time);
  controller.enqueue({ bytes: Uint8Array.of(1), sequence: 5 });
  time.tick();
  const oldWrite = writes.shift();
  controller.reset('next');
  controller.enqueue({ bytes: Uint8Array.of(2), sequence: 6 });
  time.tick();
  oldWrite();
  assert.equal(controller.snapshot().outstanding, true);
  assert.deepEqual(ack, []);
  writes.shift()();
  assert.deepEqual(ack, [6]);
  controller.setPressure({ burst: true });
  controller.setPressure({ burst: false });
  const oldTimer = [...time.timers.values()][0].cb;
  controller.reset('fresh');
  controller.setPressure({ burst: true });
  controller.setPressure({ burst: false });
  oldTimer();
  assert.equal(time.timers.size, 1);
  time.tick(200);
  assert.equal(completions.length, 1);
  time.tick(500);
  assert.equal(controller.state, 'normal');
  assert.equal(time.timers.size, 0);
  controller.dispose(); scheduler.dispose();
});
