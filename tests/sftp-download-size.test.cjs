'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable, PassThrough } = require('node:stream');
const { SshService } = require('../src/lib/ssh-service.cjs');

// The remote side is a stub. Exercise the real download pipeline, staging file,
// terminal events and local commit/cleanup without starting an SSH server.
async function fixture(t, size, source) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sessiondock-download-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'report.txt');
  const events = [];
  const service = new SshService({
    lookupSession: () => null, ask: () => {}, knownHosts: new Map(),
    emit: event => events.push(event),
  });
  let opens = 0;
  const sftp = Object.assign(new EventEmitter(), {
    stat: (name, done) => done(null, { isFile: () => true, size }),
    open(name, flags, mode, done) { opens++; done(null, Buffer.from('handle')); },
    createReadStream: () => source,
  });
  const connection = { id: 'test', status: 'connected', sftp, pending: new Set(), jobs: new Map() };
  service.connections.set(connection.id, connection);
  return {
    service, sftp, target, events, get opens() { return opens; },
    start: () => service.download(connection.id, '/report.txt', target),
    cancel: () => service.cancelTransfer(connection.id, events[0].transferId),
    async check(status, expected) {
      const terminal = events.filter(e => ['completed', 'error', 'cancelled'].includes(e.status));
      assert.deepEqual(terminal.map(e => e.status), [status]);
      assert.equal(connection.jobs.size, 0);
      assert.equal(connection.pending.size, 0);
      assert.deepEqual(await fs.readdir(dir), expected === null ? [] : ['report.txt']);
      if (expected !== null) assert.deepEqual(await fs.readFile(target), expected);
    },
  };
}

for (const size of [2 ** 53, -1, 0.5, NaN, '3']) {
  test('download rejects invalid reported size ' + size + ' before opening the file', async t => {
    const f = await fixture(t, size, Readable.from([Buffer.from('abc')]));
    const original = Buffer.from('keep existing');
    await fs.writeFile(f.target, original);
    await assert.rejects(f.start(), { code: 'INVALID_REMOTE_ATTRIBUTES' });
    assert.equal(f.opens, 0);
    await f.check('error', original);
  });
}

for (const [label, size, content, existing] of [
  ['early EOF after log rotation', 10, 'abc', true],
  ['early EOF on a new download', 2, '', false],
  ['growth after an empty stat', 0, 'new data', true],
]) {
  test('download rejects ' + label + ' before replacing the destination', async t => {
    const bytes = Buffer.from(content);
    const f = await fixture(t, size, Readable.from([bytes]));
    const original = existing ? Buffer.from('keep existing') : null;
    if (existing) await fs.writeFile(f.target, original);
    await assert.rejects(f.start(), { code: 'DOWNLOAD_SIZE_MISMATCH' });
    await f.check('error', original);
    const last = f.events.at(-1);
    assert.equal(last.code, 'DOWNLOAD_SIZE_MISMATCH');
    assert.equal(last.total, size);
    assert.equal(last.transferred, bytes.length);
  });
}

for (const [label, chunks, size] of [
  ['exact multi-chunk', [Buffer.from('한글'), Buffer.from(' file')], 11],
  ['empty', [], 0],
  ['size omitted by server', [Buffer.from('other')], undefined],
  ['null size from server', [Buffer.from('other')], null],
]) {
  test('download commits ' + label + ' content', async t => {
    const bytes = Buffer.concat(chunks);
    const f = await fixture(t, size, Readable.from(chunks));
    await fs.writeFile(f.target, 'old data');
    const result = await f.start();
    assert.equal(result.transferred, bytes.length);
    await f.check('completed', bytes);
  });
}

