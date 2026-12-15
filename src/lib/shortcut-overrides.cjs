'use strict';

const { ACTIONS, getAction } = require('./shortcut-catalog.cjs');
let keyTools;
function shortcutKeys() { return keyTools ||= require('./shortcut-keys.cjs'); }

const MAX_OVERRIDE_ENTRIES = 64;
const MAX_KEYS_PER_ACTION = 4;
const MAX_RAW_KEY_LENGTH = 120;
const OVERRIDE_CONTEXT_MASK = 5;
const NO_BINDINGS_LABEL = '미지정';
const LABEL_SEPARATOR = ' / ';

const ERR_MAP_TYPE = '사용자 단축키 설정은 일반 객체여야 합니다.';
const ERR_MAP_SYMBOL = '사용자 단축키 설정에 심볼 속성을 사용할 수 없습니다.';
const ERR_MAP_ACCESSOR = '사용자 단축키 설정에 접근자 속성을 사용할 수 없습니다.';
const ERR_MAP_SIZE = '사용자 단축키 항목이 너무 많습니다.';
const ERR_ACTION = '알 수 없는 단축키 동작입니다.';
const ERR_LIST_TYPE = '사용자 단축키 값은 문자열 배열이어야 합니다.';
const ERR_LIST_SHAPE = '사용자 단축키 배열 형식이 올바르지 않습니다.';
const ERR_LIST_SIZE = '동작당 사용자 단축키는 최대 4개까지 허용됩니다.';
const ERR_KEY_TYPE = '단축키는 120자 이하의 문자열이어야 합니다.';
const ERR_KEY_INVALID = '단축키 형식이 올바르지 않습니다.';
const ERR_KEY_DUPLICATE = '같은 동작에 중복된 단축키가 있습니다.';
const ERR_ACTION_ID = '알 수 없는 단축키 동작 ID입니다.';

function fail(message) {
  throw new TypeError(message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasAccessor(descriptor) {
  return descriptor.get !== undefined || descriptor.set !== undefined;
}

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isIndexName(name, length) {
  const index = Number(name);
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === name;
}

function canonicalize(raw) {
  try {
    return shortcutKeys().normalizeSequence(raw);
  } catch {
    return null;
  }
}

function normalizeKeys(value, snapshot) {
  if (!Array.isArray(value)) fail(ERR_LIST_TYPE);
  if (Object.getOwnPropertySymbols(value).length > 0) fail(ERR_LIST_SHAPE);
  for (const name of Object.getOwnPropertyNames(value)) {
    if (name !== 'length' && !isIndexName(name, value.length)) fail(ERR_LIST_SHAPE);
  }
  if (value.length > MAX_KEYS_PER_ACTION) fail(ERR_LIST_SIZE);
  const keys = [];
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) fail(ERR_LIST_SHAPE);
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (hasAccessor(descriptor)) fail(ERR_LIST_SHAPE);
    const raw = descriptor.value;
    if (typeof raw !== 'string' || raw.length > MAX_RAW_KEY_LENGTH) fail(ERR_KEY_TYPE);
    const canonical = canonicalize(raw);
    if (typeof canonical !== 'string' || canonical.length === 0) fail(ERR_KEY_INVALID);
    if (seen.has(canonical)) fail(ERR_KEY_DUPLICATE);
    seen.add(canonical);
    keys.push(canonical);
    snapshot?.push(raw);
  }
  return keys;
}

function readOverrides(input, snapshot) {
  if (input === undefined) return {};
  if (Array.isArray(input) || !isPlainObject(input)) fail(ERR_MAP_TYPE);
  if (Object.getOwnPropertySymbols(input).length > 0) fail(ERR_MAP_SYMBOL);
  const names = Object.getOwnPropertyNames(input);
  if (names.length > MAX_OVERRIDE_ENTRIES) fail(ERR_MAP_SIZE);
  const overrides = {};
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(input, name);
    if (hasAccessor(descriptor)) fail(ERR_MAP_ACCESSOR);
    if (!getAction(name)) fail(ERR_ACTION);
    const raw = snapshot && [];
    defineOwn(overrides, name, normalizeKeys(descriptor.value, raw));
    snapshot?.push([name, raw]);
  }
  return overrides;
}

function normalizeOverrides(input) {
  return readOverrides(input);
}

function makeBinding(action, sequence, contexts, isDefault) {
  return Object.freeze({
    actionId: action.id,
    sequence,
    contexts,
    repeat: action.repeat,
    isDefault,
  });
}

