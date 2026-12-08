"use strict";
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const python = process.platform === 'win32' ? path.resolve('assets/python-runtime/python.exe') : 'python3';
const probe = spawnSync(python, ['-c', 'import sys; print(sys.executable); assert sys.version_info.major == 3'], { encoding: 'utf8' });
if (probe.error || probe.status !== 0) throw new Error(`Python 3 is required for tests: ${probe.error || probe.stderr}`);
module.exports = process.platform === 'win32' ? python : probe.stdout.trim();
