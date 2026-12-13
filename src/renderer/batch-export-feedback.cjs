'use strict';

// Exact product-authored encoder errors are safe and explain the next action.
// Never show arbitrary filesystem, worker, or remote output errors here.
const filterHint = '검색·필터로 장비를 줄이고 ‘검색·필터 결과만 저장’을 선택';
const known = new Map([
  ['Excel의 행 제한을 초과했습니다. 장비를 나눠 저장하거나 TXT로 저장해 주세요.', 'Excel의 행 제한을 초과했습니다. TXT로 저장해 주세요.'],
  ['Excel 결과 셀이 너무 많습니다. 장비를 나눠 저장하거나 TXT로 저장해 주세요.', `Excel 결과 셀이 너무 많습니다. ${filterHint}하거나 TXT로 저장해 주세요.`],
  ['결과 파일을 만들지 못했습니다. 장비를 나눠 저장해 주세요.', `결과 파일을 만들지 못했습니다. ${filterHint}해 주세요.`],
  ['결과 파일 생성 시간이 초과되었습니다. 장비를 나눠 저장해 주세요.', `결과 파일 생성 시간이 초과되었습니다. ${filterHint}해 주세요.`],
  ['결과 파일을 만드는 데 필요한 메모리가 부족합니다. 장비를 나눠 저장해 주세요.', `결과 파일을 만드는 데 필요한 메모리가 부족합니다. ${filterHint}해 주세요.`],
]);
function batchExportErrorText(error,{fullOnly=false}={}) {
  const message=String(error?.message??error??'').replace(/^Error invoking remote method 'batch:export': (?:Error: )?/, '');
  // Recovery always saves a complete TXT. Current-job filters cannot reduce it.
  if(fullOnly&&known.get(message)?.includes(filterHint))return message.split('. ')[0]+'. 다시 시도해 주세요.';
  return known.get(message)||'결과를 저장하지 못했습니다. 다시 시도해 주세요.';
}
module.exports={batchExportErrorText};
