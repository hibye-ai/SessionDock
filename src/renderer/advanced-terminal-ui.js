// User-selected terminal automation and keyboard mappings. No script runs on startup.
import {snapshotRecipients, recipientChanged} from './command-delivery.cjs';
import {isSensitiveConnection} from './command-privacy.cjs';
import {KEYMAP_LIMITS, normalizeKeymap} from './terminal-keymap.cjs';
import {TOKEN, fitsInput} from '../lib/automation-input.cjs';
const KEYMAP_SCOPE_LIMIT = 200;
export function installAdvancedTerminalUI({ api, state, refreshData, message, toast, showError }) {
  const node = (tag, text, className) => { const n=document.createElement(tag); if(text!==undefined)n.textContent=text; if(className)n.className=className; return n; };
  const input = (name, value='', type='text') => { const n=node('input'); n.name=name; n.type=type; n.value=value; n.autocomplete='off'; return n; };
  const label = (text, control) => { const n=node('label',text); n.append(control); return n; };
  const select = (name, choices, value) => { const n=node('select');n.name=name;for(const [key,text] of choices)n.add(new Option(text,key));if(value!==undefined)n.value=value;return n; };
  const button = (text, callback, kind='secondary-button') => { const b=node('button',text,kind);b.type='button';b.addEventListener('click',()=>Promise.resolve(callback()).catch(showError));return b; };
  function dialog(id,title){
    const d=node('dialog',undefined,'modal advanced-terminal-modal');d.id=id;
    const f=node('form'),head=node('div',undefined,'modal-header'),body=node('div',undefined,'modal-body advanced-terminal-body'),foot=node('div',undefined,'modal-footer'),error=node('p','', 'form-error');
    const titleNode=node('h2',title);titleNode.id=id+'-title';d.setAttribute('aria-labelledby',titleNode.id);
    const view={d,f,body,foot,error,submit:null,dismiss:()=>d.close()};
    const closeIcon=button('×',()=>view.dismiss(),'icon-button');closeIcon.setAttribute('aria-label','닫기');
    error.setAttribute('role','alert');head.append(titleNode,closeIcon);
    const cancel=button('닫기',()=>view.dismiss()),submit=node('button','저장','primary-button');submit.type='submit';foot.append(cancel,submit);f.append(head,body,error,foot);d.append(f);document.body.append(d);
    view.submit=submit;
    return view;
  }
  // Persist once. A failed bootstrap cannot make an already committed write editable again.
  function savedEditor(view, { dirty, prepare, success, confirmWrite }) {
    let busy = false, written = false;
    const {d, f, body, submit, error} = view;
    async function discard(action) {
      if (busy || !d.open) return false;
      if (written || !dirty()) return true;
      busy = true;
      try {
        return await message('저장하지 않은 변경이 있습니다', '편집한 내용을 버리면 되돌릴 수 없습니다.',
          {confirm:true, danger:true, action}) && d.open;
      } finally { busy = false; }
    }
    view.dismiss = async () => { if (await discard('변경 내용 버리기')) d.close(); };
    d.addEventListener('cancel', event => { event.preventDefault(); view.dismiss().catch(showError); });
    f.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy || !d.open) return;
      error.textContent = '';
      const write = written ? null : prepare();
      if (!written && !write) return;
      busy = true;
      const controls = [...f.querySelectorAll('button,input,select,textarea')].filter(control=>!control.disabled);
      for (const control of controls) control.disabled = true;
      submit.textContent = written ? '불러오는 중…' : '저장 중…';
      f.setAttribute('aria-busy','true');
      try {
        if (write) {
          if (confirmWrite && !await confirmWrite()) return;
          await write();
          written = true;
        }
        await refreshData();
        if (d.open) { d.close(); toast(success); }
      } catch (cause) {
        if (written) {
          error.textContent = '저장은 완료했지만 목록을 불러오지 못했습니다. 새로고침해 적용 상태를 확인하세요.';
        } else {
          const reason = String(cause?.message || '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
          const code = cause?.code || reason.split(/[:\s]/,1)[0];
          error.textContent = ['EACCES','EPERM','EROFS'].includes(code) ? '저장하지 못했습니다. 저장 폴더의 쓰기 권한을 확인하세요.' :
            ['ENOSPC','EDQUOT'].includes(code) ? '저장 공간이 부족합니다. 공간을 확보한 뒤 다시 저장하세요.' :
            /ERR_STALE_PLAN|변경되었|찾을 수 없/.test(reason) ? '목록이 변경되었습니다. 창을 닫고 최신 내용을 확인하세요.' :
            /키 매핑.*충돌/.test(reason) ? '설정에 등록한 단축키와 겹칩니다. 다른 키 조합을 선택하세요.' :
            '저장하지 못했습니다. 입력 내용과 저장 폴더를 확인한 뒤 다시 시도하세요.';
        }
      } finally {
        for (const control of controls) control.disabled = written && d.open && body.contains(control);
        f.removeAttribute('aria-busy');
        submit.textContent = written && d.open ? '목록 새로고침' : '저장';
        busy = false;
        if (d.open) submit.focus();
      }
    });
    return {
      open() {
        if (busy || d.open) return false;
        written = false;
        error.textContent = '';
        submit.textContent = '저장';
        body.querySelectorAll('button,input,select,textarea').forEach(control=>control.disabled=false);
        return true;
      },
      discard,
      editable: () => d.open && !busy && !written
    };
  }

  const keymap=dialog('keymap-dialog','키 매핑'),keyRows=node('div',undefined,'keymap-rows');
  const globalScope = '모든 세션의 기본값';
  const scope=select('scope',[['global',globalScope]], 'global');
  const scopeSearch=input('scopeSearch','','search');
  scopeSearch.placeholder='세션 이름으로 검색';
  const scopeSearchLabel=label('세션 검색',scopeSearch);
  scopeSearchLabel.hidden=true;
  const scopeResults=node('p','','field-hint');
  scopeResults.id='keymap-scope-results';
  scopeResults.hidden=true;
  scopeResults.setAttribute('role','status');
  scopeSearch.setAttribute('aria-describedby',scopeResults.id);
  let catalog=null, renderedScope=null, composingScope=false;
  const inherit=input('inherit','','checkbox');inherit.id='keymap-inherit';
  const inheritLabel=label('전체 키 매핑 상속',inherit);inheritLabel.className='check-label';inheritLabel.htmlFor=inherit.id;inheritLabel.prepend(inherit);
  keymap.body.append(scopeSearchLabel,label('적용 대상',scope),scopeResults,inheritLabel,node('p','키 조합과 전송 문자열(\\r, \\e, \\x1b, \\033 제어 문자 지원)을 입력합니다.','field-hint'),keyRows);
  const scopeHint=node('p','','field-hint');scopeHint.id='keymap-scope-hint';scopeHint.setAttribute('role','status');
  const inheritedRows=node('div',undefined,'keymap-inherited');inheritedRows.id='keymap-inherited';
  const headings=node('div',undefined,'keymap-row keymap-headings');for(const title of ['사용','키','전송 문자열',''])headings.append(node('span',title));
  keyRows.before(scopeHint,headings,inheritedRows);
  const mappingStatus=row=>row.enabled===false?'사용 해제: 기본 키 동작':row.text?'사용: 지정한 문자열 전송':'빈 문자열: 키 입력 무시';
  const keyInputs = new WeakMap();
  keymap.error.id = 'keymap-error';
  let invalidField;
  function clearKeyError() {
    invalidField?.removeAttribute('aria-invalid');
    invalidField?.removeAttribute('aria-errormessage');
    invalidField = null;
    keymap.error.textContent = '';
  }
  const displayKeyText = value => value.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  function addKey(row = {}) {
    const r = node('div', undefined, 'keymap-row');
    const original = row.text || '', display = displayKeyText(original);
    const key = input('key', row.key || ''), text = input('text', display), enabled = input('enabled', '', 'checkbox');
    key.placeholder = '예: Ctrl+F2';
    text.placeholder = '예: show version\\r';
    enabled.checked = row.enabled !== false;
    key.setAttribute('aria-label','키 조합');
    text.setAttribute('aria-label','전송 문자열');
    text.spellcheck = false;
    enabled.setAttribute('aria-label','사용');
    const status = node('small','','keymap-row-hint');
    const updateStatus = () => {
      if (r.parentElement) clearKeyError();
      status.textContent = !key.value.trim() && !text.value ? '키 조합을 입력하세요.' : mappingStatus({enabled:enabled.checked, text:text.value});
    };
    // A single-line input silently removes line breaks on paste. Keep them as visible escape sequences.
    text.addEventListener('paste', event => {
      const paste = event.clipboardData?.getData('text/plain');
      if (/[\r\n]/.test(paste || '')) {
        event.preventDefault();
        text.setRangeText(displayKeyText(paste), text.selectionStart, text.selectionEnd, 'end');
        updateStatus();
      }
    });
    enabled.addEventListener('change', updateStatus);
    key.addEventListener('input', updateStatus);
    text.addEventListener('input', updateStatus);
    updateStatus();
    const remove = button('삭제', () => {
      clearKeyError();
      const next = r.nextElementSibling || r.previousElementSibling;
      r.remove();
      (keyInputs.get(next)?.key || addKeyButton).focus();
    },'text-button');
    keyInputs.set(r, {key, text, enabled, original, display});
    r.append(enabled, key, text, remove, status);
    keyRows.append(r);
    return key;
  }
  const addKeyButton = button('키 매핑 추가', () => {
    if (keyRows.children.length >= KEYMAP_LIMITS.entries) {
      keymap.error.textContent = '키 매핑은 최대 ' + KEYMAP_LIMITS.entries + '개까지 등록할 수 있습니다.';
      return;
    }
    clearKeyError();
    addKey().focus();
  });
  keymap.body.append(addKeyButton);
  keymap.body.append(node('p','끄면 기본 키가 동작합니다. 켠 상태에서 값을 비우면 키 입력을 무시합니다.','field-hint'));
  function updateInheritance(){
    clearKeyError();
    const inherited=scope.value!=='global'&&inherit.checked;
    scopeHint.textContent=inherited?'상속 중 · 전체 키 매핑 (읽기 전용)':scope.value==='global'?'모든 세션의 기본 키 매핑':'이 세션에서 재정의 · 같은 키는 우선 적용, 나머지는 전체 키 매핑 사용';
    keyRows.hidden=inherited;inheritedRows.hidden=!inherited;addKeyButton.disabled=inherited;
    keyRows.querySelectorAll('input,button').forEach(n=>n.disabled=inherited);
    inheritedRows.replaceChildren();
    if(inherited){
      for(const row of state.settings.keymap||[]){const r=node('div',undefined,'keymap-row');r.append(node('span',row.enabled===false?'해제':'사용'),node('span',row.key),node('code',displayKeyText(row.text || '') || '(빈 문자열)'),node('span',''),node('small',mappingStatus(row),'keymap-row-hint'));inheritedRows.append(r);}
      if(!inheritedRows.children.length)inheritedRows.append(node('p','등록된 전체 키 매핑이 없어 기본 키 동작을 사용합니다.','field-hint'));
    }
  }
  function scopeCatalog(refresh = false) {
    const rows=Array.isArray(state.sessions)?state.sessions:[], version=state.sessionsVersion??state.dataVersion??state.version;
    if(catalog && catalog.rows===rows && catalog.version===version && catalog.length===rows.length && (!refresh || version!=null)) return catalog;
    const sessions=[],byId=new Map();
    for(let i=0;i<rows.length;i++){
      const session=rows[i];
      if(session.sharedSourceId)continue;
      const entry={index:i,id:session.id,name:session.name,search:String(session.name??'').toLocaleLowerCase()};
      sessions.push(entry);
      // Match the old find() result when duplicate IDs are present in old data.
      if(!byId.has(session.id))byId.set(session.id,entry);
    }
    catalog={rows,version,length:rows.length,sessions,byId};
    return catalog;
  }
  function renderScopeOptions(selected = scope.value) {
    const data=scopeCatalog();
    const large=data.sessions.length>KEYMAP_SCOPE_LIMIT;
    scopeSearchLabel.hidden=scopeResults.hidden=!large;
    const query=large?scopeSearch.value.trim().toLocaleLowerCase():'';
    if(renderedScope?.data===data && renderedScope.query===query && renderedScope.selected===selected){
      if(scope.value!==selected)scope.value=selected;
      return;
    }
    const visible=[];
    const pinned = selected === 'global' ? null : data.byId.get(selected) || {id:selected, name:'삭제된 세션'};
    let count=0, containsSelection=false;
    for(const entry of data.sessions){
      if(query&&!entry.search.includes(query))continue;
      count++;
      if(visible.length>=KEYMAP_SCOPE_LIMIT)continue;
      visible.push(entry);
      if(entry.id===selected)containsSelection=true;
    }
    if(pinned&&!containsSelection){
      if(visible.length===KEYMAP_SCOPE_LIMIT)visible.pop();
      visible.unshift(pinned);
    }
    scope.replaceChildren(new Option(globalScope,'global'),...visible.map(entry=>new Option(entry.name,entry.id)));
    scope.value=pinned?selected:'global';
    scopeResults.textContent=large
      ? (count>KEYMAP_SCOPE_LIMIT
        ? `${count}개 일치 · 최대 ${KEYMAP_SCOPE_LIMIT}개 표시. 검색어를 좁혀 보세요.`
        : `${count}개 일치`)
      : '';
    renderedScope={data,query,selected:scope.value};
  }
  let keyTarget;
  function scopeSession(id) {
    const data = scopeCatalog(), entry = data.byId.get(id), item = entry && data.rows[entry.index];
    return id !== 'global' && item?.id === id && !item.sharedSourceId ? item : null;
  }
  function keyDraft() {
    return JSON.stringify([inherit.checked, ...[...keyRows.children].map(row => {
      const {key, text, enabled} = keyInputs.get(row);
      return [key.value, text.value, enabled.checked];
    })]);
  }
  function loadKeyRows() {
    const id = scope.value, session = scopeSession(id);
    if (id !== 'global' && !session) {
      renderScopeOptions(keyTarget.id);
      keymap.error.textContent = '세션을 찾을 수 없습니다. 적용 대상을 확인하세요.';
      return;
    }
    const mapping = session ? session.keymap : state.settings.keymap;
    inheritLabel.classList.toggle('hidden', !session);
    inherit.checked = !!session && mapping == null;
    keyRows.replaceChildren();
    for (const row of mapping || []) addKey(row);
    if (!keyRows.children.length) addKey();
    keyTarget = {id, name:session?.name, updatedAt:session?.updatedAt,
      mapping:JSON.stringify(mapping ?? null), draft:keyDraft()};
    updateInheritance();
    keymap.error.textContent = '';
  }
  function prepareKeymap() {
    clearKeyError();
    const {id, name, updatedAt, mapping} = keyTarget;
    const session = scopeSession(id);
    if (scope.value !== id || (id !== 'global' && (!session || session.name !== name || session.updatedAt !== updatedAt)) ||
        JSON.stringify((session ? session.keymap : state.settings.keymap) ?? null) !== mapping) {
      keymap.error.textContent = '세션 또는 키 매핑이 변경되었습니다. 편집 내용을 확인한 뒤 창을 다시 여세요.';
      scope.focus();
      return null;
    }
    const values = [], seen = new Set();
    let total = 0, index = 0;
    if (!session || !inherit.checked) for (const row of keyRows.children) {
      index++;
      const {key, text, enabled, original, display} = keyInputs.get(row);
      const fail = (input, reason) => {
        keymap.error.textContent = index + '번째 키 매핑 · ' + reason;
        invalidField = input;
        input.setAttribute('aria-invalid','true');
        input.setAttribute('aria-errormessage',keymap.error.id);
        input.focus();
        return null;
      };
      const value = {key:key.value.trim(), text:text.value === display ? original : text.value, enabled:enabled.checked};
      if (!value.key && !value.text) continue;
      if (!value.key) return fail(key, '키 조합을 입력하세요.');
      if (value.text.length > KEYMAP_LIMITS.textLength) return fail(text, '전송 문자열을 4,096자 이내로 줄여 주세요.');
      total += value.text.length;
      if (total > KEYMAP_LIMITS.totalTextLength) return fail(text, '전체 전송 문자열을 65,536자 이내로 줄여 주세요.');
      let normalized;
      try { [normalized] = normalizeKeymap([value]); }
      catch (error) {
        if (/reserved/.test(error.message)) return fail(key, '앱에서 사용하는 단축키입니다. 다른 키 조합을 선택하세요.');
        if (/escape|send text/.test(error.message)) return fail(text, '제어 문자 표기를 확인하세요. 예를 들어 Enter는 \\r로 입력합니다.');
        return fail(key, '지원하는 키 조합을 입력하세요. 예를 들어 Ctrl+F2를 사용할 수 있습니다.');
      }
      if (seen.has(normalized.key)) return fail(key, '이미 등록한 키 조합입니다. 중복된 항목을 확인하세요.');
      seen.add(normalized.key);
      values.push(normalized);
    }
    if (!session) return () => api.saveSettings({keymap:values}, {expectedKeymap:JSON.parse(mapping)});
    const changes = {id, ...(updatedAt && {expectedUpdatedAt:updatedAt}), keymap:inherit.checked ? null : values};
    return () => api.saveSession(changes);
  }
  const keyDirty = () => keyTarget.draft !== keyDraft();
  function confirmInheritance() {
    const {id, name, mapping} = keyTarget;
    if (id === 'global' || !inherit.checked) return true;
    const count = JSON.parse(mapping)?.length || 0;
    const edited = keyDirty() && [...keyRows.children].some(row => {
      const {key, text} = keyInputs.get(row);
      return key.value.trim() || text.value;
    });
    if (!count && !edited) return true;
    return message('전체 키 매핑을 상속할까요?', name + ' 세션의 ' +
      (count ? '개별 키 매핑 ' + count + '개와 편집 내용이 삭제됩니다.' : '개별 키 매핑 편집 내용이 사라집니다.'),
      {confirm:true, danger:true, action:'전체 키 매핑 사용'});
  }
  const keyEditor = savedEditor(keymap, {dirty:keyDirty, prepare:prepareKeymap, confirmWrite:confirmInheritance,
    success:'키 매핑이 적용되었습니다.'});
  scope.addEventListener('change', async () => {
    const next = scope.value;
    if (next === keyTarget.id) return;
    if (!keyEditor.editable()) { scope.value = keyTarget.id; return; }
    if (keyDirty()) {
      scope.value = keyTarget.id;
      try {
        if (!await keyEditor.discard('변경 내용 버리고 전환')) return;
      } catch (error) { showError(error); return; }
      renderScopeOptions(next);
    }
    loadKeyRows();
    scope.focus();
  });
  inherit.addEventListener('change', updateInheritance);
  scopeSearch.addEventListener('compositionstart',()=>{composingScope=true;});
  scopeSearch.addEventListener('compositionend',()=>{composingScope=false;renderScopeOptions();});
  scopeSearch.addEventListener('input',event=>{if(!composingScope&&!event.isComposing)renderScopeOptions();});
  scopeSearch.addEventListener('keydown',event=>{
    if(composingScope||event.isComposing||event.keyCode===229)return;
    if(event.key==='Enter'||event.key==='ArrowDown'){event.preventDefault();scope.focus();}
  });
  const automation=dialog('automation-dialog','명령 자동화'),name=input('name','장비 점검'),steps=node('div',undefined,'automation-steps'),destination=input('outputFile');destination.readOnly=true;
  const hint=node('p','','field-hint'),status=node('output','','automation-status');status.setAttribute('aria-live','polite');
  const empty = node('p','단계 추가로 명령을 작성하거나 불러오기로 기존 작업을 열어 주세요.','automation-empty field-hint');
  let importedName;
  name.addEventListener('input', () => { importedName = undefined; });
  automation.body.append(hint,label('작업 이름',name),steps,empty);
  const types=[['sendLine','명령 전송'],['send','전송 (Enter 없음)'],['waitFor','문자 대기'],['expectSend','대기 후 응답'],['capture','결과 읽기'],['sleep','잠시 대기']];
  function stepField(name,value){
    // A single-line input silently joins pasted lines, even in a new command.
    const area = node('textarea');
    area.name = name;
    area.value = value;
    area.autocomplete = 'off';
    area.spellcheck = false;
    const fit = () => {
      const rows = Math.min(4, 1 + (area.value.match(/\n/g)?.length || 0));
      if (area.rows !== rows) area.rows = rows;
    };
    fit();
    area.addEventListener('input',fit);
    return area;
  }
  function stepValue(field,original){
    // Textareas expose LF even for CR and CRLF. Keep imported separators in order.
    const endings=String(original).match(/\r\n|[\r\n]/g)||[];
    let index=0;
    return field.value.replace(/\n/g,()=>endings[index++]??'\n');
  }
  const utf8 = new TextEncoder();
  class FlowIssue extends Error {
    constructor(message, field) { super(message); this.field = field; }
  }
  function stepCount(list) {
    let count = 0;
    for (const step of list) {
      count++;
      if (step?.type === 'if') count += stepCount(step.then || []) + stepCount(step.else || []);
    }
    return count;
  }
  function renumberSteps(focus) {
    const rows = [...steps.children];
    rows.forEach((row, i) => row.numberStep(i + 1, rows.length));
    empty.hidden = rows.length > 0;
    if (focus) focusStep(focus);
  }
  function focusStep(focus) {
    if (focus) {
      focus.focus({preventScroll:true});
      focus.scrollIntoView({block:'nearest'});
    }
  }
  function addStep(step = {type:'sendLine'}, imported = false, parent = steps) {
    const row = node('div',undefined,'automation-step'), kind = select('type',types,step.type);
    row.setAttribute('role','group');
    const editable = () => types.some(([type]) => type === kind.value);
    if (!editable()) {
      kind.add(new Option(step.type === 'respond' ? '불러온 응답 분기' : '불러온 조건 분기',step.type));
      kind.value = step.type;
    }
    // A literal takes precedence over a regex. Keep imported wrappers, tokens and flags.
    const key = typeof step.pattern?.literal === 'string' ? 'literal' : typeof step.pattern?.regex === 'string' ? 'regex' : null;
    const source = key ? step.pattern[key] : typeof step.pattern === 'string' ? step.pattern : '';
    const text = stepField('text',step.text || ''), pattern = stepField('pattern',source);
    const ms = step.type === 'sleep' ? (step.durationMs ?? 0) : (step.timeoutMs ?? (imported ? 30000 : 10000));
    const timeout = input('timeout',String(ms / 1000),'number'), enter = input('sendLine','1','checkbox');
    enter.checked = step.type === 'expectSend' && step.sendLine === true;
    const initial = {text:text.value, pattern:pattern.value, timeout:timeout.value, enter:enter.checked};
    timeout.min = '0'; timeout.max = '300'; timeout.step = '.001';
    const title = key === 'regex' ? '기다릴 정규식' + (step.pattern.flags ? ' (' + step.pattern.flags + ')' : '') : '기다릴 문자';
    const response = label('보낼 명령 / 응답',text), expect = label(title,pattern), seconds = label('대기 시간 (초)',timeout);
    const sendEnter = label('Enter 전송',enter);
    sendEnter.className = 'check-label'; sendEnter.prepend(enter);
    const fields = node('div',undefined,'automation-fields');
    fields.append(expect,response,seconds,sendEnter);
    seconds.className = 'automation-time';
    const same = () => imported && kind.value === step.type;
    const hasText = () => ['send','sendLine','expectSend'].includes(kind.value);
    const hasPattern = () => ['waitFor','expectSend','capture'].includes(kind.value);
    const hasTimeout = () => hasPattern() || kind.value === 'sleep' || (same() && editable() && step.waitFor !== undefined);
    const update = () => {
      response.classList.toggle('hidden',!hasText());
      text.placeholder = kind.value === 'sendLine' ? '비우면 Enter만 전송' : '';
      expect.classList.toggle('hidden',!hasPattern());
      seconds.classList.toggle('hidden',!hasTimeout());
      timeout.disabled = !hasTimeout();
      sendEnter.classList.toggle('hidden',kind.value !== 'expectSend');
      fields.classList.toggle('hidden',!editable());
    };
    let index;
    row.readStep = () => {
      const fail = (field, message) => { throw new FlowIssue(index + '단계 · ' + message, field); };
      const result = same() ? structuredClone(step) : {type:kind.value};
      if (!editable()) {
        forEachInput(result, ({text}, enter) => {
          if (!fitsInput(text, enter)) fail(kind,'불러온 분기의 응답이 Enter를 포함해 너무 깁니다. 원본 파일에서 응답을 나누어 주세요.');
        });
        return result;
      }
      if (hasPattern()) {
        const value = stepValue(pattern,source);
        if (!value) fail(pattern,title + ' 항목을 입력해 주세요.');
        if (utf8.encode(value).length > 2048) fail(pattern,title + ' 항목을 더 짧게 입력해 주세요.');
        if (key === 'regex') {
          try { new RegExp(value, step.pattern.flags); }
          catch { fail(pattern,'정규식 형식을 확인해 주세요.'); }
        }
        if (!same() || pattern.value !== initial.pattern) result.pattern = key ? {...step.pattern,[key]:value} : value;
      }
      if (hasText()) {
        const value = stepValue(text,step.text);
        const appendEnter = kind.value === 'sendLine' || (kind.value === 'expectSend' && enter.checked);
        if (!fitsInput(value,appendEnter)) fail(text,appendEnter
          ? 'Enter를 포함하면 너무 깁니다. 명령이나 응답을 나누어 입력해 주세요.'
          : '명령이나 응답을 나누어 입력해 주세요.');
        if (!same() || text.value !== initial.text) result.text = value;
      }
      if (kind.value === 'expectSend' && enter.checked !== initial.enter) result.sendLine = enter.checked;
      if (hasTimeout()) {
        if (!timeout.value || !timeout.validity.valid) fail(timeout,'대기 시간은 0~300초 사이로 소수점 셋째 자리까지 입력해 주세요.');
        if (!same() || timeout.value !== initial.timeout) {
          result[kind.value === 'sleep' ? 'durationMs' : 'timeoutMs'] = Math.round(timeout.valueAsNumber * 1000);
        }
      }
      return result;
    };
    const number = node('span',undefined,'automation-number'), actions = node('div',undefined,'automation-actions');
    function action(title, glyph, run) {
      const control = button(glyph,run,'text-button');
      control.title = title;
      control.setAttribute('aria-label',title);
      actions.append(control);
      return control;
    }
    const up = action('위로 이동','↑',() => {
      row.previousElementSibling?.before(row);
      renumberSteps(index === 2 ? down : up);
    });
    const down = action('아래로 이동','↓',() => {
      row.nextElementSibling?.after(row);
      renumberSteps(index === steps.children.length - 1 ? up : down);
    });
    action('복제','복제',() => withFlowDialog(() => {
      const clone = addStep(row.readStep(), true);
      row.after(clone);
      renumberSteps();
      return clone.querySelector('select');
    }));
    action('삭제','삭제',() => {
      const next = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      renumberSteps(next?.querySelector('select') || add);
    });
    row.numberStep = (n, total) => {
      index = n;
      number.textContent = n;
      row.setAttribute('aria-label', n + '단계');
      up.disabled = n === 1;
      down.disabled = n === total;
    };
    if (parent === steps && parent.children.length >= 1000) throw new FlowIssue('자동화는 1,000단계까지 추가할 수 있습니다.');
    kind.addEventListener('change',update);
    row.append(number,label('동작',kind),fields,actions);
    parent.append(row);
    update();
    return row;
  }
  const outputRow = node('div',undefined,'input-with-button');
  outputRow.append(destination, button('저장 위치…', () => withFlowDialog(async () => {
    const target = editorTarget;
    assertTarget(target);
    const path = await api.chooseAutomationOutput();
    if (!path) return;
    assertTarget(target);
    setDestination(target, path);
  })), button('해제', () => setDestination(editorTarget, ''), 'text-button'));
  const tools = node('div',undefined,'automation-tools');
  automation.f.noValidate = true;
  async function withFlowDialog(operation) {
    if (automation.f.inert) return;
    const origin = document.activeElement;
    let focus;
    automation.error.textContent = '';
    automation.f.inert = true;
    try { focus = await operation(); }
    catch (error) {
      automation.error.textContent = automationFailure(error);
      if (error instanceof FlowIssue) focus = error.field;
    } finally {
      automation.f.inert = false;
      if (automation.d.open) {
        if (focus?.isConnected && automation.f.contains(focus)) focusStep(focus);
        else if (origin?.isConnected && automation.f.contains(origin)) origin.focus({preventScroll:true});
      }
    }
  }
  automation.d.addEventListener('cancel', event => { if (automation.f.inert) event.preventDefault(); });
  const add = button('단계 추가',() => withFlowDialog(() => {
    const select = addStep().querySelector('select');
    renumberSteps();
    return select;
  }));
  tools.append(add,button('불러오기…',()=>withFlowDialog(async()=>{
    const flow = await api.openAutomationFlow();
    if (!flow) return;
    // Build the entire replacement away from the live editor. A late malformed
    // row must leave all existing fields and their original JSON intact.
    const next = document.createDocumentFragment();
    if (!Array.isArray(flow.steps)) throw new FlowIssue('자동화 작업 파일 형식이 올바르지 않습니다.');
    for (const step of flow.steps) {
      if (!step || typeof step.type !== 'string' || !step.type) throw new FlowIssue('자동화 단계가 올바르지 않습니다. 파일을 확인해 주세요.');
      addStep(step,true,next);
    }
    importedName = flow.name;
    name.value = importedName ?? '장비 점검';
    steps.replaceChildren(next);
    renumberSteps();
  })),button('저장…',()=>withFlowDialog(async()=>{
    let flow;
    try { flow = readFlow(); }
    catch (error) {
      if (error instanceof FlowIssue) throw new FlowIssue('저장하지 않았습니다. ' + error.message, error.field);
      throw error;
    }
    if (await api.saveAutomationFlow(flow)) toast('자동화 작업을 저장했습니다.');
  })));
  automation.body.append(tools,label('결과 저장 파일 (선택)',outputRow),status);automation.submit.textContent='현재 탭에서 실행';
  // Hold the original connection object as well as the id. Reconnecting a tab
  // can reuse the object, and a workspace restore can replace it entirely.
  let editorTarget;
  const jobs = new WeakMap();
  const destinations = new WeakMap();
  function activeTarget() {
    const c = state.connections.get(state.active);
    if (!c || !c.host || state.emptyWorkspace || c.status !== 'connected') {
      throw new FlowIssue('자동화할 연결된 탭을 선택해 주세요.');
    }
    const [target] = snapshotRecipients([c]);
    assertTarget(target);
    return target;
  }
  function targetChanged(target) {
    const c = target.record;
    return state.emptyWorkspace || state.active !== target.id || state.connections.get(target.id) !== c ||
      recipientChanged(target) || c.closing || c.manualDisconnect || c.reconnecting || c.reconnectOperation;
  }
  function assertTarget(target) {
    if (targetChanged(target)) throw new FlowIssue('연결 대상이 바뀌었습니다. 창을 닫고 실행할 탭에서 다시 열어 주세요.');
    if (isSensitiveConnection(target.record)) throw new FlowIssue('인증이나 민감 입력을 마친 후 자동화를 실행해 주세요.');
  }
  function assertAvailable(target) {
    assertTarget(target);
    if (target.record.automationRunning) throw new FlowIssue('이 탭에서 실행 중인 자동화를 먼저 마치거나 중지해 주세요.');
  }
  async function approveRun(target, title, description) {
    assertAvailable(target);
    const confirmed = await message(title, target.label + '\n' + description, {
      confirm: true, action: '실행',
      previewUnsafe: () => targetChanged(target) || isSensitiveConnection(target.record)
    });
    assertAvailable(target);
    return confirmed;
  }
  function setDestination(target, path) {
    if (path) destinations.set(target.record, {id:target.id, path});
    else destinations.delete(target.record);
    destination.value = path;
    destination.title = path;
  }
  function readFlow() {
    const title = importedName ?? name.value;
    if (utf8.encode(title).length > 256) throw new FlowIssue('작업 이름을 더 짧게 입력해 주세요.',name);
    if (!steps.children.length) throw new FlowIssue('실행할 단계를 추가해 주세요.',add);
    const list = [...steps.children].map(row=>row.readStep());
    if (stepCount(list) > 1000) throw new FlowIssue('조건 분기를 포함해 1,000단계 이내로 나누어 주세요.');
    return {name:title,steps:list};
  }
  // Summarise the wire behaviour without copying response text or captured data
  // into the confirmation. A branch may contain several possible replies.
  function forEachInput(step, visit) {
    switch (step.type) {
      case 'if':
        for (const child of step.then) forEachInput(child, visit);
        for (const child of step.else || []) forEachInput(child, visit);
        break;
      case 'respond':
        for (const item of step.cases) visit(item, item.sendLine === true);
        break;
      case 'send': case 'sendLine': case 'expectSend':
        visit(step, step.type === 'sendLine' || (step.type === 'expectSend' && step.sendLine === true));
    }
  }
  function reviewFlow(flow, path) {
    const lines = [(flow.name.trim().replace(/[\r\n]+/g,' ') || '이름 없는 작업') + ' · ' + flow.steps.length + '단계'];
    if (flow.steps.some(step => step.type === 'if' || step.type === 'respond')) {
      lines.push('불러온 조건 분기에 따라 다른 명령이나 응답을 보낼 수 있습니다.');
    }
    const notices = [];
    flow.steps.forEach((step,i) => {
      const details = new Set();
      forEachInput(step, ({text,waitFor}, enter) => {
        if (!text) details.add(enter ? 'Enter만 전송' : '전송할 문자 없음');
        if (/[\r\n]/.test(text)) {
          details.add('여러 줄 전송');
          if (enter) details.add(/[\r\n]$/.test(text) ? '마지막 줄바꿈 뒤 Enter 추가' : '마지막에 Enter 추가');
        }
        if (/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) details.add('제어 문자 포함');
        if (TOKEN.test(text)) details.add('앞서 읽은 값 사용');
        if (waitFor !== undefined) details.add('전송 후 응답 대기');
      });
      if (details.size) notices.push((i+1) + '단계 · ' + [...details].join(', '));
    });
    lines.push(...notices.slice(0,6));
    if (notices.length > 6) lines.push('그 외 ' + (notices.length - 6) + '단계도 전송 내용을 확인해 주세요.');
    lines.push(path ? '장비 출력을 다음 파일에 저장합니다. 기존 파일은 교체됩니다.\n' + path : '결과 파일을 따로 저장하지 않습니다.');
    return lines.join('\n');
  }
  const reasons = {
    ERR_AUTOMATION_FILE_MISSING:'선택한 파일을 찾을 수 없습니다. 위치를 확인한 뒤 다시 선택해 주세요.',
    ERR_AUTOMATION_FOLDER_MISSING:'저장할 폴더를 찾을 수 없습니다. 다른 위치를 선택해 주세요.',
    ERR_AUTOMATION_FILE_TYPE:'일반 파일을 선택해 주세요. 폴더와 바로 가기는 사용할 수 없습니다.',
    ERR_AUTOMATION_FILE_PROTECTED:'SessionDock에서 사용 중인 파일입니다. 다른 이름이나 위치를 선택해 주세요.',
    ERR_AUTOMATION_FILE_SPACE:'저장 공간이 부족합니다. 공간을 확보한 뒤 다시 시도해 주세요.',
    ERR_AUTOMATION_FILE_ACCESS:'파일과 폴더의 접근 권한을 확인한 뒤 다시 시도해 주세요.',
    ERR_AUTOMATION_FILE_BUSY:'다른 작업에서 사용 중인 파일입니다. 잠시 후 다시 시도해 주세요.',
    ERR_AUTOMATION_FILE_READ:'파일을 읽지 못했습니다. 파일 상태를 확인한 뒤 다시 시도해 주세요.',
    ERR_AUTOMATION_FILE_WRITE:'파일을 저장하지 못했습니다. 다른 이름이나 위치를 선택해 주세요.',
    ERR_AUTOMATION_DISCONNECTED:'장비 연결이 끊겼습니다. 연결 상태를 확인해 주세요.',
    ERR_AUTOMATION_TIMEOUT:'대기 시간이 지났습니다. 장비 응답과 대기 시간을 확인해 주세요.',
    ERR_AUTOMATION_LIMIT:'작업 크기나 실행 한도를 넘었습니다. 단계를 나누어 주세요.',
    ERR_AUTOMATION_VALIDATION:'단계별 입력과 대기 시간을 확인해 주세요.',
    ERR_AUTOMATION_INPUT:'명령을 보내지 못했습니다. 장비에서 실행 여부를 확인해 주세요.',
    ERR_AUTOMATION_OUTPUT:'결과를 저장하지 못했습니다. 저장 위치와 파일 변경 여부를 확인해 주세요.',
    ERR_AUTOMATION_PYTHON:'Python 스크립트 실행에 실패했습니다. 파일과 실행 환경을 확인해 주세요.',
    ERR_AUTOMATION_PROTOCOL:'장비 또는 스크립트의 응답을 처리하지 못했습니다.',
    ERR_AUTOMATION_TOKEN:'앞선 단계에서 필요한 값을 읽지 못했습니다.'
  };
  function automationFailure(error) {
    if (error instanceof FlowIssue) return error.message;
    const message = String(error?.message || '').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
    const code = error?.code || message.match(/^(?:Error: )?([A-Z_]+)(?=:|$)/)?.[1];
    if (Object.hasOwn(reasons, code)) return reasons[code];
    if (['자동화 단계가 올바르지 않습니다. 파일을 확인해 주세요.', '자동화 작업 파일 형식이 올바르지 않습니다.',
      '스크립트는 1MB 이하로 줄인 .py 파일을 선택하세요.', '결과 저장 위치를 먼저 선택해 주세요.', '실행할 Python 파일을 먼저 선택해 주세요.',
      '자동화 작업을 저장하지 않았습니다. 작업 이름(UTF-8 256바이트 이내), 대기 문자와 단계 설정을 확인해 주세요.',
      '자동화 작업 파일이 너무 큽니다.', '자동화 작업이 너무 큽니다.'].includes(message)) return message;
    if (['EACCES','EPERM','EROFS'].includes(code)) return reasons.ERR_AUTOMATION_FILE_ACCESS;
    if (['ENOSPC','EDQUOT'].includes(code)) return reasons.ERR_AUTOMATION_FILE_SPACE;
    if (code === 'ENOENT') return '선택한 파일이나 폴더를 찾을 수 없습니다. 위치를 다시 확인해 주세요.';
    return '자동화 작업을 처리하지 못했습니다. 단계와 선택한 파일을 확인해 주세요.';
  }
  automation.f.addEventListener('submit', event => {
    event.preventDefault();
    withFlowDialog(async () => {
      const target = editorTarget, flow = readFlow(), path = destination.value;
      if (!await approveRun(target, '명령 자동화 실행', reviewFlow(flow,path))) return;
      assertAvailable(target);
      await api.startAutomation({connectionId:target.id, ...flow, outputFile:path||undefined});
      // Running and terminal events may both arrive before the invoke response.
      // Only events update job state, including synchronous failures.
      setDestination(target, '');
      automation.d.close();
    });
  });
  const sharedCredential = dialog('shared-credential-dialog','공유 목록의 공통 계정');
  const sharedSelect = select('credentialId', []), sharedName = node('p','');
  const sharedDefault = '세션에 지정된 계정 사용';
  let bindingTarget;
  sharedCredential.body.append(sharedName, node('p','이 PC에서 공유 목록의 SSH 세션에 연결할 때만 사용합니다.','field-hint'), label('공통 계정',sharedSelect));
  const bindingEditor = savedEditor(sharedCredential, {
    dirty: () => sharedSelect.value !== bindingTarget.previous,
    success:'공유 목록의 로컬 계정 설정을 저장했습니다.',
    prepare() {
      const {id, name, previous, choices} = bindingTarget;
      const source = state.sharedSources?.find(item => item.id === id);
      const credentialId = sharedSelect.value, expected = choices.get(credentialId);
      const current = state.credentials?.find(item => item.id === credentialId);
      if (!source || source.name !== name || (state.settings.sharedCredentialBindings?.[id] || '') !== previous ||
          (credentialId && (!expected || !current || current.name !== expected.name || current.updatedAt !== expected.updatedAt))) {
        sharedCredential.error.textContent = '공유 목록 또는 계정이 변경되었습니다. 최신 목록을 확인한 뒤 다시 선택하세요.';
        sharedSelect.focus();
        return null;
      }
      return () => api.bindSharedCredential({sourceId:id, credentialId}, {previous, sourceName:name, credential:expected});
    }
  });
  function openSharedCredential(source) {
    if (!bindingEditor.open()) return;
    const choices = new Map((state.credentials || []).map(({id, name, updatedAt}) => [id, {name, updatedAt}]));
    const previous = state.settings.sharedCredentialBindings?.[source.id] || '';
    bindingTarget = {id:source.id, name:source.name, previous, choices};
    sharedName.textContent = source.name;
    sharedSelect.replaceChildren(new Option(sharedDefault,''), ...[...choices].map(([id, item]) => new Option(item.name,id)));
    if (previous && !choices.has(previous)) sharedSelect.add(new Option('삭제된 계정', previous));
    sharedSelect.value = previous;
    sharedCredential.d.showModal();
    sharedSelect.focus();
  }
  async function openPython() {
    const target = activeTarget();
    assertAvailable(target);
    const script = await api.choosePythonScript();
    if (!script) return;
    const text = '이 PC에서 스크립트를 실행하고 장비에 명령을 보낼 수 있습니다. 신뢰하는 파일인지 확인해 주세요.\n' + script;
    if (!await approveRun(target, 'Python 스크립트 실행', text)) return;
    assertAvailable(target);
    try { await api.startPython({connectionId:target.id, scriptPath:script}); }
    catch (error) { throw new Error(automationFailure(error)); }
  }
  function openAutomation() {
    if (automation.d.open) return;
    editorTarget = activeTarget();
    const {record, id, label} = editorTarget;
    hint.textContent = '실행 대상 · ' + label;
    automation.error.textContent = '';
    const selected = destinations.get(record), job = jobs.get(record);
    setDestination(editorTarget, selected?.id === id ? selected.path : '');
    status.textContent = job?.connectionId === id ? job.text : '';
    automation.d.showModal();
  }
  async function cancelActive() {
    const id = state.active, c = state.connections.get(id);
    if (!c) return;
    const active = jobs.get(c);
    let jobId = active?.connectionId === id && active.running ? active.jobId : undefined;
    if (!jobId) {
      const list = await api.automationJobs();
      if (jobs.get(c) !== active || state.connections.get(id) !== c || c.id !== id) return;
      jobId = list.find(job=>job.connectionId===id)?.jobId;
    }
    if (!jobId || !await api.cancelAutomation(jobId)) toast(c.name + ' · 중지할 자동화가 없습니다.');
  }
  function onEvent(event) {
    const {connectionId, status:phase, step} = event, jobId = event.jobId || event.id;
    const c = state.connections.get(connectionId);
    if (!c || !jobId) return;
    const running = phase === 'running' || phase === 'started';
    const failed = phase === 'error' || phase === 'failed';
    if (!running && !failed && phase !== 'completed' && phase !== 'cancelled') return;
    const previous = jobs.get(c);
    if (previous?.connectionId === connectionId) {
      if (previous.jobId === jobId && !previous.running) return;
      if (previous.jobId !== jobId && !running) return;
    }
    const position = step > 0 ? step + '단계 · ' : '';
    const text = running ? position + '실행 중' : failed ? position + (reasons[event.code] || '자동화에 실패했습니다.') :
      phase === 'cancelled' ? '자동화를 중지했습니다.' : event.saved ? '자동화를 마치고 결과를 저장했습니다.' : '자동화가 완료되었습니다.';
    jobs.set(c, {connectionId, jobId, text, running});
    if (!!c.automationRunning !== running) {
      document.querySelectorAll('.terminal-tab').forEach(tab=>{
        if (tab.dataset.connectionId === connectionId) tab.classList.toggle('automation-running', running);
      });
    }
    c.automationRunning = running;
    if (editorTarget?.id === connectionId && editorTarget.record === c) status.textContent = text;
    if (!running) toast(c.name + ' · ' + text, failed);
  }
  return {
    openSharedCredential,
    openKeymap(){
      if (!keyEditor.open()) return;
      keymap.error.textContent='';composingScope=false;scopeSearch.value='';
      scopeCatalog(true);
      renderScopeOptions('global');loadKeyRows();keymap.d.showModal();
      keymap.body.scrollTop = 0;
      (scopeSearchLabel.hidden ? scope : scopeSearch).focus();
    },
    openAutomation, openPython, cancelActive, onEvent
  };
}
