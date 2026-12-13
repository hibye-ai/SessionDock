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
