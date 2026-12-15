'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { parseReaderOutput } = require('./putty-registry.cjs');

try {
  parentPort.postMessage({ type: 'result', value: parseReaderOutput(workerData) });
} catch (error) {
  // Forward only the parser's fixed messages, never source data or diagnostics.
  const known = ['ERR_PUTTY_REGISTRY', 'ERR_PUTTY_REGISTRY_LIMIT'].includes(error?.code);
  parentPort.postMessage({
    type: 'error',
    code: known ? error.code : 'ERR_PUTTY_REGISTRY',
    message: known ? error.message : 'PuTTY 레지스트리 읽기 결과를 해석하지 못했습니다.'
  });
}
