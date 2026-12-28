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
  assert.ok(expired.expires>Date.now());
  assert.equal(expired.expires,service.draft.expires);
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

const {normalizePlan,publicPlan}=require('../src/lib/batch-plan.cjs');
const {failedSnapshot,retryPlan}=require('../src/lib/batch-retry.cjs');
const ordinary='show interfaces',paging='terminal length 0',huawei='screen-length 0 temporary';
function normalized(commands,settings={}){
  return normalizePlan({groups:[{name:'lab',username:'tester',targets:'127.0.0.1',commands:commands.join('\n'),...settings}]});
}
function failedAt(group,commandIndex,completedSetup=group.setup.length){
  const row={id:'0',status:'error',host:'127.0.0.1',port:22,groupIndex:0,commandIndex,completedSetup};
  const failed=failedSnapshot({groups:[group],rows:[row]});
  return action=>retryPlan({failed,credentialBindings:new Map()},{choices:choices(action)}).plan.groups[0];
}

test('retry keeps only proven initial session steps, preserving source, order and user repeats',()=>{
  for(const [commands,settings,expected,source] of [
    [['enable',ordinary],{},['enable'],'list'],
    [[paging,ordinary],{},[paging],'list'],
    [[ordinary],{pagingMode:'cisco'},[paging],'auto'],
    [[ordinary],{pagingMode:'huawei'},[huawei],'auto'],
    [['Ter Len 0',ordinary],{pagingMode:'cisco'},['Ter Len 0'],'list'],
    [[huawei,ordinary],{pagingMode:'huawei'},[huawei],'list'],
    [['enable',paging,ordinary],{},['enable',paging],'list'],
    [['enable',ordinary],{pagingMode:'cisco'},[paging,'enable'],'auto'],
    [[paging,paging,ordinary],{},[paging,paging],'list'],
    [['echo enable','show terminal length 0','custom prep',ordinary],{},[],undefined]
  ]){
    const group=normalized(commands,settings).groups[0];
    const retry=failedAt(group,group.commands.length);
    assert.deepEqual(retry('resend').commands,[...expected,ordinary]);
    assert.equal(retry('resend').setup[0]?.source,source);
    assert.throws(()=>retry('skip'),/없습니다/);
  }
  const plan=normalized(['enable',ordinary],{useEnable:true,pagingMode:'cisco'});
  assert.deepEqual(plan.groups[0].commands,[paging,ordinary]);
  assert.equal(publicPlan(plan).commandCount,3);
  assert.deepEqual(normalized(['super',ordinary],{enableCommand:'super'}).groups[0].commands,[ordinary]);
  const custom=normalized(['super',paging,ordinary],{enableCommand:'super'}).groups[0];
  assert.deepEqual(custom.setup,[{kind:'cisco',ordinal:2,source:'list'}]);
  assert.throws(()=>normalized(Array(200).fill(ordinary),{useEnable:true}),/200/);
});

test('only one matching transition in the initial block is supplied by the option',()=>{
  for(const [list,options,expected] of [
    [[paging,'enable',ordinary],{},[paging,ordinary]],
    [['enable',ordinary],{pagingMode:'cisco'},[paging,ordinary]],
    [[paging,'EN',ordinary],{pagingMode:'cisco'},[paging,ordinary]],
    [[paging,'enable','enable',ordinary],{},[paging,'enable',ordinary]],
    [[paging,'enable 5',ordinary],{},[paging,'enable 5',ordinary]],
    [[paging,'enable 5','enable',ordinary],{},[paging,'enable 5','enable',ordinary]],
    [[paging,'show clock','enable',ordinary],{},[paging,'show clock','enable',ordinary]],
    [[paging,'super',ordinary],{enableCommand:'super'},[paging,ordinary]]
  ]){
    const {groups:[group]}=normalized(list,{useEnable:true,...options});
    assert.deepEqual(group.commands,expected);
    if(!list.includes('show clock'))assert.deepEqual(failedAt(group,group.commands.length)('resend').commands,expected);
  }
});

test('uncertain preparation cannot be skipped, guessed, or replayed alone after a mode change',()=>{
  const group=normalized(['enable',paging,ordinary]).groups[0];
  const second=failedAt(group,2,1);
  assert.deepEqual(second('resend').commands,group.commands);
  assert.throws(()=>second('skip'));
  assert.throws(()=>failedAt(group,3,1)('resend'));
  assert.throws(()=>failedAt(normalized(['enable',paging]).groups[0],2,1)('resend'));
  for(const [setup,change] of [['enable','disable'],[paging,'terminal length 24'],[huawei,'screen-length 30 temporary']]){
    const g=normalized([setup,change,ordinary]).groups[0];
    assert.throws(()=>failedAt(g,3)('resend'));
    assert.throws(()=>failedAt(g,2)('skip'));
    assert.deepEqual(failedAt(g,2)('resend').commands,g.commands);
  }
});

