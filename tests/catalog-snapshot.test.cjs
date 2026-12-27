'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionStore } = require('../src/lib/session-store.cjs');

test('only one committed edit can reuse the previous local catalog', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-catalog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  const initial = store.catalogSnapshot();
  const { id } = store.saveSession({ name: '한글', host: '192.0.2.1' });
  const full = store.catalogSnapshot(initial.catalogToken);
  assert.equal(full.sessions.length, 1);
  const saved = store.saveSession({ id, name: '수정' });
  const edit = store.catalogSnapshot(full.catalogToken);
  assert.deepEqual(edit.editedSession, saved);
  assert.equal(edit.sessions, undefined);
  assert.equal('passphraseEncrypted' in saved, false);
  store.saveSession({ id, favorite: true });
  assert.deepEqual(store.catalogSnapshot(full.catalogToken).sessions, store.listSessions());
  const previous = store.catalogSnapshot();
  new SessionStore(root).saveSession({ id, name: '외부' });
  assert.throws(() => store.saveSession({ id, name: '충돌' }));
  assert.deepEqual(store.catalogSnapshot(), previous);
  assert.equal(new SessionStore(root).listSessions()[0].name, '외부');
});

test('single edit checks the original session even within one millisecond', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-edit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(Date, 'now', () => 1800000000000);
  const store = new SessionStore(root);
  const a = store.saveSession({ name: '원본', host: '192.0.2.1' });
  const b = store.saveSession({ name: '다른 장비', host: '192.0.2.2' });
  const draft = { id: a.id, name: '내 입력', expectedUpdatedAt: a.updatedAt };
  store.saveSession({ id: b.id, favorite: true });
  const saved = store.saveSession(draft);
  assert.ok(saved.updatedAt > a.updatedAt);
  assert.equal('expectedUpdatedAt' in saved, false);
  const snapshot = store.catalogSnapshot();
  const stale = { code: 'ERR_STALE_PLAN' };
  assert.throws(() => store.saveSession({ id:a.id, name:'누락' }, { requireVersion:true }), stale);
  assert.throws(() => store.saveSession(draft), stale);
  assert.throws(() => store.deleteSession(a.id, a.updatedAt), stale);
  assert.deepEqual(store.catalogSnapshot(), snapshot);
  store.deleteSession(a.id, saved.updatedAt);
  assert.throws(() => store.saveSession(draft), stale);
  assert.deepEqual(new SessionStore(root).listSessions().map(s => s.id), [b.id]);
});

test('tree delete checks every selected version before removing anything or unlinking jumps', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-delete-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(Date, 'now', () => 1800000000000);
  const store = new SessionStore(root);
  const a = store.saveSession({ name:'jump', host:'127.0.0.1' });
  const b = store.saveSession({ name:'target', host:'127.0.0.1' });
  const c = store.saveSession({ name:'via', host:'127.0.0.1', jumpSessionId:a.id });
  const ids = [a.id,b.id];
  const versions = { [a.id]:a.updatedAt, [b.id]:b.updatedAt };
  const changed = store.saveSession({ id:b.id, name:'changed' });
  const snapshot = store.catalogSnapshot();
  const stale = { code:'ERR_STALE_PLAN' };
  assert.throws(() => store.deleteSessions([b.id], { [b.id]:b.updatedAt }), stale);
  assert.throws(() => store.deleteSessions(ids,versions), stale);
  assert.throws(() => store.deleteSessions(ids));
  assert.throws(() => store.deleteSessions(ids, { [a.id]:a.updatedAt }));
  assert.throws(() => store.deleteSessions([a.id], versions));
  assert.throws(() => store.deleteSessions([a.id,a.id], versions));
  assert.throws(() => store.deleteSessions(['shared_fixture'], {}), { code:'ERR_SHARED_READONLY' });
  assert.deepEqual(store.catalogSnapshot(),snapshot);
  assert.deepEqual(new SessionStore(root).listSessions(),store.listSessions());
  versions[b.id]=changed.updatedAt;
  assert.equal(store.deleteSessions(ids,versions),2);
  assert.deepEqual(new SessionStore(root).listSessions().map(s=>[s.id,s.jumpSessionId]),[[c.id,'']]);
  assert.equal(store.deleteSessions([c.id],{ [c.id]:store.listSessions()[0].updatedAt }),1);
  assert.deepEqual(store.listSessions(),[]);
});

