import { applyPasswordVisibility } from './password-visibility.js';
import { foldRanges } from '../lib/batch-search.cjs';
import { batchTimingError } from '../lib/batch-timing.cjs';
import { batchExportErrorText } from './batch-export-feedback.cjs';
const $=id=>document.getElementById(id);
function node(tag,cls='',text){const n=document.createElement(tag);n.className=cls;if(text!==undefined)n.textContent=text;return n;}
const STATUS={queued:'대기',connecting:'접속 중',login:'로그인 중',running:'명령 실행 중',success:'완료',error:'실패',cancelled:'취소'};
function group(index){return {name:`그룹 ${index}`,protocol:'ssh',port:22,credentialId:'',username:'',passphrase:'',authType:'password',privateKeyPath:'',targets:'',commands:'',prompt:'',useEnable:false,enableCommand:'',timeoutMs:30000,quietMs:1000,connectTimeoutMs:30000,sshCompatibility:'auto',pager:true,pagingMode:'none'};}
const ENABLE_COMMAND='enable';
const FIELDS=['name','protocol','port','credentialId','username','passphrase','authType','privateKeyPath','targets','commands','prompt','useEnable','enableCommand','timeoutMs','quietMs','connectTimeoutMs','pager','pagingMode'];
export function installBatchUI({api,toast,showError,message}){
  const dialog=node('dialog','modal batch-modal');dialog.id='batch-dialog';
  dialog.setAttribute('aria-labelledby','batch-dialog-title');
  // Enter may open/cancel one dialog and leave focus on a different action.
  // Never let its physical repeat run, retry, stop or submit an empty password.
  // Keep text editing (including spaces and newlines) and fresh presses native.
  document.addEventListener('keydown', event => {
    if (!event.repeat || !event.target.closest?.('#batch-dialog,#batch-password-dialog,#batch-retry-dialog')) return;
    if ((event.key === 'Enter' && !event.target.matches('textarea,[contenteditable=true]')) ||
        (event.key === ' ' && event.target.matches('button,input[type=submit]'))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  dialog.innerHTML=`<div class="batch-shell"><div class="modal-header"><h2 id="batch-dialog-title">장비 일괄 실행</h2><span class="flex-spacer"></span><button class="icon-button" id="batch-close" aria-label="일괄 실행 창 닫기">×</button></div>
  <div class="batch-navigation"><button id="batch-config-tab" class="secondary-button small" aria-pressed="true">작업 설정</button><button id="batch-results-tab" class="secondary-button small" aria-pressed="false">실행 결과</button><span class="flex-spacer"></span><button id="batch-failed" class="primary-button small" hidden></button><button id="batch-retry" class="secondary-button small" hidden>전체 계획 다시 확인 (성공 포함)</button><output id="batch-progress" aria-live="polite">그룹별 IP · 계정 · 명령어</output></div>
  <output id="batch-recovery-feedback" role="status"></output>
  <div id="batch-recovery" class="batch-auto-row" hidden><output id="batch-recovery-info" role="status"></output><button id="batch-recover-txt" class="text-button" hidden>이전 결과 전체 TXT 저장…</button><button id="batch-discard-txt" class="text-button" hidden>결과 폐기…</button></div>
  <section id="batch-config" class="batch-config"><aside class="batch-groups"><strong>장비 그룹</strong><div id="batch-group-list"></div><div class="batch-group-actions"><button id="batch-add" class="secondary-button small">+ 새 그룹</button><button id="batch-remove" class="secondary-button small">삭제</button></div><label>동시 접속 수<input id="batch-concurrency" type="number" min="1" max="32" value="5"></label></aside>
  <form id="batch-group-form" class="batch-group-form"><div class="batch-template-bar"><label class="batch-template-picker">템플릿<select id="batch-template-select"><option value="">저장된 템플릿 선택…</option></select></label><button type="button" id="batch-template-load" class="secondary-button small" disabled>불러오기</button><button type="button" id="batch-template-update" class="secondary-button small" disabled>저장</button><button type="button" id="batch-template-delete" class="secondary-button small danger-button" disabled>삭제</button><button type="button" id="batch-template-refresh" class="secondary-button small" aria-label="템플릿 목록 새로고침" title="템플릿 목록 새로고침">새로고침</button><span class="batch-template-divider" aria-hidden="true"></span><input id="batch-template-name" maxlength="100" placeholder="새 템플릿 이름" aria-label="새 템플릿 이름"><button type="button" id="batch-template-save" class="secondary-button small">다른 이름으로 저장</button><div id="batch-template-feedback" role="status"></div></div><div class="batch-fields"><label>그룹 이름<input name="name" maxlength="100"></label><label>프로토콜<select name="protocol"><option value="ssh">SSH</option><option value="telnet">Telnet</option></select></label><label>기본 포트<input name="port" type="number" min="1" max="65535"></label>
  <label class="batch-credential">공통 계정<select name="credentialId"><option value="">직접 입력</option></select></label><label>사용자 이름<input name="username" maxlength="256" autocomplete="off" placeholder="접속 계정"></label><label>인증 방식<select name="authType"><option value="password">비밀번호</option><option value="key">개인키 파일</option><option value="agent">SSH 에이전트</option></select></label><label data-batch-key-field>개인키 암호<div class="batch-input-action"><input id="batch-passphrase" name="passphrase" type="password" maxlength="16384" autocomplete="new-password"><button type="button" class="password-toggle-button batch-secret-toggle" data-batch-secret="passphrase" aria-controls="batch-passphrase" aria-label="개인키 암호 보기" aria-pressed="false"></button></div></label><label class="batch-wide" data-batch-key-field>개인키 파일<div class="batch-key"><input name="privateKeyPath" readonly><button type="button" id="batch-key" class="secondary-button small">선택…</button></div></label><p id="batch-auth-hint" role="status" class="field-hint batch-auth-hint"></p><button type="button" id="batch-account-refresh" class="secondary-button small" hidden>공통 계정 다시 불러오기</button></div>
  <div class="batch-editors"><label><div class="batch-editor-header"><span>장비 IP 목록</span><button type="button" id="batch-import" class="text-button">TXT / CSV 불러오기…</button></div><textarea name="targets" spellcheck="false" maxlength="524288" placeholder="한 줄에 IP 주소 하나씩 입력&#10;포트 지정 시 IPv4:포트 또는 [IPv6]:포트"></textarea></label><label><div class="batch-editor-header"><span>그룹 명령어</span></div><textarea name="commands" spellcheck="false" maxlength="65536" placeholder="한 줄에 명령어 하나씩 입력"></textarea></label></div>
  <details class="batch-options"><summary>실행 설정</summary><div class="batch-fields"><label>연결 제한 시간 (ms)<input name="connectTimeoutMs" type="number" min="1000" max="300000"></label><label>응답 제한 시간 (ms)<input name="timeoutMs" type="number" min="1000" max="300000"></label><label>출력 완료 대기 (ms)<input name="quietMs" type="number" min="100" max="10000"></label><label class="batch-wide">완료 문구 (선택)<input name="prompt" maxlength="200" placeholder="비워 두면 자동 확인"></label><label class="check-label"><input name="pager" type="checkbox">페이지 넘김 자동 처리</label><label class="batch-wide">페이지 출력 해제<select name="pagingMode"><option value="none">사용 안 함 (입력 없음)</option><option value="cisco">Cisco (terminal length 0)</option><option value="huawei">Huawei (screen-length 0 temporary)</option></select></label><label class="check-label batch-enable-toggle"><input name="useEnable" type="checkbox">관리자 모드 전환 (enable)</label><input name="enableCommand" type="hidden" value=""></div></details>
  </form><div id="batch-plan" class="batch-plan" tabindex="-1" role="region" aria-label="실행 계획" hidden></div></section>
  <section id="batch-results" class="batch-results" hidden><div class="batch-search"><input id="batch-search" maxlength="256" placeholder="IP · 그룹 · 명령어 · 전체 수신 결과 검색" aria-label="일괄 실행 결과 검색"><label class="check-label"><input id="batch-case" type="checkbox">대소문자</label><select id="batch-status" aria-label="결과 상태"><option value="">모든 상태</option>${Object.entries(STATUS).map(([value,text])=>`<option value="${value}">${text}</option>`).join('')}</select><select id="batch-filter-group" aria-label="결과 그룹"><option value="">모든 그룹</option></select></div>
  <div class="batch-result-panes"><div id="batch-result-table-wrap" class="batch-result-table" tabindex="0" role="listbox" aria-label="장비 결과 목록 (↑/↓로 이동)"><table><thead><tr><th>그룹 / 장비</th><th>상태</th><th>명령</th></tr></thead><tbody id="batch-rows" role="presentation"></tbody></table><p id="batch-no-results" class="field-hint">실행 결과가 없습니다.</p></div><div class="batch-preview"><div class="batch-preview-heading"><strong id="batch-device-title">장비를 선택하면 수신 결과가 표시됩니다.</strong><span class="flex-spacer"></span><button id="batch-connection" class="text-button" aria-controls="batch-device-meta" aria-expanded="false" hidden>연결 상세</button><button id="batch-copy" class="text-button">표시 부분 복사</button></div><div id="batch-device-error" class="batch-device-error"></div><div id="batch-device-meta" class="batch-device-meta" hidden></div><div class="batch-find"><span id="batch-hit-count"></span><button id="batch-hit-prev" class="text-button">↑ 이전</button><button id="batch-hit-next" class="text-button">↓ 다음</button><select id="batch-command-jump" aria-label="명령별 결과 위치"><option value="">명령별 이동</option></select></div><pre id="batch-output" tabindex="0"></pre><div class="batch-output-pages"><button id="batch-output-first" class="text-button" disabled>처음</button><button id="batch-output-prev" class="text-button" disabled>이전</button><span class="batch-output-position" aria-live="polite"><span id="batch-output-page"></span><span id="batch-output-range"></span></span><button id="batch-output-next" class="text-button" disabled>다음</button><button id="batch-output-last" class="text-button" disabled>끝</button></div></div></div>
  <div class="batch-auto-row"><output id="batch-auto" role="status"></output><button class="text-button" id="batch-open-results" hidden>저장 폴더 열기</button></div><div class="batch-result-pages"><button id="batch-page-prev" class="text-button">이전 장비</button><output id="batch-result-count">0개</output><button id="batch-page-next" class="text-button">다음 장비</button><output id="batch-job-identity" class="batch-job-identity"></output><span class="flex-spacer"></span><label class="check-label"><input id="batch-export-filter" type="checkbox">검색·필터 결과만 저장</label><output id="batch-export-feedback" role="status"></output><button id="batch-export-txt" class="secondary-button small">TXT 저장…</button><button id="batch-export-xlsx" class="secondary-button small">Excel 저장…</button></div></section>
  <div class="batch-footer"><button id="batch-stop" class="secondary-button small danger-button" disabled>작업 취소</button><button id="batch-preview-plan" class="secondary-button small">실행 계획 확인</button><output id="batch-error" role="alert"></output><span class="flex-spacer"></span><button id="batch-hide" class="secondary-button small">닫기</button><button id="batch-run" class="primary-button small" disabled>전체 실행</button></div></div>`;
  document.body.append(dialog);const form=$('batch-group-form');let groups=[group(1)],selected=0,token=null,needsPassword=false,summary=null,offset=0,rowId=null,detailOffset=0,detail=null,hits=[],hit=-1,revision=0,timer=null,poll=null,refreshing=false,refreshQueued=false,rowsKey='',listKey='',lastLocked,detailRequest=0,previewRevision=0,starting=false,summaryRequest=0,eventRevision=0,dialogRevision=0,formRevision=0,importRequest=0,keyRequest=0,optionsJob=undefined,knownGroups=new Set(),credentialAuthTypes=new Map(),lastProtocol='ssh',exporting=false;
  const passwordDialog=node('dialog','modal compact-modal');passwordDialog.id='batch-password-dialog';passwordDialog.setAttribute('aria-labelledby','batch-password-title');passwordDialog.setAttribute('aria-describedby','batch-password-hint');passwordDialog.innerHTML='<form method="dialog"><div class="modal-header"><h2 id="batch-password-title">일괄 실행 비밀번호</h2><button type="button" id="batch-password-close" class="icon-button" aria-label="닫기">×</button></div><div class="modal-body"><label>이번 실행 비밀번호<div class="input-password-wrapper"><input id="batch-run-password" name="runPassword" type="password" maxlength="16384" autocomplete="new-password" placeholder="비밀번호 입력"><button type="button" id="batch-run-password-toggle" class="password-toggle-button" aria-controls="batch-run-password" aria-label="이번 실행 비밀번호 보기" aria-pressed="false"></button></div></label><p id="batch-password-hint" class="field-hint">이번 실행에만 사용하며 저장되지 않습니다. 다시 실행할 때 입력하세요. 개인키·SSH 에이전트 그룹에는 사용하지 않습니다.</p><p class="field-hint">취소하면 작업을 시작하지 않습니다.</p></div><div class="modal-footer"><button type="button" id="batch-password-cancel" class="secondary-button">취소</button><button type="submit" id="batch-password-confirm" value="confirm" class="primary-button">실행</button></div></form>';document.body.append(passwordDialog);
  const runPasswordField=passwordDialog.querySelector('#batch-run-password'),runPasswordToggle=passwordDialog.querySelector('#batch-run-password-toggle');
  const concealRunPassword=()=>applyPasswordVisibility(runPasswordField,runPasswordToggle,false,'이번 실행 비밀번호');
  concealRunPassword();
  runPasswordToggle.addEventListener('click',()=>applyPasswordVisibility(runPasswordField,runPasswordToggle,runPasswordField.type==='password','이번 실행 비밀번호'));
  for(const id of ['batch-password-cancel','batch-password-close'])passwordDialog.querySelector(`#${id}`).addEventListener('click',()=>passwordDialog.close());
  function requestRunPassword(){return new Promise(resolve=>{runPasswordField.value='';concealRunPassword();passwordDialog.returnValue='';passwordDialog.addEventListener('close',()=>{const value=passwordDialog.returnValue==='confirm'?runPasswordField.value:null;runPasswordField.value='';concealRunPassword();resolve(value);},{once:true});passwordDialog.showModal();runPasswordField.focus();});}
  const fail=e=>{$('batch-error').textContent=String(e?.message||e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');};
  const DETAIL_PAGE=128*1024;
  let detailPages=[],detailQueryKey='',scrollLoading=null,programScroll=null,closeCleaned=true;
  function rememberOutputScroll(){const target=$('batch-output');programScroll={top:target.scrollTop,left:target.scrollLeft};}
  const secretToggles=new Map(),secretTitle=t=>t.replace(/\s(?:보기|숨기기)$/,'');
  function concealSecret(field){const entry=secretToggles.get(field);if(entry)applyPasswordVisibility(field,entry.toggle,false,entry.title);}
  function concealSecrets(){for(const field of secretToggles.keys())concealSecret(field);}
  for(const toggle of form.querySelectorAll('[data-batch-secret]')){const field=form.elements.namedItem(toggle.dataset.batchSecret);if(!field)continue;const title=secretTitle(toggle.getAttribute('aria-label')||'');secretToggles.set(field,{toggle,title});applyPasswordVisibility(field,toggle,false,title);toggle.addEventListener('click',()=>{if(field.disabled)return;applyPasswordVisibility(field,toggle,field.type==='password',title);});}
  const action=(id,fn)=>$(id).addEventListener('click',()=>Promise.resolve().then(fn).catch(fail));
  function saveGroup(){const g=groups[selected];if(!g)return;for(const name of FIELDS){const field=form.elements.namedItem(name);if(!field)continue;g[name]=field.type==='checkbox'?field.checked:field.type==='number'?Number(field.value):field.value;}
    clearUnusedAuth(g);
    // The checkbox is the only privilege switch the operator sees; the command
    // it implies is derived so the two can never disagree. A legacy custom
    // command (from an older template) is kept instead of being downgraded.
    g.enableCommand=g.useEnable?(g.enableCommand||ENABLE_COMMAND):'';form.elements.enableCommand.value=g.enableCommand;}
  function nextGroupName(){const used=new Set(groups.map(g=>g.name.trim()));let index=groups.length+1;while(used.has(`그룹 ${index}`))index++;return `그룹 ${index}`;}
  function list(){const key=JSON.stringify([selected,!!summary?.active,starting,groups.map(g=>g.name)]);if(key===listKey)return;listKey=key;const locked=!!summary?.active||starting;const target=$('batch-group-list');target.replaceChildren();groups.forEach((g,index)=>{const button=node('button',index===selected?'selected':'',g.name||`그룹 ${index+1}`);button.type='button';button.disabled=locked;button.addEventListener('click',()=>{saveGroup();clearTimingError();selected=index;renderGroup();});target.append(button);});$('batch-remove').disabled=groups.length<=1||locked;}
  function renderGroup(){const g=groups[selected];if(!g){selected=0;return;}if(g.useEnable===undefined)g.useEnable=!!g.enableCommand;showCredential(g.credentialId);clearUnusedAuth(g);for(const name of FIELDS){const field=form.elements.namedItem(name);if(field.type==='checkbox')field.checked=g[name];else field.value=g[name];}lastProtocol=form.elements.protocol.value;concealSecrets();authentication();list();syncTemplateButtons();}
  // `enable` is a fixed command, so the checkbox alone decides whether a
  // privilege transition runs. Its password is requested only if the device asks.
  function syncEnable(){const field=form.elements.enableCommand,enabled=form.elements.useEnable.checked;if(!enabled)field.value='';else if(!field.value.trim())field.value=ENABLE_COMMAND;return enabled;}
  function authentication(){const locked=!!summary?.active||starting,saved=!!form.elements.credentialId.value,telnet=form.elements.protocol.value==='telnet';for(const name of ['username','authType','passphrase','privateKeyPath'])form.elements[name].disabled=locked||saved||telnet&&['authType','passphrase','privateKeyPath'].includes(name);for(const label of form.querySelectorAll('[data-batch-key-field]'))label.hidden=saved||telnet||form.elements.authType.value!=='key';$('batch-key').disabled=saved||telnet||locked;
    const effectiveAuth=telnet?'telnet':(saved?(credentialAuthTypes.get(form.elements.credentialId.value)||'password'):form.elements.authType.value);
    const authHint=$('batch-auth-hint');
    const unavailable=saved&&!credentialAuthTypes.has(form.elements.credentialId.value);
    $('batch-account-refresh').hidden=accountState!=='error';
    authHint.textContent=accountState==='loading'?'공통 계정 목록을 불러오는 중입니다.':
      accountState==='error'?'공통 계정 목록을 불러오지 못했습니다. 다시 불러오거나 직접 입력을 선택해 주세요.':
      unavailable?'다른 공통 계정이나 직접 입력을 선택해 주세요.':effectiveAuth==='telnet'?'Telnet 로그인 비밀번호는 저장되지 않으며, 전체 실행 시 한 번 입력해 이번 실행에만 사용합니다.':effectiveAuth==='key'?'개인키 파일로 인증합니다. 실행 시 비밀번호 입력창은 열리지 않습니다.':effectiveAuth==='agent'?'SSH 에이전트로 인증합니다. 실행 시 비밀번호 입력창은 열리지 않습니다.':'비밀번호는 저장되지 않으며, 전체 실행 시 한 번 입력해 이번 실행에만 사용합니다.';
    syncEnable();form.elements.useEnable.disabled=locked;
    for(const [field,{toggle}] of secretToggles){const keyField=field.closest('[data-batch-key-field]');const hidden=!!(keyField&&keyField.hidden);toggle.hidden=hidden;toggle.disabled=field.disabled||hidden;if(field.disabled||hidden)concealSecret(field);}}
  // ---- Saved PM checklist templates -------------------------------------
  // A template holds connection shape + the checklist commands, never secrets.
  const TEMPLATE_FIELDS=['commands','pagingMode','protocol','port','credentialId','username','targets','prompt','enableCommand','timeoutMs','connectTimeoutMs','quietMs','pager'];
  const templateSelect=$('batch-template-select');
  const templateBar=form.querySelector('.batch-template-bar');
  let templates=[],templateBusy=false,templateListRequest=0;
  const templateBindings=new WeakMap();
  const templateFingerprint=item=>JSON.stringify(item);
  // CAS token for the snapshot currently shown in the dropdown. Every save and
  // delete sends it back, so an edit made in another window is reported instead
  // of being silently overwritten by this stale view.
  let templateRevision=null;
  const templateFeedback=$('batch-template-feedback');
  let templateLoading=false,templateFailed=false,lastTemplateCommit='';
  // Ignore old history after the operator starts working with templates.
  // The name and picker alone do not change the approved command plan.
  for(const event of ['input','change','click'])templateBar.addEventListener(event,()=>{tabRevision++;},true);
  function restoreTemplateFocus(button,at){
    if(!button||!dialog.open||at!==dialogRevision||resultsVisible())return;
    if(document.activeElement!==document.body&&document.activeElement!==dialog)return;
    const target=button.disabled?(templateSelect.disabled?$('batch-template-refresh'):templateSelect):button;
    if(!target.disabled)target.focus();
  }
  function syncTemplateButtons(){
    const locked=!!summary?.active||starting||templateBusy||templateLoading;
    const chosen=!!templateSelect.value,binding=templateBindings.get(groups[selected]);
    const canUpdate=!!binding&&binding.id===templateSelect.value&&templates.some(item=>item.id===binding.id&&templateFingerprint(item)===binding.snapshot);
    for(const [id,off] of [['load',!chosen],['update',!canUpdate||!templateRevision],['delete',!chosen||!templateRevision],['save',!templateRevision]]){
      $('batch-template-'+id).disabled=locked||templateFailed||off;
    }
    templateSelect.disabled=locked||templateFailed;
    $('batch-template-refresh').disabled=locked;
    templateSelect.setAttribute('aria-busy',String(templateLoading));
  }
  function fillTemplates(selectedId=''){templateSelect.replaceChildren(new Option('저장된 템플릿 선택…',''));for(const item of templates)templateSelect.append(new Option(item.name,item.id));templateSelect.value=templates.some(item=>item.id===selectedId)?selectedId:'';syncTemplateButtons();}
  // The main process returns `{templates, revision}`; a bare array is still
  // accepted so an older/preload-less caller cannot break the dialog.
  // `revision` is kept as the exact token the store issued, including the empty
  // document's `'__empty__'`. It is never coerced to null: sending `undefined`
  // would mean "no compare-and-swap" and let this dialog overwrite a template
  // another window created after it opened (V4 M-01).
  async function loadTemplates(selectedId=templateSelect.value,groupAt=groups[selected],completed=''){
    const request=++templateListRequest,at=dialogRevision,selectionAt=templateSelect.value;
    const current=()=>request===templateListRequest&&dialog.open&&at===dialogRevision;
    templateRevision=null;templateLoading=true;templateFailed=false;lastTemplateCommit=completed;
    templateFeedback.textContent='';syncTemplateButtons();
    try{
      const snapshot=await api.listBatchTemplates();if(!current())return false;
      templates=Array.isArray(snapshot)?snapshot:snapshot?.templates;
      if(!Array.isArray(templates))throw new Error('템플릿 목록이 올바르지 않습니다.');
      templateRevision=typeof snapshot.revision==='string'?snapshot.revision:null;
      for(const g of groups){
        const binding=templateBindings.get(g);
        if(binding&&!templates.some(item=>item.id===binding.id&&templateFingerprint(item)===binding.snapshot))templateBindings.delete(g);
      }
      lastTemplateCommit='';
      fillTemplates(templateSelect.value===selectionAt&&groups[selected]===groupAt?selectedId:templateSelect.value);
      return true;
    }catch{
      if(!current())return false;
      templateRevision=null;templateFailed=true;
      templateFeedback.textContent=completed+'템플릿 목록을 불러오지 못했습니다. 목록을 새로고침해 주세요.';
      return false;
    }finally{
      if(current()){templateLoading=false;syncTemplateButtons();}
    }
  }
  action('batch-template-refresh',async()=>{
    const button=document.activeElement,at=dialogRevision;
    await loadTemplates(templateSelect.value,groups[selected],lastTemplateCommit);
    if(button===$('batch-template-refresh'))restoreTemplateFocus(button,at);
  });
  // A save/delete needs a proven snapshot. Without one (an older preload that
  // returned a bare array) the request is refused instead of being sent with no
  // CAS token, because an unconditional write is exactly the lost update the
  // token exists to prevent.
  function requireRevision(){if(typeof templateRevision!=='string'||!templateRevision)throw new Error('템플릿 목록을 불러온 뒤 다시 시도해 주세요.');return templateRevision;}
  // A rejected compare-and-swap is recoverable: reload the current list and tell
  // the operator to review the refreshed entries before saving again.
  async function templateConflict(error,at){const message=String(error?.message||error);if(!/ERR_TEMPLATE_CHANGED|다른 창에서 변경/.test(message))return false;if(dialog.open&&dialogRevision===at){templateRevision=null;await loadTemplates().catch(()=>{});if(dialog.open&&dialogRevision===at)fail(new Error('템플릿이 다른 창에서 변경되었습니다. 최신 목록을 확인하고 필요한 템플릿을 다시 불러와 주세요.'));}return true;}
  function templateFromName(name){const key=String(name||'').trim();return key?templates.find(item=>item.name===key):undefined;}
  function applyTemplate(item){const g=groups[selected];if(!g)return;for(const name of TEMPLATE_FIELDS)g[name]=name==='port'?Number(item.port):item[name];
    // Templates written before the checkbox only carry `enableCommand`.
    g.useEnable=!!item.enableCommand;
    // A template describes another target/account. Keeping the previously typed
    // passphrase or key path would submit a secret
    // that belongs to the old device, and could silently keep key/agent auth
    // while the form shows the template's account. Drop them and fall back to
    // an explicit, visible authentication choice.
    g.passphrase='';
    // Template switching must drop the previous device's authentication choice
    // even when the template references a shared account: otherwise flipping the
    // credential dropdown back to '직접 입력' resurrects the old key/agent state.
    g.authType='password';g.privateKeyPath='';g.agentPath='';
    templateBindings.set(g,{id:item.id,name:item.name,snapshot:templateFingerprint(item)});renderGroup();invalidate();}
  function clearTimingError(){const old=$('batch-timing-error');if(!old)return;const field=form.elements.namedItem('quietMs');field.removeAttribute('aria-describedby');old.remove();}
  // The service also checks the token on start. Expire the matching UI while
  // idle so an operator never types a password for an unusable plan.
  let previewBusy=false,expiresAt=null,expiryTimer=null;
  function discardApproval(){
    token=null;needsPassword=false;
    expiresAt=null;clearTimeout(expiryTimer);expiryTimer=null;
    const plan=$('batch-plan');plan.hidden=true;plan.replaceChildren();
    $('batch-run').disabled=true;
  }
  function invalidate(){
    clearTimingError();$('batch-error').textContent='';
    const at=++previewRevision;formRevision++;previewBusy=false;
    discardApproval();syncApprovalButtons();
    api.clearBatchPreview().catch(error=>{if(dialog.open&&at===previewRevision)fail(error);});
  }
  function checkApprovalTime(){
    if(expiresAt===null||Date.now()<expiresAt)return true;
    if(passwordDialog.open){runPasswordField.value='';concealRunPassword();passwordDialog.close('expired');}
    const retrying=!!retryJobId;
    if(retrying)cancelRetry();else invalidate();
    fail('실행 계획이 만료됐습니다. 대상을 다시 확인해 주세요.');
    if(!starting)$(retrying?'batch-failed':'batch-preview-plan').focus();
    return false;
  }
  function scheduleExpiry(plan){
    clearTimeout(expiryTimer);
    if(!Number.isFinite(plan.expires)){expiresAt=null;return true;}
    expiresAt=plan.expires;
    function expire(){
      if(!checkApprovalTime())return false;
      expiryTimer=setTimeout(expire,Math.max(1,expiresAt-Date.now()));return true;
    }
    return expire();
  }
  function syncApprovalButtons(){
    const locked=!!summary?.active||starting,button=$('batch-preview-plan');
    button.disabled=locked||previewBusy;
    button.textContent=previewBusy?'확인 중…':'실행 계획 확인';
    button.setAttribute('aria-busy',String(previewBusy));
    $('batch-run').disabled=locked||previewBusy||!token||!!summary?.recoveryFull||resultsVisible()||$('batch-plan').hidden;
  }
  function checkTiming(){
    for(let index=0;index<groups.length;index++){
      const g=groups[index], timeout=g.timeoutMs, quiet=g.quietMs, login=g.connectTimeoutMs;
      // Leave primitive/range errors to the existing plan validation.
      if(!Number.isInteger(timeout)||timeout<1000||timeout>300000||!Number.isInteger(quiet)||quiet<100||quiet>10000||!Number.isInteger(login)||login<1000||login>300000)continue;
      const completion=g.completion??(typeof g.prompt==='string'&&g.prompt.trim()?'prompt':'quiet');
      const problem=batchTimingError({responseTimeoutMs:timeout,timeoutMs:timeout,quietMs:quiet,loginTimeoutMs:login,completion});
      if(!problem)continue;
      const milliseconds=value=>`${value.toLocaleString('ko-KR')}ms`;
      const messages={
        'quiet-timeout':`응답 제한 시간(${milliseconds(timeout)}) 이하로 입력하세요.`,
        'quiet-prompt':`완료 문구 사용 시 응답 제한 시간(${milliseconds(timeout)})보다 작게 입력하세요.`,
        'quiet-login':`연결 제한 시간(${milliseconds(login)})보다 작게 입력하세요.`,
      };
      selected=index;renderGroup();clearTimingError();form.querySelector('.batch-options').open=true;
      const field=form.elements.namedItem('quietMs'),notice=node('span','form-error',messages[problem]||'시간 설정을 확인해 주세요.');
      notice.id='batch-timing-error';notice.setAttribute('role','alert');field.after(notice);field.setAttribute('aria-describedby',notice.id);
      field.scrollIntoView({block:'center'});field.focus({preventScroll:true});return false;
    }
    return true;
  }
  function fileResultCurrent(at,groupAt,editAt,request,kind){return dialog.open&&dialogRevision===at&&!starting&&!summary?.active&&groups[selected]===groupAt&&formRevision===editAt&&(kind==='import'?importRequest:keyRequest)===request;}
  const resultsVisible=()=>dialog.open&&!$('batch-results').hidden;
  function tab(result){tabRevision++;$('batch-config').hidden=result;$('batch-results').hidden=!result;$('batch-config-tab').setAttribute('aria-pressed',String(!result));$('batch-results-tab').setAttribute('aria-pressed',String(result));if(result)concealSecrets();update();if(result)refresh().catch(fail);}
  let openErrorJob=null;
  function update(){const running=!!summary?.active,locked=running||starting;$('batch-stop').disabled=!running;syncApprovalButtons();$('batch-import').disabled=locked;if(lastLocked!==locked){lastLocked=locked;$('batch-add').disabled=locked;for(const field of form.elements)field.disabled=locked;authentication();$('batch-concurrency').disabled=locked;}list();for(const format of ['txt','xlsx'])$(`batch-export-${format}`).disabled=!summary||locked||exporting;syncTemplateButtons();
    if(summary){const c=summary.counts;const done=(c.success||0)+(c.error||0)+(c.cancelled||0);$('batch-progress').textContent=`${starting&&!running?'시작 중':running?'진행':'종료'} ${done}/${summary.total} · 완료 ${c.success||0} · 실패 ${c.error||0} · 취소 ${c.cancelled||0}`;}
    // Which job is on screen, so a new run is visibly a new run: the table looks
    // the same before and after a re-run when the filters happen to hide the new
    // rows, and the old failure summary used to be indistinguishable from a run
    // that never started.
    $('batch-job-identity').textContent=jobIdentity();
    updateRecovery();
    const saved=summary?.autoSave,notice=$('batch-auto'),open=$('batch-open-results');
    const openFailed=!!summary&&openErrorJob===summary.id;
    open.hidden=saved?.status!=='saved';
    notice.title=saved?.path||saved?.directory||'';
    open.title=notice.title;
    notice.classList.toggle('error',saved?.status==='failed'||openFailed);
    notice.textContent=!summary?'':!saved?'결과 자동 저장 꺼짐 · 설정 → 로그 저장에서 켤 수 있습니다.':
      openFailed?'TXT는 저장했지만 폴더를 열지 못했습니다.':
      saved.status==='saved'?'전체 결과를 TXT로 저장했습니다.':
      saved.status==='failed'?'자동 저장에 실패했습니다. 전체를 저장하려면 ‘검색·필터 결과만 저장’을 해제한 뒤 TXT 저장을 누르세요.':
      running?'종료 시 전체 결과를 TXT로 저장합니다.':'전체 결과를 TXT로 저장 중입니다.';
    // A finished job with failures offers the correction path explicitly. The
    // secrets are cleared when a job starts, so a re-run needs them re-entered on
    // the settings tab before a new plan can be reviewed.
    const failed=!!summary&&!running&&!starting&&((summary.counts?.error||0)+(summary.counts?.cancelled||0))>0;
    // A retry approval must not become a normal run token while the queue is
    // full. Resolve a pending save before entering the retry flow.
    $('batch-failed').disabled=!!summary?.recoveryFull;
    $('batch-failed').hidden=!failed||!summary.counts.error||!resultsVisible();
    $('batch-failed').textContent='실패 장비만 재실행 · '+(summary?.counts.error||0)+'대';
    $('batch-retry').hidden=!failed;$('batch-retry').disabled=running||starting;
    if(running&&resultsVisible()){if(!poll)poll=setInterval(()=>refresh(true).catch(fail),800);}else{clearInterval(poll);poll=null;}}
  // The job identity line: local start time + the leading part of the job id, so
  // two runs of the same group are distinguishable without exposing anything
  // about the targets or credentials.
  function jobIdentity(){if(!summary)return '';const time=summary.startedAt?new Date(summary.startedAt):null;const stamp=time&&!Number.isNaN(time.getTime())?time.toLocaleTimeString('ko-KR',{hour12:false}):'';const id=String(summary.id||'').slice(0,8);return `${summary.active?'실행 중':'마지막 실행'} ${stamp}${id?' · '+id:''}`;}
  function filters(){return {jobId:summary?.id,query:$('batch-search').value,caseSensitive:$('batch-case').checked,status:$('batch-status').value,group:$('batch-filter-group').value};}
  // True when the current filters would hide rows. The empty table is then a
  // filter result, not evidence that the run produced nothing.
  function filtered(){return !!($('batch-search').value.trim()||$('batch-status').value||$('batch-filter-group').value);}
  // Group names are trimmed by the backend, so option values must be trimmed too.
  // Results can also outlive the local drafts (dialog reopened after a reload),
  // so sync missing groups from the rows we already fetched.
  // `summary.groups` is a plain string array in the DTO; older callers/tests may
  // still pass `{name}` objects, so accept both shapes here instead of silently
  // producing an empty option (which dropped every group past page one).
  const groupName=g=>typeof g==='string'?g:(g&&typeof g.name==='string'?g.name:'');
  function groupOptions(names,jobId){const select=$('batch-filter-group');if(jobId!==optionsJob){optionsJob=jobId;knownGroups=new Set();select.replaceChildren(new Option('모든 그룹',''));select.dataset.optionsKey='';}for(const name of names){const label=String(name??'').trim();if(label)knownGroups.add(label);}const ordered=[...knownGroups];if(!ordered.length)return;const key=JSON.stringify([ordered,select.value]);if(select.dataset.optionsKey===key)return;const value=select.value;select.replaceChildren(new Option('모든 그룹',''));for(const label of ordered)select.append(new Option(label,label));select.value=ordered.includes(value)?value:'';select.dataset.optionsKey=JSON.stringify([ordered,select.value]);}
  function resetJobView(){
    revision++;detailRequest++;rowId=null;detail=null;detailQueryKey='';offset=0;detailOffset=0;rowsKey='';
    $('batch-rows').replaceChildren();syncActiveDescendant();paint();
    $('batch-device-title').textContent='장비별 실행 결과';
    $('batch-device-error').textContent='';connectionDetails('');
    $('batch-no-results').hidden=false;$('batch-no-results').textContent='새 작업 결과를 불러오는 중…';
    $('batch-result-count').textContent='0개';$('batch-page-prev').disabled=true;$('batch-page-next').disabled=true;
    $('batch-export-feedback').textContent='';$('batch-recovery-feedback').textContent='';
  }
  async function refresh(fromPoll=false){if(!summary||!resultsVisible())return;if(refreshing){refreshQueued=true;return;}refreshing=true;refreshQueued=false;const version=revision,jobId=summary.id;try{const result=await api.batchRows({...filters(),offset,limit:100});if(version!==revision||jobId!==summary?.id||!resultsVisible())return;
    const lastPage=Math.max(0,Math.floor((result.total-1)/100)*100);if(offset>lastPage){offset=lastPage;rowId=null;detail=null;detailQueryKey='';detailOffset=0;revision++;return;}
    groupOptions([...(summary?.groups||[]).map(groupName),...result.rows.map(row=>row.group)],jobId);
    if(!result.rows.some(row=>row.id===rowId)){rowId=result.rows[0]?.id??null;detail=null;detailQueryKey='';detailOffset=0;detailRequest++;paint();}
    const key=JSON.stringify([rowId,result.rows.map(row=>[row.id,row.host,row.port,row.group,row.protocol,row.status,row.statusText,row.commandIndex,row.commandCount])]);const target=$('batch-rows');if(key!==rowsKey){rowsKey=key;target.replaceChildren();for(const row of result.rows){const selectedRow=row.id===rowId;const tr=node('tr',selectedRow?'selected':'');tr.dataset.rowId=row.id;tr.batchRowId=row.id;tr.id=rowElementId(row.id);
      // The wrapper owns the accessible selection state (`role=listbox` +
      // `aria-activedescendant`), so every row must expose `role=option` and its
      // own selected state; a visual class alone told assistive technology
      // nothing about which device was active.
      tr.setAttribute('role','option');tr.setAttribute('aria-selected',selectedRow?'true':'false');const name=node('td');const button=node('button','batch-device',row.host+':'+row.port);button.type='button';button.tabIndex=-1;name.append(button,node('small','',row.group+(row.protocol?' · '+String(row.protocol).toUpperCase():'')));tr.append(name,node('td',`batch-state-${row.status}`,row.statusText),node('td','',`${row.commandIndex}/${row.commandCount}`));target.append(tr);}}
    syncActiveDescendant();
    $('batch-no-results').hidden=!!result.total;$('batch-no-results').textContent=summary.active?'검색 조건에 맞는 장비가 없습니다.':filtered()?'현재 검색·상태·그룹 필터에 맞는 장비가 없습니다. 필터를 초기화하면 이번 작업의 결과를 확인할 수 있습니다.':'검색 조건에 맞는 결과가 없습니다.';$('batch-result-count').textContent=`${result.total?offset+1:0}–${Math.min(offset+100,result.total)} / ${result.total}개`;$('batch-page-prev').disabled=!offset;$('batch-page-next').disabled=offset+100>=result.total;
    const activeRow=result.rows.find(row=>row.id===rowId)||null;
    const currentQueryKey=`${$('batch-search').value}\0${$('batch-case').checked}`;
    const terminalRowUnchanged=fromPoll&&activeRow&&detail&&detail.id===rowId&&activeRow.finishedAt&&detail.finishedAt===activeRow.finishedAt&&(activeRow.status==='success'||activeRow.status==='error'||activeRow.status==='cancelled')&&detail.status===activeRow.status&&detail.statusText===activeRow.statusText&&detail.message===activeRow.message&&detail.commandIndex===activeRow.commandIndex&&detail.commandCount===activeRow.commandCount&&detailQueryKey===currentQueryKey;
    if(rowId!==null){if(!terminalRowUnchanged)await loadDetail();}else{detail=null;detailQueryKey='';paint();$('batch-device-title').textContent='검색 조건에 맞는 장비가 없습니다.';connectionDetails('');$('batch-device-error').textContent='';$('batch-output-range').textContent='';$('batch-command-jump').replaceChildren(new Option('명령별 이동',''));}
  }finally{refreshing=false;if(resultsVisible()&&(refreshQueued||version!==revision))queueMicrotask(()=>refresh().catch(fail));}}
  function resetOutputPages(){$('batch-output-page').textContent='';$('batch-output-range').textContent='';for(const id of ['first','prev','next','last'])$(`batch-output-${id}`).disabled=true;}
  function paint(term=$('batch-search').value){const target=$('batch-output');target.replaceChildren();rememberOutputScroll();hits=[];hit=-1;$('batch-copy').disabled=!detail;if(!detail){detailPages=[];resetOutputPages();$('batch-command-jump').replaceChildren(new Option('명령별 이동',''));$('batch-command-jump').disabled=true;$('batch-hit-count').textContent='';$('batch-hit-prev').disabled=true;$('batch-hit-next').disabled=true;return;}const text=String(detail.output??''),query=String(term??'');
    // Highlight with the same fold mapping the backend lists/positions matches
    // with, so a query that matches a row is also highlighted here even when
    // locale lower-casing changes length (İ -> i̇).
    const ranges=foldRanges(text,query,{caseSensitive:$('batch-case').checked,limit:2000});let cursor=0;
    const fragment=document.createDocumentFragment();
    for(const [start,end] of ranges){if(start<cursor)continue;if(start>cursor)fragment.append(document.createTextNode(text.slice(cursor,start)));const mark=node('mark','',text.slice(start,end));hits.push(mark);fragment.append(mark);cursor=Math.max(cursor,end);}
    if(cursor<text.length)fragment.append(document.createTextNode(text.slice(cursor)));
    target.append(fragment);$('batch-hit-count').textContent=query?`${hits.length}${ranges.length===2000?'+':''}건 · 현재 부분`:'';$('batch-hit-prev').disabled=!hits.length;$('batch-hit-next').disabled=!hits.length;
  }
  function outputPosition(target,offset){const walker=document.createTreeWalker(target,NodeFilter.SHOW_TEXT);let n,left=offset;while((n=walker.nextNode())){if(left<=n.data.length){const range=document.createRange();range.setStart(n,left);range.collapse(true);const rect=range.getBoundingClientRect();return {top:rect.top,left:rect.left};}left-=n.data.length;}return null;}
  function connectionDetails(text,id){
    const meta=$('batch-device-meta'),button=$('batch-connection');
    if(!text||meta.dataset.row!==String(id)){
      meta.hidden=true;button.setAttribute('aria-expanded','false');
    }
    button.hidden=!text;meta.dataset.row=String(id);meta.textContent=text;
  }
  async function loadDetail(allowRewind=true,mode='refresh'){if(!summary||rowId===null||!resultsVisible())return;const id=rowId,version=revision,jobId=summary.id,request=++detailRequest;
    // Paging can overshoot a shorter result (live rows shrink as output is
    // scrubbed or the total changes); rewind to the last page instead of
    // rendering an inverted or empty byte range.
    const ceiling=detail&&detail.id===id?Number(detail.totalChars)||0:0;
    if(ceiling>0&&detailOffset>=ceiling)detailOffset=Math.max(0,(Math.ceil(ceiling/DETAIL_PAGE)-1)*DETAIL_PAGE);
    const current=()=>id===rowId&&version===revision&&jobId===summary?.id&&request===detailRequest&&resultsVisible();
    try {
    const oldPages=detail&&detail.id===id?detailPages:[],query=$('batch-search').value,caseSensitive=$('batch-case').checked;
    const get=offset=>api.batchDetail({jobId,rowId:id,offset,find:false,query,caseSensitive});let pages,result;
    if(mode==='refresh'&&oldPages.length&&oldPages.some(p=>p.requestedOffset===detailOffset)){
      pages=await Promise.all(oldPages.map(p=>get(p.requestedOffset)));if(!current())return;result=pages.find(p=>p.requestedOffset===detailOffset)||pages[0];
    }else if((mode==='prev'||mode==='next')&&oldPages.length){
      const anchor=mode==='prev'?oldPages[0].requestedOffset-DETAIL_PAGE:oldPages.at(-1).requestedOffset+DETAIL_PAGE;if(anchor<0||anchor>=ceiling)return;
      const offsets=(mode==='prev'?[anchor,...oldPages.map(p=>p.requestedOffset)]:[...oldPages.map(p=>p.requestedOffset),anchor]).slice(mode==='prev'?0:-3,mode==='prev'?3:undefined);
      pages=await Promise.all(offsets.map(get));if(!current())return;result=mode==='prev'?pages[0]:pages.at(-1);
    }else{result=await api.batchDetail({jobId,rowId:id,offset:detailOffset,find:!detail,query,caseSensitive});if(!current())return;
      // Find returns a context offset, not a page boundary. Align around the
      // actual match so both directions can request adjacent nominal pages.
      if(!detail&&query){const match=foldRanges(String(result.output??''),query,{caseSensitive,limit:1})[0];if(match){const aligned=Math.floor((result.offset+match[0])/DETAIL_PAGE)*DETAIL_PAGE;if(aligned!==result.requestedOffset){result=await get(aligned);if(!current())return;}}}
      pages=[result];}
    const reportedTotal=Math.max(0,Number(result.totalChars)||0),requestedOffset=result.requestedOffset??result.offset;
    if(allowRewind&&reportedTotal>0&&requestedOffset>=reportedTotal){detail=result;detailPages=[];detailOffset=Math.max(0,(Math.ceil(reportedTotal/DETAIL_PAGE)-1)*DETAIL_PAGE);return loadDetail(false,'reset');}
    if(!reportedTotal){result={...result,offset:0,requestedOffset:0,output:''};pages=[result];}
    else if(mode==='refresh'){pages=pages.filter(p=>p.requestedOffset<reportedTotal);if(!pages.length){detail=result;detailPages=[];detailOffset=Math.max(0,(Math.ceil(reportedTotal/DETAIL_PAGE)-1)*DETAIL_PAGE);return loadDetail(false,'reset');}}
    // A live result can change while the individual requests are in flight.
    // Do not combine slices unless their returned boundaries and totals agree.
    if(pages.some((p,i)=>p.totalChars!==result.totalChars||(i&&pages[i-1].offset+String(pages[i-1].output??'').length!==p.offset))){detailPages=[];detailOffset=Math.max(0,Math.floor((Number(requestedOffset)||0)/DETAIL_PAGE)*DETAIL_PAGE);return loadDetail(true,'reset');}
    const target=$('batch-output'),oldLeft=target.scrollLeft,shared=oldPages.find(p=>pages.some(q=>q.requestedOffset===p.requestedOffset));
    const oldIndex=shared?oldPages.indexOf(shared):-1,newIndex=shared?pages.findIndex(p=>p.requestedOffset===shared.requestedOffset):-1;
    const lengthBefore=(list,index)=>index<0?0:list.slice(0,index).reduce((n,p)=>n+String(p.output??'').length,0);
    const before=shared&&mode!=='reset'?outputPosition(target,lengthBefore(oldPages,oldIndex)):null;
    const previous=detail,combined=pages.map(p=>String(p.output??'')).join('');detailPages=pages;detail={...result,offset:pages[0].offset,output:combined};detailQueryKey=`${query}\0${caseSensitive}`;
    detailOffset=reportedTotal?requestedOffset:0;$('batch-device-title').textContent=`${result.group} · ${result.host}:${result.port} · ${result.statusText}`;$('batch-device-error').textContent=String(result.message||'').replace('출력 안정화 조건으로 완료했습니다.','일정 시간 새 출력이 없어 실행을 완료로 처리했습니다.');$('batch-device-error').classList.toggle('error',result.status==='error');
    if(!previous||previous.id!==detail.id||previous.output!==combined||previous.offset!==detail.offset){paint();const after=before===null?null:outputPosition(target,lengthBefore(pages,newIndex));if(after!==null){target.scrollTop+=after.top-before.top;target.scrollLeft+=after.left-before.left;}else{if(mode==='reset'||!previous||previous.id!==detail.id)target.scrollTop=0;target.scrollLeft=oldLeft;}rememberOutputScroll();}
    const total=reportedTotal,size=combined.length,from=total?Math.min(detail.offset,total-1)+1:0,to=Math.min(detail.offset+size,total),count=Math.ceil(total/DETAIL_PAGE),first=total?Math.floor(pages[0].requestedOffset/DETAIL_PAGE)+1:0,last=total?Math.floor(pages.at(-1).requestedOffset/DETAIL_PAGE)+1:0;$('batch-output-page').textContent=count?`${first===last?first:`${first}–${last}`} / ${count}쪽`:'출력 없음';$('batch-output-range').textContent=total?`${from}–${to} / ${total}자`:'';for(const id of ['first','prev'])$(`batch-output-${id}`).disabled=first<=1;for(const id of ['next','last'])$(`batch-output-${id}`).disabled=last>=count;
    const t=result.transport,a=t?.negotiated,times=result.timings||{},parts=[];if(t){if(t.compatibilityFallback)parts.push('구형 호환 자동 적용');parts.push(t.terminalType,t.encoding==='auto'?null:t.encoding,t.enterKey.toUpperCase());if(result.protocol==='ssh'){parts.push(`인증 ${{password:'비밀번호',key:'개인키',publickey:'개인키',agent:'SSH 에이전트'}[t.authType]||t.authType}${t.authenticationKey?' ('+t.authenticationKey+')':''}`);if(a)parts.push(`서버 키 ${a.srvHostKey}`,a.kex,a.cs?.cipher);}}if(times.connectMs!==undefined)parts.push(`접속 ${times.connectMs}ms`);if(times.loginMs!==undefined)parts.push(`입력 준비 ${times.loginMs}ms`);if(summary?.active)parts.push(result.phase||'');connectionDetails(parts.filter(Boolean).join(' · '),id);
    const jump=$('batch-command-jump'),value=jump.value,commands=Array.isArray(result.commands)?result.commands:[];jump.replaceChildren(new Option('명령별 이동',''));jump.disabled=!commands.length;for(const item of commands)jump.append(new Option(`${item.index}. ${item.command}`,String(item.index)));jump.value=commands.some(item=>String(item.index)===value)?value:'';return true;
    } catch(error) { if(!current())return; throw error; }
  }
  // The whole row is the hit target; the host button stays for semantics only.
  // Row ids are derived, not stored: a DOM id must be stable across refreshes so
  // `aria-activedescendant` keeps pointing at the selected device.
  const rowElementId=id=>`batch-row-${String(id).replace(/[^\w-]/g,'_')}`;
  // Keep the listbox's active descendant (and every row's aria-selected) in sync
  // with the visual selection, so a screen reader announces the same device the
  // keyboard moved to.
  function syncActiveDescendant(){const wrap=$('batch-result-table-wrap');const rows=[...$('batch-rows').rows];let active=null;for(const tr of rows){const selected=tr.dataset.rowId===String(rowId);tr.classList.toggle('selected',selected);tr.setAttribute('aria-selected',selected?'true':'false');if(selected)active=tr;}if(active)wrap.setAttribute('aria-activedescendant',active.id);else wrap.removeAttribute('aria-activedescendant');}
  function selectRow(id,focus){if(id===undefined||id===null||!resultsVisible())return;const tr=[...$('batch-rows').rows].find(r=>r.dataset.rowId===String(id));if(tr){for(const r of $('batch-rows').querySelectorAll('tr.selected'))r.classList.remove('selected');tr.classList.add('selected');syncActiveDescendant();tr.scrollIntoView({block:'nearest'});if(focus)$('batch-result-table-wrap').focus({preventScroll:true});}if(id===rowId&&detail)return;revision++;rowId=id;detail=null;detailOffset=0;paint();refresh().catch(fail);}
  const rowIdOf=tr=>'batchRowId' in tr?tr.batchRowId:tr.dataset.rowId;
  $('batch-rows').addEventListener('click',e=>{const tr=e.target.closest?.('tr[data-row-id]');if(!tr||!$('batch-rows').contains(tr))return;selectRow(rowIdOf(tr),true);});
  function stepRow(step){const rows=[...$('batch-rows').rows];if(!rows.length)return;let index=rows.findIndex(r=>r.dataset.rowId===String(rowId));index=index<0?(step>0?0:rows.length-1):Math.max(0,Math.min(rows.length-1,index+step));
    // Move DOM focus into the listbox when it was not there yet, so the new
    // `aria-activedescendant` is actually announced as the selection changes.
    const active=document.activeElement,listLike=!active||active===dialog||active===document.body||active.id==='batch-result-table-wrap'||!!active.closest?.('#batch-rows');
    selectRow(rowIdOf(rows[index]),listLike);}
  dialog.addEventListener('keydown',e=>{if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return;if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.defaultPrevented||!resultsVisible())return;const t=e.target;
    // Leave caret/option movement to text fields, selects and the output pane.
    if(t&&t!==dialog&&(t.closest?.('input,textarea,select,[contenteditable=""],[contenteditable=true],#batch-output')))return;    e.preventDefault();stepRow(e.key==='ArrowUp'?-1:1);});
  function hitMove(step){if(!hits.length)return;hit=(hit+step+hits.length)%hits.length;for(const n of hits)n.classList.remove('current');hits[hit].classList.add('current');hits[hit].scrollIntoView({block:'center'});rememberOutputScroll();$('batch-hit-count').textContent=`${hit+1}/${hits.length}건 · 현재 부분`;}
  // Keep the selected identity visible even when a template or a previous group
  // refers to an account that is no longer available. Never silently dial it
  // with the credentials in the manual controls.
  let accountState='loading',accountRequest=0;
  function showCredential(id){
    const select=form.elements.credentialId;
    select.querySelector('option[data-unavailable]')?.remove();
    if(id&&!credentialAuthTypes.has(id)){
      const option=new Option(accountState==='loading'?'공통 계정 확인 중…':'사용할 수 없는 공통 계정',id);
      option.disabled=true;option.dataset.unavailable='';select.append(option);
    }
    select.value=id||'';
  }
  function validateCredentials(currentOnly=false){
    const index=groups.findIndex((g,i)=>(!currentOnly||selected===i)&&g.credentialId&&!credentialAuthTypes.has(g.credentialId));
    if(index<0)return true;
    if(selected!==index){selected=index;renderGroup();}
    fail(new Error(accountState==='loading'?'공통 계정 목록을 불러오는 중입니다. 잠시 후 다시 시도해 주세요.':'사용할 수 없는 공통 계정입니다. 다른 계정이나 직접 입력을 선택해 주세요.'));
    form.elements.credentialId.focus();return false;
  }
  function clearUnusedAuth(g){
    const fields=form.elements;
    if(g.credentialId)fields.username.value=g.username='';
    if(g.credentialId||g.protocol==='telnet')fields.authType.value=g.authType='password';
    if(g.authType!=='key'){
      fields.privateKeyPath.value=g.privateKeyPath='';fields.passphrase.value=g.passphrase='';
      concealSecret(fields.passphrase);
    }
  }
  async function credentials(at){
    const request=++accountRequest;
    const select=form.elements.credentialId,authMap={password:'비밀번호',key:'개인키 파일',agent:'SSH 에이전트'};
    const current=()=>dialog.open&&dialogRevision===at&&accountRequest===request;
    accountState='loading';credentialAuthTypes.clear();
    select.replaceChildren(new Option('직접 입력',''));
    showCredential(groups[selected].credentialId);authentication();
    try{
      const rows=await api.listCredentials();if(!current())return;
      for(const item of rows){
        credentialAuthTypes.set(item.id,item.authType||'password');
        const label=authMap[item.authType]||item.authType||'비밀번호';
        select.append(new Option(item.name+' · '+(item.username||'계정명 없음')+' ('+label+')',item.id));
      }
      accountState='ready';
    }catch{
      if(!current())return;
      accountState='error';
    }
    showCredential(groups[selected].credentialId);authentication();
  }
  action('batch-account-refresh',()=>credentials(dialogRevision));
  form.addEventListener('submit',e=>e.preventDefault());form.addEventListener('input',e=>{if(templateBar.contains(e.target))return;saveGroup();invalidate();if(document.activeElement===form.elements.name)list();});form.addEventListener('change',e=>{if(templateBar.contains(e.target))return;if(e.target===form.elements.useEnable){saveGroup();authentication();invalidate();return;}if(e.target===form.elements.protocol){const previous=lastProtocol==='telnet'?23:22,next=e.target.value==='telnet'?23:22;const port=form.elements.port.value.trim();if(!port||Number(port)===previous)form.elements.port.value=String(next);lastProtocol=e.target.value;saveGroup();}authentication();invalidate();});$('batch-concurrency').addEventListener('input',invalidate);
  action('batch-add',()=>{saveGroup();if(groups.length>=100)throw new Error('그룹은 최대 100개까지 추가할 수 있습니다.');groups.push({...group(groups.length+1),name:nextGroupName()});selected=groups.length-1;renderGroup();invalidate();});action('batch-remove',()=>{if(groups.length<=1)return;saveGroup();groups.splice(selected,1);selected=Math.max(0,Math.min(selected,groups.length-1));renderGroup();invalidate();});
  action('batch-key',async()=>{if(starting)return;const at=dialogRevision,edit=formRevision,request=++keyRequest,groupAt=groups[selected];try{const file=await api.chooseKey();if(file&&fileResultCurrent(at,groupAt,edit,request,'key')){form.elements.privateKeyPath.value=file;saveGroup();invalidate();}}catch(e){if(fileResultCurrent(at,groupAt,edit,request,'key'))fail(e);}});action('batch-import',async()=>{if(starting)return;const at=dialogRevision,edit=formRevision,request=++importRequest,groupAt=groups[selected];try{const text=await api.importBatchTargets();if(text!==null&&fileResultCurrent(at,groupAt,edit,request,'import')){form.elements.targets.value=text;saveGroup();invalidate();}}catch(e){if(fileResultCurrent(at,groupAt,edit,request,'import'))fail(e);}});
  function showPlan(plan){
    const container=$('batch-plan');
    const heading=node('div','batch-plan-heading'),edit=node('button','secondary-button small','설정 수정');
    edit.id='batch-edit-plan';edit.type='button';
    edit.onclick=()=>{
      if(starting)return;
      invalidate();$('batch-config').scrollTop=0;form.elements.name.focus({preventScroll:true});
    };
    heading.append(node('strong','',
      plan.deviceCount+'개 장비 · '+plan.commandCount+'회 명령 전송 · 동시 접속 한도 '+plan.concurrency+'개'),edit);
    container.replaceChildren(heading);
    for(const g of plan.groups){
      const section=node('section','batch-plan-group');
      section.append(node('strong','',[g.name,g.protocol.toUpperCase(),g.username||'로그인 없음',g.deviceCount+'대'].join(' · ')));
      if(g.protocol==='ssh')section.append(node('p','field-hint',g.sshCompatibility==='auto'?
        '구형 알고리즘 포함 협상 → 불일치 시 추가 호환 재시도 1회':g.sshCompatibility==='legacy'?'구형 SSH 호환 적용':'표준 SSH'));
      const targets=node('details');targets.open=g.targets.length<=5;
      targets.append(node('summary','','대상 IP 확인 · '+g.targets.length+'개'),node('pre','',g.targets.map(endpoint).join('\n')));
      const commands=g.commands.map((cmd,i)=>cmd+(g.setup?.[i]?.source==='auto'?' (자동)':''));
      if(g.enableCommand)commands.unshift(g.enableCommand+' (관리자 전환)');
      const order=node('div');
      order.append(node('strong','','장비별 전송 순서'),node('pre','',commands.map((cmd,i)=>(i+1)+'. '+cmd).join('\n')));
      section.append(targets,order);
      container.append(section);
    }
    if(plan.duplicates)container.append(node('p','field-hint','그룹 내 중복 '+plan.duplicates+'개 제외'));
    container.append(node('p','field-hint',plan.needsPassword?
      '전체 실행 시 비밀번호 방식·Telnet 그룹에 사용할 비밀번호를 한 번 입력합니다. 비밀번호는 저장되지 않으며 개인키·SSH 에이전트 그룹에는 사용하지 않습니다.':
      '개인키·SSH 에이전트 인증만 포함되어 비밀번호 입력 없이 바로 실행합니다.'));
    container.hidden=false;container.focus({preventScroll:true});container.scrollIntoView({block:'start'});
  }
  action('batch-preview-plan',async()=>{
    if(starting||previewBusy||summary?.active||!dialog.open||retryJobId)return;
    if(resultsVisible())tab(false);
    saveGroup();invalidate();
    if(!validateCredentials()||!checkTiming())return;
    const preview=previewRevision,current=()=>preview===previewRevision&&dialog.open&&!starting;
    previewBusy=true;syncApprovalButtons();
    try{
      const plan=await api.previewBatch({
        groups:groups.map(g=>({...g,loginTimeoutMs:g.connectTimeoutMs,responseTimeoutMs:g.timeoutMs})),
        concurrency:Number($('batch-concurrency').value)
      });
      if(!current()||summary?.active||!scheduleExpiry(plan))return;
      showPlan(plan);token=plan.token;needsPassword=plan.needsPassword;
    }catch(error){
      if(!current())return;
      discardApproval();
      const message=String(error?.message||error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');
      fail(new Error('실행 계획 확인에 실패해 새 작업을 시작하지 않았습니다. '+message));
    }finally{if(current()){previewBusy=false;syncApprovalButtons();}}
  });
  // Keep this outside the latest job's tabs and filters: even while a new job
  // runs, the operator can save a failed predecessor without switching jobs.
  const recoveryTarget=()=>summary?.previousAutoSaves?.find(item=>item.status==='failed');
  function updateRecovery(){
    const previous=summary?.previousAutoSaves||[],target=recoveryTarget(),notice=$('batch-recovery-info');
    $('batch-recovery').hidden=!previous.length;
    notice.classList.toggle('error',!!target);
    const remaining=previous.length-1;
    notice.textContent=!previous.length?'':(target?
      `이전 작업 ${target.id.slice(0,8)} TXT 자동 저장 실패${remaining?' · 미해결 '+remaining+'건 더 있음':''}. 앱 종료 전 저장하세요.`:
      `이전 작업 ${previous.length}건 TXT 저장 중입니다.`)+(summary.recoveryFull?' 새 실행 전 한 건을 처리하거나 저장 완료를 기다리세요.':'');
    for(const id of ['batch-recover-txt','batch-discard-txt']){
      $(id).hidden=!target;$(id).disabled=exporting;
    }
  }
  async function recoverPrevious(discard){
    const target=recoveryTarget(),at=dialogRevision;
    if(!target||exporting)return;
    // The recovered job can disappear from the queue while the native dialog is
    // open. Keep its result inside this modal and identify the original job.
    const feedback=$('batch-recovery-feedback');
    function report(message,error=false){
      if(!dialog.open||at!==dialogRevision)return;
      feedback.classList.toggle('error',error);
      feedback.textContent=`이전 작업 ${target.id.slice(0,8)} · ${message}`;
      feedback.scrollIntoView({block:'nearest'});
    }
    exporting=true;feedback.textContent='';$('batch-error').textContent='';update();
    try{
      if(discard){
        const removed=await api.discardBatchRecovery(target.id);
        report(removed?'결과를 폐기했습니다.':'폐기를 취소했습니다.');
        return;
      }
      const result=await api.exportBatch({jobId:target.id,format:'txt',recoverAutoSave:true});
      report(!result?'저장을 취소했습니다.':result.opened===false?'저장했지만 파일을 열지 못했습니다.':'전체 결과를 TXT로 저장했습니다.',result?.opened===false);
    }catch(error){
      report(discard?'결과를 폐기하지 못했습니다.':batchExportErrorText(error,{fullOnly:true}),true);
    }finally{exporting=false;update();}
  }
  action('batch-recover-txt',()=>recoverPrevious(false));
  action('batch-discard-txt',()=>recoverPrevious(true));
  action('batch-open-results',async()=>{
    const id=summary?.id,at=dialogRevision,button=$('batch-open-results');
    if(!id||button.disabled||summary.autoSave?.status!=='saved')return;
    button.disabled=true;
    try{
      const opened=await api.openBatchResults(id).catch(()=>false);
      if(dialog.open&&at===dialogRevision&&id===summary?.id){openErrorJob=opened?null:id;update();}
    }finally{button.disabled=false;}
  });
  action('batch-connection',()=>{
    const meta=$('batch-device-meta');
    meta.hidden=!meta.hidden;
    $('batch-connection').setAttribute('aria-expanded',String(!meta.hidden));
  });
  const retry=node('dialog','modal batch-modal batch-retry-modal');
  retry.id='batch-retry-dialog';
  retry.setAttribute('aria-labelledby','batch-retry-title');
  retry.innerHTML=`<div class="batch-shell"><div class="modal-header"><h2 id="batch-retry-title"></h2></div>
    <div id="batch-retry-body" class="batch-plan" tabindex="-1" role="region" aria-labelledby="batch-retry-title"></div>
    <div class="batch-footer"><output id="batch-retry-error" role="alert"></output><span class="flex-spacer"></span>
    <button id="batch-retry-cancel" class="secondary-button small">취소</button>
    <button id="batch-retry-preview" class="primary-button small">새 실행 계획 확인</button>
    <button id="batch-retry-run" class="primary-button small" hidden>승인 후 실행</button></div></div>`;
  document.body.append(retry);
  const retryBody=$('batch-retry-body'),review=$('batch-retry-preview'),approve=$('batch-retry-run');
  retryBody.addEventListener('change',()=>{$('batch-retry-error').textContent='';});
  let retryJobId,retryToken;
  const endpoint=t=>(t.host.includes(':')?'['+t.host+']':t.host)+':'+t.port;
  function currentRetry(at){
    return at===previewRevision&&dialog.open&&retry.open&&retryJobId&&summary?.id===retryJobId;
  }
  function setRetryBusy(busy){
    review.disabled=busy;
    retryBody.inert=busy;
    retryBody.setAttribute('aria-busy',String(busy));
    review.textContent=busy?'확인 중…':'새 실행 계획 확인';
  }
  function clearRetry(){
    retryToken=null;retryJobId=null;retryBody.replaceChildren();setRetryBusy(false);
    $('batch-retry-error').textContent='';review.hidden=false;approve.hidden=true;approve.disabled=true;
  }
  function cancelRetry(){
    if(!retryJobId)return;
    clearRetry();retry.close();invalidate();
  }
  retry.addEventListener('cancel',event=>{event.preventDefault();cancelRetry();});
  action('batch-retry-cancel',cancelRetry);
  action('batch-failed',async()=>{
    if(starting||summary?.active||summary?.recoveryFull||!summary?.counts.error||retryJobId)return;
    invalidate();
    const at=previewRevision,id=summary.id;
    retryJobId=id;
    $('batch-retry-title').textContent='실패 장비만 재실행';
    retryBody.replaceChildren(node('p','field-hint','실패한 장비와 전송 기록을 확인하고 있습니다.'));
    setRetryBusy(true);
    retry.showModal();
    let data;
    try{data=await api.previewBatch({retryJobId:id});}
    catch(error){
      if(!currentRetry(at))return;
      cancelRetry();
      throw error;
    }
    // A cancelled list may settle after the same job has been reopened.
    if(!currentRetry(at))return;
    retryBody.replaceChildren();
    setRetryBusy(false);
    $('batch-retry-title').textContent=`실패 장비만 재실행 · 전체 실패 ${data.rows.length}대`;
    retryBody.append(node('strong','','검색·필터·페이지와 관계없이 마지막 작업의 실패 장비만 표시합니다.'),
      node('p','','미확인 명령은 이미 실행됐을 수 있습니다. 장비 상태를 확인하고 선택하세요. 일반 명령을 건너뛰면 다음 명령부터 보냅니다.'));
    const byIndex=new Map(data.groups.map(g=>[g.index,g]));
    for(const g of data.groups)if(g.key){
      const label=node('label','',g.name+' 개인키 암호 '),key=node('input');
      key.type='password';key.autocomplete='new-password';key.dataset.index=g.index;
      label.append(key);retryBody.append(label);
    }
    for(const r of data.rows){
      const g=byIndex.get(r.groupIndex),section=node('section','batch-plan-group');
      const title=g.name+' · '+g.protocol.toUpperCase()+' · '+endpoint(r);
      section.append(node('strong','',title),node('p','field-hint',r.message));
      const choice=node('select');choice.dataset.id=r.id;choice.setAttribute('aria-label',title+' 재실행 방식');
      const pending=r.enablePending||r.commandIndex>0;
      const step=r.commandIndex+Number(!!g.enableCommand);
      if(g.setup?.length===g.commands.length){
        section.append(node('strong','batch-uncertain','연결 준비 명령만 있는 장비는 재실행에서 제외합니다. 장비 상태를 확인한 뒤 새 작업을 만들어 주세요.'));
      }else if(r.continued){
        section.append(node('strong','batch-uncertain','이미 모든 명령을 보냈습니다. 장비 결과를 확인한 뒤 필요한 명령만 새 작업으로 실행하세요.'));
      }else if(r.blocked){
        section.append(node('strong','batch-uncertain','연결 설정이 도중에 변경되어 제외합니다. 설정을 검토한 뒤 새 작업을 만들어 주세요.'));
      }else if(r.restartRequired){
        const original=[g.enableCommand,...g.originalCommands].filter(Boolean);
        section.append(node('strong','batch-uncertain','중간에 연결 설정이 있어 부분 재실행할 수 없습니다. 전체 재실행 시 이미 완료한 명령도 다시 보냅니다.'),
          node('p','','수신·완료 미확인 · '+g.commands[r.commandIndex-1]),
          node('pre','','이 장비의 전체 명령\n'+original.join('\n')));
        choice.append(new Option('장비 확인 후 선택…',''),new Option('이 장비의 전체 재실행 검토','restart'));
      }else if(pending){
        section.append(node('strong','batch-uncertain',r.enablePending?'권한 전환 미확인 · '+g.enableCommand:
          `${step}번째 명령 수신·완료 미확인 · ${g.commands[r.commandIndex-1]}`));
        choice.append(new Option('장비 확인 후 선택…',''),new Option('미확인 명령부터 다시 전송','resend'));
        if(r.enablePending)section.append(node('p','field-hint','별도 권한 전환은 건너뛸 수 없습니다. 다시 전송하거나 장비를 제외하세요.'));
        else if(r.changePending)section.append(node('p','field-hint','설정 변경은 건너뛸 수 없습니다. 다시 전송하거나 장비를 제외하세요.'));
        else if(r.setupPending)section.append(node('p','field-hint','연결 준비는 건너뛸 수 없습니다. 다시 전송하거나 장비를 제외하세요.'));
        else if(r.beforeSetup)section.append(node('p','field-hint','다음 연결 설정이 앞당겨지므로 건너뛸 수 없습니다.'));
        else choice.append(new Option(r.commandIndex===g.commands.length?'건너뛰기 · 남은 명령 없음':'건너뛰고 다음 명령부터 전송','skip'));
      }else choice.append(new Option('전체 명령 전송','include'));
      choice.append(new Option('장비 제외','exclude'));
      const left=g.commands.slice(r.commandIndex);
      if(!r.restartRequired)section.append(node('pre','',(pending?'후속 명령':'미전송 명령')+' · '+(left.join('\n')||'없음')));
      section.append(choice);
      retryBody.append(section);
    }
    review.disabled = ![...retryBody.querySelectorAll('select')].some(choice => choice.options.length > 1);
    retryBody.scrollTop=0;
    retryBody.querySelector('input,select')?.focus({preventScroll:true});
  });
  action('batch-retry-preview',async()=>{
    if(review.disabled||!retry.open||retryToken)return;
    const choices=[...retryBody.querySelectorAll('select')].map(s=>({id:s.dataset.id,action:s.value}));
    const error=$('batch-retry-error');error.textContent='';
    const unresolved=[...retryBody.querySelectorAll('select')].find(s=>!s.value);
    if(unresolved){error.textContent='미확인 명령의 처리 방법을 선택해 주세요.';unresolved.focus();return;}
    const keys=[];
    for(const field of retryBody.querySelectorAll('input'))keys[Number(field.dataset.index)]=field.value;
    const at=previewRevision;
    setRetryBusy(true);
    try{
      const plan=await api.previewBatch({retryJobId,choices,keys});
      if(!currentRetry(at))return;
      $('batch-retry-title').textContent=`실패 장비만 재실행 · 승인 대상 ${plan.deviceCount}대`;
      if(!scheduleExpiry(plan))return;
      retryToken=plan.token;needsPassword=plan.needsPassword;
      retryBody.replaceChildren(node('strong','',`새 계획 · 대상 ${plan.deviceCount}대 · 명령 ${plan.commandCount}회 · 동시 접속 한도 ${plan.concurrency}대`));
      for(const g of plan.groups){
        const section=node('section','batch-plan-group');
        section.append(node('strong','',g.name+' · '+g.protocol.toUpperCase()+' · '+(g.username||'로그인 없음')),
          node('p','',g.targets.map(t=>{
            const label={include:'전체 전송',restart:'원본 전체 재실행',resend:'미확인 명령부터 재전송',skip:'미확인 건너뜀'}[t.action];
            return endpoint(t)+(label?' · '+label:'');
          }).join('\n')));
        if(g.targets.some(t=>t.action==='restart'))section.append(node('p','batch-uncertain','완료한 명령도 다시 보냅니다. 중복 실행 위험을 확인하세요.'));
        const setup=g.setup||[],preparation=setup.map((s,i)=>g.commands[i]+(s.source==='auto'?' (자동)':' (목록)'));
        if(g.enableCommand)preparation.unshift(g.enableCommand+' (관리자 전환)');
        if(preparation.length)section.append(node('strong','',`새 연결 준비 · 장비당 ${preparation.length}회`),
          node('pre','',preparation.map((line,i)=>(i+1)+'. '+line).join('\n')));
        if(g.protocol==='ssh')section.append(node('p','field-hint',g.sshCompatibility==='auto'?'SSH 자동 호환 · 불일치 시 추가 시도 1회':g.sshCompatibility==='legacy'?'구형 SSH 호환 적용':'표준 SSH'));
        const work=g.commands.slice(setup.length);
        section.append(node('strong','',`실행할 명령 · 장비당 ${work.length}회`),
          node('pre','',work.join('\n')));retryBody.append(section);
      }
      const confirm=node('label','check-label'),checked=node('input');
      checked.type='checkbox';checked.id='batch-retry-confirm';
      checked.addEventListener('change',()=>{approve.disabled=!checked.checked;});
      confirm.append(checked,'대상과 준비·실행 순서를 확인했습니다.');
      retryBody.append(node('p','',summary.autoSave?.status==='saved'?'실행하면 화면의 결과가 바뀝니다. 이전 결과는 TXT 파일에 남습니다.':'실행하면 이전 결과가 교체됩니다. 필요한 결과는 먼저 저장하세요.'),confirm);
      approve.disabled=true;
      retryBody.scrollTop=0;review.hidden=true;approve.hidden=false;
    }catch(e){if(currentRetry(at))error.textContent=String(e.message).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');}
    finally{
      if(currentRetry(at)){
        setRetryBusy(false);
        if(retryToken)retryBody.focus({preventScroll:true});
        else review.focus();
      }
    }
  });
  action('batch-retry-run',()=>{
    if(approve.disabled||!retryToken||starting||summary?.recoveryFull||summary?.id!==retryJobId)return;
    if(!checkApprovalTime())return;
    token=retryToken;clearRetry();retry.close();return runApproved(true);
  });
  action('batch-run',()=>runApproved(false));
  async function runApproved(retrying){
    const approved=token;
    if(!approved||starting||summary?.active||!dialog.open||!checkApprovalTime())return;
    if(!retrying&&(resultsVisible()||$('batch-plan').hidden))return;
    if(summary?.recoveryFull){fail(new Error('이전 TXT 저장이 끝날 때까지 기다리거나 실패한 결과를 저장 또는 폐기하세요.'));return;}
    starting=true;summaryRequest++;previewRevision++;importRequest++;keyRequest++;revision++;detailRequest++;
    $('batch-error').textContent='';update();
    const previousId=summary?.id,at=dialogRevision,current=()=>dialog.open&&dialogRevision===at;
    let cancelledPrompt=false,invalidatedPrompt=false;
    try{
      let password=needsPassword?await requestRunPassword():undefined;
      if(!current())return;
      if(token!==approved||!checkApprovalTime()){invalidatedPrompt=true;return;}
      if(password===null){
        cancelledPrompt=true;if(retrying)invalidate();
        toast('일괄 실행을 취소했습니다.');return;
      }
      discardApproval();
      const start=api.startBatch(approved,password===undefined?{}:{password});password=undefined;
      const result=await start;
      if(!current())return;
      // A late save event from the previous job must not mask a new job or a
      // start error. Keep newer progress events for the new job, if any.
      if(summary?.id===previousId){if(summary?.id!==result?.id)resetJobView();summary=result;}
      else if(summary?.id!==result?.id)return;
      rowsKey='';rowId=null;detail=null;detailOffset=0;offset=0;paint();
      $('batch-search').value='';$('batch-case').checked=false;$('batch-status').value='';
      for(const g of groups)g.passphrase='';
      form.elements.passphrase.value='';concealSecrets();optionsJob=undefined;knownGroups=new Set();
      const groupFilter=$('batch-filter-group');
      groupFilter.replaceChildren(new Option('모든 그룹',''));groupFilter.dataset.optionsKey='';
      groupOptions(summary?.groups||groups.map(g=>g.name),summary?.id);tab(true);
    }catch(e){if(current()&&summary?.id===previousId)fail(e);}
    finally{
      if(current()){
        starting=false;update();
        if(cancelledPrompt||invalidatedPrompt){
          const target=retrying?'batch-failed':invalidatedPrompt?'batch-preview-plan':'batch-run';
          if(!$(target).disabled&&!$(target).hidden)$(target).focus();
        }
      }
    }
  }
  action('batch-stop',()=>api.cancelBatch());
  action('batch-retry',()=>{if(summary?.active||starting)return;invalidate();tab(false);saveGroup();const errors=summary?.counts?.error||0,cancelled=summary?.counts?.cancelled||0;$('batch-error').textContent=errors&&cancelled?`이전 작업에서 실패 ${errors}개·취소 ${cancelled}개 장비가 있습니다. 설정을 확인한 뒤 실행 계획을 다시 확인해 주세요.`:errors?`이전 작업에서 ${errors}개 장비가 실패했습니다. 설정을 확인한 뒤 실행 계획을 다시 확인해 주세요.`:`이전 작업에서 ${cancelled}개 장비가 취소되었습니다. 실행 계획을 다시 확인해 주세요.`;$('batch-preview-plan').focus();});
  // One in-flight template write at a time; the buttons stay disabled while the
  // round-trip is pending so a double click cannot create or delete twice.
  const templateAction=fn=>async()=>{
    if(templateBusy||templateLoading||templateFailed||starting||summary?.active)return;
    const at=dialogRevision,button=document.activeElement;
    templateBusy=true;syncTemplateButtons();
    try{await fn();}
    finally{
      templateBusy=false;
      // Reopening during a write may have returned the pre-write snapshot.
      if(dialog.open&&dialogRevision!==at)await loadTemplates();
      syncTemplateButtons();
      if(templateBar.contains(button))restoreTemplateFocus(button,at);
    }
  };
  templateSelect.addEventListener('change',syncTemplateButtons);
  $('batch-template-load').addEventListener('click',()=>templateAction(async()=>{const item=templates.find(entry=>entry.id===templateSelect.value);if(!item)throw new Error('불러올 템플릿을 선택해 주세요.');
    applyTemplate(item);toast(`템플릿 불러옴: ${item.name}`);})().catch(fail));
  async function saveTemplate(update){saveGroup();const current=groups[selected],at=dialogRevision,selectionAt=templateSelect.value;if(!current||!validateCredentials(true))return;
    const binding=templateBindings.get(current),typed=$('batch-template-name').value.trim();
    if(update&&(!binding||binding.id!==selectionAt||!templates.some(item=>item.id===binding.id&&templateFingerprint(item)===binding.snapshot)))throw new Error('템플릿을 다시 불러온 뒤 저장해 주세요.');
    const name=update?binding.name:(typed||current.name.trim());if(!name)throw new Error('템플릿 이름을 입력해 주세요.');
    if(!update&&!typed&&templateFromName(name))throw new Error('같은 이름의 템플릿이 있습니다. 저장할 이름을 직접 입력해 주세요.');
    const existing=update?binding:(typed?templateFromName(typed):undefined),revision=requireRevision();
    const payload={id:existing?.id||'',name,revision};for(const field of TEMPLATE_FIELDS)payload[field]=current[field];
    if(existing){
      const accepted=await message('템플릿 덮어쓰기','“'+name+'” 템플릿을 현재 그룹의 내용으로 덮어쓸까요?',{confirm:true,danger:true,action:'덮어쓰기'});
      if(!accepted||!dialog.open||at!==dialogRevision||current!==groups[selected]||starting||summary?.active)return;
    }
    ++templateListRequest;let saved;try{saved=await api.saveBatchTemplate(payload);}catch(error){if(await templateConflict(error,at))return;if(dialog.open&&dialogRevision===at)throw error;return;}
    if(!dialog.open||dialogRevision!==at)return;
    if(groups.includes(current))templateBindings.set(current,{id:saved.id,name:saved.name,snapshot:templateFingerprint(saved)});
    const sameGroup=groups[selected]===current,unchangedSelection=templateSelect.value===selectionAt;
    if(!update&&sameGroup&&$('batch-template-name').value.trim()===typed)$('batch-template-name').value='';
    if(!await loadTemplates(sameGroup&&unchangedSelection?saved.id:templateSelect.value,current,'저장했지만 '))return;
    if(dialog.open&&dialogRevision===at)toast(`템플릿 저장됨: ${saved.name}`);
  }
  $('batch-template-update').addEventListener('click',()=>templateAction(()=>saveTemplate(true))().catch(fail));
  $('batch-template-save').addEventListener('click',()=>templateAction(()=>saveTemplate(false))().catch(fail));
  $('batch-template-delete').addEventListener('click',()=>templateAction(async()=>{const id=templateSelect.value,item=templates.find(entry=>entry.id===id),at=dialogRevision;if(!item)throw new Error('삭제할 템플릿을 선택해 주세요.');
    const revision=requireRevision();
    const accepted=await message('템플릿 삭제','“'+item.name+'” 템플릿을 삭제할까요? 삭제한 템플릿은 복구할 수 없습니다.',{confirm:true,danger:true,action:'삭제'});
    if(!accepted||!dialog.open||at!==dialogRevision||id!==templateSelect.value||starting||summary?.active)return;
    ++templateListRequest;try{await api.deleteBatchTemplate(id,revision);}catch(error){if(await templateConflict(error,at))return;if(dialog.open&&dialogRevision===at)throw error;return;}
    if(!dialog.open||dialogRevision!==at)return;
    for(const g of groups)if(templateBindings.get(g)?.id===id)templateBindings.delete(g);
    if(!await loadTemplates(templateSelect.value===id?'':templateSelect.value,groups[selected],'삭제했지만 '))return;
    if(dialog.open&&dialogRevision===at)toast('템플릿 삭제됨: '+item.name);
  })().catch(fail));
  action('batch-config-tab',()=>tab(false));action('batch-results-tab',()=>tab(true));function cleanupClosed(){if(closeCleaned)return;closeCleaned=true;cancelRetry();$('batch-export-feedback').textContent='';$('batch-recovery-feedback').textContent='';dialogRevision++;summaryRequest++;importRequest++;keyRequest++;revision++;detailRequest++;clearTimeout(timer);rowsKey='';detail=null;$('batch-rows').replaceChildren();syncActiveDescendant();$('batch-command-jump').replaceChildren(new Option('명령별 이동',''));paint();saveGroup();for(const g of groups)g.passphrase='';form.elements.passphrase.value='';concealSecrets();invalidate();clearInterval(poll);poll=null;starting=false;
    // Leave the panel on the settings tab so a reopen never lands on an empty
    // results view and no result polling restarts until it is shown again.
    tab(false);connectionDetails('');$('batch-output-range').textContent='';
    // Drop group options from the finished job so a later job never offers them.
    optionsJob=undefined;knownGroups=new Set();const filter=$('batch-filter-group');filter.replaceChildren(new Option('모든 그룹',''));filter.value='';filter.dataset.optionsKey='';}
  for(const id of ['batch-close','batch-hide'])action(id,()=>{if(passwordDialog.open)passwordDialog.close();cleanupClosed();dialog.close();});dialog.addEventListener('close',()=>{if(!dialog.open){if(passwordDialog.open)passwordDialog.close();cleanupClosed();}});
  for(const id of ['batch-search','batch-case','batch-status','batch-filter-group'])$(id).addEventListener(id==='batch-search'?'input':'change',()=>{revision++;offset=0;rowId=null;detail=null;detailOffset=0;paint();clearTimeout(timer);timer=setTimeout(()=>refresh().catch(fail),120);});
  action('batch-page-prev',()=>{revision++;offset=Math.max(0,offset-100);rowId=null;detail=null;detailOffset=0;paint();return refresh();});action('batch-page-next',()=>{revision++;offset+=100;rowId=null;detail=null;detailOffset=0;paint();return refresh();});
  function moveOutput(part){if(!detail||!resultsVisible()||$(`batch-output-${part}`).disabled)return;const total=Math.max(0,Number(detail.totalChars)||0),first=detailPages[0]?.requestedOffset??detailOffset,last=detailPages.at(-1)?.requestedOffset??detailOffset;let next;if(part==='first')next=0;else if(part==='last')next=Math.max(0,Math.floor((total-1)/DETAIL_PAGE)*DETAIL_PAGE);else if(part==='prev')next=Math.max(0,first-DETAIL_PAGE);else next=last+DETAIL_PAGE;revision++;detailOffset=next;return loadDetail(true,'reset');}
  for(const part of ['first','prev','next','last'])action(`batch-output-${part}`,()=>moveOutput(part));
  $('batch-output').addEventListener('scroll',()=>{const target=$('batch-output');if(programScroll&&target.scrollTop===programScroll.top&&target.scrollLeft===programScroll.left)return;programScroll=null;if(!detail||!detailPages.length||!resultsVisible())return;const key=`${summary?.id}:${rowId}:${revision}`;if(scrollLoading?.key===key)return;const vertical=target.scrollHeight>target.clientHeight,horizontal=!vertical&&target.scrollWidth>target.clientWidth;if(!vertical&&!horizontal)return;const position=vertical?target.scrollTop:target.scrollLeft,viewport=vertical?target.clientHeight:target.clientWidth,extent=vertical?target.scrollHeight:target.scrollWidth,threshold=Math.max(60,viewport/2),first=detailPages[0].requestedOffset,last=detailPages.at(-1).requestedOffset,total=Number(detail.totalChars)||0;let mode='';if(position<=threshold&&first>0)mode='prev';else if(extent-viewport-position<=threshold&&last+DETAIL_PAGE<total)mode='next';if(!mode)return;const operation={key};scrollLoading=operation;loadDetail(true,mode).catch(fail).finally(()=>{if(scrollLoading===operation)scrollLoading=null;});});
  action('batch-hit-prev',()=>hitMove(-1));action('batch-hit-next',()=>hitMove(1));$('batch-search').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key==='F3'){e.preventDefault();hitMove(e.shiftKey?-1:1);}});action('batch-copy',()=>detail?api.writeClipboard(detail.output):null);
  $('batch-command-jump').addEventListener('change',()=>{const commands=Array.isArray(detail?.commands)?detail.commands:[];const item=commands.find(c=>String(c.index)===$('batch-command-jump').value);if(!item)return;revision++;detailOffset=Math.floor(Math.max(0,Number(item.outputOffset)||0)/DETAIL_PAGE)*DETAIL_PAGE;loadDetail(true,'reset').then(applied=>{if(applied){paint(item.command);hitMove(1);}}).catch(fail);});
  for(const format of ['txt','xlsx'])action(`batch-export-${format}`,async()=>{if(!summary){fail(new Error('저장할 결과가 없습니다.'));return;}if(summary.active){fail(new Error('작업이 종료된 뒤 결과를 저장해 주세요.'));return;}
    // One export at a time. Each call starts a new worker that holds a copy of
    // every transcript, so repeated clicks could stack workers and memory.
    if(exporting){fail(new Error('이미 결과를 저장하는 중입니다. 완료될 때까지 기다려 주세요.'));return;}
    exporting=true;const exportJobId=summary.id,exportDialogRevision=dialogRevision;const exportIsCurrent=()=>dialog.open&&dialogRevision===exportDialogRevision&&summary?.id===exportJobId;$('batch-export-feedback').textContent='';update();
    try{
      const filter=$('batch-export-filter').checked;const result=await api.exportBatch({jobId:exportJobId,format,...(filter?filters():{})});if(!exportIsCurrent())return;const feedback=$('batch-export-feedback');feedback.textContent=!result?'결과 저장을 취소했습니다.':result.opened===false?'파일은 저장했지만 열지 못했습니다. 저장 위치에서 직접 열어 주세요.':`${result.devices}개 장비 결과를 저장하고 열었습니다.`;feedback.scrollIntoView({block:'nearest'});
    }catch(error){if(!exportIsCurrent())return;const feedback=$('batch-export-feedback');feedback.textContent=batchExportErrorText(error);feedback.scrollIntoView({block:'nearest'});}finally{exporting=false;update();}});
  let tabRevision=0;
  async function open(){
    if(dialog.open)return;
    cleanupClosed();dialog.showModal();closeCleaned=false;
    dialogRevision++;formRevision++;importRequest++;keyRequest++;
    $('batch-error').textContent='';
    const at=dialogRevision,request=++summaryRequest,eventAt=eventRevision,editAt=formRevision,tabAt=tabRevision;
    const current=()=>dialog.open&&at===dialogRevision&&request===summaryRequest&&eventAt===eventRevision;
    // Read these independently. A slow or inaccessible list must not delay
    // job status, nor may old job history take focus from a new approval.
    const history=async()=>{
      let result;
      try{result=await api.batchSummary();}catch{if(current()&&editAt===formRevision)fail(new Error('이전 작업 결과를 불러오지 못했습니다.'));return;}
      if(!current()||starting)return;
      if(summary?.id!==result?.id)resetJobView();
      summary=result;update();
      if(summary&&tabAt===tabRevision&&editAt===formRevision&&!previewBusy&&!token&&!passwordDialog.open)tab(true);
      else if(resultsVisible())refresh().catch(fail);
    };
    await Promise.all([credentials(at),loadTemplates(templateSelect.value),history()]);
  }
  update();renderGroup();return {open,onEvent:event=>{if(event.type!=='batch')return;eventRevision++;summaryRequest++;if(retryJobId&&retryJobId!==event.summary?.id)cancelRetry();if(summary?.id!==event.summary?.id)resetJobView();summary=event.summary;if(dialog.open){update();refresh().catch(fail);}}};
}
