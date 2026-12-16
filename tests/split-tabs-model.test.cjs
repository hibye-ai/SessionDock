'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSplitTabStore } = require('../src/renderer/split-tabs.cjs');
const docking = require('../src/renderer/terminal-docking.cjs');
const { dockIds, dockRatio, findNeighborPane, normalizeAxisRatios, normalizeSplitGroups, dockTreeAxis, gridDock } = docking;

const leaf = id => ({ id });
const branch = (axis, ratio, first, second) => ({ axis, ratio,
  first: typeof first === 'string' ? leaf(first) : first,
  second: typeof second === 'string' ? leaf(second) : second });
const sl = tabIndex => ({ tabIndex });
const savedBranch = (axis, ratio, first, second) => ({ axis, ratio,
  first: typeof first === 'number' ? sl(first) : first,
  second: typeof second === 'number' ? sl(second) : second });
const groupsOf = store => store.groups().map(group => group.paneIds);

function assertInvariants(store) {
  const groups = store.groups(), order = groups.flatMap(group => group.paneIds);
  assert.equal(new Set(groups.map(group => group.id)).size, groups.length, 'unique group ids');
  assert.equal(new Set(order).size, order.length, 'one owner per connection');
  assert.deepEqual(store.orderedConnectionIds(), order);
  for (const group of groups) {
    assert.deepEqual(dockIds(group.tree), group.paneIds);
    assert.ok(group.paneIds.includes(group.activeId));
    assert.equal(group.isSplit, group.paneIds.length > 1);
    assert.equal(store.isSplitGroup(group), group.isSplit);
    assert.equal(group.axis, dockTreeAxis(group.tree));
    assert.ok(Object.isFrozen(group.tree));
    for (const id of group.paneIds) assert.equal(store.groupForConnection(id).id, group.id);
    if (group.isSplit) assert.equal(group.axisRatios[group.axis], group.tree.ratio);
  }
  const visible = store.activeGroup();
  assert.equal(store.activeGroupId(), visible?.id ?? null);
  assert.equal(store.activeConnectionId(), visible?.activeId ?? null);
  assert.deepEqual(store.visibleConnectionIds(), visible?.paneIds ?? []);
  assert.equal(store.activeTree(), visible?.isSplit ? visible.tree : null);
}

test('the existing docking exports and projection contract remain available', () => {
  const names = ['dockIds', 'mapDock', 'replaceDock', 'dockMove', 'projectDock', 'dockRatio', 'dockEdge',
    'gridDock', 'dockSnapshot', 'normalizeDockSnapshot', 'restoreDock'];
  for (const name of names) assert.equal(typeof docking[name], 'function', name);
  const tree = branch('columns', .5, 'a', 'b'), index = new Map();
  const { panes, dividers } = docking.projectDock(tree, { x: 2, y: 5, width: 100, height: 30 }, 4, [], index);
  assert.deepEqual(panes, [{ id: 'a', x: 2, y: 5, width: 48, height: 30 }, { id: 'b', x: 54, y: 5, width: 48, height: 30 }]);
  assert.equal(index.get('[]'), dividers[0]);
  assert.equal(dockTreeAxis(leaf('a')), null);
  assert.equal(dockTreeAxis(tree), 'columns');
});

test('directional focus ranks perpendicular overlap before edge distance, then chooses the closest edge', () => {
  const split = branch('rows', .5,
    branch('columns', .5, 'a', branch('columns', .45, 'b', 'c')),
    branch('columns', 494 / 996, 'd', 'e'));
  assert.equal(findNeighborPane(split, 'a', 'right'), 'b'); // e is closer along x, but diagonal
  assert.equal(findNeighborPane(split, 'b', 'right'), 'c');
  assert.equal(findNeighborPane(split, 'c', 'left'), 'b');
  assert.equal(findNeighborPane(split, 'b', 'down'), 'e');
  assert.equal(findNeighborPane(split, 'd', 'up'), 'a');
  assert.equal(findNeighborPane(split, 'a', 'left'), null);
  assert.equal(findNeighborPane(split, 'a', 'up'), null);
  assert.equal(findNeighborPane(split, 'missing', 'right'), null);
  assert.equal(findNeighborPane(split, 'a', 'bottom'), null);
  assert.equal(findNeighborPane(split, 'a', 'right', { x: 2, y: 3, width: 0, height: 10 }), null);
  assert.equal(findNeighborPane(split, 'a', 'right', { left: -20, top: 300, width: 800, height: 500 }, 8), 'b');
});

