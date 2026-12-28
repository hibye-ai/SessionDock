'use strict';

// All renderer layout writers share this queue. The backend preserves omitted
// named workspaces, but resets omitted legacy fields, so read/merge inside the
// queue rather than submitting a stale renderer snapshot or a bare patch.
function createLayoutPersistence({ api, onSaved = () => {} }) {
  let pending = Promise.resolve();
  const enqueue = task => {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  };
  const layoutFrom = layout => {
    if (!layout || typeof layout !== 'object' || Array.isArray(layout)) throw new Error('화면 배치 설정을 불러오지 못했습니다.');
    return structuredClone(layout);
  };
  async function readLayout() {
    const layout = typeof api.readLayout === 'function'
      ? await api.readLayout() : (await api.bootstrap())?.settings?.layout;
    return layoutFrom(layout);
  }
  async function commit(current, patch) {
    const next = { ...current, ...structuredClone(patch) };
    // Only explicit collection edits may replace these fields, even when an
    // unrelated settings writer has changed them since our layout read.
    for (const key of ['workspaces', 'selectedWorkspaceId']) {
      if (!Object.hasOwn(patch, key)) delete next[key];
    }
    const saved = await api.saveLayout(next);
    if (!saved || typeof saved !== 'object' || !Array.isArray(saved.workspaces)) throw new Error('저장 응답에 화면 배치 또는 작업공간 목록이 없습니다.');
    onSaved(structuredClone(saved));
    return saved;
  }
  return {
    readData: token => enqueue(() => token ? api.bootstrap(token) : api.bootstrap()), // older callers/tests
    readLayout: () => enqueue(readLayout),
    save(patch) {
      const captured = structuredClone(patch);
      return enqueue(async () => commit(await readLayout(), captured));
    },
    update(change) {
      return enqueue(async () => {
        const current = await readLayout();
        const { patch, result } = change(structuredClone(current));
        const layout = patch === null ? current : await commit(current, patch);
        return { layout, result };
      });
    },
    saveSettings(input) {
      const captured = structuredClone(input);
      return enqueue(async () => {
        const saved = await api.saveSettings(captured);
        onSaved(structuredClone(saved.layout));
        return saved;
      });
    }
  };
}

// Keep fetch selection and compatibility independent of the dialog DOM.
function createOperationsReads({ api }) {
  const narrowReads = typeof api.listSessionsByIds === 'function';
  async function readCredentials(snapshot) {
    const data = snapshot ?? await api.bootstrap();
    // Production bootstrap already includes the same public credential list
    // (plus the local/shared usage data). Old fixtures can omit that field.
    return { data, credentialData: data?.credentials ?? await api.listCredentials() };
  }
  async function readSessions(ids) {
    // Do not silently retry via bootstrap after an actual narrow IPC failure.
    if (!narrowReads) return api.bootstrap();
    return { sessions: await api.listSessionsByIds([...ids]) };
  }
  async function readBulk(ids) {
    if (!narrowReads) return readCredentials();
    const [data, credentialData] = await Promise.all([readSessions(ids), api.listCredentials()]);
    return { data, credentialData };
  }
  return { readCredentials, readSessions, readBulk };
}

// Track missing IDs within a real data version too. Without an explicit
// version preserve the previous recheck for unknown IDs: an old caller may
// replace rows in place while holding the same array and length.
function createSessionIndex(state) {
  const indexes = new WeakMap();
  const empty = [];
  return function stateSessionIndex(ids) {
    const rows = state.sessions || empty;
    const version = state.sessionsVersion ?? state.dataVersion ?? state.version;
    let index = indexes.get(rows);
    if (!index || index.version !== version || index.length !== rows.length
      || ids.some(id => index.positions.has(id) ? index.get(id)?.id !== id : version == null)) {
      const positions = new Map();
      for (let i = 0; i < rows.length; i++) positions.set(rows[i].id, i);
      index = { version, length: rows.length, positions, get: id => rows[positions.get(id)] };
      indexes.set(rows, index);
    }
    return index;
  };
}

module.exports = { createLayoutPersistence, createOperationsReads, createSessionIndex };
