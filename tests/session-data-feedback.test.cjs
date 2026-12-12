'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {errorFeedback}=require('../src/renderer/session-data-feedback.cjs');
const {parseCsv}=require('../src/lib/session-table.cjs');
const {registerTableImport}=require('../src/lib/session-table-ipc.cjs');
const {SessionStore}=require('../src/lib/session-store.cjs');
const suffix=' 폴더 열 수를 수동으로 선택해 확인하세요.';
const auto={folderCount:'auto',header:true,hasId:false};
const manual={folderCount:1,header:true,hasId:false};
const custom='rack,label,address,transport,service\nrack-a,Alpha,192.0.2.10,ssh,22\n';
const malformed='"unterminated';
function feedback(error,options){return errorFeedback(error,options).message;}
function failure(data,options){try{parseCsv(data,options);assert.fail('expected error');}catch(e){return e;}}

test('CSV feedback preserves internal errors and gives an action appropriate to the cause and mode',()=>{
 for(const options of [auto,manual]){
  const quote=failure(malformed,options);assert.match(quote.message,/폴더 열 수를 수동/);
  assert.equal(feedback(quote,options),'CSV 따옴표가 닫히지 않았습니다. 예시 CSV처럼 따옴표를 짝지어 저장한 뒤 다시 선택하세요.');
  assert.equal(errorFeedback(quote,options).diagnostic,quote.message);
  const size=failure('x'.repeat(20*1024*1024+1),options);
  assert.equal(feedback(size,options),'파일이 너무 큽니다. 20MB 이하로 줄인 뒤 다시 선택하세요.');
  assert.match(feedback(failure('a"b',options),options),/예시 CSV처럼 따옴표/);
  assert.match(feedback(failure('x,'.repeat(23),options),options),/열 수를 줄인/);
  assert.match(feedback(failure('a\n'.repeat(10002),options),options),/행 수를 줄인/);
 }
 const ambiguous=failure(custom,auto);
 assert.match(feedback(ambiguous,auto),/예시 CSV와 열 순서를 비교한 뒤 폴더 열 개수를 직접/);
 assert.doesNotMatch(feedback(ambiguous,manual),/직접 선택/);
 assert.deepEqual(parseCsv(custom,manual).sessions.map(x=>[x.folder,x.name,x.host,x.port]),[['rack-a','Alpha','192.0.2.10',22]]);
 const invalid=failure('name,host,protocol,port\nAlpha,not a host,ssh,22',auto);
 assert.match(feedback(invalid,auto),/2행: 주소가 올바르지 않습니다\. CSV 내용과 열 설정/);
 assert.match(feedback(failure('name,name,host,protocol,port\nAlpha,Alpha,192.0.2.10,ssh,22',auto),auto),/직접 선택/);
 assert.equal(feedback(failure(Buffer.from([0xff,0xfe]),auto),auto),'CSV 작업을 완료하지 못했습니다. 파일 형식과 접근 권한을 확인한 뒤 다시 시도하세요.');
 const extra=failure('folder,name,host,protocol,port\nrack,Alpha,example.org,ssh,22,SECRET',manual);
 assert.match(feedback(extra,manual),/^2행에 .*폴더 열 개수/);
 const automaticExtra=failure('name,host,protocol,port\nAlpha,example.org,ssh,22,SECRET',auto);
 assert.match(feedback(automaticExtra,auto),/^2행에 .*첫 행의 열 이름/);
 assert.doesNotMatch(feedback(extra,manual),/SECRET/);
 const unknown=errorFeedback(new Error('RAW_SECRET_PATH C:\\private\\token'),auto);
 assert.equal(unknown.message,'CSV 작업을 완료하지 못했습니다. 파일 형식과 접근 권한을 확인한 뒤 다시 시도하세요.');
 assert.doesNotMatch(unknown.diagnostic,/RAW_SECRET_PATH|private|token/);
 const raw='CSV 따옴표가 닫히지 않았습니다.'+suffix;
 assert.equal(feedback(new Error("Error invoking remote method 'sessions:csv-preview': Error: "+raw),auto),'CSV 따옴표가 닫히지 않았습니다. 예시 CSV처럼 따옴표를 짝지어 저장한 뒤 다시 선택하세요.');
});

