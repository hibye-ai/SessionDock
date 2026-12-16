'use strict';

const { dockMove, mapDock, gridDock, dockSnapshot, restoreDock, normalizeDockSnapshot,
  findNeighborPane, normalizeAxisRatios, normalizeSplitGroups, dockTreeAxis } = require('./terminal-docking.cjs');

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isId = id => typeof id === 'string' && id.length > 0;
const isAxis = axis => axis === 'columns' || axis === 'rows';
const isSplit = group => !!group && group.paneIds.length > 1;
const MAX_SPLIT_GROUPS = 32;
const validation = () => Object.assign(new Error('분할 탭 배치가 올바르지 않습니다.'), { code: 'ERR_VALIDATION' });

// Keep the tree immutable and stable between changes: divider rAF callbacks
// compare the current tree by identity. Metadata and pane-order views are
// copied so callers cannot change group membership through a returned object.
function prepareTree(input) {
  const paneIds = [], seen = new Set();
  let nodes = 0;
  function visit(node, depth) {
    // Keep the existing 127-node / 24-depth dock persistence boundary.
    if (++nodes > 127 || depth > 24 || !node || typeof node !== 'object' || Array.isArray(node)) return null;
    if (own(node, 'id')) {
      if (!isId(node.id) || seen.has(node.id)) return null;
      seen.add(node.id); paneIds.push(node.id);
      return Object.freeze({ id: node.id });
    }
    if (!isAxis(node.axis) || !Number.isFinite(node.ratio) || node.ratio < .05 || node.ratio > .95) return null;
    const first = visit(node.first, depth + 1), second = visit(node.second, depth + 1);
    return first && second ? Object.freeze({ axis: node.axis, ratio: node.ratio, first, second }) : null;
  }
  const tree = visit(input, 0);
  return tree ? { tree, paneIds } : null;
}

function removeLeaf(tree, id) {
  return mapDock(tree, value => value === id ? null : value);
}

function snapshotContainsIndex(node, index) {
  return own(node, 'tabIndex') ? node.tabIndex === index :
    snapshotContainsIndex(node.first, index) || snapshotContainsIndex(node.second, index);
}

function siblingNeighbor(tree, id) {
  if (!dockTreeAxis(tree)) return null;
  const first = tree.first.id === id, second = tree.second.id === id;
  if (first || second) {
    const direction = tree.axis === 'columns' ? (first ? 'right' : 'left') : (first ? 'down' : 'up');
    return findNeighborPane(tree, id, direction);
  }
  return siblingNeighbor(tree.first, id) ?? siblingNeighbor(tree.second, id);
}

const ratioTracks = ratio => ratio === undefined ? [1, 1] : [2 * ratio, 2 * (1 - ratio)];
function trackRatio(tracks) {
  if (!Array.isArray(tracks) || !Number.isFinite(tracks[0]) || !Number.isFinite(tracks[1])
    || tracks[0] <= 0 || tracks[1] <= 0) return undefined;
  return Math.max(.05, Math.min(.95, tracks[0] / (tracks[0] + tracks[1])));
}
function mappedValue(mapping, key) {
  if (typeof mapping === 'function') return mapping(key);
  if (mapping instanceof Map) return mapping.get(key);
  return mapping && own(mapping, key) ? mapping[key] : undefined;
}

