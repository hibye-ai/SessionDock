'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { promisify } = require('node:util');
const test = require('node:test');

const projectRoot = path.resolve(__dirname, '..');
const projectRequire = createRequire(path.join(projectRoot, 'package.json'));
const shimSource = path.join(projectRoot, 'scripts', 'glob-compat', 'index.cjs');
const registrar = path.join(projectRoot, 'scripts', 'register-glob-compat.cjs');
const patchedVersion = '15.0.17';
const unix = value => value.replaceAll('\\', '/');
const real = filename => fs.realpathSync(filename);

function isInProject(filename) {
  const relative = path.relative(projectRoot, filename);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Resolve each package from the real consumer; npm need not hoist it.
function packageAt(entry) {
  assert.ok(isInProject(entry), 'expected an installed package in this checkout: ' + entry);
  for (let dir = path.dirname(entry); isInProject(dir); dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof manifest.name === 'string' && typeof manifest.version === 'string') {
        return { entry, file, manifest, require: createRequire(entry) };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (dir === projectRoot) break;
  }
  assert.fail('package metadata missing for ' + entry);
}

function dependency(from, name) {
  const found = packageAt(from.resolve(name));
  assert.equal(found.manifest.name, name);
  return found;
}

function officialGlob(from) {
  const found = dependency(from, 'glob');
  assert.equal(found.manifest.version, patchedVersion);
  assert.equal(real(from.resolve('glob/package.json')), real(found.file));
  return found;
}

function temporaryDirectory(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-glob-' + label + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const directory = temporaryDirectory(t, 'files');
  fs.mkdirSync(path.join(directory, 'nested'));
  fs.writeFileSync(path.join(directory, 'notes.txt'), 'notes');
  fs.writeFileSync(path.join(directory, '.metadata.txt'), 'metadata');
  fs.writeFileSync(path.join(directory, 'nested', 'room notes.txt'), 'nested');
  fs.writeFileSync(path.join(directory, 'nested', 'scratch.tmp'), 'scratch');
  return directory;
}

test('ASAR can promisify the legacy glob property with ordinary archive options', async t => {
  const { createCompat } = require(shimSource);
  const cwd = fixture(t), calls = [];
  const backend = {
    async glob(pattern, options) {
      calls.push([pattern, options]);
      return options.dot ? ['notes.txt', '.metadata.txt'] : ['notes.txt'];
    },
    globSync() { assert.fail('an asynchronous enumeration must not use globSync'); },
    hasMagic() { return true; }
  };
  const api = createCompat(backend, { platform: 'linux' });
  assert.equal(api.glob, api);
  assert.deepEqual(await promisify(api.glob)('*.txt', { cwd, dot: true }), ['.metadata.txt', 'notes.txt']);
  assert.deepEqual(await promisify(api.glob)('*.txt', { cwd, dot: false }), ['notes.txt']);
  assert.deepEqual(calls.map(([pattern, opts]) => [pattern, opts.cwd, opts.dot]), [
    ['*.txt', cwd, true], ['*.txt', cwd, false]
  ]);
});

test('rimraf-compatible callbacks, sync and magic detection delegate to the mock modern API', async () => {
  const { createCompat } = require(shimSource);
  const failure = new Error('local enumeration failed');
  const calls = [];
  const backend = {
    async glob(pattern, options) {
      calls.push(['async', pattern, options]);
      if (pattern === 'failed-*.txt') throw failure;
      return pattern === 'missing-*.txt' ? [] : ['notes.txt'];
    },
    globSync(pattern, options) { calls.push(['sync', pattern, options]); return ['zeta.txt', 'notes.txt']; },
    hasMagic(pattern, options) { calls.push(['magic', pattern, options]); return pattern.includes('*'); }
  };
  const api = createCompat(backend, { platform: 'linux' });
  const opts = { cwd: projectRoot, nosort: true, silent: true };
  let called = 0, returned = false;
  const result = new Promise(resolve => {
    api('*.txt', opts, (error, matches) => { called++; resolve({ error, matches, returned }); });
  });
  returned = true;
  const outcome = await result;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome.error, null);
  assert.equal(outcome.returned, true);
  assert.equal(called, 1);
  assert.deepEqual(outcome.matches, ['notes.txt']);
  assert.deepEqual(await promisify(api)('notes.txt'), ['notes.txt']);
  assert.deepEqual(await promisify(api)('missing-*.txt', opts), []);
  await assert.rejects(promisify(api)('failed-*.txt', opts), error => error === failure);
  assert.deepEqual(api.sync('*.txt', opts), ['zeta.txt', 'notes.txt']);
  assert.deepEqual(api.sync('*.txt', { cwd: opts.cwd }), ['notes.txt', 'zeta.txt']);
  assert.equal(api.hasMagic('*.txt'), true);
  assert.equal(api.hasMagic('notes.txt'), false);
  assert.equal(calls.find(([type]) => type === 'async')[2].cwd, opts.cwd);
  assert.equal(calls.find(([type]) => type === 'sync')[2].cwd, opts.cwd);
  assert.deepEqual(calls.filter(([type]) => type === 'magic').map(([, pattern]) => pattern), ['*.txt', 'notes.txt']);
  assert.ok(calls.filter(([type]) => type === 'magic').every(([, , options]) => options.magicalBraces === true));
});