test('cancelling a partial download is not a size error', { timeout: 5000 }, async t => {
  const source = new PassThrough();
  const f = await fixture(t, 10, source);
  const original = Buffer.from('keep existing');
  await fs.writeFile(f.target, original);
  const started = new Promise(resolve => source.once('resume', resolve));
  const pending = f.start();
  source.write(Buffer.from('abc'));
  await started;
  assert.equal(f.cancel().cancelled, true);
  await assert.rejects(pending, { code: 'TRANSFER_CANCELLED' });
  await f.check('cancelled', original);
});

async function raceFixture(t, Service=SshService) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'dock-sftp-race-'));
  const target = path.join(dir,'shared.txt'), events = [];
  const service = new Service({pythonExecutable:canMove ? runtime : null,lookupSession:()=>null, ask:assert.fail, knownHosts:new Map(),emit:e=>{
    if(e.type==='transfer') events.push(e);
  }});
  t.after(async()=>{await service.close();await fs.rm(dir,{force:true,recursive:true});});
  const local = Object.assign(new EventEmitter(),{
    stat:(name,done)=>done(null,{isFile:()=>true,size:3}),
    open:(name,flags,mode,done)=>done(null,Buffer.from('handle')),
    createReadStream:()=>Readable.from([Buffer.from('new')]),
    createWriteStream:()=>new (require('node:stream').Writable)({write(bytes,enc,done){done();}}),
    unlink:(name,done)=>done(null)
  });
  service._start=async c=>{c.sftp=local;c.status='connected';};
  const ids=['one','two'].map(id=>service.connect(id).id);
  await new Promise(resolve=>setImmediate(resolve));
  const download = (i=0)=>service.download(ids[i],'/report',target);
  const upload = ()=>service.upload(ids[0],target,'/report');
  return {service,local,ids,target,download,upload,dir,events};
}

test('safety: a second tab cannot replace a pending download and cancellation releases it',async t=>{
  const f=await raceFixture(t), ready=Promise.withResolvers(), stream=new PassThrough();
  const regular=f.local.createReadStream;
  f.local.createReadStream=()=>{stream.once('resume',()=>ready.resolve());return stream;};
  const first=f.download();
  await ready.promise;
  f.local.createReadStream=regular;
  await assert.rejects(f.download(1),{code:'REMOTE_BUSY'});
  assert.deepEqual(await fs.readdir(f.dir).then(names=>names.filter(n=>!n.endsWith('.part'))),[]);
  f.service.cancelTransfer(f.ids[0],f.events[0].transferId);
  await assert.rejects(first,{code:'TRANSFER_CANCELLED'});
  assert.deepEqual(await fs.readdir(f.dir),[]);
  await f.download(1);
  assert.equal(await fs.readFile(f.target,'utf8'),'new');
});

for (const existing of [true,false]) test('safety: changed download destination is preserved, initially present '+existing, async t=>{
  const f=await raceFixture(t);
  if(existing)await fs.writeFile(f.target,'old');
  f.local.createReadStream=()=>Readable.from((async function*(){
    await fs.writeFile(f.target,'other writer');
    yield Buffer.from('new');
  })());
  await assert.rejects(f.download(),{code:'DOWNLOAD_TARGET_CHANGED'});
  assert.equal(await fs.readFile(f.target,'utf8'),'other writer');
  assert.deepEqual(await fs.readdir(f.dir),['shared.txt']);
});

test('safety: local rename success survives disconnect before completion callback',async t=>{
  const f=await raceFixture(t);
  await fs.writeFile(f.target,'old');
  const rename=fs.rename;
  t.mock.method(fs,'rename',async(a,b)=>{await rename(a,b);f.service.disconnect(f.ids[0]);});
  await f.download();
  assert.equal(await fs.readFile(f.target,'utf8'),'new');
  assert.deepEqual(f.events.filter(e=>!['started','progress'].includes(e.status)).map(e=>e.status),['completed']);
});

