'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createUpdateNotice}=require('../src/lib/update-service.cjs');
test('0.2.4 release metadata contains the two release notice lines',()=>{
 const pkg=require('../package.json');
 assert.equal(pkg.version,'0.2.4');
 assert.equal(pkg.sessionDockReleaseNotes,'터미널 이전 출력을 탭을 닫을 때까지 메모리에서 자동 보관할 수 있습니다.\n터미널 색상과 검색 표시를 개선하고 숨긴 탭의 출력 보관 동작을 수정했습니다.');
});
test('notice exposes optional candidate-bound plain summary and rejects malformed values without blocking',()=>{
 let candidate={name:'SessionDock.zip',version:'0.1.8',buildID:'sha256-1',notes:'연결 흐름을 개선했습니다.\n오류 안내를 보완했습니다.'};
 const service=createUpdateNotice({getSettings:()=>({updateDirectory:'C:/updates',updateFromLocalFolder:true,updateSnoozeUntil:0}),saveSettings:()=>{},getStatus:()=>({folder:'C:/updates',candidate}),getGeneration:()=>7});
 assert.equal(service.publish(candidate,'C:/updates',7),true);assert.equal(service.peek().notes,candidate.notes);
 candidate={...candidate,notes:'<img src=x onerror=alert(1)>'};service.publish(candidate,'C:/updates',7);assert.equal(service.peek().notes,candidate.notes);
 for(const notes of [null,42,'','a\nb\nc','a'.repeat(401),'x\u0000y','\ud800']){candidate={...candidate,notes};assert.equal(service.publish(candidate,'C:/updates',7),true);assert.ok(!service.peek().notes);}
});
