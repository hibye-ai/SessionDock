'use strict';
const test = require('node:test');
const testPython = require('./python-runtime.cjs');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { UpdateService, compareVersions, runWorker, normalizeUpdateFolder } = require('../src/lib/update-service.cjs');
const { SessionStore } = require('../src/lib/session-store.cjs');
const { writeArchiveManifest } = require('./unsigned-release-fixture.cjs');

test('folder normalization exposes only known safe failure messages', async () => {
  const cases = [
    [Object.assign(new Error('C:\\private\\secret'), {code:'EACCES'}), /접근 권한/],
    [new Error('[WinError 32] C:\\private\\secret'), /다른 앱/],
    [Object.assign(new Error('private'), {code:'ENOSPC'}), /디스크 공간/],
    [new Error('업데이트 폴더가 올바르지 않습니다.'), /업데이트 폴더가 올바르지/],
    [new Error('업데이트 작업 시간이 초과되었습니다.'), /시간이 초과/],
    [new Error('unknown C:\\private\\secret'), /업데이트 폴더를 확인하지 못했습니다/],
  ];
  for (const [original, expected] of cases) {
    await assert.rejects(normalizeUpdateFolder(async (...args) => {
      assert.deepEqual(args, ['python','helper','normalize',{folder:'C:\\example'},10000]);
      throw original;
    }, 'python','helper','C:\\example'), error => {
      assert.match(error.message, expected); assert.doesNotMatch(error.message, /private|secret/);
      assert.equal(error.cause, original); return true;
    });
  }
  assert.deepEqual(await normalizeUpdateFolder(async () => ({folder:'C:\\example'}), 'p','h','C:\\example'), {folder:'C:\\example'});
});


function prepareRuntime(runtime) {
  if (process.platform === 'win32') fs.cpSync(path.resolve('assets/python-runtime'), runtime, {recursive:true});
  else { fs.mkdirSync(runtime, {recursive:true}); fs.copyFileSync(testPython, path.join(runtime, path.basename(testPython))); }
}

