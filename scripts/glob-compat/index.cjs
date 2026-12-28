'use strict';

// Only the callback, synchronous and hasMagic APIs used by ASAR 3 and rimraf 2.
const ENGINE_VERSION = '15.0.17';

function loadEngine() {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = fs.realpathSync(path.resolve(__dirname, '../..'));
  const directory = path.join(root, 'node_modules', 'glob');
  const entry = require.resolve('glob');
  const relative = path.relative(directory, entry);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative)) {
    throw new Error('SessionDock glob compatibility requires the project glob');
  }
  const { name, version } = JSON.parse(
    fs.readFileSync(path.join(directory, 'package.json'), 'utf8')
  );
  if (name !== 'glob' || version !== ENGINE_VERSION) {
    throw new Error('SessionDock glob compatibility requires glob@' + ENGINE_VERSION);
  }
  return require(entry);
}

function createCompat(backend, { platform = process.platform } = {}) {
  const resolve = typeof backend === 'function' ? backend : () => backend;
  let value;
  function engine() {
    if (!value) {
      const found = resolve();
      if (!found || !['glob', 'globSync', 'hasMagic'].every(name => typeof found[name] === 'function')) {
        throw new TypeError('Expected the modern glob API');
      }
      value = found;
    }
    return value;
  }

  function prepare(pattern, input) {
    if (typeof pattern !== 'string' || !pattern || pattern.includes('\0')) {
      throw new TypeError('Expected a non-empty glob pattern');
    }
    if (input != null && (typeof input !== 'object' || Array.isArray(input))) {
      throw new TypeError('Expected glob options');
    }
    const { nosort, silent, allowWindowsEscape, ...options } = input ?? {};
    // These two callers require pathname strings and do not opt into following
    // or resolving symlinks. Do not silently widen what a cleanup can match.
    for (const option of ['follow', 'realpath', 'withFileTypes', 'nonull', 'nomount', 'sync']) {
      if (options[option]) throw new TypeError('Unsupported legacy glob option: ' + option);
    }
    options.follow = false;
    options.realpath = false;
    options.withFileTypes = false;
    options.nocase ??= false;
    if (platform === 'win32') options.windowsPathsNoEscape ??= allowWindowsEscape !== true;
    return { options, nosort: !!nosort };
  }

  function result(paths, nosort) {
    if (!Array.isArray(paths) || paths.some(item => typeof item !== 'string')) {
      throw new TypeError('Expected glob path strings');
    }
    // Keep v7's path spelling on Windows without replacing a link by its target
    // or changing a drive, UNC prefix, or relative path into another path.
    const matched = platform === 'win32' ? paths.map(item => item.replaceAll('\\', '/')) : paths.slice();
    return nosort ? matched : matched.sort((a, b) => a.localeCompare(b, 'en'));
  }

  function glob(pattern, options, callback) {
    if (typeof options === 'function' && callback === undefined) {
      callback = options;
      options = undefined;
    }
    if (typeof callback !== 'function') throw new TypeError('A glob callback is required');
    // Do not return a Promise or route a thrown user callback back through
    // the error callback. The legacy callback is asynchronous and called once.
    Promise.resolve().then(async () => {
      const { options: native, nosort } = prepare(pattern, options);
      return result(await engine().glob(pattern, native), nosort);
    }).then(
      paths => queueMicrotask(() => callback(null, paths)),
      error => queueMicrotask(() => callback(error))
    );
  }

  glob.glob = glob;
  glob.sync = (pattern, options) => {
    const { options: native, nosort } = prepare(pattern, options);
    return result(engine().globSync(pattern, native), nosort);
  };
  glob.hasMagic = (pattern, options) => {
    const { options: native } = prepare(pattern, options);
    return engine().hasMagic(pattern, { ...native, magicalBraces: true });
  };
  return glob;
}

module.exports = createCompat(loadEngine);
Object.defineProperty(module.exports, 'createCompat', { value: createCompat });
