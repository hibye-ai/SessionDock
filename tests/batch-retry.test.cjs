'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {BatchService}=require('../src/lib/batch-service.cjs');

async function mixed(t,progress){
  const service=new BatchService();
  t.after(()=>service.close());
  const targets=progress.map((_,i)=>'127.0.0.1:'+(3000+i)).join('\n');
  service.runRow=async(job,row)=>{
    const n=progress[row.id];
    row.commandIndex=typeof n==='number'?n:0;
    service.setStatus(job,row,typeof n==='number'?'error':n);
  };
  const plan=service.preview({groups:[{name:'서울',targets,commands:'show\nshow\nend',username:'qa'}]});
  const {id}=service.start(plan.token,{password:'prior'});
  await Promise.allSettled(service.job.workers);
  return {service,retryJobId:id};
}
const choices=(...actions)=>actions.map((action,i)=>({id:String(i),action}));

test('retry binds each endpoint to a command ordinal even with identical commands',async t=>{
  const {service,retryJobId}=await mixed(t,[0,1,2,3,'success','cancelled']);
  const data=service.preview({retryJobId});
  assert.deepEqual(data.rows.map(r=>r.port),[3000,3001,3002,3003]);
  assert(!JSON.stringify(data).includes('prior'));
  data.rows[0].port=1234;data.groups[0].commands[0]='changed';
  const input={retryJobId,choices:choices('include','resend','skip','skip')};
  const plan=service.preview(input);
  assert.deepEqual(plan.groups.map(g=>[g.name,g.targets.map(t=>t.port),g.commands]),[
    ['서울',[3000,3001],['show','show','end']],['서울',[3002],['end']]]);
  assert.throws(()=>service.start(plan.token));
  const sent=[];
  service.runRow=async(job,row,g)=>{sent.push([row.port,g.commands,job.password]);service.setStatus(job,row,'success');};
  service.start(plan.token,{password:''});
  assert.throws(()=>service.start(plan.token,{password:''}));
  assert.throws(()=>service.preview(input));
  await Promise.allSettled(service.job.workers);
  assert.deepEqual(sent,[[3000,['show','show','end'],''],[3001,['show','show','end'],''],[3002,['end'],'']]);
  assert.throws(()=>service.preview(input));
  assert.throws(()=>service.preview({retryJobId:service.job.id}));
});

test('wrong job, changed target, unresolved, empty, cancelled and expired approvals cannot send',async t=>{
  const {service,retryJobId}=await mixed(t,[3,0]);
  const input={retryJobId,choices:choices('resend','exclude')};
  assert.throws(()=>service.preview({...input,retryJobId:'old'}));
  for(const first of ['skip','exclude','include',''])assert.throws(()=>service.preview({retryJobId,choices:choices(first,'exclude')}));
  assert.throws(()=>service.preview({...input,choices:[{...input.choices[0],host:'127.0.0.2'},input.choices[1]]}));
  assert.throws(()=>service.preview({...input,choices:input.choices.toReversed()}));
  const expired=service.preview(input);
  service.draft.expires=0;
  assert.throws(()=>service.start(expired.token,{password:''}));
  const plan=service.preview(input);
  service.cancel();
  assert.throws(()=>service.start(plan.token,{password:''}));
  assert.equal(service.summary().id,retryJobId);
});

test('retry uses the complete job beyond filtered pages',async t=>{
  const {service,retryJobId}=await mixed(t,[...Array(105).fill(0),'success']);
  assert.equal(service.rows({jobId:retryJobId,status:'success'}).total,1);
  assert.equal(service.preview({retryJobId}).rows.length,105);
});

test('loopback disconnect never advances silently and a changed key blocks the new job',async t=>{
  const {batchFixture}=require('../scripts/batch-fixture.cjs');
  const peer=await batchFixture();
  let changed=false;
  const service=new BatchService({autoTrustHostKey:true,knownHosts:{get:()=>changed?'different-key':null}});
  t.after(async()=>{await service.close();await peer.close();});
  const plan=service.preview({groups:[{name:'종료',username:peer.username,targets:peer.host+':'+peer.port,
    commands:'echo BEFORE\nexit\necho AFTER',quietMs:150,timeoutMs:3000,prompt:'device#'}]});
  service.start(plan.token,{password:peer.password});
  await service.job.finished;
  const retryJobId=service.job.id;
  assert.deepEqual(peer.metrics.commands,['echo BEFORE','exit']);
  assert.equal(service.preview({retryJobId}).rows[0].commandIndex,2);
  assert.throws(()=>service.preview({retryJobId,choices:choices('include')}));
  const next=service.preview({retryJobId,choices:choices('skip')});
  assert.deepEqual(next.groups[0].commands,['echo AFTER']);
  changed=true;
  service.start(next.token,{password:peer.password});
  await service.job.finished;
  assert.equal(service.job.rows[0].failureCode,'HOST_KEY_CHANGED');
  assert.deepEqual(peer.metrics.commands,['echo BEFORE','exit']);
});
