'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {uploadFiles}=require('../src/lib/sftp-upload.cjs');
function fixture(names,entries=[],answers=[]){
  const prompts=[],sent=[];
  const ssh={
    listDirectory:async()=>({path:'/remote',entries}),
    upload:async(id,source,target,expected)=>{
      sent.push({id,source,target,expected});
      return {transferId:'transfer-'+sent.length};
    }
  };
  const confirm=async options=>{prompts.push(options);return {response:answers.shift()};};
  const filePaths=names.map((name,i)=>path.resolve('sample-'+i,name));
  return {ssh,prompts,sent,start:()=>uploadFiles({ssh,id:'session',directory:'/remote',filePaths,confirm})};
}
const file={name:'report',type:'file',size:12,mtime:22,permissions:0o640};
test('upload selection distinguishes skip from cancelling the remaining items',async()=>{
  const f=fixture(['바로','report','other','last'],[file,{...file,name:'other'}],[0,2]);
  const result=await f.start();
  assert.deepEqual(f.sent.map(s=>[s.target,s.expected]),[['/remote/바로',null]]);
  assert.equal(f.prompts.length,2);
  assert.deepEqual(f.prompts[0].buttons,['건너뛰기','덮어쓰기','나머지 취소']);
  assert.equal(f.prompts[0].cancelId,2);
  assert.ok(f.prompts[0].detail.includes('/remote/report'));
  assert.deepEqual([result.count,result.skipped,result.remaining,result.cancelled],[1,1,2,true]);
});
test('rejecting a single replacement cancels without a write',async()=>{
  const f=fixture(['report'],[file],[0]);
  const result=await f.start();
  assert.deepEqual(f.prompts[0].buttons,['취소','덮어쓰기']);
  assert.equal(result.cancelled,true);
  assert.equal(f.sent.length,0);
});
test('upload approval includes the listed snapshot and is scoped to one target',async()=>{
  const f=fixture(['report','new'],[file],[1]);
  const result=await f.start();
  assert.deepEqual(f.sent.map(s=>s.expected),[file,null]);
  assert.equal(result.count,2);
  assert.equal(result.transferId,'transfer-2');
});
test('duplicate basenames require fresh approval for the first result',async()=>{
  const f=fixture(['report','report'],[],[1]);
  f.ssh.remoteProperties=async(id,target)=>{assert.equal(target,'/remote/report');return file;};
  await f.start();
  assert.equal(f.prompts.length,1);
  assert.deepEqual(f.sent.map(s=>s.expected),[null,file]);
});
for(const type of ['symlink','directory','other'])test('upload refuses replacement of a '+type,async()=>{
  const f=fixture(['report'],[{...file,type}],[1]);
  const result=await f.start();
  assert.equal(f.prompts.length,0);
  assert.equal(f.sent.length,0);
  assert.equal(result.failed,true);
  assert.match(result.warning,/일반 파일/);
});
for(const code of ['TRANSFER_CANCELLED','UPLOAD_COMMIT_UNKNOWN','STALE_REMOTE_ENTRY'])test('retains partial successes on '+code,async()=>{
  const f=fixture(['first','second','third']);
  const upload=f.ssh.upload;
  f.ssh.upload=async(...args)=>{
    if(f.sent.length)throw Object.assign(Error('확인해 주세요.'),{code,transferId:'error-id',cleanupUnknown:code==='TRANSFER_CANCELLED'});
    return upload(...args);
  };
  const result=await f.start();
  assert.equal(f.sent.length,1);
  assert.equal(result.count,1);
  assert.equal(result.remaining,1);
  assert.equal(result.file,'second');
  assert.equal(result.transferId,'error-id');
  assert.equal(result.cancelled,code==='TRANSFER_CANCELLED');
  assert.equal(result.unconfirmed,code==='UPLOAD_COMMIT_UNKNOWN');
  assert.match(result.warning,/확인/);
});