function resolveBinding(action, sequence) {
  for (const fallback of action.defaults) {
    if (fallback.sequence === sequence) {
      return makeBinding(action, sequence, fallback.contexts, true);
    }
  }
  return makeBinding(action, sequence, action.contexts & OVERRIDE_CONTEXT_MASK, false);
}

// Inputs are normally reused settings objects, but can also be editable drafts.
// Validate descriptors before comparing versions (never serialize the raw map or
// invoke its accessors). Keep at most one immutable index per live settings map.
const defaults = Object.freeze({});
const indexes = new WeakMap();
// A cache hit must reproduce the same raw values and descriptor/shape checks
// as normalization. Never invoke getters or rely on input object identity alone.
function matchesSnapshot(input, snapshot) {
  if (Array.isArray(input) || !isPlainObject(input) || Object.getOwnPropertySymbols(input).length) return false;
  const names = Object.getOwnPropertyNames(input);
  if (names.length !== snapshot.length) return false;
  for (let i = 0; i < names.length; i++) {
    const [name, raw] = snapshot[i];
    if (name !== names[i]) return false;
    const descriptor = Object.getOwnPropertyDescriptor(input, name);
    if (!descriptor || hasAccessor(descriptor)) return false;
    const keys = descriptor.value;
    if (!Array.isArray(keys) || keys.length !== raw.length || Object.getOwnPropertySymbols(keys).length ||
        Object.getOwnPropertyNames(keys).length !== raw.length + 1) return false;
    for (let j = 0; j < raw.length; j++) {
      const entry = Object.getOwnPropertyDescriptor(keys, j);
      if (!entry || hasAccessor(entry) || entry.value !== raw[j]) return false;
    }
  }
  return true;
}
function bindingIndex(input) {
  const key = input === undefined ? defaults : input;
  const cached = indexes.get(key);
  if (cached && (key === defaults || matchesSnapshot(input, cached.snapshot))) return cached;
  const snapshot = [];
  const overrides = readOverrides(input, snapshot);
  const version = JSON.stringify(overrides);
  if (cached?.version === version) {
    cached.snapshot = snapshot;
    return cached;
  }
  const bindings = [];
  for (const action of ACTIONS) {
    if (Object.prototype.hasOwnProperty.call(overrides, action.id)) {
      for (const sequence of overrides[action.id]) {
        bindings.push(resolveBinding(action, sequence));
      }
    } else {
      for (const fallback of action.defaults) {
        bindings.push(makeBinding(action, fallback.sequence, fallback.contexts, true));
      }
    }
  }
  const byAction = new Map();
  for (const binding of bindings) {
    if (!byAction.has(binding.actionId)) byAction.set(binding.actionId, []);
    byAction.get(binding.actionId).push(binding.sequence);
  }
  const index = { snapshot, version, bindings: Object.freeze(bindings), byAction, labels: new Map() };
  indexes.set(key, index);
  return index;
}

function effectiveBindings(input) {
  return bindingIndex(input).bindings;
}

function requireActionId(id) {
  if (typeof id !== 'string' || !getAction(id)) fail(ERR_ACTION_ID);
}

function restoreAction(input, id) {
  const overrides = normalizeOverrides(input);
  requireActionId(id);
  const result = {};
  for (const key of Object.keys(overrides)) {
    if (key !== id) defineOwn(result, key, overrides[key].slice());
  }
  return result;
}

function labelFromIndex(id, { labels, byAction }) {
  if (!labels.has(id)) {
    const sequences = byAction.get(id);
    labels.set(id, sequences ? sequences.map(sequence => shortcutKeys().formatSequence(sequence)).join(LABEL_SEPARATOR) : NO_BINDINGS_LABEL);
  }
  return labels.get(id);
}

function shortcutLabel(id, input) {
  requireActionId(id);
  return labelFromIndex(id, bindingIndex(input));
}

// Callers rendering multiple labels take one validated snapshot per render.
// Recreate it when settings are edited; mutable inputs aren't kept by the view.
function createShortcutLabels(input) {
  const index = bindingIndex(input);
  return Object.freeze({
    labelForAction(id) {
      requireActionId(id);
      return labelFromIndex(id, index);
    }
  });
}

module.exports = {
  createShortcutLabels,
  normalizeOverrides,
  effectiveBindings,
  restoreAction,
  shortcutLabel,
};