'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const { startupErrorText }=require('../src/lib/native-error-feedback.cjs');

test('startup dialog gives actionable known causes without exposing external paths',()=>{
  assert.match(startupErrorText({code:'EACCES',message:'C:\\private\\secret'}),/접근 권한/);
  assert.match(startupErrorText({code:'ENOSPC',message:'C:\\private\\secret'}),/디스크 공간/);
  assert.match(startupErrorText({code:'EBUSY',message:'C:\\private\\secret'}),/다른 앱/);
  assert.match(startupErrorText({code:'ERR_STORE_LOAD',message:'private'}),/기존 파일은 변경하지 않았습니다/);
  assert.doesNotMatch(startupErrorText(new Error('C:\\private\\secret')),/private|secret/);
});
