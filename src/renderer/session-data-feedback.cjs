'use strict';
// Only product-authored, data-free errors are safe to show or retain in diagnostics.
// Arbitrary filesystem/remote errors can contain paths, CSV contents or credentials.
const parserSuffix=' 폴더 열 수를 수동으로 선택해 확인하세요.';
const parserMessages=new Set(['CSV는 UTF-8 20 MiB 이하만 지원합니다.','최대 10,000행입니다.','열이 너무 많습니다.','CSV 따옴표 형식이 올바르지 않습니다.','CSV 따옴표가 닫히지 않았습니다.','중복 헤더가 모호합니다.','알 수 없거나 중복된 헤더입니다.','헤더 또는 마지막 이름·주소·프로토콜·포트를 인식할 수 없습니다.','폴더 열 수는 자동 또는 0~16입니다.']);
const ipcMessages=new Set(['CSV에 중복된 ID가 있습니다. ID를 수정한 뒤 다시 선택하세요.','창이 변경되었습니다. 다시 시도하세요.','예시 CSV를 저장하지 못했습니다. 다른 파일 이름과 쓰기 권한을 확인하세요.','미리보기를 다시 생성하세요.','목록 또는 창이 변경되었습니다. 미리보기를 다시 확인하세요.']);
const sizeAdvice='파일이 너무 큽니다. 20MB 이하로 줄인 뒤 다시 선택하세요.';
const textAdvice='CSV의 글자를 읽을 수 없습니다. ‘예시 CSV 저장’을 눌러 새 파일을 만들고 내용을 옮겨 저장한 뒤 다시 선택하세요.';
const readErrors=new Map([
 ['CSV 파일이 너무 큽니다.',sizeAdvice],
 ['CSV 파일에 접근할 수 없습니다.','CSV 파일에 접근할 수 없습니다. 읽기 권한을 확인한 뒤 다시 선택하세요.'],
 ['CSV 파일을 열지 못했습니다.','CSV 파일을 열지 못했습니다. 파일 위치를 확인한 뒤 다시 선택하세요.'],
 ['CSV 파일의 글자를 읽을 수 없습니다.',textAdvice],
 ['가져올 세션이 없습니다.','가져올 세션이 없습니다. 예시 CSV처럼 세션 정보를 입력한 뒤 다시 선택하세요.'],
]);
const mappingErrors=new Map([
 ['중복 헤더가 모호합니다.','첫 행에 같은 뜻의 열 이름이 여러 개 있습니다.'],
 ['알 수 없거나 중복된 헤더입니다.','첫 행의 열 이름이나 폴더 열 개수를 확인하세요.'],
 ['헤더 또는 마지막 이름·주소·프로토콜·포트를 인식할 수 없습니다.','열 이름이나 순서를 자동으로 확인할 수 없습니다.'],
]);
function importAccessMessage(error){
 const reason=String(error?.message||'').replace(/^Error invoking remote method 'sessions:(?:csv-preview|csv-apply|import)': (?:Error: )?/,'');
 if(reason==='ERR_SESSION_SOURCE_MISSING')return '원본 파일을 찾지 못했습니다. 파일 위치를 확인한 뒤 다시 선택하세요.';
 if(reason==='ERR_SESSION_SOURCE_READ')return '원본 파일을 읽지 못했습니다. 파일을 열 수 있는지 확인한 뒤 다시 선택하세요.';
 if(reason==='ERR_SESSION_STORE_MISSING')return '세션 저장소에 저장하지 못했습니다. 저장 폴더가 있는지 확인한 뒤 다시 시도하세요.';
 if(reason==='ERR_SESSION_SOURCE_ACCESS')return '원본 파일을 열지 못했습니다. 파일의 읽기 권한을 확인한 뒤 다시 시도하세요.';
 if(reason==='ERR_SESSION_STORE_ACCESS')return '세션 저장소에 저장하지 못했습니다. 저장 폴더의 쓰기 권한을 확인한 뒤 다시 시도하세요.';
 return '';
}
function errorFeedback(error,{folderCount}={}){
 const access=importAccessMessage(error);
 if(access)return {state:'error',message:access,diagnostic:access};
 const raw=String(error?.message||'');
 const message=raw.replace(/^Error invoking remote method 'sessions:(?:csv-preview|csv-apply|sample-csv)': (?:Error: )?/,'');
 if(['ENOSPC','EDQUOT'].includes(error?.code)||/^(?:ENOSPC|EDQUOT)(?::|$)/.test(message)){
  return {state:'error',message:'저장 공간이 부족해 CSV 작업을 완료하지 못했습니다. 공간을 확보한 뒤 다시 시도하세요.',diagnostic:'CSV 작업 오류: 저장 공간 부족'};
 }
 const core=message.endsWith(parserSuffix)?message.slice(0,-parserSuffix.length):'';
 const safe=ipcMessages.has(message)||parserMessages.has(core)||/^\d{1,5}행: (?:주소|이름|프로토콜 또는 포트|폴더|ID)(?:가|이) 올바르지 않습니다\.$/.test(core)||/^\d{1,5}행: 설정 밖 열에 데이터가 있습니다\.$/.test(core);
 let displayed=readErrors.get(message)??message;
 if(core==='CSV는 UTF-8 20 MiB 이하만 지원합니다.')displayed=sizeAdvice;
 else if(mappingErrors.has(core)){
  const action=folderCount==='auto'?'예시 CSV와 열 순서를 비교한 뒤 폴더 열 개수를 직접 선택하세요.':'예시 CSV에 맞춰 열 이름과 순서를 확인하세요.';
  displayed=`${mappingErrors.get(core)} ${action}`;
 }else if(core.endsWith('행: 설정 밖 열에 데이터가 있습니다.')){
  const action=folderCount==='auto'?'첫 행의 열 이름과 각 값의 위치를 확인하세요.':'폴더 열 개수와 첫 열의 ID 여부를 확인하세요.';
  displayed=`${core.split(':')[0]}에 가져올 열과 맞지 않는 값이 있습니다. ${action}`;
 }else if(core){
  let action='CSV 내용과 열 설정을 확인한 뒤 파일을 다시 선택하세요.';
  if(core==='최대 10,000행입니다.')action='행 수를 줄인 뒤 파일을 다시 선택하세요.';
  else if(core==='열이 너무 많습니다.')action='열 수를 줄인 뒤 파일을 다시 선택하세요.';
  else if(core.startsWith('CSV 따옴표'))action='예시 CSV처럼 따옴표를 짝지어 저장한 뒤 다시 선택하세요.';
  else if(core==='폴더 열 수는 자동 또는 0~16입니다.')action='폴더 열 개수를 다시 선택하세요.';
  displayed=`${core.replaceAll('폴더 열 수','폴더 열 개수')} ${action}`;
 }
 const known=safe||readErrors.has(message);
 return {state:'error',message:known?displayed:'CSV 작업을 완료하지 못했습니다. 파일 형식과 접근 권한을 확인한 뒤 다시 시도하세요.',diagnostic:known?raw:'CSV 작업 오류: 세부 내용은 민감한 정보 보호를 위해 생략했습니다.'};
}
function setFeedback(node,message,state='info'){
 node.dataset.state=state;node.setAttribute('role',state==='error'?'alert':'status');node.textContent=message;
}
module.exports={errorFeedback,importAccessMessage,setFeedback};
