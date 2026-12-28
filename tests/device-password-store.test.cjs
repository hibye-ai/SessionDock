'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionStore } = require('../src/lib/session-store.cjs');

const encode = value => Buffer.from(value).toString('base64');
const profile = { name: 'Synthetic device', host: '127.0.0.1', username: 'fixture' };
const pwd = 'synthetic-password-do-not-use';
const pp = 'synthetic-private-key-passphrase';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-password-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = { encrypt: [], decrypt: [] };
  const open = () => new SessionStore(root, {
    encrypt(value) { calls.encrypt.push(value); return encode(value); },
    decrypt(value) { calls.decrypt.push(value); return Buffer.from(value, 'base64').toString(); },
  });
  return { open, calls };
}

test('session only encrypts and retains a distinct key passphrase, regardless of a legacy device password payload', t => {
  const { open, calls } = fixture(t);
  const store = open();
  const saved = store.saveSession({ ...profile, authType: 'key', privateKeyPath: 'fixture-key', rememberPassphrase: true, rememberPassword: true, password: pwd, passphrase: pp });
  assert.equal(calls.encrypt.length, 1, 'the device password must never be passed to encryption');
  assert.equal(calls.encrypt[0] === pp, true);
  assert.equal(Object.hasOwn(saved, 'hasPassword'), false);
  assert.equal(saved.hasPassphrase, true);
  assert.equal(open().getSessionForConnection(saved.id).passphrase === pp, true);
  store.saveSession({ id: saved.id, clearPassphrase: true });
  assert.equal(open().getSessionForConnection(saved.id).hasPassphrase, false);
});

test('opening a legacy store purges local and common device passwords without decrypting them or changing bindings', t => {
  const { open, calls } = fixture(t);
  const original = open();
  const common = original.saveCredential({ name: 'Synthetic account', username: 'common' });
  const saved = original.saveSession(profile);
  const bound = original.saveSession({ ...profile, name: 'Bound', credentialId: common.id, jumpSessionId: saved.id });
  original.saveSettings({ sharedCredentialBindings: { '67b796ce-ab80-426f-8de1-a974cf0b25a2': common.id } });
  const disk = JSON.parse(fs.readFileSync(original.filePath, 'utf8'));
  delete disk.sessions[0].rememberPassphrase;
  Object.assign(disk.sessions[0], { rememberPassword: true, passwordEncrypted: encode(pwd), passphraseEncrypted: encode(pp), authType: 'key', privateKeyPath: 'fixture-key' });
  Object.assign(disk.credentials[0], { passwordEncrypted: 'not-even-ciphertext', password: pwd });
  fs.writeFileSync(original.filePath, JSON.stringify(disk));

  const migrated = open();
  const raw = fs.readFileSync(migrated.filePath, 'utf8');
  assert.equal(/passwordEncrypted|rememberPassword/.test(raw) || raw.includes(pwd), false, 'legacy device material must be removed from the active store on open');
  assert.equal(calls.decrypt.length, 0);
  assert.equal(migrated.getSettings().sharedCredentialBindings['67b796ce-ab80-426f-8de1-a974cf0b25a2'], common.id);
  const local = migrated.getSessionForConnection(saved.id);
  assert.equal(local.password, undefined);
  assert.equal(local.passphrase === pp, true);
  assert.equal(calls.decrypt.length, 1);
  assert.equal(calls.decrypt[0] === encode(pp), true);
  assert.equal(migrated.getSessionForConnection(bound.id).password, undefined);
  assert.equal(migrated.getSessionForConnection(bound.id).jumpSessionId, saved.id);
  assert.equal(migrated.resolveSessionWithCredential(profile, common.id).password, undefined);
  assert.equal(migrated.listCredentials()[0].username, 'common');
  assert.equal(Object.hasOwn(migrated.listCredentials()[0], 'hasPassword'), false);
  open();
  assert.equal(fs.readFileSync(migrated.filePath, 'utf8') === raw, true, 'migration is idempotent');
});


test('credential revision: a second edit cannot silently replace a newer private key or secret',t=>{
  const {open,calls}=fixture(t), db=open();
  const account=db.saveCredential({name:'Access',authType:'key',privateKeyPath:'a.key',passphrase:pp});
  const changed=db.saveCredential({id:account.id,expectedUpdatedAt:account.updatedAt,privateKeyPath:'b.key'});
  for(const expectedUpdatedAt of [account.updatedAt,undefined,null,0]) {
    assert.throws(()=>db.saveCredential({id:account.id,expectedUpdatedAt,passphrase:'overwritten'},{requireVersion:true}),{code:'ERR_CREDENTIAL_CHANGED'});
  }
  assert.throws(()=>db.saveCredential({id:account.id,clearPassphrase:true},{requireVersion:true}),{code:'ERR_CREDENTIAL_CHANGED'});
  assert.deepEqual(open().listCredentials(),[changed]);assert.deepEqual(calls.encrypt,[pp]);
});

