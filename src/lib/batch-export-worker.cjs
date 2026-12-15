'use strict';
// Builds an export document off the main thread. `xlsx()` is pure CPU work
// (worksheet/cell assembly + deflate) and takes ~0.8s for a 5,000-device
// workbook, which would otherwise stall IPC, auth and cancel timers while a
// batch is still connected.
const { parentPort, workerData, isMarkedAsUntransferable } = require('node:worker_threads');
const { xlsx, txt } = require('./batch-export.cjs');

try {
  const { format, rows } = workerData;
  const bytes = format === 'xlsx' ? xlsx(rows) : Buffer.from(txt(rows));
  // The encoder owns its output until this transfer. Never transfer a
  // pooled slab, surrounding bytes or a shared/detach-protected backing store.
  const owned = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength && !isMarkedAsUntransferable?.(bytes.buffer);
  const out = owned ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes);
  parentPort.postMessage({ type: 'result', bytes: out }, [out.buffer]);
} catch (error) {
  parentPort.postMessage({ type: 'error', message: String(error?.message || error), code: error?.code || '' });
}
