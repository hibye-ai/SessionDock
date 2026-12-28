'use strict';
const path = require('node:path');

// Only the main process supplies filePaths. Keep local paths and dialog errors
// out of the result sent to the renderer, including on partial completion.
async function uploadFiles({ ssh, id, directory, filePaths, confirm }) {
  const listing = await ssh.listDirectory(id, directory);
  const entries = new Map(listing.entries.map(entry => [entry.name, entry]));
  const uploaded = new Set();
  const multiple = filePaths.length > 1;
  const result = { count: 0, skipped: 0, remaining: filePaths.length, cancelled: false,
    failed: false, unconfirmed: false, warning: '', file: '', transferId: null };
  for (const localPath of filePaths) {
    const name = path.basename(localPath);
    const target = path.posix.join(listing.path, name);
    let checkingDialog = false;
    try {
      const entry = uploaded.has(name) ? await ssh.remoteProperties(id, target) : entries.get(name);
      if (entry) {
        if (entry.type !== 'file') {
          return { ...result, failed: true, file: name, remaining: result.remaining - 1,
            warning: '같은 이름의 항목이 있습니다. 일반 파일만 덮어쓸 수 있습니다.' };
        }
        checkingDialog = true;
        const { response } = await confirm({ type: 'question', title: '파일 덮어쓰기',
          message: name + ' 파일이 이미 있습니다. 덮어쓰시겠습니까?', detail: target,
          buttons: multiple ? ['건너뛰기', '덮어쓰기', '나머지 취소'] : ['취소', '덮어쓰기'],
          defaultId: 0, cancelId: multiple ? 2 : 0 });
        checkingDialog = false;
        if (multiple && response === 0) {
          result.skipped++;
          result.remaining--;
          continue;
        }
        if (response !== 1) return { ...result, cancelled: true };
      }
      const sent = await ssh.upload(id, localPath, target, entry || null);
      result.transferId = sent.transferId;
      uploaded.add(name);
      result.count++;
      result.remaining--;
    } catch (error) {
      const cancelled = error.code === 'TRANSFER_CANCELLED';
      const unconfirmed = error.code === 'UPLOAD_COMMIT_UNKNOWN';
      const warning = checkingDialog ? '덮어쓰기 확인 창을 열지 못했습니다.' :
        cancelled && !error.cleanupUnknown ? '' : error.message || '원격 파일을 확인해 주세요.';
      return { ...result, file: name, transferId: error.transferId || result.transferId,
        remaining: result.remaining - 1, failed: !cancelled && !unconfirmed, cancelled, unconfirmed, warning };
    }
  }
  return result;
}

module.exports = { uploadFiles };
