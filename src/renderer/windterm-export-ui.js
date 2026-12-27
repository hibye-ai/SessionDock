'use strict';

// Loaded by the renderer bundle. The main process owns the file picker and data.
module.exports = function installWindTermExportUI(view = window, setBusy = () => {}) {
  const { document } = view;
  const button = document.getElementById('export-windterm');
  const output = document.getElementById('session-data-result');
  if (!button || !output || button.dataset.windtermBound) return;

  function report(message, state = '') {
    output.dataset.state = state;
    output.setAttribute?.('role', state === 'error' ? 'alert' : 'status');
    output.textContent = message;
    output.scrollIntoView({ block: 'nearest' });
  }

  let pending = false;
  button.addEventListener('click', async () => {
    if (pending || button.disabled) return;
    if (typeof view.sessionDock?.exportWindTermSessions !== 'function') {
      return report('이 버전에서는 WindTerm 내보내기를 사용할 수 없습니다.', 'error');
    }

    pending = true;
    setBusy(true);
    const focused = document.activeElement === button;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      report('WindTerm 내보내기 진행 중…');
      const result = await view.sessionDock.exportWindTermSessions();
      if (result === null) return report('WindTerm 내보내기를 취소했습니다.');

      const { added, skipped, duplicates, merged } = result ?? {};
      if (typeof merged !== 'boolean' ||
          ![added, skipped, duplicates].every(n => Number.isSafeInteger(n) && n >= 0)) {
        return report('WindTerm 저장 결과를 확인할 수 없습니다. 대상 파일을 확인하세요.', 'error');
      }
      const action = !added ? '변경 없음' : merged ? '병합 완료' : '저장 완료';
      const counts = '추가 ' + added + '건 · 생략 ' + skipped + '건 · 중복 ' + duplicates + '건';
      report('WindTerm ' + action + ' · ' + counts, added ? 'success' : '');
    } catch {
      // IPC errors can include paths or file contents. Never echo them.
      report('WindTerm 저장 결과를 확인하지 못했습니다. 기존 파일을 선택했다면 다시 저장하기 전에 대상 파일과 백업을 확인하세요. 파일 형식과 쓰기 권한도 확인해 주세요.', 'error');
    } finally {
      pending = false;
      setBusy(false);
      button.removeAttribute('aria-busy');
      button.disabled = false;
      if (focused && document.activeElement === document.body) button.focus({ preventScroll: true });
    }
  });
  button.dataset.windtermBound = 'true';
  button.disabled = false;
};