test('empty state, idempotent adds, insertion after a group, and stable read-only group views', () => {
  const store = createSplitTabStore();
  assertInvariants(store);
  assert.equal(store.cycleGroup(1), null);
  assert.equal(store.removeConnection('missing'), null);
  assert.equal(store.addConnection(''), null);
  const a = store.addConnection('a', { activate: false });
  const b = store.addConnection('b', { activate: false });
  store.addConnection('c', { activate: false, insertAfterGroupId: a.id });
  assert.deepEqual(groupsOf(store), [['a'], ['c'], ['b']]);
  assert.equal(store.activeConnectionId(), 'a');
  assert.equal(store.addConnection('b').id, b.id);
  assert.equal(store.activeConnectionId(), 'b');
  const view = store.groups();
  view.pop(); view[0].paneIds.push('external'); view[0].axisRatios.columns = .8;
  assert.throws(() => { view[0].tree.id = 'external'; }, TypeError);
  assert.deepEqual(groupsOf(store), [['a'], ['c'], ['b']]);
  assert.deepEqual(store.groupForConnection('a').axisRatios, {});
  assertInvariants(store);
});

test('switching among two splits and an independent tab preserves their geometry, ratios and last active pane', () => {
  const store = createSplitTabStore();
  store.addConnection('a'); store.addConnection('b');
  const ab = store.dockConnection('b', 'a', 'right');
  store.setActiveTree(dockRatio(store.activeTree(), [], .27));
  const abTree = store.activeTree();
  store.addConnection('c'); store.addConnection('d');
  const cd = store.dockConnection('d', 'c', 'bottom');
  store.setGroupTree(cd.id, dockRatio(store.activeTree(), [], .62));
  store.addConnection('e');
  assert.deepEqual(groupsOf(store), [['a', 'b'], ['c', 'd'], ['e']]);
  assert.deepEqual(store.visibleConnectionIds(), ['e']);
  assert.equal(store.activeTree(), null);
  assert.equal(store.groupForConnection('b').tree, abTree);
  assert.equal(store.activateGroup(ab.id, 'd'), 'b', 'foreign preferred pane must be ignored');
  assert.equal(store.activeTree(), abTree);
  assert.equal(store.activateConnection('c'), 'c');
  assert.equal(store.activeGroup().tree.ratio, .62);
  assert.equal(store.activateGroup(ab.id, 'a'), 'a');
  assert.equal(store.activateGroup(cd.id), 'c');
  assert.equal(store.activateGroup('unknown'), null);
  assert.equal(store.groupForConnection('a').tree, abTree);
  assertInvariants(store);
});

test('changing the active split axis restores each axis ratio and never rotates nested children', () => {
  const tree = branch('columns', .34, 'a', branch('rows', .31, 'b', 'c'));
  const store = createSplitTabStore({ groups: [{ id: 'abc', tree, activeId: 'b' },
    { id: 'xy', tree: branch('rows', .41, 'x', 'y'), activeId: 'y' }], activeGroupId: 'abc' });
  const other = store.groupForConnection('y').tree;
  assert.equal(store.splitActive('rows').changed, true);
  assert.equal(store.activeTree().ratio, .34, 'first turn borrows current ratio');
  store.setActiveTree(dockRatio(store.activeTree(), [], .73));
  assert.equal(store.splitActive('columns').group.tree.ratio, .34);
  assert.equal(store.splitActive('rows').group.tree.ratio, .73);
  assert.equal(store.activeTree().second.axis, 'rows');
  assert.equal(store.activeTree().second.ratio, .31);
  assert.equal(store.groupForConnection('y').tree, other);
  assert.equal(store.activeConnectionId(), 'b');
  assert.equal(store.splitActive('rows').changed, false);
  assertInvariants(store);
});