for(const protocol of ['ssh','telnet'])test(protocol+' reconnect restores setup through repeated failures without repeating ordinary work',async t=>{
  const {batchFixture}=require('../scripts/batch-fixture.cjs');
  const {txt}=require('../src/lib/batch-export.cjs');
  const peer=await batchFixture({protocol,replyToCommand(line,connection){
    if(line===ordinary&&connection===1)return null;
    if(line===paging&&connection===2)return protocol==='ssh'?'\r\n% Invalid input\r\ndevice# ':'\r\nError: Unrecognized command\r\ndevice# ';
  }});
  const service=new BatchService({autoTrustHostKey:true,ask:()=>({password:peer.privilegePassword})});
  t.after(async()=>{await service.close();await peer.close();});
  const before='echo enable',after='show version';
  const plan=service.preview({groups:[{protocol,name:'lab',username:peer.username,targets:peer.host+':'+peer.port,
    commands:[...(protocol==='telnet'?[paging,'enable']:['enable',paging]),before,ordinary,after].join('\n'),useEnable:protocol==='telnet',
    pagingMode:'cisco',quietMs:150,timeoutMs:2500,responseTimeoutMs:1200}]});
  async function run(plan){
    const {id}=service.start(plan.token,{password:peer.password});
    await service.job.finished;
    const [row]=service.exportRows({jobId:id});
    assert.equal(row.teardown.closed,true);
    assert(!JSON.stringify(row).includes(peer.privilegePassword));
    assert(!txt([row]).includes(peer.password));
    assert.deepEqual(row.outputs.map(o=>o.command),peer.metrics.connections.at(-1));
    return row;
  }
  const retry=action=>service.preview({retryJobId:service.job.id,choices:choices(action)});
  assert.equal((await run(plan)).failureCode,'FIRST_RESPONSE_TIMEOUT');
  assert.throws(()=>retry('include'));
  assert.throws(()=>retry('exclude'));
  assert.equal(peer.metrics.connections.length,1);
  const preview=retry('resend');
  assert.equal(preview.commandCount,4);
  assert.equal((await run(preview)).failureCode,'DEVICE_COMMAND_ERROR');
  assert.throws(()=>retry('skip'));
  const final=await run(retry('resend'));
  assert.equal(final.status,'success');
  assert.equal(final.commandIndex,4);
  assert.match(txt([final]),/명령 4\/4/);
  assert.deepEqual(peer.metrics.connections,[
    ['enable',paging,before,ordinary],['enable',paging],['enable',paging,ordinary,after]
  ]);
});

test('pending separate enable and login failure share one unchanged approval group',()=>{
  const {groups}=normalized(['show clock','show version',ordinary],{useEnable:true,pagingMode:'cisco'});
  const row={status:'error',host:'127.0.0.1',groupIndex:0};
  const failed=failedSnapshot({groups,rows:[
    {...row,id:'0',port:3000,commandIndex:1,enableAttempted:true,enablePending:true},
    {...row,id:'1',port:3001,commandIndex:0}
  ]});
  const {plan}=retryPlan({failed,credentialBindings:new Map()},{choices:choices('resend','include')});
  const approved=publicPlan(plan);
  assert.equal(approved.groups.length,1);
  assert.deepEqual(approved.groups[0].targets.map(t=>[t.port,t.action]),[[3000,'resend'],[3001,'include']]);
  assert.deepEqual(approved.groups[0].commands,groups[0].commands);
  assert.equal(approved.commandCount,10);
});

test('reaching an inline session change requires explicit review of the whole original list',()=>{
  for(const step of ['enable','EN','en 0','Enable 15',paging,'Ter Len 0',huawei]){
    const group=normalized(['show clock',step,ordinary]).groups[0];
    assert.throws(()=>failedAt(group,1)('skip'));
    assert.deepEqual(failedAt(group,1)('resend').commands,group.commands);
    for(const index of [2,3]){
      const retry=failedAt(group,index);
      for(const action of ['resend','skip','include','exclude'])assert.throws(()=>retry(action));
      assert.deepEqual(retry('restart').commands,group.commands);
    }
  }
  for(const text of ['echo enable','enable 16','show terminal length 0','echo screen-length 0 temporary']){
    const group=normalized(['show clock',text,ordinary]).groups[0];
    assert.deepEqual(failedAt(group,3)('resend').commands,[ordinary]);
    assert.throws(()=>failedAt(group,3)('restart'));
  }
  const conflict=normalized(['enable','show clock','disable','en 5',ordinary]).groups[0];
  assert.throws(()=>failedAt(conflict,5)('restart'));
});

