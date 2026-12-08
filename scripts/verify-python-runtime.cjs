"use strict";
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
module.exports = function verifyPythonRuntime() {
  const root = path.resolve(__dirname, '..');
  const pinned = fs.readFileSync(path.join(root, 'build-inputs/python-runtime-manifest.json'));
  const prepared = fs.readFileSync(path.join(root, 'analysis/python-runtime-manifest.json'));
  if (!pinned.equals(prepared)) throw new Error('Python runtime manifest does not match build inputs.');
  const files = JSON.parse(pinned).files, runtime = path.join(root, 'assets/python-runtime');
  if (fs.readdirSync(runtime).length !== files.length) throw new Error('Python runtime file list does not match.');
  for (const {name, sha256} of files) {
    const file = path.join(runtime, name), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== sha256)
      throw new Error(`Python runtime verification failed: ${name}`);
  }
};
