'use strict';
const own = (node, key) => Object.prototype.hasOwnProperty.call(node, key);
const AXES = ['columns', 'rows'];
const EDGES = ['left', 'right', 'top', 'bottom'];
function dockIds(tree) { return !tree ? [] : own(tree, 'id') ? [tree.id] : [...dockIds(tree.first), ...dockIds(tree.second)]; }
function mapDock(tree, map) {
  if (!tree) return null;
  if (own(tree, 'id')) { const id = map(tree.id); return id === null || id === undefined ? null : { id }; }
  const first = mapDock(tree.first, map), second = mapDock(tree.second, map);
  return !first ? second : !second ? first : { axis: tree.axis, ratio: tree.ratio, first, second };
}
function replaceDock(tree, id, replacement) {
  if (!tree) return null;
  if (own(tree, 'id')) return tree.id === id ? replacement : { ...tree };
  return { ...tree, first: replaceDock(tree.first, id, replacement), second: replaceDock(tree.second, id, replacement) };
}
function dockMove(tree, source, target, edge) {
  if (source === target || !EDGES.includes(edge) || !dockIds(tree).includes(target)) return null;
  const base = mapDock(tree, id => id === source ? null : id);
  const before = edge === 'left' || edge === 'top', axis = ['left', 'right'].includes(edge) ? 'columns' : 'rows';
  return replaceDock(base, target, { axis, ratio: .5, first: { id: before ? source : target }, second: { id: before ? target : source } });
}
// A track represents one terminal in the indicated direction. Count the
// tree once, bottom-up: children share space on the perpendicular axis.
// A run of N tracks needs N minimums plus N-1 gaps, even after an axis flip.
const DOCK_MIN_PANE = Object.freeze({ width: 96, height: 64 });
const ONE_PANE = { width: 1, height: 1 };
function dockTracks(node) {
  if (!node || own(node, 'id')) return ONE_PANE;
  const first = dockTracks(node.first), second = dockTracks(node.second);
  const columns = node.axis === 'columns';
  return { first, second,
    width: columns ? first.width + second.width : Math.max(first.width, second.width),
    height: columns ? Math.max(first.height, second.height) : first.height + second.height };
}

function splitGeometry(tracks, dimension, extent, gap, preferred) {
  const count = tracks[dimension], before = tracks.first[dimension];
  // Even a nearly collapsed pane container must not spend all its space on gaps.
  const actualGap = Math.min(gap, extent / (2 * count - 1)), available = extent - actualGap;
  const pitch = DOCK_MIN_PANE[dimension] + actualGap;
  let low = before * pitch - actualGap, high = available - ((count - before) * pitch - actualGap);
  if (low > high) {
    // Impossible to meet both minima: share by track count, not by split
    // depth. The single visible position never replaces the saved preference.
    low = high = (extent + actualGap) * before / count - actualGap;
  }
  const size = ratio => Math.max(low, Math.min(high, available * ratio));
  const fraction = pixels => available > 0 ? pixels / available : before / count;
  const firstSize = size(preferred);
  // The persisted 5..95% range can itself be infeasible on asymmetric trees.
  // Project its endpoints too; allow input only over the visible range.
  return { actualGap, available, firstSize, displayRatio: fraction(firstSize),
    minRatio: fraction(size(.05)), maxRatio: fraction(size(.95)) };
}