test('long Windows installation preserves isolated updater and automation runtime', {
  skip: process.platform !== 'win32'
}, async t => {
  const { pythonLaunchPath } = require('../src/lib/windows-system-tools.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-python-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const installDir = path.join(dir, '한글 공백', 'a'.repeat(100), 'b'.repeat(100));
  const runtime = path.join(installDir, 'resources', 'python-runtime');
  const helpers = path.join(installDir, 'resources', 'automation');
  prepareRuntime(runtime);
  fs.cpSync(path.resolve('assets/automation'), helpers, { recursive: true });
  const python = path.join(runtime, 'python.exe');
  assert.ok(python.length >= 260);
  const status = await runWorker(python, path.join(helpers, 'update_helper.py'), 'pending', { installDir });
  assert.deepEqual(status, { pending: false });

  const script = path.join(dir, 'check.py');
  fs.writeFileSync(script, [
    'import ctypes, hashlib, os, ssl, sys',
    'assert sys.flags.isolated and sys.flags.no_site',
    'assert len(sys.path) == 2 and all(os.path.samefile(os.path.dirname(sys.executable),',
    '    os.path.dirname(p) if p.endswith(".zip") else p) for p in sys.path)'
  ].join('\n'));
  const result = require('node:child_process').spawnSync(pythonLaunchPath(python),
    ['-I', '-S', '-u', path.join(helpers, 'python_bridge.py'), script],
    { cwd: dir, input: '{"id":1}\n', encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(JSON.parse(result.stdout).method, 'done');

  // The temporary install worker schedules the *installed* pythonw.exe.
  // Both the CreateProcess image and CPython's argv[0] need the long name.
  const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-update-'));
  t.after(() => fs.rmSync(owned, { recursive: true, force: true, maxRetries: 3 }));
  const user = path.join(dir, 'profile');
  fs.mkdirSync(user);
  fs.writeFileSync(path.join(owned, '.sessiondock-update-owner.json'), JSON.stringify({ token: 'a'.repeat(64) }));
  const schedule = [
    'import importlib.util, sys',
    'spec = importlib.util.spec_from_file_location("helper", sys.argv[1])',
    'helper = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(helper)',
    'helper.schedule_cleanup({"installDir":sys.argv[2], "userDataDir":sys.argv[3]}, {"root":sys.argv[4], "token":"a"*64})'
  ].join('\n');
  const installer = require('node:child_process').spawnSync(testPython,
    ['-I', '-S', '-B', '-c', schedule, path.resolve('assets/automation/update_helper.py'), installDir, user, owned],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(installer.status, 0, installer.stderr || installer.error?.message);
  const pending = path.join(user, 'update-cleanup-pending.json');
  const deadline = Date.now() + 15000;
  while ((fs.existsSync(owned) || fs.existsSync(pending)) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(!fs.existsSync(owned) && !fs.existsSync(pending));
  assert.ok(fs.existsSync(user) && fs.existsSync(python));
});

test('numeric version comparison uses arbitrary precision', () => {
  assert.equal(compareVersions('0.1.40', '0.1.4'), 1);
  assert.equal(compareVersions('900719925474099300000.0.0', '900719925474099299999.0.0'), 1);
  assert.throws(() => compareVersions('0.01.4', '0.1.3'));
});

test('product scan and stage receive installation for interrupted transaction detection', async t => {
  const installDir = path.resolve('isolated-install'), calls = [];
  const service = new UpdateService({ currentVersion:'0.1.3', installDir,
    worker:async (_p,_h,command,input) => {
      calls.push({command,input});
      return command === 'scan' ? {candidate:{name:'SessionDock.zip',version:'0.1.4'}}
        : {version:'0.1.4',stageDir:input.stageDir};
    }});
  t.after(() => service.close());
  await service.check(os.tmpdir()); await service.prepare();
  assert.equal(calls[0].input.installDir, installDir);
  assert.equal(calls[1].input.installDir, installDir);
});

test('duplicate checks and stale responses cannot publish an update', async () => {
  let finish;
  const worker = () => new Promise(resolve => { finish = resolve; });
  const service = new UpdateService({ currentVersion: '0.1.3', worker });
  const first = path.resolve('updates-a'), second = path.resolve('updates-b');
  const pending = service.check(first);
  await assert.rejects(service.check(first), /진행 중/);
  service.setFolder(second);
  finish({ folder: first, candidate: { name: 'SessionDock-0.1.4.zip', version: '0.1.4' } });
  await assert.rejects(pending, /변경/);
  assert.equal(service.status().candidate, null);
  await assert.rejects(service.install(), /준비되지/);
});

test('worker candidate must match exact name and a higher version', async () => {
  const worker = async () => ({ candidate: { name: 'SessionDock-Admin.zip', version: '0.1.4' } });
  const service = new UpdateService({ currentVersion: '0.1.3', worker });
  await assert.rejects(service.check(path.resolve('updates')), /올바르지/);
});

test('settings use empty path and startup checking by default, validate and persist', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(dir);
  assert.equal(store.getSettings().updateDirectory, '');
  assert.equal(store.getSettings().updateCheckOnStartup, true);
  assert.throws(() => store.saveSettings({updateDirectory:'relative'}), /절대 경로/);
  assert.throws(() => store.saveSettings({updateCheckOnStartup:'yes'}));
  store.saveSettings({updateDirectory:path.join(dir,'updates'),updateCheckOnStartup:false});
  assert.equal(new SessionStore(dir).getSettings().updateCheckOnStartup,false);
  assert.equal(new SessionStore(dir).getSettings().updateDirectory,path.join(dir,'updates'));
});

test('changing the folder during preparation discards the staged result', async () => {
  let resolveStage;
  const worker = async (_python, _helper, command, input) => command === 'scan'
    ? {candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}}
    : await new Promise(resolve => { resolveStage=() => resolve({version:'0.1.4',stageDir:input.stageDir}); });
  const service = new UpdateService({currentVersion:'0.1.3',worker});
  const first=path.join(os.tmpdir(),'updates-a'), second=path.join(os.tmpdir(),'updates-b');
  await service.check(first);
  const preparing=service.prepare();
  while (!resolveStage) await new Promise(resolve=>setImmediate(resolve));
  service.setFolder(second); resolveStage();
  await assert.rejects(preparing,/변경/);
  assert.equal(service.status().prepared,false);
  assert.equal(service.status().candidate,null);
});

test('isolated worker exchanges UTF-8 Korean paths and errors', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'업데이트-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const fixture=path.resolve('tests/updater_helper.py');
  const made=require('node:child_process').spawnSync(testPython,['-B','-c',"import importlib.util,sys;s=importlib.util.spec_from_file_location('fixture',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.make_zip(sys.argv[2])",fixture,path.join(root,'SessionDock.zip')],{encoding:'utf8',windowsHide:true});
  assert.equal(made.status,0,made.stderr);
  const python=testPython;
  const automation=path.join(root,'automation'); fs.mkdirSync(automation);

  const helper=path.join(automation,'update_helper.py');
  fs.copyFileSync(path.resolve('assets/automation/update_helper.py'),helper);
  writeArchiveManifest(path.join(root,'SessionDock.zip'),'0.1.4');
  if (process.platform !== 'win32') {
    await assert.rejects(runWorker(python,helper,'scan',{folder:root,currentVersion:'0.1.3'}), /Windows file locking/);
    await assert.rejects(runWorker(python,helper,'stage',{folder:root,name:'other.zip',stageDir:path.join(root,'stage')}), /Release requires SessionDock.zip/);
    return;
  }
  const result=await runWorker(python,helper,'scan',{folder:root,currentVersion:'0.1.3'});
  assert.equal(result.folder,root);
  assert.equal(result.candidate.version,'0.1.4');
  assert.equal(result.candidate.name,'SessionDock.zip');
  await assert.rejects(runWorker(python,helper,'stage',{folder:root,name:'other.zip',stageDir:path.join(root,'stage')}),/Release requires SessionDock.zip/);
});

test('worker timeout terminates a blocking child', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'updater-timeout-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const script=path.join(root,'blocked.py');
  fs.writeFileSync(script,'import time\ntime.sleep(30)\n');
  const start=Date.now();
  await assert.rejects(runWorker(testPython,script,'scan',{},200),/시간이 초과/);
  assert(Date.now()-start<5000);
});

test('streamed progress handles split UTF-8, callback errors and one final response', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'updater-stream-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const script=path.join(root,'worker.py'), python=testPython;
  const progress={type:'stage-progress',phase:'copy',completed:1,total:2,unit:'bytes'};
  const wire=JSON.stringify(progress)+'\n'+JSON.stringify({ok:true,result:'한글'});
  fs.writeFileSync(script,'import sys\nb='+JSON.stringify(wire)+".encode('utf-8')\nfor x in b:\n sys.stdout.buffer.write(bytes([x])); sys.stdout.buffer.flush()\n");
  let count=0;
  assert.equal(await runWorker(python,script,'stage',{},5000,undefined,()=>{count++;throw Error('display');}),'한글');
  assert.equal(count,1);
  for(const body of [JSON.stringify(progress)+'\n', '{broken}\n', JSON.stringify({ok:true,result:1})+'\n'+JSON.stringify({ok:true,result:2})+'\n']) {
    fs.writeFileSync(script,'import sys\nsys.stdout.write('+JSON.stringify(body)+')\n');
    await assert.rejects(runWorker(python,script,'stage',{},5000));
  }
});