function linkedAccount(t) {
  const {open,calls}=fixture(t), db=open();
  const a=db.saveCredential({name:'Access',authType:'key',privateKeyPath:'a.key',passphrase:pp});
  const b=db.saveCredential({name:'Other'});
  const linked=db.saveSession({...profile,credentialId:a.id});
  const other=db.saveSession({...profile,name:'Other',credentialId:b.id});
  const source={id:'67b796ce-ab80-426f-8de1-a974cf0b25a2',name:'Network A'};
  db.saveSettings({sharedCredentialBindings:{[source.id]:a.id}});
  const template=db.saveBatchTemplate({name:'Nightly',credentialId:a.id,commands:'synthetic command'});
  db.saveBatchTemplate({name:'Unrelated',credentialId:b.id});
  return {db,open,calls,a,b,linked,other,source,template};
}

test('credential revision: inspect references without secrets and detach only the approved account',t=>{
  const {open,db,a,b,linked,other,source,template,calls}=linkedAccount(t);
  const plan=db.planCredentialDeletion(a.id,[source]);
  assert.deepEqual(plan,{id:a.id,name:a.name,updatedAt:a.updatedAt,revision:plan.revision,
    sessionCount:1,sessionNames:[linked.name],sharedCount:1,sharedNames:[source.name],templateCount:1,templateNames:[template.name]});
  assert.match(plan.revision,/^[a-f0-9]{64}$/);
  assert.throws(()=>db.deleteCredential(a.id,{revision:plan.revision},[source]),{code:'ERR_CREDENTIAL_IN_USE'});
  assert.equal(db.deleteCredential(a.id,{detach:true,revision:plan.revision},[source]),true);
  const saved=open();assert.deepEqual(saved.listCredentials(),[b]);
  assert.equal(saved.listSessions().find(s=>s.id===linked.id).credentialId,undefined);
  assert.equal(saved.listSessions().find(s=>s.id===other.id).credentialId,b.id);
  assert.deepEqual(saved.getSettings().sharedCredentialBindings,{});
  assert.deepEqual(saved.listBatchTemplates().find(row=>row.id===template.id),template);
  assert.deepEqual(calls.decrypt,[]);
});

for(const change of ['session','account','binding','source','template','unknown']) {
  test('credential revision: stale deletion after changing '+change+' is refused before any write',t=>{
    const {open,db,a,b,source,template}=linkedAccount(t);
    const plan=db.planCredentialDeletion(a.id,[source]);
    if(change==='session')db.saveSession({...profile,name:'Another',credentialId:a.id});
    if(change==='binding')db.saveSettings({sharedCredentialBindings:{[source.id]:b.id}});
    if(change==='account')db.saveCredential({id:a.id,name:'Changed'});
    if(change==='source')source.name='Renamed';
    if(change==='template')db.saveBatchTemplate({id:template.id,name:'Changed'});
    if(change==='unknown')plan.revision=null;
    const before=fs.readFileSync(db.filePath);
    assert.throws(()=>db.deleteCredential(a.id,{detach:true,revision:plan.revision},[source]),{code:'ERR_CREDENTIAL_CHANGED'});
    assert.deepEqual(fs.readFileSync(db.filePath),before);assert.equal(open().listCredentials().length,2);
  });
}

test('credential revision: an unreadable template file is not misrepresented as having no references',t=>{
  const {db,a,source}=linkedAccount(t);
  fs.writeFileSync(db.templateFilePath,'{bad');
  const plan=db.planCredentialDeletion(a.id,[source]);
  assert.equal(plan.templateCount,null);assert.deepEqual(plan.templateNames,[]);
  assert.equal(fs.readFileSync(db.templateFilePath,'utf8'),'{bad');
});


