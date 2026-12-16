'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { importSecureCrtDirectory, importSecureCrtXml } = require('./securecrt-import.cjs');

function parse({ kind, input }) {
  if (kind === 'directory') return importSecureCrtDirectory(input);
  if (kind === 'xml') return importSecureCrtXml(input);
  if (kind === 'xml-file') {
    // Use the very same bounded reader and legacy policy as sessions:import.
    const { readSessionFile } = require('./session-file.cjs');
    return importSecureCrtXml(readSessionFile(input, { legacy: true }));
  }
  throw new Error('Unknown import kind');
}

try {
  parentPort.postMessage({ type: 'result', result: parse(workerData) });
} catch (error) {
  // Only fixed diagnostics from the parsers can cross this boundary. Do not
  // serialize an exception, source text, filesystem paths or workerData.
  const code = error?.code || 'ERR_SECURECRT_IMPORT';
  const known = ['ERR_IMPORT_LIMIT', 'ERR_SECURECRT_IMPORT', 'ERR_XML_DEPENDENCY'].includes(error?.code);
  parentPort.postMessage({ type: 'error', code,
    message: known ? error.message : 'SecureCRT 설정 파일을 읽을 수 없습니다.' });
}