test('stale stage callbacks cannot escape after invalidation or operation completion', async () => {
  let callback, complete;
  const worker=async (_p,_h,command,input,_t,_s,onProgress)=> command==='scan' ? {candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}} : await new Promise(resolve=>{callback=onProgress;complete=()=>resolve({version:'0.1.4',stageDir:input.stageDir});});
  const service=new UpdateService({currentVersion:'0.1.3',worker});
  await service.check(path.join(os.tmpdir(),'stage-owner'));
  const received=[]; const pending=service.prepare(e=>received.push(e));
  while(!callback) await new Promise(resolve=>setImmediate(resolve));
  callback({phase:'copy'}); service.invalidate(); callback({phase:'verify'}); complete();
  await assert.rejects(pending,/변경/); callback({phase:'extract'});
  assert.deepEqual(received,[{phase:'copy'}]);
});

test('prepared roots are removed on recheck, reprepare, and folder change', async () => {
  const worker = async (_python, _helper, command, input) => command === 'scan'
    ? {candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}}
    : (fs.mkdirSync(input.stageDir), {version:'0.1.4',stageDir:input.stageDir,files:{}});
  const service = new UpdateService({currentVersion:'0.1.3',worker});
  const first=path.join(os.tmpdir(),'updates-a'), second=path.join(os.tmpdir(),'updates-b');
  await service.check(first); await service.prepare();
  let root=service.preparedRoot;
  await service.prepare(); await service.waitForCleanup(); assert.equal(fs.existsSync(root),false);
  root=service.preparedRoot;
  await service.check(); await service.waitForCleanup(); assert.equal(fs.existsSync(root),false);
  await service.prepare(); root=service.preparedRoot;
  service.setFolder(second); await service.waitForCleanup(); assert.equal(fs.existsSync(root),false);
});