test('safety: a lost remote rename reply must be reported as uncertain',async t=>{
  const f=await raceFixture(t);
  await fs.writeFile(f.target,'old');
  f.local.rename=()=>{f.service.disconnect(f.ids[0]);};
  await assert.rejects(f.upload(),{code:'UPLOAD_COMMIT_UNKNOWN'});
  assert.equal(f.events.at(-1).status,'error');
  assert.match(f.events.at(-1).message,/결과를 확인할 수 없/);
});

test('safety: truncated uploads never issue remote rename',async t=>{
  const f=await raceFixture(t);
  await fs.writeFile(f.target,'original');
  f.local.open=(name,flags,mode,done)=>fs.truncate(f.target,2).then(()=>done(null,Buffer.from('handle')),done);
  let renamed=false;
  f.local.rename=(a,b,done)=>{renamed=true;done(null);};
  await assert.rejects(f.upload(),{code:'UPLOAD_SOURCE_CHANGED'});
  assert.equal(renamed,false);
});

for(const failure of ['channel','tcp','remove','collision']){
  test('safety: upload cleanup respects ownership and confirmed progress on '+failure,async t=>{
    const f=await raceFixture(t);
    await fs.writeFile(f.target,'fixture contents');
    const c=f.service.connections.get(f.ids[0]);
    const removed=[];let channels=0,staged;
    const unlink=(name,done)=>{removed.push(name);done(failure==='remove'?Error('permission'):null);};
    f.local.unlink=unlink;
    c.client={sftp(done){channels++;done(null,Object.assign(new EventEmitter(),{unlink,end(){}}));}};
    f.local.open=(name,flags,mode,done)=>{
      assert.equal(flags,'wx');staged=name;
      if(failure==='collision')return done(Error('already exists'));
      done(null,Buffer.from('handle'));
    };
    f.local.createWriteStream=()=>new (require('node:stream').Writable)({write(bytes,encoding,done){
      if(failure==='tcp')f.service.disconnect(f.ids[0]);
      else if(failure==='channel'){c.sftp=null;f.local.emit('close');}
      else f.service.cancelTransfer(c.id,f.events[0].transferId);
      done();
    }});
    await assert.rejects(f.upload());
    const terminal=f.events.filter(e=>e.status==='error'||e.status==='cancelled');
    assert.equal(terminal.length,1);
    assert.equal(terminal[0].transferred,0);
    assert.equal(!!terminal[0].cleanupIncomplete,['tcp','remove'].includes(failure));
    if(failure!=='collision')assert.equal(terminal[0].processed,16);
    assert.equal(channels,failure==='channel'?1:0);
    assert.deepEqual(removed,['channel','remove'].includes(failure)?[staged]:[]);
    assert.ok(!removed.includes('/report'));
    if(['tcp','remove'].includes(failure)){
      assert.match(terminal[0].message,/임시 파일/);
      assert.ok(terminal[0].message.includes('.sessiondock-'+terminal[0].transferId+'.part'));
    }else assert.doesNotMatch(terminal[0].message,/\.part/);
  });
}

