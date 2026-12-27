const TYPE = 'application/x-sessiondock-tab';
const GROUP_TYPE = 'application/x-sessiondock-split-group';
const strips = new WeakMap();

const selected = (value, expected, empty) => !empty && expected != null && value === String(expected);
const tabOf = element => element?.closest?.('.terminal-tab');
const isGroupDrag = event => Array.from(event.dataTransfer?.types || []).includes(GROUP_TYPE);
const byId = connections => Array.isArray(connections) ? new Map(connections.map(c => [c.id, c])) : connections;

function paintIcon(element, icon, name, fallback = '') {
  const value = icon?.(name);
  if (typeof value === 'string' && value) element.innerHTML = value; // App-owned SVG only.
  else if (value?.nodeType) element.append(value);
  else element.textContent = fallback;
}

function applySelection(tab, active) {
  tab.classList.toggle('active', active);
  tab.tabIndex = active ? 0 : -1;
  tab.setAttribute('aria-selected', String(active));
}

// Focused terminal and explicit multi-send membership are independent states.
// Keep aria-selected for the active terminal; expose membership in the name.
export function syncCommandMembership(tab, included) {
  tab.classList.toggle('command-selected', included);
  const label = tab.dataset.baseAriaLabel;
  tab.setAttribute('aria-label', included ? label + ' · 전송 그룹 포함' : label);
}