test('single-tab splitting prefers the next single group, skips split groups, and falls back to the previous', () => {
  const xy = branch('rows', .43, 'x', 'y');
  const state = createSplitTabStore({ groups: [
    { id: 'a', tree: leaf('a'), axisRatios: { columns: .24 } },
    { id: 'xy', tree: xy, activeId: 'y' },
    { id: 'b', tree: leaf('b') },
  ], activeGroupId: 'a' });
  assert.equal(state.splitActive('columns').group.tree.ratio, .24);
  assert.deepEqual(groupsOf(state), [['a', 'b'], ['x', 'y']]);
  assert.equal(state.splitActive('off').changed, true);
  assert.deepEqual(groupsOf(state), [['a'], ['b'], ['x', 'y']]);
  state.activateConnection('b');
  state.splitActive('rows');
  assert.deepEqual(groupsOf(state), [['a', 'b'], ['x', 'y']]);
  assert.equal(state.activeConnectionId(), 'b');
  assert.equal(state.groupForConnection('y').activeId, 'y');
  assert.equal(state.groupForConnection('y').tree.ratio, .43);
  state.addConnection('z');
  const snapshot = state.groups();
  assert.deepEqual(state.splitActive('columns'), { changed: false, reason: 'no-single-neighbor' });
  assert.deepEqual(state.groups(), snapshot);
  assertInvariants(state);
});

test('docking within or across groups moves only the selected source, with invalid moves atomic', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'left', tree: branch('columns', .46, 'a', branch('rows', .53, 'b', 'c')), activeId: 'b' },
    { id: 'right', tree: branch('rows', .44, 'x', 'y'), activeId: 'x' },
    { id: 'z', tree: leaf('z') },
  ] });
  const state = store.groups();
  for (const args of [['a', 'a', 'left'], ['a', 'x', 'up'], ['missing', 'x', 'left'], ['a', 'missing', 'right']]) {
    assert.equal(store.dockConnection(...args), null);
    assert.deepEqual(store.groups(), state);
  }
  assert.equal(store.dockConnection('b', 'y', 'right').id, 'right');
  assert.deepEqual(groupsOf(store), [['a', 'c'], ['x', 'y', 'b'], ['z']]);
  assert.equal(store.groupForConnection('a').activeId, 'c');
  assert.equal(store.activeConnectionId(), 'b');
  assert.equal(store.dockConnection('b', 'x', 'top').id, 'right');
  assert.deepEqual(groupsOf(store), [['a', 'c'], ['b', 'x', 'y'], ['z']]);
  store.dockConnection('c', 'z', 'left');
  assert.deepEqual(groupsOf(store), [['a'], ['b', 'x', 'y'], ['c', 'z']]);
  assert.equal(store.groupForConnection('a').isSplit, false);
  store.dockConnection('a', 'z', 'bottom');
  assert.deepEqual(groupsOf(store), [['b', 'x', 'y'], ['c', 'z', 'a']]);
  assertInvariants(store);
});

test('tree setters validate membership and offer an immutable stable reference for a drag frame', () => {
  const store = createSplitTabStore({ groups: [{ tree: branch('columns', .5, 'a', 'b') }, { tree: leaf('foreign') }] });
  const original = store.activeTree(), group = store.activeGroupId();
  assert.equal(store.activeGroup().tree, original);
  assert.equal(store.setActiveTree(original).tree, original);
  for (const tree of [null, leaf('a'), branch('columns', 1, 'a', 'b'), branch('columns', .2, 'a', 'a'), branch('columns', .5, 'a', 'foreign')]) {
    assert.equal(store.setGroupTree(group, tree), null);
    assert.equal(store.activeTree(), original);
  }
  const input = branch('columns', .19, 'b', 'a');
  const edited = store.setActiveTree(input);
  input.first.id = 'not-owned';
  assert.equal(edited.axisRatios.columns, .19);
  assert.equal(store.activeTree(), edited.tree);
  assert.notEqual(store.activeTree(), original);
  assert.deepEqual(store.visibleConnectionIds(), ['b', 'a']);
  assertInvariants(store);
});

