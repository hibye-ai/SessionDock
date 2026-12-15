'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');

const REGEX_LIMITS = Object.freeze({ workers: 2, queue: 32, timeoutMs: 1000, snapshots: 4096 });
const IDLE_MS = 5000;
function fault(code) { return Object.assign(new Error(code), { code }); }

// One request per slot. Busy, idle and terminating workers all count toward
// the cap. Killing a request never frees the slot until the thread exits.
class AutomationRegex {
  constructor() { this.slots = new Set(); this.queue = []; this.closed = false; this.requestId = 0; }

  match(patterns, text, { signal, ends = [text.length] } = {}) {
    if (this.closed || signal?.aborted) return Promise.reject(fault('ERR_AUTOMATION_CANCELLED'));
    if (this.queue.length >= REGEX_LIMITS.queue) return Promise.reject(fault('ERR_AUTOMATION_LIMIT'));
    return new Promise((resolve, reject) => {
      const request = { id: ++this.requestId, patterns, text, ends, signal, resolve, reject, settled: false,
        expires: performance.now() + REGEX_LIMITS.timeoutMs };
      request.abort = () => this._settle(request, fault('ERR_AUTOMATION_CANCELLED'));
      signal?.addEventListener('abort', request.abort, { once: true });
      // The deadline begins before queueing and never restarts on dispatch.
      request.timer = setTimeout(() => this._settle(request, fault('ERR_AUTOMATION_TIMEOUT')), REGEX_LIMITS.timeoutMs);
      this.queue.push(request); this._drain();
    });
  }

  _settle(request, error, value) {
    if (request.settled) return;
    request.settled = true;
    clearTimeout(request.timer);
    request.signal?.removeEventListener('abort', request.abort);
    const index = this.queue.indexOf(request);
    if (index !== -1) this.queue.splice(index, 1);
    request.patterns = request.text = request.ends = null;
    const slot = request.slot;
    request.slot = null;
    if (slot && slot.request === request) {
      slot.request = null;
      if (error || this.closed) this._terminate(slot);
      else this._idle(slot);
    }
    if (error) request.reject(error); else request.resolve(value);
  }

  _spawnWorker() {
    return new Worker(path.join(__dirname, 'automation-regex-worker.cjs'), {
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 }
    });
  }

  _newSlot() {
    const worker = this._spawnWorker();
    const slot = { worker, state: 'starting', request: null, timer: null };
    const message = result => {
      const request = slot.request;
      if (!request || (Number.isSafeInteger(result?.id) && result.id !== request.id)) return;
      if (performance.now() >= request.expires) this._settle(request, fault('ERR_AUTOMATION_TIMEOUT'));
      else if (result?.id !== request.id || result.type !== 'result') this._settle(request, fault('ERR_AUTOMATION_INPUT'));
      else this._settle(request, result.invalid ? fault('ERR_AUTOMATION_VALIDATION') : null, result.match);
      this._drain();
    };
    const error = err => {
      if (slot.request) this._settle(slot.request, fault(err?.code === 'ERR_WORKER_OUT_OF_MEMORY'
        ? 'ERR_AUTOMATION_LIMIT' : 'ERR_AUTOMATION_INPUT'));
      else this._terminate(slot);
    };
    slot.exited = new Promise(resolve => {
      worker.once('exit', () => {
        slot.state = 'exited';
        clearTimeout(slot.timer);
        if (slot.request) this._settle(slot.request, fault('ERR_AUTOMATION_INPUT'));
        worker.removeListener('message', message); worker.removeListener('error', error);
        this.slots.delete(slot); resolve(); this._drain();
      });
    });
    worker.on('message', message); worker.on('error', error);
    this.slots.add(slot);
    return slot;
  }

  _idle(slot) {
    slot.state = 'idle';
    slot.timer = setTimeout(() => this._terminate(slot), IDLE_MS);
    slot.timer.unref();
    slot.worker.unref();
  }

  _terminate(slot) {
    if (slot.state === 'terminating' || slot.state === 'exited') return;
    clearTimeout(slot.timer); slot.timer = null;
    slot.state = 'terminating';
    // Keep the exit observable even when closing an idle, unref'd worker.
    slot.worker.ref();
    void slot.worker.terminate().catch(() => {});
  }

  _drain() {
    while (!this.closed && this.queue.length) {
      let slot;
      for (const candidate of this.slots) if (candidate.state === 'idle') { slot = candidate; break; }
      if (!slot && this.slots.size >= REGEX_LIMITS.workers) return;
      const request = this.queue.shift();
      if (performance.now() >= request.expires) { this._settle(request, fault('ERR_AUTOMATION_TIMEOUT')); continue; }
      try { slot ??= this._newSlot(); }
      catch { this._settle(request, fault('ERR_AUTOMATION_INPUT')); continue; }
      clearTimeout(slot.timer); slot.timer = null;
      slot.state = 'busy'; slot.request = request; request.slot = slot;
      slot.worker.ref();
      if (performance.now() >= request.expires) {
        this._settle(request, fault('ERR_AUTOMATION_TIMEOUT')); continue;
      }
      try { slot.worker.postMessage({ id: request.id, patterns: request.patterns, text: request.text, ends: request.ends }); }
      catch { this._settle(request, fault('ERR_AUTOMATION_INPUT')); }
      request.patterns = request.text = request.ends = null;
    }
  }

  async close() {
    this.closed = true;
    for (const request of [...this.queue]) this._settle(request, fault('ERR_AUTOMATION_CANCELLED'));
    const slots = [...this.slots];
    for (const slot of slots) {
      if (slot.request) this._settle(slot.request, fault('ERR_AUTOMATION_CANCELLED'));
      else this._terminate(slot);
    }
    await Promise.all(slots.map(slot => slot.exited));
  }
}

module.exports = { AutomationRegex, REGEX_LIMITS };
