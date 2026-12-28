'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const { PassThrough } = require('node:stream');
const { SshService } = require('../src/lib/ssh-service.cjs');

// Exercise the actual connect, resize and shutdown paths. Only authentication
// and the remote SSH channel are replaced. No credentials or sockets are used.
function fixture(t, waitForInitialSize = true) {
  const ptys = [], changes = [], events = [];
  const service = new SshService({
    waitForInitialSize,
    lookupSession: () => ({ host: '127.0.0.1', username: 'fixture', terminalType: 'vt220' }),
    ask: assert.fail, knownHosts: new Map(), emit: event => events.push(event)
  });
  service._openClient = async connection => {
    connection.setupClock = { stop() {} };
    return {
      shell(pty, options, done) {
        ptys.push(pty);
        const stream = new PassThrough();
        stream.stderr = new PassThrough();
        stream.setWindow = (...args) => changes.push(args);
        done(null, stream);
      }
    };
  };
  t.after(() => service.close());
  const { id } = service.connect('local', { cols: 110, rows: 30 });
  return { service, id, ptys, changes, events };
}

test('interactive SSH waits for a valid measured size before requesting its PTY', async t => {
  const { service, id, ptys, changes, events } = fixture(t);
  await turn();
  assert.deepEqual(ptys, []);
  assert.throws(() => service.resize(id, 0, 44), { code: 'INVALID_SIZE' });
  await turn();
  assert.deepEqual(ptys, []);
  service.resize(id, 144, 44);
  await turn();
  assert.deepEqual(ptys, [{ cols: 144, rows: 44, width: 0, height: 0, term: 'vt220' }]);
  assert.ok(events.some(e => e.status === 'connected'));
  service.resize(id, 144, 44);
  service.resize(id, 80, 24);
  assert.deepEqual(changes, [[24, 80, 0, 0]]);
});

test('a size reported during authentication is used without an extra round trip', async t => {
  const { service, id, ptys } = fixture(t);
  service.resize(id, 128, 32);
  await turn();
  assert.deepEqual(ptys.map(p => [p.cols, p.rows]), [[128, 32]]);
});

test('cancellation while waiting cannot open a shell or publish a connected status', async t => {
  const { service, id, ptys, events } = fixture(t);
  await turn();
  await service.disconnect(id);
  await turn();
  assert.deepEqual(ptys, []);
  assert.equal(events.some(e => e.status === 'connected'), false);
  assert.throws(() => service.resize(id, 80, 24), { code: 'NOT_CONNECTED' });
});

test('interactive size wait has a bounded fallback for an unmeasurable pane', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ptys } = fixture(t);
  await turn();
  assert.deepEqual(ptys, []);
  t.mock.timers.tick(1000);
  await turn();
  assert.deepEqual(ptys.map(p => [p.cols, p.rows]), [[110, 30]]);
});

test('headless SSH retains immediate PTY creation with caller-supplied dimensions', async t => {
  const { ptys } = fixture(t, false);
  await turn();
  assert.deepEqual(ptys.map(p => [p.cols, p.rows]), [[110, 30]]);
});

test('desktop SSH never opens a provisional PTY when layout takes longer than a second', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, id, ptys, changes } = fixture(t, 'required');
  await turn();
  t.mock.timers.tick(1400);
  await turn();
  assert.deepEqual(ptys, []);
  service.resize(id, 284, 74);
  await turn();
  assert.deepEqual(ptys.map(p => [p.cols, p.rows]), [[284, 74]]);
  assert.deepEqual(changes, []);
});

test('desktop SSH missing measurement expires without opening a shell', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ptys, events } = fixture(t, 'required');
  await turn();
  t.mock.timers.tick(30000);
  await turn();
  assert.deepEqual(ptys, []);
  assert.ok(events.some(e => e.status === 'error' && e.code === 'INITIAL_SIZE_TIMEOUT'));
});

test('safety: a catalog edit after dispatch cannot redirect SSH or Telnet', async t => {
  const {ConnectionService} = require('../src/lib/connection-service.cjs');
  for (const protocol of ['ssh','telnet']) {
    let current = {host:'127.0.0.1',protocol,port:1,username:'local',jumpSessionId:''};
    const events = [];
    const service = new ConnectionService({lookupSession:()=>current,ask:assert.fail,knownHosts:new Map(),emit:e=>events.push(e)});
    t.after(()=>service.close());
    const transport = service[protocol];
    let opened = false;
    transport._openClient = () => {opened=true;throw Error('unexpected connection');};
    service.connect('one',{expectedTarget:{...current}});
    current = {...current,host:'127.0.0.4'};
    await turn();await turn();
    assert.equal(opened,false);
    assert.equal(events.at(-1).code,'TARGET_CHANGED',protocol);
  }
});

test('safety: editing the jump host after dispatch cannot redirect an SSH connection', async t => {
  const {ConnectionService} = require('../src/lib/connection-service.cjs');
  for(const changed of ['host','username','port','missing']) {
    const main = {host:'127.0.0.1',protocol:'ssh',port:1,username:'local',jumpSessionId:'via'};
    const via = {host:'127.0.0.2',protocol:'ssh',port:2,username:'jump',jumpSessionId:''};
    const events = [];
    const service = new ConnectionService({lookupSession:id=>id==='via'?via:main,ask:assert.fail,knownHosts:new Map(),emit:e=>events.push(e)});
    t.after(()=>service.close());
    let opened = false;
    service.ssh._openClient = () => {opened=true;throw Error('unexpected connection');};
    service.connect('one',{expectedTarget:{...main,jumpTarget:changed==='missing'?null:{...via}}});
    if(changed!=='missing') via[changed] = changed==='port'?3:'changed';
    await turn();await turn();
    assert.equal(opened,false,changed);
    assert.equal(events.at(-1).code,'TARGET_CHANGED',changed);
  }
});


test('saved quick key: recheck the saved version, account and key after IPC before opening the client', async t => {
  const {ConnectionService} = require('../src/lib/connection-service.cjs');
  for (const change of [{authType:'password'},{updatedAt:'newer'},{privateKeyPath:'b.key'},{credentialId:'other'},{credentialUpdatedAt:'newer'}]) {
    let current={host:'127.0.0.1',protocol:'ssh',port:1,username:'local',jumpSessionId:'',authType:'key',
      privateKeyPath:'a.key',updatedAt:'version',credentialId:'',credentialUpdatedAt:''};
    const events=[];
    const service=new ConnectionService({lookupSession:()=>current,ask:assert.fail,knownHosts:new Map(),emit:e=>events.push(e)});
    t.after(()=>service.close());
    let opened=false;
    service.ssh._openClient=()=>{opened=true;throw Error('unexpected connection');};
    service.connect('one',{expectedTarget:{...current},passphrase:'one-use-fixture'});
    current={...current,...change};await turn();await turn();
    assert.equal(opened,false,JSON.stringify(change));assert.equal(events.at(-1).code,'TARGET_CHANGED');
    assert.doesNotMatch(JSON.stringify(events),/one-use-fixture/);
  }
});
