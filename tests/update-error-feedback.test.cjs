'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { updateErrorText } = require('../src/renderer/update-error-feedback.cjs');

test('known updater errors are translated only after the IPC prefix is removed', () => {
  assert.equal(updateErrorText(new Error("Error invoking remote method 'update:prepare': Error: Release changed during verification.")),
    '확인 중 업데이트 파일이 변경되었습니다. 다시 확인해 주세요.');
  assert.equal(updateErrorText('Release install version mismatch.'), '업데이트 설치 버전이 일치하지 않습니다. 다시 확인해 주세요.');
  assert.match(updateErrorText('Release ZIP copy size/SHA256 mismatch.'), /크기나 내용/);
  assert.match(updateErrorText('Release install plan SHA256 mismatch.'), /설치 계획이 확인한 내용/);
  assert.match(updateErrorText('ASAR 헤더가 잘렸습니다.'), /앱 파일/);
  assert.equal(updateErrorText('재시작 실패, 복구 완료. 백업 및 저널: C:\\백업 및 저널'), '재시작 실패, 복구 완료. 백업 및 복구 기록 위치: C:\\백업 및 저널');
  const fallback='업데이트 작업을 완료하지 못했습니다. 파일과 설정을 확인한 뒤 다시 시도해 주세요.';
  assert.equal(updateErrorText('Release changed during verification. extra detail'), fallback);
  assert.equal(updateErrorText('외부 오류 원문 C:\\private\\token'), fallback);
  assert.equal(updateErrorText('EACCES: C:\\private\\token'), '업데이트 파일에 접근할 수 없습니다. 경로와 권한을 확인해 주세요.');
  assert.match(updateErrorText('EBUSY: C:\\private\\token'), /다른 앱에서 사용 중/);
  assert.match(updateErrorText('ENOSPC: C:\\private\\token'), /디스크 공간이 부족/);
  assert.equal(updateErrorText('복구 실패: 백업 보존 C:\\backup\\keep'), '복구 실패: 백업 보존 C:\\backup\\keep');
  assert.equal(updateErrorText('EACCES: secret (백업 및 저널: C:\\backup\\keep)'), '업데이트 파일에 접근할 수 없습니다. 경로와 권한을 확인해 주세요. 복구를 완료했습니다. 백업 및 복구 기록 위치: C:\\backup\\keep');
  assert.equal(updateErrorText('업데이트 서버 응답에 실패했습니다. (HTTP 503)'), '업데이트 서버 응답에 실패했습니다. (HTTP 503)');
  assert.equal(updateErrorText('업데이트에 필요한 디스크 공간이 부족합니다.'), '업데이트에 필요한 디스크 공간이 부족합니다.');
  const pending='미완료 업데이트가 있습니다. 앱을 종료한 뒤 update_helper.py recover로 명시 복구해 주세요. 기록: C:\\backup\\pending.json';
  assert.equal(updateErrorText(pending),pending);
  assert.equal(updateErrorText('준비된 파일이 변경되었습니다: resources/app.asar'), '준비된 파일이 변경되었습니다: resources/app.asar');
  assert.equal(updateErrorText('준비된 파일이 변경되었습니다: secret\nother'),fallback);
  assert.equal(updateErrorText('준비된 파일이 변경되었습니다: C:\\private\\token'),fallback);
  assert.equal(updateErrorText('사전 검사: C:\\private\\token (읽기 전용, WinError 5)'),fallback);
  assert.match(updateErrorText('사전 검사: resources/app.asar (읽기 전용, WinError 5)'),/파일 권한/);
});
