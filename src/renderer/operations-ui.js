import { createLayoutPersistence, createOperationsReads, createSessionIndex } from './layout-persistence.cjs';
import { connectionTarget } from './context-utils.cjs';
import { applyPasswordVisibility, passwordToggleLabel } from './password-visibility.js';
// These managers only edit saved metadata. Connection/tab operations belong to ctx.
const AUTH_TYPES = [['password', '비밀번호'], ['key', '개인키 파일'], ['agent', 'SSH 에이전트']];
const ENCODINGS = [['utf-8', '기본'], ['cp949', '한국어 CP949'], ['euc-kr', '한국어 EUC-KR'], ['shift_jis', '일본어 Shift_JIS'], ['gb18030', '중국어 GB18030'], ['big5', '중국어 Big5']];
const MAX_WORKSPACES = 50;
const MIXED = '__operations_mixed__';
const clone = value => structuredClone(value);
const shared = session => !!(session?.sharedSourceId || session?.readOnly || session?.shared || String(session?.id || '').startsWith('shared_'));
const errorText = error => String(error?.message || error || '작업을 완료하지 못했습니다.').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

function node(tag, className = '', text) {
  const result = document.createElement(tag);
  result.className = className;
  if (text !== undefined) result.textContent = String(text);
  return result;
}

function input(name, type = 'text', options = {}) {
  const result = node('input');
  result.name = name;
  result.type = type;
  Object.assign(result, options);
  return result;
}

function select(name, choices) {
  const result = node('select');
  result.name = name;
  for (const [value, label] of choices) {
    const option = node('option', '', label);
    option.value = value;
    result.append(option);
  }
  return result;
}

function label(text, control, className = '') {
  const result = node('label', className);
  result.append(node('span', '', text), control);
  return result;
}

function check(text, control) {
  const result = node('label', 'check-label');
  result.append(control, node('span', '', text));
  return result;
}

function button(text, action, className = 'secondary-button small') {
  const result = node('button', className, text);
  result.type = 'button';
  if (action) result.dataset.action = action;
  return result;
}

function hint(text) { return node('p', 'field-hint', text); }

function limitedNames(parent, items, getName = item => item.name) {
  parent.replaceChildren();
  const list = node('ul', 'operations-names');
  for (const item of items.slice(0, 12)) list.append(node('li', '', getName(item)));
  parent.append(list);
  if (items.length > 12) parent.append(hint(`외 ${items.length - 12}개 · 총 ${items.length}개`));
}

// Whitelist metadata even if an older/misconfigured API includes extra fields.
function credentialsFrom(result) {
  const rows = Array.isArray(result) ? result : result?.credentials;
  if (!Array.isArray(rows)) throw new Error('공통 계정 목록 응답이 올바르지 않습니다.');
  return rows.map(item => {
    if (!item || typeof item.id !== 'string' || !item.id) throw new Error('공통 계정 ID가 올바르지 않습니다.');
    const usedBy = Array.isArray(item.usedBy) ? item.usedBy.map(session => typeof session === 'string'
      ? { id: session, name: session } : { id: String(session.id || ''), name: String(session.name || session.id || '') }) : [];
    return { id: item.id, name: String(item.name || ''), username: String(item.username || ''),
      updatedAt: item.updatedAt, authType: item.authType || 'password', hasPassphrase: !!item.hasPassphrase,
      privateKeyPath: String(item.privateKeyPath || ''), agentPath: String(item.agentPath || ''), usedBy,
      usageCount: Math.max(usedBy.length, Number.isInteger(item.usageCount) ? item.usageCount : 0,
        Number.isInteger(item.usedBy) ? item.usedBy : 0) };
  });
}

export function workspaceLayoutSummary(descriptor) {
  const tabs = Array.isArray(descriptor?.sessionIds) ? descriptor.sessionIds.length : 0;
  const groups = Array.isArray(descriptor?.splitGroups) ? descriptor.splitGroups.length : 0;
  const layout = groups ? `분할 탭 ${groups}개` :
    descriptor?.split ? (descriptor.splitDirection === 'rows' ? '위아래 분할' : '좌우 분할') : '일반 탭 보기';
  return `탭 ${tabs}개 · ${layout}`;
}

function layoutFrom(layout) {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) throw new Error('화면 배치 설정을 불러오지 못했습니다.');
  return clone(layout);
}

/**
 * Install once after document.body exists. Dialogs are inserted synchronously;
 * open methods also show synchronously, with API failures reported inline.
 * API: saveCredential(input), planCredentialDeletion(id), deleteCredential(id, {detach, revision}),
 * bootstrap(), updateSessions({ids, patch}), readLayout(), saveLayout(layout).
 */
