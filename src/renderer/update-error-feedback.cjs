'use strict';

// Keep the helper's protocol strings intact; translate only exact, known messages
// at the presentation boundary. Unknown external errors are not displayed verbatim.
const messages = Object.freeze({
  'Release must be a regular file.': '업데이트 파일이 일반 파일이 아닙니다. 파일을 확인해 주세요.',
  'Release verification requires Windows file locking.': '업데이트 파일을 확인하려면 Windows 파일 잠금이 필요합니다.',
  'Release changed before opening.': '열기 전에 업데이트 파일이 변경되었습니다. 다시 확인해 주세요.',
  'Release changed during verification.': '확인 중 업데이트 파일이 변경되었습니다. 다시 확인해 주세요.',
  'Release ZIP identity mismatch.': '업데이트 ZIP 파일이 예상한 파일과 다릅니다. 다시 확인해 주세요.',
  'Invalid release version.': '업데이트 버전이 올바르지 않습니다.',
  'Release requires SessionDock.zip.': '업데이트 파일 이름은 SessionDock.zip이어야 합니다.',
  'Release ZIP copy size/SHA256 mismatch.': '복사한 업데이트 ZIP 파일의 크기나 내용이 원본과 다릅니다. 업데이트를 다시 확인하세요.',
  'Release install identity is missing.': '업데이트 설치 확인 정보가 없습니다. 다시 확인해 주세요.',
  'Release install plan SHA256 mismatch.': '설치 계획이 확인한 내용과 다릅니다. 업데이트를 다시 확인하세요.',
  'Release install version mismatch.': '업데이트 설치 버전이 일치하지 않습니다. 다시 확인해 주세요.',
  'Release install plan identity mismatch.': '업데이트 설치 계획의 확인 정보가 일치하지 않습니다. 다시 확인해 주세요.',
});

