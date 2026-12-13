'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {BatchService}=require('../src/lib/batch-service.cjs');
const {batchDirectory,saveBatch}=require('../src/lib/batch-autosave.cjs');
const {SessionStore}=require('../src/lib/session-store.cjs');
const {txt}=require('../src/lib/batch-export.cjs');

async function temp(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'batch-save-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return root;
}
function start(service,command){
  const plan=service.preview({groups:[{name:'검증',targets:'127.0.0.1\n127.0.0.2',username:'test',commands:command}]});
  service.start(plan.token);
  return service.job;
}
function simulate(service){
  service.runRow=async(job,row,g)=>{
    row.output=g.commands[0];
    service.setStatus(job,row,row.id==='0'?'success':'error');
  };
}
test('opt-in persists separately and exclusive TXT creation preserves collisions',async t=>{
  const root=await temp(t);
  const store=new SessionStore(root);
  assert.equal(store.getSettings().batchAutoSave,false);
  assert.equal(batchDirectory(store.saveSettings({logEnabled:true}),root),'');
  store.saveSettings({batchAutoSave:true,logEnabled:false,logDirectory:root});
  const directory=batchDirectory(new SessionStore(root).getSettings(),'');
  assert.equal(directory,path.join(root,'BatchResults'));
  const job={directory,id:'test',startedAt:new Date().toISOString()};
  const rows=[{group:'검증',output:'한글'}];
  const files=await Promise.all([saveBatch(job,rows),saveBatch(job,rows)]);
  assert.notEqual(files[0],files[1]);
  for(const file of files)assert.equal(await fs.readFile(file,'utf8'),txt(rows));
});

