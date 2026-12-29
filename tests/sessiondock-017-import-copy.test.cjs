'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const EXPECTED_BUTTONS = [
  {
    id: 'import-securecrt',
    icon: 'folder',
    label: 'SecureCRT 폴더 가져오기',
    strong: 'SecureCRT 폴더',
    p: 'Config 또는 Sessions 폴더',
    route: 'securecrt',
  },
  {
    id: 'import-windterm',
    icon: 'import',
    label: 'WindTerm 파일 가져오기',
    strong: 'WindTerm 프로필',
    p: 'user.sessions 파일',
    route: 'windterm',
  },
  {
    id: 'import-putty',
    icon: 'server',
    label: 'PuTTY 레지스트리 가져오기 (이 PC)',
    strong: 'PuTTY 레지스트리',
    p: '이 PC의 PuTTY 세션',
    route: 'putty',
  },
  {
    id: 'import-putty-file',
    icon: 'file',
    label: 'PuTTY 파일 가져오기 (.reg)',
    strong: 'PuTTY 파일',
    p: '.reg로 내보낸 세션',
    route: 'putty-file',
  },
  {
    id: 'import-file',
    icon: 'file',
    label: 'SessionDock·SecureCRT 파일 가져오기',
    strong: 'SessionDock / SecureCRT 파일',
    p: 'SessionDock JSON 또는 SecureCRT XML',
    route: 'file',
  },
];

const REMOVED_OLD_STRINGS = [
  'SecureCRT 설정 폴더',
  'Config 또는 Sessions 폴더에서 세션을 가져옵니다.',
  'WindTerm 세션 파일',
  'PuTTY · 이 PC',
  '이 PC의 PuTTY에 저장된 세션을 바로 불러옵니다.',
  'PuTTY 내보내기 파일 (.reg)',
  '내보낸 PuTTY 레지스트리 파일을 불러옵니다.',
  'SessionDock·SecureCRT 내보내기 파일',
  '내보낸 세션 파일(JSON·XML)을 불러옵니다.',
];

test('import buttons expose concise labels, named actions and linked hints in the original order', () => {
  const html = read('src/renderer/index.html');
  const sectionMatch = html.match(
    /<section data-settings-panel="sessions" class="hidden session-data-actions">([\s\S]*?)<\/section>/
  );
  assert.ok(sectionMatch, 'sessions settings panel missing');
  const section = sectionMatch[1];

  const importButtons = [...section.matchAll(
    /<button type="button" id="(import-[a-z-]+)" class="import-option" aria-label="([^"]+)" aria-describedby="([^"]+)"><span data-icon="([^"]+)"><\/span><div><strong>([^<]+)<\/strong><p id="([^"]+)">([^<]+)<\/p><\/div><span class="import-chevron" aria-hidden="true" data-icon="folderChevron"><\/span><\/button>/g
  )].map(([, id, label, describedBy, icon, strong, hintId, p]) => ({ id, label, describedBy, icon, strong, hintId, p }));

  assert.deepEqual(
    importButtons,
    EXPECTED_BUTTONS.map(({ id, label, icon, strong, p }) => ({ id, label, describedBy: id + '-hint', icon, strong, hintId: id + '-hint', p }))
  );

  for (const { id } of EXPECTED_BUTTONS) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `duplicate or missing id: ${id}`);
    assert.equal(html.split(`id="${id}-hint"`).length - 1, 1, `duplicate or missing hint: ${id}`);
  }
  for (const oldText of REMOVED_OLD_STRINGS) {
    assert.equal(html.includes(oldText), false, `old import text remains: ${oldText}`);
  }
});

test('export, CSV controls, routes, preload/main IPC and 0.2.4 metadata remain intact', () => {
  const html = read('src/renderer/index.html');
  const app = read('src/renderer/app.js');
  const preload = read('src/preload.cjs');
  const main = read('src/main.cjs');
  const pkg = JSON.parse(read('package.json'));

  assert.ok(html.includes('<h3 id="session-import" tabindex="-1">세션 가져오기</h3>'));
  assert.ok(html.includes('<h3>CSV 가져오기</h3>'));
  assert.ok(html.includes('id="save-sample-csv"'));
  assert.ok(html.includes('id="import-csv"'));
  assert.ok(html.includes('<h3 id="session-export" tabindex="-1">세션 내보내기</h3>'));
  assert.ok(
    html.includes(
      '<button type="button" id="export-sessions" class="import-option" aria-label="SessionDock JSON으로 내보내기" aria-describedby="export-sessions-hint"><span data-icon="export"></span><div><strong>SessionDock JSON</strong><p id="export-sessions-hint">세션·폴더·버튼 바 저장</p></div><span class="import-chevron" aria-hidden="true" data-icon="folderChevron"></span></button>'
    )
  );

  for (const { id, route } of EXPECTED_BUTTONS) {
    assert.ok(
      app.includes(`listen('${id}',()=>importSessions('${route}'))`),
      `missing renderer route for ${id} -> ${route}`
    );
  }
  assert.ok(app.includes("listen('export-sessions',exportSessions)"));
  assert.ok(preload.includes("importSessions: invoke('sessions:import')"));
  assert.ok(preload.includes("exportSessions: invoke('sessions:export')"));
  assert.ok(main.includes("handle('sessions:import'"));
  for (const route of ['securecrt', 'putty', 'putty-file', 'windterm', 'file']) {
    assert.ok(main.includes(`'${route}'`), `main missing import kind ${route}`);
  }
  assert.equal(pkg.version, '0.2.4');
  assert.equal(
    pkg.sessionDockReleaseNotes,
    '터미널 이전 출력을 탭을 닫을 때까지 메모리에서 자동 보관할 수 있습니다.\n터미널 색상과 검색 표시를 개선하고 숨긴 탭의 출력 보관 동작을 수정했습니다.'
  );
});