export function syncSplitTabSelection(tabsEl, { activeId, activeGroupId, emptyWorkspace }) {
  let activeTab;
  for (const tab of tabsEl.querySelectorAll('.terminal-tab')) {
    const active = selected(tab.dataset.connectionId, activeId, emptyWorkspace);
    applySelection(tab, active);
    if (active) activeTab = tab;
  }
  for (const group of tabsEl.querySelectorAll('.split-tab-group')) {
    group.classList.toggle('active', selected(group.dataset.groupId, activeGroupId, emptyWorkspace));
  }
  activeTab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

function installStrip(tabsEl) {
  const state = { options: {}, membership: new Map(), groups: new Map(), marker: null, localGroup: null };
  state.clear = () => {
    if (state.marker) delete state.marker.dataset.dropSide;
    state.marker = null;
    tabsEl.classList.remove('detach-drop-target');
  };
  state.drag = event => {
    if (isGroupDrag(event)) return null;
    const value = state.options.getDragState?.();
    const id = typeof value === 'object' && value !== null
      ? value.fromId ?? value.id ?? value.connectionId ?? value.dragId ?? value.sourceId : value;
    const member = id == null ? null : state.membership.get(String(id));
    const types = event.dataTransfer?.types;
    if (!member || (types?.length && !Array.from(types).includes(TYPE))) return null;
    return { id: member.id, fromSplit: value?.fromSplit ?? member.fromSplit };
  };
  state.groupDrag = event => {
    if (!isGroupDrag(event)) return null;
    const value = state.options.getGroupDragState?.();
    const id = typeof value === 'object' && value !== null ? value.fromGroupId ?? value.groupId ?? value.id : value;
    // HTML dragover may expose types but protect the payload until drop.
    const local = state.localGroup;
    const localId = local && tabsEl.contains(local.container) ? local.id : null;
    const from = id || event.dataTransfer?.getData?.(GROUP_TYPE) || localId;
    return from == null ? null : state.groups.get(String(from)) ?? null;
  };
  tabsEl.addEventListener('dragover', event => {
    if (event.target !== tabsEl) return;
    state.clear();
    const drag = state.drag(event);
    if (!drag?.fromSplit || !state.options.onDropDetachToStrip) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    tabsEl.classList.add('detach-drop-target');
  });
  tabsEl.addEventListener('drop', event => {
    if (event.target !== tabsEl) return;
    const drag = state.drag(event);
    state.clear();
    if (!drag?.fromSplit || !state.options.onDropDetachToStrip) return;
    event.preventDefault();
    event.stopPropagation();
    state.options.onDropDetachToStrip(drag.id);
  });
  tabsEl.addEventListener('dragleave', event => {
    if (!tabsEl.contains(event.relatedTarget)) state.clear();
  });
  tabsEl.addEventListener('dragend', state.clear);
  strips.set(tabsEl, state);
  return state;
}

function dropZone(element, state, targetId, drop, accept = () => true, targetGroupId = null) {
  const handles = event => isGroupDrag(event) ? targetGroupId != null : accept(event);
  const action = event => {
    const group = isGroupDrag(event);
    const from = group ? state.groupDrag(event) : state.drag(event)?.id;
    const target = group ? targetGroupId : targetId;
    const callback = group ? state.options.onReorderGroup : drop;
    if (from == null || from === target || !callback) return null;
    const { left, width } = element.getBoundingClientRect();
    const after = event.clientX >= left + width / 2;
    return { after, commit: () => group ? state.options.onReorderGroup(from, target, after) : callback(from, after) };
  };
  element.addEventListener('dragover', event => {
    if (!handles(event)) return;
    const plan = action(event);
    state.clear();
    if (!plan) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    element.dataset.dropSide = plan.after ? 'after' : 'before';
    state.marker = element;
  });
  element.addEventListener('drop', event => {
    if (!handles(event)) return;
    const plan = action(event);
    state.clear();
    if (!plan) return;
    event.preventDefault();
    event.stopPropagation();
    plan.commit();
  });
  element.addEventListener('dragleave', event => {
    if (state.marker === element && !element.contains(event.relatedTarget)) state.clear();
  });
}

function makeBadge(doc, options, state, group, panes, container, label) {
  const badge = doc.createElement('button');
  badge.type = 'button';
  badge.className = 'split-tab-badge';
  badge.tabIndex = -1;
  badge.draggable = true;
  badge.title = `${group.axis === 'rows' ? '상하' : '좌우'} 분할 탭 (${panes.length}개) · 클릭해 활성화 · 드래그해 순서 이동 · 우클릭 메뉴`;
  badge.setAttribute('aria-label', label);
  paintIcon(badge, options.icon, group.axis === 'rows' ? 'splitRows' : 'split', group.axis === 'rows' ? '⊟' : '◫');
  badge.addEventListener('click', () => {
    if (options.onActivateGroup) options.onActivateGroup(group.id);
    else options.onActivate?.(group.activeId ?? panes[0].id);
  });
  badge.addEventListener('contextmenu', event => {
    if (!options.onGroupContextMenu) return;
    event.preventDefault();
    options.onGroupContextMenu(event, group, badge);
  });
  badge.addEventListener('dragstart', event => {
    if (!event.dataTransfer) { event.preventDefault(); return; }
    state.clear();
    container.classList.add('dragging');
    state.localGroup = { id: group.id, container };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(GROUP_TYPE, String(group.id));
    options.onGroupDragStart?.(event, group.id);
  });
  badge.addEventListener('dragend', event => {
    container.classList.remove('dragging');
    if (state.localGroup?.container === container) state.localGroup = null;
    state.clear();
    options.onDragEnd?.(event, group.id);
  });
  return badge;
}

function tabView(connection, id, tabVisualState) {
  const result = tabVisualState?.(connection);
  const view = typeof result === 'string' ? { className: result } : result || {};
  const name = String(view.name ?? connection.displayName ?? connection.name ?? connection.session?.name ??
    connection.profile?.name ?? connection.session?.host ?? connection.host ?? id);
  const status = view.key ?? view.status ?? view.state ?? view.className ?? connection.status ?? '';
  const classes = new Set([status, view.className, ...(Array.isArray(view.classes) ? view.classes : [])]
    .filter(value => typeof value === 'string').flatMap(value => value.split(/\s+/)).filter(value => /^[a-z0-9_-]+$/i.test(value)));
  if (view.commandSelected ?? connection.commandSelected) classes.add('command-selected');
  if (view.automationRunning ?? connection.automationRunning) classes.add('automation-running');
  return { name, classes: [...classes], statusLabel: view.statusLabel ?? view.stateLabel ?? view.label,
    title: view.title ?? name, ariaLabel: view.ariaLabel ?? name };
}

function makeTab(doc, options, state, connection, id, groupId, split, view) {
  const tab = doc.createElement('button');
  tab.type = 'button';
  tab.className = 'terminal-tab';
  tab.classList.add(...view.classes);
  if (split) tab.classList.add('in-split-group');
  tab.dataset.connectionId = String(id);
  tab.dataset.groupId = String(groupId);
  tab.setAttribute('role', 'tab');
  tab.dataset.baseAriaLabel = view.ariaLabel;
  syncCommandMembership(tab, view.classes.includes('command-selected'));
  tab.title = view.title;
  tab.draggable = !connection.closing && !connection.closePending;
  applySelection(tab, selected(String(id), options.activeId, options.emptyWorkspace));

  const dot = doc.createElement('span'); dot.className = 'tiny-dot'; dot.setAttribute('aria-hidden', 'true');
  const label = doc.createElement('span'); label.className = 'tab-label'; label.textContent = view.name;
  const mark = doc.createElement('span'); mark.className = 'tab-group-mark'; mark.textContent = '✓';
  mark.setAttribute('aria-hidden', 'true'); mark.title = '명령 전송 그룹에 선택됨';
  tab.append(dot, label, mark);
  if (view.statusLabel) {
    const status = doc.createElement('span'); status.className = 'tab-state-label'; status.textContent = view.statusLabel;
    tab.append(status);
  }
  const close = doc.createElement('span'); close.className = 'tab-close'; close.title = '탭 닫기';
  close.setAttribute('role', 'button');
  close.setAttribute('aria-label', view.name + ' 탭 닫기');
  paintIcon(close, options.icon, 'close', '×');
  close.addEventListener('click', event => {
    event.preventDefault(); event.stopPropagation(); options.onClose?.(id, event);
  });
  tab.append(close);

  tab.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey) options.onToggleCommandSelect?.(connection, tab);
    else options.onActivate?.(id);
  });
  tab.addEventListener('contextmenu', event => {
    if (!options.onContextMenu) return;
    event.preventDefault(); options.onContextMenu(event, connection, tab);
  });
  tab.addEventListener('dragstart', event => {
    if (!tab.draggable || event.target.closest?.('.tab-close')) { event.preventDefault(); return; }
    state.clear();
    if (split) options.onDragStart?.(event, id, { groupId, fromSplit: true });
    else options.onDragStart?.(event, id);
  });
  tab.addEventListener('dragend', event => { state.clear(); options.onDragEnd?.(event, id); });
  dropZone(tab, state, id, options.onDropOnTab && ((from, after) => options.onDropOnTab(from, id, after)),
    undefined, split ? null : groupId);
  return tab;
}

