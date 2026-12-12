'use strict';

// The startup error may contain an OS path or other external detail. Preserve
// actionable causes without putting the exception text into the native dialog.
function startupErrorText(error) {
  const code=error?.code;
  if (code==='ERR_STORE_LOAD') return '세션 저장 파일을 읽지 못했습니다. 파일이 손상되었거나 지원하지 않는 형식입니다. 기존 파일은 변경하지 않았습니다.';
  if (code==='EACCES'||code==='EPERM') return '앱에 필요한 파일이나 폴더에 접근할 수 없습니다. 접근 권한을 확인한 뒤 다시 실행해 주세요.';
  if (code==='ENOSPC') return '디스크 공간이 부족합니다. 공간을 확보한 뒤 다시 실행해 주세요.';
  if (code==='EBUSY') return '필요한 파일을 다른 앱에서 사용 중입니다. 해당 앱을 닫고 다시 실행해 주세요.';
  return '앱을 시작하지 못했습니다. 설정과 저장 폴더를 확인한 뒤 다시 실행해 주세요.';
}
module.exports={startupErrorText};
