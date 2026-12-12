'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { batchTimingError } = require('../src/lib/batch-timing.cjs');

test('timing relationship preserves the existing strict and inclusive boundaries', () => {
  for (const responseTimeoutMs of [999,1000,1001]) for (const quietMs of [999,1000,1001])
    for (const loginTimeoutMs of [999,1000,1001]) for (const completion of ['quiet','prompt']) {
      const timeoutMs=1000;
      const previous=responseTimeoutMs>timeoutMs||quietMs>timeoutMs||(completion!=='quiet'&&quietMs===timeoutMs)||quietMs>=loginTimeoutMs;
      assert.equal(Boolean(batchTimingError({responseTimeoutMs,timeoutMs,quietMs,loginTimeoutMs,completion})),previous);
    }
  assert.equal(batchTimingError({responseTimeoutMs:1001,timeoutMs:1000,quietMs:1001,loginTimeoutMs:999,completion:'prompt'}),'response-timeout');
  assert.equal(batchTimingError({responseTimeoutMs:1000,timeoutMs:1000,quietMs:1000,loginTimeoutMs:2000,completion:'prompt'}),'quiet-prompt');
  assert.equal(batchTimingError({responseTimeoutMs:1000,timeoutMs:1000,quietMs:1000,loginTimeoutMs:1000,completion:'quiet'}),'quiet-login');
  assert.equal(batchTimingError({responseTimeoutMs:1000,timeoutMs:1000,quietMs:1000,loginTimeoutMs:1001,completion:'quiet'}),null);
});