test('normal Windows path separators reach the mock backend as separators, not escapes', async () => {
  const { createCompat } = require(shimSource);
  const calls = [];
  const native = path.win32.join('nested', '*.txt'), result = path.win32.join('nested', 'notes.txt');
  const backend = {
    async glob(pattern, options) { calls.push([pattern, options]); return [result]; },
    globSync(pattern, options) { calls.push([pattern, options]); return [result]; },
    hasMagic(pattern, options) { calls.push([pattern, options]); return true; }
  };
  const api = createCompat(backend, { platform: 'win32' });
  assert.equal(api.hasMagic(native), true);
  assert.deepEqual(api.sync(native), ['nested/notes.txt']);
  assert.deepEqual(await promisify(api)(native), ['nested/notes.txt']);
  assert.equal(calls.length, 3);
  for (const [pattern, options] of calls) {
    assert.ok(pattern === 'nested/*.txt' || pattern === native && options.windowsPathsNoEscape === true);
  }
});

test('both build entry points load the registrar before loading their consumers', () => {
  for (const file of ['build-release.cjs', 'verify-package.cjs']) {
    const source = fs.readFileSync(path.join(projectRoot, 'scripts', file), 'utf8');
    assert.match(source,
      /^(?:\uFEFF)?['"]use strict['"];\r?\n[ \t]*require\(['"]\.\/register-glob-compat\.cjs['"]\);/,
      file + ' must register the compatibility hook before its other imports');
  }
});

test('real build consumers resolve patched glob before registration and keep legacy behavior after it', async t => {
  const builder = dependency(projectRequire, 'electron-builder');
  const appBuilder = dependency(builder.require, 'app-builder-lib');
  const universal = dependency(appBuilder.require, '@electron/universal');
  const squirrel = dependency(appBuilder.require, 'electron-builder-squirrel-windows');
  const winInstaller = dependency(squirrel.require, 'electron-winstaller');
  const temp = dependency(winInstaller.require, 'temp');
  const rimraf = dependency(temp.require, 'rimraf');
  const mainAsar = dependency(appBuilder.require, '@electron/asar');
  assert.equal(mainAsar.manifest.version, '3.4.1');
  assert.equal(rimraf.manifest.version, '2.6.3');

  const asars = [mainAsar, dependency(universal.require, '@electron/asar')];
  if (['dependencies', 'optionalDependencies'].some(key =>
      Object.hasOwn(winInstaller.manifest[key] ?? {}, '@electron/asar'))) {
    asars.push(dependency(winInstaller.require, '@electron/asar'));
  }
  const uniqueAsars = [...new Map(asars.map(asar => [asar.entry, asar])).values()];
  const legacyAsars = uniqueAsars.filter(asar => asar.manifest.version === '3.4.1');
  const legacy = [...legacyAsars, rimraf];
  const others = [
    ['project', projectRequire],
    ['app-builder-lib', appBuilder.require],
    ...uniqueAsars.filter(asar => asar.manifest.version !== '3.4.1')
      .map(asar => ['@electron/asar@' + asar.manifest.version, asar.require])
  ].map(([name, from]) => ({ name, from, entry: real(from.resolve('glob')) }));

  // Read metadata only: do not load a consumer or the shim's real glob yet.
  const rootEngine = officialGlob(projectRequire);
  for (const consumer of legacy) officialGlob(consumer.require);

  require(registrar);
  const shim = require(shimSource);
  for (const consumer of legacy) {
    assert.equal(real(consumer.require.resolve('glob')), real(shimSource), consumer.manifest.name);
    assert.equal(consumer.require('glob'), shim);
    assert.equal(consumer.require('glob/package.json').version, patchedVersion);
  }
  for (const { name, from, entry } of others) {
    assert.equal(real(from.resolve('glob')), entry, name + ' must not be redirected');
  }

  const cwd = fixture(t), archiveDir = temporaryDirectory(t, 'archives');
  for (const [i, asar] of legacyAsars.entries()) {
    const api = asar.require(asar.entry);
    const archive = path.join(archiveDir, 'ordinary-' + i + '.asar');
    await api.createPackage(cwd, archive);
    const list = new Set(api.listPackage(archive).map(file => unix(file).replace(/^\/+/, '')));
    for (const [entry, expected] of [['.metadata.txt', 'metadata'], ['nested/room notes.txt', 'nested']]) {
      assert.ok(list.has(entry), 'missing ordinary archive file: ' + entry);
      assert.equal(api.extractFile(archive, path.normalize(entry)).toString('utf8'), expected);
    }
  }

  const api = rimraf.require(rimraf.entry);
  const cleanup = temporaryDirectory(t, 'cleanup');
  for (const file of ['callback-a.tmp', 'sync-a.tmp', 'keep.txt']) {
    fs.writeFileSync(path.join(cleanup, file), file);
  }
  const callbackPattern = path.join(cleanup, 'callback-*.tmp');
  const syncPattern = path.join(cleanup, 'sync-*.tmp');
  assert.equal(shim.hasMagic(callbackPattern), true);
  assert.equal(shim.hasMagic(path.join(cleanup, 'keep.txt')), false);
  await promisify(api)(callbackPattern);
  assert.deepEqual(fs.readdirSync(cleanup).sort(), ['keep.txt', 'sync-a.tmp']);
  api.sync(syncPattern);
  assert.deepEqual(fs.readdirSync(cleanup), ['keep.txt']);
  assert.equal(fs.readFileSync(path.join(cleanup, 'keep.txt'), 'utf8'), 'keep.txt');
  assert.ok(require.cache[rootEngine.entry], 'the registered adapter must load the real pinned registry package');
});
