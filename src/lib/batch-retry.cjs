'use strict';

// Keep normalized endpoints and commands in the main process. Never retain
// inline key secrets or accept a replacement host/command from the renderer.
function failedSnapshot(job){
  const groups=new Map(),rows=[];
  for(const row of job.rows){
    if(row.status!=='error')continue;
    const {id,groupIndex,host,port,commandIndex,message}=row;
    if(!groups.has(groupIndex))groups.set(groupIndex,{...job.groups[groupIndex],passphrase:''});
    rows.push({id,groupIndex,host,port,commandIndex,message,enablePending:!!row.enablePending});
  }
  return {groups,rows};
}

function retryOptions(job){
  const {groups,rows}=job.failed;
  return {
    jobId:job.id,
    groups:[...groups.values()].map(g=>({index:g.index,name:g.name,protocol:g.profile.protocol,
      commands:g.commands,enableCommand:g.enableCommand,key:g.profile.authType==='key'&&!g.credentialId})),
    rows
  };
}

function retryPlan(job,{choices,keys=[]}){
  const {groups,rows}=job.failed;
  const invalid=()=>{throw new Error('실패 장비와 미확인 명령을 다시 확인해 주세요.');};
  if(!Array.isArray(choices)||choices.length!==rows.length||!Array.isArray(keys))invalid();
  const plan={groups:[],devices:[],duplicates:0,concurrency:job.concurrency};
  const variants=new Map(),credentials=new Set();
  for(const [i,row] of rows.entries()){
    const {id,groupIndex,host,port,commandIndex,enablePending}=row;
    const choice=choices[i];
    if(!choice||choice.id!==id||Object.keys(choice).some(k=>!['id','action'].includes(k)))invalid();
    const action=choice.action;
    if(action==='exclude')continue;
    const uncertain=commandIndex>0||enablePending;
    if(uncertain?!['resend','skip'].includes(action):action!=='include')invalid();
    const group=groups.get(groupIndex);
    const start=commandIndex-(commandIndex&&action==='resend'?1:0);
    if(start===group.commands.length)continue;
    const enableCommand=enablePending&&action==='skip'?'':group.enableCommand;
    const variant=JSON.stringify([groupIndex,start,enableCommand]);
    if(!variants.has(variant)){
      const index=plan.groups.length;
      let passphrase='';
      if(group.credentialId)credentials.add(group.credentialId);
      else if(group.profile.authType==='key'){
        passphrase=keys[groupIndex];
        if(typeof passphrase!=='string'||passphrase.length>16384||/[\x00-\x1f\x7f]/.test(passphrase))invalid();
      }
      plan.groups.push({...group,index,passphrase,commands:group.commands.slice(start),enableCommand,
        pagingMode:start?'none':group.pagingMode});
      variants.set(variant,index);
    }
    plan.devices.push({host,port,groupIndex:variants.get(variant)});
  }
  if(!plan.devices.length)throw new Error('재실행할 장비와 명령이 없습니다.');
  const credentialBindings=new Map([...job.credentialBindings].filter(([id])=>credentials.has(id)));
  return {plan,credentialBindings,sourceJob:job.id};
}
module.exports={failedSnapshot,retryOptions,retryPlan};