test('a move validates the entire original selection before changing folders', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-move-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const store = new SessionStore(root);
  const a = store.saveSession({name:'a',host:'192.0.2.1',folder:'원본'});
  const b = store.saveSession({name:'b',host:'192.0.2.2',folder:'원본'});
  store.saveFolder({name:'백본'});
  const move = {ids:[a.id,b.id], folder:'백본', expectedUpdatedAt:{[a.id]:a.updatedAt,[b.id]:b.updatedAt}};
  const changed = store.saveSession({id:b.id,folder:'다른 위치'});
  const before = store.listSessions();
  assert.throws(() => store.moveSessions(move), {code:'ERR_STALE_PLAN'});
  assert.throws(() => store.moveSessions({...move,expectedUpdatedAt:{[a.id]:a.updatedAt}}));
  assert.throws(() => store.moveSessions({...move,expectedUpdatedAt:undefined}));
  assert.deepEqual(store.listSessions(),before);
  assert.deepEqual(new SessionStore(root).listSessions(),before);
  move.expectedUpdatedAt[b.id] = changed.updatedAt;
  assert.deepEqual(store.moveSessions(move).map(s=>s.folder), ['백본','백본']);
});

test('safety: exact folder identities survive legacy paths, publication and deletion', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-legacy-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const store = new SessionStore(dir);
  const live = store.saveSession({name:'운영', host:'192.0.2.1', folder:'서울/운영'});
  const dev = store.saveSession({name:'개발', host:'192.0.2.2', folder:'서울 /개발'});
  const {buildFolderSharedExport} = require('../src/lib/folder-shared-export.cjs');
  assert.deepEqual(buildFolderSharedExport(store,'서울 ').catalog.sessions.map(s=>s.name),['개발']);
  const data = JSON.parse(fs.readFileSync(store.filePath,'utf8'));
  data.folders.push('서울/. ', '서울/. /서버');
  data.sessions.push({...data.sessions[0], id:'legacy', name:'복구', folder:'서울/. /서버'});
  const bytes = JSON.stringify(data);
  fs.writeFileSync(store.filePath,bytes);
  const restored = new SessionStore(dir);
  assert.equal(fs.readFileSync(store.filePath,'utf8'),bytes);
  const plan = restored.planFolderDeletion('서울 ');
  assert.deepEqual(plan.sessionIds,[dev.id]);
  restored.deleteFolder(plan.path,plan.revision);
  const after = new SessionStore(dir);
  assert.deepEqual(after.listSessions().map(s=>[s.id,s.folder]),[[live.id,'서울/운영'],['legacy','서울/. /서버']]);
  after.saveSession({id:'legacy',folder:'복구/서버'});
  assert.equal(new SessionStore(dir).listSessions()[1].folder,'복구/서버');
});

test('safety: reject unreadable parents before save, import or CSV confirmation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-new-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const store = new SessionStore(dir);
  const {parseCsv} = require('../src/lib/session-table.cjs');
  const csv = 'id,폴더,이름,주소,프로토콜,포트\n';
  const good = {name:'운영',host:'192.0.2.1',folder:'서울/운영'};
  store.saveSession(good);
  const before = fs.readFileSync(store.filePath);
  for (const folder of ['서울/. /서버','서울/ .. /서버','서울/  /서버','@shared/서울']) {
    const session = {...good,folder};
    assert.throws(()=>store.saveSession(session));
    assert.throws(()=>store.importData({version:1,sessions:[good,session]}));
    assert.throws(()=>parseCsv(csv+'one,'+folder+',운영,192.0.2.2,ssh,22'));
  }
  assert.throws(()=>parseCsv(csv+'same,서울,운영,192.0.2.2,ssh,22\nsame,다른,개발,192.0.2.3,ssh,22'),/중복/);
  assert.deepEqual(fs.readFileSync(store.filePath),before);
});

test('safety: moving a padded folder preserves each exact name and rejects only the exact collision',t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dock-move-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store = new SessionStore(dir);
  const first = store.saveSession({name:'개발',host:'192.0.2.1',folder:'서울 /개발'});
  const second = store.saveSession({name:'운영',host:'192.0.2.2',folder:'서울2/서울/운영'});
  assert.equal(store.saveFolder({path:'서울 ',name:'서울 ',parent:'서울2'}),'서울2/서울 ');
  store.saveSession({name:'시험',host:'192.0.2.3',folder:'서울 /시험'});
  const before=store.listSessions();
  assert.throws(()=>store.saveFolder({path:'서울 ',name:'서울 ',parent:'서울2'}),/같은 이름/);
  const after=new SessionStore(dir).listSessions();
  assert.deepEqual(after,before);
  assert.equal(after.find(s=>s.id===first.id).folder,'서울2/서울 /개발');
  assert.deepEqual(after.find(s=>s.id===second.id),second);
});
