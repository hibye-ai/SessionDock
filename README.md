<div align="center">

<a href="https://sessiondock.norahc.com/">
  <img src="docs/readme-hero.png" alt="SessionDock — Windows용 SSH2·Telnet 터미널" width="100%">
</a>

<h1>Windows용 SSH2·Telnet 터미널</h1>

<p>
  <a href="https://github.com/hibye-ai/SessionDock/releases/tag/v0.2.4">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/cta-download-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="docs/cta-download-light.svg">
      <img src="docs/cta-download-dark.svg" alt="SessionDock v0.2.4 다운로드 (Windows x64)" width="306" height="68">
    </picture>
  </a>
</p>

<p>
  <a href="https://sessiondock.norahc.com/">공식 사이트</a>
  &nbsp;·&nbsp;
  <a href="#주요-기능">주요 기능</a>
  &nbsp;·&nbsp;
  <a href="#windows에서-설치와-실행">설치와 실행</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/hibye-ai/SessionDock/releases">변경 사항</a>
  &nbsp;·&nbsp;
  <a href="#개발과-빌드">개발과 빌드</a>
</p>

<br>

<a href="https://sessiondock.norahc.com/sessiondock-demo-v54.png">
  <img src="https://sessiondock.norahc.com/sessiondock-terminal-v54.gif" alt="SessionDock에서 Cisco 스위치와 라우터 탭을 전환하며 인터페이스, EtherChannel, OSPF, BGP 상태를 확인하는 화면" width="100%">
</a>

</div>

---

## 주요 기능

<table>
  <tbody>
    <tr>
      <td width="34%" valign="top"><code>01</code>&nbsp;&nbsp;<strong>세션 정리 · 빠른 검색</strong></td>
      <td valign="top">장비를 폴더와 즐겨찾기로 체계화하고 <kbd>Ctrl</kbd>+<kbd>K</kbd> 검색으로 바로 접속합니다. SecureCRT, PuTTY, WindTerm의 접속 목록 가져오기도 지원합니다.</td>
    </tr>
    <tr>
      <td valign="top"><code>02</code>&nbsp;&nbsp;<strong>다중 탭 · 분할 화면</strong></td>
      <td valign="top">상단 빠른 연결 바에서 SSH2·Telnet으로 접속하고, 여러 세션을 탭 전환과 좌우·상하 분할 화면으로 동시에 작업합니다.</td>
    </tr>
    <tr>
      <td valign="top"><code>03</code>&nbsp;&nbsp;<strong>구문 강조 출력</strong></td>
      <td valign="top">스위치·라우터의 인터페이스 상태, IP 주소, 연결 여부를 색상으로 강조합니다.</td>
    </tr>
    <tr>
      <td valign="top"><code>04</code>&nbsp;&nbsp;<strong>명령 입력 바 · 동시 전송</strong></td>
      <td valign="top">하단 명령 바에서 이력(<kbd>↑</kbd> <kbd>↓</kbd>), 추천(<kbd>Ctrl</kbd>+<kbd>Space</kbd>), 민감 입력을 지원하며 연결된 여러 탭에 명령을 일괄 실행·동시 전송합니다.</td>
    </tr>
    <tr>
      <td valign="top"><code>05</code>&nbsp;&nbsp;<strong>자동 로그 · SFTP</strong></td>
      <td valign="top">로그를 켜면 장비에서 받은 출력을 파일에 기록하고, SSH 연결에서는 내장 SFTP 탐색기로 파일을 주고받습니다.</td>
    </tr>
  </tbody>
</table>

## 화면과 색상 테마

모든 색상에서 Classic 배치를 사용합니다. 설정에서 Neon을 포함한 7가지 테마 색상과 라이트·다크 모드를 각각 선택할 수 있습니다.

## Windows에서 설치와 실행

<table>
  <tbody>
    <tr>
      <td width="34%" valign="top"><strong>다운로드</strong></td>
      <td valign="top"><a href="https://github.com/hibye-ai/SessionDock/releases/tag/v0.2.4">v0.2.4 릴리스</a>에서 Windows x64용 <code>SessionDock.zip</code>을 받으세요.</td>
    </tr>
    <tr>
      <td valign="top"><strong>무결성 검사 (SHA-256)</strong></td>
      <td valign="top">ZIP을 받은 폴더에서 PowerShell로 <code>Get-FileHash -Algorithm SHA256 .\SessionDock.zip</code>을 실행하세요. <code>Hash</code> 값이 <a href="https://github.com/hibye-ai/SessionDock/releases/tag/v0.2.4">v0.2.4 릴리스</a>에 표시된 현재 ZIP의 SHA-256과 일치할 때만 설치하세요.</td>
    </tr>
    <tr>
      <td valign="top"><strong>v0.2.3에서 업데이트</strong></td>
      <td valign="top"><strong>전체 설정 → 자동 업데이트</strong>에서 <strong>로컬 폴더 사용</strong>을 끄고 <strong>지금 확인</strong>을 누르세요. 업데이트를 확인한 뒤 화면의 안내에 따라 설치하고 다시 시작하세요.</td>
    </tr>
    <tr>
      <td valign="top"><strong>설치와 실행</strong></td>
      <td valign="top">기존 폴더에 덮어쓰지 말고 ZIP 전체를 새 폴더에 풀어 그 안의 <code>SessionDock.exe</code>를 실행하세요. Windows가 긴 경로에서 압축 해제나 실행을 거부하면 사용이 허용된 짧은 로컬 경로에 ZIP 전체를 다시 풀어 주세요.</td>
    </tr>
  </tbody>
