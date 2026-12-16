'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');

const io = fs.promises;
const MAX_BYTES = 8 * 1024 * 1024;
const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = stat => stat && [stat.dev, stat.ino].join(':');
const stamp = stat => stat && [identity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

class SaveError extends Error {}
class RecoveryError extends SaveError {}
function changed() {
  throw new SaveError('저장 중 파일 또는 폴더가 변경되었습니다. WindTerm을 종료하고 파일을 다시 선택해 주세요.');
}

function samePath(a, b) {
  if (typeof b !== 'string' || !path.isAbsolute(b)) return false;
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function validatePath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file !== path.resolve(file) ||
      /[\x00-\x1f]/.test(file) || path.extname(file).toLowerCase() !== '.sessions' ||
      (process.platform === 'win32' && (!/^[A-Za-z]:\\/.test(file) || file.slice(2).includes(':') ||
        file.slice(3).split('\\').some(part => /[ .]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))))) {
    throw new SaveError('로컬 폴더에서 .sessions 확장자의 일반 파일을 선택해 주세요.');
  }
}

async function checkedStat(file) {
  const stat = await io.lstat(file, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && (!stat.isFile() || !stat.ino || stat.nlink !== 1n)) {
    throw new SaveError('링크나 특수 파일에는 저장할 수 없습니다. 일반 파일을 선택해 주세요.');
  }
  if (stat && stat.size > BigInt(MAX_BYTES)) throw new SaveError('WindTerm 파일은 8MiB 이하만 지원합니다.');
  return stat;
}

async function inspect(file, context, expected) {
  context.validate();
  const dir = path.dirname(file);
  if (!samePath(file, await context.checkOutput(file)) || !samePath(dir, await io.realpath(dir))) {
    throw new SaveError('보호된 경로나 연결된 폴더에는 저장할 수 없습니다.');
  }
  const folder = await io.lstat(dir, { bigint: true });
  if (!folder.isDirectory() || !folder.ino) changed();
  const current = { folder: identity(folder), stat: await checkedStat(file) };
  if (expected && (expected.folder !== current.folder || stamp(expected.stat) !== stamp(current.stat))) changed();
  context.validate();
  return current;
}

// Read from the verified handle, never an unbounded readFile on a growing path.
async function readSnapshot(file, expected) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const handle = await io.open(file, flags);
  try {
    const matches = async () => stamp(await handle.stat({ bigint: true })) === stamp(expected);
    if (!await matches()) changed();
    const bytes = Buffer.alloc(Number(expected.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) changed();
      offset += bytesRead;
    }
    if (!await matches()) changed();
    return bytes;
  } finally { await handle.close(); }
}

async function stage(file, bytes, created) {
  const handle = await io.open(file, 'wx', 0o600);
  try {
    created(identity(await handle.stat({ bigint: true })));
    await handle.writeFile(bytes);
    await handle.sync();
  } finally { await handle.close(); }
}

// A check followed by rename() alone can destroy an intervening replacement.
// File.Replace moves the actual previous file into a private backup as part of
// replacement. No user-controlled input becomes command text. The process
// cannot commit until main revalidates the owner, protections and both files.
const REPLACE_SCRIPT = `
$ErrorActionPreference = 'Stop'
$share = [System.IO.FileShare]::Read -bor [System.IO.FileShare]::Delete
$old = [System.IO.File]::Open($env:SD_TARGET, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
try {
  [Console]::Out.Write('R')
  [Console]::Out.Flush()
  if ([Console]::In.ReadLine() -ne 'commit') { exit 2 }
  [System.IO.File]::Replace($env:SD_STAGED, $env:SD_TARGET, $env:SD_BACKUP)
} finally { $old.Dispose() }
`;

