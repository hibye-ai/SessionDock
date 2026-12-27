'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { LogFormatter } = require('../src/lib/logging-settings.cjs');
const { SessionStore } = require('../src/lib/session-store.cjs');
const { SharedSessions } = require('../src/lib/shared-sessions.cjs');
const { RotatingLog } = require('../src/lib/rotating-log.cjs');
const { TerminalLogQueue } = require('../src/lib/terminal-log-queue.cjs');
const { parseCsv } = require('../src/lib/session-table.cjs');
const { SessionTreeModel } = require('../src/renderer/session-tree-model.cjs');
const { SessionFinder } = require('../src/renderer/session-finder.cjs');

test('LogFormatter slice-based clean preserves ESC/CSI/OSC/CR-LF/timestamps/UTF-8 across splits', () => {
  const fixedNow = new Date('2026-12-15T00:00:00Z');
  const sample = '\x1b[32mSW-1\x1b[0m\t한글🚀\r\n\x1b]0;title\x07line2\rline3\x00\x7f\u009b31mred\u009b0m\x1bPignored\x1b\\tail\r';
  const whole = new LogFormatter({ logFormat: 'text', logTimestamps: true });
  const wholeOut = Buffer.concat([whole.write(Buffer.from(sample, 'utf8'), fixedNow), whole.flush(fixedNow)]).toString('utf8');

  // Feed 1 byte at a time across every boundary (including UTF-8 multibyte and ESC/CSI/OSC/ST).
  const split = new LogFormatter({ logFormat: 'text', logTimestamps: true });
  const raw = Buffer.from(sample, 'utf8');
  const parts = [];
  for (let i = 0; i < raw.length; i++) parts.push(split.write(raw.subarray(i, i + 1), fixedNow));
  parts.push(split.flush(fixedNow));
  const splitOut = Buffer.concat(parts).toString('utf8');

  assert.equal(splitOut, wholeOut);
  assert.ok(wholeOut.includes('SW-1\t한글🚀\n'));
  assert.ok(wholeOut.includes('line2\n'));
  assert.ok(wholeOut.includes('line3redtail\n'));
  assert.ok(!wholeOut.includes('\x1b'));
  assert.ok(!wholeOut.includes('\x00'));
  assert.ok(!wholeOut.includes('\x7f'));
});

test('SessionStore publicSession cache preserves deep mutation isolation and listSessionsByIds order', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-store-cache-'));
  try {
    const store = new SessionStore(tmp);
    const a = store.saveSession({ name: 'A', host: '192.0.2.10', tags: ['core'], forwards: [{ bindHost: '127.0.0.1', bindPort: 8080, destHost: '192.0.2.11', destPort: 80 }] });
    const b = store.saveSession({ name: 'B', host: '192.0.2.11', tags: ['edge'] });
    const list1 = store.listSessions();
    list1[0].tags.push('mutated');
    list1[0].forwards[0].bindPort = 9999;
    const list2 = store.listSessions();
    assert.deepEqual(list2[0].tags, ['core']);
    assert.equal(list2[0].forwards[0].bindPort, 8080);

    const byIds = store.listSessionsByIds([b.id, 'missing', a.id, b.id]);
    assert.deepEqual(byIds.map(s => s.id), [b.id, a.id]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SharedSessions listSessions and listSessionsByIds preserve mutation isolation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-shared-cache-'));
  try {
    const catalog = path.join(tmp, 'team.json');
    fs.writeFileSync(catalog, JSON.stringify({
      version: 1,
      folders: ['Core'],
      sessions: [
        { id: 's1', name: 'Core-1', host: '198.51.100.10', protocol: 'ssh', port: 22, folder: 'Core', tags: ['t1'] },
        { id: 's2', name: 'Core-2', host: '198.51.100.11', protocol: 'ssh', port: 22, folder: 'Core', tags: ['t2'] }
      ]
    }));
    const shared = new SharedSessions({ root: tmp });
    await shared.initialize();
    await shared.addSource({ name: 'Team', path: catalog });
    const list1 = shared.listSessions();
    assert.equal(list1.length, 2);
    list1[0].tags.push('mutated');
    const list2 = shared.listSessions();
    assert.deepEqual(list2[0].tags, ['t1']);
    const subset = shared.listSessionsByIds([list2[1].id, 'absent']);
    assert.deepEqual(subset.map(s => s.id), [list2[1].id]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RotatingLog head-indexed times queue preserves ordering across burst writes', async () => {
  const chunks = [];
  const sink = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); }
  });
  const log = new RotatingLog({
    opened: { stream: sink, path: '/tmp/fake.log' },
    now: new Date('2026-12-15T00:00:00Z'),
    filenameFor: () => '/tmp/fake.log',
    rotateDaily: false
  });
  for (let i = 0; i < 600; i++) {
    log.writeAt(Buffer.from(`L${i}\n`), new Date(1797340000000 + i));
  }
  await new Promise((resolve, reject) => log.end(err => err ? reject(err) : resolve()));
  const text = Buffer.concat(chunks).toString('utf8');
  assert.ok(text.startsWith('L0\nL1\n'));
  assert.ok(text.endsWith('L598\nL599\n'));
  assert.equal(log.unconfirmedBytes, 0);
});

