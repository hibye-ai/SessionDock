'use strict';

// Exact product-authored encoder errors are safe and explain the next action.
// Never show arbitrary filesystem, worker, or remote output errors here.
const known = new Set([
  'Excel의 행 제한을 초과했습니다. 장비를 나눠 저장하거나 TXT로 저장해 주세요.',
  'Excel 결과 셀이 너무 많습니다. 장비를 나눠 저장하거나 TXT로 저장해 주세요.',
  '결과 파일을 만들지 못했습니다. 장비를 나눠 저장해 주세요.',
  '결과 파일 생성 시간이 초과되었습니다. 장비를 나눠 저장해 주세요.',
  '결과 파일을 만드는 데 필요한 메모리가 부족합니다. 장비를 나눠 저장해 주세요.',
]);
function batchExportErrorText(error) {
  const message=String(error?.message??error??'').replace(/^Error invoking remote method 'batch:export': (?:Error: )?/, '');
  return known.has(message)?message:'결과를 저장하지 못했습니다. 다시 시도해 주세요.';
}
module.exports={batchExportErrorText};