async function windowsReplace({ target, staged, backup }, beforeCommit) {
  if (process.platform !== 'win32') {
    throw new SaveError('이 환경에서는 기존 파일을 안전하게 교체할 수 없습니다. 새 파일로 저장해 주세요.');
  }
  const { systemPowerShell } = require('./windows-system-tools.cjs');
  const { spawn } = require('node:child_process');
  const root = process.env.SystemRoot;
  const child = spawn(systemPowerShell(root), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', REPLACE_SCRIPT], {
    shell: false, windowsHide: true, timeout: 15000, stdio: ['pipe', 'pipe', 'ignore'],
    env: { SystemRoot: root, WINDIR: root, SD_TARGET: target, SD_STAGED: staged, SD_BACKUP: backup }
  });
  return new Promise((resolve, reject) => {
    let approved = false, failure;
    child.once('error', reject);
    child.once('close', code => {
      if (approved && !failure && code === 0) resolve();
      else reject(failure || new SaveError('기존 파일을 안전하게 교체하지 못했습니다. WindTerm을 종료하거나 새 파일로 저장해 주세요.'));
    });
    child.stdin.on('error', error => { failure = error; });
    child.stdout.once('data', async data => {
      try {
        if (data.toString() !== 'R') changed();
        await beforeCommit();
        approved = true;
        child.stdin.end('commit\n');
      } catch (error) {
        failure = error;
        child.stdin.end();
      }
    });
  });
}

async function publish(context, target, original, originalHash, bytes, replace) {
  const dir = path.dirname(target);
  await inspect(target, context, original);
  const work = await io.mkdtemp(path.join(dir, '.sessiondock-windterm-'));
  const staged = path.join(work, 'new.tmp'), backup = path.join(work, 'original.sessions');
  let createdId, attempted = false, linked = false;
  try {
    await stage(staged, bytes, id => { createdId = id; });
    const pending = await checkedStat(staged);
    if (identity(pending) !== createdId || !bytes.equals(await readSnapshot(staged, pending))) changed();
    const beforeCommit = async () => {
      if (stamp(await checkedStat(staged)) !== stamp(pending)) changed();
      if (original.stat && fingerprint(await readSnapshot(target, original.stat)) !== originalHash) changed();
      await inspect(target, context, original);
    };
    if (!original.stat) {
      await beforeCommit();
      // Publish complete data without ever replacing a late-arriving file.
      try { await io.link(staged, target); linked = true; }
      catch (error) {
        if (error.code === 'EEXIST') changed();
        throw new SaveError('새 파일을 안전하게 저장할 수 없습니다. 하드 링크를 지원하는 로컬 폴더를 선택해 주세요.');
      }
      return;
    }

    attempted = true;
    await replace({ target, staged, backup }, beforeCommit);
    // Check both identities and bytes, not just the pre-commit path. Never
    // overwrite a concurrent edit with an automatic rollback or discard it.
    const old = await checkedStat(backup), saved = await checkedStat(target);
    if (identity(old) !== identity(original.stat) || identity(saved) !== identity(pending) ||
        fingerprint(await readSnapshot(backup, old)) !== originalHash ||
        !bytes.equals(await readSnapshot(target, saved)) ||
        stamp(await checkedStat(backup)) !== stamp(old)) changed();
    await io.unlink(backup);
  } catch (error) {
    if (attempted && await io.lstat(backup).then(() => true, cause => cause.code !== 'ENOENT')) {
      throw new RecoveryError('교체 결과를 확인하지 못했습니다. 자동 복원하지 않았습니다. 저장 폴더에서 대상 파일과 ' +
        path.basename(work) + '/original.sessions 백업을 확인해 주세요.');
    }
    throw error;
  } finally {
    // Never recursively remove the work folder: it can contain a recovery file.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // Recheck ownership on every attempt, including after a sharing violation.
        const left = await io.lstat(staged, { bigint: true });
        if (identity(left) === createdId) await io.unlink(staged);
        break;
      } catch (error) {
        if (!linked || attempt === 3 || !['EBUSY', 'EACCES', 'EPERM'].includes(error.code)) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    await io.rmdir(work).catch(() => {});
    if (linked) {
      // An extra staging link would prevent the next save. Verify the published file, too.
      const saved = await checkedStat(target);
      if (identity(saved) !== createdId || !bytes.equals(await readSnapshot(target, saved))) changed();
    }
  }
}

