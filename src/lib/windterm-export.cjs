'use strict';
const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const { windTermFolder } = require('./windterm-folders.cjs');

// Match windterm-import.cjs, including the *merged* file.
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_SESSIONS = 5000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const INVALID_TEXT = /[\x00-\x1f\x7f-\x9f\uD800-\uDFFF\uFFFD]/u;

function fail(message) {
  throw Object.assign(new Error(message), { code: 'ERR_WINDTERM_EXPORT' });
}

function limit(count) {
  if (count > MAX_SESSIONS) fail('WindTerm 파일 한 개에 최대 5,000개 세션을 저장할 수 있습니다.');
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function field(value, size) {
  if (typeof value !== 'string' || value.length > size || INVALID_TEXT.test(value)) return null;
  return value.trim();
}

function protocolOf(value) {
  switch (field(value, 8)?.toUpperCase()) {
    case 'SSH':
    case 'SSH2': return 'SSH';
    case 'TELNET': return 'TELNET';
    default: return null;
  }
}

function portOf(value, protocol) {
  if (value === undefined) return protocol === 'TELNET' ? 23 : 22;
  if (typeof value === 'string' && /^\d{1,5}$/.test(value)) value = Number(value);
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
}

// Brackets disambiguate IPv6 from the optional port in a WindTerm target.
// A host is not a URL: never accept userinfo, a password, a path or a query.
function hostOf(input) {
  let host = field(input, 255);
  if (!host) return null;
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
    if (isIP(host) !== 6) return null;
  }
  if (host.length > 253) return null;
  if (isIP(host) === 6) {
    const [address, zone] = host.split('%');
    // Numeric literals only. Normalize equivalent IPv6 spellings for comparison,
    // without changing the address or interface name written to the file.
    const key = new URL('http://[' + address + ']').hostname + (zone ? '%' + zone : '');
    return { name: host, target: '[' + host + ']', key };
  }
  if (isIP(host) !== 4) {
    if (/^\d+(?:\.\d+){3}$/.test(host)) return null;
    const parts = host.replace(/\.$/, '').split('.');
    if (parts.some(part => !/^[\p{L}\p{M}\p{N}_-]{1,63}$/u.test(part)
      || part.startsWith('-') || part.endsWith('-'))) return null;
  }
  return { name: host, target: host, key: host.toLowerCase() };
}