function createSplitTabStore(initial = {}) {
  let ordered = [], byGroup = new Map(), byConnection = new Map();
  let selected = null, serial = 0, recentRatios = {};
  let defaultDirection = isAxis(initial.defaultSplitDirection) ? initial.defaultSplitDirection : 'columns';
  const seededIds = new Set();
  function allocateGroupId() {
    let id;
    do { id = 'split-tab-' + (++serial); } while (seededIds.has(id) || byGroup.has(id));
    return id;
  }
  const current = () => byGroup.get(selected) ?? null;
  const show = group => group ? {
    id: group.id, tree: group.tree, activeId: group.activeId, paneIds: [...group.paneIds],
    isSplit: isSplit(group), axis: dockTreeAxis(group.tree), axisRatios: { ...group.axisRatios },
  } : null;
  function index() {
    byGroup = new Map(); byConnection = new Map();
    for (const group of ordered) {
      byGroup.set(group.id, group);
      for (const id of group.paneIds) byConnection.set(id, group);
    }
  }
  function recordRootRatio(group) {
    const axis = dockTreeAxis(group.tree);
    if (axis) group.axisRatios[axis] = group.tree.ratio;
    if (axis && group.id === selected) recentRatios = { ...recentRatios, ...group.axisRatios };
  }
  function makeGroup(prepared, { id = allocateGroupId(), activeId, axisRatios } = {}) {
    const group = { id, ...prepared,
      activeId: prepared.paneIds.includes(activeId) ? activeId : prepared.paneIds[0],
      axisRatios: normalizeAxisRatios(axisRatios) };
    recordRootRatio(group);
    return group;
  }
  function updateTree(group, prepared, activeId = group.activeId) {
    group.tree = prepared.tree;
    group.paneIds = prepared.paneIds;
    group.activeId = group.paneIds.includes(activeId) ? activeId : group.paneIds[0];
    recordRootRatio(group);
  }
  function activate(group, preferred) {
    if (!group) return null;
    if (group.paneIds.includes(preferred)) group.activeId = preferred;
    selected = group.id;
    recordRootRatio(group);
    return group.activeId;
  }
  function enoughSplitSlots(extra) {
    return extra <= 0 || ordered.reduce((count, group) => count + Number(isSplit(group)), 0) + extra <= MAX_SPLIT_GROUPS;
  }
  function removeFromGroup(group, connId, prepared) {
    if (prepared) {
      const preferred = group.activeId === connId ? siblingNeighbor(group.tree, connId) : group.activeId;
      updateTree(group, prepared, preferred);
      return;
    }
    const position = ordered.indexOf(group);
    ordered.splice(position, 1);
    if (selected === group.id) {
      selected = null;
      activate(ordered[position] ?? ordered[position - 1]);
    }
  }

  if (initial.groups !== undefined) {
    if (!Array.isArray(initial.groups)) throw validation();
    for (const entry of initial.groups) {
      if (!entry || typeof entry !== 'object') throw validation();
      if (entry.id !== undefined) {
        if (!isId(entry.id) || seededIds.has(entry.id)) throw validation();
        seededIds.add(entry.id);
      }
    }
    const claimed = new Set();
    for (const entry of initial.groups) {
      const prepared = prepareTree(entry.tree);
      if (!prepared || prepared.paneIds.some(id => claimed.has(id)) || !enoughSplitSlots(Number(prepared.paneIds.length > 1))) throw validation();
      for (const id of prepared.paneIds) claimed.add(id);
      ordered.push(makeGroup(prepared, entry));
    }
    index();
    activate(byGroup.get(initial.activeGroupId) ?? ordered[0]);
  }

  function addConnection(connId, { activate: makeActive = true, insertAfterGroupId = null } = {}) {
    if (!isId(connId)) return null;
    let group = byConnection.get(connId);
    if (!group) {
      group = makeGroup(prepareTree({ id: connId }));
      const anchor = byGroup.get(insertAfterGroupId);
      if (anchor) ordered.splice(ordered.indexOf(anchor) + 1, 0, group);
      else ordered.push(group);
      byGroup.set(group.id, group); byConnection.set(connId, group);
    }
    if (makeActive || !current()) activate(group, connId);
    return show(group);
  }

  function dockConnection(sourceId, targetId, edge) {
    const source = byConnection.get(sourceId), target = byConnection.get(targetId);
    if (!source || !target || sourceId === targetId) return null;
    const composed = prepareTree(dockMove(target.tree, sourceId, targetId, edge));
    if (!composed) return null;
    if (source !== target) {
      // Validate the destination before removing a pane from its original tab.
      const extra = Number(!isSplit(target)) - Number(source.paneIds.length === 2);
      if (!enoughSplitSlots(extra)) return null;
      removeFromGroup(source, sourceId, prepareTree(removeLeaf(source.tree, sourceId)));
    }
    updateTree(target, composed, sourceId);
    index();
    activate(target, sourceId);
    return show(target);
  }

  function setGroupTree(groupId, tree) {
    const group = byGroup.get(groupId);
    if (!group || !tree) return null;
    if (tree === group.tree) return show(group);
    const prepared = prepareTree(tree), owned = new Set(group.paneIds);
    // Resizing/reordering must not take an unrelated connection into ownership.
    if (!prepared || prepared.paneIds.length !== owned.size || prepared.paneIds.some(id => !owned.has(id))) return null;
    updateTree(group, prepared);
    return show(group);
  }

  function detachPane(connId, { targetGroupId = null, after = true } = {}) {
    const group = byConnection.get(connId);
    if (!isSplit(group)) return { detached: false };
    removeFromGroup(group, connId, prepareTree(removeLeaf(group.tree, connId)));
    const detached = makeGroup(prepareTree({ id: connId }));
    const anchor = byGroup.get(targetGroupId) ?? group;
    ordered.splice(ordered.indexOf(anchor) + Number(!!after), 0, detached);
    index();
    activate(detached, connId);
    return { detached: true, group: show(detached), sourceGroup: show(group) };
  }

  function unsplitGroup(groupId = selected) {
    const group = byGroup.get(groupId);
    if (!isSplit(group)) return { changed: false, reason: 'not-split' };
    const single = group.paneIds.map(id => makeGroup(prepareTree({ id }), id === group.activeId
      ? { id: group.id, axisRatios: group.axisRatios } : {}));
    ordered.splice(ordered.indexOf(group), 1, ...single);
    index();
    const active = byConnection.get(group.activeId);
    activate(active, group.activeId);
    return { changed: true, group: show(active) };
  }

  function splitActive(mode) {
    if (mode === 'off') return unsplitGroup();
    if (!isAxis(mode)) return { changed: false, reason: 'invalid-direction' };
    const group = current();
    if (!group) return { changed: false, reason: 'no-active-group' };
    if (isSplit(group)) {
      if (group.tree.axis === mode) return { changed: false, reason: 'same-direction', group: show(group) };
      recordRootRatio(group);
      const tree = { ...group.tree, axis: mode, ratio: group.axisRatios[mode] ?? group.tree.ratio ?? .5 };
      updateTree(group, prepareTree(tree));
      defaultDirection = mode;
      return { changed: true, group: show(group) };
    }
    const from = ordered.indexOf(group);
    let near = from + 1;
    while (near < ordered.length && isSplit(ordered[near])) near++;
    if (near === ordered.length) {
      near = from - 1;
      while (near >= 0 && isSplit(ordered[near])) near--;
    }
    const other = ordered[near];
    if (!other) return { changed: false, reason: 'no-single-neighbor' };
    if (!enoughSplitSlots(1)) return { changed: false, reason: 'split-group-limit' };
    const first = from < near ? group.tree : other.tree, second = from < near ? other.tree : group.tree;
    updateTree(group, prepareTree({ axis: mode, ratio: group.axisRatios[mode] ?? .5, first, second }));
    const start = Math.min(from, near);
    ordered.splice(Math.max(from, near), 1);
    ordered.splice(start, 1, group);
    index();
    defaultDirection = mode;
    return { changed: true, group: show(group) };
  }

  function removeConnection(connId) {
    const group = byConnection.get(connId);
    if (!group) return null;
    removeFromGroup(group, connId, prepareTree(removeLeaf(group.tree, connId)));
    index();
    return current()?.activeId ?? null;
  }

  function replaceConnectionId(oldId, newId) {
    const group = byConnection.get(oldId);
    if (!group || !isId(newId)) return null;
    if (oldId === newId) return show(group);
    if (byConnection.has(newId)) return null;
    updateTree(group, prepareTree(mapDock(group.tree, id => id === oldId ? newId : id)),
      group.activeId === oldId ? newId : group.activeId);
    byConnection.delete(oldId); byConnection.set(newId, group);
    return show(group);
  }

  function reorderGroup(fromGroupId, toGroupId, after = false) {
    const from = byGroup.get(fromGroupId), to = byGroup.get(toGroupId);
    if (!from || !to || from === to) return null;
    ordered.splice(ordered.indexOf(from), 1);
    ordered.splice(ordered.indexOf(to) + Number(!!after), 0, from);
    return show(from);
  }

  function reorderConnectionOrGroup(fromConnId, toConnId, after = false) {
    const from = byConnection.get(fromConnId), to = byConnection.get(toConnId);
    if (!from || !to || fromConnId === toConnId) return null;
    if (!isSplit(from)) return reorderGroup(from.id, to.id, after);
    if (from !== to) return detachPane(fromConnId, { targetGroupId: to.id, after });
    // Replace both ids in one traversal; two sequential replacements would
    // temporarily duplicate one connection and can overwrite the wrong leaf.
    const swap = mapDock(from.tree, id => id === fromConnId ? toConnId : id === toConnId ? fromConnId : id);
    return setGroupTree(from.id, swap);
  }

  function cyclePane(delta) {
    const group = current();
    if (!isSplit(group) || (delta !== 1 && delta !== -1)) return null;
    const ids = group.paneIds, index = ids.indexOf(group.activeId);
    return activate(group, ids[(ids.length + index + delta) % ids.length]);
  }
  function cycleGroup(delta) {
    if ((delta !== 1 && delta !== -1) || !ordered.length) return null;
    if (ordered.length === 1) return cyclePane(delta);
    const index = ordered.indexOf(current());
    return activate(ordered[(ordered.length + index + delta) % ordered.length]);
  }
  function focusPaneDirection(direction, rectangle) {
    const group = current();
    if (!isSplit(group)) return null;
    const neighbor = findNeighborPane(group.tree, group.activeId, direction, rectangle);
    return neighbor === null ? null : activate(group, neighbor);
  }

  function captureWorkspace(orderedSessionIds = [], idToSessionIndex) {
    const sessionIds = [...orderedSessionIds];
    const order = ordered.flatMap(group => group.paneIds);
    const indexed = Array(sessionIds.length).fill(null);
    for (let i = 0; i < order.length; i++) {
      const connId = order[i], slot = idToSessionIndex == null ? i : mappedValue(idToSessionIndex, connId);
      if (Number.isInteger(slot) && slot >= 0 && slot < indexed.length && indexed[slot] === null) indexed[slot] = connId;
    }
    // Active indices are relative to *saved* sessions. Manual/failed panes
    // can be absent from the mapping; prefer another persisted pane of the
    // same group before falling back to the first saved connection.
    const active = current();
    const remembered = active?.paneIds.find(id => indexed.includes(id));
    const slot = indexed.indexOf(active?.activeId ?? null);
    let activeIndex = active && slot >= 0 ? slot : remembered ? indexed.indexOf(remembered) : indexed.findIndex(isId);
    if (activeIndex < 0) activeIndex = 0;
    const visible = byConnection.get(indexed[activeIndex]);
    const splitGroups = [], snapshots = new Map();
    for (const group of ordered) {
      if (!isSplit(group)) continue;
      const layout = dockSnapshot(group.tree, indexed);
      if (!layout) continue;
      snapshots.set(group.id, layout);
      splitGroups.push({ layout, axisRatios: { ...group.axisRatios } });
    }
    const dockLayout = snapshots.get(visible?.id) ?? null;
    const axisRatios = { ...recentRatios, ...visible?.axisRatios };
    const result = {
      sessionIds, activeIndex, split: !!dockLayout, splitDirection: dockLayout?.axis ?? defaultDirection,
      splitColumns: ratioTracks(axisRatios.columns), splitRows: ratioTracks(axisRatios.rows),
    };
    if (dockLayout) result.dockLayout = dockLayout;
    if (splitGroups.length) result.splitGroups = splitGroups;
    return result;
  }

  function restoreWorkspace(workspace = {}, indexToConnId, allConnIds) {
    const all = allConnIds == null ? [] : [...new Set(Array.from(allConnIds).filter(isId))];
    const available = allConnIds == null ? null : new Set(all);
    const count = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length
      : Array.isArray(indexToConnId) ? indexToConnId.length : all.length;
    const seen = new Set();
    const ids = Array.from({ length: count }, (_, slot) => {
      const id = indexToConnId == null ? all[slot] : mappedValue(indexToConnId, slot);
      if (!isId(id) || seen.has(id) || (available && !available.has(id))) return null;
      seen.add(id); return id;
    });
    let preferred = ids[workspace.activeIndex] ?? null;
    const defaultAxis = isAxis(workspace.splitDirection) ? workspace.splitDirection : defaultDirection;
    const a = trackRatio(workspace.splitColumns), b = trackRatio(workspace.splitRows);
    const legacyRatios = { ...(a === undefined ? {} : { columns: a }), ...(b === undefined ? {} : { rows: b }) };
    const groups = [];
    function restoreSplit(layout, axisRatios) {
      const ready = prepareTree(restoreDock(layout, ids));
      if (!ready) return;
      // The saved active pane may have failed to reopen. Match its index in
      // the original snapshot before pruning so focus stays in its split.
      if (!preferred && snapshotContainsIndex(layout, workspace.activeIndex)) preferred = ready.paneIds[0];
      groups.push(makeGroup(ready, { activeId: preferred, axisRatios }));
    }
    // Validate first so a bad stored snapshot cannot partially replace the
    // live state. Existing tabs whose IDs aren't mapped remain standalone.
    if (workspace.splitGroups !== undefined) {
      for (const { layout, axisRatios } of normalizeSplitGroups(workspace.splitGroups, count)) restoreSplit(layout, axisRatios);
    } else if (workspace.dockLayout && workspace.split !== false) {
      restoreSplit(normalizeDockSnapshot(workspace.dockLayout, count), legacyRatios);
    } else if (workspace.split === true) {
      const cols = Array.isArray(workspace.splitColumns) ? workspace.splitColumns : [];
      const rows = Array.isArray(workspace.splitRows) ? workspace.splitRows : [];
      const ready = prepareTree(gridDock(ids.filter(isId), defaultAxis, cols, rows));
      if (ready) groups.push(makeGroup(ready, { activeId: preferred, axisRatios: legacyRatios }));
    }
    const owners = new Map();
    for (const group of groups) for (const id of group.paneIds) owners.set(id, group);
    const emitted = new Set(), next = [];
    for (const id of new Set([...ids.filter(isId), ...all])) {
      const group = owners.get(id) ?? makeGroup(prepareTree({ id }));
      if (emitted.has(group)) continue;
      emitted.add(group); next.push(group);
    }
    ordered = next;
    index();
    defaultDirection = defaultAxis;
    recentRatios = legacyRatios;
    selected = null;
    activate(byConnection.get(preferred) ?? ordered[0], preferred);
    return show(current());
  }

  return {
    groups: () => ordered.map(show),
    isSplitGroup: groupOrId => isSplit(byGroup.get(typeof groupOrId === 'string' ? groupOrId : groupOrId?.id)),
    activeGroup: () => show(current()), activeGroupId: () => selected, activeConnectionId: () => current()?.activeId ?? null,
    groupForConnection: connId => show(byConnection.get(connId)),
    activeTree: () => isSplit(current()) ? current().tree : null,
    visibleConnectionIds: () => current() ? [...current().paneIds] : [],
    orderedConnectionIds: () => ordered.flatMap(group => group.paneIds),
    addConnection, activateConnection: connId => activate(byConnection.get(connId), connId),
    activateGroup: (groupId, preferredConnId = null) => activate(byGroup.get(groupId), preferredConnId),
    dockConnection, setActiveTree: tree => setGroupTree(selected, tree), setGroupTree,
    detachPane, unsplitGroup, splitActive, removeConnection, replaceConnectionId, reorderGroup, reorderConnectionOrGroup,
    cycleGroup, cyclePane, focusPaneDirection, captureWorkspace, restoreWorkspace,
  };
}

module.exports = { createSplitTabStore };