export function installOperationsUI(ctx) {
  const { api, state } = ctx;
  const layoutPersistence = ctx.layoutPersistence || createLayoutPersistence({api,onSaved:setLayout});
  const operationReads = createOperationsReads({ api });
  const stateSessionIndex = createSessionIndex(state);
  const existing = document.getElementById('credentials-dialog');
  if (existing) throw new Error('운영 관리 UI가 이미 설치되어 있습니다.');
  const stylesheet = new URL('operations.css', document.baseURI).href;
  if (![...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href === stylesheet)) {
    const link = node('link'); link.rel = 'stylesheet'; link.href = stylesheet;
    link.dataset.operationsStyles = ''; document.head.append(link);
  }

  function announce(text) {
    try { Promise.resolve(ctx.toast?.(text)).catch(() => {}); } catch { /* Persistence has already succeeded. */ }
  }

  function dialog(id, title, className) {
    const element = node('dialog', `modal operations-modal ${className || ''}`);
    element.id = id;
    element.setAttribute('aria-labelledby', `${id}-title`);
    const form = node('form'); form.noValidate = true;
    const header = node('div', 'modal-header');
    const heading = node('h2', '', title); heading.id = `${id}-title`;
    const closeButton = button('×', 'close', 'icon-button modal-close');
    closeButton.setAttribute('aria-label', '닫기'); closeButton.title = '닫기';
    header.append(heading, closeButton);
    const controls = node('fieldset', 'operations-controls');
    const body = node('div', 'modal-body');
    const error = node('div', 'form-error operations-error');
    error.id = `${id}-error`; error.setAttribute('role', 'alert'); error.setAttribute('aria-live', 'assertive');
    const status = node('div', 'operations-status'); status.setAttribute('role', 'status');
    const footer = node('div', 'modal-footer');
    body.append(status); controls.append(error, body, footer); form.append(header, controls); element.append(form);
    document.body.append(element);
    let opener = null, cleaned = true, operation = 0;
    const view = { element, form, body, footer, error, status, busy: false, cancellable: false, generation: 0,
      focus: () => closeButton.focus(),
      nextFocus: null,
      setError(value) {
        error.textContent = value ? errorText(value) : '';
        if (value && element.open) error.scrollIntoView({ block: 'nearest' });
      },
      content(...children) { body.appendChild(node('div', 'operations-content')).append(...children); },
      show() {
        if (element.open) { view.focus(); return false; }
        if (view.busy) return false;
        opener = document.activeElement; cleaned = false; view.generation++;
        view.setError(''); status.textContent = ''; element.showModal(); view.focus(); return true;
      },
      cleanup() {
        if (cleaned) return;
        cleaned = true; view.generation++; view.onClose?.();
        if (view.busy && view.cancellable) {
          operation++; view.busy = false; controls.disabled = false; closeButton.disabled = false;
          element.setAttribute('aria-busy', 'false'); view.sync?.();
        }
      },
      close() {
        if (view.busy && !view.cancellable) return;
        if (view.requestClose?.()) return;
        view.cleanup(); element.close();
      },
      async run(task, { cancellable = false } = {}) {
        if (view.busy) return;
        const generation = view.generation, ticket = ++operation;
        view.busy = true; view.cancellable = cancellable; controls.disabled = true; closeButton.disabled = !cancellable;
        element.setAttribute('aria-busy', 'true'); view.setError('');
        try { await task(); }
        catch (error) { if (generation === view.generation && element.open) view.setError(error); }
        finally {
          if (ticket === operation) {
            view.busy = false; controls.disabled = false; closeButton.disabled = false;
            element.setAttribute('aria-busy', 'false'); view.sync?.();
            if (element.open && view.nextFocus && !view.nextFocus.matches(':disabled')) view.nextFocus.focus();
            else if (element.open && (!element.contains(document.activeElement) || document.activeElement === element || document.activeElement.matches(':disabled'))) view.focus();
            view.nextFocus = null;
          }
        }
      },
      on(control, event, callback, options) {
        control.addEventListener(event, e => {
          e.preventDefault();
          // Calling inside the async task catches synchronous validation errors too.
          void view.run(() => callback(e), options);
        });
      },
      finish() { view.cleanup(); element.close(); }
    };
    closeButton.addEventListener('click', () => view.close());
    form.addEventListener('submit', event => event.preventDefault());
    element.addEventListener('cancel', event => { event.preventDefault(); view.close(); });
    element.addEventListener('close', () => {
      // A queued close event must not clean a dialog that has since reopened.
      if (element.open) return;
      view.cleanup();
      if (opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
    });
    return view;
  }

  const confirmation = dialog('operations-confirm-dialog', '확인', 'operations-confirm');
  const confirmationText = node('div', 'operations-confirm-text');
  confirmation.content(confirmationText);
  const decline = button('취소', 'cancel'), accept = button('확인', 'confirm', 'primary-button small');
  confirmation.footer.append(decline, accept);
  let resolveConfirmation = null;
  function resolveConfirm(value) {
    const resolve = resolveConfirmation; resolveConfirmation = null;
    confirmation.close(); resolve?.(value);
  }
  confirmation.focus = () => decline.focus();
  confirmation.onClose = () => { const resolve = resolveConfirmation; resolveConfirmation = null; resolve?.(false); };
  decline.addEventListener('click', () => resolveConfirm(false));
  accept.addEventListener('click', () => resolveConfirm(true));
  // Cancel keeps initial focus; removing or overwriting saved data uses the red action.
  function confirm(title, text, action, { danger = true } = {}) {
    if (resolveConfirmation) resolveConfirm(false);
    confirmation.element.querySelector('h2').textContent = title;
    confirmationText.textContent = text; accept.textContent = action; accept.classList.toggle('danger', danger);
    confirmation.show(); confirmation.body.scrollTop = 0;
    return new Promise(resolve => { resolveConfirmation = resolve; });
  }

  // Credential manager: metadata is the only data ever copied into the editor.
  const credentials = dialog('credentials-dialog', '공통 계정 관리', 'operations-credentials');
  const credentialList = select('credentialList', []); credentialList.size = 11; credentialList.id = 'operations-credential-list';
  const credentialFilter = input('credentialFilter', 'search', { placeholder: '이름 또는 사용자 이름 검색', maxLength: 256, autocomplete: 'off' });
  credentialFilter.setAttribute('aria-label', '공통 계정 검색');
  credentialFilter.setAttribute('aria-controls', credentialList.id);
  const credentialTools = node('div', 'operations-toolbar');
  const newCredential = button('새 계정', 'credential-new'), reloadCredentials = button('새로고침', 'credential-refresh');
  credentialTools.append(newCredential, reloadCredentials);
  const credentialSidebar = node('div', 'operations-list-panel');
  credentialList.setAttribute('aria-label', '공통 계정');
  credentialSidebar.append(credentialFilter, credentialList, credentialTools);
  const credentialEditor = node('div', 'operations-editor');
  const credentialFields = {
    name: input('name', 'text', { maxLength: 256, required: true, autocomplete: 'off' }),
    username: input('username', 'text', { maxLength: 256, autocomplete: 'off' }),
    authType: select('authType', AUTH_TYPES),
    privateKeyPath: input('privateKeyPath', 'text', { maxLength: 4096, autocomplete: 'off' }),
    passphrase: input('passphrase', 'password', { autocomplete: 'new-password', maxLength: 16384 }),
    agentPath: input('agentPath', 'text', { maxLength: 4096, autocomplete: 'off', placeholder: '비워 두면 Windows OpenSSH 에이전트 사용' }),

    clearPassphrase: input('clearPassphrase', 'checkbox')
  };
  function credentialActionField(title, control, actionButton) {
    control.id = `operations-credential-${control.name}`;
    const caption = node('label', '', title); caption.htmlFor = control.id;
    const row = node('div', 'operations-input-action'); row.append(control, actionButton);
    const field = node('div', 'operations-credential-field'); field.append(caption, row);
    return field;
  }
  const browseCredentialKey = button('찾아보기…', 'credential-browse-key');
  browseCredentialKey.setAttribute('aria-label', '개인키 파일 찾아보기');
  const secretToggles = new Map();
  function credentialSecretField(title, control) {
    // Same eye glyph as the session dialog: the control is a transparent
    // overlay button inside the field so it never grows the form row.
    const toggle = node('button', `password-toggle-button credential-toggle-${control.name}`);
    toggle.type = 'button'; toggle.dataset.action = `credential-toggle-${control.name}`;
    toggle.setAttribute('aria-label', passwordToggleLabel(title, false));
    toggle.title = passwordToggleLabel(title, false);
    const field = credentialActionField(title, control, toggle);
    field.classList.add('operations-secret-field');
    toggle.setAttribute('aria-controls', control.id);
    secretToggles.set(control, { toggle, title });
    applyPasswordVisibility(control, toggle, false, title);
    toggle.addEventListener('click', () => {
      if (control.disabled) return;
      applyPasswordVisibility(control, toggle, control.type === 'password', title);
    });
    return field;
  }
  const passwordPolicyHint = hint('공통 계정에는 비밀번호를 저장하지 않습니다. 연결할 때 입력해 주세요.');
  const keyField = credentialActionField('개인키 파일 경로', credentialFields.privateKeyPath, browseCredentialKey);
  const passphraseField = credentialSecretField('새 개인키 암호', credentialFields.passphrase);
  const passphraseHint = hint('');
  passphraseHint.id = 'credential-secret-hint';
  credentialFields.passphrase.setAttribute('aria-describedby', passphraseHint.id + ' credential-secret-state');
  const agentField = label('SSH 에이전트 경로', credentialFields.agentPath);

  const clearPassphraseField = check('저장된 개인키 암호 삭제', credentialFields.clearPassphrase);
  const credentialMetadata = node('div', 'operations-metadata');
  credentialMetadata.id = 'credential-secret-state';
  credentialMetadata.setAttribute('role', 'status');
  const credentialUsage = node('div', 'operations-usage');
  credentialEditor.append(label('이름', credentialFields.name), label('사용자 이름', credentialFields.username),
    label('인증 방식', credentialFields.authType), passwordPolicyHint, keyField, passphraseField, passphraseHint, agentField,
    clearPassphraseField, credentialMetadata, credentialUsage);
  const credentialColumns = node('div', 'operations-columns'); credentialColumns.append(credentialSidebar, credentialEditor);
  credentials.content(credentialColumns);
  const deleteCredential = button('삭제…', 'credential-delete', 'secondary-button small operations-danger');
  const saveCredential = button('저장', 'credential-save', 'primary-button small'); saveCredential.type = 'submit';
  const closeCredentials = button('닫기', 'close');
  deleteCredential.classList.add('footer-start');
  credentials.footer.append(deleteCredential, closeCredentials, saveCredential);
  let credentialRows = [], credentialSessionRows = [], credentialId = '', credentialsLoaded = false;

  let credentialOriginal = '', credentialBindings = {}, credentialSources = [];
  function concealPasswordFields() {
    for (const [control, { toggle, title }] of secretToggles) applyPasswordVisibility(control, toggle, false, title);
  }
  function clearPasswordFields() {
    for (const control of secretToggles.keys()) control.value = '';
    concealPasswordFields();
  }
  function updateCredentialFields() {
    const type = credentialFields.authType.value;
    const item = credentialRows.find(row => row.id === credentialId);
    passwordPolicyHint.hidden = type !== 'password';
    keyField.hidden = passphraseField.hidden = passphraseHint.hidden = type !== 'key';
    agentField.hidden = type !== 'agent';
    for (const control of Object.values(credentialFields)) control.disabled = !credentialsLoaded;
    credentialFilter.disabled = !credentialsLoaded || !credentialRows.length;
    credentialList.disabled = !credentialsLoaded || !credentialList.options.length;
    newCredential.disabled = browseCredentialKey.disabled = !credentialsLoaded;
    credentialFields.passphrase.disabled = !credentialsLoaded || type !== 'key' || credentialFields.clearPassphrase.checked;
    for (const [control, { toggle }] of secretToggles) toggle.disabled = control.disabled;

    clearPassphraseField.hidden = !credentialId || !item?.hasPassphrase;

    if (clearPassphraseField.hidden) credentialFields.clearPassphrase.checked = false;
    deleteCredential.disabled = !credentialsLoaded || !credentialId;
    saveCredential.disabled = !credentialsLoaded;
    updateCredentialSummary();
  }
  function updateCredentialSummary() {
    if (!credentialsLoaded) { credentialMetadata.hidden = true; return; }
    const item = credentialRows.find(row => row.id === credentialId);
    const { clearPassphrase, authType, passphrase } = credentialFields;
    const deleting = clearPassphrase.checked, replacing = !deleting && authType.value === 'key' && !!passphrase.value;
    const stored = item?.hasPassphrase;
    const changingKey = !!stored && !replacing && item.privateKeyPath !== credentialFields.privateKeyPath.value.trim();
    const secret = deleting ? '저장 시 개인키 암호 삭제' : replacing ? (stored ? '저장 시 개인키 암호 변경' : '새 개인키 암호 저장 예정')
      : changingKey ? '개인키 경로 변경 · 저장 시 기존 암호 삭제' : stored ? '저장된 개인키 암호 유지' : '저장된 개인키 암호 없음';
    const message = secret + (passphrase.value && !replacing ? ' · 입력한 암호는 저장되지 않습니다.' : '');
    if (credentialMetadata.textContent !== message) credentialMetadata.textContent = message;
    credentialMetadata.hidden = !stored && !passphrase.value && authType.value !== 'key';
    credentialMetadata.classList.toggle('is-removing', deleting || changingKey || (!!passphrase.value && !replacing));
    credentialMetadata.classList.toggle('is-stored', !!stored && !changingKey && !deleting && !replacing && !passphrase.value);
    const hintText = deleting ? '삭제를 취소하려면 체크를 해제하세요.' : changingKey ? '새 개인키에 암호가 있으면 입력하세요.' : stored ? '저장된 암호는 표시되지 않습니다. 변경할 때만 입력하세요.' : '암호가 있는 개인키에만 입력하세요.';
    if (passphraseHint.textContent !== hintText) passphraseHint.textContent = hintText;
    const filtering = !!credentialFilter.value.trim();
    const count = credentialList.options.length;
    const found = filtering ? (count ? '검색 결과 ' + count + '개' : '검색 결과가 없습니다.')
      : credentialRows.length ? '공통 계정 ' + credentialRows.length + '개' : '공통 계정이 없습니다. 새 계정을 추가하세요.';
    const describe = !credentialId && credentialRows.length ? ' · 새 계정' : filtering && item ? ' · 편집 중인 계정 ' + item.name : '';
    const dirty = credentialDirty();
    const status = found + describe + (dirty ? ' · 저장하지 않은 변경이 있습니다.' : '');
    if (credentials.status.textContent !== status) credentials.status.textContent = status;
    credentials.status.classList.toggle('is-edited', dirty);
  }
  function references(item, sessions = credentialSessionRows, bindings = credentialBindings, sources = credentialSources) {
    const local = sessions.filter(session => !shared(session) && session.credentialId === item.id);
    const names = new Map(item.usedBy.map(session => [session.id, session.name]));
    for (const session of local) names.set(session.id, session.name);
    for(const [sourceId,credentialId] of Object.entries(bindings))if(credentialId===item.id)names.set(`shared:${sourceId}`,`공유 목록: ${sources.find(source=>source.id===sourceId)?.name||sourceId}`);
    return { count: Math.max(item.usageCount, names.size), names: [...names.values()] };
  }
  function editCredential(id = '') {
    credentialId = id;
    const item = credentialRows.find(row => row.id === id);
    for (const key of ['name', 'username', 'privateKeyPath', 'agentPath']) credentialFields[key].value = item?.[key] || '';
    credentialFields.authType.value = item?.authType || 'password';
    credentialFields.clearPassphrase.checked = false; clearPasswordFields(); credentialList.value = item?.id || '';
    credentialUsage.replaceChildren(node('h3', '', '사용 중인 세션·공유 목록'));
    if (item) {
      const usage = references(item);
      credentialUsage.append(node('p', 'operations-usage-summary', usage.count
        ? `이 PC에서 ${usage.count}개 세션·공유 목록이 사용 중입니다.`
        : '사용 중인 세션이 없습니다.'));
      if (usage.names.length) limitedNames(credentialUsage.appendChild(node('div')), usage.names, name => name);
      else if (usage.count) credentialUsage.append(hint('사용처 이름을 불러오지 못했습니다.'));
    } else credentialUsage.append(hint('저장한 뒤 세션에서 이 공통 계정을 선택하세요.'));
    credentialOriginal = JSON.stringify(credentialInput());
    credentials.setError(''); updateCredentialFields();
  }
  function filterCredentials() {
    const query = credentialFilter.value.trim().toLowerCase();
    credentialList.replaceChildren();
    for (const row of credentialRows) {
      if (query && ![row.name, row.username].some(value => value?.toLowerCase().includes(query))) continue;
      const authLabel = AUTH_TYPES.find(([value]) => value === row.authType)?.[1] || row.authType;
      const option = node('option', '', `${row.name} · ${row.username || '계정명 없음'} (${authLabel})`);
      option.value = row.id; option.title = option.textContent; credentialList.append(option);
    }
    credentialList.value = credentialId;
    credentialList.disabled = !credentialsLoaded || !credentialList.options.length;
    updateCredentialSummary();
  }
  function renderCredentials(preferred = credentialId) {
    credentialFilter.value = ''; filterCredentials();
    editCredential(credentialRows.some(row => row.id === preferred) ? preferred : credentialRows[0]?.id || '');
  }
  async function loadCredentials(preferred = credentialId, snapshot) {
    const generation = credentials.generation;
    const { data, credentialData } = await operationReads.readCredentials(snapshot);
    const rows = credentialsFrom(credentialData);
    if (!Array.isArray(data.sessions)) throw new Error('공통 계정 사용처를 불러오지 못했습니다.');
    if (generation !== credentials.generation || !credentials.element.open) return;
    credentialRows = rows; credentialSessionRows = data.sessions; state.credentials = clone(rows);
    credentialBindings = data.settings?.sharedCredentialBindings || {}; credentialSources = data.sharedSources || [];
    credentialsLoaded = true; renderCredentials(preferred);
  }
  function credentialInput() {
    const { name, username, authType, privateKeyPath, agentPath, clearPassphrase } = credentialFields;
    return { name: name.value, username: username.value, authType: authType.value,
      privateKeyPath: privateKeyPath.value, agentPath: agentPath.value, clearPassphrase: clearPassphrase.checked };
  }
  function credentialDirty() {
    return credentialsLoaded && (!!credentialFields.passphrase.value || credentialOriginal !== JSON.stringify(credentialInput()));
  }
  async function discardCredential() {
    concealPasswordFields();
    if (!credentialDirty()) return true;
    return confirm('편집한 내용을 버릴까요?', '공통 계정에 저장하지 않은 변경이 있습니다. 계속하면 입력한 내용이 사라집니다.', '변경 버리기');
  }
  function credentialFailure(error, operation) {
    const reason = errorText(error);
    const advice = /ERR_(CREDENTIAL|STORE)_CHANGED/.test(reason) ? '계정이나 사용처가 변경됐습니다. 목록을 새로고침해 다시 확인하세요.'
      : /ERR_CREDENTIAL_ACCESS|EACCES|EPERM|EROFS/.test(reason) ? '세션 저장 폴더의 쓰기 권한을 확인하고 다시 시도하세요.'
      : /ERR_CREDENTIAL_SPACE|ENOSPC|EDQUOT/.test(reason) ? '저장 공간을 확보한 뒤 다시 시도하세요.'
      : /ERR_SECRET_ENCRYPTION/.test(reason) ? '이 PC에서 암호를 보호할 수 없습니다. 개인키 암호를 비워 두고 연결할 때 입력하세요.'
      : /ERR_CREDENTIAL_INVALID/.test(reason) ? '이름과 인증 정보를 확인한 뒤 다시 시도하세요.'
      : '다시 시도하세요. 문제가 계속되면 저장 폴더를 확인하세요.';
    return new Error('공통 계정 ' + operation + '에 실패했습니다. ' + advice);
  }
  function credentialReadFailure(message) {
    const reason = message || '공통 계정 목록을 불러오지 못했습니다.';
    credentials.status.textContent = '';
    credentials.nextFocus = reloadCredentials;
    credentials.setError(reason + ' 새로고침으로 다시 확인하세요.');
  }
  async function reloadCredentialList() {
    const generation = credentials.generation;
    if (!await discardCredential() || generation !== credentials.generation) return;
    try { await loadCredentials(); }
    catch { if (generation === credentials.generation) credentialReadFailure(); }
  }
  credentials.sync = updateCredentialFields;
  credentials.focus = () => (!credentialsLoaded ? reloadCredentials : credentialId ? credentialList : credentialFields.name).focus();
  credentials.onClose = () => {
    clearPasswordFields(); credentialFields.clearPassphrase.checked = false;
    credentialSessionRows = []; credentialRows = []; credentialList.replaceChildren();
    credentialBindings = {}; credentialSources = []; credentialOriginal = ''; credentialsLoaded = false;
    credentialFilter.value = ''; credentials.status.classList.remove('is-edited');
  };
  credentials.requestClose = () => {
    if (!credentialDirty() || credentials.busy) return false;
    void credentials.run(async () => { if (await discardCredential()) credentials.finish(); });
    return true;
  };
  function selectCredential(id) {
    if (!id || id === credentialId) return;
    credentialList.value = credentialId;
    void credentials.run(async () => {
      if (await discardCredential()) editCredential(id);
      credentials.nextFocus = credentialList;
    });
  }
  credentialList.addEventListener('change', () => selectCredential(credentialList.value));
  credentialFilter.addEventListener('input', filterCredentials);
  credentialFilter.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) selectCredential(credentialList.options[0]?.value);
    } else if (event.key === 'ArrowDown' && credentialList.options.length) {
      event.preventDefault(); credentialList.focus();
    } else if (event.key === 'Escape' && credentialFilter.value) {
      event.preventDefault(); event.stopPropagation(); credentialFilter.value = ''; filterCredentials();
    }
  });
  credentialEditor.addEventListener('input', updateCredentialSummary);
  credentialEditor.addEventListener('change', updateCredentialSummary);
  for (const control of [credentialFields.authType, credentialFields.clearPassphrase]) {
    control.addEventListener('change', () => { concealPasswordFields(); updateCredentialFields(); });
  }
  credentials.on(newCredential, 'click', async () => {
    if (!await discardCredential()) return;
    credentialFilter.value = ''; filterCredentials(); editCredential(); credentials.nextFocus = credentialFields.name;
  });
  closeCredentials.addEventListener('click', () => credentials.close());
  credentials.on(reloadCredentials, 'click', reloadCredentialList);
  credentials.on(browseCredentialKey, 'click', async () => {
    concealPasswordFields();
    const generation = credentials.generation;
    let selectedPath;
    try { selectedPath = await api.chooseKey(); }
    catch { throw new Error('개인키 파일을 선택하지 못했습니다. 다시 시도하세요.'); }
    if (generation !== credentials.generation || !credentials.element.open) return;
    if (selectedPath) {
      credentialFields.privateKeyPath.value = selectedPath;
      updateCredentialSummary();
    }
    credentials.nextFocus = credentialFields.privateKeyPath;
  });
  credentials.on(credentials.form, 'submit', async () => {
    if (!credentialsLoaded) return;
    concealPasswordFields();
    const payload = credentialInput();
    for (const key of ['name', 'username', 'privateKeyPath', 'agentPath']) payload[key] = payload[key].trim();
    if (!payload.name) { credentials.nextFocus = credentialFields.name; throw new Error('공통 계정 이름을 입력하세요.'); }
    if (payload.authType === 'key' && !payload.privateKeyPath) {
      credentials.nextFocus = credentialFields.privateKeyPath; throw new Error('개인키 파일을 선택하세요.');
    }
    if (credentialId) {
      payload.id = credentialId;
      payload.expectedUpdatedAt = credentialRows.find(item => item.id === credentialId)?.updatedAt;
    }
    if (!payload.clearPassphrase) delete payload.clearPassphrase;
    if (credentialFields.passphrase.value && (payload.authType !== 'key' || payload.clearPassphrase)) {
      if (!await confirm('입력한 개인키 암호를 버릴까요?', '현재 설정으로 저장하면 방금 입력한 개인키 암호는 저장되지 않습니다.', '암호 입력 버리고 저장')) return;
    } else if (credentialFields.passphrase.value) payload.passphrase = credentialFields.passphrase.value;
    let saved;
    try { saved = await api.saveCredential(payload); }
    catch (error) { credentials.nextFocus = saveCredential; throw credentialFailure(error, '저장'); }
    finally { delete payload.passphrase; }
    clearPasswordFields(); credentialFields.clearPassphrase.checked = false;
    if (saved?.id) {
      const metadata = credentialsFrom([saved])[0];
      credentialRows = credentialRows.some(item => item.id === metadata.id)
        ? credentialRows.map(item => item.id === metadata.id ? metadata : item) : [...credentialRows, metadata];
      state.credentials = clone(credentialRows); renderCredentials(metadata.id);
    } else credentialsLoaded = false;
    try { await loadCredentials(saved?.id || credentialId); }
    catch { credentialReadFailure('공통 계정은 저장했지만 목록을 불러오지 못했습니다.'); return; }
    announce('공통 계정을 저장했습니다.');
  });
  function deletionSummary(plan) {
    const lines = ['“' + plan.name + '” 공통 계정과 저장된 개인키 암호를 삭제합니다.'];
    lines.push('세션 ' + plan.sessionCount + '개 · 공유 목록 ' + plan.sharedCount + '개 · 템플릿 ' +
      (plan.templateCount === null ? '미확인' : plan.templateCount + '개'));
    if (credentialDirty()) lines.push('이 화면에서 저장하지 않은 변경도 사라집니다.');
    function usage(label, count, names) {
      if (!count) return;
      lines.push(label + ' ' + count + '개', ...names.map(name => '• ' + name));
      if (count > names.length) lines.push('외 ' + (count - names.length) + '개');
    }
    if (plan.sessionCount || plan.sharedCount) {
      lines.push('', '아래 항목은 그대로 두고 이 PC의 공통 계정 연결만 해제합니다.');
      usage('세션', plan.sessionCount, plan.sessionNames);
      usage('공유 목록', plan.sharedCount, plan.sharedNames);
    }
    if (plan.templateCount === null) lines.push('', '일괄 실행 템플릿 사용 여부를 확인하지 못했습니다. 실행 전에 계정을 확인하세요.');
    else if (plan.templateCount) {
      lines.push('', '아래 템플릿은 실행 전에 다른 계정을 지정해야 합니다.');
      usage('일괄 실행 템플릿', plan.templateCount, plan.templateNames);
    }
    return lines.join('\n');
  }
  credentials.on(deleteCredential, 'click', async () => {
    concealPasswordFields();
    const id = credentialId;
    const item = credentialRows.find(row => row.id === id);
    if (!credentialsLoaded || !item) return;
    let plan;
    try { plan = await api.planCredentialDeletion(id); }
    catch (error) { throw credentialFailure(error, '사용처 확인'); }
    if (!plan?.revision || plan.id !== id || plan.updatedAt !== item.updatedAt) {
      credentials.nextFocus = reloadCredentials;
      throw new Error('공통 계정이 변경됐습니다. 목록을 새로고침한 뒤 다시 확인하세요.');
    }
    const detach = plan.sessionCount > 0 || plan.sharedCount > 0;
    if (!await confirm('공통 계정 삭제', deletionSummary(plan), detach ? '연결 해제 후 삭제' : '삭제')) return;
    try { await api.deleteCredential(id, { detach, revision: plan.revision }); }
    catch (error) { throw credentialFailure(error, '삭제'); }
    clearPasswordFields(); credentialId = ''; credentialRows = credentialRows.filter(row => row.id !== id);
    state.credentials = clone(credentialRows); renderCredentials();
    try {
      const previousSessions = state.sessions, previousCredentials = state.credentials;
      const refreshed = await ctx.refreshData?.();
      const complete = data => Array.isArray(data?.sessions) && Array.isArray(data?.credentials);
      const snapshot = complete(refreshed) ? refreshed
        : state.sessions !== previousSessions && state.credentials !== previousCredentials && complete(state) ? state : undefined;
      await loadCredentials(credentialId, snapshot);
    } catch { credentialReadFailure('공통 계정은 삭제했지만 목록을 불러오지 못했습니다.'); return; }
    announce('공통 계정을 삭제했습니다.');
  });

  // Bulk editor: each Apply checkbox has its own independent patch key.
  const bulk = dialog('bulk-edit-dialog', '선택 세션 일괄 설정', 'operations-bulk');
  const bulkSelection = node('details', 'operations-selection');
  const bulkSummary = node('summary', '', '선택한 로컬 세션');
  const bulkNames = node('div'); bulkSelection.append(bulkSummary, bulkNames);
  function showBulkSelection(rows) {
    const names = node('ul', 'operations-names');
    const more = button('', 'selection-more');
    bulkNames.replaceChildren(names, more);
    let start = 0;
    function appendNext() {
      const chunk = rows.slice(start, start + 12);
      for (const [index, session] of chunk.entries()) {
        const entry = node('li', '', [session.name, bulkTarget(session)].filter(Boolean).join(' · '));
        names.append(entry);
        if (start && !index) { entry.tabIndex = -1; entry.focus(); entry.scrollIntoView({ block: 'nearest' }); }
      }
      start += chunk.length;
      if (start < rows.length) more.textContent = `다음 ${Math.min(12, rows.length - start)}개 보기 · 남은 세션 ${rows.length - start}개`;
      else more.hidden = true;
    }
    more.addEventListener('click', appendNext); appendNext();
  }
  const bulkRules = hint('로컬 세션에서 ‘적용’을 선택한 항목만 저장합니다.');
  const bulkConnections = hint('변경한 연결 설정은 다음 연결부터 적용됩니다.');
  const bulkFields = node('div', 'operations-bulk-fields');
  const definitions = [
    { key: 'port', title: '포트', number: [1, 65535], fallback: 22 },
    { key: 'username', title: '사용자 이름', max: 256, empty: true, fallback: '' },
    { key: 'authType', title: '인증 방식', choices: AUTH_TYPES, fallback: 'password' },
    { key: 'credentialId', title: '공통 계정', choices: [['', '지정 안 함 · 세션 자체 계정']], empty: true, fallback: '' },
    { key: 'terminalType', title: '터미널 유형', max: 64, fallback: 'xterm-256color' },
    { key: 'encoding', title: '문자 표시 방식', choices: ENCODINGS, fallback: 'utf-8' },
    { key: 'keepaliveInterval', title: 'Keepalive 간격 (초)', number: [0, 86400], fallback: 30, help: '0이면 사용 안 함' },
    { key: 'handshakeTimeout', title: 'SSH 연결 제한 시간 (초)', number: [5, 300], fallback: 30 },
    { key: 'autoReconnect', title: '자동 재접속', boolean: true, fallback: false },
    { key: 'reconnectDelay', title: '재접속 대기 (초)', number: [1, 300], fallback: 5 },
    { key: 'reconnectAttempts', title: '재접속 시도 횟수', number: [1, 10], fallback: 1 },
    { key: 'logEnabled', title: '세션 로그', boolean: true, fallback: false },
    { key: 'fontSize', title: '글자 크기 (px)', number: [0, 48], fallback: 0, help: '0이면 전체 설정 · 직접 지정은 10–48' }
  ];
  const bulkControls = new Map();
  for (const definition of definitions) {
    const choices = definition.boolean ? [['true', '사용'], ['false', '사용 안 함']] : definition.choices;
    const control = choices ? select(definition.key, choices) : input(definition.key, definition.number ? 'number' : 'text');
    if (definition.number) { control.min = definition.number[0]; control.max = definition.number[1]; control.step = '1'; }
    if (definition.max) control.maxLength = definition.max;
    control.id = `bulk-${definition.key}`; control.disabled = true;
    control.setAttribute('aria-label', definition.title);
    const apply = input(`apply-${definition.key}`, 'checkbox'); apply.setAttribute('aria-label', `${definition.title} 적용`);
    const row = node('div', 'operations-bulk-row');
    const applyLabel = check(`${definition.title} 적용`, apply);
    const value = node('div', 'operations-bulk-value'); value.append(control);
    if (definition.key === 'encoding') {
      control.title = '기본 문자 표시 방식은 UTF-8입니다.';
      const detail = hint(control.title);
      detail.id = 'bulk-encoding-help';
      detail.classList.add('encoding-detail');
      control.setAttribute('aria-describedby', detail.id);
      value.append(detail);
    }
    if (definition.help) value.append(hint(definition.help));
    row.append(applyLabel, value); bulkFields.append(row);
    bulkControls.set(definition.key, { apply, control });
    const changed = () => {
      if (definition.key === 'username') clearUsernameRequested = false;
      invalidatePreview(); bulk.sync();
    };
    apply.addEventListener('change', changed);
    control.addEventListener('input', changed); control.addEventListener('change', changed);
  }
  const clearUsername = button('이름 지우기', 'bulk-clear-username');
  clearUsername.setAttribute('aria-label', '선택한 세션의 사용자 이름 지우기');
  let clearUsernameRequested = false;
  const username = bulkControls.get('username');
  username.control.parentElement?.append(clearUsername);
  clearUsername.addEventListener('click', () => {
    if (!bulkLoaded || bulk.busy || !username.apply.checked) return;
    username.control.value = ''; clearUsernameRequested = true;
    invalidatePreview(); bulk.sync(); username.control.focus();
  });
  const bulkPreview = node('section', 'operations-preview'); bulkPreview.hidden = true; bulkPreview.tabIndex = -1;
  bulkPreview.setAttribute('aria-label', '변경 미리보기'); bulkPreview.setAttribute('aria-live', 'polite');
  bulk.content(bulkSelection, bulkRules, bulkConnections, bulkFields, bulkPreview);
  const previewBulk = button('변경 미리보기', 'bulk-preview'), applyBulk = button('선택 세션에 적용', 'bulk-apply', 'primary-button small');
  const closeBulk = button('취소', 'close'), refreshBulk = button('목록 다시 불러오기', 'bulk-refresh');
  previewBulk.classList.add('footer-start'); refreshBulk.classList.add('footer-start');
  bulk.footer.append(refreshBulk, previewBulk, closeBulk, applyBulk);
  let bulkIds = [], bulkCredentialRows = [], bulkLoaded = false, bulkSaved = false, preview = null;

  function invalidatePreview() {
    preview = null; bulkPreview.hidden = true; bulkPreview.replaceChildren(); applyBulk.disabled = true;
    bulk.setError('');
  }
  function localSessions(data, index = null) {
    if (!Array.isArray(data.sessions)) throw new Error('세션 목록을 불러오지 못했습니다.');
    if (!bulkIds.length) throw new Error('변경할 로컬 세션을 먼저 선택하세요.');
    // Preview/apply must read current saved data, never the display cache.
    // Keep only selected sessions, including their current updatedAt guard.
    const byId = index || new Map();
    if (!index) {
      const wanted = new Set(bulkIds);
      for (const session of data.sessions) if (wanted.has(session.id)) byId.set(session.id, session);
    }
    return bulkIds.map(id => {
      const session = byId.get(id);
      if (String(id).startsWith('shared_') || shared(session)) throw new Error('공유 세션은 읽기 전용입니다. 로컬 세션만 선택하세요. 선택 항목은 변경하지 않았습니다.');
      if (!session) throw new Error('선택한 세션이 삭제되었거나 목록이 변경되었습니다. 세션을 다시 선택하세요.');
      return session;
    });
  }
  function fieldValue(session, definition) {
    return session[definition.key] ?? (definition.key === 'port' && session.protocol === 'telnet' ? 23 : definition.fallback);
  }
  function fillBulk(rows) {
    const credentialChoices = bulkControls.get('credentialId').control;
    credentialChoices.replaceChildren();
    for (const [value, text] of [['', '지정 안 함 · 세션 자체 계정'], ...bulkCredentialRows.map(item => [item.id, accountLabel(item)])]) {
      const option = node('option', '', text); option.value = value; credentialChoices.append(option);
    }
    for (const definition of definitions) {
      const { apply, control } = bulkControls.get(definition.key);
      control.querySelector?.(`option[value="${MIXED}"]`)?.remove();
      const values = rows.map(session => fieldValue(session, definition));
      const different = values.some(value => value !== values[0]);
      apply.checked = false; control.disabled = true;
      if (control.tagName === 'SELECT' && different) {
        const option = node('option', '', '서로 다름 · 값 선택'); option.value = MIXED; option.disabled = true;
        control.prepend(option); control.value = MIXED;
      } else {
        const value = String(values[0] ?? '');
        if (control.tagName === 'SELECT' && ![...control.options].some(option => option.value === value)) {
          const option = node('option', '', `사용 불가: ${value}`); option.value = value; option.disabled = true; control.append(option);
        }
        control.value = different ? '' : value;
        control.placeholder = different ? '서로 다름 · 값 입력' : '';
      }
    }
    showBulkSelection(rows);
    bulk.status.textContent = `로컬 세션 ${rows.length}개 선택 · 공유 세션 제외`;
    invalidatePreview();
  }
  function readPatch() {
    const patch = {};
    for (const definition of definitions) {
      const { apply, control } = bulkControls.get(definition.key);
      if (!apply.checked) continue;
      const value = control.value.trim();
      const invalid = text => { bulk.nextFocus = control; throw new Error(`${definition.title}: ${text}`); };
      if (value === MIXED) invalid('적용할 값을 선택하세요.');
      if (definition.number) {
        if (!/^\d+$/.test(value)) invalid('정수를 입력하세요. 빈 값으로 지울 수 없습니다.');
        const number = Number(value), [min, max] = definition.number;
        if (!Number.isSafeInteger(number) || number < min || number > max || (definition.key === 'fontSize' && number !== 0 && number < 10)) invalid(definition.key === 'fontSize' ? definition.help : `${min}–${max} 범위의 정수를 입력하세요.`);
        patch[definition.key] = number;
      } else if (definition.boolean) {
        if (!['true', 'false'].includes(value)) invalid('사용 여부를 선택하세요.');
        patch[definition.key] = value === 'true';
      } else {
        if (definition.key === 'username' && !value && !clearUsernameRequested) invalid('사용자 이름을 입력하거나 이름 지우기를 선택하세요.');
        if (!value && !definition.empty) invalid('빈 값으로 지울 수 없습니다.');
        if (definition.max && value.length > definition.max) invalid(`최대 ${definition.max}자입니다.`);
        if (/[\x00-\x1f\x7f]/.test(value)) invalid('제어 문자를 사용할 수 없습니다.');
        if (definition.key === 'terminalType' && !/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(value)) invalid('올바른 터미널 유형을 입력하세요.');
        if (definition.choices && definition.key !== 'credentialId' && !definition.choices.some(choice => choice[0] === value)) invalid('지원하는 값을 선택하세요.');
        if (definition.key === 'credentialId' && value && !bulkCredentialRows.some(item => item.id === value)) invalid('사용할 수 있는 공통 계정을 선택하세요.');
        patch[definition.key] = value;
      }
    }
    if (!Object.keys(patch).length) throw new Error('변경할 항목의 적용 체크박스를 선택하세요.');
    return patch;
  }
  function displayValue(key, value) {
    if (key === 'credentialId') {
      const item = bulkCredentialRows.find(item => item.id === value);
      return !value ? '지정 안 함' : item ? accountLabel(item) : '사용할 수 없는 계정';
    }
    if (key === 'encoding') return ENCODINGS.find(choice => choice[0] === value)?.[1] || value;
    if (typeof value === 'boolean') return value ? '사용' : '사용 안 함';
    if (key === 'authType') return AUTH_TYPES.find(choice => choice[0] === value)?.[1] || value;
    if (key === 'fontSize' && value === 0) return '0 (전체 설정)';
    return value === '' ? '(빈 값 · 지움)' : String(value);
  }
  function differences(rows, patch) {
    return rows.map(session => ({ session, fields: definitions.filter(definition => Object.hasOwn(patch, definition.key)
      && fieldValue(session, definition) !== patch[definition.key]) })).filter(item => item.fields.length);
  }
  function bulkFailure(error, writing = false) {
    const reason = errorText(error);
    if (/ERR_CREDENTIAL_CHANGED/.test(reason)) return '선택한 공통 계정이 변경됐습니다. 다른 계정을 선택하고 다시 미리 보세요.';
    if (/ERR_STALE_PLAN|ERR_STORE_CHANGED/.test(reason)) return '저장된 내용이 변경됐습니다. 다시 미리 보고 적용하세요.';
    if (/ERR_NOT_FOUND/.test(reason)) return '선택한 세션을 찾을 수 없습니다. 세션을 다시 선택하세요.';
    if (/ERR_BULK_ACCESS/.test(reason)) return '변경을 저장할 수 없습니다. 세션 저장 폴더의 쓰기 권한을 확인하세요.';
    if (/ERR_BULK_SPACE/.test(reason)) return '변경을 저장할 수 없습니다. 저장 공간을 확보한 후 다시 시도하세요.';
    if (/ERR_BULK_INVALID/.test(reason)) return '선택한 항목을 적용할 수 없습니다. 값과 연결 설정을 확인하세요.';
    return writing ? '변경 사항을 저장하지 못했습니다. 세션 목록을 확인한 후 다시 시도하세요.' : '미리보기를 불러오지 못했습니다. 다시 시도하세요.';
  }
  async function readBulkPlan(patch) {
    const ids = [...bulkIds];
    try {
      if (api.planSessionUpdates) {
        const plan = await api.planSessionUpdates({ ids, patch });
        if (!plan?.revision || typeof plan.revision !== 'string') throw new Error('Invalid plan');
        return { rows: localSessions(plan), credentials: credentialsFrom(plan), revision: plan.revision };
      }
      // The older bridge supports an atomic per-session timestamp check.
      const rows = localSessions(await operationReads.readSessions(ids));
      return { rows, credentials: [], revision: JSON.stringify(rows) };
    } catch (error) { throw new Error(bulkFailure(error)); }
  }
  function updateAccountLabels(credentials) {
    const byId = new Map(credentials.map(item => [item.id, item]));
    bulkCredentialRows = bulkCredentialRows.map(item => byId.get(item.id) || item);
    const account = bulkControls.get('credentialId').control;
    for (const option of account.options) {
      const item = byId.get(option.value);
      if (item) option.textContent = accountLabel(item);
    }
  }
  function accountLabel(item) { return item.username ? `${item.name} · ${item.username}` : item.name; }
  function bulkTarget(session) {
    const protocol = String(session.protocol || 'ssh').toUpperCase();
    const host = session.host?.includes(':') && !session.host.startsWith('[') ? `[${session.host}]` : session.host;
    return [session.folder, host && `${protocol} ${host}:${session.port ?? (protocol === 'TELNET' ? 23 : 22)}`].filter(Boolean).join(' · ');
  }
  function renderPreview({ rows, credentials, revision }, patch, changed = false) {
    updateAccountLabels(credentials);
    showBulkSelection(rows);
    const changes = differences(rows, patch);
    const fields = definitions.filter(definition => changes.some(item => item.fields.includes(definition)));
    bulkPreview.replaceChildren(node('h3', '', '저장 전 변경 미리보기'));
    if (changed) {
      const warning = '미리보기 이후 세션이나 공통 계정이 변경됐습니다. 아래 내용을 다시 확인하세요.';
      bulk.setError(warning);
    }
    bulkPreview.hidden = false; bulk.nextFocus = bulkPreview;
    if (!changes.length) {
      bulkPreview.append(hint('선택한 값과 저장된 값이 같습니다. 변경할 내용이 없습니다.'));
    } else {
      bulkPreview.append(hint(`선택한 ${rows.length}개 중 ${changes.length}개 세션 변경 · ${fields.length}개 항목`));
      const summary = node('dl', 'operations-changes');
      for (const definition of fields) {
        const count = changes.filter(item => item.fields.includes(definition)).length;
        summary.append(node('dt', '', definition.title), node('dd', '', `${displayValue(definition.key, patch[definition.key])} · ${count}개 세션`));
      }
      bulkPreview.append(summary);
      const more = button('', 'bulk-more');
      let start = 0;
      function appendNext() {
        const batch = changes.slice(start, start + 12);
        for (const [index, { session, fields }] of batch.entries()) {
          const item = node('div', 'operations-preview-session');
          item.append(node('strong', '', session.name), node('span', '', bulkTarget(session)));
          for (const definition of fields) item.append(node('div', '', `${definition.title}  ${displayValue(definition.key, fieldValue(session, definition))} → ${displayValue(definition.key, patch[definition.key])}`));
          bulkPreview.append(item);
          if (start && !index) { item.tabIndex = -1; item.focus(); item.scrollIntoView({block:'start'}); }
        }
        start += batch.length;
        if (start < changes.length) {
          more.textContent = `다음 ${Math.min(12, changes.length - start)}개 보기 · 남은 세션 ${changes.length - start}개`;
          bulkPreview.append(more);
        } else more.remove();
      }
      more.addEventListener('click', appendNext); appendNext();
      // Bind every checked value, even when it is equal across all rows now.
      preview = { patch, revision };
    }
    bulkPreview.scrollIntoView?.({ block: 'start' });
  }
  bulk.sync = () => {
    refreshBulk.hidden = bulkLoaded; previewBulk.hidden = applyBulk.hidden = !bulkLoaded;
    previewBulk.disabled = !bulkLoaded; applyBulk.disabled = !bulkLoaded || !preview;
    closeBulk.textContent = bulkLoaded ? '취소' : '닫기';
    bulkSelection.hidden = bulkFields.hidden = bulkRules.hidden = bulkConnections.hidden = !bulkLoaded;
    for (const { apply, control } of bulkControls.values()) {
      apply.disabled = !bulkLoaded; control.disabled = !bulkLoaded || !apply.checked;
    }
    clearUsername.disabled = username.control.disabled || clearUsernameRequested;
    clearUsername.textContent = clearUsernameRequested ? '적용 시 이름 지움' : '이름 지우기';
  };
  bulk.focus = () => (bulkLoaded ? bulkControls.get('port').apply : refreshBulk).focus();
  bulk.requestClose = () => {
    if (!bulkLoaded || ![...bulkControls.values()].some(({apply}) => apply.checked)) return false;
    const generation = bulk.generation;
    void confirm('일괄 설정 취소', '선택한 항목과 입력한 값을 저장하지 않고 닫을까요?', '저장하지 않고 닫기')
      .then(accepted => { if (accepted && generation === bulk.generation) bulk.finish(); });
    return true;
  };
  bulk.onClose = () => {
    preview = null; bulkIds = []; bulkLoaded = bulkSaved = false; bulkCredentialRows = []; clearUsernameRequested = false;
    bulkNames.replaceChildren(); bulkPreview.replaceChildren(); bulkControls.get('credentialId').control.replaceChildren();
    for (const { apply, control } of bulkControls.values()) { apply.checked = false; control.value = ''; }
  };
  async function loadBulk() {
    const generation = bulk.generation;
    bulk.status.textContent = '선택한 세션을 확인하는 중…';
    try {
      localSessions({ sessions: state.sessions || [] }, stateSessionIndex(bulkIds));
      let result;
      try { result = await operationReads.readBulk(bulkIds); }
      catch { throw new Error('세션과 공통 계정 목록을 불러오지 못했습니다. 다시 시도하세요.'); }
      if (generation !== bulk.generation || !bulk.element.open) return;
      const rows = localSessions(result.data);
      bulkCredentialRows = credentialsFrom(result.credentialData); fillBulk(rows); bulkLoaded = true;
      bulk.body.scrollTop = 0; bulk.nextFocus = bulkSummary;
    } catch (error) {
      if (generation !== bulk.generation || !bulk.element.open) return;
      bulk.status.textContent = ''; bulk.nextFocus = refreshBulk;
      throw error;
    }
  }
  async function refreshAfterBulk() {
    try { await ctx.refreshData?.(); }
    catch {
      bulk.nextFocus = refreshBulk;
      throw new Error('변경은 저장됐지만 세션 목록을 불러오지 못했습니다. 목록만 다시 불러오세요.');
    }
    bulk.finish(); announce('선택한 로컬 세션의 설정을 저장했습니다.');
  }
  closeBulk.addEventListener('click', () => bulk.close());
  bulk.on(refreshBulk, 'click', () => bulkSaved ? refreshAfterBulk() : loadBulk());
  bulk.on(previewBulk, 'click', async () => {
    invalidatePreview();
    const generation = bulk.generation, patch = readPatch();
    const plan = await readBulkPlan(patch);
    if (generation === bulk.generation && bulk.element.open) renderPreview(plan, patch);
  }, { cancellable: true });
  bulk.on(applyBulk, 'click', async () => {
    const approved = preview;
    invalidatePreview();
    if (!approved) throw new Error('변경 미리보기를 먼저 확인하세요.');
    const plan = await readBulkPlan(approved.patch);
    if (plan.revision !== approved.revision) return renderPreview(plan, approved.patch, true);
    const request = { ids: [...bulkIds], patch: { ...approved.patch } };
    if (api.planSessionUpdates) request.revision = approved.revision;
    else if (plan.rows.every(session => typeof session.updatedAt === 'string')) request.expectedUpdatedAt = Object.fromEntries(plan.rows.map(session => [session.id, session.updatedAt]));
    try { await api.updateSessions(request); }
    catch (error) { throw new Error(bulkFailure(error, true)); }
    bulkSaved = true; bulkLoaded = false; bulk.sync();
    bulk.status.textContent = '일괄 변경을 저장했습니다.';
    await refreshAfterBulk();
  });

  // Named workspaces are kept alongside, never in place of, legacy layout.workspace.
  const workspaces = dialog('workspaces-dialog', '작업공간 관리', 'operations-workspaces');
  const workspaceList = select('workspaceList', []); workspaceList.size = 11; workspaceList.id = 'operations-workspace-list';
  const reloadWorkspaces = button('새로고침', 'workspace-refresh');
  const workspaceSidebar = node('div', 'operations-list-panel'); workspaceSidebar.append(label('저장한 작업공간', workspaceList), reloadWorkspaces);
  const workspaceName = input('workspaceName', 'text', { maxLength: 256, required: true, autocomplete: 'off' });
  const workspaceDetails = node('div', 'operations-workspace-details');
  workspaceDetails.tabIndex = 0;
  workspaceDetails.setAttribute('role', 'region');
  workspaceDetails.setAttribute('aria-label', '탭 순서와 연결 대상');
  const workspaceEditor = node('div', 'operations-editor');
  const workspaceTools = node('div', 'operations-toolbar');
  const addWorkspace = button('현재 탭으로 추가', 'workspace-add');
  const updateWorkspace = button('현재 탭으로 덮어쓰기', 'workspace-update');
  const renameWorkspace = button('이름 변경', 'workspace-rename');
  const duplicateWorkspace = button('복제', 'workspace-duplicate');
  const deleteWorkspace = button('삭제…', 'workspace-delete', 'secondary-button small operations-danger');
  workspaceTools.append(addWorkspace, updateWorkspace, renameWorkspace, duplicateWorkspace, deleteWorkspace);
  workspaceEditor.append(label('작업공간 이름', workspaceName), workspaceTools,
    hint('열기를 누르면 아래 세션에 연결하고 탭 순서와 분할 배치를 복원합니다.'), workspaceDetails);
  const workspaceColumns = node('div', 'operations-columns'); workspaceColumns.append(workspaceSidebar, workspaceEditor);
  workspaces.content(workspaceColumns);
  const openWorkspace = button('열기', 'workspace-open', 'primary-button small'), closeWorkspaces = button('닫기', 'close');
  workspaces.footer.append(closeWorkspaces, openWorkspace);
  let workspaceRows = [], workspaceId = '', workspacesLoaded = false, workspaceTargets = [];

  function namedWorkspaces(layout) {
    if (layout.workspaces === undefined) return [];
    if (!Array.isArray(layout.workspaces)) throw new Error('작업공간 목록이 올바르지 않습니다.');
    return clone(layout.workspaces);
  }
  function setLayout(layout) {
    if (!state.settings) state.settings = {};
    state.settings.layout = clone(layout);
  }
  function selectedWorkspace() { return workspaceRows.find(item => item.id === workspaceId); }
  function workspaceDirty() { return workspacesLoaded && workspaceName.value.trim() !== (selectedWorkspace()?.name || ''); }
  function syncWorkspaces() {
    const selected = workspacesLoaded && !!selectedWorkspace(), edited = workspaceDirty();
    updateWorkspace.disabled = deleteWorkspace.disabled = !selected;
    openWorkspace.disabled = !selected || !workspaceTargets.some(Boolean);
    renameWorkspace.disabled = !selected || !edited;
    addWorkspace.disabled = !workspacesLoaded || workspaceRows.length >= MAX_WORKSPACES;
    duplicateWorkspace.disabled = !selected || addWorkspace.disabled;
    workspaceName.disabled = !workspacesLoaded;
    workspaceList.disabled = !workspaceRows.length;
    workspaces.status.classList.toggle('is-edited', edited);
    if (workspacesLoaded) workspaces.status.textContent = edited ? '저장하지 않은 이름이 있습니다.' : `작업공간 ${workspaceRows.length}/${MAX_WORKSPACES}개`;
  }
  function workspaceSessions(descriptor) {
    const ids = descriptor?.sessionIds || [], byId = stateSessionIndex(ids);
    return ids.map(id => {
      const session = byId.get(id);
      if (!session) return null;
      return {name:session.name, address:bulkTarget(session), target:connectionTarget(session, key => byId.get(key))};
    });
  }
  function selectWorkspace(id) {
    workspaceId = id; workspaceList.value = id; workspaces.body.scrollTop = 0;
    const item = selectedWorkspace(); workspaceName.value = item?.name || '';
    workspaceDetails.replaceChildren(); workspaces.setError('');
    workspaceTargets = workspaceSessions(item?.workspace);
    if (item) {
      const missing = workspaceTargets.filter(entry => !entry).length;
      const summary = node('div', 'operations-workspace-summary', workspaceLayoutSummary(item.workspace));
      if (missing) summary.append(node('span', 'operations-missing', `연결할 수 없는 탭 ${missing}개`));
      const targets = node('ol', 'operations-workspace-targets');
      targets.setAttribute('aria-label','작업공간을 열 때 연결할 세션');
      workspaceTargets.forEach((entry, index) => {
        const row = node('li', entry ? '' : 'operations-missing');
        if (entry && (item.workspace.activeIndex ?? 0) === index) row.setAttribute('aria-current','true');
        row.append(node('strong','',entry?.name || '삭제된 세션'));
        if (entry?.address) {
          const {username, jumpTarget} = entry.target;
          row.append(node('span','',[entry.address, username, jumpTarget && `경유 ${jumpTarget.host}:${jumpTarget.port || 22}`].filter(Boolean).join(' · ')));
        }
        targets.append(row);
      });
      workspaceDetails.append(summary, targets);
    } else workspaceDetails.append(hint('이름을 입력하고 현재 탭으로 추가를 누르세요.'));
    syncWorkspaces();
  }
  function renderWorkspaces(layout, preferred = layout.selectedWorkspaceId) {
    workspaceRows = namedWorkspaces(layout); workspaceList.replaceChildren();
    for (const item of workspaceRows) { const option = node('option', '', item.name); option.value = item.id; option.title = item.name; workspaceList.append(option); }
    selectWorkspace(workspaceRows.some(item => item.id === preferred) ? preferred : workspaceRows[0]?.id || '');
  }
  async function loadWorkspaces() {
    const generation = workspaces.generation;
    let layout;
    try {
      layout = layoutFrom(typeof layoutPersistence.readLayout === 'function'
        ? await layoutPersistence.readLayout() : (await layoutPersistence.readData())?.settings?.layout);
      if (generation !== workspaces.generation || !workspaces.element.open) return;
      renderWorkspaces(layout,workspaceId || layout.selectedWorkspaceId);
      workspacesLoaded = true; setLayout(layout);
      workspaces.nextFocus = workspaceRows.length ? workspaceList : workspaceName;
    } catch {
      if (generation !== workspaces.generation || !workspaces.element.open) return;
      if (!workspacesLoaded) workspaces.status.textContent = '';
      workspaces.nextFocus = reloadWorkspaces;
      throw new Error('작업공간을 불러오지 못했습니다. 새로고침을 눌러 다시 시도하세요.');
    }
  }
  function requiredWorkspaceName() {
    const name = workspaceName.value.trim();
    if (!name || name.length > 256 || /[\x00-\x1f\x7f]/.test(name)) {
      workspaces.nextFocus = workspaceName; throw new Error('작업공간 이름을 1–256자로 입력하세요.');
    }
    return name;
  }
  function uniqueName(rows, name, exceptId = '') {
    if (rows.some(item => item.id !== exceptId && item.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())) {
      workspaces.nextFocus = workspaceName; throw new Error('같은 이름의 작업공간이 있습니다. 다른 이름을 입력하세요.');
    }
  }
  function requireUnchanged(rows, expected) {
    const current = rows.find(item => item.id === expected?.id);
    if (!current) throw new Error('작업공간이 삭제되었습니다. 새로고침 후 다시 선택하세요.');
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('다른 작업에서 작업공간을 변경했습니다. 새로고침 후 다시 확인하세요.');
    return current;
  }
  async function writeWorkspace(change) {
    let validation;
    try {
      return await layoutPersistence.update(current => {
        const rows = namedWorkspaces(current);
        try { return change(rows,current); }
        catch (error) { validation = error; throw error; }
      });
    } catch (error) {
      if (validation) throw validation;
      const reason = errorText(error);
      const detail = /EACCES|EPERM|EROFS/.test(reason) ? '설정 폴더의 쓰기 권한을 확인하세요.'
        : /ENOSPC|EDQUOT/.test(reason) ? '저장 공간을 확보한 뒤 다시 시도하세요.' : '새로고침으로 저장 상태를 확인하세요.';
      workspaces.nextFocus = workspaceDirty() ? workspaceName : reloadWorkspaces;
      throw new Error(`작업공간을 저장하지 못했습니다. ${detail}`);
    }
  }
  async function persistWorkspaces(change) {
    const { layout } = await writeWorkspace(rows => {
      const { selectedId } = change(rows);
      if (rows.length > MAX_WORKSPACES) throw new Error('작업공간은 최대 50개까지 저장할 수 있습니다.');
      return {patch:{workspaces:rows,selectedWorkspaceId:selectedId||''}};
    });
    setLayout(layout); workspacesLoaded = true; renderWorkspaces(layout);
  }
  async function discardWorkspaceName() {
    if (!workspaceDirty()) return true;
    const discard = await confirm('작업공간 이름', '수정한 이름을 저장하지 않고 계속할까요?', '저장하지 않고 계속');
    if (!discard) workspaces.nextFocus = workspaceName;
    return discard;
  }
  async function currentWorkspace() {
    if (typeof ctx.captureWorkspace !== 'function') throw new Error('현재 탭 배치를 가져오는 기능이 연결되지 않았습니다.');
    const descriptor = await ctx.captureWorkspace();
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) throw new Error('현재 탭 배치를 가져오지 못했습니다.');
    return clone(descriptor);
  }
  workspaces.sync = syncWorkspaces;
  workspaces.focus = () => (!workspacesLoaded ? reloadWorkspaces : workspaceRows.length ? workspaceList : workspaceName).focus();
  workspaces.requestClose = () => {
    if (!workspaceDirty() || workspaces.busy) return false;
    void workspaces.run(async () => { if (await discardWorkspaceName()) workspaces.finish(); });
    return true;
  };
  workspaceName.addEventListener('input', () => { workspaces.setError(''); syncWorkspaces(); });
  workspaceList.addEventListener('change', () => {
    const id = workspaceList.value;
    if (!workspaceDirty()) { selectWorkspace(id); return; }
    workspaceList.value = workspaceId;
    if (id !== workspaceId) void workspaces.run(async () => { if (await discardWorkspaceName()) selectWorkspace(id); });
  });
  closeWorkspaces.addEventListener('click', () => workspaces.close());
  workspaces.on(reloadWorkspaces, 'click', async () => {
    if (await discardWorkspaceName()) await loadWorkspaces();
  });
  workspaces.on(addWorkspace, 'click', async () => {
    const name = requiredWorkspaceName(), workspace = await currentWorkspace();
    const id = crypto.randomUUID();
    await persistWorkspaces(rows => {
      uniqueName(rows, name); rows.push({ id, name, workspace }); return { selectedId: id };
    });
    announce('현재 탭 배치를 새 작업공간으로 저장했습니다.');
  });
  workspaces.on(updateWorkspace, 'click', async () => {
    const expected = clone(selectedWorkspace()), name = requiredWorkspaceName();
    const workspace = await currentWorkspace();
    if (!await confirm('작업공간 덮어쓰기', `“${expected.name}” 작업공간을 현재 배치(${workspaceLayoutSummary(workspace)})로 덮어씁니다.${name === expected.name ? '' : `\n바뀔 이름은 “${name}”입니다.`}`, '덮어쓰기')) return;
    await persistWorkspaces(rows => {
      const item = requireUnchanged(rows, expected); uniqueName(rows, name, item.id);
      item.name = name; item.workspace = workspace; return { selectedId: item.id };
    });
    announce('현재 탭 배치로 작업공간을 갱신했습니다.');
  });
  workspaces.on(renameWorkspace, 'click', async () => {
    const expected = clone(selectedWorkspace()), name = requiredWorkspaceName();
    await persistWorkspaces(rows => {
      const item = requireUnchanged(rows, expected); uniqueName(rows, name, item.id); item.name = name;
      return { selectedId: item.id };
    });
    announce('작업공간 이름을 변경했습니다.');
  });
  workspaces.on(duplicateWorkspace, 'click', async () => {
    const expected = clone(selectedWorkspace()), requested = requiredWorkspaceName(), id = crypto.randomUUID();
    await persistWorkspaces(rows => {
      const source = requireUnchanged(rows, expected);
      let name = requested;
      if (name.toLocaleLowerCase() === source.name.toLocaleLowerCase()) {
        let suffix = 1;
        do { name = `${source.name.slice(0, 238)} 복사${suffix === 1 ? '' : ` ${suffix}`}`; suffix++; }
        while (rows.some(item => item.name.toLocaleLowerCase() === name.toLocaleLowerCase()));
      }
      uniqueName(rows, name); rows.push({ id, name, workspace: clone(source.workspace) }); return { selectedId: id };
    });
    announce('작업공간을 복제했습니다.');
  });
  workspaces.on(deleteWorkspace, 'click', async () => {
    const expected = clone(selectedWorkspace());
    if (!await discardWorkspaceName()) return;
    if (!await confirm('작업공간 삭제', `“${expected.name}” 작업공간을 삭제합니다. 세션과 현재 연결은 유지됩니다.`, '삭제')) return;
    await persistWorkspaces(rows => {
      const item = requireUnchanged(rows, expected), index = rows.indexOf(item); rows.splice(index, 1);
      return { selectedId: rows[Math.min(index, rows.length - 1)]?.id || '' };
    });
    announce('작업공간을 삭제했습니다.');
  });
  workspaces.on(openWorkspace, 'click', async () => {
    const expected = clone(selectedWorkspace()), targets = workspaceTargets;
    const checkTargets = () => {
      if (JSON.stringify(targets) !== JSON.stringify(workspaceSessions(expected.workspace))) {
        workspaces.nextFocus = reloadWorkspaces;
        throw new Error('연결할 세션이 변경되었습니다. 새로고침 후 대상을 다시 확인하세요.');
      }
    };
    const available = targets.filter(Boolean).length, missing = targets.length - available;
    if (!available || !await discardWorkspaceName()) return;
    if (missing && !await confirm('일부 세션을 찾을 수 없습니다', `탭 ${missing}개를 제외하고 나머지 ${available}개에 연결할까요? 저장한 배치는 유지됩니다.`, '나머지 열기', {danger:false})) return;
    checkTargets();
    // Selecting a workspace must never write a stale copy of the collection.
    const {layout} = await writeWorkspace((rows, current) => {
      requireUnchanged(rows, expected);
      checkTargets();
      return {patch:current.selectedWorkspaceId === expected.id ? null : {selectedWorkspaceId:expected.id}};
    });
    requireUnchanged(namedWorkspaces(layout), expected);
    checkTargets();
    try { await ctx.restoreWorkspace(expected.workspace); }
    catch (error) {
      const detail = errorText(error);
      if (/^(접속 대상이 변경되어 남은 탭을 열지 않았습니다|다른 작업공간을 열고 있습니다)/.test(detail)) throw error;
      throw new Error('작업공간을 복원하지 못했습니다. 열린 탭과 세션 설정을 확인한 뒤 다시 시도하세요.');
    }
    workspaces.finish();
  });

  return {
    openCredentials() {
      if (credentials.element.open || credentials.busy) { credentials.focus(); return credentials.element; }
      credentialsLoaded = false; credentialRows = []; credentialId = ''; credentials.show();
      credentialList.replaceChildren(); editCredential();
      credentials.status.textContent = '공통 계정을 불러오는 중…';
      void credentials.run(reloadCredentialList, { cancellable: true });
      return credentials.element;
    },
    openBulk(ids) {
      if (bulk.element.open || bulk.busy) { bulk.focus(); return bulk.element; }
      const selection = ids ?? (state.selection?.size ? state.selection : state.selected ? [state.selected] : []);
      bulkIds = Array.isArray(selection) || selection instanceof Set ? [...new Set(selection)] : [];
      bulkLoaded = bulkSaved = false; clearUsernameRequested = false; invalidatePreview(); bulk.sync(); bulk.show();
      bulkSelection.open = bulkIds.length <= 3;
      void bulk.run(async () => {
        if (!(Array.isArray(selection) || selection instanceof Set) || bulkIds.some(id => typeof id !== 'string' || !id)) throw new Error('세션 선택이 올바르지 않습니다. 로컬 세션을 다시 선택하세요.');
        await loadBulk();
      }, { cancellable: true });
      return bulk.element;
    },
    openWorkspaces() {
      if (workspaces.element.open || workspaces.busy) { workspaces.focus(); return workspaces.element; }
      workspacesLoaded = false; workspaceRows = []; workspaceId = ''; workspaceName.value = '';
      workspaceList.replaceChildren(); workspaceDetails.replaceChildren(); workspaces.show(); syncWorkspaces();
      workspaces.status.textContent = '작업공간을 불러오는 중…';
      void workspaces.run(loadWorkspaces, { cancellable: true });
      return workspaces.element;
    }
  };
}
