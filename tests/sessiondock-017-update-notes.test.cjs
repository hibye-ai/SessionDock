'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createUpdateNotice}=require('../src/lib/update-service.cjs');
test('0.2.3 release metadata contains the two release notice lines',()=>{
 const pkg=require('../package.json');
 assert.equal(pkg.version,'0.2.3');
 assert.equal(pkg.sessionDockReleaseNotes,'SFTP에서 파일을 검색하고 이전 폴더로 돌아갈 수 있습니다. 여러 파일을 전송할 때 이름이 겹치는 파일을 건너뛸 수 있습니다.\n세션 일괄 편집과 자동화 단계 복제를 추가하고, 재접속 시 명령 중복 전송 방지와 작은 화면에서의 표시를 개선했습니다.');
});
test('notice exposes optional candidate-bound plain summary and rejects malformed values without blocking',()=>{
 let candidate={name:'SessionDock.zip',version:'0.1.8',buildID:'sha256-1',notes:'연결 흐름을 개선했습니다.\n오류 안내를 보완했습니다.'};
 const service=createUpdateNotice({getSettings:()=>({updateDirectory:'C:/updates',updateFromLocalFolder:true,updateSnoozeUntil:0}),saveSettings:()=>{},getStatus:()=>({folder:'C:/updates',candidate}),getGeneration:()=>7});
 assert.equal(service.publish(candidate,'C:/updates',7),true);assert.equal(service.peek().notes,candidate.notes);
 candidate={...candidate,notes:'<img src=x onerror=alert(1)>'};service.publish(candidate,'C:/updates',7);assert.equal(service.peek().notes,candidate.notes);
 for(const notes of [null,42,'','a\nb\nc','a'.repeat(401),'x\u0000y','\ud800']){candidate={...candidate,notes};assert.equal(service.publish(candidate,'C:/updates',7),true);assert.ok(!service.peek().notes);}
});