const runtime=path.resolve(__dirname,'../assets/python-runtime/python.exe');
const canMove=process.platform==='win32'&&require('node:fs').existsSync(runtime);
const linkError=code=>Object.assign(Error('private path must not escape'),{code});
test('safety: unsupported links publish a complete new file on Windows or stop safely without a helper',async t=>{
  const f=await raceFixture(t);
  const link=t.mock.method(fs,'link',async(from,to)=>{
    assert.equal(await fs.readFile(from,'utf8'),'new');
    await assert.rejects(fs.stat(to),{code:'ENOENT'});
    throw linkError('ENOTSUP');
  });
  if(canMove){
    await f.download();
    assert.equal(await fs.readFile(f.target,'utf8'),'new');
    assert.deepEqual(await fs.readdir(f.dir),['shared.txt']);
    await fs.unlink(f.target);
  }else{
    await assert.rejects(f.download(),{code:'DOWNLOAD_NO_REPLACE',message:/로컬 폴더.*다시/});
    assert.deepEqual(await fs.readdir(f.dir),[]);
  }
  assert.equal(link.mock.callCount(),1);
  link.mock.restore();
  await f.download(1);
  assert.equal(await fs.readFile(f.target,'utf8'),'new');
});
for(const code of ['EPERM','EACCES'])test('safety: a refused link is not a missing filesystem capability '+code,async t=>{
  const f=await raceFixture(t);
  t.mock.method(fs,'link',async()=>{throw linkError(code);});
  await assert.rejects(f.download(),{code,message:/쓰기 권한/});
  assert.deepEqual(await fs.readdir(f.dir),[]);
});
test('safety: a competing writer wins without replacement when link fallback is needed',async t=>{
  const f=await raceFixture(t);
  t.mock.method(fs,'link',async(from,to)=>{
    await fs.writeFile(to,'other',{flag:'wx'});
    throw linkError('ENOSYS');
  });
  await assert.rejects(f.download(),{code:canMove?'DOWNLOAD_TARGET_CHANGED':'DOWNLOAD_NO_REPLACE'});
  assert.equal(await fs.readFile(f.target,'utf8'),'other');
  assert.deepEqual(await fs.readdir(f.dir),['shared.txt']);
});
test('safety: commit and cleanup never reuse a substituted staging file',async t=>{
  const f=await raceFixture(t);
  t.mock.method(fs,'link',async(from,to)=>{
    await fs.rename(from,from+'.moved');
    await fs.writeFile(from,'xyz',{flag:'wx'});
    throw linkError('ENOTSUP');
  });
  await assert.rejects(f.download(),{code:'DOWNLOAD_STAGE_CHANGED'});
  const part=(await fs.readdir(f.dir)).find(n=>n.endsWith('.part'));
  assert.equal(await fs.readFile(path.join(f.dir,part),'utf8'),'xyz');
  await assert.rejects(fs.stat(f.target),{code:'ENOENT'});
});

test('safety: reservation remains through late cancellation and fallback, and no replacement helper is required to refuse safely',async t=>{
  const f=await raceFixture(t);
  f.service.pythonExecutable=null;
  const blocked=Promise.withResolvers(),release=Promise.withResolvers();
  const link=t.mock.method(fs,'link',async(from,to)=>{
    blocked.resolve();
    await release.promise;
    throw linkError('EOPNOTSUPP');
  });
  const pending=f.download();
  await blocked.promise;
  try{
    await assert.rejects(f.download(1),{code:'REMOTE_BUSY'});
    const {transferId}=f.events[0];
    assert.deepEqual(f.service.cancelTransfer(f.ids[0],transferId),{transferId,cancelled:false,status:'committing'});
    await assert.rejects(fs.stat(f.target),{code:'ENOENT'});
  }finally{release.resolve();}
  await assert.rejects(pending,{code:'DOWNLOAD_NO_REPLACE'});
  assert.deepEqual(await fs.readdir(f.dir),[]);
  link.mock.restore();
  await f.download(1);
  assert.equal(await fs.readFile(f.target,'utf8'),'new');
});

test('safety: removal of a staging link never unlinks a new file that replaced it after publication',async t=>{
  const f=await raceFixture(t);
  const link=fs.link;
  t.mock.method(fs,'link',async(from,to)=>{
    await link(from,to);
    await fs.unlink(from);
    await fs.writeFile(from,'other',{flag:'wx'});
  });
  await f.download();
  const part=(await fs.readdir(f.dir)).find(n=>n.endsWith('.part'));
  assert.equal(await fs.readFile(path.join(f.dir,part),'utf8'),'other');
  assert.equal(await fs.readFile(f.target,'utf8'),'new');
  const end=f.events.filter(e=>['completed','cancelled','error'].includes(e.status));
  assert.equal(end.length,1);
  assert.equal(end[0].status,'completed');
  assert.match(end[0].message,/완료.*임시 파일/);
});