test('install readiness failure and cancellation remove only owned roots after child exit', async t => {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'updater-owner-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const runtime=path.join(base,'runtime'); prepareRuntime(runtime);
  const helper=path.join(base,'helper.py');

  const service=new UpdateService({currentVersion:'0.1.3',pythonExecutable:path.join(runtime,path.basename(testPython)),helperPath:helper,installDir:base,userDataDir:base,
    worker:async(_p,_h,command,input)=>command==='scan'?{candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}}:(fs.mkdirSync(input.stageDir),{version:'0.1.4',stageDir:input.stageDir,files:{}})});
  await service.check(base);await service.prepare();let root=service.preparedRoot;
  fs.writeFileSync(helper,'print("bad", flush=True)\n');
  await assert.rejects(service.install(),/준비되지/);assert.equal(fs.existsSync(root),false);
  await service.prepare();root=service.preparedRoot;
  fs.writeFileSync(helper,'import sys,json,os,time\nplan=json.load(sys.stdin)\nopen(os.path.join(plan["userDataDir"],"theme-test"),"w").write(plan["theme"])\nprint("{\\"ready\\":true}", flush=True)\ntime.sleep(30)\n');
  const runner=await service.install({theme:"light"});
  assert.equal(fs.readFileSync(path.join(base,"theme-test"),"utf8"),"light");
  service.invalidate();
  assert.equal(fs.existsSync(root),true);
  await runner.cancel();
  assert.equal(fs.existsSync(root),false);
  await service.check(base); await service.prepare();
  const fallback=await service.install({theme:'unexpected'});
  assert.equal(fs.readFileSync(path.join(base,'theme-test'),'utf8'),'dark');
  await fallback.cancel();
  assert.equal(fs.existsSync(base),true);
});

test('helper exit after readiness clears held root and permits retry', async t => {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'updater-exit-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const runtime=path.join(base,'runtime'); prepareRuntime(runtime);
  const helper=path.join(base,'helper.py');

  fs.writeFileSync(helper,'import time\nprint("{\\"ready\\":true}", flush=True)\ntime.sleep(0.3)\n');
  const service=new UpdateService({currentVersion:'0.1.3',pythonExecutable:path.join(runtime,path.basename(testPython)),helperPath:helper,installDir:base,userDataDir:base,
    worker:async(_p,_h,command,input)=>command==='scan'?{candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}}:(fs.mkdirSync(input.stageDir),{version:'0.1.4',stageDir:input.stageDir,files:{}})});
  await service.check(base); await service.prepare(); const root=service.preparedRoot;
  const runner=await service.install();
  const limit=Date.now()+5000;
  while (service.status().busy && Date.now()<limit) await new Promise(resolve=>setTimeout(resolve,25));
  await service.waitForCleanup();
  assert.equal(service.status().busy,false);
  assert.equal(service.status().prepared,false);
  assert.equal(service.heldRoots.size,0);
  assert.equal(fs.existsSync(root),false);
  assert.throws(()=>runner.assertReady(), /종료/);
  await service.prepare(); assert.equal(service.status().prepared,true);
  service.invalidate(); await service.waitForCleanup();
});

test('close aborts stage, waits for worker completion, and removes only owned roots', async t => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-other-'));
  t.after(() => fs.rmSync(other, {recursive:true,force:true}));
  let finish, signal;
  const service = new UpdateService({currentVersion:'0.1.3', worker:async (_p,_h,command,input,_timeout,s) => {
    if (command === 'scan') return {candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}};
    fs.mkdirSync(input.stageDir); signal = s;
    return await new Promise(resolve => { finish = () => resolve({version:'0.1.4',stageDir:input.stageDir}); });
  }});
  await service.check(other); const stage = service.prepare();
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  const root = [...service.ownedRoots][0];
  let closed = false; const close = service.close(); assert.equal(service.close(), close); close.then(() => {closed = true;});
  assert.equal(signal.aborted,true); await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed,false); assert.equal(fs.existsSync(root),true);
  await assert.rejects(service.check(other), /종료/);
  finish(); await assert.rejects(stage, /변경/); await close;
  assert.equal(fs.existsSync(root),false); assert.equal(fs.existsSync(other),true);
  assert.equal(service.status().prepared,false); assert.equal(service.ownedRoots.size,0);
});