</table>

### 이전 출력 자동 보관

**전체 설정 → 터미널 → 이전 출력 보관 줄 수**를 0으로 설정하면 탭을 닫을 때까지 메모리에서 보관량이 자동으로 늘어납니다. 세션별 설정의 0은 전체 설정을 따르고, 양수는 해당 세션에 우선 적용됩니다. 새 설치와 값이 없는 설정, 이전 전체 설정의 10,000은 자동으로 전환됩니다. 직접 지정한 10,000도 구분할 수 없어 전환되므로 고정하려면 다시 입력하세요. 기존 30,000 등 다른 고정값은 유지되며 자동 보관을 원하면 0으로 바꾸세요. 메모리가 부족하면 보관이 제한될 수 있고 이미 밀려난 출력은 복원되지 않습니다.

## WindTerm으로 세션 내보내기

1. **WindTerm을 완전히 종료**하고 사용 중인 프로필의 `user.sessions`를 다른 폴더에 백업하세요.
2. SessionDock의 **전체 설정 → 가져오기·내보내기 → 세션 내보내기 → WindTerm 파일 내보내기**에서 저장 위치를 선택하세요. 새 파일로 시험하려면 빈 폴더에 `user.sessions`로 저장하세요.
3. 기존 파일을 선택하면 **병합**(기본값)은 기존 항목을 유지하고 중복되지 않는 세션만 추가합니다. **덮어쓰기**는 기존 목록을 내보낸 목록으로 교체합니다. 원본을 그대로 두려면 **취소**하세요.
4. 결과에서 추가·생략·중복 건수를 확인하세요. 추가할 세션이 없으면 파일을 쓰지 않습니다. 병합에 실패하면 덮어쓰지 말고 별도 폴더에 새 파일로 저장한 뒤 원본 형식과 쓰기 권한을 확인하세요.

SSH·Telnet 접속 정보와 폴더를 옮깁니다. 호스트와 사용자명이 파일에 담길 수 있으니 안전한 곳에 보관하세요. SessionDock의 비밀번호·개인키 등 인증 정보는 이전하지 않습니다. WindTerm에서 다시 설정하세요. 병합해도 기존 WindTerm 항목에 저장된 정보는 지워지지 않습니다.

## 개발과 빌드

Windows x64와 Node.js 24 이상을 사용합니다. 프로젝트 루트에서 다음 명령을 실행합니다.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/prepare-windows.ps1
npm.cmd ci
node node_modules/electron/install.js
npm.cmd run dev
```

준비 스크립트는 Python 공식 임베디드 런타임을 내려받아 고정 SHA-256을 검증합니다. 이전 빌드에서 받은 Python 버전이 다르면 `assets/python-runtime` 폴더와 `analysis/python-runtime-manifest.json` 파일을 프로젝트 밖으로 옮긴 뒤 준비 스크립트를 다시 실행하세요.

앱에 포함되는 Python, Electron/Chromium 및 npm 의존성의 라이선스는 각 배포물의 고지를 따릅니다.

```powershell
node scripts/public-source.cjs --check
npm.cmd test
npm.cmd run test:integration
npm.cmd run test:updater
node node_modules/playwright/cli.js install chromium --only-shell
npm.cmd run test:browser
npm.cmd run dist -- --build-only
node scripts/verify-package.cjs
```

Windows 빌드 결과는 `dist/SessionDock.zip`에 생성됩니다. 단위 시험과 통합 시험은 합성 데이터와 루프백 서버를 사용합니다. 업데이트 도우미 시험은 Windows용 내장 Python으로 실행합니다. 화면 시험은 먼저 앱을 다시 빌드하고 Playwright의 Chromium을 사용합니다. 브라우저를 처음 설치할 때는 인터넷 연결이 필요합니다. 이전 화면과 비교할 자료가 없는 환경에서는 비교 전용 시험 2건을 생략합니다.

## 라이선스

SessionDock 소스는 MIT 라이선스로 제공됩니다. 자세한 내용은 [LICENSE](LICENSE)를 참고하세요.
