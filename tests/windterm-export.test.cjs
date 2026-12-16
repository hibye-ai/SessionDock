'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildWindTermExport } = require('../src/lib/windterm-export.cjs');
const { parseWindTermFile, applyWindTermOptions, importWindTermSessions } = require('../src/lib/windterm-import.cjs');

const id = '04f05950-25c6-4ef7-83f4-870469c59388';
const other = '6afef28f-02ab-48b8-b36e-9d0491b59f80';
const uuid4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ssh = Object.freeze({
  id, name: '센터 1', folder: 'A/B', protocol: 'ssh', username: 'Alice',
  host: 'node.example', port: 2222, keepaliveInterval: 30
});
const telnet = Object.freeze({ id: other, name: '콘솔', host: '192.0.2.7', protocol: 'telnet' });
const counts = result => [result.added, result.skipped, result.duplicates];

test('SSH: exact allowlist, no SessionDock credentials, scripts or forced authentication flags', () => {
  const marker = 'fixture-only-field';
  const input = Object.freeze({
    ...ssh, password: marker, passphrase: marker, privateKeyPath: marker, credentialId: marker,
    proxy: { token: marker }, agentPath: marker, jumpSessionId: marker, notes: marker,
    forwards: [marker], autoLogin: marker, 'ssh.authKeyboardInteractive': false,
    'ssh.authPassword': true, 'session.icon': marker, 'session.target': marker,
    get secret() { throw new Error('Unexpected read of excluded field'); }
  });
  const result = buildWindTermExport([input]);
  assert.deepEqual(counts(result), [1, 0, 0]);
  assert.deepEqual(JSON.parse(result.text), [{
    'session.group': 'A>B', 'session.icon': 'session::square-darkturquoise',
    'session.label': '센터 1', 'session.port': 2222, 'session.protocol': 'SSH',
    'session.target': 'Alice@node.example', 'session.uuid': id, 'session.keepAlive': 30
  }]);
  assert.ok(!result.text.includes(marker));
});

test('Telnet defaults, root folder and missing UUID; SSH2, domain account and bracketed IPv6', () => {
  const result = buildWindTermExport([
    { ...telnet, id: undefined, username: 'not-used', keepaliveInterval: 60 },
    { ...ssh, id: 'invalid/id', protocol: 'SSH2', host: '[2001:db8::5]', username: 'LAB\\Ops',
      folder: '서울\\스위치', port: undefined, keepaliveInterval: 0 }
  ]);
  const [consoleRow, ip] = JSON.parse(result.text);
  assert.deepEqual(counts(result), [2, 0, 0]);
  assert.match(consoleRow['session.uuid'], uuid4);
  assert.match(ip['session.uuid'], uuid4);
  assert.notEqual(ip['session.uuid'], consoleRow['session.uuid']);
  assert.deepEqual(consoleRow, {
    'session.group': '', 'session.icon': 'session::square-darkturquoise', 'session.label': '콘솔',
    'session.port': 23, 'session.protocol': 'TELNET', 'session.target': '192.0.2.7',
    'session.uuid': consoleRow['session.uuid']
  });
  assert.deepEqual([ip['session.target'], ip['session.protocol'], ip['session.port'],
    ip['session.group'], ip['session.keepAlive']], ['LAB\\Ops@[2001:db8::5]', 'SSH', 22, '서울>스위치', 0]);
});

test('invalid addresses, credential-bearing targets, lossy folders and unsupported rows are not exported', () => {
  const invalid = [
    null, 0, [], {}, { protocol: 'serial', host: 'node.example' },
    ...['', 'bad host', '192.0.2.999', '[bad]', '2001:::1', 'alice:fixture@node.example',
      'ssh://node.example', 'host:2222', 'node.example/fixture', 'node.example\n'].map(host => ({ ...ssh, host })),
    ...['x:fixture', 'alice@fixture', 'x%3Afixture', 'x\nfixture', {}].map(username => ({ ...ssh, username })),
    ...[0, 65536, -2, 2.5, '22x', false].map(port => ({ ...ssh, port })),
    { ...ssh, folder: 'a>b' }, { ...ssh, name: 'bad\u0000' }, { ...ssh, name: { nested: 'fixture' } }
  ];
  const result = buildWindTermExport([...invalid, { ...ssh, name: '', username: '', port: '2222', keepaliveInterval: 3601 }]);
  assert.deepEqual(counts(result), [1, invalid.length, 0]);
  const [row] = JSON.parse(result.text);
  assert.equal(row['session.label'], 'node.example');
  assert.equal(row['session.target'], 'node.example');
  assert.equal(row['session.port'], 2222);
  assert.ok(!Object.hasOwn(row, 'session.keepAlive'));
  assert.ok(!result.text.includes('fixture'));
});

