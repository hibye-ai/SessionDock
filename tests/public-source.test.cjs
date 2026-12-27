'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkManifest } = require('../scripts/public-source.cjs');
const manifest = require('../public-source-manifest.json');

test('public source snapshot includes renderer inputs, verification tools and theme fixtures', () => {
  const result = checkManifest();
  assert.equal(result.ok, true);
  assert.equal(manifest.publicationApproved, false);
  const paths = new Set(manifest.files.map(entry => entry.path));
  for (const file of require('../package.json').build.files) {
    if (file.startsWith('!src/renderer/')) assert.ok(paths.has(file.slice(1)), file);
  }
  for (const file of ['src/lib/ui-themes.cjs', 'scripts/verify-package.cjs',
    'tests/browser/unslop-ui.test.cjs', 'tests/browser/theme-switch-fixture.cjs']) {
    assert.ok(paths.has(file), file);
  }
  assert.ok(!paths.has('src/renderer/bundle.js'));
  assert.ok(!paths.has('public-source-manifest.json'));
});
