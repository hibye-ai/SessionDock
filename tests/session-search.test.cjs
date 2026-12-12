'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionFinder } = require('../src/renderer/session-finder.cjs');
const { SessionTreeModel, viewportRange } = require('../src/renderer/session-tree-model.cjs');

const sessions = [
  { id: 'a', name: '서울-A', host: 'FE80::1', username: 'Admin', folder: '서울/동', tags: ['백업'], favorite: true },
  { id: 'b', name: '서울_A', host: 'box', username: '', folder: '', protocol: 'telnet' },
  { id: 'c', name: '서울 A', host: 'box', username: 'guest', folder: '동', sharedSourceId: 's', port: 2200 }
];

test('quick address preserves exact aliases, protocol boundaries and ambiguous normalized names', () => {
  const finder = new SessionFinder(sessions);
  for (const query of ['fe80::1', '[fe80::1]:22', 'Admin@FE80::1', 'admin@[fe80::1]:22', 'SSH://Admin@[fe80::1]:22']) {
    assert.deepEqual(finder.search(query).exactIds, ['a']);
  }
  assert.deepEqual(finder.search('ssh://[fe80::1]:22').exactIds, []);
  assert.deepEqual(finder.search('telnet://box:23').exactIds, ['b']);
  assert.deepEqual(finder.search('box', 12, 'ssh').exactIds, ['c']);
  assert.deepEqual(finder.search('guest@box:2200').exactIds, ['c']);
  assert.deepEqual(finder.search('서울 Ａ', 0), {items: [], total: 3, exactIds: ['a', 'b', 'c']});
  assert.deepEqual(finder.search('백업 서울').items, [sessions[0]]);
});

test('bounded suggestions agree with full sort including duplicate names and exact IDs beyond limit', () => {
  const many = Array.from({length: 300}, (_, i) => ({...sessions[i % 3], id: String(i)}));
  const finder = new SessionFinder(many);
  for (const query of ['서울', 'box', '서울-a', '동', 'admin@fe80::1']) {
    const full = finder.search(query, many.length);
    assert.deepEqual(finder.search(query), {...full, items: full.items.slice(0, 12)});
  }
});

test('tree keeps visible order, folder totals, selection offsets and search through collapsed groups', () => {
  const tree = new SessionTreeModel(sessions, ['빈 폴더'], [{id: 's', name: '공유'}]);
  const all = tree.view();
  assert.equal(all.matchedCount, 3);
  assert.equal(tree.view(), all);
  assert.equal(tree.view({collapsed: new Set(['서울', '@shared/s'])}).matchedCount, 3);
  assert.deepEqual(tree.lastView.sessionIds, ['b']);
  assert.deepEqual(tree.view({search: 'ADMIN', collapsed: new Set(['서울'])}).sessionIds, ['a']);
  assert.deepEqual(tree.view({filter: 'online', online: new Set(['c'])}).sessionIds, ['c']);
  assert.deepEqual(tree.view({filter: 'favorite'}).sessionIds, ['a']);
  assert.deepEqual(tree.view({search: '빈'}).items.map(item => item.node.path), ['빈 폴더']);
  assert.deepEqual(tree.view(), all);
  for (const id of all.sessionIds) {
    const index = all.index.get('session:' + id);
    assert.equal(viewportRange(all.items, all.items[index].offset, 10, 0).start, index);
  }
});

test('tree retains ID-based matching and distinct counts for colliding imported IDs', () => {
  const duplicate = {...sessions[1], id: 'a'};
  const tree = new SessionTreeModel([sessions[0], duplicate]);
  for (const search of ['', 'admin', 'box']) {
    const view = tree.view({search});
    assert.equal(view.matchedCount, 1);
    assert.deepEqual(view.sessionIds, ['a', 'a']);
  }
});