for (const refusal of [false,true]) test('download cancellation settles once after cleanup, denied='+refusal,async t=>{
  const f=await raceFixture(t);
  const entered=Promise.withResolvers(),finish=Promise.withResolvers(),stream=new PassThrough();
  const original=f.local.createReadStream;
  const unlink=fs.unlink;
  f.local.createReadStream=()=>stream;
  const other=path.join(f.dir,'.another.part');
  await fs.writeFile(other,'leave');
  const delayed=t.mock.method(fs,'unlink',async name=>{
    if(!name.endsWith('.part'))return unlink(name);
    entered.resolve();
    await finish.promise;
    if(refusal)throw linkError('EACCES');
    return unlink(name);
  });
  const result=f.download().catch(e=>e);
  const {transferId}=f.events[0];
  const part=path.join(f.dir,'.shared.txt.sessiondock-'+transferId+'.part');
  stream.write('x');
  for(let n=0;n<200&&(await fs.stat(part).catch(()=>null))?.size!==1;n++)await new Promise(r=>setTimeout(r,5));
  assert.equal(await fs.readFile(part,'utf8'),'x');
  const cancel=()=>f.service.cancelTransfer(f.ids[0],transferId);
  const endings=()=>f.events.filter(e=>e.transferId===transferId&&['completed','cancelled','error'].includes(e.status));
  try{
    assert.equal(cancel().cancelled,true);
    await entered.promise;
    assert.equal(cancel().cancelled,true);
    assert.deepEqual(endings(),[]);
    await assert.rejects(f.download(1),{code:'REMOTE_BUSY'});
  }finally{finish.resolve();}
  const failure=await result;
  assert.equal(failure.code,'TRANSFER_CANCELLED');
  assert.deepEqual(endings().map(e=>e.status),['cancelled']);
  assert.equal(endings()[0].message,failure.message);
  assert.equal(cancel().status,'not-found');
  assert.equal(f.service.downloadPaths.size,0);
  assert.equal(delayed.mock.callCount(),1);
  if(refusal){
    assert.ok(failure.message.includes('.sessiondock-'+transferId+'.part'));
    assert.match(failure.message,/취소.*숨김 파일.*확인/);
    assert.equal(endings()[0].cleanupIncomplete,true);
  }else assert.doesNotMatch(failure.message,/임시 파일/);
  delayed.mock.restore();
  f.local.createReadStream=original;
  await f.download(1);
  assert.equal(await fs.readFile(f.target,'utf8'),'new');
  assert.equal(await fs.readFile(other,'utf8'),'leave');
  if(refusal)assert.equal(await fs.readFile(part,'utf8'),'x');
  else await assert.rejects(fs.stat(part),{code:'ENOENT'});
});

test('a cancelled download stays cancelled when the connection closes during cleanup',async t=>{
  const f=await raceFixture(t),stream=new PassThrough();
  const ready=Promise.withResolvers();
  f.local.createReadStream=()=>{stream.once('resume',()=>ready.resolve());return stream;};
  const task=f.download().catch(e=>e);
  await ready.promise;
  const {transferId}=f.events[0];
  f.service.cancelTransfer(f.ids[0],transferId);
  f.service.disconnect(f.ids[0]);
  assert.equal((await task).code,'TRANSFER_CANCELLED');
  assert.deepEqual(f.events.filter(e=>!['progress','started'].includes(e.status)).map(e=>e.status),['cancelled']);
  assert.deepEqual(await fs.readdir(f.dir),[]);
  assert.equal(f.service.downloadPaths.size,0);
});