test('bulk settings: preview redacts secrets, binds linked accounts and keeps untouched dates', t=>{
  const db=fixture(t).open();
  const account=db.saveCredential({name:'Access',username:'svc',authType:'key',privateKeyPath:'hidden.key',passphrase:pp});
  const first=db.saveSession({...profile,credentialId:account.id,port:2222,notes:'private note'});
  const second=db.saveSession({...profile,host:'127.0.0.2',port:22});
  const input={ids:[first.id,second.id],patch:{port:2222}};
  const plan=db.planSessionUpdates(input);
  assert.deepEqual(plan.sessions.map(row=>[row.id,row.host,row.port]),[[first.id,first.host,2222],[second.id,second.host,22]]);
  assert.deepEqual(plan.credentials.map(row=>[row.id,row.name]),[[account.id,'Access']]);
  for(const hidden of [pp,encode(pp),'hidden.key','private note','passphraseEncrypted']) assert.ok(!JSON.stringify(plan).includes(hidden));
  db.saveCredential({id:account.id,name:'Changed'});
  assert.throws(()=>db.updateSessions({...input,revision:plan.revision}),{code:'ERR_STALE_PLAN'});
  const saved=db.updateSessions({...input,revision:db.planSessionUpdates(input).revision});
  assert.equal(saved[0].updatedAt,first.updatedAt);
  assert.notEqual(saved[1].updatedAt,second.updatedAt);
  assert.equal(saved[1].port,2222);
  assert.deepEqual(db.updateSessions(input),saved);
});

test('bulk settings: reject stale new account, changed host, deleted account and patch substitution', t=>{
  const db=fixture(t).open(),a=db.saveCredential({name:'Ops'});
  const s=db.saveSession(profile), input={ids:[s.id],patch:{credentialId:a.id}};
  const first=db.planSessionUpdates(input);
  db.saveCredential({id:a.id,username:'other'});
  assert.throws(()=>db.updateSessions({...input,revision:first.revision}),{code:'ERR_STALE_PLAN'});
  const second=db.planSessionUpdates(input);
  assert.throws(()=>db.updateSessions({...input,patch:{port:2222},revision:second.revision}),{code:'ERR_STALE_PLAN'});
  db.saveSession({id:s.id,host:'127.0.0.5'});
  assert.throws(()=>db.updateSessions({...input,revision:second.revision}),{code:'ERR_STALE_PLAN'});
  db.deleteCredential(a.id);
  assert.throws(()=>db.planSessionUpdates(input),{code:'ERR_CREDENTIAL_CHANGED'});
  assert.equal(db.listSessions()[0].credentialId,undefined);
});

for (const type of ['session', 'credential']) {
  function keyFixture(t) {
    const { open, calls } = fixture(t), db = open();
    const input = { ...profile, authType: 'key', privateKeyPath: '서버 a.key', rememberPassphrase: true, passphrase: pp };
    const save = change => type === 'session' ? db.saveSession(change) : db.saveCredential(change);
    const { id } = save(input);
    return {
      change: updates => save({ id, ...updates }), calls,
      resolved: () => type === 'session' ? open().getSessionForConnection(id) : open().resolveSessionWithCredential({ ...profile, protocol: 'ssh' }, id),
      raw: () => fs.readFileSync(db.filePath, 'utf8')
    };
  }
  test('key replacement: '+type+' never reuses a passphrase for another file', t => {
    const { change, resolved, calls, raw } = keyFixture(t);
    assert.equal(change({ name: 'Name only' }).hasPassphrase, true);
    assert.equal(change({ privateKeyPath: ' 서버 a.key  ' }).hasPassphrase, true);
    assert.equal(resolved().passphrase === pp, true);
    assert.equal(change({ privateKeyPath: '서버 b.key' }).hasPassphrase, false);
    assert.equal(raw().includes(encode(pp)), false);
    assert.equal(resolved().passphrase, '');
    assert.deepEqual(calls.decrypt, [encode(pp)]);
    assert.equal(change({ privateKeyPath: '서버 a.key' }).hasPassphrase, false);
  });
  test('key replacement: '+type+' can replace the key and its passphrase together', t => {
    const { change, resolved, raw } = keyFixture(t);
    assert.equal(change({ privateKeyPath: 'b.key', passphrase: pp + '2' }).hasPassphrase, true);
    assert.equal(resolved().passphrase === pp + '2', true);
    assert.equal(raw().includes(pp), false);
  });
  test('key replacement: '+type+' rejects conflicting clear and replacement flags without writing', t => {
    const { change, resolved, calls, raw } = keyFixture(t);
    const before = raw();
    for (const flag of ['clearPassphrase', 'clearSecrets']) {
      assert.throws(() => change({ privateKeyPath: 'b.key', [flag]: true, passphrase: pp + '2' }), /동시에/);
    }
    assert.equal(raw() === before, true);
    assert.equal(resolved().passphrase === pp, true);
    assert.deepEqual(calls.encrypt, [pp]);
  });
}
