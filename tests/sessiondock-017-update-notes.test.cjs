'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createUpdateNotice}=require('../src/lib/update-service.cjs');
test('0.2.2 release metadata contains the exact two approved notice lines',()=>{
 const pkg=require('../package.json');
 assert.equal(pkg.version,'0.2.2');
 assert.equal(pkg.sessionDockReleaseNotes,'분할 탭 저장·복원, 분할 화면 이동·분리 단축키, 확인 후 분할 그룹 동시전송을 추가했습니다. 다크 테마는 Graphite Teal로 바꿨습니다.\n터미널 출력과 앱 시작을 가볍게 하고 종료·업데이트 중 결과 저장, 세션 가져오기, 빌드 의존성 보안을 보완했습니다.');
});
test('notice exposes optional candidate-bound plain summary and rejects malformed values without blocking',()=>{
 let candidate={name:'SessionDock.zip',version:'0.1.8',buildID:'sha256-1',notes:'연결 흐름을 개선했습니다.\n오류 안내를 보완했습니다.'};
 const service=createUpdateNotice({getSettings:()=>({updateDirectory:'C:/updates',updateFromLocalFolder:true,updateSnoozeUntil:0}),saveSettings:()=>{},getStatus:()=>({folder:'C:/updates',candidate}),getGeneration:()=>7});
 assert.equal(service.publish(candidate,'C:/updates',7),true);assert.equal(service.peek().notes,candidate.notes);
 candidate={...candidate,notes:'<img src=x onerror=alert(1)>'};service.publish(candidate,'C:/updates',7);assert.equal(service.peek().notes,candidate.notes);
 for(const notes of [null,42,'','a\nb\nc','a'.repeat(401),'x\u0000y','\ud800']){candidate={...candidate,notes};assert.equal(service.publish(candidate,'C:/updates',7),true);assert.ok(!service.peek().notes);}
});
