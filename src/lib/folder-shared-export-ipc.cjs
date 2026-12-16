'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const exporter = () => require('./folder-shared-export.cjs');

const PLAN_TTL_MS = 10 * 60 * 1000;

function failure(message, code = 'ERR_VALIDATION') {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

// Main owns subtree projection, revision verification, native save dialog and
// file replacement confirmation. Renderer supplies only a local folder path for
// preview and `{token, confirm: true}` after explicit user confirmation.
function registerFolderSharedExport({
  handle,
  dialog,
  getWindow,
  store,
  protectedFiles,
  sharedSourceFiles = () => [],
  platform = process.platform,
  owner,
  isShuttingDown = () => false
}) {
  let pending = null;
  let inFlight = false;
  let expiry;
  function discardPlan() {
    if (expiry) clearTimeout(expiry);
    expiry = null;
    const plan = pending;
    pending = null;
    // A save dialog can still retain the plan object after navigation. Drop
    // its large snapshot and captured projection even in that case.
    if (plan) {
      plan.built = null;
      plan.matches = null;
    }
  }

  handle('folders:shared-export-preview', folderPath => {
    if (isShuttingDown()) throw failure('앱 종료 중이라 게시할 수 없습니다.', 'ERR_SHUTTING_DOWN');
    if (inFlight) throw failure('다른 공유 세션 게시가 진행 중입니다.', 'ERR_BUSY');
    discardPlan();
    const { buildFolderSharedExport, createFolderRevisionCheck } = exporter();
    const built = buildFolderSharedExport(store, folderPath);
    const token = randomUUID();
    pending = {
      token,
      folder: built.preview.folder,
      revision: built.revision,
      built,
      matches: createFolderRevisionCheck(built),
      epoch: owner(),
      expires: Date.now() + PLAN_TTL_MS
    };
    // The cached payload can be up to 20 MiB. Release it even if the
    // renderer disappears without cancelling its preview.
    expiry = setTimeout(discardPlan, PLAN_TTL_MS + 1);
    expiry.unref?.();
    return { ...built.preview, folders: built.preview.folders.slice(), token };
  }, { mainFrame: true });

  handle('folders:shared-export-cancel', input => {
    if (input !== undefined && input !== null && !isPlainObject(input)) {
      throw failure('취소 요청이 올바르지 않습니다.', 'ERR_VALIDATION');
    }
    if (pending && (!input?.token || input.token === pending.token)) discardPlan();
    return true;
  }, { mainFrame: true });

  handle('folders:shared-export-save', async input => {
    if (isShuttingDown()) throw failure('앱 종료 중이라 저장할 수 없습니다.', 'ERR_SHUTTING_DOWN');
    if (inFlight) throw failure('다른 공유 세션 게시가 진행 중입니다.', 'ERR_BUSY');
    if (!isPlainObject(input) ||
        Object.keys(input).some(key => !['token', 'confirm', 'mode'].includes(key)) ||
        input.confirm !== true ||
        ![undefined, 'new', 'replace'].includes(input.mode) ||
        typeof input.token !== 'string' ||
        !input.token) {
      throw failure('미리보기 확인 후 저장해 주세요.', 'ERR_VALIDATION');
    }
    const plan = pending;
    if (!plan || plan.token !== input.token) {
      throw failure('미리보기가 유효하지 않습니다. 창을 닫고 다시 확인해 주세요.', 'ERR_STALE_PLAN');
    }
    if (plan.epoch !== owner() || Date.now() > plan.expires) {
      discardPlan();
      throw failure('미리보기가 만료되었습니다. 창을 닫고 다시 확인해 주세요.', 'ERR_STALE_PLAN');
    }
    const validate = (beforeDialog = false) => {
      const isCurrent = () => !isShuttingDown() && pending === plan && plan.epoch === owner() && Date.now() <= plan.expires;
      let message = beforeDialog ? '폴더 내용이 변경되었습니다. 창을 닫고 다시 확인해 주세요.' : '폴더나 창 상태가 변경되었습니다. 창을 닫고 다시 확인해 주세요.';
      try {
        if (isCurrent() && plan.built.revision === plan.revision && plan.matches(store) && isCurrent()) return plan.built;
      } catch {
        if (beforeDialog) message = '폴더가 변경되었습니다. 창을 닫고 다시 확인해 주세요.';
      }
      if (pending === plan) discardPlan();
      throw failure(message, 'ERR_STALE_PLAN');
    };
    inFlight = true;
    try {
      const { safeDefaultFilename, inspectJsonDestination, replaceConfirmedJson, writeFreshJsonExclusive } = exporter();
      validate(true);
      const replacing = input.mode === 'replace';
      const chosen = replacing
        ? await dialog.showOpenDialog(getWindow(), {
          title: '덮어쓸 공유 세션 JSON 선택', buttonLabel: '선택', properties: ['openFile'],
          filters: [{ name: 'SessionDock 공유 세션', extensions: ['json'] }]
        })
        : await dialog.showSaveDialog(getWindow(), {
          title: '새 공유 세션 JSON 저장', buttonLabel: '저장',
          defaultPath: safeDefaultFilename(plan.folder),
          filters: [{ name: 'SessionDock 공유 세션', extensions: ['json'] }]
        });
      const filename = replacing ? chosen.filePaths?.[0] : chosen.filePath;
      if (chosen.canceled || !filename) return null;
      const { sessionCount, folderCount } = validate().preview;
      // Exempt only the explicitly selected source; other aliases and protected
      // application files still pass through the normal identity checks.
      const comparable = file => platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
      const outputProtections = () => [...protectedFiles(), ...sharedSourceFiles().filter(file => comparable(file) !== comparable(filename))];
      const destination = await inspectJsonDestination(filename, outputProtections());
      validate();
      if (replacing) {
        if (destination.stamp === null) throw failure('선택한 파일을 찾을 수 없습니다. 덮어쓸 파일을 다시 선택해 주세요.', 'ERR_OUTPUT_CHANGED');
        const fileName = path.basename(filename);
        const { response } = await dialog.showMessageBox(getWindow(), {
          type: 'warning',
          title: '공유 세션 게시',
          message: `"${fileName}" 파일을 덮어쓸까요?`,
          detail: `경로: ${filename}\n\n"${plan.folder}" 폴더의 세션 ${sessionCount}개로 기존 파일 내용을 통째로 바꿉니다(병합하지 않음).\n원본 로컬 세션은 바뀌지 않으며, 취소하면 기존 파일을 그대로 유지합니다.`,
          buttons: ['덮어쓰기', '취소'],
          defaultId: 1,
          cancelId: 1,
          noLink: true
        });
        if (response !== 0) return null;
        validate();
      } else if (destination.stamp !== null) {
        throw failure('같은 이름의 파일이 이미 있습니다. 다른 파일 이름을 입력하거나 "기존 JSON 덮어쓰기…"를 선택해 주세요.', 'ERR_FILE_EXISTS');
      }
      let written;
      try {
        written = replacing
          ? await replaceConfirmedJson(filename, plan.built.bytes, destination, outputProtections, validate)
          : await writeFreshJsonExclusive(filename, plan.built.bytes, [...protectedFiles(), ...sharedSourceFiles()], validate);
      } catch (error) {
        if (!replacing && error.code === 'ERR_FILE_EXISTS') throw failure('같은 이름의 파일이 이미 있습니다. 다른 파일 이름을 입력하거나 "기존 JSON 덮어쓰기…"를 선택해 주세요.', 'ERR_FILE_EXISTS');
        if (!replacing && error.code === 'ERR_PROTECTED_OUTPUT' &&
            sharedSourceFiles().some(file => comparable(file) === comparable(filename)) &&
            !protectedFiles().some(file => comparable(file) === comparable(filename))) {
          throw failure('등록된 공유 세션 파일 경로에는 새 JSON으로 저장할 수 없습니다. 다른 파일 이름을 입력하거나 기존 파일이 있으면 "기존 JSON 덮어쓰기…"를 선택해 주세요.', 'ERR_PROTECTED_OUTPUT');
        }
        throw error;
      }
      discardPlan();
      return {
        path: written.path,
        folder: plan.folder,
        sessionCount,
        folderCount
      };
    } finally {
      inFlight = false;
    }
  }, { mainFrame: true });
  return { clearPending: discardPlan };
}

module.exports = { registerFolderSharedExport };
