'use strict';
const {writeResultAsync}=require('./batch-export-async.cjs');

function registerBatchExport({handle,batch,dialog,shell,getWindow,checkOutputPath,protectedOutputFiles}){
  // A native dialog may outlive the batch panel. Never discard or start a
  // second export while the first is still awaiting confirmation or writing.
  let busy=false;
  function exclusive(channel,action){
    handle(channel,async input=>{
      if(busy)throw new Error('이미 결과를 처리하고 있습니다. 잠시 후 다시 시도하세요.');
      busy=true;
      try{return await action(input);}finally{busy=false;}
    });
  }
  exclusive('batch:discard-recovery',async id=>{
    batch.previousSaveRows(id);
    const answer=await dialog.showMessageBox(getWindow(),{
      type:'warning',title:'이전 작업 결과 폐기',message:`이전 작업 ${id.slice(0,8)}의 복구용 결과를 폐기하시겠습니까?`,
      detail:'다시 저장할 수 없습니다. 이미 저장한 파일은 삭제하지 않습니다.',
      buttons:['취소','결과 폐기'],defaultId:0,cancelId:0
    });
    if(answer.response!==1)return false;
    batch.discardPreviousSave(id);
    return true;
  });
  exclusive('batch:export',async input=>{
    if(!input||!['txt','xlsx'].includes(input.format))throw new Error('결과 저장 형식이 올바르지 않습니다.');
    const recover=input.recoverAutoSave===true;
    if(recover&&(input.format!=='txt'||input.query||input.status||input.group))throw new Error('이전 결과는 전체 TXT로만 저장할 수 있습니다.');
    // Snapshot before opening the dialog; older integrations still expose
    // exportRows only. The desktop service need not materialize commands.
    const rows=recover?batch.previousSaveRows(input.jobId)
      :typeof batch.fileExportRows==='function'?batch.fileExportRows(input):batch.exportRows(input);
    if(!rows.length)throw new Error('저장할 결과가 없습니다.');
    const stamp=new Date().toISOString().replace(/[-:]/g,'').slice(0,15).replace('T','_');
    const suffix=recover?'_'+input.jobId:'';
    const result=await dialog.showSaveDialog(getWindow(),{
      title:recover?'이전 작업 전체 TXT 저장':'일괄 실행 결과 저장',defaultPath:`batch_${stamp}${suffix}.${input.format}`,
      filters:[{name:input.format==='xlsx'?'Excel 통합 문서':'텍스트',extensions:[input.format]}]
    });
    if(result.canceled)return null;
    const saved=await writeResultAsync(await checkOutputPath(result.filePath),input.format,rows,{protectedFiles:protectedOutputFiles()});
    batch.manualExportSaved(input);
    let openError;
    try{openError=await shell.openPath(saved.path);}catch(error){openError=String(error?.message||error||'Windows 기본 앱에서 파일을 열지 못했습니다.');}
    return openError?{...saved,opened:false,openError:String(openError)}:{...saved,opened:true};
  });
}
module.exports={registerBatchExport};