test('detects UUID and compound duplicates without dropping distinct accounts, folders, names, protocols or ports', () => {
  const old = JSON.stringify([{
    'session.uuid': id.toUpperCase(), 'session.label': ssh.name, 'session.group': 'A > B',
    'session.protocol': 'SSH2', 'session.target': 'Alice@NODE.EXAMPLE:2222'
  }]);
  const base = { ...ssh, id: undefined };
  const input = [
    { ...ssh, host: 'different.example' }, { ...base, id: other },
    { ...base, username: 'alice' }, { ...base, folder: 'a/B' }, { ...base, name: '센터 2' },
    { ...base, port: 22 }, { ...base, protocol: 'telnet' }, { ...base, name: '센터 2' },
    { ...base, protocol: 'local' }
  ];
  const first = buildWindTermExport(input, old);
  assert.deepEqual(counts(first), [5, 1, 3]);
  assert.equal(JSON.parse(first.text).length, 6);
  const second = buildWindTermExport(input, first.text);
  assert.deepEqual(counts(second), [0, 1, 8]);
  assert.equal(second.text, first.text);
});

test('legacy WindTerm IDs match exactly on merge but arbitrary source IDs are not copied', () => {
  const old = JSON.stringify([{ 'session.uuid': 'Old_42', 'session.protocol': 'SERIAL' }]);
  const result = buildWindTermExport([{ ...ssh, id: 'Old_42' }, { ...ssh, id: 'old_42' }], old);
  assert.deepEqual(counts(result), [1, 0, 1]);
  const [original, added] = JSON.parse(result.text);
  assert.equal(original['session.uuid'], 'Old_42');
  assert.match(added['session.uuid'], uuid4);
  assert.ok(!result.text.includes('old_42'));
});

test('equivalent IPv6 address forms match; different users are not collapsed', () => {
  const old = JSON.stringify([{
    'session.label': ssh.name, 'session.group': ssh.folder, 'session.protocol': 'SSH',
    'session.target': 'Alice@2001:0db8:0:0:0:0:0:5', 'session.port': 2222
  }]);
  const entry = { ...ssh, id: undefined, host: '2001:db8::5' };
  const result = buildWindTermExport([entry, { ...entry, username: 'Bob' }], old);
  assert.deepEqual(counts(result), [1, 0, 1]);
  assert.equal(JSON.parse(result.text)[1]['session.target'], 'Bob@[2001:db8::5]');
});

test('merge retains original unknown objects verbatim, BOM, CRLF, big integers, duplicate properties and escapes', () => {
  const body = '\uFEFF \r\n[\r\n  {"session.protocol":"SERIAL","opaque":9007199254740993123,' +
    '"opaque":1e400,"u":"\\u00e9","nested":{"__proto__":{"test":1},"x":[true,null,"]"]}}';
  const tail = '\r\n]\r\n';
  const result = buildWindTermExport([ssh], body + tail);
  assert.ok(result.text.startsWith(body + ',\r\n'));
  assert.ok(result.text.endsWith(tail));
  assert.equal(parseWindTermFile(result.text).length, 2);
  assert.equal(parseWindTermFile(result.text)[1]['session.uuid'], id);
  assert.equal(buildWindTermExport([], result.text).text, result.text);
  assert.deepEqual(JSON.parse(buildWindTermExport([ssh], '[  ]').text), JSON.parse(buildWindTermExport([ssh]).text));
  assert.deepEqual(JSON.parse(buildWindTermExport([]).text), []);
});

test('bad JSON, invalid array entries, invalid Unicode and wrong arguments fail without exposing input', () => {
  for (const input of ['', '\uFEFF', 'not-json-fixture', '[{"fixture":1}', '{}', 'null', '[null]',
    '["fixture"]', '[[]]', '[{"fixture":"\uD800"}]', '[{"fixture":"\uFFFD"}]', Buffer.from('[]')]) {
    assert.throws(() => buildWindTermExport([ssh], input),
      error => error.code === 'ERR_WINDTERM_EXPORT' && !error.message.includes('fixture'));
  }
  assert.throws(() => buildWindTermExport({ sessions: [ssh] }), { code: 'ERR_WINDTERM_EXPORT' });
});

test('5,000-session limit applies to input and the final merge, not to duplicates', () => {
  const entries = Array.from({ length: 5000 }, (_, n) => ({ ...ssh, id: undefined, name: 'node-' + n }));
  const full = buildWindTermExport(entries);
  assert.deepEqual(counts(full), [5000, 0, 0]);
  assert.deepEqual(counts(buildWindTermExport([entries[1]], full.text)), [0, 0, 1]);
  assert.throws(() => buildWindTermExport([ssh], full.text), /5,000/);
  assert.throws(() => buildWindTermExport([...entries, ssh]), /5,000/);
  assert.throws(() => buildWindTermExport([], JSON.stringify(Array(5001).fill({}))), /5,000/);
});

test('8 MiB byte limit includes UTF-8 input and merged output; compact additions if needed', () => {
  const max = 8 * 1024 * 1024;
  const tight = '[]' + ' '.repeat(max - 2);
  assert.throws(() => buildWindTermExport([], tight + ' '), /8 MiB/);
  assert.throws(() => buildWindTermExport([ssh], tight), /8 MiB/);
  const one = buildWindTermExport([ssh]);
  const room = Buffer.byteLength(JSON.stringify(JSON.parse(one.text))) - 2;
  const compact = buildWindTermExport([ssh], tight.slice(0, -room));
  assert.equal(Buffer.byteLength(compact.text), max);
  assert.deepEqual(JSON.parse(compact.text), JSON.parse(one.text));
});

