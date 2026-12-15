'use strict';

// Profile data and Korean sort/search keys change on bootstrap, not on scrolling.
class SessionTreeModel {
  constructor(sessions, folders = [], sources = []) {
    this.sessions = new Map();
    for (const session of sessions) this.sessions.set(session.id, session);
    // Preserve ID-based matching even for a malformed snapshot with repeated IDs.
    this.hasDuplicateIds = this.sessions.size !== sessions.length;
    this.root = { children: new Map(), sessions: [] };
    this.folders = new Map();
    const ensure = (path, base = this.root) => {
      let node = base, current = base.path || '';
      for (const part of path.split('/').filter(Boolean)) {
        current = current ? `${current}/${part}` : part;
        if (!node.children.has(part)) {
          const child = { name: part, path: current, children: new Map(), sessions: [], sharedSourceId: base.sharedSourceId || '' };
          node.children.set(part, child); this.folders.set(current, child);
        }
        node = node.children.get(part);
      }
      return node;
    };
    for (const path of folders) ensure(path).explicit = true;
    const sourceById = new Map(sources.map(source => [source.id, source]));
    const shared = new Map();
    const sharedRoot = id => {
      if (!shared.has(id)) {
        const source = sourceById.get(id);
        const node = { name: `공유 · ${source?.name || '세션'}`, path: `@shared/${id}`, sharedSourceId: id, source, children: new Map(), sessions: [], sharedRoot: true };
        shared.set(id, node); this.root.children.set(Symbol(id), node); this.folders.set(node.path, node);
      }
      return shared.get(id);
    };
    for (const source of sources) {
      const root = sharedRoot(source.id);
      for (const path of source.folders || []) ensure(path, root).explicit = true;
    }
    for (const session of sessions) {
      let node;
      if (session.sharedSourceId) node = session.folder ? ensure(session.folder, sharedRoot(session.sharedSourceId)) : sharedRoot(session.sharedSourceId);
      else if (session.folder) node = ensure(session.folder);
      else {
        if (!this.unassigned) {
          this.unassigned = { name: '미분류', path: '', virtual: true, children: new Map(), sessions: [] };
          this.root.children.set(Symbol('unassigned'), this.unassigned); this.folders.set('', this.unassigned);
        }
        node = this.unassigned;
      }
      node.sessions.push(session);
    }
    const compare = SessionTreeModel.collator.compare;
    const sort = node => {
      if (node.sessions.length > 1) node.sessions.sort((a, b) => compare(a.name, b.name));
      if (node.sessions.length) {
        node.searchTexts = node.sessions.map(session =>
          `${session.name} ${session.host} ${session.username} ${session.folder} ${(session.tags || []).join(' ')}`.toLowerCase()
        );
      }
      node.children = [...node.children.values()].sort((a, b) => compare(a.name, b.name));
      let total = node.sessions.length;
      for (const child of node.children) { sort(child); total += child.total; }
      node.total = total;
    };
    sort(this.root);
  }

  view({ filter = 'all', search = '', online = new Set(), collapsed = new Set() } = {}) {
    const text = search.toLowerCase();
    const queryKey = JSON.stringify([filter, text, filter === 'online' ? [...online].sort() : null]);
    let query = queryKey === this.query?.key ? this.query : filter === 'all' && !text ? this.allQuery : null;
    if (!query) {
      // Keep matching rows in folder order so counting and flattening share
      // one scan. An unfiltered query can use the existing arrays directly.
      const all = filter === 'all' && !text;
      const matches = (session, candidate) =>
        (filter !== 'favorite' || session.favorite) &&
        (filter !== 'online' || online.has(session.id)) && candidate.includes(text);
      const matchingIds = !all && this.hasDuplicateIds ? new Set() : null;
      if (matchingIds) {
        const collect = node => {
          node.sessions.forEach((session, i) => {
            if (matches(session, node.searchTexts[i])) matchingIds.add(session.id);
          });
          node.children.forEach(collect);
        };
        collect(this.root);
      }
      const info = new Map();
      const visit = node => {
        const rows = all ? node.sessions : node.sessions.filter((session, i) =>
          matchingIds ? matchingIds.has(session.id) : matches(session, node.searchTexts[i]));
        let count = rows.length, children = false;
        for (const child of node.children) { const result = visit(child); count += result.count; children ||= result.include; }
        const empty = filter === 'all' && ((node.explicit && (!text || node.path.toLowerCase().includes(text))) || (node.sharedRoot && !text));
        const result = { rows, count, include: count > 0 || children || empty }; info.set(node, result); return result;
      };
      const { count } = visit(this.root);
      query = { key: queryKey, matchedCount: all ? this.sessions.size : matchingIds?.size ?? count, info };
      if (filter === 'all' && !text) this.allQuery = query;
    }
    this.query = query;
    const key = `${queryKey}:${search ? '' : JSON.stringify([...collapsed])}`;
    if (this.lastView?.key === key) return this.lastView;
    const items = [], sessionIds = [], index = new Map(); let height = 0;
    const append = item => { item.offset = height; height += item.height; index.set(item.key, items.length); items.push(item); };
    const flatten = (node, depth = 0) => {
      for (const child of node.children) {
        const { count, include } = query.info.get(child); if (!include) continue;
        const closed = !search && collapsed.has(child.path);
        append({ kind: 'folder', key: `folder:${child.path}`, node: child, depth, count, collapsed: closed, height: 26 });
        if (!closed) flatten(child, depth + 1);
      }
      for (const session of query.info.get(node).rows) {
        append({ kind: 'session', key: `session:${session.id}`, session, depth, height: 27 }); sessionIds.push(session.id);
      }
    };
    flatten(this.root);
    return this.lastView = { key, items, sessionIds, index, height, matchedCount: query.matchedCount };
  }
}
SessionTreeModel.collator = new Intl.Collator('ko');

function viewportRange(items, scrollTop, clientHeight, overscan = 10) {
  const lowerBound = value => {
    let low = 0, high = items.length;
    while (low < high) { const mid = (low + high) >>> 1; if (items[mid].offset + items[mid].height <= value) low = mid + 1; else high = mid; }
    return low;
  };
  return { start: Math.max(0, lowerBound(scrollTop) - overscan), end: Math.min(items.length, lowerBound(scrollTop + clientHeight) + overscan + 1) };
}
module.exports = { SessionTreeModel, viewportRange };
