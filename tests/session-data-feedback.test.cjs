'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { errorFeedback } = require('../src/renderer/session-data-feedback.cjs');

test('CSV feedback changes only the displayed, recognized parser wording', () => {
  const raw = 'CSV 따옴표가 닫히지 않았습니다. 폴더 열 수를 수동으로 선택해 확인하세요.';
  assert.deepEqual(errorFeedback(new Error(raw)), {
    state: 'error',
    message: 'CSV 따옴표가 닫히지 않았습니다. 폴더 열 개수를 수동으로 선택해 확인하세요.',
    diagnostic: raw,
  });
  const unknown = errorFeedback(new Error('폴더 열 수를 포함한 임의의 민감한 오류'));
  assert.equal(unknown.message, 'CSV 작업을 완료하지 못했습니다. 파일 형식과 접근 권한을 확인한 뒤 다시 시도하세요.');
  assert.equal(unknown.diagnostic, 'CSV 작업 오류: 세부 내용은 민감한 정보 보호를 위해 생략했습니다.');
});
