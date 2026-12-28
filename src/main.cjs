'use strict';
const { app, BrowserWindow, ipcMain, dialog, safeStorage, session: electronSession, shell, clipboard, protocol, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { APP_SCHEME, APP_URL, createAppProtocol } = require('./lib/app-protocol.cjs');
const { createClipboardWriter, validateClipboardOptions } = require('./lib/clipboard-write.cjs');
const { startupErrorText } = require('./lib/native-error-feedback.cjs');
const { SessionStore } = require('./lib/session-store.cjs');
const { LogLossJournal } = require('./lib/log-loss-journal.cjs');
const { ConnectionService } = require('./lib/connection-service.cjs');
const { uploadFiles } = require('./lib/sftp-upload.cjs');
const { TerminalOutput } = require('./lib/terminal-output.cjs');
const { AutomationService } = require('./lib/automation-service.cjs');
const { AutomationScreenReader } = require('./lib/automation-screen.cjs');
const { BatchService } = require('./lib/batch-service.cjs');
const { batchDirectory,saveBatch } = require('./lib/batch-autosave.cjs');
const { registerBatchExport } = require('./lib/batch-export-ipc.cjs');
const { parseConnectionAddress } = require('./lib/connection-address.cjs');
const { telnetFallbackPorts } = require('./lib/hybrid-connect.cjs');
const { probePort } = require('./lib/port-probe.cjs');
const { logLocation } = require('./lib/logging-settings.cjs');
const { assertOutputPathAsync, writeAtomicFile, readImportSource, commitSessionImport, parseSessionFile, serializeSessionExport } = require('./lib/session-file.cjs');
const { SharedSessions } = require('./lib/shared-sessions.cjs');
const { createSharedStartup } = require('./lib/shared-startup.cjs');
const { installWindowCaption } = require('./lib/window-caption.cjs');
const { displayAtCursor, geometryForDisplay, installWindowGeometry } = require('./lib/window-geometry.cjs');
const { createServiceShutdown } = require('./lib/service-shutdown.cjs');
const { UpdateService, updateLocation, runWorker, normalizeUpdateFolder, createUpdateNotice } = require('./lib/update-service.cjs');
const { createRestartReceipt, retryCleanup } = require('./lib/update-restart.cjs');
const { createUpdateResults } = require('./lib/update-result.cjs');
const { APP_ID, resolveLaunchSpec, writeDesktopShortcut } = require('./lib/windows-shortcut.cjs');

protocol.registerSchemesAsPrivileged([{scheme:APP_SCHEME,privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);

const requestedUserData=app.commandLine.getSwitchValue('user-data-dir');
if(requestedUserData)app.setPath('userData',path.resolve(requestedUserData));
else if (!app.isPackaged && process.env.SESSIONDOCK_TEST_USER_DATA) app.setPath('userData', path.resolve(process.env.SESSIONDOCK_TEST_USER_DATA));
// One version independent AppUserModelID ties the process, window, shortcut and
// pin together. Development pollution of the production ID is prevented by
// blocking development shortcut generation, not by a second identity here.
app.setAppUserModelId(APP_ID);
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
const pageUrl = APP_URL;
let window, store, ssh, terminalOutput, shared, sharedStartup, automation, screenReader, batch, updater;
let updateRestartReceipt, updateResults;
let logLossJournal;
let updateShutdown = false, updateNotice, startupUpdateGeneration = 0, settingsSaveGeneration = 0;
// Window surfaces cannot switch between opaque and transparent without recreating
// the native window. Keep the startup decision stable for this process so a saved
// setting can affect the next launch while existing connections remain untouched.
let runtimeTransparent = false;
const legacyOutput = !app.isPackaged && process.env.SESSIONDOCK_TEST_OUTPUT_MODE === 'legacy';
let quitting = false;
let quitReady = false;
let quitPending = false, updateExitPending = false;
const exitInProgress = () => quitting || quitPending || updateShutdown || updateExitPending;
const batchChangesBlocked = () => exitInProgress() || !window || window.isDestroyed();
async function requireConfirmedBatchSaves(snapshot, stillCurrent = () => true) {
  if (!batch) return true;
  // A failed save barrier is not consent to discard the results. Do not
  // surface arbitrary filesystem or worker exceptions through update IPC.
  const unconfirmed = '일괄 결과 저장을 확인하지 못했습니다. 결과를 다시 저장한 뒤 시도해 주세요.';
  let result;
  try { result = await batch.waitForManualSaves(undefined, snapshot.manual); }
  catch { throw new Error(unconfirmed); }
  const pending = '일괄 결과 파일 저장이 아직 끝나지 않았습니다. 저장이 끝난 뒤 다시 시도해 주세요.';
  const failed = '일괄 결과 TXT 자동 저장에 실패했습니다. 전체 TXT로 다시 저장한 뒤 시도해 주세요.';
  if (result.timedOut) throw new Error(pending);
  if (result.failed) throw new Error('일괄 결과 파일을 저장하지 못했습니다. 결과를 다시 저장한 뒤 시도해 주세요.');
  if (!stillCurrent()) return false;

  // Discard approval covers only earlier failures and this exit attempt.
  // Keep all snapshots until final close in case another operation fails.
  const hasNewFailure = () => [...batch.failedAutoSaves()].some(id => !snapshot.failedAuto.has(id));
  if (hasNewFailure()) throw new Error(failed);
  const count = batch.failedAutoSaves().size;
  if (count) {
    const answer = await dialog.showMessageBox(window, {
      type: 'warning', title: '미저장 일괄 결과 확인',
      message: `자동 저장하지 못한 일괄 결과 ${count}건을 폐기하시겠습니까?`,
      detail: '돌아가서 전체 TXT로 다시 저장할 수 있습니다. 이미 저장한 파일은 삭제하지 않습니다.',
      buttons: ['돌아가기', updateExitPending ? '폐기 후 업데이트' : '폐기 후 종료'], defaultId: 0, cancelId: 0
    });
    if (answer.response !== 1 || !stillCurrent()) return false;
    if (hasNewFailure()) throw new Error(failed);
  }
  let auto;
  try { auto = await batch.finishAutoSavesForExit(); }
  catch { throw new Error(unconfirmed); }
  if (auto.timedOut) throw new Error('일괄 결과 TXT 자동 저장이 아직 끝나지 않았습니다. 저장 상태를 확인한 뒤 다시 시도해 주세요.');
  if (auto.failed || hasNewFailure()) throw new Error(failed);
  return true;
}
let serviceShutdown;
function shutdownServices() {
  serviceShutdown ||= createServiceShutdown([() => batch?.close(), () => automation?.close(), () => ssh?.close()]);
  return serviceShutdown();
}
app.on('second-instance', () => { if (window && !window.isDestroyed()) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
const requests = new Map();
// The job survives navigation; a question only belongs to its answering document.
const BATCH_REQUEST_OWNER = 'batch';
let batchPromptPage = 'offline';
const selectedScripts = new Set(), selectedAutomationOutputs = new Set();
let activeCrtImport, folderSharedExport;
function retireFileSelections() {
  // These sets authorize future starts only. Running jobs own their paths.
  selectedScripts.clear();
  selectedAutomationOutputs.clear();
  automation?.clearOutputSelections?.();
  activeCrtImport?.abort();
  activeCrtImport = null;
  folderSharedExport?.clearPending();
}
const defaultConfigPath = path.join(process.env.APPDATA || app.getPath('appData'), 'VanDyke', 'Config');
function trackLogLoss(event) {
  if (!logLossJournal || !['log','log-error','status'].includes(event.type)) return event;
  // Bind while the transport still exists; the journal retains only bounded ids
  // so late log-close failures remain attributable after teardown/reconnect.
  if (!logLossJournal.bindings.has(event.id)) {
    try { logLossJournal.bind(event.id, ssh?.getConnectionInfo(event.id)?.sessionId); } catch { /* already closed */ }
  }
  const revision = logLossJournal.revision;
  const logLoss = logLossJournal.observe(event);
  if (revision !== logLossJournal.revision && window && !window.isDestroyed()) {
    window.webContents.send('app:event', { type:'log-loss', profileId:logLoss.profileId, logLoss });
  }
  return logLoss ? { ...event, logLoss } : event;
}
const send = input => {
  const event = trackLogLoss(input);
  if(event.type==='data')automation?.onData({id:event.id,data:typeof event.data==='string'?Buffer.from(event.data,'base64'):event.data});
  if(event.type==='status'){automation?.onStatus(event);if(['disconnected','error'].includes(event.status))screenReader?.cancelConnection(event.id);}
  if(event.type==='status' && event.status==='connected'){
    const connection=ssh?.connections.get(event.id),globalEnabled=store.getSettings().logEnabled;
    // Reconcile changes made while authentication or the TCP handshake was pending.
    // A failed session/global open also has a source. Do not repeat it and
    // duplicate its warning just because the transport is now connected.
    if(connection && (globalEnabled ? !connection.logStream && !connection.logSource : connection.logSource==='global')){
      ssh.setLogging(event.id,globalEnabled,'global').catch(error=>sendDirect({type:'log-error',id:event.id,message:error.message}));
    }
  }
  if (terminalOutput && event.type === 'data') {
    const epoch = ownerEpochOf(event.id);
    // Output produced by a transport whose document is gone is drained by the
    // transport and never forwarded: not as data, and not as a reason to open a
    // display channel for the replacement page (V9-M-05).
    if (epoch !== null && !ownerIsCurrent(epoch)) return;
    terminalOutput.push(event.id, event.data, epoch === null ? {} : { ownerEpoch: epoch });
    return;
  }
  if (terminalOutput && event.type === 'status' && (event.status === 'connecting' || event.status === 'connected')) {
    // The owner opens the display channel when its connection starts, not when the
    // first byte arrives: output may be produced before this status is handled, and a
    // push must never be the thing that creates a channel (V9-M-05). A retired
    // owner's channel stays closed, so a stale connect cannot revive it.
    const epoch = ownerEpochOf(event.id);
    if (epoch === null || ownerIsCurrent(epoch)) terminalOutput.open(event.id, epoch ?? rendererEpoch);
  }
  if (terminalOutput && finalConnectionStatus(event)) {
    const epoch = ownerEpochOf(event.id);
    terminalOutput.finish(event, epoch === null ? {} : { ownerEpoch: epoch });
    // A retired channel may no longer forward a final event. A live backlog
    // keeps the owner until sendDirect delivers its final event or drops it.
    if (!terminalOutput.channels.has(event.id)) archiveConnectionOwner(event.id);
    return;
  }
  sendDirect(event);
};
const sendDirect = input => {
  // Persist before the renderer-owner gate: an old page cannot consume this
  // failure, but the next connection to its profile must still see the warning.
  const event = trackLogLoss(input);
  // Events belonging to a retired renderer document are not delivered to its
  // replacement: the transport drains and logs them, but the fresh page has no such
  // tab and must never receive a status for a session it did not open (V9-M-05).
  const final = finalConnectionStatus(event);
  if (typeof event?.id === 'string') {
    const owner = ownerEpochOf(event.id);
    if (final) archiveConnectionOwner(event.id);
    if (owner !== null && !ownerIsCurrent(owner)) return;
  }
  if (event.type === 'auth-state' && (event.generation !== event.id || ownerEpochOf(event.id) === null || !ownerIsCurrent(ownerEpochOf(event.id)))) return;
  if (final) {
    for (const [id, request] of requests) {
      if (request.connectionId !== event.id) continue;
      requests.delete(id); clearTimeout(request.timer);
      if (window && !window.isDestroyed()) window.webContents.send('app:event', { type: 'prompt-expired', requestId: id });
      request.reject(new Error('연결이 종료되었습니다.'));
    }
  }
  if (window && !window.isDestroyed()) window.webContents.send('app:event', event);
};

// Renderer ownership boundary (V8-M-05, extended by V9-M-05).
//
// Every interactive connection belongs to the renderer document that opened it. A
// reload replaces that document — the renderer comes back with zero tabs — but the
// main process used to keep the sockets, their auth prompts and their display
// channels alive, and it also kept *pending* work alive: an `ssh:address-connect`
// that was still awaiting its auto-protocol probe created a connection, a server
// socket and a temporary profile after the page was already gone. A snapshot of the
// connection ids taken at navigation start cannot see that, because the id does not
// exist yet.
//
// Ownership is therefore an epoch, not an id list. `rendererEpoch` is bumped at the
// START of every top-level navigation and of a renderer crash; every IPC callback
// captures the epoch it started under and re-checks it after every await and
// immediately before it asks a transport for a socket.
// Only completed connection records are bounded. A live tab must keep its
// epoch across any number of other opens/closes, including while its final
// display bytes are draining. Recent completions still fence late callbacks.
const OWNER_RETENTION = 4096;
let rendererEpoch = 0;
let addressConnectGeneration = 0;
const clipboardWriter = createClipboardWriter({ clipboard });
const connectionOwners = new Map();
const connectionOwnerHistory = new Map();
const profileOwners = new Map();
function finalConnectionStatus(event) {
  return event?.type === 'status' && (event.status === 'error' || event.status === 'disconnected');
}
function rememberOwner(map, id, epoch) {
  if (typeof id !== 'string') return;
  map.set(id, epoch);
  if (map.size > OWNER_RETENTION) map.delete(map.keys().next().value);
}
function archiveConnectionOwner(id) {
  if (!connectionOwners.has(id)) return;
  const epoch = connectionOwners.get(id);
  connectionOwners.delete(id);
  rememberOwner(connectionOwnerHistory, id, epoch);
}
function ownerEpochOf(id) {
  return connectionOwners.get(id) ?? connectionOwnerHistory.get(id) ?? null;
}
function ownerIsCurrent(epoch) {
  return epoch === rendererEpoch;
}
function staleOwnerError() {
  const error = new Error('화면이 다시 로드되어 이전 연결 요청을 취소했습니다.');
  error.code = 'RENDERER_GONE';
  return error;
}
// The gate every connection-creating path passes through: after the last await and
// before the transport allocates a socket.
function startOwnedConnect(ownerEpoch, start) {
  if (exitInProgress()) throw new Error('종료 정리가 진행 중입니다.');
  if (!ownerIsCurrent(ownerEpoch) || !window || window.isDestroyed()) throw staleOwnerError();
  const result = start();
  if (result && typeof result.id === 'string') {
    connectionOwners.set(result.id, ownerEpoch);
    const profileId = result.session?.id ?? result.sessionId;
    if (typeof profileId === 'string' && profileId.startsWith('temporary_')) rememberOwner(profileOwners, profileId, ownerEpoch);
  }
  if (result && logLossJournal) {
    const logLoss = logLossJournal.bind(result.id, result.session?.id ?? result.sessionId);
    if (logLoss) result.logLoss = logLoss;
  }
  return result;
}
function batchPageError() {
  const error = new Error('화면이 변경되어 일괄 인증을 취소했습니다. 해당 행을 다시 실행해 주세요.');
  error.code = 'RENDERER_GONE';
  return error;
}
function rejectPrompt(id, error) {
  const request = requests.get(id);
  if (!request) return;
  requests.delete(id);
  clearTimeout(request.timer);
  request.reject(error);
  try { send({ type: 'prompt-expired', requestId: id }); }
  catch { /* The retiring document may no longer accept notifications. */ }
}
function rejectStaleRequests(batchOnly = false) {
  for (const [id, request] of requests) {
    if (request.epoch === BATCH_REQUEST_OWNER) {
      if (batchPromptPage !== 'ready' || request.replyEpoch !== rendererEpoch) rejectPrompt(id, batchPageError());
    } else if (!batchOnly && request.epoch !== rendererEpoch) rejectPrompt(id, staleOwnerError());
  }
}
function retireRendererPage(reason) {
  rejectStaleRequests();
  const retired = [];
  // Profiles created by a retired document are released, but only after the
  // transports that used them are gone (below).
  const retiredProfiles = new Set();
  for (const [profileId, epoch] of profileOwners) if (epoch !== rendererEpoch) retiredProfiles.add(profileId);
  const connectionIds = new Set(connectionOwners.keys());
  for (const connection of ssh?.listConnections?.() || []) connectionIds.add(connection.id);
  const teardowns = [];
  for (const connectionId of connectionIds) {
    const owner = ownerEpochOf(connectionId);
    // Created by the live document: never touched by a retirement.
    if (owner === rendererEpoch) continue;
    // `getConnectionInfo` throws for an id its transport no longer tracks, which is a
    // normal outcome here: the connection may already be fully closed.
    let info = null;
    try { info = typeof connectionId === 'string' ? ssh?.getConnectionInfo?.(connectionId) : null; } catch { info = null; }
    if (typeof info?.sessionId === 'string' && info.sessionId.startsWith('temporary_')) retiredProfiles.add(info.sessionId);
    // A tombstone, not a plain dispose: the transport is still emitting and its
    // output must not be replayed into the replacement document.
    try { terminalOutput?.retire(connectionId); } catch { /* queue is already closed */ }
    if (!info) { archiveConnectionOwner(connectionId); continue; }
    if (!['connecting', 'connected'].includes(info.status)) continue;
    retired.push(connectionId);
    try { screenReader?.cancelConnection(connectionId); } catch { /* no job for it */ }
    // Graceful close: the transport finishes its own cleanup (log stream, SFTP, close
    // confirmation) instead of the socket being dropped under it. The profile is
    // released only after this bounded wait, so a late connect cannot adopt a profile
    // that is being torn down.
    teardowns.push(Promise.resolve()
      .then(() => ssh.disconnectAndWaitClosed(connectionId, { timeoutMs: 2000 }))
      .catch(error => console.error(`Failed to retire connection ${connectionId} after a renderer ${reason}:`, error?.message)));
  }
  if (retiredProfiles.size) {
    // Bounded, and independent of the new document: the profile ids in this set were
    // created by the retired epoch, so releasing them cannot disturb a quick connect
    // the fresh page has already started.
    Promise.all(teardowns)
      .then(() => {
        for (const profileId of retiredProfiles) {
          if (profileOwners.get(profileId) === rendererEpoch) continue;
          try { ssh?.releaseTemporaryForRetiredOwner?.(profileId); } catch { /* already released */ }
        }
      })
      .catch(() => {});
  }
  return retired;
}
function expireBatchPrompts(event) {
  for (const [id, request] of requests) {
    if (request.epoch === BATCH_REQUEST_OWNER && request.connectionId === event.id) {
      rejectPrompt(id, new Error('일괄 연결이 종료되었습니다.'));
    }
  }
}
const ask = prompt => new Promise((resolve, reject) => {
  const requestId = crypto.randomUUID();
  const isBatch = prompt?.batch === true;
  const epoch = isBatch ? BATCH_REQUEST_OWNER : ownerEpochOf(prompt?.connectionId);
  if (!window || window.isDestroyed() || !window.webContents ||
      (isBatch ? (!batch?.job?.active || batch.job.cancelled || !batch.connections?.has(prompt?.connectionId))
        : (epoch === null || !ownerIsCurrent(epoch) || !ssh?.listConnections().some(item => item.id === prompt?.connectionId && ['connecting','connected'].includes(item.status))))) {
    return reject(staleOwnerError());
  }
  if (prompt.kind === 'credentials' && (!Array.isArray(prompt.fields) || !prompt.fields.length ||
      new Set(prompt.fields).size !== prompt.fields.length || prompt.fields.some(name => !['username','password','passphrase'].includes(name)))) {
    return reject(new Error('인증 요청이 올바르지 않습니다.'));
  }
  if (isBatch && (batchPromptPage !== 'ready' || window.webContents.isDestroyed?.())) return reject(batchPageError());
  const ownerWebContents = window.webContents, replyEpoch = rendererEpoch;
  const timer = setTimeout(() => {
    const error = new Error('인증 응답 대기 시간이 초과되었습니다. 다시 연결해 주세요.');
    error.code = 'AUTH_RESPONSE_TIMEOUT';
    rejectPrompt(requestId, error);
  }, 120000);
  requests.set(requestId, { resolve, reject, timer, connectionId: prompt.connectionId, epoch,
    ownerWebContents, replyEpoch, kind: prompt.kind, fields: prompt.fields, deadline: Date.now() + 120000 });
  try { send({ type: 'prompt', requestId, ...prompt }); }
  catch (error) { rejectPrompt(requestId, isBatch ? batchPageError() : error); }
});
function authorized(event) {
  if (!window || event.sender !== window.webContents || event.senderFrame?.url !== pageUrl) throw new Error('허용되지 않은 요청입니다.');
}
// Even if every UTF-16 unit expands to a six-character JSON escape, eight
// 4096-unit strings plus JSON punctuation are well below the 2 MiB IPC cap.
function smallIpcArgs(args) {
  if (args.length > 8) return false;
  for (const value of args) {
    if (value == null || typeof value === 'boolean' || typeof value === 'number') continue;
    if (typeof value !== 'string' || value.length > 4096) return false;
  }
  return true;
}
function handle(channel, callback, options = {}) {
  ipcMain.handle(channel, async (event, ...args) => {
    authorized(event);
    if (options.mainFrame && (!window.webContents.mainFrame || event.senderFrame !== window.webContents.mainFrame)) return false;
    if (exitInProgress() && channel.startsWith('update:')) {
      if (updateShutdown) throw new Error('종료 정리가 시작되어 업데이트할 수 없습니다. 앱을 다시 실행한 뒤 시도해 주세요.');
      if (updateExitPending) throw new Error('업데이트 설치를 확인 중입니다. 현재 확인을 마친 뒤 다시 시도해 주세요.');
      throw new Error('앱 종료가 진행 중입니다. 종료를 취소하거나 앱을 다시 실행한 뒤 다시 시도해 주세요.');
    }
    if (exitInProgress() && /^(ssh:(connect|quick-connect|address-connect)|batch:(start|preview)|automation:(start|python)|settings:save)/.test(channel)) throw new Error('종료 정리가 진행 중입니다.');
    if (!smallIpcArgs(args) && JSON.stringify(args).length > 2 * 1024 * 1024) {
      // Still pass a credential reply through the request-owner checks so the
      // associated prompt is consumed instead of lingering until its TTL.
      if (options.oversize) return options.oversize(...args);
      throw new Error('요청이 너무 큽니다.');
    }
    return callback(...args);
  });
}
function assertLocalSessions(ids) {
  if (Array.isArray(ids) && ids.some(id => typeof id === 'string' && id.startsWith('shared_'))) throw new Error('공유 세션은 읽기 전용입니다. 관리자가 공유 파일을 갱신해야 합니다.');
}
function hasAnyActiveSession(ids) {
  return typeof ssh.hasAnyActiveSession === 'function'
    ? ssh.hasAnyActiveSession(ids)
    : ssh.listConnections().some(item => ids.has(item.sessionId) && ['connecting', 'connected'].includes(item.status));
}
function listPublicSessionsByIds(ids) {
  if (!Array.isArray(ids)) throw new Error('세션 선택이 올바르지 않습니다.');
  const requested = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id) throw new Error('세션 선택이 올바르지 않습니다.');
    requested.add(id);
  }
  if (!requested.size) return [];
  const found = new Map();
  const collect = rows => {
    for (const row of rows) {
      if (row && requested.has(row.id) && !found.has(row.id)) found.set(row.id, row);
    }
  };
  // Never use connection lookups here: these use the public projections
  // already exposed by bootstrap, not connection credentials.
  const idList = [...requested];
  collect(typeof store.listSessionsByIds === 'function' ? store.listSessionsByIds(idList) : store.listSessions());
  if (found.size < requested.size) {
    const missing = idList.filter(id => !found.has(id));
    collect(typeof shared.listSessionsByIds === 'function' ? shared.listSessionsByIds(missing) : shared.listSessions());
  }
  return idList.filter(id => found.has(id)).map(id => found.get(id));
}
function profileFiles() { return [store.filePath, store.templateFilePath, shared.filePath, logLossJournal?.filePath]; }
// Generic exports must not replace a subscribed catalog, including via aliases.
// Only the dedicated publisher may confirm an exact catalog replacement.
function protectedOutputFiles() {
  return [...profileFiles(), ...(shared.listSources?.() || []).map(source => source.path)];
}
function checkOutputPath(filename) { return assertOutputPathAsync(filename, protectedOutputFiles()); }
function windowState() {
  return window && !window.isDestroyed()
    ? { maximized: window.isMaximized(), focused: window.isFocused(), runtimeTransparent }
    : { maximized: false, focused: false, runtimeTransparent };
}
function lookupSessionForConnection(id) {
  if(typeof id!=='string'||!id.startsWith('shared_'))return store.getSessionForConnection(id);
  const profile=shared.getSession(id),credentialId=store.getSettings().sharedCredentialBindings[profile.sharedSourceId];
  return profile.protocol!=='telnet'&&credentialId?store.resolveSessionWithCredential(profile,credentialId):profile;
}
function assertFileOwner(epoch) {
  if (!ownerIsCurrent(epoch) || quitting || updateShutdown || !window || window.isDestroyed() ||
      window.webContents?.isDestroyed?.()) throw staleOwnerError();
}

// Electron serializes exceptions as strings. Use the filesystem code here,
// before the operation, native error details and filename become one string.
function automationFileError(error, writing, sizeMessage) {
  switch (error?.code) {
    case 'RENDERER_GONE': return staleOwnerError();
    case 'ERR_SELECTED_SIZE': if (sizeMessage) return new Error(sizeMessage); break;
    case 'ERR_SELECTED_TYPE': case 'EISDIR': case 'ELOOP': case 'ERR_SESSION_FILE': return new Error('ERR_AUTOMATION_FILE_TYPE');
    case 'ERR_SELECTED_ENCODING': return new Error('자동화 작업 파일 형식이 올바르지 않습니다.');
    case 'ERR_PROTECTED_OUTPUT': return new Error('ERR_AUTOMATION_FILE_PROTECTED');
    case 'ENOENT': case 'ENOTDIR': return new Error(writing ? 'ERR_AUTOMATION_FOLDER_MISSING' : 'ERR_AUTOMATION_FILE_MISSING');
    case 'EPERM': case 'EACCES': case 'EROFS': return new Error('ERR_AUTOMATION_FILE_ACCESS');
    case 'EDQUOT': case 'ENOSPC': return new Error('ERR_AUTOMATION_FILE_SPACE');
    case 'EBUSY': case 'ERR_OUTPUT_PATH_BUSY': return new Error('ERR_AUTOMATION_FILE_BUSY');
    case 'ERR_AUTOMATION_OUTPUT': return new Error('ERR_AUTOMATION_OUTPUT');
  }
  return new Error(writing ? 'ERR_AUTOMATION_FILE_WRITE' : 'ERR_AUTOMATION_FILE_READ');
}
async function checkSelectedFile(filename, limit, message, epoch) {
  const stat = await fs.promises.lstat(filename);
  assertFileOwner(epoch);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error(message),{code:'ERR_SELECTED_TYPE'});
  if (stat.size > limit) throw Object.assign(new Error(message),{code:'ERR_SELECTED_SIZE'});
  return stat;
}

async function readSelectedText(filename, limit, message, epoch, { strictUtf8 = false } = {}) {
  const selected = await checkSelectedFile(filename, limit, message, epoch);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const file = await fs.promises.open(filename, flags);
  try {
    const before = await file.stat();
    assertFileOwner(epoch);
    if (!before.isFile() || before.size > limit || selected.dev !== before.dev ||
        selected.ino !== before.ino) throw new Error(message);
    // Do not trust a size check followed by an unbounded read if a file grows.
    const buffer = Buffer.allocUnsafe(before.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
      assertFileOwner(epoch);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== before.size) throw new Error(message);
    if (strictUtf8 && !require('node:buffer').isUtf8(buffer.subarray(0,offset))) {
      throw Object.assign(new Error('파일 형식을 확인해 주세요.'),{code:'ERR_SELECTED_ENCODING'});
    }
    return buffer.toString('utf8', 0, offset);
  } finally { await file.close(); }
}

async function importSecureCrt(kind, filename, epoch) {
  assertFileOwner(epoch);
  if (activeCrtImport) throw new Error('다른 SecureCRT 가져오기가 진행 중입니다.');
  const { importSecureCrtDirectoryAsync, importSecureCrtXmlFileAsync } = require('./lib/securecrt-import.cjs');
  const run = kind === 'directory' ? importSecureCrtDirectoryAsync : importSecureCrtXmlFileAsync;
  const task = new AbortController();
  activeCrtImport = task;
  try { return await run(filename, { signal: task.signal }); }
  finally { if (activeCrtImport === task) activeCrtImport = null; }
}

function installHandlers() {
  handle('batch:preview',input=>batch.preview(input));
  handle('batch:clear-preview',()=>batch.clearPreview());
  handle('batch:start',(token,options)=>{
    // Starting replaces the current result, which may still need to be
    // saved again if the pending quit is abandoned after a write error.
    if (batchChangesBlocked()) throw new Error('종료 준비 중에는 새 일괄 작업을 시작할 수 없습니다.');
    if (batch.hasManualSaves()) throw new Error('일괄 결과 파일 저장이 아직 끝나지 않았습니다. 저장이 끝난 뒤 다시 시도해 주세요.');
    return batch.start(token,options);
  });
  handle('batch:open-results',async (...args)=>{
    if(args.length!==1)throw new Error('저장한 작업을 확인해 주세요.');
    const [id]=args;
    const {autoSave}=batch.assertJob(id);
    if(autoSave?.status!=='saved')throw new Error('저장한 결과가 없습니다.');
    const directory=path.dirname(autoSave.path);
    if(!(await fs.promises.lstat(directory)).isDirectory())throw new Error('저장 폴더를 확인해 주세요.');
    batch.assertJob(id);
    return !(await shell.openPath(directory));
  });
  handle('batch:summary',()=>batch.summary());
  handle('batch:cancel', () => {
    const cancelled = batch.cancel();
    if (cancelled) {
      for (const [id, request] of requests) {
        if (request.epoch === BATCH_REQUEST_OWNER) rejectPrompt(id, new Error('일괄 작업을 취소했습니다.'));
      }
    }
    return cancelled;
  });
  handle('batch:rows',input=>batch.rows(input||{}));
  handle('batch:detail',input=>batch.detail(input||{}));
  handle('batch:list-templates',()=>store.batchTemplateSnapshot());
  handle('batch:save-template',input=>store.saveBatchTemplate(input));
  handle('batch:delete-template',(id,revision)=>store.deleteBatchTemplate(id,revision));
  handle('batch:import-targets', async () => {
    const epoch = rendererEpoch;
    const result = await dialog.showOpenDialog(window, { title: 'IP 목록 불러오기', properties: ['openFile'], filters: [{ name: 'IP 목록 (.txt, .csv)', extensions: ['txt', 'csv'] }] });
    if (result.canceled) return null;
    assertFileOwner(epoch);
    const text = await readSelectedText(result.filePaths[0], 512 * 1024, 'IP 목록은 512KB 이하로 줄인 텍스트 파일을 선택하세요.', epoch);
    assertFileOwner(epoch);
    return text.replace(/^\ufeff/, '');
  });
  registerBatchExport({handle,batch,dialog,shell,getWindow:()=>window,checkOutputPath,protectedOutputFiles,isShuttingDown:batchChangesBlocked});
  handle('automation:screen-reply',(requestId,text)=>screenReader.reply(requestId,text));
  handle('automation:jobs',()=>automation.listJobs());
  handle('automation:cancel',id=>automation.cancel(id));
  const validateOutput = async filename => {
    try { return await checkOutputPath(filename); }
    catch (error) { throw automationFileError(error,true); }
  };
  const checkOutput = async input => {
    if (!input.outputFile) return;
    if (!selectedAutomationOutputs.has(path.resolve(input.outputFile))) throw new Error('결과 저장 위치를 먼저 선택해 주세요.');
    await validateOutput(input.outputFile);
  };
  handle('automation:start',async input=>{const ownerEpoch=rendererEpoch;await checkOutput(input);if(!ownerIsCurrent(ownerEpoch)||exitInProgress())throw staleOwnerError();return automation.start(input);});
  handle('automation:python',async input=>{const ownerEpoch=rendererEpoch;await checkOutput(input);if(!ownerIsCurrent(ownerEpoch)||exitInProgress())throw staleOwnerError();if(!selectedScripts.has(path.resolve(input.scriptPath||'')))throw new Error('실행할 Python 파일을 먼저 선택해 주세요.');return automation.startPython(input);});
  handle('automation:choose-python', async () => {
    const epoch = rendererEpoch;
    const result = await dialog.showOpenDialog(window, { title: 'Python 스크립트 선택', properties: ['openFile'], filters: [{ name: 'Python', extensions: ['py'] }] });
    if (result.canceled) return null;
    assertFileOwner(epoch);
    const filename = path.resolve(result.filePaths[0]);
    const sizeMessage = '스크립트는 1MB 이하로 줄인 .py 파일을 선택하세요.';
    try { await checkSelectedFile(filename, 1024 * 1024, sizeMessage, epoch); }
    catch (error) { throw automationFileError(error,false,sizeMessage); }
    assertFileOwner(epoch);
    selectedScripts.add(filename);
    return filename;
  });
  handle('automation:choose-output', async () => {
    const epoch = rendererEpoch;
    const result = await dialog.showSaveDialog(window, { title: '자동화 결과 저장', defaultPath: 'automation-output.txt' });
    if (result.canceled) return null;
    assertFileOwner(epoch);
    const filename = await validateOutput(result.filePath);
    assertFileOwner(epoch);
    const selected = await automation.rememberOutputSelection(filename);
    assertFileOwner(epoch);
    selectedAutomationOutputs.add(selected);
    return selected;
  });
  handle('automation:open-flow', async () => {
    const epoch = rendererEpoch;
    const result = await dialog.showOpenDialog(window, { title: '자동화 작업 불러오기', properties: ['openFile'], filters: [{ name: 'SessionDock 자동화', extensions: ['json'] }] });
    if (result.canceled) return null;
    assertFileOwner(epoch);
    const sizeMessage = '자동화 작업 파일이 너무 큽니다.';
    let text, flow;
    try { text = await readSelectedText(result.filePaths[0],512 * 1024,sizeMessage,epoch,{strictUtf8:true}); }
    catch (error) { throw automationFileError(error,false,sizeMessage); }
    assertFileOwner(epoch);
    try { flow = JSON.parse(text.replace(/^\uFEFF/,'')); }
    catch { throw new Error('자동화 작업 파일 형식이 올바르지 않습니다.'); }
    if (flow?.version !== 1 || (flow.name !== undefined && typeof flow.name !== 'string')) throw new Error('자동화 작업 파일 형식이 올바르지 않습니다.');
    try { require('./lib/automation-service.cjs').validateFlowSteps(flow.steps, {editing:true}); }
    catch { throw new Error('자동화 단계가 올바르지 않습니다. 파일을 확인해 주세요.'); }
    return { name: flow.name, steps: flow.steps };
  });
  handle('automation:save-flow', async input => {
    const epoch = rendererEpoch;
    const name = input?.name ?? '';
    try { require('./lib/automation-service.cjs').validateFlowSteps(input?.steps, {name}); }
    catch { throw new Error('자동화 작업을 저장하지 않았습니다. 작업 이름(UTF-8 256바이트 이내), 대기 문자와 단계 설정을 확인해 주세요.'); }
    const content = JSON.stringify({version:1,name,steps:input.steps},null,2);
    if (Buffer.byteLength(content) > 512*1024) throw new Error('자동화 작업이 너무 큽니다.');
    const result = await dialog.showSaveDialog(window,{title:'자동화 작업 저장',defaultPath:'automation.json',filters:[{name:'SessionDock 자동화',extensions:['json']}]});
    if (result.canceled) return null;
    assertFileOwner(epoch);
    try { return writeAtomicFile(result.filePath,content,protectedOutputFiles()); }
    catch (error) { throw automationFileError(error,true); }
  });
  handle('settings:fonts', () => require('./lib/system-fonts.cjs').systemFonts());
  handle('folders:windterm-plan', () => store.planWindTermFolders());
  handle('folders:windterm-repair', revision => store.repairWindTermFolders(revision));
  handle('app:bootstrap', token => {
    const sharedSources = shared.listSources();
    const catalog = sharedSources.length
      ? { sessions: [...store.listSessions(), ...shared.listSessions()] }
      : store.catalogSnapshot(token);
    return { folders: store.listFolders(), ...catalog, sharedSources, snippets: store.listSnippets(), credentials: store.listCredentials(), settings: store.getSettings(), windowState: windowState(), defaultLogDirectory: path.join(app.getPath('userData'),'logs'), version: app.getVersion(), encryptionAvailable: safeStorage.isEncryptionAvailable(), defaultConfigPath, testMode: !app.isPackaged && !!process.env.SESSIONDOCK_TEST_USER_DATA };
  });
  handle('app:renderer-ready', () => {
    if (batchPromptPage === 'committed') batchPromptPage = 'ready';
    updateRestartReceipt?.rendererReady();
    updater?.startupReady('renderer');
    return true;
  }, { mainFrame: true });
  handle('folders:save', input => store.saveFolder(input));
  handle('folders:delete-plan', path => store.planFolderDeletion(path));
  handle('folders:delete', (path, revision) => {
    const plan = store.planFolderDeletion(path);
    if (plan) {
      const ids = new Set(plan.sessionIds);
      if (hasAnyActiveSession(ids)) throw new Error('폴더 안의 세션을 삭제하기 전에 연결을 종료해 주세요.');
    }
    return store.deleteFolder(path, revision);
  });
  handle('sessions:get-many', listPublicSessionsByIds, { mainFrame: true });
  handle('sessions:save', input => { assertLocalSessions([input?.id]); return store.saveSession(input, { requireVersion: true }); });
  handle('credentials:list', () => store.listCredentials());
  function writeCredential(action) {
    try { return action(); }
    catch (error) {
      // Electron forwards exception messages. File paths and raw OS diagnostics
      // must not be copied into the editor or an approval prompt.
      switch (error?.code) {
        case 'ERR_CREDENTIAL_CHANGED': case 'ERR_CREDENTIAL_IN_USE': case 'ERR_NOT_FOUND': throw new Error('ERR_CREDENTIAL_CHANGED');
        case 'ERR_SECRET_ENCRYPTION': case 'ERR_STORE_CHANGED': throw new Error(error.code);
        case 'EACCES': case 'EPERM': case 'EROFS': throw new Error('ERR_CREDENTIAL_ACCESS');
        case 'ENOSPC': case 'EDQUOT': throw new Error('ERR_CREDENTIAL_SPACE');
        case 'ERR_VALIDATION': throw new Error('ERR_CREDENTIAL_INVALID');
        default: throw new Error('ERR_CREDENTIAL_WRITE');
      }
    }
  }
  handle('credentials:save', input => writeCredential(() => store.saveCredential(input, { requireVersion: true })));
  handle('credentials:delete-plan', id => writeCredential(() => store.planCredentialDeletion(id, shared.listSources())));
  handle('credentials:delete', (id, options) => {
    if (!options || typeof options.revision !== 'string' || !options.revision) throw new Error('ERR_CREDENTIAL_CHANGED');
    const { detach, revision } = options;
    return writeCredential(() => store.deleteCredential(id, { detach, revision }, shared.listSources()));
  });
  handle('shared:credential', ({ sourceId, credentialId }, expected) => {
    const source = shared.listSources().find(item => item.id === sourceId);
    if (!source) throw new Error('공유 목록을 찾을 수 없습니다.');
    const bindings = { ...store.getSettings().sharedCredentialBindings };
    if (source.name !== expected?.sourceName || (bindings[sourceId] || '') !== expected?.previous) {
      throw new Error('공유 목록 또는 계정이 변경되었습니다.');
    }
    if (credentialId) {
      const account = store.listCredentials().find(item => item.id === credentialId);
      if (!account || account.name !== expected.credential?.name || account.updatedAt !== expected.credential?.updatedAt) {
        throw new Error('공유 계정이 변경되었습니다.');
      }
      bindings[sourceId] = credentialId;
    } else {
      delete bindings[sourceId];
    }
    return store.saveSettings({ sharedCredentialBindings: bindings });
  });
  function bulkSettings(input, save) {
    const failure = code => Object.assign(new Error(code), { code });
    assertLocalSessions(input?.ids);
    if (save && (typeof input?.revision !== 'string' || !input.revision)) throw failure('ERR_STALE_PLAN');
    try { return save ? store.updateSessions(input) : store.planSessionUpdates(input); }
    catch (error) {
      switch (error?.code) {
        case 'ERR_CREDENTIAL_CHANGED': case 'ERR_STALE_PLAN': case 'ERR_NOT_FOUND': case 'ERR_STORE_CHANGED': throw failure(error.code);
        case 'EACCES': case 'EPERM': case 'EROFS': throw failure('ERR_BULK_ACCESS');
        case 'ENOSPC': case 'EDQUOT': throw failure('ERR_BULK_SPACE');
        case 'ERR_VALIDATION': throw failure('ERR_BULK_INVALID');
        default: throw failure(save ? 'ERR_BULK_WRITE' : 'ERR_BULK_READ');
      }
    }
  }
  handle('sessions:plan-update-many', input => bulkSettings(input, false));
  handle('sessions:update-many', input => bulkSettings(input, true));
  handle('sessions:move', input => { assertLocalSessions(input?.ids); return store.moveSessions(input); });
  handle('sessions:delete-many', (ids, expectedUpdatedAt) => {
    if (!Array.isArray(ids)) throw new Error('세션 선택이 올바르지 않습니다.');
    assertLocalSessions(ids);
    const selected = new Set(ids);
    if (hasAnyActiveSession(selected)) throw new Error('선택한 세션을 삭제하기 전에 연결을 종료해 주세요.');
    return store.deleteSessions(ids, expectedUpdatedAt);
  });
  handle('sessions:delete', (id, expectedUpdatedAt) => { assertLocalSessions([id]); if (hasAnyActiveSession(new Set([id]))) throw new Error('세션을 삭제하기 전에 연결을 종료해 주세요.'); return store.deleteSession(id, expectedUpdatedAt); });
  handle('shared:choose-file', async () => { const result = await dialog.showOpenDialog(window, { title:'공유 세션 파일 선택', properties:['openFile'], filters:[{name:'SessionDock 공유 세션',extensions:['json']}] }); return result.canceled ? null : result.filePaths[0]; });
  const sharedErrorCodes = new Set([
  'ERR_SHARED_BUSY', 'ERR_SHARED_CHANGED', 'ERR_SHARED_DUPLICATE', 'ERR_SHARED_FILE',
  'ERR_SHARED_FORMAT', 'ERR_SHARED_LIMIT', 'ERR_SHARED_READ', 'ERR_SHARED_SIZE',
  'ERR_SHARED_TIMEOUT', 'ERR_SHARED_VALIDATION', 'ERR_SHARED_WRITE',
  'ERR_SHARED_WRITE_ACCESS', 'ERR_SHARED_WRITE_SPACE'
]);
async function sharedMutation(change) {
    const epoch = rendererEpoch;
    try { return await change(); }
    catch (error) {
      // Error.code is lost in Electron invoke responses. Do not forward an OS
      // exception, which can contain a path, a network share or file contents.
      const code = error?.code;
      throw new Error(sharedErrorCodes.has(code) ? code : 'ERR_SHARED_OPERATION');
    } finally {
      // The requesting page reloads its data once. A new page cannot receive
      // the reply and needs its own invalidation instead.
      if (epoch !== rendererEpoch) sendDirect({type:'shared-sessions-changed'});
    }
  }
  handle('shared:add', input => sharedMutation(() => shared.addSource(input)));
  handle('shared:refresh', id => sharedMutation(() => shared.refreshSource(id)));
  handle('shared:startup-notice', () => sharedStartup.takeNotice());
  handle('shared:remove', id => sharedMutation(async () => {
    const removed = await shared.removeSource(id);
    if (!removed) return false;
    // Read after awaiting the registry write. Other lists may have received
    // new bindings in the meantime. Never report a committed removal as failed.
    try {
      const bindings = { ...store.getSettings().sharedCredentialBindings };
      if (Object.hasOwn(bindings, id)) {
        delete bindings[id];
        store.saveSettings({sharedCredentialBindings:bindings});
      }
    } catch { return {removed:true, bindingPending:true}; }
    return true;
  }));
  handle('sessions:import', async kind => {
    const epoch = rendererEpoch;
    assertFileOwner(epoch);
    function commit(result, withFolders = false) {
      assertFileOwner(epoch);
      if (withFolders && !result.sessions.length && !result.folders.length) return { ...result, sessions: [], added: 0 };
      const data = { version: 1, sessions: result.sessions };
      if (withFolders) data.folders = result.folders;
      const { sessions } = commitSessionImport(store, data);
      return { ...result, sessions, added: sessions.length };
    }
    if (kind === 'securecrt') {
      const config = await fs.promises.lstat(defaultConfigPath).catch(() => null);
      assertFileOwner(epoch);
      const defaultPath = config?.isDirectory() ? defaultConfigPath : app.getPath('documents');
      const chosen = await dialog.showOpenDialog(window, { title: 'SecureCRT의 Config 또는 Sessions 폴더 선택', defaultPath, properties: ['openDirectory'] });
      if (chosen.canceled) return null;
      return commit(await importSecureCrt('directory', chosen.filePaths[0], epoch));
    }
    if (kind === 'putty') {
      // The PuTTY adapter owns registry reading and normalization. Do not
      // expose or use the lower-level raw registry reader in the IPC layer.
      const { readPuttyRegistry } = require('./lib/putty-import.cjs');
      return commit(await readPuttyRegistry(), true);
    }
    if (!['file', 'windterm', 'putty-file'].includes(kind)) throw new Error('가져오기 형식이 올바르지 않습니다.');
    if (kind === 'putty-file') {
      const chosen = await dialog.showOpenDialog(window, { title: 'PuTTY 세션 .reg 파일 선택', properties: ['openFile'], filters: [{ name: 'PuTTY 레지스트리 내보내기', extensions: ['reg'] }, { name: '모든 파일', extensions: ['*'] }] });
      if (chosen.canceled) return null;
      assertFileOwner(epoch);
      const { importPuttyReg } = require('./lib/putty-import.cjs');
      return commit(importPuttyReg(readImportSource(chosen.filePaths[0])), true);
    }
    const windterm = kind === 'windterm';
    const chosen = await dialog.showOpenDialog(window, { title: windterm ? 'WindTerm의 user.sessions 파일 선택' : '세션 설정 가져오기', properties: ['openFile'], filters: [{ name: windterm ? 'WindTerm' : 'SessionDock / SecureCRT / WindTerm / PuTTY', extensions: windterm ? ['sessions', 'json'] : ['json', 'xml', 'sessions', 'reg'] }, { name: '모든 파일', extensions: ['*'] }] });
    if (chosen.canceled) return null;
    assertFileOwner(epoch);
    const filename = chosen.filePaths[0];
    const extension = path.extname(filename).toLowerCase();
    if (!windterm && extension === '.xml') return commit(await importSecureCrt('xml-file', filename, epoch));
    const fileBytes = readImportSource(filename, { legacy: windterm });
    if (!windterm && extension === '.reg') {
      const { importPuttyReg } = require('./lib/putty-import.cjs');
      return commit(importPuttyReg(fileBytes), true);
    }
    const data = parseSessionFile(fileBytes, { windterm });
    if (windterm || Array.isArray(data)) {
      const { importWindTermSessions } = require('./lib/windterm-import.cjs');
      return commit(importWindTermSessions(data));
    }
    assertFileOwner(epoch);
    const result = commitSessionImport(store, data);
    return { added: typeof result === 'number' ? result : result?.added ?? result?.sessions?.length ?? 0, sessions: store.listSessions(), skipped: [], warnings: [] };
  });
  handle('sessions:export', async () => {
    const chosen = await dialog.showSaveDialog(window, { title: '세션 설정 내보내기', defaultPath: 'SessionDock-sessions.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (chosen.canceled) return null;
    const destination = writeAtomicFile(chosen.filePath, serializeSessionExport(store.exportData()), protectedOutputFiles());
    return { path: destination };
  });
  let windTermExportBusy = false;
  handle('sessions:export-windterm', async (...args) => {
    if (args.length) throw new Error('WindTerm 내보내기는 인자를 받지 않습니다.');
    if (windTermExportBusy) throw new Error('WindTerm 내보내기가 이미 진행 중입니다.');
    const epoch = rendererEpoch;
    const validate = () => {
      if (exitInProgress()) throw new Error('종료 중에는 저장할 수 없습니다.');
      assertFileOwner(epoch);
    };
    validate();
    windTermExportBusy = true;
    try {
      return await require('./lib/windterm-export-file.cjs').saveWindTermFile({
        dialog, parent: window, validate,
        getSessions: () => store.exportData({ effectiveUsername: true }).sessions,
        checkOutput: file => assertOutputPathAsync(file, [...new Set([
          ...protectedOutputFiles(), ...shared.listSources().map(source => source.path)
        ])])
      });
    } finally {
      windTermExportBusy = false;
    }
  }, { mainFrame: true });
  handle('snippets:list', () => store.listSnippets());
  function changeSnippet(method, input, expected) {
    try { return store[method](input, expected); }
    catch (error) {
      // Electron serializes the error message. Keep user paths and command text in main.
      const failure = code => Object.assign(new Error(code), { code });
      switch (error?.code) {
        case 'EPERM': case 'EACCES': case 'EROFS': throw failure('ERR_SNIPPET_ACCESS');
        case 'EDQUOT': case 'ENOSPC': throw failure('ERR_SNIPPET_SPACE');
        case 'ERR_VALIDATION': throw failure('ERR_SNIPPET_INVALID');
        case 'ERR_NOT_FOUND': case 'ERR_SNIPPET_CHANGED': throw failure('ERR_SNIPPET_CHANGED');
        case 'ERR_SNIPPET_LIMIT': throw failure('ERR_SNIPPET_LIMIT');
        default: throw failure('ERR_SNIPPET_WRITE');
      }
    }
  }
  handle('snippets:save', (input, expected) => changeSnippet('saveSnippet', input, expected));
  handle('snippets:delete', (id, expected) => changeSnippet('deleteSnippet', id, expected));
  handle('settings:save', async (input, options) => {
    const epoch = rendererEpoch;
    const previous = store.getSettings();
    if (options && Object.hasOwn(options, 'expectedKeymap') &&
        JSON.stringify(previous.keymap ?? null) !== JSON.stringify(options.expectedKeymap)) {
      throw new Error('키 매핑이 변경되었습니다.');
    }
    const saveGeneration = ++settingsSaveGeneration;
    const changesSource = (input.updateDirectory !== undefined && input.updateDirectory !== previous.updateDirectory) ||
      (input.updateFromLocalFolder !== undefined && input.updateFromLocalFolder !== previous.updateFromLocalFolder);
    if (updater?.installPending && changesSource) throw new Error('업데이트 설치 준비를 먼저 취소해 주세요.');
    const useLocalFolder = (input.updateFromLocalFolder ?? previous.updateFromLocalFolder) === true;
    if (useLocalFolder && input.updateDirectory && input.updateDirectory !== previous.updateDirectory) {
      const normalized = await normalizeUpdateFolder(runWorker, updater.pythonExecutable, updater.helperPath, input.updateDirectory);
      input = {...input, updateDirectory:normalized.folder};
    }
    if (!ownerIsCurrent(epoch) || exitInProgress() || saveGeneration !== settingsSaveGeneration) throw staleOwnerError();
    if (updater?.installPending && changesSource) throw new Error('업데이트 설치 준비를 먼저 취소해 주세요.');
    const next = store.saveSettings(input);
    if (changesSource || updateLocation(next) !== updateLocation(previous) || !next.updateCheckOnStartup) {
      startupUpdateGeneration++;
      updater?.cancelStartupCheck();
      updateNotice.clear();
    }
    updater?.setFolder(updateLocation(next));
    for (const error of await ssh.applyGlobalLogging(previous, next)) send({ type: 'log-error', ...error });
    return next;
  });
  handle('settings:layout', input => store.saveSettings({ layout: input }).layout);
  handle('dialog:update-directory', async () => { const chosen = await dialog.showOpenDialog(window, { title:'업데이트 폴더 선택', properties:['openDirectory'] }); return chosen.canceled ? null : chosen.filePaths[0]; });
  handle('update:status', () => updater.status());
  handle('update:open-website', () => shell.openExternal('https://sessiondock.norahc.com/'), { mainFrame: true });
  handle('update:notice', () => updateNotice.peek());
  handle('update:respond', input => updateNotice.respond(input));
  handle('update:result', async () => {
    const result = await updateResults.read();
    if (updateRestartReceipt && result?.receiptToken !== updateRestartReceipt.token) return null;
    return result;
  });
  handle('update:restart-pending', () => !!updateRestartReceipt);
  handle('update:result-ack', id => updateResults.ack(id));
  handle('update:check', async () => { if (!updater.status().busy) { startupUpdateGeneration++; updateNotice.clear(); } const epoch=rendererEpoch; const result=await updater.check(updateLocation(store.getSettings())); if(!ownerIsCurrent(epoch)){updater.invalidate();throw staleOwnerError();} return result; });
  const updateProgressIds = new Set();
  handle('update:prepare', async (expected, opId) => {
    const epoch=rendererEpoch, generation=updater.generation;
    if (opId !== undefined && (typeof opId !== 'string' || !/^[0-9a-f-]{36}$/.test(opId) || updateProgressIds.has(opId) || updateProgressIds.size >= 4096)) throw new Error('업데이트 작업 식별자가 올바르지 않습니다.');
    const status=updater.status();
    if ((!expected && status.folder === null) || (expected && (expected.generation!==generation || expected.name!==status.candidate?.name || expected.version!==status.candidate?.version))) throw new Error('업데이트가 변경되었습니다. 다시 확인해 주세요.');
    if (opId) updateProgressIds.add(opId);
    let active = true, sequence = 0, lastProgress = '';
    try {
      const result=await updater.prepare(progress => {
        const key = JSON.stringify([progress.phase,progress.completed,progress.total,progress.unit]);
        if (active && opId && key !== lastProgress && generation === updater.generation && ownerIsCurrent(epoch)) { lastProgress = key; sendDirect({...progress, opId, sequence:++sequence}); }
      });
      if(!ownerIsCurrent(epoch)){updater.invalidate();throw staleOwnerError();}
      return result;
    } finally { active = false; }
  });
  handle('update:install', async () => {
    if (!app.isPackaged) throw new Error('설치된 앱에서만 업데이트할 수 있습니다.');
    if (quitPending || updateExitPending || updater.status().busy) throw new Error('업데이트 또는 종료 작업이 진행 중입니다.');
    if (!updater.prepared) throw new Error('업데이트가 준비되지 않았습니다.');
    const epoch=rendererEpoch, generation=updater.generation, prepared=updater.prepared;
    const current=()=>{
      if (quitting || quitPending || !ownerIsCurrent(epoch)) return false;
      if (generation !== updater.generation || prepared !== updater.prepared) throw new Error('업데이트가 변경되었습니다. 다시 확인해 주세요.');
      return true;
    };
    updateExitPending=true;
    try {
      updater.confirming=true;
      try {
        const snapshot=batch?.captureExitSaves();
        const confirmed=await dialog.showMessageBox(window, {type:'question',title:'업데이트 후 다시 시작',message:'열린 연결과 작업을 종료하고 업데이트하시겠습니까?',buttons:['나중에','업데이트 후 다시 시작'],defaultId:0,cancelId:0});
        if (confirmed.response !== 1 || !current()) return false;
        if (!await requireConfirmedBatchSaves(snapshot, current) || !current()) return false;
      } finally { updater.confirming=false; }
      const runner=await updater.install({profileArg:requestedUserData ? '--user-data-dir='+path.resolve(requestedUserData) : '', theme:store.getSettings().theme});
      const invalidInstall = () => quitting || quitPending || !ownerIsCurrent(epoch) || generation !== updater.generation;
      if (invalidInstall()) { await runner.cancel(); throw new Error('업데이트가 변경되었습니다. 다시 확인해 주세요.'); }
      try { runner.assertReady(); } catch(error) { await runner.cancel(); throw error; }
      updateShutdown=true;
      retireFileSelections();
      updater.cancelStartupCheck();
      const result=await shutdownServices();
      if (invalidInstall()) {
        await runner.cancel();
        const message='종료 중 화면이나 설정이 변경되어 업데이트를 취소했습니다. 앱을 다시 실행한 뒤 시도해 주세요.';
        // After reload the original invoke has no live document to show the error.
        if (!ownerIsCurrent(epoch) && !quitting && window && !window.isDestroyed()) {
          dialog.showErrorBox('SessionDock 업데이트 취소', message);
        }
        throw new Error(message);
      }
      if(result.timedOut || result.failed) {
        await runner.cancel();
        throw new Error('종료 정리가 실패하여 업데이트를 취소했습니다. 일부 연결이 종료되었으므로 앱을 종료하고 다시 실행해 주세요.');
      }
      try { await runner.approve(); } catch(error) { await runner.cancel(); throw new Error('업데이트 승인이 실패했습니다. 앱을 종료하고 다시 실행해 주세요.'); }
      if (quitting) return true;
      quitting=true; quitReady=true;
      if(window && !window.isDestroyed()) window.forceClose=true;
      app.quit();
      return true;
    } finally { updateExitPending=false; }
  });
  handle('settings:layout-read', () => store.getSettings().layout);
  handle('settings:log-preview', input => { const current=store.getSettings();return logLocation({...current,...input},path.join(app.getPath('userData'),'logs'),{name:'예시 세션 1',host:'192.0.2.10',port:22,username:'example-user',protocol:'ssh'},'preview1').filename; });
  handle('ssh:connect', (id, { cols, rows, handshakeTimeoutMs, sshCompatibility, autoEncoding, expectedTarget, passphrase } = {}) => {
    // Only the saved quick-connect flow may supply a one-use key passphrase.
    // The service rechecks this profile after the asynchronous IPC boundary.
    if (passphrase !== undefined && (typeof passphrase !== 'string' || !passphrase || passphrase.length > 16384 || passphrase.includes('\0') ||
        expectedTarget?.protocol !== 'ssh' || expectedTarget.authType !== 'key' || expectedTarget.credentialId !== '' ||
        typeof expectedTarget.privateKeyPath !== 'string' || !expectedTarget.privateKeyPath.trim() ||
        typeof expectedTarget.updatedAt !== 'string' || !expectedTarget.updatedAt)) {
      throw new Error('개인키와 연결할 세션을 확인한 뒤 다시 시도해 주세요.');
    }
    return startOwnedConnect(rendererEpoch, () => ssh.connect(id, { cols, rows, handshakeTimeoutMs, sshCompatibility, autoEncoding, expectedTarget, passphrase }));
  });
  handle('ssh:quick-connect', (input, { cols, rows, handshakeTimeoutMs, sshCompatibility, autoEncoding, passphrase } = {}) =>
    startOwnedConnect(rendererEpoch, () => ssh.connectTemporary(input, { cols, rows, handshakeTimeoutMs, sshCompatibility, autoEncoding, passphrase })));
  handle('ssh:cancel-address', () => { addressConnectGeneration++; });
  handle('ssh:address-connect', async (address, protocol) => {
    // The owner epoch is captured when the request starts, not when it finishes: an
    // auto-connect that is still awaiting its protocol probe when the document is
    // replaced must not create a connection (and a temporary profile) afterwards
    // (V9-M-05).
    const ownerEpoch = rendererEpoch, requestGeneration = ++addressConnectGeneration;
    // Automatic mode classifies the SSH port before the SSH service opens a
    // credential prompt. A refused port, or a peer that answers with a Telnet
    // banner, is redirected to Telnet at once; a timeout or an unreadable
    // answer keeps SSH so a firewall delay never rewrites the user's intent.
    const session = parseConnectionAddress(address, protocol, store.getSettings().quickUsername);
    if (session.protocol === 'ssh' && protocol === 'auto' && session.autoProtocol && !session.explicitScheme) {
      const state = await probePort(session.host, session.port);
      // Re-checked after every await: the probe can take up to 2s, which is longer
      // than a reload.
      if (!ownerIsCurrent(ownerEpoch)) throw staleOwnerError();
      if (requestGeneration !== addressConnectGeneration) return null;
      if (state === 'refused' || state === 'telnet') {
        const { to } = telnetFallbackPorts(session.port);
        const confirmed = await dialog.showMessageBox(window, { type:'warning', title:'Telnet 연결 확인', message:`${session.host}:${to}에 Telnet으로 연결하시겠습니까?`, detail:'Telnet은 암호화되지 않으며 로그인 정보가 노출될 수 있습니다.', buttons:['취소','Telnet 연결'], defaultId:0, cancelId:0 });
        if (confirmed.response !== 1 || quitting || !ownerIsCurrent(ownerEpoch) || requestGeneration !== addressConnectGeneration) return null;
        const telnet = parseConnectionAddress(`telnet://${session.host.includes(':') ? `[${session.host}]` : session.host}:${to}`, 'telnet');
        return startOwnedConnect(ownerEpoch, () => ({ ...ssh.connectTemporary({ ...telnet, fallbackFromPort: session.port }), autoFallback: { from: session.port, to, protocol: 'ssh', reason: state } }));
      }
    }
    return startOwnedConnect(ownerEpoch, () => ssh.connectTemporary(session));
  });
  handle('ssh:release-temporary', id => ssh.releaseTemporary(id));
  handle('ssh:disconnect', async id => { await ssh.disconnect(id); await terminalOutput?.drain(id); });
  handle('ssh:disconnect-and-wait-closed', async id => {
    if (typeof id !== 'string') return false;
    const epoch = ownerEpochOf(id);
    if (!ownerIsCurrent(epoch)) return false;
    const closed = await ssh.disconnectAndWaitClosed(id, { timeoutMs: 2000 });
    await terminalOutput?.drain(id);
    // History may be recycled while waiting for the already-owned close. The
    // renderer must still be current, but the finished id need not be retained.
    return closed === true && ownerIsCurrent(epoch);
  }, { mainFrame: true });
  ipcMain.on('terminal:ack', (event, id, sequence) => { try{authorized(event);}catch{return;} if (typeof id === 'string' && id.length <= 128 && Number.isSafeInteger(sequence) && sequence > 0) terminalOutput?.acknowledge(id, sequence); });
  handle('terminal:stats', () => terminalOutput ? { ...terminalOutput.snapshot(), channels: terminalOutput.channels.size } : { mode:'legacy' });
  // Authorized input is the only signal that lets the next output chunk skip the
  // coalescing window once, so a key echo is instant while a flood stays batched.
  // The hint is taken *before* the write so the echo cannot arrive first, and it
  // never inspects the bytes: it is not a prompt/password heuristic.
  handle('ssh:input', (id, data) => {
    if (typeof data !== 'string' || data.length > 1024 * 1024) throw new Error('입력이 너무 큽니다.');
    try { terminalOutput?.noteInput(id, { bytes: data.length }); } catch { /* a hint must not block input */ }
    return ssh.input(id, data);
  });
  handle('ssh:resize', (id, cols, rows) => ssh.resize(id, cols, rows));
  handle('ssh:logging', (id, enabled) => ssh.setLogging(id, !!enabled));
  handle('ssh:info', id => ssh.getConnectionInfo(id));
  const rejectOversizedReply = Symbol('rejectOversizedReply');
  const replyToPrompt = (id, answer) => {
    const request = requests.get(id);
    if (!request || request.ownerWebContents !== window.webContents || request.replyEpoch !== rendererEpoch || Date.now() >= request.deadline) return false;
    if (request.epoch === BATCH_REQUEST_OWNER) {
      if (!batch?.job?.active || batch.job.cancelled || !batch.connections?.has(request.connectionId)) return false;
    } else if (!ownerIsCurrent(request.epoch) || ownerEpochOf(request.connectionId) !== request.epoch ||
        !ssh?.listConnections().some(item => item.id === request.connectionId && ['connecting','connected'].includes(item.status))) return false;
    const rejectInvalid = () => {
      const error = new Error('인증 응답이 올바르지 않습니다.'); error.code = 'AUTH_REQUIRED';
      requests.delete(id); clearTimeout(request.timer);
      window.webContents.send('app:event', { type: 'prompt-expired', requestId: id });
      request.reject(error);
      return false;
    };
    if (answer === rejectOversizedReply) {
      if (request.kind === 'credentials') return rejectInvalid();
      throw new Error('요청이 너무 큽니다.');
    }
    if (request.kind === 'credentials') {
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return rejectInvalid();
      if (answer.cancelled === true) {
        if (Object.keys(answer).some(key => !['cancelled','accept'].includes(key)) || (answer.accept !== undefined && answer.accept !== false)) return rejectInvalid();
      } else {
        if (Object.keys(answer).some(key => !request.fields.includes(key)) || request.fields.some(field =>
          typeof answer[field] !== 'string' || answer[field].length > (field === 'username' ? 256 : 16384) ||
          (field === 'username' && (!answer[field].trim() || /[\x00-\x1f\x7f]/.test(answer[field]))))) return rejectInvalid();
      }
    }
    requests.delete(id); clearTimeout(request.timer); request.resolve(answer); return true;
  };
  handle('ssh:reply', replyToPrompt, { mainFrame: true, oversize: id => replyToPrompt(id, rejectOversizedReply) });
  handle('files:list', (id, remotePath) => ssh.listDirectory(id, remotePath));
  handle('files:create-directory', (id, parent, name) => ssh.createDirectory(id, parent, name));
  handle('files:rename', (id, remotePath, newName, expected) => ssh.renameRemote(id, remotePath, newName, expected));
  handle('files:remove', (id, remotePath, expectedType) => ssh.removeRemote(id, remotePath, expectedType));
  handle('files:properties', (id, remotePath) => ssh.remoteProperties(id, remotePath));
  handle('files:cancel-transfer', (id, transferId) => ssh.cancelTransfer(id, transferId));
  handle('files:download', async (id, remotePath) => {
    const chosen = await dialog.showSaveDialog(window, { title: '파일 다운로드', defaultPath: path.posix.basename(remotePath) });
    if (chosen.canceled) return null;
    const destination = await checkOutputPath(chosen.filePath);
    try {
      const result = await ssh.download(id, remotePath, destination);
      // The transfer event carries the detailed warning. Suppress a second,
      // unqualified success notification when the local part could not be removed.
      return result?.cleanupIncomplete ? { path: destination, cleanupIncomplete: true } : { path: destination };
    } catch (error) {
      if (error.code === 'TRANSFER_CANCELLED') return null;
      throw error;
    }
  });
  handle('files:upload', async (id, remoteDirectory) => {
    const chosen = await dialog.showOpenDialog(window, { title: '업로드할 파일 선택', properties: ['openFile', 'multiSelections'] });
    if (chosen.canceled) return null;
    return uploadFiles({ ssh, id, directory: remoteDirectory, filePaths: chosen.filePaths,
      confirm: options => dialog.showMessageBox(window, options) });
  });
  handle('dialog:key', async () => {
    const chosen = await dialog.showOpenDialog(window, { title: 'SSH 개인키 선택', properties: ['openFile'], filters: [{ name: '모든 파일', extensions: ['*'] }] });
    return chosen.canceled ? null : chosen.filePaths[0];
  });
  handle('dialog:log-directory', async () => { const chosen=await dialog.showOpenDialog(window,{title:'로그 저장 폴더 선택',defaultPath:store.getSettings().logDirectory||path.join(app.getPath('userData'),'logs'),properties:['openDirectory','createDirectory']});return chosen.canceled?null:chosen.filePaths[0]; });
  handle('app:show-data', () => shell.openPath(app.getPath('userData')));
  handle('app:create-shortcut', async () => {
    // The renderer supplies no target, ID or path: main resolves launch identity
    // so a compromised renderer cannot point a shortcut at another executable.
    const result = writeDesktopShortcut({ shell, app, fs, path });
    return result.success ? result : { success: false, error: result.error };
  });
  handle('app:show-logs', async () => { const directory=store.getSettings().logDirectory||path.join(app.getPath('userData'),'logs');await fs.promises.mkdir(directory,{recursive:true});return shell.openPath(directory); });
  handle('clipboard:read', async () => (await clipboard.readText()).slice(0, 1024 * 1024));
  handle('clipboard:write', (text, options) => {
    validateClipboardOptions(options);
    const epoch = rendererEpoch, ownerWindow = window;
    return clipboardWriter.write(text, { isCurrent: () => !quitting && !updateShutdown && ownerIsCurrent(epoch) && !!ownerWindow && window === ownerWindow && !ownerWindow.isDestroyed() && !ownerWindow.webContents.isDestroyed() });
  });
  handle('window:state', windowState);
  handle('window:action', action => { if (action === 'minimize') window.minimize(); else if (action === 'maximize') window.isMaximized() ? window.unmaximize() : window.maximize(); else if (action === 'close') window.close(); });
}
function createWindow() {
  // This terminal app already disables spellcheck per window. Disable it on the
  // session too, so Chromium does not download unused dictionaries on first run.
  electronSession.defaultSession.setSpellCheckerEnabled(false);
  const geometry = geometryForDisplay(displayAtCursor(screen));
  runtimeTransparent = Number(store.getSettings().terminalTransparency) > 0;
  const surface = runtimeTransparent
    ? { transparent: true, backgroundColor: '#00000000' }
    : { transparent: false, backgroundColor: '#1d2024' };
  window = new BrowserWindow({ ...geometry, ...surface, title: 'SessionDock', icon: path.join(__dirname, '..', 'assets', 'icon.png'), autoHideMenuBar: true, show: false, frame: false, thickFrame: true, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false } });
  // The caption fallback exists only for the transparent Electron window whose
  // forced thickFrame:false loses native double-click handling. Opaque frameless
  // windows retain the normal Windows hit-testing path and must not be intercepted.
  if (runtimeTransparent) installWindowCaption(window);
  installWindowGeometry(window, screen);
  if (process.platform === 'win32' && typeof window.setAppDetails === 'function') {
    const launch = resolveLaunchSpec({
      platform: process.platform,
      isPackaged: app.isPackaged,
      portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE,
      execPath: process.execPath
    });
    if (launch.supported) {
      try {
        // relaunchCommand and relaunchDisplayName must be set together so the
        // running window's pin relaunches the original portable, not the
        // temporary extraction directory.
        window.setAppDetails({
          appId: launch.appId,
          appIconPath: launch.icon,
          appIconIndex: launch.iconIndex,
          relaunchCommand: launch.relaunchCommand,
          relaunchDisplayName: launch.displayName
        });
      } catch (error) {
        console.error('Failed to set app details:', error);
      }
    } else if (!app.isPackaged) {
      // Expected in development: no product shortcut target exists, and writing
      // window relaunch details would point a pin at electron.exe.
      console.warn('Skipping app details:', launch.error);
    } else {
      console.error('Failed to set app details:', launch.error);
    }
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== pageUrl) event.preventDefault(); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  // A top-level renderer navigation replaces the document that owned every
  // interactive connection. The epoch is bumped here, at the START of the load, so
  // work that is still awaiting (an auto-probe, an authentication reply, a log open)
  // is fenced before it can create a socket (V9-M-05). Retirement also looks
  // at live connections whose owner stamp was never recorded.
  window.webContents.on('did-start-navigation', details => {
    const isMainFrame = details?.isMainFrame !== false;
    if (!isMainFrame || details?.isSameDocument) return;
    rendererEpoch++;
    batchPromptPage = 'loading';
    rejectStaleRequests(true);
    retireFileSelections();
    updater?.startupRendererUnready();
  });
  window.webContents.on('did-navigate', (event, url) => {
    if (batchPromptPage === 'loading' && (url ?? event?.url) === pageUrl) batchPromptPage = 'committed';
  });
  window.webContents.on('did-finish-load', () => {
    // The new page starts with no tabs, so it cannot adopt the previous page's
    // sockets. Retire them and drop the display backlog that can never be rendered.
    // The epoch gate above already stopped new work; this is the teardown. Retirement
    // is filtered by owner epoch, so a connection the reloaded document has already
    // opened is never touched.
    const retired = retireRendererPage('reload');
    if (retired.length) console.warn(`Renderer reloaded: retired ${retired.length} orphaned connection(s).`);
  });
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, url, isMainFrame) => {
    // A failed load leaves the old page's sockets behind while the epoch has already
    // been bumped: nothing can adopt or answer them, so the same retirement has to run
    // without waiting for a `did-finish-load` that will never arrive (V9-M-05).
    if (isMainFrame === false || errorCode === -3 /* ERR_ABORTED: a newer load superseded this one */) return;
    if (url && url !== pageUrl) return;
    batchPromptPage = 'offline';
    const retired = retireRendererPage('navigation-failure');
    if (retired.length) console.warn(`Renderer load failed (${errorDescription}): retired ${retired.length} connection(s).`);
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    // A crashed renderer leaves the same orphans; the next page cannot adopt them.
    rendererEpoch++;
    batchPromptPage = 'offline';
    retireFileSelections();
    updater?.startupRendererUnready();
    const retired = retireRendererPage('crash');
    if (retired.length) console.warn(`Renderer gone (${details?.reason || 'crashed'}): retired ${retired.length} connection(s).`);
  });
  for (const name of ['maximize', 'unmaximize', 'restore', 'focus', 'blur']) window.on(name, () => sendDirect({ type: 'window-state', ...windowState() }));
  window.once('ready-to-show', () => {
    window.show();
    updateRestartReceipt?.shown();
    updater?.startupReady('window');
  });
  window.on('close', requestOrdinaryQuit);
  window.on('closed', () => { retireFileSelections();screenReader?.close();terminalOutput?.close(); for (const request of requests.values()) { clearTimeout(request.timer); request.reject(new Error('앱이 종료되었습니다.')); } requests.clear(); window = null; });
  window.loadURL(pageUrl);
}
app.whenReady().then(() => {
  if (!primaryInstance) return;
  protocol.handle(APP_SCHEME, createAppProtocol(path.join(__dirname, '..')));
  const root = app.getPath('userData');
  logLossJournal = new LogLossJournal(root);
  updateResults = createUpdateResults(root);
  if (app.isPackaged) {
    const installDir = path.dirname(process.execPath);
    const receiptRoot = app.commandLine.getSwitchValue('sessiondock-update-root');
    const receiptToken = app.commandLine.getSwitchValue('sessiondock-update-token');
    if (receiptRoot && receiptToken) updateRestartReceipt = createRestartReceipt({ root: receiptRoot, token: receiptToken, installDir, userDataDir: root, version: app.getVersion() });
    retryCleanup({ installDir, userDataDir: root });
  }
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  store = new SessionStore(root, {
    encrypt: text => { if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 자격 증명 암호화를 사용할 수 없습니다. 개인키 암호 저장 옵션을 해제해 주세요.'); return safeStorage.encryptString(text).toString('base64'); },
    decrypt: text => { if (!safeStorage.isEncryptionAvailable()) throw new Error('저장된 자격 증명을 복호화할 수 없습니다.'); return safeStorage.decryptString(Buffer.from(text, 'base64')); }
  });
  updater = new UpdateService({deferStartup:true,requireRendererReady:true,pythonExecutable:app.isPackaged?path.join(process.resourcesPath,'python-runtime','python.exe'):path.join(__dirname,'../assets/python-runtime/python.exe'),helperPath:app.isPackaged?path.join(process.resourcesPath,'automation','update_helper.py'):path.join(__dirname,'../assets/automation/update_helper.py'),currentVersion:app.getVersion(),installDir:path.dirname(process.execPath),userDataDir:root});
  updater.setFolder(updateLocation(store.getSettings()));
  shared = new SharedSessions({root});
  sharedStartup = createSharedStartup({ initialize: () => shared.initialize(), onChanged: () => sendDirect({type:'shared-sessions-changed'}), onNotice: () => sendDirect({type:'shared-startup-notice'}) });
  ssh = new ConnectionService({ pythonExecutable: updater.pythonExecutable, waitForInitialSize: 'required', lookupSession: lookupSessionForConnection, resolveTemporaryCredential: (profile, id) => store.resolveSessionWithCredential(profile, id), emit: send, ask, knownHosts: { get: key => store.getKnownHost(key), set: (key, fingerprint, expected) => store.trustKnownHost(key, fingerprint, expected) }, logDirectory: path.join(root, 'logs'), getLogSettings:()=>store.getSettings(), binaryOutput: !legacyOutput, receiveSource:source=>terminalOutput?.attachReceiveSource(source.id,source) });
  screenReader=new AutomationScreenReader({synchronize:(id,options)=>terminalOutput?.synchronize(id,options),isConnected:id=>!!window&&!window.isDestroyed()&&ssh.getConnectionInfo(id).status==='connected',send:sendDirect});
  automation=new AutomationService({readScreen:(...args)=>screenReader.read(...args),getConnectionInfo:id=>ssh.getConnectionInfo(id),input:(id,text,options)=>options?.disconnect?ssh.disconnect(id):ssh.input(id,text),emit:sendDirect,logDirectory:path.join(root,'logs'),pythonExecutable:app.isPackaged?path.join(process.resourcesPath,'python-runtime','python.exe'):path.join(__dirname,'../assets/python-runtime/python.exe'),bridgePath:app.isPackaged?path.join(process.resourcesPath,'automation','python_bridge.py'):path.join(__dirname,'../assets/automation/python_bridge.py')});
  batch=new BatchService({
    autoSaveDirectory:()=>batchDirectory(store.getSettings(),path.join(root,'logs')),
    saveResult:(job,rows)=>saveBatch(job,rows,protectedOutputFiles()),
    // New keys are accepted unattended for the duration of one job only; the
    // batch writes them to its own ephemeral map, never to the interactive
    // known-hosts store. A *changed* key is a spoofing signal and always needs
    // an operator decision, so it is not auto-accepted here.
    autoTrustHostKey:true,
    autoTrustChangedHostKey:false,
    knownHosts:{get:key=>store.getKnownHost(key)},
    resolveCredential:(profile,id)=>store.resolveSessionWithCredential(profile,id),
    emit:sendDirect,
    ask,
    onDisconnect:expireBatchPrompts
  });
  if(!legacyOutput)terminalOutput = new TerminalOutput({
    send:sendDirect,
    // Addon pressure is independent of receive high/low-water channel control.
    onReceivePressure:pressure=>sendDirect({type:'receive-pressure',id:pressure.id,paused:pressure.paused,reason:pressure.reason}),
    onPressure:pressure=>{
      if(!window||window.isDestroyed())return;
      window.webContents.send('app:event',{type:'output-pressure',id:pressure.id,burst:pressure.burst,soft:pressure.soft,queuedBytes:pressure.queuedBytes,inFlightBytes:pressure.inFlightBytes});
    },
    // Bounded memory: only an explicit, one-shot backlog decision ends a session.
    // The normal disconnect path still produces the final status; this only
    // records the cause so the UI can name it instead of blaming the network.
    onOverflow:overflow=>{
      const notify=(message,code)=>sendDirect({type:'overflow',id:overflow.id,code,message});
      try{
        if(overflow.reason==='consumer-gone'){
          notify('화면 프로세스가 출력을 받을 수 없어 연결을 종료했습니다.','CONSUMER_GONE');
          ssh?.disconnect(overflow.id,{...overflow,code:'CONSUMER_GONE'});
          return;
        }
        notify('출력 처리 대기 한도를 초과했습니다. 연결을 안전하게 종료했습니다.','OUTPUT_BACKLOG_LIMIT');
        // The connection is still live here: this is an intentional close, never
        // a silent reconnect or chunk drop.
        ssh?.disconnect(overflow.id,{...overflow,code:'OUTPUT_BACKLOG_LIMIT'});
      }catch{}
    }
  });
  electronSession.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  require('./lib/session-table-ipc.cjs').registerTableImport({handle,dialog,getWindow:()=>window,store,protectedFiles:protectedOutputFiles,owner:()=>rendererEpoch});
  folderSharedExport = require('./lib/folder-shared-export-ipc.cjs').registerFolderSharedExport({handle,dialog,getWindow:()=>window,store,protectedFiles:profileFiles,sharedSourceFiles:()=>shared.listSources().map(source=>source.path),owner:()=>rendererEpoch,isShuttingDown:()=>updateShutdown||quitting});
  installHandlers(); createWindow();
  sharedStartup.start();
  updateNotice = createUpdateNotice({ getSettings:()=>store.getSettings(), getStatus:()=>updater.status(), getGeneration:()=>updater.generation, onNotice:()=>sendDirect({type:'update-notice'}) });
  if(store.getSettings().updateCheckOnStartup) {
    const folder=updateLocation(store.getSettings()), startupGeneration=startupUpdateGeneration;
    if (folder !== '') updater.scheduleStartupCheck(folder, result => {
      if (startupGeneration === startupUpdateGeneration) updateNotice.publish(result.candidate, folder, result.generation);
    }, () => {
      const settings = store.getSettings();
      return !!settings.updateCheckOnStartup && updateLocation(settings) === folder;
    });
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch(error => { dialog.showErrorBox('SessionDock 시작 실패', startupErrorText(error)); app.quit(); });
app.on('window-all-closed', () => app.quit());
// Window close and app.quit capture the same receipts before any dialog.
function requestOrdinaryQuit(event) {
  if (quitting && quitReady) return;
  event.preventDefault();
  if (quitting || quitPending || updateExitPending) return;
  quitPending = true;
  void finishOrdinaryQuit();
}
async function finishOrdinaryQuit() {
  try {
    const snapshot = batch?.captureExitSaves();
    const connections = ssh?.listConnections().filter(c => ['connected', 'connecting'].includes(c.status)) || [];
    const batchRunning = batch?.summary()?.active;
    if (window && !window.isDestroyed() && !window.forceClose && (connections.length || batchRunning) && store.getSettings().confirmAppExit) {
      const answer = await dialog.showMessageBox(window, {
        type: 'question', title: 'SessionDock 종료',
        message: `${batchRunning?'실행 중인 일괄 작업을 취소하고 ':''}${connections.length}개의 연결을 종료한 뒤 앱을 닫으시겠습니까?`,
        buttons: ['돌아가기', '연결 종료 후 닫기'], defaultId: 0, cancelId: 0
      });
      if (answer.response !== 1) return;
    }
    if (!await requireConfirmedBatchSaves(snapshot)) return;
  } catch (error) {
    const canStay = window && !window.isDestroyed();
    if (canStay) window.forceClose = false;
    dialog.showErrorBox(canStay ? 'SessionDock 종료 취소' : 'SessionDock 결과 저장 실패', error.message);
    if (canStay) return;
  } finally { quitPending = false; }
  quitting = true;
  retireFileSelections();
  updater?.cancelStartupCheck();
  let serviceResult;
  const shutdown = createServiceShutdown([async () => { serviceResult = await shutdownServices(); }, () => updater?.close()]);
  const result = await shutdown();
  if (result.timedOut || serviceResult?.timedOut) { console.error('SessionDock 종료 정리가 제한 시간을 초과했습니다. 미완료 파일 작업이 있을 수 있습니다.'); app.exit(1); }
  else { quitReady = true; app.quit(); }
}
app.on('before-quit', requestOrdinaryQuit);
