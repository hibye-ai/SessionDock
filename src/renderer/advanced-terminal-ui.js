// User-selected terminal automation and keyboard mappings. No script runs on startup.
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
    const closeIcon=button('×',()=>d.close(),'icon-button');closeIcon.setAttribute('aria-label','닫기');
    error.setAttribute('role','alert');head.append(titleNode,closeIcon);
    const cancel=button('닫기',()=>d.close()),submit=node('button','저장','primary-button');submit.type='submit';foot.append(cancel,submit);f.append(head,body,error,foot);d.append(f);document.body.append(d);
    return {d,f,body,foot,error,submit};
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
  function addKey(row={}){
    const r=node('div',undefined,'keymap-row'),key=input('key',row.key||''),text=input('text',row.text||''),enabled=input('enabled','','checkbox');
    key.placeholder='예: Ctrl+F2';text.placeholder='예: show version\\r';enabled.checked=row.enabled!==false;key.maxLength=80;text.maxLength=4096;
    key.setAttribute('aria-label','키 조합');text.setAttribute('aria-label','전송 문자열');enabled.setAttribute('aria-label','사용');
    const status=node('small','','keymap-row-hint');
    const updateStatus=()=>{status.textContent=mappingStatus({enabled:enabled.checked,text:text.value});};
    enabled.addEventListener('change',updateStatus);text.addEventListener('input',updateStatus);updateStatus();
    r.append(enabled,key,text,button('삭제',()=>r.remove(),'text-button'),status);keyRows.append(r);
  }
  const addKeyButton=button('키 매핑 추가',()=>addKey());keymap.body.append(addKeyButton);
  keymap.body.append(node('p','끄면 기본 키가 동작합니다. 켠 상태에서 값을 비우면 키 입력을 무시합니다.','field-hint'));
  function updateInheritance(){
    const inherited=scope.value!=='global'&&inherit.checked;
    scopeHint.textContent=inherited?'상속 중 · 전체 키 매핑 (읽기 전용)':scope.value==='global'?'모든 세션의 기본 키 매핑':'이 세션에서 재정의 · 같은 키는 우선 적용, 나머지는 전체 키 매핑 사용';
    keyRows.hidden=inherited;inheritedRows.hidden=!inherited;addKeyButton.disabled=inherited;
    keyRows.querySelectorAll('input,button').forEach(n=>n.disabled=inherited);
    inheritedRows.replaceChildren();
    if(inherited){
      for(const row of state.settings.keymap||[]){const r=node('div',undefined,'keymap-row');r.append(node('span',row.enabled===false?'해제':'사용'),node('span',row.key),node('code',row.text||'(빈 문자열)'),node('span',''),node('small',mappingStatus(row),'keymap-row-hint'));inheritedRows.append(r);}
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
    const pinned=selected!=='global'?data.byId.get(selected):null;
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
  let keymapVersion;
  function loadKeyRows(){
    const data=scopeCatalog(), entry=data.byId.get(scope.value), candidate=entry&&data.rows[entry.index];
    const s=scope.value!=='global'&&candidate?.id===scope.value&&!candidate.sharedSourceId?candidate:null;
    keymapVersion=s?.updatedAt;
    const mapping=s?s.keymap:state.settings.keymap;
    inherit.closest('label').classList.toggle('hidden',!s);inherit.checked=!!s&&mapping==null;
    keyRows.replaceChildren();for(const row of mapping||[])addKey(row);if(!keyRows.children.length)addKey();
    updateInheritance();keymap.error.textContent='';
  }
  scope.addEventListener('change',loadKeyRows);inherit.addEventListener('change',updateInheritance);
  scopeSearch.addEventListener('compositionstart',()=>{composingScope=true;});
  scopeSearch.addEventListener('compositionend',()=>{composingScope=false;renderScopeOptions();});
  scopeSearch.addEventListener('input',event=>{if(!composingScope&&!event.isComposing)renderScopeOptions();});
  scopeSearch.addEventListener('keydown',event=>{
    if(composingScope||event.isComposing||event.keyCode===229)return;
    if(event.key==='Enter'||event.key==='ArrowDown'){event.preventDefault();scope.focus();}
  });
  keymap.f.addEventListener('submit',async event=>{event.preventDefault();keymap.submit.disabled=true;try{
    const values=[...keyRows.children].map(r=>({key:r.querySelector('[name=key]').value.trim(),text:r.querySelector('[name=text]').value,enabled:r.querySelector('[name=enabled]').checked})).filter(r=>r.key||r.text);
    if(scope.value==='global')await api.saveSettings({keymap:values});else await api.saveSession({id:scope.value,...(keymapVersion && {expectedUpdatedAt:keymapVersion}),keymap:inherit.checked?null:values});
    await refreshData();keymap.d.close();toast('키 매핑이 적용되었습니다.');
  }catch(error){keymap.error.textContent=error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');await refreshData().catch(showError);}finally{keymap.submit.disabled=false;}});

  const automation=dialog('automation-dialog','명령 자동화'),name=input('name','장비 점검'),steps=node('div',undefined,'automation-steps'),destination=input('outputFile');destination.readOnly=true;
  const hint=node('p','','field-hint'),status=node('output','','automation-status');status.setAttribute('aria-live','polite');
  automation.body.append(hint,label('작업 이름',name),steps);
  const types=[['sendLine','명령 전송'],['send','전송 (Enter 없음)'],['waitFor','문자 대기'],['expectSend','대기 후 응답'],['capture','결과 읽기'],['sleep','잠시 대기']];
  function stepField(name,value){
    // An <input> silently joins lines in imported commands and literal delimiters.
    if(!/[\r\n]/.test(value))return input(name,value);
    const area=node('textarea');area.name=name;area.value=value;return area;
  }
  function stepValue(field,original){
    // Textareas expose LF even for CR and CRLF. Keep imported separators in order.
    if(field.tagName!=='TEXTAREA')return field.value;
    const endings=String(original).match(/\r\n|[\r\n]/g)||[];
    let index=0;
    return field.value.replace(/\n/g,()=>endings[index++]??'\n');
  }
  function addStep(step={type:'sendLine'},imported=false,parent=steps){
    const r=node('div',undefined,'automation-step'),kind=select('type',types,step.type);
    const editable=()=>types.some(([type])=>type===kind.value);
    if(!editable()){kind.add(new Option('불러온 조건 분기',step.type));kind.value=step.type;}
    // Match AutomationService's literal-first interpretation. Keep the wrapper and its flags.
    const key=typeof step.pattern?.literal==='string'?'literal':typeof step.pattern?.regex==='string'?'regex':null;
    const source=key?step.pattern[key]:typeof step.pattern==='string'?step.pattern:'';
    const text=stepField('text',step.text||''),pattern=stepField('pattern',source);
    // The service defaults imported waits to 30s and sleeps to 0. New rows start at 10s.
    const ms=step.type==='sleep'?(step.durationMs??0):(step.timeoutMs??(imported?30000:10000));
    const timeout=input('timeout',String(ms/1000),'number');
    const initial={text:text.value,pattern:pattern.value,timeout:timeout.value};
    timeout.min='0';timeout.max='300';timeout.step='.001';text.maxLength=65536;pattern.maxLength=2048;
    const title=key==='regex'?'기다릴 정규식'+(step.pattern.flags?' ('+step.pattern.flags+')':''):'기다릴 문자';
    const response=label('보낼 명령 / 응답',text),expect=label(title,pattern),seconds=label('대기 시간 (초)',timeout);
    const hasText=()=>['send','sendLine','expectSend'].includes(kind.value);
    const hasPattern=()=>['waitFor','expectSend','capture'].includes(kind.value);
    const update=()=>{
      response.classList.toggle('hidden',!hasText());
      expect.classList.toggle('hidden',!hasPattern());
      seconds.classList.toggle('hidden',!editable());
      timeout.disabled=!editable();
    };
    r.readStep=()=>{
      // Only unsupported branches are opaque. Merge visible edits onto same-type imports;
      // preserve untouched JSON (including the original line endings).
      const same=imported&&kind.value===step.type;
      const result=same?structuredClone(step):{type:kind.value};
      if(!editable())return result;
      if(hasText()&&(!same||text.value!==initial.text))result.text=stepValue(text,step.text);
      if(hasPattern()&&(!same||pattern.value!==initial.pattern)){
        const value=stepValue(pattern,source);
        result.pattern=key?{...step.pattern,[key]:value}:value;
      }
      if(!same||timeout.value!==initial.timeout){
        result[kind.value==='sleep'?'durationMs':'timeoutMs']=Math.round(Number(timeout.value)*1000);
      }
      return result;
    };
    kind.addEventListener('change',update);r.append(label('동작',kind),response,expect,seconds,button('삭제',()=>r.remove(),'text-button'));parent.append(r);update();
  }
  const outputRow=node('div',undefined,'input-with-button');outputRow.append(destination,button('저장 위치…',async()=>{const path=await api.chooseAutomationOutput();if(path)destination.value=path;}),button('해제',()=>destination.value='','text-button'));
  const tools=node('div',undefined,'automation-tools');
  async function withFlowDialog(operation) {
    if (automation.f.inert) return;
    automation.f.inert = true;
    try { await operation(); }
    finally { automation.f.inert = false; }
  }
  automation.d.addEventListener('cancel', event => { if (automation.f.inert) event.preventDefault(); });
  tools.append(button('단계 추가',()=>addStep()),button('불러오기…',()=>withFlowDialog(async()=>{
    const flow = await api.openAutomationFlow();
    if (!flow) return;
    // Build the entire replacement away from the live editor. A late malformed
    // row must leave all existing fields and their original JSON intact.
    const next = document.createDocumentFragment();
    if (!Array.isArray(flow.steps)) throw new Error('자동화 작업 파일 형식이 올바르지 않습니다.');
    for (const step of flow.steps) {
      if (!step || typeof step.type !== 'string' || !step.type) throw new Error('자동화 단계가 올바르지 않습니다. 파일을 확인해 주세요.');
      addStep(step,true,next);
    }
    name.value = flow.name || '장비 점검';
    steps.replaceChildren(next);
  })),button('저장…',()=>withFlowDialog(async()=>{
    if (await api.saveAutomationFlow(readFlow())) toast('자동화 작업을 저장했습니다.');
  })));
  automation.body.append(tools,label('결과 저장 파일 (선택)',outputRow),status);automation.submit.textContent='현재 탭에서 실행';
  function active(){const c=state.connections.get(state.active);if(!c||c.status!=='connected')throw new Error('자동화할 연결된 탭을 선택해 주세요.');return c;}
  function current(c,id){return c.id===id&&state.connections.get(id)===c&&c.status==='connected'&&!c.closing&&!c.manualDisconnect&&!c.reconnecting&&!c.reconnectOperation;}
  function readFlow(){return {name:name.value.trim(),steps:[...steps.children].map(row=>row.readStep())};}
  automation.f.addEventListener('submit',async event=>{event.preventDefault();automation.submit.disabled=true;try{
    const c=active(),connectionId=c.id,flow=readFlow();
    if(!flow.steps.length)throw new Error('실행할 단계를 추가해 주세요.');
    if(!await message('명령 자동화 실행',`${c.name} · ${flow.steps.length}단계\n이 탭에서 명령을 실행합니다.`,{confirm:true,action:'실행'}))return;
    if(!current(c,connectionId))throw new Error('연결 대상이 바뀌었습니다. 다시 선택해 주세요.');
    const job=await api.startAutomation({connectionId,...flow,outputFile:destination.value||undefined});if(!current(c,connectionId))return;jobs.set(connectionId,typeof job==='string'?job:job.id||job.jobId);status.textContent='실행 중';automation.d.close();
  }catch(error){automation.error.textContent=error.message;}finally{automation.submit.disabled=false;}});
  const jobs=new Map();
  const sharedCredential=dialog('shared-credential-dialog','공유 목록의 공통 계정'),sharedSelect=select('credentialId', [['','세션에 지정된 계정 사용']]),sharedName=node('p','');let sharedSourceId='';
  sharedCredential.body.append(sharedName,node('p','이 PC에서 SSH로 연결할 때만 사용합니다.','field-hint'),label('공통 계정',sharedSelect));
  sharedCredential.f.addEventListener('submit',async event=>{event.preventDefault();sharedCredential.submit.disabled=true;try{await api.bindSharedCredential({sourceId:sharedSourceId,credentialId:sharedSelect.value});await refreshData();sharedCredential.d.close();toast('공유 목록의 로컬 계정 설정을 저장했습니다.');}catch(error){sharedCredential.error.textContent=error.message;}finally{sharedCredential.submit.disabled=false;}});
  async function openPython(){
    const c=active(),connectionId=c.id,script=await api.choosePythonScript();if(!script)return;
    if(!current(c,connectionId))throw new Error('연결 대상이 바뀌었습니다.');
    if(!await message('Python 스크립트 실행',`${c.name}\n${script}\n선택한 로컬 스크립트를 실행합니다.`,{confirm:true,action:'실행'}))return;
    if(!current(c,connectionId))throw new Error('연결 대상이 바뀌었습니다.');
    const job=await api.startPython({connectionId,scriptPath:script});if(!current(c,connectionId))return;jobs.set(connectionId,typeof job==='string'?job:job.id||job.jobId);toast('Python 스크립트를 실행했습니다.');
  }
  return {
    openSharedCredential(source){sharedSourceId=source.id;sharedName.textContent=source.name;sharedSelect.replaceChildren(new Option('세션에 지정된 계정 사용',''),...(state.credentials||[]).map(c=>new Option(c.name,c.id)));sharedSelect.value=state.settings.sharedCredentialBindings?.[source.id]||'';sharedCredential.error.textContent='';sharedCredential.d.showModal();},
    openKeymap(){
      keymap.error.textContent='';composingScope=false;scopeSearch.value='';
      scopeCatalog(true);
      renderScopeOptions('global');loadKeyRows();keymap.d.showModal();
    },
    openAutomation(){const c=active();hint.textContent=`실행 대상: ${c.name}`;automation.error.textContent='';if(!steps.children.length){addStep({type:'sendLine',text:'show version'});addStep({type:'waitFor',pattern:'#'});}automation.d.showModal();},
    openPython,
    async cancelActive(){const job=(await api.automationJobs()).find(job=>job.connectionId===state.active);const id=job?.jobId;if(!id){toast('현재 탭에 실행 중인 자동화가 없습니다.');return;}await api.cancelAutomation(id);},
    onEvent(event){
      const c=state.connections.get(event.connectionId);if(c)c.automationRunning=event.status==='running';
      document.querySelectorAll('.terminal-tab').forEach(tab=>{if(tab.dataset.connectionId===event.connectionId)tab.classList.toggle('automation-running',event.status==='running');});
      if(event.status==='running'||event.status==='started')jobs.set(event.connectionId,event.id||event.jobId);
      if(['completed','cancelled','error','failed'].includes(event.status)){jobs.delete(event.connectionId);status.textContent=event.status==='completed'?'완료':event.status==='cancelled'?'중지':'실패';toast(event.status==='completed'?'자동화가 완료되었습니다.':event.status==='cancelled'?'자동화를 중지했습니다.':event.message||'자동화를 완료하지 못했습니다.',['error','failed'].includes(event.status));}
    }
  };
}