async function saveWindTermFile(context, { replace = windowsReplace } = {}) {
  const { dialog, parent, validate, getSessions } = context;
  try {
    validate();
    const chosen = await dialog.showSaveDialog(parent, {
      title: 'WindTerm 세션 내보내기', defaultPath: 'user.sessions',
      // Do not append .json, guess a suffix or rewrite the selected path.
      filters: [{ name: '모든 파일', extensions: ['*'] }]
    });
    if (chosen.canceled || !chosen.filePath) return null;
    const target = chosen.filePath;
    validatePath(target);
    const original = await inspect(target, context);
    let merged = false, existingText = null, originalHash;
    if (original.stat) {
      const answer = await dialog.showMessageBox(parent, {
        type: 'warning', title: 'WindTerm 세션 내보내기',
        message: '기존 파일에 세션을 병합할까요?',
        detail: target + '\n\nWindTerm을 종료하고 원본을 백업해 주세요. 병합은 기존 항목을 유지하고 새 세션만 추가합니다. 덮어쓰기는 기존 내용을 모두 바꿉니다.',
        buttons: ['병합', '덮어쓰기', '취소'], defaultId: 0, cancelId: 2, noLink: true
      });
      if (answer.response !== 0 && answer.response !== 1) return null;
      merged = answer.response === 0;
      await inspect(target, context, original);
      const previous = await readSnapshot(target, original.stat);
      originalHash = fingerprint(previous);
      if (merged) {
        try {
          existingText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(previous);
        } catch {
          throw new SaveError('기존 파일이 UTF-8이 아니어서 병합할 수 없습니다.');
        }
      }
    }

    validate();
    const sessions = getSessions();
    if (!Array.isArray(sessions)) throw new SaveError('내보낼 로컬 세션 목록을 읽지 못했습니다.');
    const { buildWindTermExport } = require('./windterm-export.cjs');
    let result;
    try { result = buildWindTermExport(sessions, existingText); }
    catch (error) {
      if (error.code === 'ERR_WINDTERM_EXPORT') throw new SaveError(error.message);
      throw new SaveError(merged
        ? '병합할 수 없습니다. 기존 파일의 JSON 배열 형식과 용량을 확인해 주세요.'
        : 'WindTerm 세션을 변환할 수 없습니다. 세션 형식과 용량을 확인해 주세요.');
    }
    const { added, skipped, duplicates, text } = result;
    if (![added, skipped, duplicates].every(n => Number.isSafeInteger(n) && n >= 0) ||
        typeof text !== 'string' || (added && !text.trim()) || Buffer.byteLength(text) > MAX_BYTES) {
      throw new SaveError('내보내기 결과가 올바르지 않거나 8MiB를 초과합니다.');
    }
    if (added) await publish(context, target, original, originalHash, Buffer.from(text, 'utf8'), replace);
    return { added, skipped, duplicates, merged };
  } catch (error) {
    if (error instanceof RecoveryError) {
      try {
        validate();
        await dialog.showMessageBox(parent, {
          type: 'error', title: 'WindTerm 세션 내보내기',
          message: '다시 저장하기 전에 대상 파일과 원본 백업을 확인하세요.',
          detail: error.message, buttons: ['확인'], defaultId: 0, cancelId: 0, noLink: true
        });
      } catch { /* 창 종료나 경고 표시 실패 시에도 원래 저장 실패를 유지 */ }
    }
    if (error instanceof SaveError) throw error;
    // Do not expose raw path, parser, session or child-process errors to IPC.
    throw new SaveError('WindTerm 파일을 저장하지 못했습니다. 창 상태와 파일 권한을 확인해 주세요.');
  }
}

module.exports = { saveWindTermFile };