test('detaching one pane retains all remaining panes and its source group, with its own tab placement', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'abc', tree: branch('columns', .38, 'a', branch('rows', .33, 'b', 'c')), activeId: 'b' },
    { id: 'xy', tree: branch('rows', .64, 'x', 'y'), activeId: 'y' },
    { id: 'z', tree: leaf('z') },
  ] });
  assert.deepEqual(store.detachPane('z'), { detached: false });
  const xy = store.groupForConnection('x').tree;
  const detached = store.detachPane('b');
  assert.equal(detached.detached, true);
  assert.equal(detached.sourceGroup.activeId, 'c');
  assert.deepEqual(groupsOf(store), [['a', 'c'], ['b'], ['x', 'y'], ['z']]);
  assert.equal(store.activeConnectionId(), 'b');
  store.detachPane('c', { targetGroupId: 'z', after: false });
  assert.deepEqual(groupsOf(store), [['a'], ['b'], ['x', 'y'], ['c'], ['z']]);
  assert.equal(store.groupForConnection('x').tree, xy);
  assertInvariants(store);
});

test('unsplitting expands only that group in pre-order and leaves its active pane selected', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'one', tree: branch('rows', .55, branch('columns', .27, 'a', 'b'), 'c'), activeId: 'b' },
    { id: 'two', tree: branch('columns', .81, 'd', 'e'), activeId: 'e' },
  ], activeGroupId: 'two' });
  const untouched = store.activeTree();
  assert.equal(store.unsplitGroup('one').changed, true);
  assert.deepEqual(groupsOf(store), [['a'], ['b'], ['c'], ['d', 'e']]);
  assert.equal(store.activeConnectionId(), 'b');
  assert.equal(store.groupForConnection('b').id, 'one');
  assert.equal(store.groupForConnection('e').tree, untouched);
  assert.equal(store.groupForConnection('e').activeId, 'e');
  assert.deepEqual(store.unsplitGroup('unknown'), { changed: false, reason: 'not-split' });
  assertInvariants(store);
});

test('closing a pane focuses the nearest sibling, collapses singletons and selects the next or previous group', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'prev', tree: leaf('p') },
    { id: 'abc', tree: branch('columns', .3, 'a', branch('rows', .7, 'b', 'c')), activeId: 'b' },
    { id: 'next', tree: leaf('n') },
  ], activeGroupId: 'abc' });
  assert.equal(store.removeConnection('b'), 'c');
  assert.deepEqual(store.visibleConnectionIds(), ['a', 'c']);
  assert.equal(store.removeConnection('c'), 'a');
  assert.equal(store.activeTree(), null);
  assert.equal(store.removeConnection('a'), 'n');
  assert.equal(store.removeConnection('n'), 'p');
  assert.equal(store.removeConnection('p'), null);
  assertInvariants(store);
  const inactive = createSplitTabStore({ groups: [
    { id: 'active', tree: leaf('a') },
    { id: 'inactive', tree: branch('rows', .4, 'b', 'c'), activeId: 'b' },
  ] });
  assert.equal(inactive.removeConnection('b'), 'a');
  assert.equal(inactive.groupForConnection('c').activeId, 'c');
  assertInvariants(inactive);
});

test('reconnecting changes ids in place but cannot steal another live connection', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'ab', tree: branch('columns', .37, 'a', 'b'), activeId: 'b' },
    { id: 'c', tree: leaf('c') },
  ] });
  assert.equal(store.replaceConnectionId('b', 'c'), null);
  assert.equal(store.replaceConnectionId('missing', 'new'), null);
  assert.equal(store.replaceConnectionId('b', 'b').id, 'ab');
  assert.equal(store.replaceConnectionId('b', 'b-reconnected').activeId, 'b-reconnected');
  assert.deepEqual(store.orderedConnectionIds(), ['a', 'b-reconnected', 'c']);
  assert.equal(store.activeConnectionId(), 'b-reconnected');
  assert.equal(store.groupForConnection('b'), null);
  assert.equal(store.activeTree().ratio, .37);
  assert.equal(store.replaceConnectionId('c', 'c-telnet').id, 'c');
  assert.equal(store.groupForConnection('c-telnet').activeId, 'c-telnet');
  assertInvariants(store);
});

