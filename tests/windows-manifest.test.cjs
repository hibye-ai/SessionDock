'use strict';
require('../scripts/register-glob-compat.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { NtExecutable, NtExecutableResource } = require('resedit');
const asar = require('@electron/asar');
const afterPack = require('../scripts/after-pack.cjs');
const { enableLongPaths, verifyStartupResources } = require('../scripts/windows-manifest.cjs');

const original = '<assembly xmlns="urn:schemas-microsoft-com:asm.v1">' +
  '<asmv3:application xmlns:asmv3="urn:schemas-microsoft-com:asm.v3">' +
  '<asmv3:windowsSettings xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">' +
  '<dpiAware>true/pm</dpiAware></asmv3:windowsSettings></asmv3:application>' +
  '<trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges>' +
  '<requestedExecutionLevel level="asInvoker" uiAccess="false"/>' +
  '</requestedPrivileges></security></trustInfo></assembly>';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessiondock-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(fs.realpathSync.native(dir), 'SessionDock.exe');
}

function writePE(file, xml, integrity = '[]') {
  const exe = NtExecutable.createEmpty(false, false);
  const resources = NtExecutableResource.from(exe);
  for (const [type, id, text] of [[24, 1, xml], ['INTEGRITY', 'ELECTRONASAR', integrity]]) {
    if (text !== null) resources.entries.push({ type, id, codepage: 0, lang: 1033, bin: new TextEncoder().encode(text).buffer });
  }
  resources.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));
}

test('Windows afterPack opts the EXE into long paths and retains UAC, DPI and ASAR integrity', async t => {
  const file = fixture(t);
  const dir = path.dirname(file), app = path.join(dir, 'input'), archive = path.join(dir, 'resources/app.asar');
  fs.mkdirSync(path.dirname(archive));
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, 'index.js'), 'void 0;');
  await asar.createPackage(app, archive);
  const value = createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex');
  writePE(file, original, JSON.stringify([{ file: 'resources\\app.asar', alg: 'SHA256', value }]));
  assert.throws(() => verifyStartupResources(file), /longPathAware/);
  for (const name of ['LICENSE.electron.txt', 'LICENSES.chromium.html']) fs.writeFileSync(path.join(dir, name), 'notice');
  afterPack({ appOutDir: dir, electronPlatformName: 'win32' });
  verifyStartupResources(file);
  const bytes = fs.readFileSync(file);
  const manifest = NtExecutableResource.from(NtExecutable.from(bytes)).entries.find(e => e.type === 24);
  const xml = Buffer.from(manifest.bin).toString('utf8');
  assert.match(xml, /http:\/\/schemas\.microsoft\.com\/SMI\/2016\/WindowsSettings/);
  assert.match(xml, /<ws2:longPathAware>true<\/ws2:longPathAware>/);
  assert.match(xml, /<dpiAware>true\/pm<\/dpiAware>/);
  assert.match(xml, /level="asInvoker" uiAccess="false"/);
  enableLongPaths(file);
  assert.deepEqual(fs.readFileSync(file), bytes);
  writePE(file, xml, '[]');
  assert.throws(() => verifyStartupResources(file), /integrity mismatch/);
});

test('missing, ambiguous or unsafe Windows settings fail before writing the executable', t => {
  const file = fixture(t);
  const flag = '<asmv3:windowsSettings xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">' +
    '<longPathAware>true</longPathAware></asmv3:windowsSettings>';
  for (const xml of [null, original.replace('asInvoker', 'requireAdministrator'),
    original.replace('uiAccess="false"', 'uiAccess="true"'),
    ...[flag.repeat(2), flag.replace('true', 'false'), flag.replace('2016', '2005')].map(
      element => original.replace('</asmv3:application>', element + '</asmv3:application>'))]) {
    writePE(file, xml);
    const before = fs.readFileSync(file);
    assert.throws(() => enableLongPaths(file));
    assert.deepEqual(fs.readFileSync(file), before);
  }
});