test('a download cancelled at admission never reaches a remote open',async t=>{
  const f=await raceFixture(t),open=t.mock.method(f.local,'open');
  const task=f.download().catch(e=>e);
  const {transferId}=f.events[0];
  assert.equal(f.service.cancelTransfer(f.ids[0],transferId).cancelled,true);
  assert.equal((await task).code,'TRANSFER_CANCELLED');
  assert.equal(open.mock.callCount(),0);
  assert.deepEqual(f.events.map(e=>e.status),['started','cancelled']);
  assert.equal(f.service.downloadPaths.size,0);
});

for(const [code,advice] of [['ENOSPC',/공간.*확보/],['EIO',/입출력.*확인/]]){
  test('local download publication gives actionable '+code+' advice',async t=>{
    const f=await raceFixture(t);
    t.mock.method(fs,'link',async()=>{throw linkError(code);});
    await assert.rejects(f.download(),{code,message:advice});
    assert.deepEqual(await fs.readdir(f.dir),[]);
  });
}
if(canMove)for(const [fault,code,advice] of [
  ['ENOSPC','ENOSPC',/공간.*확보/],['EIO','EIO',/입출력.*확인/],
  ['EACCES','EACCES',/쓰기 권한/],['ENOSYS','DOWNLOAD_NO_REPLACE',/로컬 폴더/]
])test('Windows bundled interpreter distinguishes move error '+fault,async t=>{
  t.mock.method(fs,'link',async()=>{throw linkError('ENOTSUP');});
  const cp=require('node:child_process'),exec=cp.execFile;
  const call=t.mock.method(cp,'execFile',(program,args,...rest)=>{
    assert.deepEqual(args.slice(0,3),['-I','-S','-c']);
    const stub="import errno, os\ndef reject(a,b): raise OSError(errno."+fault+", 'private path')\nos.rename=reject\n";
    return exec(program,[...args.slice(0,3),stub+args[3],...args.slice(4)],...rest);
  });
  // Load this service with the intercepted process launch. The real bundled
  // interpreter still runs the entire helper with only os.rename replaced.
  const moduleId=require.resolve('../src/lib/ssh-service.cjs');
  const previous=require.cache[moduleId];
  delete require.cache[moduleId];
  let Service;
  try{Service=require(moduleId).SshService;}finally{require.cache[moduleId]=previous;}
  const f=await raceFixture(t,Service);
  await assert.rejects(f.download(),{code,message:advice});
  assert.equal(call.mock.callCount(),1);
  assert.deepEqual(await fs.readdir(f.dir),[]);
  assert.equal(f.service.downloadPaths.size,0);
  assert.doesNotMatch(f.events.at(-1).message,/private path/);
});

test('cancellation while the staging handle is being identified waits for ownership before cleanup',async t=>{
  const f=await raceFixture(t);
  const original=fs.open,entered=Promise.withResolvers(),resume=Promise.withResolvers();
  t.mock.method(fs,'open',async (...args)=>{
    const handle=await original(...args);
    if(String(args[0]).endsWith('.part')){
      const stat=handle.stat.bind(handle);
      handle.stat=async options=>{entered.resolve();await resume.promise;return stat(options);};
    }
    return handle;
  });
  const task=f.download().catch(e=>e);
  const {transferId}=f.events[0];
  await entered.promise;
  try{
    assert.equal(f.service.cancelTransfer(f.ids[0],transferId).cancelled,true);
    f.service.disconnect(f.ids[0]);
    assert.equal(f.service.downloadPaths.size,1);
    assert.equal(f.events.at(-1).status,'started');
  }finally{resume.resolve();}
  const failure=await task;
  assert.equal(failure.code,'TRANSFER_CANCELLED');
  assert.deepEqual(f.events.map(e=>e.status),['started','cancelled']);
  assert.doesNotMatch(failure.message,/임시/);
  assert.equal(f.service.downloadPaths.size,0);
  assert.deepEqual(await fs.readdir(f.dir),[]);
});