test('group reorder does not detach panes, a segment swap is local, and segment drop outside detaches only that pane', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'group', tree: branch('rows', .54, 'a', branch('columns', .4, 'b', 'c')), activeId: 'b' },
    { id: 'x', tree: leaf('x') }, { id: 'y', tree: leaf('y') },
  ] });
  assert.equal(store.reorderGroup('group', 'y', true).id, 'group');
  assert.deepEqual(groupsOf(store), [['x'], ['y'], ['a', 'b', 'c']]);
  assert.equal(store.activeGroupId(), 'group');
  store.reorderConnectionOrGroup('x', 'b', true);
  assert.deepEqual(groupsOf(store), [['y'], ['a', 'b', 'c'], ['x']]);
  store.reorderConnectionOrGroup('b', 'a');
  assert.deepEqual(groupsOf(store), [['y'], ['b', 'a', 'c'], ['x']]);
  assert.equal(store.activeConnectionId(), 'b');
  assert.equal(store.reorderConnectionOrGroup('c', 'y').detached, true);
  assert.deepEqual(groupsOf(store), [['c'], ['y'], ['b', 'a'], ['x']]);
  assert.equal(store.activeConnectionId(), 'c');
  assert.equal(store.reorderConnectionOrGroup('a', 'a'), null);
  assertInvariants(store);
});

test('group cycling restores each group focus; a lone split instead cycles its panes and supports direction keys', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'abc', tree: branch('columns', .5, 'a', branch('rows', .5, 'b', 'c')), activeId: 'b' },
    { id: 'd', tree: leaf('d') },
  ] });
  assert.equal(store.cycleGroup(1), 'd');
  assert.equal(store.cycleGroup(1), 'b');
  assert.equal(store.cycleGroup(-1), 'd');
  store.removeConnection('d');
  assert.equal(store.activeConnectionId(), 'b');
  assert.equal(store.cycleGroup(1), 'c');
  assert.equal(store.cyclePane(1), 'a');
  assert.equal(store.cyclePane(-1), 'c');
  assert.equal(store.focusPaneDirection('up'), 'b');
  assert.equal(store.focusPaneDirection('left'), 'a');
  assert.equal(store.focusPaneDirection('left'), null);
  assert.equal(store.cycleGroup(0), null);
  assert.equal(store.activeConnectionId(), 'a');
  assertInvariants(store);
});

test('workspace captures all splits even with an active standalone tab and round-trips saved order', () => {
  const store = createSplitTabStore({ groups: [
    { id: 'ab', tree: branch('columns', .25, 'a', 'b'), activeId: 'b', axisRatios: { rows: .76 } },
    { id: 'c', tree: leaf('c') },
    { id: 'de', tree: branch('rows', .63, 'd', 'e'), activeId: 'e', axisRatios: { columns: .59 } },
  ] });
  const input = ['session-1', 'session-2', 'session-3', 'session-2', 'session-4'];
  const indices = new Map(['a', 'b', 'c', 'd', 'e'].map((id, index) => [id, index]));
  const activeSplit = store.captureWorkspace(input, indices);
  assert.equal(activeSplit.activeIndex, 1);
  assert.equal(activeSplit.split, true);
  assert.equal(activeSplit.splitDirection, 'columns');
  assert.deepEqual(activeSplit.dockLayout, savedBranch('columns', .25, 0, 1));
  assert.deepEqual(activeSplit.splitColumns, [.5, 1.5]);
  assert.equal(activeSplit.splitGroups.length, 2);
  store.activateConnection('c');
  const background = store.captureWorkspace(input, id => indices.get(id));
  assert.equal(background.split, false);
  assert.equal(background.activeIndex, 2);
  assert.equal('dockLayout' in background, false);
  const valid = normalizeSplitGroups(background.splitGroups, input.length);
  assert.deepEqual(valid, [
    { layout: savedBranch('columns', .25, 0, 1), axisRatios: { columns: .25, rows: .76 } },
    { layout: savedBranch('rows', .63, 3, 4), axisRatios: { columns: .59, rows: .63 } },
  ]);

  const loaded = createSplitTabStore();
  loaded.restoreWorkspace(background, new Map(['A', 'B', 'C', 'D', 'E'].map((id, index) => [index, id])),
    ['E', 'D', 'C', 'B', 'A', 'live-extra']);
  assert.deepEqual(groupsOf(loaded), [['A', 'B'], ['C'], ['D', 'E'], ['live-extra']]);
  assert.equal(loaded.activeConnectionId(), 'C');
  assert.deepEqual(loaded.groupForConnection('B').axisRatios, { columns: .25, rows: .76 });
  assert.deepEqual(loaded.groupForConnection('D').axisRatios, { columns: .59, rows: .63 });
  assertInvariants(loaded);

  loaded.restoreWorkspace(activeSplit, ['A', 'B', 'C', 'D', 'E']);
  assert.equal(loaded.activeConnectionId(), 'B');
  assert.deepEqual(loaded.visibleConnectionIds(), ['A', 'B']);
  assert.equal(loaded.activeTree().ratio, .25);
  assertInvariants(loaded);
});