test('repeated retry restores original order only on fresh approval for the chosen failed endpoint',async t=>{
  const service=new BatchService();
  t.after(()=>service.close());
  const commands=['show clock','show version','enable',ordinary],sent=[];
  service.runRow=async(job,row,g)=>{
    sent.push([row.port,...g.commands]);
    row.commandIndex=job.rows.length===3?2:g.commands.length;
    service.setStatus(job,row,row.port===3002||sent.length===6?'success':'error');
  };
  async function start(plan){
    service.start(plan.token,{password:''});
    await service.job.finished;
  }
  await start(service.preview({groups:[{name:'lab',username:'qa',commands:commands.join('\n'),
    targets:'127.0.0.1:3000\n127.0.0.1:3001\n127.0.0.1:3002'}]}));
  const preview=(...actions)=>service.preview({retryJobId:service.job.id,choices:choices(...actions)});
  await start(preview('resend','resend'));
  assert.deepEqual(sent.slice(3),[3000,3001].map(port=>[port,...commands.slice(1)]));
  const retryJobId=service.job.id,options=service.preview({retryJobId});
  assert.deepEqual(options.groups[0].originalCommands,commands);
  options.groups[0].originalCommands.shift();
  for(const action of ['resend','skip','include','exclude'])assert.throws(()=>preview(action,'exclude'));
  assert.throws(()=>service.preview({retryJobId,choices:[{id:'0',action:'restart',commands:['enable']},{id:'1',action:'exclude'}]}));
  const cancelled=preview('restart','exclude');
  service.clearPreview();
  assert.throws(()=>service.start(cancelled.token,{password:''}));
  assert.equal(sent.length,5);
  const full=preview('restart','exclude');
  assert.deepEqual(full.groups[0].commands,commands);
  full.groups[0].commands.shift();
  await start(full);
  assert.deepEqual(sent.slice(5),[[3000,...commands]]);
});

test('safety: a single explicit enable and matching option send only one transition',()=>{
  const group = normalized(['enable'],{useEnable:true}).groups[0];
  assert.equal(group.enableCommand,'enable');
  assert.deepEqual(group.commands,[]);
});

for(const [mode,command] of [['cisco',paging],['huawei',huawei]]) {
  test('safety: an inline '+mode+' paging rejection stops later writes',async t=>{
    const {batchFixture} = require('../scripts/batch-fixture.cjs');
    const peer = await batchFixture({protocol:'telnet',replyToCommand(line){
      if(line===command)return '\r\n% Invalid input detected at marker.\r\ndevice# ';
    }});
    const service = new BatchService({autoTrustHostKey:true});
    t.after(async()=>{await service.close();await peer.close();});
    const plan = service.preview({groups:[{protocol:'telnet',name:'local',username:peer.username,
      targets:peer.host+':'+peer.port,commands:['show clock',command,ordinary].join('\n'),
      pagingMode:mode,quietMs:150,timeoutMs:2500,responseTimeoutMs:1200}]});
    const {id} = service.start(plan.token,{password:peer.password});
    await service.job.finished;
    assert.deepEqual(peer.metrics.commands,['show clock',command]);
    assert.equal(service.exportRows({jobId:id})[0].failureCode,'DEVICE_COMMAND_ERROR');
  });
}

for(const completion of ['quiet','prompt']){
  test('safety: continuing after an ordinary command error never reports success or retries the last command ('+completion+')',async t=>{
    const {batchFixture}=require('../scripts/batch-fixture.cjs');
    const peer=await batchFixture({protocol:'telnet',replyToCommand(line){
      if(line==='show bad')return '\r\n% Invalid input detected at marker.\r\ndevice# ';
    }});
    const service=new BatchService({autoTrustHostKey:true});
    t.after(async()=>{await service.close();await peer.close();});
    const plan=service.preview({groups:[{protocol:'telnet',name:'local',username:peer.username,
      targets:peer.host+':'+peer.port,commands:'show bad\nshow clock',stopOnError:false,
      completion,quietMs:150,timeoutMs:2500,responseTimeoutMs:1200}]});
    const {id}=service.start(plan.token,{password:peer.password});
    await service.job.finished;
    const [row]=service.exportRows({jobId:id});
    assert.deepEqual(peer.metrics.commands,['show bad','show clock']);
    assert.equal(row.status,'error');
    assert.equal(row.failureCode,'DEVICE_COMMAND_CONTINUED');
    assert.match(row.message,/1번째/);
    const [failed]=service.job.failed.rows;
    assert.ok(failed.blocked);
    assert.throws(()=>retryPlan(service.job,{choices:[{id:failed.id,action:'resend'}]}),/다시 확인/);
  });
}