test('Electron removes the physical staged app.asar on close or invalidation, not other update folders', async t => {
  const filename = require.resolve('../src/lib/update-service.cjs');
  const localRequire = require('node:module').createRequire(filename);
  const load = require('node:vm').compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', 'process'], {filename});
  const serviceModule = {};
  const virtualRemovals = [];
  load(serviceModule, name => {
    if (name === 'original-fs') return fs;
    if (name === 'node:fs/promises') return {...fs.promises, rm: async root => { virtualRemovals.push(root); }};
    return localRequire(name);
  }, {...process, versions:{...process.versions, electron:require('../package.json').devDependencies.electron}});
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-cleanup-'));
  t.after(() => fs.rmSync(temp, {recursive:true, force:true}));
  const unrelated = path.join(temp, 'sessiondock-update-other');
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, 'app.asar'), 'keep');
  for (const action of ['close', 'invalidate']) {
    const service = new serviceModule.exports.UpdateService({currentVersion:'0.2.3'});
    const root = path.join(temp, action);
    const resources = path.join(root, 'stage', 'payload', 'resources');
    fs.mkdirSync(resources, {recursive:true});
    fs.writeFileSync(path.join(resources, 'app.asar'), 'staged');
    service.ownedRoots.add(root);
    service.preparedRoot = root;
    service.discardRoot(unrelated);
    if (action === 'invalidate') service.invalidate();
    await service.close();
    assert.equal(fs.existsSync(root), false, action);
    assert.equal(fs.readFileSync(path.join(unrelated, 'app.asar'), 'utf8'), 'keep');
  }
  assert.deepEqual(virtualRemovals, []);
});

test('close removes a prepared root and blocks subsequent work', async () => {
  const service = new UpdateService({currentVersion:'0.1.3',worker:async (_p,_h,command,input) => command === 'scan'
    ? {candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}}
    : (fs.mkdirSync(input.stageDir), {version:'0.1.4',stageDir:input.stageDir})});
  await service.check(os.tmpdir()); await service.prepare(); const root = service.preparedRoot;
  await service.close(); assert.equal(fs.existsSync(root),false);
  await assert.rejects(service.prepare(),/종료/); await assert.rejects(service.install(),/종료/);
});

test('close cancels an unapproved helper and preserves an approved handoff', async t => {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'updater-handoff-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const runtime=path.join(base,'runtime'); prepareRuntime(runtime);
  const helper=path.join(base,'helper.py');

  fs.writeFileSync(helper, 'import sys,time,json,os\nplan=json.loads(sys.stdin.read())\nprint("{\\"ready\\":true}", flush=True)\nwhile not os.path.exists(plan["approvalPath"]): time.sleep(.02)\nopen(os.path.join(plan["userDataDir"],"approved-marker"),"w").write("ok")\n');
  const make=()=>new UpdateService({currentVersion:'0.1.3',pythonExecutable:path.join(runtime,path.basename(testPython)),helperPath:helper,installDir:base,userDataDir:base,
    worker:async(_p,_h,command,input)=>command==='scan'?{candidate:{name:'SessionDock-0.1.4.zip',version:'0.1.4'}}:(fs.mkdirSync(input.stageDir),{version:'0.1.4',stageDir:input.stageDir,files:{}})});
  const pending=make(); await pending.check(base); await pending.prepare(); const abandoned=pending.preparedRoot;
  const runner=await pending.install(); await pending.close();
  assert.equal(fs.existsSync(abandoned),false); await assert.rejects(runner.approve(),/종료|변경/);
  const approved=make(); await approved.check(base); await approved.prepare(); const retained=approved.preparedRoot;
  const live=await approved.install(); await live.approve(); await approved.close();
  assert.equal(fs.existsSync(retained),true); assert.equal(approved.handoffRoot,retained);
  const marker=path.join(base,'approved-marker'), deadline=Date.now()+5000;
  while (!fs.existsSync(marker) && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(fs.existsSync(marker),true);
  await new Promise(resolve=>setTimeout(resolve,100));
  fs.rmSync(retained,{recursive:true,force:true});
});