const knownKorean = new Set([
  '업데이트 작업 시간이 초과되었습니다.',
  '업데이트 응답을 읽지 못했습니다.',
  '업데이트 응답이 너무 큽니다.',
  '업데이트 작업에 실패했습니다.',
  '설치 도우미 준비 시간이 초과되었습니다.',
  '설치 도우미가 종료되었습니다.',
  '설치 도우미 응답이 너무 큽니다.',
  '설치 도우미가 준비되지 않았습니다.',
  "ASAR 실행 경로가 올바르지 않습니다.",
  "ASAR 실행 항목이 손상되었습니다.",
  "ASAR 실행 항목이 올바르지 않습니다.",
  "ASAR 파일 목록이 올바르지 않습니다.",
  "ASAR 패키지 정보가 올바르지 않습니다.",
  "ASAR 헤더가 올바르지 않습니다.",
  "ASAR 헤더가 잘렸습니다.",
  "ASAR가 없습니다.",
  "JSON 숫자가 올바르지 않습니다.",
  "JSON 키가 중복됩니다.",
  "Windows에서만 설치할 수 있습니다.",
  "ZIP 경로가 안전하지 않습니다.",
  "ZIP 경로가 올바르지 않습니다.",
  "ZIP 경로가 중복됩니다.",
  "ZIP 경로가 충돌합니다.",
  "ZIP 끝 정보가 없습니다.",
  "ZIP 디렉터리가 올바르지 않습니다.",
  "ZIP 링크는 사용할 수 없습니다.",
  "ZIP 메타데이터 읽기 한도를 초과했습니다.",
  "ZIP 압축 해제 크기가 너무 큽니다.",
  "ZIP 압축 해제 크기가 일치하지 않습니다.",
  "ZIP 크기가 올바르지 않습니다.",
  "ZIP 파일 경로가 중복됩니다.",
  "ZIP 파일 수가 너무 많습니다.",
  "ZIP 파일이 변경되었습니다.",
  "ZIP 폴더 경로가 충돌합니다.",
  "ZIP 항목 크기가 올바르지 않습니다.",
  "ZIP 항목이 잘렸습니다.",
  "ZIP 항목이 잘못되었습니다.",
  "ZIP과 설치 목록이 일치하지 않습니다.",
  "ZIP과 설치 파일이 일치하지 않습니다.",
  "ZIP의 제품 또는 버전이 일치하지 않습니다.",
  "sessiondock.norahc.com 보안 연결(HTTPS)을 확인할 수 없습니다.",
  "sessiondock.norahc.com 응답 시간이 초과되었습니다.",
  "sessiondock.norahc.com에 연결할 수 없습니다. 네트워크 상태를 확인해 주세요.",
  "같은 설치 폴더에서 업데이트가 진행 중입니다.",
  "같은 설치 폴더의 다른 앱을 먼저 종료해 주세요.",
  "검증 중 업데이트 파일이 변경되었습니다.",
  "기존 사용자 파일과 업데이트 파일이 충돌합니다.",
  "다른 SessionDock 경로를 확인할 수 없습니다.",
  "다른 SessionDock 프로세스를 확인할 수 없습니다.",
  "다시 확인해 주세요.",
  "다운로드한 업데이트 파일을 검증하지 못했습니다.",
  "링크 또는 연결된 폴더에는 설치할 수 없습니다.",
  "미완료 업데이트 기록이 너무 큽니다.",
  "미완료 업데이트 기록이 변경되었습니다.",
  "미완료 업데이트 기록이 변경되었습니다. 백업을 보존합니다.",
  "미완료 업데이트 기록이 손상되었습니다. 백업을 보존합니다.",
  "미완료 업데이트 기록이 올바르지 않습니다.",
  "미완료 업데이트 인증에 실패했습니다. 백업을 보존합니다.",
  "변경한 업데이트 설정을 먼저 적용해 주세요.",
  "보호 경로가 올바르지 않습니다.",
  "복구 백업 경로가 올바르지 않습니다.",
  "복구 설치 경로가 일치하지 않습니다.",
  "복구 설치 경로는 정규 절대 경로여야 합니다.",
  "복구 준비 폴더가 일치하지 않습니다.",
  "복구 폴더 소유권을 확인하지 못했습니다.",
  "복사 전 업데이트 파일이 변경되었습니다.",
  "복사 중 업데이트 파일이 변경되었습니다.",
  "부모 앱 종료를 확인하지 못했습니다.",
  "부모 앱의 실행 경로가 일치하지 않습니다.",
  "부모 앱이 정상 종료되지 않았습니다.",
  "설치 경로가 올바르지 않습니다.",
  "설치 계획이 올바르지 않습니다.",
  "설치 도우미 종료를 확인하지 못했습니다.",
  "설치 도우미가 종료되었거나 설정이 변경되었습니다.",
  "설치 복사본이 변경되었습니다.",
  "설치 승인 정보가 올바르지 않습니다.",
  "설치 준비 폴더가 일치하지 않습니다.",
  "설치 준비가 취소되었습니다.",
  "설치 파일 목록이 올바르지 않습니다.",
  "설치된 앱에서만 업데이트할 수 있습니다.",
  "실행 중인 부모 앱을 확인하지 못했습니다.",
  "실행 중인 앱 목록을 읽지 못했습니다.",
  "실행 중인 앱을 확인하지 못했습니다.",
  "앱 종료 중에는 업데이트할 수 없습니다.",
  "업데이트 결과 확인 정보가 올바르지 않습니다.",
  "업데이트 결과가 올바르지 않습니다.",
  "업데이트 경로가 올바르지 않습니다.",
  "업데이트 버전이 올바르지 않습니다.",
  "업데이트 상태를 확인할 수 없습니다.",
  "업데이트 설정이 변경되었습니다.",
  "업데이트 설치 준비를 먼저 취소해 주세요.",
  "업데이트 승인이 실패했습니다. 앱을 종료하고 다시 실행해 주세요.",
  "업데이트 알림 응답이 올바르지 않습니다.",
  "업데이트 응답이 올바르지 않습니다.",
  "업데이트 작업 식별자가 올바르지 않습니다.",
  "업데이트 작업이 진행 중입니다.",
  "업데이트 작업이 취소되었습니다.",
  "업데이트 준비 결과가 올바르지 않습니다.",
  "업데이트 준비 폴더를 확인할 수 없습니다.",
  "업데이트 파일 기록이 너무 큽니다.",
  "업데이트 파일 기록이 손상되었습니다.",
  "업데이트 파일을 다운로드하지 못했습니다. 다시 시도해 주세요.",
  "업데이트 파일을 찾을 수 없습니다.",
  "업데이트 폴더 또는 버전이 올바르지 않습니다.",
  "업데이트 폴더가 올바르지 않습니다.",
  "업데이트 폴더는 절대 경로로 지정해 주세요.",
  "업데이트 폴더를 선택해 주세요.",
  "업데이트 폴더에 접근할 수 없습니다. 경로와 연결 상태를 확인해 주세요.",
  "업데이트가 변경되었습니다. 다시 확인해 주세요.",
  "업데이트가 준비되지 않았습니다.",
  "업데이트를 먼저 확인해 주세요.",
  "업데이트에 필수 프로그램 파일이 없습니다.",
  "업데이트에 필요한 디스크 공간이 부족합니다.",
  "이전에 설치한 파일이 변경되어 업데이트할 수 없습니다.",
  "재시작 확인 파일이 이미 존재합니다.",
  "정리 도우미 설치 경로가 일치하지 않습니다.",
  "정리 폴더 경로가 올바르지 않습니다.",
  "정리 폴더 소유권이 일치하지 않습니다.",
  "정리 폴더가 보호 경로와 겹칩니다.",
  "정리 폴더가 임시 폴더의 직계 자식이 아닙니다.",
  "정리 확인 정보가 올바르지 않습니다.",
  "종료 승인이 없습니다.",
  "종료 정리가 실패하여 업데이트를 취소했습니다. 일부 연결이 종료되었으므로 앱을 종료하고 다시 실행해 주세요.",
  "준비된 ZIP이 변경되었습니다.",
  "준비된 파일이 변경되었습니다.",
  "중단 복구 기록 또는 파일이 손상되거나 변경되었습니다. 백업을 보존합니다.",
  "지원하지 않는 업데이트 작업입니다.",
  "프로그램 폴더 안의 사용자 데이터는 자동 업데이트할 수 없습니다.",
  "프로필 인자가 올바르지 않습니다."
]);
function safeRelativeUpdateName(name) {
  return !!name && name.length <= 512 && !/[\\:\x00-\x1f\x7f]/.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..');
}
function updateErrorText(error) {
  const message = String(error?.message ?? error ?? '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  if (Object.hasOwn(messages, message)) return messages[message];
  if (knownKorean.has(message)) {
    if (message.startsWith('ASAR')) return '업데이트에 필요한 앱 파일이 없거나 손상되었습니다. 업데이트를 다시 확인하세요.';
    return message;
  }
  if (/^업데이트 서버 응답에 실패했습니다\. \(HTTP [45]\d\d\)$/.test(message)) return message;
  const lock = /^(?:사전 검사|대상 확인|파일 교체): ([^\r\n\x00-\x1f]{1,512}) \((?:읽기 전용|접근 거부 또는 다른 앱에서 사용 중), WinError \d{1,10}\)$/.exec(message);
  if (lock && safeRelativeUpdateName(lock[1])) return message+' 파일 권한을 확인하거나 사용 중인 앱을 닫고 다시 시도하세요.';
  const changed = /^(?:업데이트 대상 파일|준비된 파일|설치 복사본|업데이트 백업)이 변경되었습니다: ([^\r\n\x00-\x1f]{1,512})$/.exec(message);
  if (changed && safeRelativeUpdateName(changed[1])) return message;
  const path='((?:[A-Za-z]:[\\\\/]|\\\\\\\\)[^\\r\\n\\x00-\\x1f]{1,2048})';
  const pending = new RegExp('^미완료 업데이트가 있습니다\\. 앱을 종료한 뒤 update_helper\\.py recover로 명시 복구해 주세요\\. 기록: '+path+'$').exec(message);
  if (pending) return message;
  const recovery = new RegExp('^(복구 실패: 백업 보존 |재시작 복구 실패: 백업 보존 |재시작 실패, 복구 완료\\. 백업 및 저널: |앱이 다시 시작 직후 종료되었습니다\\. 백업 및 저널: |앱 실행 중 시작 확인 시간이 초과되었습니다\\. 백업 및 저널: )'+path+'$').exec(message);
  if (recovery) return recovery[1].replace('백업 및 저널', '백업 및 복구 기록 위치')+recovery[2];
  const wrapped = new RegExp('^(.{1,2048}) \\(백업 및 저널: '+path+'\\)$').exec(message);
  if (wrapped) return updateErrorText(wrapped[1])+' 복구를 완료했습니다. 백업 및 복구 기록 위치: '+wrapped[2];
  if (/^(?:EACCES|EPERM):/.test(message) || /^\[(?:WinError 5|Errno 13)\]/.test(message)) return '업데이트 파일에 접근할 수 없습니다. 경로와 권한을 확인해 주세요.';
  if (/^EBUSY:/.test(message) || /^\[(?:WinError (?:32|33)|Errno 16)\]/.test(message)) return '업데이트 파일을 다른 앱에서 사용 중입니다. 해당 앱을 닫고 다시 시도해 주세요.';
  if (/^ENOSPC:/.test(message) || /^\[(?:WinError 112|Errno 28)\]/.test(message)) return '업데이트에 필요한 디스크 공간이 부족합니다. 공간을 확보한 뒤 다시 시도해 주세요.';
  return '업데이트 작업을 완료하지 못했습니다. 파일과 설정을 확인한 뒤 다시 시도해 주세요.';
}
module.exports = { updateErrorText };