test('workspace omits unsaved panes, handles failed reconnects and never duplicates a mapped id', () => {
  const store = createSplitTabStore({ groups: [
    { tree: branch('columns', .38, 'a', 'manual'), activeId: 'manual' },
    { tree: branch('rows', .61, 'b', 'c') },
  ] });
  const workspace = store.captureWorkspace(['sa', 'sb', 'sc'], { a: 0, b: 1, c: 2 });
  assert.equal(workspace.activeIndex, 0);
  assert.equal(workspace.split, false);
  assert.deepEqual(workspace.splitGroups[0].layout, savedBranch('rows', .61, 1, 2));
  store.restoreWorkspace(workspace, { 0: 'a-new', 1: 'b-new', 2: 'failed' }, ['b-new', 'a-new']);
  assert.deepEqual(groupsOf(store), [['a-new'], ['b-new']]);
  assert.equal(store.activeConnectionId(), 'a-new');
  store.restoreWorkspace(workspace, ['a-new', 'b-new', 'b-new'], ['a-new', 'b-new']);
  assert.deepEqual(groupsOf(store), [['a-new'], ['b-new']]);
  assertInvariants(store);
});

test('a failed active pane restores focus within its own saved split before another tab', () => {
  const split = savedBranch('columns', .31, 1, 2);
  const base = { sessionIds: ['sa', 'sb', 'sc'], activeIndex: 2, split: true, splitDirection: 'columns' };
  for (const workspace of [{ ...base, splitGroups: [{ layout: split }] }, { ...base, dockLayout: split }]) {
    const store = createSplitTabStore();
    // A is first in the tab bar; C was selected within B | C at save time.
    store.restoreWorkspace(workspace, ['A', 'B', null], ['A', 'B']);
    assert.deepEqual(groupsOf(store), [['A'], ['B']]);
    assert.equal(store.activeConnectionId(), 'B', 'the surviving member of the intended split must stay current');
    assert.deepEqual(store.visibleConnectionIds(), ['B']);
    store.restoreWorkspace(workspace, ['A', 'B', 'C'], ['A', 'B', 'C']);
    assert.equal(store.activeConnectionId(), 'C', 'a successful active pane remains preferred');
    assert.deepEqual(store.visibleConnectionIds(), ['B', 'C']);
    store.restoreWorkspace(workspace, ['A', null, null], ['A']);
    assert.equal(store.activeConnectionId(), 'A', 'use the first remaining tab only when the whole group failed');
    assertInvariants(store);
  }
});