test('round trip with actual WindTerm parser and option mapper, no authentication warnings', () => {
  const files = buildWindTermExport([ssh, telnet]);
  const [row, consoleRow] = parseWindTermFile(Buffer.from(files.text));
  const draft = {};
  applyWindTermOptions(row, draft);
  assert.deepEqual(draft, { name: ssh.name, port: ssh.port, folder: ssh.folder, keepaliveInterval: 30,
    importWarnings: [], rememberPassword: false });
  assert.equal(consoleRow['session.uuid'], telnet.id);
  assert.equal(consoleRow['session.target'], telnet.host);
});

test('complete round trip through the application importer when the session store is installed', t => {
  const ip = { ...ssh, host: '2001:db8::5' };
  const { text } = buildWindTermExport([ip, telnet]);
  let result;
  try { result = importWindTermSessions(text); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' && error.message.includes("'./session-store.cjs'")) {
      return t.skip('session-store.cjs is absent from this isolated source set');
    }
    throw error;
  }
  assert.deepEqual(result.skipped, []);
  assert.equal(result.sessions.length, 2);
  for (const [key, value] of Object.entries(ip)) assert.equal(result.sessions[0][key], value, key);
  for (const [key, value] of Object.entries(telnet)) assert.equal(result.sessions[1][key], value, key);
  assert.equal(result.sessions[1].port, 23);
});

test('SSH username length follows the 256-character store limit', () => {
  for (const n of [128, 129, 256, 257]) {
    const username = 'a'.repeat(n);
    const result = buildWindTermExport([{ ...ssh, username }]);
    assert.deepEqual(counts(result), n <= 256 ? [1, 0, 0] : [0, 1, 0]);
    if (n <= 256) {
      assert.equal(JSON.parse(result.text)[0]['session.target'],
        username + '@' + ssh.host);
    }
  }
});

test('Telnet merge follows the importer when the original lacks UUID', () => {
  const old = JSON.stringify([{
    'session.protocol': 'TELNET',
    'session.target': 'lab@' + telnet.host,
    'session.label': telnet.name
  }]);
  const result = buildWindTermExport([telnet], old);
  assert.deepEqual(counts(result), [0, 0, 1]);
  assert.equal(result.text, old);
});

test('UUID-less merge respects URI accounts and bare address syntax', () => {
  for (const [session, target, expected] of [
    [telnet, 'telnet://lab%40office@192.0.2.7', [0, 0, 1]],
    [{ ...ssh, username: 'LAB\\Ops' },
      'ssh://LAB%5COps@node.example:2222', [0, 0, 1]],
    [telnet, '192.0.2.7/', [1, 0, 0]],
    [telnet, 'telnet://lab%40office@192.0.2.7/', [0, 0, 1]],
    [ssh, 'ssh://LAB%5COps@node.example:2222', [1, 0, 0]],
    [telnet, 'telnet://lab team@192.0.2.7', [1, 0, 0]],
    [telnet, 'telnet://lab%ZZ@192.0.2.7', [1, 0, 0]],
    [telnet, 'telnet://lab%3Aops@192.0.2.7', [1, 0, 0]]
  ]) {
    const old = JSON.stringify([{
      'session.protocol': session.protocol.toUpperCase(),
      'session.target': target,
      'session.group': session.folder ?? '',
      'session.label': session.name
    }]);
    const result = buildWindTermExport([session], old);
    assert.deepEqual(counts(result), expected, target);
    if (!expected[0]) assert.equal(result.text, old);
    else assert.deepEqual(JSON.parse(result.text)[0], JSON.parse(old)[0]);
  }
});

test('uncertain replacement retains the backup and shows a safe recovery notice', async t => {
  const io = require('node:fs/promises');
  const path = require('node:path');
  const { saveWindTermFile } = require('../src/lib/windterm-export-file.cjs');
  const dir = await io.realpath(await io.mkdtemp(
    path.join(require('node:os').tmpdir(), 'sd-wt-test-')
  ));
  t.after(() => io.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'user.sessions');
  await io.writeFile(file, '[]', { flag: 'wx' });
  const boxes = [];
  let preserved;
  await assert.rejects(saveWindTermFile({
    validate() {}, checkOutput: async f => f, getSessions: () => [ssh],
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: file }),
      showMessageBox: async (_, options) => {
        boxes.push(options);
        return { response: 0 };
      }
    }
  }, {
    replace: async ({ target, backup }, beforeCommit) => {
      await beforeCommit();
      await io.copyFile(target, backup);
      preserved = backup;
      throw new Error('not-for-display');
    }
  }), /교체 결과/);
  assert.equal(boxes.length, 2);
  assert.equal(boxes[1].type, 'error');
  assert.ok(boxes[1].detail.includes(
    path.basename(path.dirname(preserved)) + '/original.sessions'
  ));
  assert.doesNotMatch(boxes[1].detail, /not-for-display/);
  assert.equal(await io.readFile(preserved, 'utf8'), '[]');
});
