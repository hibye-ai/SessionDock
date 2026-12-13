'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createUpdateNotice}=require('../src/lib/update-service.cjs');
test('0.2.0 release metadata contains the exact two approved notice lines',()=>{
 const pkg=require('../package.json');
 assert.equal(pkg.version,'0.2.0');
 assert.equal(pkg.sessionDockReleaseNotes,'일괄 실행에서 실패 장비만 다시 승인해 실행하고 전체 결과를 TXT로 자동 저장할 수 있습니다.\n세션 검색 성능과 SFTP 키보드 조작, 작은 창에서의 사용성을 개선했습니다.');
});
test('notice exposes optional candidate-bound plain summary and rejects malformed values without blocking',()=>{
 let candidate={name:'SessionDock.zip',version:'0.1.8',buildID:'sha256-1',notes:'연결 흐름을 개선했습니다.\n오류 안내를 보완했습니다.'};
 const service=createUpdateNotice({getSettings:()=>({updateDirectory:'C:/updates',updateFromLocalFolder:true,updateSnoozeUntil:0}),saveSettings:()=>{},getStatus:()=>({folder:'C:/updates',candidate}),getGeneration:()=>7});
 assert.equal(service.publish(candidate,'C:/updates',7),true);assert.equal(service.peek().notes,candidate.notes);
 candidate={...candidate,notes:'<img src=x onerror=alert(1)>'};service.publish(candidate,'C:/updates',7);assert.equal(service.peek().notes,candidate.notes);
 for(const notes of [null,42,'','a\nb\nc','a'.repeat(401),'x\u0000y','\ud800']){candidate={...candidate,notes};assert.equal(service.publish(candidate,'C:/updates',7),true);assert.ok(!service.peek().notes);}
});
