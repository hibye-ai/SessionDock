import { DOCK_MIN_PANE, dockIds, dockMove, projectDock, dockRatio, dockEdge, normalizeDockSnapshot, dockSnapshot } from './terminal-docking.cjs';

const TYPE = 'application/x-sessiondock-tab';
const SESSION_TYPE = 'application/x-sessiondock-session';
const LABELS = { left: '왼쪽에 분할', right: '오른쪽에 분할', top: '위에 분할', bottom: '아래에 분할' };
const place = (node, r) => { for (const [property, key] of [['left', 'x'], ['top', 'y'], ['width', 'width'], ['height', 'height']]) node.style[property] = `${r[key]}px`; };
const clearPaneGeometry = pane => { for (const key of ['left', 'top', 'width', 'height']) pane.style.removeProperty(key); };
function ratioAt(tree, path) {
  for (const part of path) tree = tree?.[part];
  return tree?.ratio;
}
function clampDividerRatio(value, { minRatio, maxRatio }) {
  return Math.max(minRatio, Math.min(maxRatio, value));
}

export function installTerminalDockUI(ctx) {
  const root = document.getElementById('terminal-panes');
  const preview = document.createElement('div'); preview.className = 'terminal-dock-preview hidden';
  preview.setAttribute('aria-hidden', 'true'); preview.append(document.createElement('span')); root.append(preview);
  let frame = null, dividerDrag = null, lastPreview = null;
  let pendingRatio = null, resizePending = false, dividerIndex = new Map();
  const dividerNodes = new Map();
  let structure = [], structureGeneration = 0;
  const groupId = () => typeof ctx.activeGroupId === 'function' ? ctx.activeGroupId() : null;
  function cancelDividerDrag() {
    const drag = dividerDrag;
    dividerDrag = null;
    if (drag?.divider.hasPointerCapture?.(drag.pointerId)) {
      try { drag.divider.releasePointerCapture(drag.pointerId); } catch { /* pointer ended */ }
    }
  }
  function syncStructure(tree) {
    // Ratios are deliberately absent. The same path/axis can still refer to
    // different panes after a close, drop, or workspace change.
    const next = [groupId()];
    const visit = node => {
      if (!node) { next.push(null); return; }
      if (Object.hasOwn(node, 'id')) { next.push('pane', node.id); return; }
      next.push('split', node.axis); visit(node.first); visit(node.second);
    };
    visit(tree);
    if (next.length === structure.length && next.every((value, i) => value === structure[i])) return false;
    structure = next;
    structureGeneration++;
    pendingRatio = null;
    cancelDividerDrag();
    return true;
  }
  const clearPreview = () => { lastPreview = null; preview.classList.add('hidden'); delete preview.dataset.edge; delete preview.dataset.sourceId; };
  const canDrag = () => !!ctx.dragId?.() && ctx.connections().has(ctx.dragId());
  const hasType = (event, type) => Array.from(event.dataTransfer?.types || []).includes(type);
  const available = record => !!record && !record.closing && !record.closePending;
  const targetPane = event => {
    const pane = event.target.closest?.('.terminal-pane');
    return pane && !pane.classList.contains('hidden') && root.contains(pane) ? pane : null;
  };
  const candidateBasis = target => ctx.tree() || (ctx.split?.() ? ctx.legacyTree?.() : null) || { id: target };
  const projectMove = (basis, source, target, edge) => {
    const tree = dockMove(basis, source, target, edge);
    if (!tree) return null;
    const ids = dockIds(tree);
    try { normalizeDockSnapshot(dockSnapshot(tree, ids), ids.length); } catch { return null; }
    const { panes } = projectDock(tree, { x: 0, y: 0, width: root.clientWidth, height: root.clientHeight });
    const area = panes.find(pane => pane.id === source);
    return area && !panes.some(pane => pane.width < DOCK_MIN_PANE.width || pane.height < DOCK_MIN_PANE.height) ? { tree, area } : null;
  };
  const sessionPlan = event => {
    const sessionId = ctx.sessionDragId?.();
    if (!sessionId || !ctx.sessionExists(sessionId) || document.querySelector('dialog[open]') || !hasType(event, SESSION_TYPE)) return null;
    const pane = targetPane(event);
    if (!pane) return null;
    const target = pane.dataset.connectionId;
    if (!available(ctx.connections().get(target))) return null;
    const rect = pane.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    if (!rect.width || !rect.height || x < 0 || x > 1 || y < 0 || y > 1) return null;
    const source = '@new-session', edge = x > .22 && x < .78 && y > .22 && y < .78 ? 'center' :
      dockEdge({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }, event.clientX, event.clientY);
    if (edge === 'center') return { sessionId, source, target, edge, tree: null,
      area: { x: 0, y: 0, width: root.clientWidth, height: root.clientHeight } };
    const basis = candidateBasis(target), move = projectMove(basis, source, target, edge);
    return move && { sessionId, source, target, edge, basis, groupId: groupId(), ...move };
  };
  const plan = event => {
    if (!canDrag() || !hasType(event, TYPE) || document.querySelector('dialog[open]')) return null;
    const source = ctx.dragId(), connections = ctx.connections();
    if (connections.size < 2 || !available(connections.get(source))) return null;
    const pane = targetPane(event);
    if (!pane) return null;
    let target = pane.dataset.connectionId, basis = candidateBasis(target);
    if (target === source && !ctx.split?.() && !ctx.tree()) {
      // Null from a group-aware caller means there is no eligible neighbor.
      // Never fall back to taking a pane that belongs to another split tab.
      target = typeof ctx.fallbackTarget === 'function' ? ctx.fallbackTarget(source) :
        [...connections.keys()].find(id => id !== source);
      basis = { id: target };
    }
    if (target === source || !available(connections.get(target))) return null;
    const p = pane.getBoundingClientRect();
    const edge = dockEdge({ x: p.left, y: p.top, width: p.width, height: p.height }, event.clientX, event.clientY);
    const move = projectMove(basis, source, target, edge);
    return move && { source, target, edge, ...move };
  };
  const showPreview = action => {
    if (!action) { clearPreview(); return; }
    lastPreview = action;
    place(preview, action.area); preview.dataset.edge = action.edge; preview.dataset.sourceId = action.source;
    preview.firstChild.textContent = action.sessionId?(action.edge==='center'?'새 탭으로 연결':LABELS[action.edge]+'하여 연결'):LABELS[action.edge]; preview.classList.remove('hidden');
  };
  root.addEventListener('dragover', event => {
    const action = ctx.sessionDragId?.()?sessionPlan(event):plan(event); showPreview(action);
    if (action) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = action.sessionId?'copy':'move'; }
  });
  root.addEventListener('drop', event => {
    const pending = lastPreview, action = ctx.sessionDragId?.()?sessionPlan(event):plan(event); clearPreview();
    if (!pending || !action || pending.sessionId !== action.sessionId || pending.source !== action.source ||
      pending.target !== action.target || pending.groupId !== action.groupId || JSON.stringify(pending.tree) !== JSON.stringify(action.tree)
      || ['x', 'y', 'width', 'height'].some(key => Math.abs(pending.area[key] - action.area[key]) > 1)) return;
    event.preventDefault(); event.stopPropagation();
    const { target, edge } = action;
    if (action.sessionId) {
      ctx.endSessionDrag();
      Promise.resolve().then(() => ctx.openSession(action.sessionId)).then(id => {
        if (!id || edge === 'center') return; // Center never changes any split.
        const connections = ctx.connections();
        if (!available(connections.get(id)) || !available(connections.get(target))) return;
        // Connecting may activate a fresh tab. Resolve the original target,
        // not whichever tab happens to be active when the IPC finishes.
        const targetGroup = ctx.groupIdForConnection?.(target);
        if (action.groupId != null && targetGroup != null && targetGroup !== action.groupId) return;
        const current = ctx.tree();
        const basis = typeof ctx.treeForConnection === 'function' ? ctx.treeForConnection(target) || { id: target } :
          dockIds(current).includes(target) ? current : action.basis;
        if (dockIds(basis).some(key => !available(connections.get(key)))) return;
        const move = projectMove(basis, id, target, edge);
        if (move) ctx.commit(move.tree, id, { targetId: target, originalSourceId: id, edge });
      }).catch(ctx.onError);
      return;
    }
    try { ctx.commit(action.tree, action.source, { targetId: target, originalSourceId: action.source, edge }); }
    finally { ctx.endDrag(); }
  });
  document.addEventListener('dragover', event => { if (!root.contains(event.target)) clearPreview(); }, true);
  root.addEventListener('dragleave', event => {
    const r = root.getBoundingClientRect();
    if (event.clientX <= r.left || event.clientX >= r.right || event.clientY <= r.top || event.clientY >= r.bottom) clearPreview();
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') {if(canDrag())ctx.endDrag();if(ctx.sessionDragId?.())ctx.endSessionDrag();clearPreview();} }, true);
  window.addEventListener('blur', () => { if (canDrag()) ctx.endDrag();if(ctx.sessionDragId?.())ctx.endSessionDrag(); });
  function viewportChanged(width = root.clientWidth, height = root.clientHeight) {
    const previous = dividerIndex.get('[]')?.parent;
    return previous && (width !== previous.width || height !== previous.height);
  }
  function inputDivider(key) {
    // A key or pointerdown can arrive before the resize frame.
    if (viewportChanged()) { resizePending = false; renderLayout(); }
    return dividerIndex.get(key);
  }
  // Resize and pointer delivery share one frame. Keep the last movement even
  // if pointerup/lostpointercapture arrives before that frame is delivered.
  function schedule() {
    if (frame != null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const tree = ctx.tree(), changed = syncStructure(tree);
      // Keep a completed gesture, but never persist a captured drag computed
      // against stale geometry. A resize notification alone is not a change.
      const interrupted = dividerDrag && viewportChanged();
      const pending = interrupted ? null : pendingRatio, resize = resizePending || interrupted;
      pendingRatio = null;
      resizePending = false;
      const apply = tree && pending && pending.generation === structureGeneration &&
        ratioAt(tree, pending.path) === pending.baseRatio;
      if (apply) ctx.setTree(dockRatio(tree, pending.path, pending.value));
      if (apply || (tree && resize) || changed) renderLayout(resize || changed, true);
    });
  }
  new ResizeObserver(() => { clearPreview(); resizePending = true; schedule(); }).observe(root);

  function updateRatio(path, value) {
    const tree = ctx.tree();
    if (!tree) return;
    pendingRatio = null; // immediate keyboard/reset action supersedes a drag
    if (ratioAt(tree, path) === value) return;
    ctx.setTree(dockRatio(tree, path, value));
    renderLayout(false);
  }

  function createDivider(key, axis) {
    const divider = document.createElement('div');
    const columns = axis === 'columns';
    divider.className = 'split-divider dock-divider';
    divider.tabIndex = 0;
    divider.dataset.axis = axis;
    divider.dataset.dockPath = key;
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-orientation', columns ? 'vertical' : 'horizontal');
    divider.setAttribute('aria-label', columns ? '좌우 분할 크기' : '상하 분할 크기');
    divider.title = '드래그해 크기 조절 · 두 번 클릭하면 같은 크기로';
    divider.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !ctx.tree() || dividerDrag) return;
      if (syncStructure(ctx.tree())) { renderLayout(true, true); return; }
      const current = inputDivider(key);
      if (!current || current.minRatio === current.maxRatio) return;
      event.preventDefault();
      dividerDrag = { divider, pointerId: event.pointerId, generation: structureGeneration,
        path: current.path, start: columns ? event.clientX : event.clientY,
        ratio: pendingRatio?.key === key ? pendingRatio.value : current.displayRatio, area: current };
      divider.setPointerCapture(event.pointerId);
    });
    const dragging = event => dividerDrag?.divider === divider && dividerDrag.pointerId === event.pointerId;
    divider.addEventListener('pointermove', event => {
      if (!dragging(event)) return;
      const delta = (columns ? event.clientX : event.clientY) - dividerDrag.start;
      const area = dividerDrag.area;
      const value = clampDividerRatio(dividerDrag.ratio + delta / area.available, area);
      // Pressing against a bound must not replace a more extreme saved ratio.
      if (value === dividerIndex.get(key)?.displayRatio) { pendingRatio = null; return; }
      pendingRatio = { key, generation: dividerDrag.generation, path: dividerDrag.path, value,
        baseRatio: ratioAt(ctx.tree(), dividerDrag.path) };
      schedule();
    });
    const finish = event => {
      if (!dragging(event)) return;
      if (viewportChanged()) {
        pendingRatio = null;
        resizePending = true;
        cancelDividerDrag();
        schedule();
        return;
      }
      dividerDrag = null;
    };
    divider.addEventListener('pointerup', finish);
    divider.addEventListener('pointercancel', finish);
    divider.addEventListener('lostpointercapture', finish);
    divider.addEventListener('keydown', event => {
      // Modified arrows belong to the app's pane-navigation shortcuts.
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
        || event.isComposing || event.keyCode === 229) return;
      const keys = columns ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (!keys.includes(event.key)) return;
      const current = inputDivider(key);
      if (!current) return;
      event.preventDefault();
      const ratio = pendingRatio?.key === key ? pendingRatio.value : current.displayRatio;
      const value = clampDividerRatio(ratio + (event.key === keys[0] ? -.025 : .025), current);
      if (value === current.displayRatio) { pendingRatio = null; return; }
      updateRatio(current.path, value);
    });
    divider.addEventListener('dblclick', () => {
      const current = dividerIndex.get(key);
      if (current) updateRatio(current.path, .5);
    });
    return divider;
  }

  function renderLayout(rebuild = true, structureChecked = false) {
    const tree = ctx.tree();
    if (!structureChecked && syncStructure(tree)) rebuild = true;
    if (!tree) {
      // Leaving a split clears only its owned dividers and the currently
      // visible standalone pane's geometry; a hidden group stays untouched.
      for (const node of dividerNodes.values()) node.remove();
      dividerNodes.clear(); dividerIndex.clear();
      if (!ctx.split?.()) for (const c of ctx.connections().values()) {
        if (root.contains(c.pane) && !c.pane.classList.contains('hidden')) clearPaneGeometry(c.pane);
      }
      return;
    }
    const width = root.clientWidth, height = root.clientHeight;
    if (dividerDrag && viewportChanged(width, height)) { pendingRatio = null; cancelDividerDrag(); }
    dividerIndex = new Map();
    const layout = projectDock(tree, { x: 0, y: 0, width, height }, 4, [], dividerIndex);
    const connections = ctx.connections();
    for (const area of layout.panes) { const c = connections.get(area.id); if (c) place(c.pane, area); }
    if (rebuild) {
      // Remove legacy grid separators, not focused/captured dock separators.
      root.querySelectorAll('.split-divider').forEach(node => {
        if (dividerNodes.get(node.dataset.dockPath) !== node) node.remove();
      });
      for (const [key, node] of dividerNodes) {
        if (dividerIndex.get(key)?.axis === node.dataset.axis) continue;
        if (dividerDrag?.divider === node) dividerDrag = null;
        node.remove();
        dividerNodes.delete(key);
      }
    }
    for (const [key, area] of dividerIndex) {
      let node = dividerNodes.get(key);
      if (!node) {
        node = createDivider(key, area.axis);
        dividerNodes.set(key, node);
        root.append(node);
      } else if (rebuild && !root.contains(node)) root.append(node);
      place(node, area);
      node.setAttribute('aria-valuemin', String(Math.round(area.minRatio * 100)));
      node.setAttribute('aria-valuemax', String(Math.round(area.maxRatio * 100)));
      node.setAttribute('aria-valuenow', String(Math.round(area.displayRatio * 100)));
    }
    ctx.fit();
  }
  return {
    clearPreview, renderLayout,
    startDrag(event, id, meta) {
      const c = ctx.connections().get(id);
      if (!available(c) || !event.dataTransfer ||
          event.target.closest?.('.tab-close, .pane-detach, .pane-unsplit, .pane-close')) { event.preventDefault(); return; }
      ctx.setDragId(id, meta); clearPreview();
      event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData(TYPE, 'move');
      event.currentTarget.classList.add('dragging');
    },
    reset() {
      if (frame != null) cancelAnimationFrame(frame);
      frame = null; pendingRatio = null; resizePending = false;
      structure = []; structureGeneration++;
      cancelDividerDrag();
      dividerNodes.clear(); dividerIndex.clear();
      clearPreview(); root.querySelectorAll('.dock-divider').forEach(node => node.remove());
      for (const c of ctx.connections().values()) clearPaneGeometry(c.pane);
    }
  };
}
