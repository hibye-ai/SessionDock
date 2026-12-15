"use strict";
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const HASH_CHUNK_BYTES = 256 * 1024;
function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  try {
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(read === buffer.length ? buffer : buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}
module.exports = function verifyPythonRuntime() {
  const root = path.resolve(__dirname, '..');
  const pinned = fs.readFileSync(path.join(root, 'build-inputs/python-runtime-manifest.json'));
  const prepared = fs.readFileSync(path.join(root, 'analysis/python-runtime-manifest.json'));
  if (!pinned.equals(prepared)) throw new Error('Python runtime manifest does not match build inputs.');
  const files = JSON.parse(pinned).files, runtime = path.join(root, 'assets/python-runtime');
  if (fs.readdirSync(runtime).length !== files.length) throw new Error('Python runtime file list does not match.');
  for (const {name, sha256} of files) {
    const file = path.join(runtime, name), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || sha256File(file) !== sha256)
      throw new Error(`Python runtime verification failed: ${name}`);
  }
};