test('legacy dock snapshots and grid retain layout, active pane and independent axis ratios', () => {
  const old = {
    sessionIds: ['sa', 'sb', 'sc'], activeIndex: 1, split: true, splitDirection: 'columns',
    splitColumns: [1, 3], splitRows: [2, 1], dockLayout: savedBranch('rows', .61, 1, 0),
  };
  const store = createSplitTabStore();
  store.restoreWorkspace(old, ['a', 'b', 'c'], ['a', 'b', 'c']);
  assert.deepEqual(groupsOf(store), [['b', 'a'], ['c']]);
  assert.equal(store.activeConnectionId(), 'b');
  assert.deepEqual(store.activeGroup().axisRatios, { columns: .25, rows: .61 });
  const grid = { ...old }; delete grid.dockLayout;
  store.restoreWorkspace(grid, ['a', 'b', 'c'], ['a', 'b', 'c', 'extra']);
  assert.deepEqual(store.activeTree(), gridDock(['a', 'b', 'c'], 'columns', grid.splitColumns, grid.splitRows));
  assert.deepEqual(groupsOf(store), [['a', 'b', 'c'], ['extra']]);
  assert.equal(store.activeConnectionId(), 'b');
  const legacyOff = { ...old, split: false };
  store.restoreWorkspace(legacyOff, ['a', 'b', 'c']);
  assert.deepEqual(groupsOf(store), [['a'], ['b'], ['c']]);
  assert.equal(store.activeConnectionId(), 'b');
  const modernEmpty = { ...old, splitGroups: [] };
  store.restoreWorkspace(modernEmpty, ['a', 'b', 'c']);
  assert.deepEqual(groupsOf(store), [['a'], ['b'], ['c']]);
  assertInvariants(store);
});

test('splitGroups schema checks explicit wrappers, count, depth, and exclusive tab indices', () => {
  const valid = savedBranch('columns', .05, 0, 1);
  const invalid = { code: 'ERR_VALIDATION' };
  assert.deepEqual(normalizeAxisRatios({ columns: .95, rows: .05, unused: .51 }), { columns: .95, rows: .05 });
  assert.deepEqual(normalizeAxisRatios({ columns: '0.5', rows: Infinity }), {});
  assert.deepEqual(normalizeAxisRatios(Object.create({ columns: .4 })), {});
  assert.deepEqual(normalizeSplitGroups([{ layout: valid, axisRatios: { columns: 0, rows: .4 }, ignored: true }], 2),
    [{ layout: valid, axisRatios: { rows: .4 } }]);
  assert.deepEqual(normalizeSplitGroups([], 0), []);
  const many = Array.from({ length: 32 }, (_, i) => ({ layout: savedBranch('rows', .5, i * 2, i * 2 + 1) }));
  assert.equal(normalizeSplitGroups(many, 64).length, 32);
  assert.throws(() => normalizeSplitGroups([...many, { layout: savedBranch('rows', .5, 64, 65) }], 66), invalid);
  assert.throws(() => normalizeSplitGroups([{ layout: valid }, { layout: savedBranch('rows', .5, 1, 2) }], 3), invalid);
  assert.throws(() => normalizeSplitGroups([{ layout: savedBranch('columns', .5, 0, 0) }], 2), invalid);
  assert.throws(() => normalizeSplitGroups([{ layout: valid }], 1), invalid);
  assert.throws(() => normalizeSplitGroups([{ layout: valid }], NaN), invalid);
  assert.throws(() => normalizeSplitGroups([valid], 2), invalid);
  assert.throws(() => normalizeSplitGroups([{ layout: sl(0) }], 2), invalid);
  assert.throws(() => normalizeSplitGroups(new Array(1), 2), invalid);
  assert.throws(() => normalizeSplitGroups(null, 2), invalid);
  let deep = sl(0);
  for (let i = 1; i <= 25; i++) deep = savedBranch('columns', .5, deep, i);
  assert.throws(() => normalizeSplitGroups([{ layout: deep }], 26), invalid);
});

test('malformed seeds and workspaces are rejected without losing live groups', () => {
  const invalid = { code: 'ERR_VALIDATION' };
  assert.throws(() => createSplitTabStore({ groups: [{ tree: leaf('a') }, { tree: leaf('a') }] }), invalid);
  assert.throws(() => createSplitTabStore({ groups: [{ id: 'x', tree: leaf('a') }, { id: 'x', tree: leaf('b') }] }), invalid);
  const store = createSplitTabStore({ groups: [{ tree: branch('columns', .5, 'a', 'b') }] });
  const tree = store.activeTree(), groups = store.groups();
  assert.throws(() => store.restoreWorkspace({
    sessionIds: ['a', 'b', 'c'], splitGroups: [{ layout: savedBranch('columns', .5, 0, 1) }, { layout: savedBranch('rows', .5, 1, 2) }],
  }, ['a', 'b', 'c']), invalid);
  assert.equal(store.activeTree(), tree);
  assert.deepEqual(store.groups(), groups);
  assertInvariants(store);
});

