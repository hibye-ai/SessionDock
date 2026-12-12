'use strict';

// Keep the helper's protocol strings intact; translate only exact, known messages
// at the presentation boundary. Unknown errors may contain useful external detail.
const messages = Object.freeze({
  'Release must be a regular file.': '업데이트 파일이 일반 파일이 아닙니다. 파일을 확인해 주세요.',
  'Release verification requires Windows file locking.': '업데이트 파일을 확인하려면 Windows 파일 잠금이 필요합니다.',
  'Release changed before opening.': '열기 전에 업데이트 파일이 변경되었습니다. 다시 확인해 주세요.',
  'Release changed during verification.': '확인 중 업데이트 파일이 변경되었습니다. 다시 확인해 주세요.',
  'Release ZIP identity mismatch.': '업데이트 ZIP 파일이 예상한 파일과 다릅니다. 다시 확인해 주세요.',
  'Invalid release version.': '업데이트 버전이 올바르지 않습니다.',
  'Release requires SessionDock.zip.': '업데이트 파일 이름은 SessionDock.zip이어야 합니다.',
  'Release ZIP copy size/SHA256 mismatch.': '업데이트 ZIP 복사본의 크기 또는 SHA-256이 원본과 다릅니다. 다시 확인해 주세요.',
  'Release install identity is missing.': '업데이트 설치 확인 정보가 없습니다. 다시 확인해 주세요.',
  'Release install plan SHA256 mismatch.': '업데이트 설치 계획의 SHA-256이 일치하지 않습니다. 다시 확인해 주세요.',
  'Release install version mismatch.': '업데이트 설치 버전이 일치하지 않습니다. 다시 확인해 주세요.',
  'Release install plan identity mismatch.': '업데이트 설치 계획의 확인 정보가 일치하지 않습니다. 다시 확인해 주세요.',
});

function updateErrorText(error) {
  const message = String(error?.message ?? error ?? '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  return Object.hasOwn(messages, message) ? messages[message] : message;
}
module.exports = { updateErrorText };
