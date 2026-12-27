'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { registerHooks } = require('node:module');
const { fileURLToPath, pathToFileURL } = require('node:url');

const project = fs.realpathSync(path.resolve(__dirname, '..'));
const shim = pathToFileURL(require.resolve('./glob-compat/index.cjs')).href;
const legacy = new Map([
  ['@electron/asar', '3.4.1'],
  ['rimraf', '2.6.3']
]);
const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;

function installedPackage(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return null;
  let filename;
  try { filename = fileURLToPath(url); } catch { return null; }
  const relative = path.relative(project, filename);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative)) return null;

  const parts = relative.split(path.sep);
  let boundary = parts.length - 1;
  while (boundary >= 0 && fold(parts[boundary]) !== 'node_modules') boundary--;
  if (boundary < 0) return null;

  const start = boundary + 1;
  const end = start + (parts[start]?.startsWith('@') ? 2 : 1);
  if (parts.length <= end) return null;
  return {
    name: fold(parts.slice(start, end).join('/')),
    dir: path.join(project, ...parts.slice(0, end))
  };
}

function readManifest(pkg) {
  return JSON.parse(fs.readFileSync(path.join(pkg.dir, 'package.json'), 'utf8'));
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== 'glob') return nextResolve(specifier, context);

    const caller = installedPackage(context.parentURL);
    const expected = legacy.get(caller?.name);
    if (!expected) return nextResolve(specifier, context);
    const owner = readManifest(caller);
    if (owner.name !== caller.name || owner.version !== expected) {
      return nextResolve(specifier, context);
    }

    const native = nextResolve(specifier, context);
    const installed = installedPackage(native.url);
    const engine = installed?.name === 'glob' ? readManifest(installed) : null;
    if (engine?.name !== 'glob' || engine?.version !== '15.0.16') {
      throw new Error('Legacy build consumer must resolve the real glob@15.0.16');
    }
    return { url: shim, format: 'commonjs', shortCircuit: true };
  }
});