// Append to one projection in pre-order instead of copying both subtrees at
// every split. Drag previews need no path index; the interactive layout does.
function projectDock(tree, rectangle, gap = 4, path = [], dividerIndex = null) {
  const panes = [], dividers = [];
  function visit(node, rect, route, tracks) {
    if (!node) return;
    if (own(node, 'id')) { panes.push({ id: node.id, ...rect }); return; }
    const horizontal = node.axis === 'columns', dimension = horizontal ? 'width' : 'height';
    const { actualGap, available, firstSize, displayRatio, minRatio, maxRatio } =
      splitGeometry(tracks, dimension, Math.max(0, rect[dimension]), gap, node.ratio);
    const first = { ...rect, [dimension]: firstSize };
    const second = { ...rect, [horizontal ? 'x' : 'y']: rect[horizontal ? 'x' : 'y'] + firstSize + actualGap,
      [dimension]: available - firstSize };
    const divider = { ...(horizontal ? { x: rect.x + firstSize, y: rect.y, width: actualGap, height: rect.height }
      : { x: rect.x, y: rect.y + firstSize, width: rect.width, height: actualGap }),
      axis: node.axis, path: route, ratio: node.ratio, parent: rect, available, displayRatio, minRatio, maxRatio };
    dividers.push(divider);
    if (dividerIndex) dividerIndex.set(JSON.stringify(route), divider);
    visit(node.first, first, [...route, 'first'], tracks.first);
    visit(node.second, second, [...route, 'second'], tracks.second);
  }
  visit(tree, rectangle, path, dockTracks(tree));
  return { panes, dividers };
}
function dockRatio(tree, path, ratio) {
  if (!tree || own(tree, 'id') || !Number.isFinite(ratio)) return tree;
  if (!path.length) return { ...tree, ratio: Math.max(.05, Math.min(.95, ratio)) };
  const [child, ...rest] = path;
  if (!['first', 'second'].includes(child)) return tree;
  return { ...tree, [child]: dockRatio(tree[child], rest, ratio) };
}
function dockEdge(rectangle, x, y) {
  if (rectangle.width <= 0 || rectangle.height <= 0) return null;
  const u = (x - rectangle.x) / rectangle.width, v = (y - rectangle.y) / rectangle.height;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  return [['right', 1 - u], ['left', u], ['bottom', 1 - v], ['top', v]].sort((a, b) => a[1] - b[1])[0][0];
}
// Convert the existing rows/columns grid only when a drag needs a nested tree.
function gridDock(ids, direction, columns = [], rows = []) {
  const chain = (nodes, axis, weights) => {
    if (!nodes.length) return null;
    if (nodes.length === 1) return nodes[0];
    const w = nodes.map((_, i) => weights[i] || 1), total = w.reduce((a, b) => a + b, 0), middle = Math.ceil(nodes.length / 2);
    return { axis, ratio: Math.max(.05, Math.min(.95, w.slice(0, middle).reduce((a, b) => a + b, 0) / total)),
      first: chain(nodes.slice(0, middle), axis, w.slice(0, middle)), second: chain(nodes.slice(middle), axis, w.slice(middle)) };
  };
  const count = direction === 'rows' ? 1 : Math.min(2, ids.length), groups = [];
  for (let i = 0; i < ids.length; i += Math.max(1, count)) groups.push(chain(ids.slice(i, i + count).map(id => ({ id })), 'columns', columns));
  return chain(groups, 'rows', rows);
}
function dockSnapshot(tree, ids) {
  const indexes = new Map(ids.map((id, index) => [id, index]));
  const selected = mapDock(tree, id => indexes.get(id));
  const encode = node => own(node, 'id') ? { tabIndex: node.id } : { axis: node.axis, ratio: node.ratio, first: encode(node.first), second: encode(node.second) };
  return selected && dockIds(selected).length > 1 ? encode(selected) : null;
}
function normalizeDockSnapshot(input, count) {
  const invalid = () => { throw Object.assign(new Error('드래그 분할 배치가 올바르지 않습니다.'), { code: 'ERR_VALIDATION' }); };
  const seen = new Set(); let nodes = 0;
  const read = (node, depth) => {
    if (++nodes > 127 || depth > 24 || !node || typeof node !== 'object' || Array.isArray(node) || ![Object.prototype, null].includes(Object.getPrototypeOf(node))) invalid();
    if (own(node, 'tabIndex')) {
      if (!Number.isInteger(node.tabIndex) || node.tabIndex < 0 || node.tabIndex >= count || seen.has(node.tabIndex)) invalid();
      seen.add(node.tabIndex); return { tabIndex: node.tabIndex };
    }
    if (!AXES.includes(node.axis) || !Number.isFinite(node.ratio) || node.ratio < .05 || node.ratio > .95 || !own(node, 'first') || !own(node, 'second')) invalid();
    return { axis: node.axis, ratio: node.ratio, first: read(node.first, depth + 1), second: read(node.second, depth + 1) };
  };
  const result = read(input, 0); if (seen.size < 2) invalid(); return result;
}
function restoreDock(snapshot, ids) {
  if (!snapshot) return null;
  const read = node => own(node, 'tabIndex') ? { id: node.tabIndex } : { ...node, first: read(node.first), second: read(node.second) };
  return mapDock(read(snapshot), index => ids[index] ?? null);
}

