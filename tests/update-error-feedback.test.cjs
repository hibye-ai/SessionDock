'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { updateErrorText } = require('../src/renderer/update-error-feedback.cjs');

test('known updater errors are translated only after the IPC prefix is removed', () => {
  assert.equal(updateErrorText(new Error("Error invoking remote method 'update:prepare': Error: Release changed during verification.")),
    '확인 중 업데이트 파일이 변경되었습니다. 다시 확인해 주세요.');
  assert.equal(updateErrorText('Release install version mismatch.'), '업데이트 설치 버전이 일치하지 않습니다. 다시 확인해 주세요.');
  assert.equal(updateErrorText('Release changed during verification. extra detail'), 'Release changed during verification. extra detail');
  assert.equal(updateErrorText('외부 오류 원문'), '외부 오류 원문');
});