test('real CSV preview invalidates old approval on failures and cancellation, and imports only confirmed data',async(t)=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'sessiondock-csv-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const paths={};for(const [name,data] of Object.entries({custom,malformed,normal:'name,host,protocol,port\nBravo,192.0.2.11,ssh,22\n'})){paths[name]=path.join(root,name+'.csv');fs.writeFileSync(paths[name],data);}
 paths.large=path.join(root,'large.csv');fs.closeSync(fs.openSync(paths.large,'w'));fs.truncateSync(paths.large,20*1024*1024+1);
 paths.huge=path.join(root,'huge.csv');fs.closeSync(fs.openSync(paths.huge,'w'));fs.truncateSync(paths.huge,64*1024*1024+1);
 const store=new SessionStore(path.join(root,'store'));const handlers={};let chosen;
 registerTableImport({handle:(n,f)=>handlers[n]=f,dialog:{showOpenDialog:async()=>chosen?{filePaths:[chosen]}:{canceled:true}},getWindow:()=>null,store,protectedFiles:()=>[],owner:()=>1});
 const preview=(file,opts)=>{chosen=file;return handlers['sessions:csv-preview'](opts);};
 const apply=(token,confirm=true)=>handlers['sessions:csv-apply']({token,confirm});
 const checkError=(pattern)=>error=>{
  const {message,diagnostic}=errorFeedback(new Error("Error invoking remote method 'sessions:csv-preview': Error: "+error.message),auto);
  assert.match(message,pattern);assert.doesNotMatch(message+diagnostic,/SECRET|sessiondock-csv-/);
  assert.doesNotMatch(message,/UTF|MiB|헤더/);
  return true;
 };
 const unreadable=path.join(root,'SECRET.csv');
 fs.writeFileSync(unreadable,Buffer.from([255,254,65]));
 await assert.rejects(preview(unreadable,auto),checkError(/글자.*예시 CSV 저장/));
 await assert.rejects(preview(paths.huge,auto),checkError(/20MB 이하로 줄인/));
 await assert.rejects(preview(paths.large,auto),checkError(/20MB 이하로 줄인/));
 await assert.rejects(preview(unreadable+'.missing',auto),checkError(/파일 위치/));
 const original=fs.openSync;
 for(const code of ['EACCES','EPERM']){
  const mock=t.mock.method(fs,'openSync',function(name,...args){
   if(name===unreadable)throw Object.assign(new Error('SECRET'),{code});
   return original(name,...args);
  });
  try{await assert.rejects(preview(unreadable,auto),checkError(/읽기 권한/));}finally{mock.mock.restore();}
 }
 const initial=await preview(paths.normal,auto);assert.equal(initial.sessions[0].name,'Bravo');
 await assert.rejects(preview(paths.malformed,auto),/CSV 따옴표가 닫히지/);
 assert.throws(()=>apply(initial.token),/미리보기를 다시 생성/);assert.equal(store.listSessions().length,0);
 for(const opts of [auto,manual]){
  await assert.rejects(preview(paths.large,opts),/20 MiB/);
  await assert.rejects(preview(paths.huge,opts),/CSV 파일이 너무 큽니다/);
  await assert.rejects(preview(paths.malformed,opts),/CSV 따옴표/);
 }
 await assert.rejects(preview(paths.custom,auto),/헤더 또는 마지막/);
 const plan=await preview(paths.custom,manual);assert.equal(plan.sessions[0].host,'192.0.2.10');assert.equal(apply(plan.token,false),null);assert.equal(store.listSessions().length,0);
 assert.throws(()=>apply(plan.token),/미리보기를 다시 생성/);
 const second=await preview(paths.custom,manual);assert.equal(apply(second.token).added,1);assert.deepEqual(store.listSessions().map(x=>[x.name,x.host,x.folder]),[['Alpha','192.0.2.10','rack-a']]);
 const cancelled=await preview(null,auto);assert.equal(cancelled,null);assert.throws(()=>apply(second.token),/미리보기를 다시 생성/);
 const automatic='name,host,protocol,port\nGamma,192.0.2.12,ssh,22\n';
 assert.deepEqual(parseCsv(automatic,{folderCount:'auto',header:false,hasId:true}),parseCsv(automatic,{folderCount:'auto',header:true,hasId:false}));
});
