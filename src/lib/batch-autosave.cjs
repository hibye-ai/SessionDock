'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {encodeInWorker}=require('./batch-export-async.cjs');
const {assertOutputPathAsync}=require('./session-file.cjs');
const {dateParts}=require('./logging-settings.cjs');

function batchDirectory(settings,defaultLogs){
  return settings.batchAutoSave?path.join(settings.logDirectory||defaultLogs,'BatchResults'):'';
}

async function saveBatch({directory,id,startedAt},rows,protectedFiles=[]){
  const {date,time}=dateParts(new Date(startedAt));
  const stem='batch_'+date+'_'+time+'_'+id;
  const bytes=await encodeInWorker('txt',rows);
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  if(!(await fs.lstat(directory)).isDirectory())throw new Error('저장 폴더를 확인해 주세요.');
  // Exclusive creation is also safe on volumes without hard-link support.
  for(let n=0;n<100;n++){
    const filename=path.join(directory,stem+(n?'_'+n:'')+'.txt');
    await assertOutputPathAsync(filename,protectedFiles);
    let file;
    try{file=await fs.open(filename,'wx',0o600);}
    catch(error){if(error.code==='EEXIST')continue;throw error;}
    try{
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      return filename;
    }catch(error){
      await file.close().catch(()=>{});
      await fs.unlink(filename).catch(()=>{});
      throw error;
    }
  }
  throw new Error('저장할 파일 이름이 중복됩니다.');
}

module.exports={batchDirectory,saveBatch};
