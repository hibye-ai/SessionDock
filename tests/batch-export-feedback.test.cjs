'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const { batchExportErrorText }=require('../src/renderer/batch-export-feedback.cjs');
const { BatchService }=require('../src/lib/batch-service.cjs');

test('only known export limits expose an actionable message',()=>{
  const limit='Excel의 행 제한을 초과했습니다. 장비를 나눠 저장하거나 TXT로 저장해 주세요.';
  assert.equal(batchExportErrorText(new Error(`Error invoking remote method 'batch:export': Error: ${limit}`)), 'Excel의 행 제한을 초과했습니다. TXT로 저장해 주세요.');
  for (const source of ['Excel 결과 셀이 너무 많습니다. 장비를 나눠 저장하거나 TXT로 저장해 주세요.', '결과 파일을 만들지 못했습니다. 장비를 나눠 저장해 주세요.', '결과 파일 생성 시간이 초과되었습니다. 장비를 나눠 저장해 주세요.', '결과 파일을 만드는 데 필요한 메모리가 부족합니다. 장비를 나눠 저장해 주세요.']) {
    assert.match(batchExportErrorText(source),/검색·필터 결과만 저장/);
  }
  assert.equal(batchExportErrorText(new Error('EACCES: C:\\private\\secret')),'결과를 저장하지 못했습니다. 다시 시도해 주세요.');
  assert.equal(batchExportErrorText(new Error(limit+' C:\\private\\secret')),'결과를 저장하지 못했습니다. 다시 시도해 주세요.');
});

test('full TXT recovery keeps the cause without suggesting unavailable filters',()=>{
  assert.equal(batchExportErrorText('결과 파일 생성 시간이 초과되었습니다. 장비를 나눠 저장해 주세요.',{fullOnly:true}),
    '결과 파일 생성 시간이 초과되었습니다. 다시 시도해 주세요.');
  assert.equal(batchExportErrorText(new Error('EACCES: C:\\private\\secret'),{fullOnly:true}),
    '결과를 저장하지 못했습니다. 다시 시도해 주세요.');
});

test('result export uses the same filters as the displayed device list',()=>{
  const service=Object.create(BatchService.prototype);
  const row=(id,host,status)=>({id,host,status,group:'fixture',username:'demo',message:'',outputs:[],output:'fixture output',secrets:[]});
  service.job={id:'fixture-job',active:false,rows:[row('one','192.0.2.10','error'),row('two','192.0.2.11','success')]};
  const filter={jobId:'fixture-job',query:'192.0.2.11',status:'success'};
  assert.deepEqual(service.rows(filter).rows.map(item=>item.host),['192.0.2.11']);
  assert.deepEqual(service.exportRows(filter).map(item=>item.host),['192.0.2.11']);
  assert.equal(service.exportRows({jobId:'fixture-job'}).length,2);
});