function dockTreeAxis(tree) {
  return tree && !own(tree, 'id') && AXES.includes(tree.axis) ? tree.axis : null;
}

const NEIGHBOR_RECT = { x: 0, y: 0, width: 1000, height: 1000 };
function findNeighborPane(tree, currentId, direction, rectangle = NEIGHBOR_RECT, gap = 4) {
  const horizontal = direction === 'left' || direction === 'right';
  if (!horizontal && direction !== 'up' && direction !== 'down') return null;
  const box = rectangle && { x: rectangle.x ?? rectangle.left ?? 0, y: rectangle.y ?? rectangle.top ?? 0, width: rectangle.width, height: rectangle.height };
  if (!box || !Object.values(box).every(Number.isFinite) || box.width <= 0 || box.height <= 0 || !Number.isFinite(gap) || gap < 0) return null;
  const { panes } = projectDock(tree, box, gap);
  const origin = panes.find(pane => pane.id === currentId);
  if (!origin || origin.width <= 0 || origin.height <= 0) return null;
  const along = horizontal ? 'x' : 'y', across = horizontal ? 'y' : 'x';
  const extent = horizontal ? 'width' : 'height', crossExtent = horizontal ? 'height' : 'width';
  const forward = direction === 'right' || direction === 'down';
  const epsilon = 1e-7;
  let best = null, bestScore = null;
  for (const pane of panes) {
    if (pane === origin || pane.width <= 0 || pane.height <= 0) continue;
    const distance = forward ? pane[along] - origin[along] - origin[extent] : origin[along] - pane[along] - pane[extent];
    if (distance < -epsilon) continue;
    const intersection = Math.min(pane[across] + pane[crossExtent], origin[across] + origin[crossExtent]) - Math.max(pane[across], origin[across]);
    // Keep a shared edge ahead of diagonal candidates. On the same edge
    // prefer the closest aligned centre, then preserve projection order.
    const score = [intersection > epsilon ? 0 : 1, Math.max(0, distance), Math.max(0, -intersection),
      Math.abs(pane[across] + pane[crossExtent] / 2 - origin[across] - origin[crossExtent] / 2)];
    let better = !bestScore;
    if (bestScore) {
      for (let i = 0; i < score.length; i++) {
        if (Math.abs(score[i] - bestScore[i]) <= epsilon) continue;
        better = score[i] < bestScore[i];
        break;
      }
    }
    if (better) { best = pane; bestScore = score; }
  }
  return best ? best.id : null;
}

const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function normalizeAxisRatios(input) {
  const result = {};
  if (!isRecord(input)) return result;
  for (const axis of AXES) {
    if (!own(input, axis)) continue;
    const ratio = input[axis];
    if (Number.isFinite(ratio) && ratio >= .05 && ratio <= .95) result[axis] = ratio;
  }
  return result;
}

const MAX_SPLIT_GROUPS = 32;
function normalizeSplitGroups(input, count) {
  const invalid = () => { throw Object.assign(new Error('분할 탭 배치가 올바르지 않습니다.'), { code: 'ERR_VALIDATION' }); };
  if (!Array.isArray(input) || input.length > MAX_SPLIT_GROUPS || !Number.isSafeInteger(count) || count < 0) invalid();
  const seen = new Set(), groups = [];
  const checkLeaves = node => {
    if (!own(node, 'tabIndex')) { checkLeaves(node.first); checkLeaves(node.second); return; }
    if (seen.has(node.tabIndex)) invalid();
    seen.add(node.tabIndex);
  };
  for (const item of input) {
    if (!isRecord(item) || !own(item, 'layout')) invalid();
    const layout = normalizeDockSnapshot(item.layout, count);
    checkLeaves(layout);
    const axisRatios = own(item, 'axisRatios') ? normalizeAxisRatios(item.axisRatios) : {};
    groups.push(Object.keys(axisRatios).length ? { layout, axisRatios } : { layout });
  }
  return groups;
}

module.exports = { DOCK_MIN_PANE, dockIds, mapDock, replaceDock, dockMove, projectDock, dockRatio, dockEdge, gridDock, dockSnapshot, normalizeDockSnapshot, restoreDock,
  findNeighborPane, normalizeAxisRatios, normalizeSplitGroups, dockTreeAxis };