const uploadSnapshot={name:'report',type:'file',size:42,mtime:100,permissions:0o640};
async function uploadFixture(t, observations) {
  const f=await raceFixture(t);
  await fs.writeFile(f.target,'upload content');
  const calls=[];
  f.local.lstat=(name,done)=>{
    calls.push('lstat');
    const next=observations.shift();
    if(!next)return done(Object.assign(Error('No such file'),{code:2}));
    done(null,{mode:0o100640,size:42,mtime:100,...next});
  };
  f.local.rename=(a,b,done)=>{calls.push('create');done();};
  f.local.ext_openssh_rename=(a,b,done)=>{calls.push('replace');done();};
  f.local.unlink=(name,done)=>{calls.push('cleanup');done();};
  return {...f,calls,send:approval=>f.service.upload(f.ids[0],f.target,'/report',approval)};
}

test('upload create uses SFTP v3 no-clobber rename even on OpenSSH',async t=>{
  const f=await uploadFixture(t,[null,null]);
  await f.send(null);
  assert.deepEqual(f.calls,['lstat','lstat','create']);
  f.calls.length=0;
  await f.upload();
  assert.ok(f.calls.includes('create')&&!f.calls.includes('replace'));
});

test('upload refuses to replace a newly appeared destination even after copying all bytes',async t=>{
  const f=await uploadFixture(t,[null,{}]);
  await assert.rejects(f.send(null),{code:'REMOTE_EXISTS'});
  assert.deepEqual(f.calls,['lstat','lstat','cleanup']);
  assert.equal(f.events.at(-1).transferred,0);
});

test('upload revalidates an approved file before OPEN and after CLOSE',async t=>{
  const f=await uploadFixture(t,[{},{}]);
  await f.send(uploadSnapshot);
  assert.deepEqual(f.calls,['lstat','lstat','replace']);
  assert.equal(f.events.at(-1).status,'completed');
});

for(const [field,change] of Object.entries({size:{size:99},mtime:{mtime:88},permissions:{mode:0o100600},symlink:{mode:0o120640},directory:{mode:0o040640}})){
  test('upload preserves a changed remote target after confirmation: '+field,async t=>{
    const f=await uploadFixture(t,[change,{},change]);
    await assert.rejects(f.send(uploadSnapshot),{code:'STALE_REMOTE_ENTRY'});
    assert.deepEqual(f.calls,['lstat']);
    await assert.rejects(f.send(uploadSnapshot),{code:'STALE_REMOTE_ENTRY'});
    assert.deepEqual(f.calls,['lstat','lstat','lstat','cleanup']);
  });
}

test('upload cancellation during final destination check keeps the target intact',async t=>{
  const f=await uploadFixture(t,[{}]);
  let checks=0;
  const lstat=f.local.lstat;
  f.local.lstat=(name,done)=>{
    if(++checks===1)return lstat(name,done);
    setImmediate(()=>{
      f.service.cancelTransfer(f.ids[0],f.events[0].transferId);
      done(null,{mode:0o100640,size:42,mtime:100});
    });
  };
  await assert.rejects(f.send(uploadSnapshot),{code:'TRANSFER_CANCELLED'});
  assert.deepEqual(f.calls,['lstat','cleanup']);
  assert.equal(f.events.at(-1).status,'cancelled');
});


test('SFTP listings distinguish regular files from devices, pipes and missing type information',async t=>{
  const { service, sftp }=await fixture(t,0,Readable.from([]));
  sftp.readdir=(dir,done)=>done(null,[0o100644,0o040755,0o120777,0o010640,0o020600,0o140700,undefined].map((mode,i)=>({
    filename:'entry'+i,attrs:{mode,size:42,isDirectory:()=>i===1,isSymbolicLink:()=>i===2},
  })));
  const {entries}=await service.listDirectory('test','/data');
  assert.deepEqual(entries.map(row=>row.type),['file','directory','symlink','other','other','other','other']);
  assert.equal(entries[0].permissions,0o644);
  assert.equal(entries.at(-1).permissions,undefined);
});
