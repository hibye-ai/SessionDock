'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { NtExecutable, NtExecutableResource } = require('resedit');
const { SaxesParser } = require('saxes');

const ASM = 'urn:schemas-microsoft-com:asm.v3';
const SETTINGS = 'http://schemas.microsoft.com/SMI/2016/WindowsSettings';
const optIn = '<asmv3:windowsSettings xmlns:ws2="' + SETTINGS + '">' +
  '<ws2:longPathAware>true</ws2:longPathAware></asmv3:windowsSettings>';

function resource(resources, type, id) {
  const entries = resources.entries.filter(e => e.type === type && e.id === id);
  assert.equal(entries.length, 1, 'Expected one Windows resource ' + type + '/' + id);
  return entries[0];
}

// Preserve Electron's other settings, including its UAC and DPI declarations.
function validate(xml) {
  const parser = new SaxesParser({ xmlns: true });
  const stack = [];
  let flags = 0, levels = 0, value = '';
  parser.on('opentag', tag => {
    if (tag.local === 'longPathAware') {
      assert.equal(tag.uri, SETTINGS);
      assert.equal(stack.at(-1)?.local, 'windowsSettings');
      assert.equal(stack.at(-1)?.uri, ASM);
      assert.equal(stack.at(-2)?.local, 'application');
      assert.equal(stack.at(-2)?.uri, ASM);
      flags++;
    }
    if (tag.local === 'requestedExecutionLevel') {
      assert.equal(tag.uri, ASM);
      assert.equal(tag.attributes.level?.value, 'asInvoker');
      assert.equal(tag.attributes.uiAccess?.value, 'false');
      levels++;
    }
    stack.push(tag);
  });
  parser.on('text', text => { if (stack.at(-1)?.local === 'longPathAware') value += text; });
  parser.on('closetag', () => stack.pop());
  parser.write(xml).close();
  assert.equal(levels, 1, 'Expected asInvoker in Windows manifest');
  assert.equal(flags, 1, 'Expected one longPathAware in Windows manifest');
  assert.equal(value.trim(), 'true', 'Windows longPathAware must be enabled');
}

function manifestXml(entry) {
  return new TextDecoder('utf-8', { fatal: true }).decode(entry.bin);
}

// Electron opens v8_context_snapshot.bin before any JS runs. Edit RT_MANIFEST
// in the build directory before the builder applies fuses and signs the EXE.
function enableLongPaths(file) {
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1, 'Expected a non-linked build executable');
  const exe = NtExecutable.from(fs.readFileSync(file));
  const resources = NtExecutableResource.from(exe);
  const manifest = resource(resources, 24, 1);
  const xml = manifestXml(manifest);
  const updated = xml.includes('longPathAware') ? xml :
    xml.replace('</asmv3:application>', optIn + '</asmv3:application>');
  validate(updated);
  if (xml === updated) return;
  manifest.bin = new TextEncoder().encode(updated).buffer;
  resources.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));
}

function verifyStartupResources(file) {
  // Read-only inspection of both signed and unsigned packages.
  const exe = NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  validate(manifestXml(resource(resources, 24, 1)));
  const entry = resource(resources, 'INTEGRITY', 'ELECTRONASAR');
  const archive = path.join(path.dirname(file), 'resources', 'app.asar');
  const { headerString } = require('@electron/asar').getRawHeader(archive);
  const value = createHash('sha256').update(headerString).digest('hex');
  assert.deepEqual(JSON.parse(Buffer.from(entry.bin).toString('utf8')),
    [{ file: 'resources\\app.asar', alg: 'SHA256', value }], 'Embedded ASAR integrity mismatch');
}

module.exports = { enableLongPaths, verifyStartupResources };