test('TerminalLogQueue flush wakes immediately on drain completion without 5ms polling lag', async () => {
  const q = new TerminalLogQueue();
  let calls = 0;
  q.attach('c1', () => {
    calls++;
    return calls === 1 ? 'accepted-drain' : 'ok';
  });
  q.enqueue('c1', { bytes: Buffer.from('aa'), now: new Date() });
  q.enqueue('c1', { bytes: Buffer.from('bb'), now: new Date() });
  const t0 = performance.now();
  setImmediate(() => q.drained('c1'));
  const ok = await q.flush('c1', 500);
  const elapsed = performance.now() - t0;
  assert.equal(ok, true);
  assert.ok(elapsed < 100, `expected fast wakeup, got ${elapsed}ms`);
  q.close();
});

test('SessionTreeModel per-folder sort and SessionFinder ASCII fast path preserve ordering', () => {
  const sessions = [
    { id: '2', name: '나-스위치', host: '192.0.2.11', username: 'admin', protocol: 'ssh', port: 22, folder: 'SiteB', tags: [] },
    { id: '1', name: '가-스위치', host: '192.0.2.10', username: 'admin', protocol: 'ssh', port: 22, folder: 'SiteB', tags: [] },
    { id: '3', name: 'Core-1', host: '192.0.2.12', username: 'admin', protocol: 'ssh', port: 22, folder: 'SiteA', tags: ['prod'] },
    { id: '4', name: 'Core-1', host: '192.0.2.13', username: 'admin', protocol: 'ssh', port: 22, folder: 'SiteA', tags: ['prod'] }
  ];
  const tree = new SessionTreeModel(sessions, ['SiteA', 'SiteB'], []);
  const view = tree.view();
  const names = view.items.filter(i => i.kind === 'session').map(i => i.session.name);
  assert.deepEqual(names, ['Core-1', 'Core-1', '가-스위치', '나-스위치']);

  const finder = new SessionFinder(sessions);
  const found = finder.search('core-1');
  assert.deepEqual(found.items.map(s => s.id), ['3', '4']);
  const hangul = finder.search('가 스위치');
  assert.deepEqual(hangul.items.map(s => s.id), ['1']);
});

test('parseCsv slice-based scanner handles quoted escapes, CRLF, BOM and rejects unclosed quotes', () => {
  const csv = '\ufeff폴더1,이름,호스트,프로토콜,포트\r\n"A,B","SW ""1""",192.0.2.10,ssh,22\r\nCore,SW2,192.0.2.11,telnet,23\r\n';
  const parsed = parseCsv(csv);
  assert.equal(parsed.sessions.length, 2);
  assert.equal(parsed.sessions[0].folder, 'A,B');
  assert.equal(parsed.sessions[0].name, 'SW "1"');
  assert.equal(parsed.sessions[1].protocol, 'telnet');
  assert.throws(() => parseCsv('이름,호스트,프로토콜,포트\n"unclosed,192.0.2.10,ssh,22'), /따옴표/);
});

test('safety: split UTF-8 ST resumes text after OSC and other strings without changing raw logs',()=>{
  for (const start of ['\x1b]','\u009d','\x1bP','\u0090']) {
    const bytes=Buffer.from('시작'+start+'title\u009c완료\r\n다음\r\n');
    for(const logFormat of ['text','raw']){
      const fmt=new LogFormatter({logFormat});
      const actual=Buffer.concat([...bytes].map(b=>fmt.write(Buffer.from([b]))).concat(fmt.flush()));
      assert.deepEqual(actual,logFormat==='raw'?bytes:Buffer.from('시작완료\n다음\n'));
    }
  }
});

test('safety: continued rotation is a warning and loss stays cumulative only for enabled intervals',async t=>{
  const {LogLossJournal}=require('../src/lib/log-loss-journal.cjs');
  const {SshService}=require('../src/lib/ssh-service.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dock-journal-'));
  const journal=new LogLossJournal(dir);
  const current=()=>new LogLossJournal(dir).get('local');
  const service=new SshService({lookupSession:()=>null,ask:assert.fail,knownHosts:new Map(),
    logDirectory:dir,getLogSettings:()=>({logFilenameTemplate:'local.log'}),emit:e=>journal.observe(e)});
  const c={id:'a',sessionId:'local',logQueue:Promise.resolve(),pending:new Set(),status:'connected',info:{name:'fixture',host:'127.0.0.1',port:22}};
  t.after(async()=>{service.connections.clear();await service.close();fs.rmSync(dir,{recursive:true,force:true});});
  service.connections.set(c.id,c);journal.bind(c.id,c.sessionId);
  journal.observe({type:'log-error',id:c.id,code:'LOG_ROTATION_CONTINUED'});
  assert.ok(!current());
  const write=text=>service._writeTerminalLog(c,Buffer.from(text),Buffer.from(text));
  async function failWriter(){
    await service.setLogging(c.id,true);
    c.logStream.write=(bytes,done)=>{queueMicrotask(()=>done(Object.assign(Error('test'),{code:'ENOSPC'})));return false;};
    write('fail');
    for(let i=0;i<500&&(c.logWriter||c.logStoppingPromise);i++)await new Promise(r=>setTimeout(r,4));
    assert.equal(c.logWriter,null);
  }
  await failWriter();
  const {path:file}=await service.setLogging(c.id,true);write('ok');await service.setLogging(c.id,false);
  assert.equal(fs.readFileSync(file,'utf8'),'ok');
  write('not logged');
  await failWriter();
  assert.deepEqual([current().droppedLogBytes,current().unconfirmedLogBytes],[8,8]);
});