test('every live split group remains representable without exceeding the persisted 32-group limit', () => {
  const store = createSplitTabStore();
  for (let i = 0; i < 66; i++) store.addConnection('c' + i, { activate: false });
  for (let i = 0; i < 64; i += 2) {
    store.activateConnection('c' + i);
    assert.equal(store.splitActive('columns').changed, true);
  }
  store.activateConnection('c64');
  assert.deepEqual(store.splitActive('columns'), { changed: false, reason: 'split-group-limit' });
  assert.equal(store.dockConnection('c65', 'c64', 'left'), null);
  const data = store.captureWorkspace(store.orderedConnectionIds().map(id => 'session-' + id));
  assert.equal(normalizeSplitGroups(data.splitGroups, data.sessionIds.length).length, 32);
  assertInvariants(store);
});

test('mixed-axis minima sum parallel tracks and take the larger perpendicular branch without changing the snapshot', () => {
  const tree = branch('columns', .95, 'a', branch('rows', .05,
    branch('columns', .95, 'b', 'c'), branch('columns', .05, 'd', 'e')));
  const store = createSplitTabStore({ groups: [{ tree, axisRatios: { rows: .8 } }] });
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const before = store.captureWorkspace(ids);
  const sizes = (width, height) => docking.projectDock(store.activeTree(), { x: 0, y: 0, width, height })
    .panes.map(p => [p.width, p.height]);
  assert.deepEqual(sizes(296, 132), [[96, 132], [96, 64], [96, 64], [96, 64], [96, 64]]);
  assert.equal(store.splitActive('rows').changed, true);
  assert.deepEqual(sizes(196, 200), [[196, 64], [96, 64], [96, 64], [96, 64], [96, 64]]);
  assert.equal(store.activeTree().ratio, .8);
  const turned = store.captureWorkspace(ids);
  store.restoreWorkspace(turned, ids);
  assert.deepEqual(sizes(196, 200), [[196, 64], [96, 64], [96, 64], [96, 64], [96, 64]]);
  assert.deepEqual(store.captureWorkspace(ids), turned);
  assert.equal(store.splitActive('columns').changed, true);
  assert.deepEqual(sizes(296, 132), [[96, 132], [96, 64], [96, 64], [96, 64], [96, 64]]);
  assert.equal(sizes(4004, 2000)[0][0], 3800);
  assert.deepEqual(store.captureWorkspace(ids), before);
});

test('directional navigation follows the projected rectangles, not a constrained stored ratio', () => {
  const tree = branch('rows', .5, 'a', branch('columns', .95, 'b', branch('columns', .5, 'c', 'd')));
  const store = createSplitTabStore({ groups: [{ tree }] });
  assert.equal(store.focusPaneDirection('down', { width: 296, height: 132 }), 'c');
  assert.equal(store.focusPaneDirection('up', { width: 296, height: 132 }), 'a');
  assert.equal(store.focusPaneDirection('down', { width: 4004, height: 132 }), 'b');
});

test('a deep split keeps pixel minima ahead of the saved 5% floor; tiny viewports stay bounded', () => {
  let tree = leaf('0');
  for (let i = 1; i <= 24; i++) tree = branch('columns', .95, String(i), tree);
  const store = createSplitTabStore({ groups: [{ tree }] });
  for (const gap of [0, 4, 8]) {
    const full = 25 * 96 + 24 * gap;
    for (const width of [full, full - 1, 120, 1, 0]) {
      const box = { x: 10, y: 5, width, height: 64 };
      const { panes, dividers } = docking.projectDock(store.activeTree(), box, gap);
      assert.equal(panes.length, 25);
      for (const p of [...panes, ...dividers]) {
        assert.ok(Number.isFinite(p.width) && p.width >= 0 && p.x >= 10 && p.x + p.width <= 10 + width + 1e-8);
      }
      if (width === full) assert.ok(panes.every(p => p.width === 96));
      if (width > 0) assert.ok(panes.every(p => p.width > 0));
      const total = [...panes, ...dividers].reduce((sum, p) => sum + p.width, 0);
      assert.ok(Math.abs(total - width) < 1e-8);
    }
  }
  assert.deepEqual(store.activeTree(), tree);
});