export function renderSplitTabBar(options) {
  const { tabsEl, tabbarEl, groups, connections } = options;
  const doc = tabsEl.ownerDocument;
  const focused = tabOf(doc.activeElement);
  const focusedInStrip = focused && tabsEl.contains(focused) ? focused : null;
  const scroll = tabsEl.scrollLeft;
  const state = strips.get(tabsEl) || installStrip(tabsEl);
  state.clear();
  state.options = options;
  state.membership = new Map();
  state.groups = new Map();

  const records = byId(connections);
  const fragment = doc.createDocumentFragment(), tabs = new Map();
  for (const group of groups) {
    const panes = group.paneIds.flatMap(id => {
      const connection = records?.get?.(id);
      return connection ? [{ id, connection, view: tabView(connection, id, options.tabVisualState) }] : [];
    });
    if (!panes.length) continue;
    state.groups.set(String(group.id), group.id);
    const split = !!group.isSplit && panes.length > 1;
    let container = fragment;
    if (split) {
      container = doc.createElement('div');
      container.className = 'split-tab-group';
      container.dataset.groupId = String(group.id);
      container.dataset.splitAxis = group.axis || 'columns';
      container.dataset.paneCount = String(panes.length);
      container.setAttribute('role', 'group');
      const label = '분할 탭 · ' + panes.map(pane => pane.view.name).join(', ');
      container.setAttribute('aria-label', label);
      container.classList.toggle('active', selected(String(group.id), options.activeGroupId, options.emptyWorkspace));
      container.append(makeBadge(doc, options, state, group, panes, container, label));
      fragment.append(container);
      const target = panes.some(pane => pane.id === group.activeId) ? group.activeId : panes[0].id;
      const drop = options.onDropOnGroup ? (from, after) => options.onDropOnGroup(from, group.id, after) :
        options.onDropOnTab && ((from, after) => options.onDropOnTab(from, target, after));
      dropZone(container, state, options.onDropOnGroup ? null : target, drop, event => !tabOf(event.target), group.id);
    }
    for (const { id, connection, view } of panes) {
      const tab = makeTab(doc, options, state, connection, id, group.id, split, view);
      tabs.set(String(id), tab);
      state.membership.set(String(id), { id, fromSplit: split });
      container.append(tab);
    }
  }
  tabsEl.replaceChildren(fragment);
  if (state.localGroup && !tabsEl.contains(state.localGroup.container)) state.localGroup = null;
  tabbarEl?.classList.toggle('hidden', !tabs.size);
  if (focusedInStrip) {
    // A reconnect may have replaced the ID of the focused active tab. Never
    // move focus into the strip when the user was elsewhere (e.g. typing).
    const replacement = tabs.get(focusedInStrip.dataset.connectionId) ||
      (focusedInStrip.classList.contains('active') && !options.emptyWorkspace ? tabs.get(String(options.activeId)) : null);
    replacement?.focus?.({ preventScroll: true });
  }
  tabsEl.scrollLeft = scroll;
  options.onUpdateControls?.();
}
