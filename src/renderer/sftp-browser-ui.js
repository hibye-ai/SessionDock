// Each directory read owns a view. File actions use that exact view and row,
// including after a menu, confirmation, native picker or network round trip.
export function installSftpBrowser({state,api,$,el,icon,button,showContextMenu,message,toast,showError,renderTransfers,renderTransferWarnings}) {
  const files=$('remote-files'), path=$('remote-path'), pathForm=$('remote-path-form');
  const dialog=$('remote-name-dialog'), nameInput=$('remote-name-input');
  const active=()=>state.connections.get(state.active);
  const available=c=>!!(state.files&&c&&active()===c&&state.active===c.id&&c.status==='connected'&&c.protocol!=='telnet');
  const current=v=>!!(v && view===v && v.id===v.connection.id && available(v.connection));
  const ready=v=>current(v)&&v.ready&&path.value===v.directory;
  const drafting=()=>current(view)&&!view.loading&&path.value!==view.prefs.path;
  // A directory entry is one component. Never interpret a server-provided
  // slash or a malformed name as a second path, even via a menu shortcut.
  const usable=entry=>typeof entry.name==='string' && !!entry.name.trim() && entry.name.isWellFormed()
    && !/[/\\\x00-\x1f\x7f]/.test(entry.name) && entry.name!=='.' && entry.name!=='..';
  const supported=entry=>['directory','symlink','file'].includes(entry.type);
  const stored=new WeakMap();
  let view, edit;
  function preferences(c) {
    // A reconnected tab may target a different server or account.
    let prefs=stored.get(c);
    if(!prefs || prefs.id!==c.id){
      prefs={id:c.id,path:'.',filter:'',showHidden:false,history:[],cursor:-1};
      stored.set(c,prefs);
    }
    return prefs;
  }
  function requireView(v,entry) {
    if (!ready(v) || (entry&&(!v.entries.includes(entry)||!usable(entry)))) throw Error('연결 또는 폴더가 변경되었습니다. 파일 목록에서 다시 선택해 주세요.');
  }
  function selectionControls() {
    const selected=ready(view)&&view.selected;
    $('remote-properties').disabled=!selected;
    $('remote-rename').disabled=$('remote-remove').disabled=!selected||!supported(selected);
  }
  function historyIndex(prefs,direction) {
    // An unreadable location doesn't replace the last successful visit.
    return direction<0 && prefs.path!==prefs.history[prefs.cursor]?prefs.cursor:prefs.cursor+direction;
  }
  function controls() {
    const enabled=ready(view), canRead=available(active())&&!view?.loading;
    const draft=drafting();
    path.disabled=pathForm.querySelector('button').disabled=!canRead;
    $('remote-refresh').disabled=!canRead||draft;
    $('remote-path-hint').hidden=!draft;
    files.inert=!!draft;
    for(const id of ['remote-upload','remote-parent','remote-mkdir','remote-hidden','remote-filter']) $(id).disabled=!enabled;
    const prefs=canRead&&!draft&&preferences(active());
    $('remote-back').disabled=!prefs||historyIndex(prefs,-1)<0;
    $('remote-forward').disabled=!prefs||historyIndex(prefs,1)>=prefs.history.length;
    $('remote-parent').disabled=!enabled||view.directory==='/';
    selectionControls();
  }
  function notice(text) {
    files.replaceChildren(el('div','busy-indicator',text));
    controls();
  }
  function leave() {
    view=null;
    if(dialog.open)dialog.close();
    edit=null;
    count.textContent='';
    files.replaceChildren();
  }
  function reset(c,closed=false) {
    if(c && c!==active())return;
    leave();
    const prefs=c&&preferences(c);
    filter.value=prefs?.filter||'';
    hidden.setAttribute('aria-pressed',String(!!prefs?.showHidden));
    path.value=prefs?.path||'.';
    renderTransfers();
    renderTransferWarnings(c);
    $('transfer-status').textContent=c?.transferStatus||'';
    if(closed&&available(c))notice('SFTP 채널이 닫혔습니다. 새로고침하면 다시 엽니다.');
    else if(c?.protocol==='telnet'||!c)notice('SFTP는 SSH 세션에서 사용할 수 있습니다.');
    else if(!available(c))notice(c.status==='connecting'?'연결을 기다리는 중…':'연결이 종료되었습니다. 재접속해 주세요.');
  }
  async function load(directory,{completed,cursor,focusList=false}={}) {
    const c=active();
    if (!state.files) return;
    const refresh=ready(view)&&(directory??view.directory)===view.directory ? {
      selected:view.selected, focused:document.activeElement===view.selectedRow, scroll:files.scrollTop,
    }:null;
    reset(c);
    if (!available(c))return;
    const prefs=preferences(c);
    prefs.path=directory??prefs.path;
    path.value=prefs.path;
    const v=view={connection:c,id:c.id,prefs,loading:true,ready:false};
    if (!c.transferStatus)$('transfer-status').textContent='파일을 두 번 클릭하거나 Enter를 눌러 다운로드하세요.';
    notice('파일 목록을 불러오는 중…');
    let result;
    try {
      result=await api.listDirectory(v.id,prefs.path);
    } catch(error) {
      if(!current(v))return;
      v.loading=false;
      if(completed)notice(completed+' 목록을 갱신하지 못했습니다. 새로고침해 주세요.');
      else {
        notice('파일 목록을 불러오지 못했습니다. 연결과 경로를 확인해 주세요.');
        showError(error);
      }
      return;
    }
    if(!current(v))return;
    path.value=prefs.path=v.directory=result.path;
    if(cursor!==undefined){
      prefs.cursor=cursor;
      prefs.history[cursor]=result.path;
    }else if(prefs.history[prefs.cursor]!==result.path){
      prefs.history.splice(prefs.cursor+1,Infinity,result.path);
      if(prefs.history.length>50)prefs.history.shift();
      prefs.cursor=prefs.history.length-1;
    }
    v.entries=result.entries.filter(e=>!['.','..'].includes(e.name)).sort((a,b)=>
      Number(b.type==='directory')-Number(a.type==='directory')||a.name.localeCompare(b.name));
    v.loading=false;
    v.ready=true;
    if(refresh?.selected)v.selected=v.entries.find(entry=>['name','type','size','permissions','mtime'].every(key=>entry[key]===refresh.selected[key]));
    controls();
    render(v);
    if(refresh){
      files.scrollTop=refresh.scroll;
      if(refresh.focused&&document.activeElement===document.body)v.selectedRow?.focus({preventScroll:true});
    }
    if(focusList&&document.activeElement===document.body)(files.querySelector('.remote-file:enabled')||path).focus();
  }
  async function sync(){
    if(!state.files || (current(view)&&(view.ready||view.loading)))return;
    return load();
  }
  function entryPath(v,entry){return v.directory.replace(/\/$/,'')+'/'+entry.name;}
  function select(v,entry,row){
    if(!ready(v)||!files.contains(row)||row.disabled||v.selectedRow===row)return;
    v.selectedRow?.classList.remove('selected');
    v.selectedRow?.setAttribute('aria-selected','false');
    v.selected=entry;
    v.selectedRow=row;
    row.classList.add('selected');
    row.setAttribute('aria-selected','true');
    selectionControls();
  }
  function render(v) {
    if(!ready(v))return;
    const query=v.prefs.filter.toLocaleLowerCase();
    const visible=v.prefs.showHidden?v.entries:v.entries.filter(e=>!e.name.startsWith('.'));
    const entries=query?visible.filter(e=>e.name.toLocaleLowerCase().includes(query)):visible;
    count.textContent=query?entries.length+' / '+visible.length:String(visible.length);
    const fragment=document.createDocumentFragment();
    v.selectedRow=null;
    for(const entry of entries){
      const row=el('button','remote-file '+entry.type);
      row.type='button';row.dataset.name=entry.name;
      row.disabled=!usable(entry);
      const limited=!supported(entry);
      row.setAttribute('aria-selected',String(v.selected===entry));
      if(v.selected===entry){row.classList.add('selected');v.selectedRow=row;}
      row.innerHTML=icon(entry.type==='directory'?'folder':'file');
      const detail=row.disabled?'이름 확인 필요':limited?'기타':entry.type==='directory'?'':entry.type==='symlink'?'링크':formatBytes(entry.size);
      row.append(el('span','remote-file-name',entry.name),el('span','remote-file-size',detail));
      row.title=entry.name+(row.disabled?' · 사용할 수 없는 파일 이름입니다.':limited?' · 특수 파일이거나 유형을 확인할 수 없습니다.':'');
      row.addEventListener('focus',()=>select(v,entry,row));
      row.addEventListener('click',()=>select(v,entry,row));
      row.addEventListener('dblclick',()=>{if(ready(v)&&!row.disabled&&!limited)open(v,entry).catch(showError);});
      row.addEventListener('contextmenu',event=>{
        event.preventDefault();
        if(!ready(v)||row.disabled)return;
        select(v,entry,row);
        showContextMenu(event,[['열기 / 다운로드',()=>open(v,entry),limited],['이름 변경…',()=>openName('rename',v,entry),limited],['속성…',()=>properties(v,entry)],null,
          ['파일 이름 복사',()=>api.writeClipboard(entry.name),false,{icon:'copy'}],['경로 복사',()=>api.writeClipboard(entryPath(v,entry)),false,{icon:'copy'}],
          ['현재 폴더 경로 복사',()=>api.writeClipboard(v.directory),false,{icon:'copy'}],null,
          ['삭제…',()=>remove(v,entry),limited,{icon:'close',danger:true}],null,['새 폴더…',()=>openName('mkdir',v)],['새로고침',()=>{requireView(v);return load();}]]);
      });
      fragment.append(row);
    }
    if(!v.selectedRow)v.selected=null;
    if(!entries.length)fragment.append(el('div','busy-indicator',v.entries.length?'조건에 맞는 파일이 없습니다.':'폴더가 비어 있습니다.'));
    files.replaceChildren(fragment);
    selectionControls();
  }
  async function open(v,entry){
    requireView(v,entry);
    const remote=entryPath(v,entry);
    if(!supported(entry))return;
    if(entry.type==='directory')return load(remote,{focusList:true});
    const result=await api.download(v.id,remote);
    if(result&&!result.cleanupIncomplete)toast('다운로드를 완료했습니다.');
  }
  function setPending(pending){
    dialog.querySelectorAll('button').forEach(node=>node.disabled=pending);
    nameInput.readOnly=pending;
    dialog.querySelector('[type=submit]').textContent=pending?'저장 중…':'저장';
  }
  function openName(kind,v,entry){
    requireView(v,entry);
    if(edit?.pending||dialog.open||(kind==='rename'&&(!entry||!supported(entry))))return;
    edit={kind,v,entry,pending:false};
    $('remote-name-title').textContent=kind==='mkdir'?'새 원격 폴더':'원격 이름 변경';
    nameInput.value=entry?.name||'';
    $('remote-name-error').textContent='';
    setPending(false);
    dialog.showModal();
    nameInput.focus();nameInput.select();
  }
  dialog.addEventListener('cancel',event=>{if(edit?.pending)event.preventDefault();});
  $('remote-name-form').addEventListener('submit',async event=>{
    event.preventDefault();
    const request=edit;
    if(!request||request.pending||!dialog.open)return;
    const {v,entry,kind}=request;
    request.pending=true;
    setPending(true);
    $('remote-name-error').textContent='';
    try{
      requireView(v,entry);
      if(kind==='mkdir')await api.createDirectory(v.id,v.directory,nameInput.value);
      else await api.renameRemote(v.id,entryPath(v,entry),nameInput.value,entry);
    }catch(error){
      if(edit===request&&dialog.open){
        $('remote-name-error').textContent=error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');
        request.pending=false;setPending(false);nameInput.focus();
      }else toast(v.connection.name+' · 원격 작업 결과를 확인하지 못했습니다. 파일 목록을 확인해 주세요.',true);
      return;
    }
    const completed=kind==='mkdir'?'폴더를 만들었습니다.':'이름을 변경했습니다.';
    if(edit!==request||!ready(v)){toast(v.connection.name+' · '+completed);return;}
    dialog.close();
    await load(v.directory,{completed});
  });
  async function remove(v,entry){
    requireView(v,entry);
    if(!entry||!supported(entry))return;
    const remote=entryPath(v,entry);
    if(!await message('원격 항목 삭제',remote+'\n\n'+(entry.type==='directory'?'비어 있는 폴더만 삭제합니다.':'이 항목을 삭제합니다.'),{confirm:true,danger:true,action:'삭제'}))return;
    requireView(v,entry);
    await api.removeRemote(v.id,remote,entry);
    if(ready(v)&&!dialog.open)await load(v.directory,{completed:'삭제했습니다.'});
    toast('삭제했습니다.');
  }
  async function properties(v,entry){
    requireView(v,entry);
    if(!entry)return;
    const remote=entryPath(v,entry);
    let info;
    try{info=await api.remoteProperties(v.id,remote);}
    catch(error){if(ready(v)&&!document.querySelector('dialog[open]'))throw error;return;}
    if(!ready(v)||document.querySelector('dialog[open]'))return;
    const type=({file:'파일',directory:'폴더',symlink:'심볼릭 링크',other:'기타'})[info.type]||info.type;
    const mode=typeof info.mode==='number'?(info.mode&0o7777).toString(8):'—';
    const modified=Number.isFinite(info.mtime)?new Date(info.mtime*1000).toLocaleString():'—';
    await message('원격 항목 속성',[remote,'유형: '+type,'크기: '+formatBytes(info.size),'권한: '+mode,'수정: '+modified].join('\n'));
  }
  async function upload(){
    const v=view;
    requireView(v);
    const c=v.connection,previous=c.latestTransferId;
    let result;
    try{result=await api.upload(v.id,v.directory);}
    catch(error){if(ready(v))throw error;toast(c.name+' · 업로드 결과를 확인하지 못했습니다. 파일 목록을 확인해 주세요.',true);return;}
    if(!result)return;
    const {count=0,skipped=0,remaining=0,failed,cancelled,unconfirmed,warning,file,transferId}=result;
    const outcome=unconfirmed?'결과 미확인':cancelled?'취소':failed||warning?'실패':'';
    const summary=['업로드',count&&'완료 '+count+'개',skipped&&'건너뜀 '+skipped+'개',
      outcome&&(outcome+(file?' '+file:'')),remaining&&'미시작 '+remaining+'개'].filter(Boolean).join(' · ');
    const completed=warning?summary+' · '+warning:summary;
    toast(c.name+' · '+completed,!!(failed||unconfirmed||warning));
    // A delayed picker response cannot take a newer job's place. Even when
    // every item was skipped, retain any previous cleanup alert separately.
    const ownsSummary=transferId?transferId===c.latestTransferId:
      previous===c.latestTransferId&&!c.transfers?.size;
    if(c.id===v.id&&ownsSummary){
      if(!transferId)c.latestTransferId=null;
      c.transferStatus=completed;
      if(available(c)){
        renderTransferWarnings(c);
        $('transfer-status').textContent=completed;
      }
    }
    if((count||unconfirmed)&&ready(v)&&path.value===v.directory&&!document.querySelector('dialog[open]')){
      await load(v.directory,{completed:summary});
    }
  }
  const tools=document.querySelector('#file-panel .file-management-tools');
  for (const [id,label,iconName,action] of [
    ['remote-mkdir','새 폴더','folder',()=>openName('mkdir',view)],
    ['remote-rename','이름 변경','edit',()=>openName('rename',view,view.selected)],
    ['remote-remove','삭제','close',()=>remove(view,view.selected)],
    ['remote-properties','속성','file',()=>properties(view,view.selected)]
  ]) {
    const node=button(label,iconName,'icon-button',async()=>action());
    node.id=id;node.disabled=true;tools.append(node);
  }
  const hidden=$('remote-hidden'), filter=$('remote-filter'), count=$('remote-count');
  hidden.addEventListener('click',()=>{
    if(!ready(view))return;
    view.prefs.showHidden=!view.prefs.showHidden;
    hidden.setAttribute('aria-pressed',String(view.prefs.showHidden));
    render(view);
  });
  filter.addEventListener('input',()=>{if(ready(view)){view.prefs.filter=filter.value;render(view);}});
  const plain=event=>!(event.isComposing||event.ctrlKey||event.altKey||event.metaKey||event.shiftKey);
  filter.addEventListener('keydown',event=>{
    if(!ready(view)||!plain(event))return;
    if(event.key==='ArrowDown'){
      event.preventDefault();files.querySelector('.remote-file:enabled')?.focus();
    }else if(event.key==='Escape'&&filter.value){
      event.preventDefault();event.stopPropagation();
      filter.value=view.prefs.filter='';render(view);
    }
  });
  for(const [id,step] of [['remote-back',-1],['remote-forward',1]]){
    $(id).addEventListener('click',()=>{
      if(!available(active())||view?.loading)return;
      const prefs=preferences(active()),cursor=historyIndex(prefs,step);
      if(prefs.history[cursor]!==undefined)load(prefs.history[cursor],{cursor,focusList:true}).catch(showError);
    });
  }
  $('file-panel').addEventListener('keydown',event=>{
    if(event.isComposing||event.shiftKey||event.metaKey||event.ctrlKey)return;
    const id=event.altKey?({ArrowLeft:'remote-back',ArrowRight:'remote-forward',ArrowUp:'remote-parent'})[event.key]:event.key==='F5'?'remote-refresh':null;
    if(!id)return;
    event.preventDefault();event.stopPropagation();
    if(!event.repeat)$(id).click();
  });
  files.addEventListener('contextmenu',event=>{
    if(event.target.closest('.remote-file')||drafting())return;
    event.preventDefault();
    const v=view, c=active();
    showContextMenu(event,[['새 폴더…',()=>openName('mkdir',v),!ready(v)],['새로고침',()=>{if(view===v&&available(c))return load();},!available(c)||v?.loading],null,
      ['현재 폴더 경로 복사',()=>api.writeClipboard(v.directory),!ready(v),{icon:'copy'}]]);
  });
  files.addEventListener('keydown',event=>{
    const v=view;
    if(!ready(v)||!v.selected||!plain(event)||event.target!==v.selectedRow)return;
    const step=event.key==='ArrowUp'||event.key==='End'?'previousElementSibling':'nextElementSibling';
    let next=({ArrowUp:v.selectedRow.previousElementSibling,ArrowDown:v.selectedRow.nextElementSibling,Home:files.firstElementChild,End:files.lastElementChild})[event.key];
    if(next!==undefined){
      event.preventDefault();
      while(next?.disabled)next=next[step];
      next?.focus();return;
    }
    if(!supported(v.selected))return;
    if(event.key==='F2'){event.preventDefault();openName('rename',v,v.selected);}
    else if(event.key==='Delete'){event.preventDefault();if(!event.repeat)remove(v,v.selected).catch(showError);}
    else if(event.key==='Enter'){event.preventDefault();if(!event.repeat)open(v,v.selected).catch(showError);}
  });
  $('remote-refresh').addEventListener('click',()=>load().catch(showError));
  $('remote-parent').addEventListener('click',()=>{if(ready(view))load(view.directory.replace(/\/?[^/]+\/?$/,'')||'/').catch(showError);});
  $('remote-upload').addEventListener('click',()=>upload().catch(showError));
  path.addEventListener('input',controls);
  path.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||!plain(event)||!drafting())return;
    event.preventDefault();event.stopPropagation();
    path.value=view.prefs.path;controls();path.select();
  });
  pathForm.addEventListener('submit',event=>{event.preventDefault();if(!path.disabled)load(path.value).catch(showError);});
  controls();
  return {sync,reset,leave};
}
function formatBytes(bytes=0){
  if(bytes<1024)return bytes+' B';
  if(bytes<1048576)return (bytes/1024).toFixed(1)+' KB';
  return (bytes/1048576).toFixed(1)+' MB';
}