test('late writes stay bound to their own rows and shutdown drains both jobs exactly once',async()=>{
  const pending=[],service=new BatchService({autoSaveDirectory:()=>'/test',
    saveResult:(meta,rows)=>new Promise(resolve=>pending.push({meta,rows,resolve}))});
  simulate(service);
  const first=start(service,'first');
  await first.finished;
  service.rows({jobId:first.id,status:'success'});
  const second=start(service,'second');
  await second.finished;
  assert.deepEqual(pending.map(p=>[p.meta.id,p.rows.map(r=>r.output)]),[[first.id,['first','first']],[second.id,['second','second']]]);
  pending[1].resolve('two');
  let closed=false;
  const closing=service.close().then(()=>{closed=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(closed,false);
  pending[0].resolve('one');
  await closing;
  assert.equal(service.summary().autoSave.path,'two');
  assert.equal(first.autoSave.path,'one');
  assert.equal(pending.length,2);
});

test('directory error leaves all rows available for manual export',async t=>{
  const directory=path.join(await temp(t),'file');
  await fs.writeFile(directory,'intact');
  const service=new BatchService({autoSaveDirectory:()=>directory,saveResult:saveBatch});
  simulate(service);
  const job=start(service,'safe');
  await service.close();
  assert.equal(service.summary().autoSave.status,'failed');
  assert.equal(service.exportRows({jobId:job.id}).length,2);
  assert.equal(await fs.readFile(directory,'utf8'),'intact');
});

const {registerBatchExport}=require('../src/lib/batch-export-ipc.cjs');

function exportHandlers(batch,dialog){
  const handlers={};
  registerBatchExport({
    batch,dialog,getWindow:()=>null,shell:{openPath:async()=>''},
    handle:(channel,fn)=>{handlers[channel]=fn;},
    checkOutputPath:async file=>file,protectedOutputFiles:()=>[]
  });
  return handlers;
}

test('late failure publishes only old metadata alongside the current job; recovery writes only the old TXT',async t=>{
  const root=await temp(t),events=[],deferred=Promise.withResolvers();
  const service=new BatchService({autoSaveDirectory:()=>root,emit:event=>events.push(event.summary),
    saveResult:(meta,rows)=>rows[0].output==='first'?deferred.promise:Promise.resolve('second.txt')});
  simulate(service);
  const first=start(service,'first');
  await first.finished;
  const expected=txt(service.exportRows({jobId:first.id}));
  const second=start(service,'second');
  await second.finished;
  const current=service.summary();
  assert.deepEqual(current.previousAutoSaves,[{id:first.id,startedAt:first.startedAt,status:'pending'}]);
  assert.throws(()=>service.previousSaveRows(first.id));
  deferred.reject(new Error('disk full'));
  await Promise.all(service.saves);
  assert.deepEqual(events.at(-1),{...current,previousAutoSaves:[{id:first.id,startedAt:first.startedAt,status:'failed'}]});
  assert.equal(events.at(-1).id,second.id);
  assert.equal(events.at(-1).autoSave.path,'second.txt');
  assert.throws(()=>service.exportRows({jobId:first.id}));
  assert.throws(()=>service.rows({jobId:first.id}));
  assert.throws(()=>service.previousSaveRows(second.id));
  assert.ok(service.previousSaveRows(first.id).every(row=>!('outputs' in row)&&!('username' in row)));
  let choice={canceled:true},dialogCalls=0;
  const save=exportHandlers(service,{showSaveDialog:async(_,options)=>{
    dialogCalls++;
    assert.ok(options.defaultPath.endsWith('_'+first.id+'.txt'));
    return choice;
  }})['batch:export'];
  const input={jobId:first.id,format:'txt',recoverAutoSave:true};
  await assert.rejects(save({...input,format:'xlsx'}));
  await assert.rejects(save({...input,status:'error'}));
  assert.equal(dialogCalls,0);
  assert.equal(await save(input),null);
  choice={filePath:path.join(root,'missing','first.txt')};
  await assert.rejects(save(input));
  assert.equal(txt(service.previousSaveRows(first.id)),expected);
  choice={filePath:path.join(root,'first.txt')};
  const result=await save(input);
  assert.equal(result.devices,2);
  assert.equal(await fs.readFile(result.path,'utf8'),expected);
  assert.equal(events.at(-1).previousAutoSaves,undefined);
  assert.throws(()=>service.previousSaveRows(first.id));
  await assert.rejects(save(input));
  assert.deepEqual(service.exportRows({jobId:second.id}).map(row=>row.output),['second','second']);
  await service.close();
});

test('late success removes the pending notice without changing the live job or its export',async()=>{
  const deferred=Promise.withResolvers(),running=Promise.withResolvers(),events=[];
  const service=new BatchService({autoSaveDirectory:()=>'/test',emit:event=>events.push(event.summary),
    saveResult:(meta,rows)=>rows[0].output==='first'?deferred.promise:Promise.resolve('two')});
  simulate(service);
  const first=start(service,'first');
  await first.finished;
  const run=service.runRow;
  service.runRow=async(...args)=>{await running.promise;return run(...args);};
  const second=start(service,'second');
  assert.equal(events.at(-1).previousAutoSaves[0].status,'pending');
  deferred.resolve('one');
  await Promise.all(service.saves);
  assert.equal(events.at(-1).id,second.id);
  assert.equal(events.at(-1).active,true);
  assert.equal(events.at(-1).previousAutoSaves,undefined);
  assert.equal(events.at(-1).autoSave.status,'pending');
  assert.throws(()=>service.previousSaveRows(first.id));
  running.resolve();
  await second.finished;
  await service.close();
  assert.equal(service.summary().autoSave.path,'two');
});

test('two old failures never evict one another; successful jobs continue and a blocked plan survives cancellation',async()=>{
  const service=new BatchService({autoSaveDirectory:()=>'/test',saveResult:async(meta,rows)=>{
    if(rows[0].output==='ok')return 'ok.txt';
    throw new Error('disk full');
  }});
  simulate(service);
  const first=start(service,'first');
  await first.finished;
  const second=start(service,'second');
  await second.finished;
  await start(service,'ok').finished;
  assert.equal(service.summary().recoveryFull,false);
  const current=start(service,'three');
  await current.finished;
  assert.equal(service.summary().recoveryFull,true);
  const plan=service.preview({groups:[{name:'test',targets:'127.0.0.1',username:'test',commands:'four'}]});
  assert.throws(()=>service.start(plan.token),/이전 TXT/);
  assert.equal(service.summary().id,current.id);
  assert.equal(service.previousSaveRows(first.id)[0].output,'first');
  let response=0;
  const discard=exportHandlers(service,{showMessageBox:async(_,options)=>{
    assert.equal(options.defaultId,0);assert.equal(options.cancelId,0);return {response};
  }})['batch:discard-recovery'];
  assert.equal(await discard(first.id),false);
  assert.equal(service.summary().recoveryFull,true);
  await assert.rejects(discard(current.id));
  response=1;
  assert.equal(await discard(first.id),true);
  await assert.rejects(discard(first.id));
  assert.equal(service.summary().recoveryFull,false);
  service.start(plan.token);
  assert.equal(service.previousSaveRows(second.id)[0].output,'second');
  assert.equal(service.previousSaveRows(current.id)[0].output,'three');
  await service.close();
  assert.equal(service.summary().previousAutoSaves,undefined);
  assert.throws(()=>service.previousSaveRows(current.id));
});

test('only a successful full manual TXT export releases a displaced failure while the dialog stays open',async t=>{
  const root=await temp(t),choice=Promise.withResolvers();
  const service=new BatchService({autoSaveDirectory:()=>root,saveResult:async()=>{throw new Error('disk full');}});
  simulate(service);
  const first=start(service,'one');
  await first.finished;
  const handlers=exportHandlers(service,{showSaveDialog:()=>choice.promise});
  const input={jobId:first.id,format:'txt'};
  service.manualExportSaved({...input,status:'success'});
  service.manualExportSaved({...input,format:'xlsx'});
  const writing=handlers['batch:export'](input);
  const second=start(service,'two');
  await second.finished;
  assert.equal(service.previousSaveRows(first.id).length,2);
  await assert.rejects(handlers['batch:discard-recovery'](first.id),/이미 결과/);
  choice.resolve({filePath:path.join(root,'one.txt')});
  await writing;
  assert.equal(service.summary().previousAutoSaves,undefined);
  assert.equal(service.summary().id,second.id);
  assert.equal(service.summary().autoSave.status,'failed');
  await service.close();
});