function accountOf(value) {
  const user = field(value, 256);
  return user === null || /[\s@:/?#%]/.test(user) ? null : user;
}

// Preserve account, folder and label case. A delimiter-joined key would
// incorrectly collapse distinct names containing the delimiter.
function identity(protocol, host, port, user, folder, label) {
  return JSON.stringify([protocol, host.key, port, user, folder, label]);
}

function existingIdentity(row) {
  const protocol = protocolOf(row['session.protocol']);
  const target = field(row['session.target'], 1024);
  const group = field(row['session.group'] ?? '', 1024);
  const label = field(row['session.label'] ?? '', 256);
  if (!protocol || !target || group === null || label === null) return null;

  // Accept both a naked address and an unambiguous address with its own port.
  // Unknown forms are preserved, never treated as a duplicate by guesswork.
  const match = /^(?:(ssh|telnet):\/\/)?(?:([^@]+)@)?([^@/]+)\/?$/i.exec(target);
  if (!match || (match[1] && protocolOf(match[1]) !== protocol)) return null;
  if (/\s/.test(target) || (!match[1] && target.endsWith('/'))) return null;
  // Match connection-address.cjs: decode only URI accounts, and discard
  // Telnet's username after checking the address, not as an SSH account.
  let account = match[2] ?? '';
  if (match[1]) {
    try {
      const url = new URL(target);
      if (url.password || url.search || url.hash ||
          !['', '/'].includes(url.pathname)) return null;
      account = decodeURIComponent(url.username);
    } catch { return null; }
  }
  if (account.includes(':')) return null;
  const user = protocol === 'SSH' ? accountOf(account) : '';
  if (user === null) return null;
  const endpoint = match[3];
  const split = isIP(endpoint) === 6 ? [null, endpoint]
    : /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(endpoint);
  if (!split) return null;
  const host = hostOf(split[1]);
  const port = portOf(row['session.port'] === undefined ? split[2] : row['session.port'], protocol);
  if (!host || !port || (split[2] && Number(split[2]) !== port)) return null;
  return identity(protocol, host, port, user, windTermFolder(group), label || host.name);
}

// Import also accepts short opaque identifiers. Match those against an existing
// WindTerm record exactly, but never write an arbitrary local ID as a new UUID.
function idKey(value) {
  if (typeof value !== 'string') return null;
  if (UUID.test(value)) return value.toLowerCase();
  if (/^[A-Za-z0-9_-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value)) {
    return value;
  }
  return null;
}

function project(source) {
  if (!record(source)) return null;
  const protocol = protocolOf(source.protocol);
  const host = hostOf(source.host);
  const port = portOf(source.port, protocol);
  // Telnet, unlike SSH, logs in after connection (see connection-address.cjs).
  const user = protocol === 'SSH' ? accountOf(source.username ?? '') : '';
  const name = field(source.name ?? '', 256);
  const path = field(source.folder ?? '', 1024);
  if (!protocol || !host || !port || user === null || name === null || path === null) return null;
  // A literal ">" in a SessionDock folder segment cannot be escaped in WindTerm.
  if (path.includes('>')) return null;
  const folder = windTermFolder(path);
  if (folder.split('/').some(part => part === '.' || part === '..')) return null;
  const label = name || host.name;
  const id = source.id;
  const uuid = typeof id === 'string' && UUID.test(id) ? id : null;

  // Closed projection only. Do not copy auth options (including keyboard
  // authentication), key paths, proxies, commands or arbitrary session fields.
  const entry = {
    'session.group': folder.replaceAll('/', '>'),
    'session.icon': 'session::square-darkturquoise',
    'session.label': label,
    'session.port': port,
    'session.protocol': protocol,
    'session.target': (user ? user + '@' : '') + host.target,
    'session.uuid': uuid
  };
  const seconds = source.keepaliveInterval;
  if (protocol === 'SSH' && Number.isInteger(seconds) && seconds >= 0 && seconds <= 3600) {
    entry['session.keepAlive'] = seconds;
  }
  return { entry, id: idKey(id), key: identity(protocol, host, port, user, folder, label) };
}

function parseExisting(text) {
  if (text === null) return [];
  if (typeof text !== 'string' || text.length > MAX_BYTES || Buffer.byteLength(text) > MAX_BYTES) {
    fail('병합할 WindTerm 원문은 8 MiB 이하의 UTF-8 문자열이어야 합니다.');
  }
  if (/[\uD800-\uDFFF\uFFFD]/u.test(text)) fail('기존 WindTerm 파일의 문자 인코딩을 확인해 주세요.');
  let rows;
  try { rows = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { fail('기존 WindTerm 파일의 JSON 형식이 잘못되어 병합하지 않았습니다.'); }
  if (!Array.isArray(rows)) fail('기존 파일은 WindTerm 세션 배열이어야 합니다.');
  limit(rows.length);
  if (!rows.every(record)) fail('기존 WindTerm 파일에 잘못된 세션 항목이 있습니다.');
  return rows;
}

function append(text, count, additions) {
  if (!additions.length) return text ?? '[]\n';
  // Do not stringify the old records: that could change large integers, unknown
  // options, duplicate object properties, escape sequences and original spacing.
  const original = text ?? '[]\n';
  const end = original.slice(0, original.lastIndexOf(']')).trimEnd().length;
  const prefix = original.slice(0, end) + (count ? ',' : '');
  const suffix = original.slice(end);
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const pretty = JSON.stringify(additions, null, 2).slice(1, -2).replaceAll('\n', newline);
  const result = prefix + pretty + (/^[ \t]*[\r\n]/.test(suffix) ? '' : newline) + suffix;
  if (Buffer.byteLength(result) <= MAX_BYTES) return result;
  const compact = prefix + JSON.stringify(additions).slice(1, -1) + suffix;
  if (Buffer.byteLength(compact) > MAX_BYTES) fail('결과가 WindTerm 파일 크기 제한(8 MiB)을 초과합니다.');
  return compact;
}

function buildWindTermExport(sessions, existingText = null) {
  if (!Array.isArray(sessions)) fail('내보낼 세션 목록이 올바르지 않습니다.');
  limit(sessions.length);
  const existing = parseExisting(existingText);
  const ids = new Set(), identities = new Set(), additions = [];
  for (const row of existing) {
    const id = idKey(row['session.uuid']);
    if (id) ids.add(id);
    const key = existingIdentity(row);
    if (key) identities.add(key);
  }

  let skipped = 0, duplicates = 0;
  for (const source of sessions) {
    const candidate = project(source);
    if (!candidate) { skipped++; continue; }
    const { entry, id, key } = candidate;
    if ((id && ids.has(id)) || identities.has(key)) { duplicates++; continue; }
    limit(existing.length + additions.length + 1);
    entry['session.uuid'] ??= randomUUID();
    ids.add(entry['session.uuid'].toLowerCase());
    identities.add(key);
    additions.push(entry);
  }
  const text = append(existingText, existing.length, additions);
  return { text, added: additions.length, skipped, duplicates };
}

module.exports = { buildWindTermExport };
