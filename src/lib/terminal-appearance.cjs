'use strict';

const DEFAULT_SCROLLBACK = 0;
const INITIAL_AUTO_SCROLLBACK = 1000;
const APPEARANCE_DEFAULTS = Object.freeze({ fontFamily: 'Consolas', fontWeight: 'normal', lineHeight: 1, letterSpacing: 0, terminalTransparency: 0, scrollOnOutput: false, scrollOnKeypress: true, visualBell: false });
const FONT_FALLBACKS = ['Consolas', 'Malgun Gothic'];
const FONT_SUGGESTIONS = ['Consolas', 'Cascadia Code', 'Cascadia Mono', 'D2Coding', 'D2Coding ligature', 'JetBrains Mono', 'Lucida Console', 'Roboto Mono', 'Source Code Pro'];
const APPEARANCE_KEYS = Object.keys(APPEARANCE_DEFAULTS);
const SESSION_APPEARANCE_KEYS = ['fontFamily', 'fontWeight', 'lineHeight', 'letterSpacing', 'fontSize', 'scrollback', 'cursorStyle', 'cursorBlink'];
function invalid(key) { throw Object.assign(new Error(`터미널 ${key} 설정이 올바르지 않습니다.`), { code: 'ERR_VALIDATION' }); }
function appearanceSettings(input, previous = APPEARANCE_DEFAULTS, session = false) {
  const defaults = session ? { fontFamily: '', fontWeight: '', lineHeight: 0, letterSpacing: -1 } : APPEARANCE_DEFAULTS;
  const result = {};
  for (const key of Object.keys(defaults)) {
    let value = input[key] === undefined ? (previous[key] ?? defaults[key]) : input[key];
    if (key === 'terminalTransparency') {
      if (typeof value === 'string' && /^\d{1,3}$/.test(value)) value = Number(value);
      if (!Number.isInteger(value) || value < 0 || value > 100) invalid('배경 투명도');
    } else if (key === 'fontFamily') {
      if (typeof value !== 'string' || value.length > 128 || /[\x00-\x1f\x7f"\\,;{}<>]/.test(value)) invalid('글꼴');
      value = value.trim(); if (!session && !value) invalid('글꼴');
    } else if (key === 'fontWeight') {
      if (!['normal', 'bold', ...(session ? [''] : [])].includes(value)) invalid('글꼴 굵기');
    } else if (['lineHeight', 'letterSpacing'].includes(key)) {
      if (typeof value === 'string' && /^-?\d+(?:\.\d{1,2})?$/.test(value)) value = Number(value);
      const inherit = session && value === (key === 'lineHeight' ? 0 : -1);
      if (typeof value !== 'number' || !Number.isFinite(value) || (!inherit && (value < (key === 'lineHeight' ? 1 : 0) || value > (key === 'lineHeight' ? 2 : 5)))) invalid(key === 'lineHeight' ? '줄 간격' : '글자 간격');
    } else if (typeof value !== 'boolean') invalid(key);
    result[key] = value;
  }
  return result;
}
function terminalAppearance(settings, profile = {}) {
  const global = { ...APPEARANCE_DEFAULTS, fontSize: 14, ...settings, scrollback: settings?.scrollback ?? DEFAULT_SCROLLBACK };
  const family = profile.fontFamily || global.fontFamily;
  return {
    fontFamily: [...new Set([family, ...FONT_FALLBACKS])].map(name => JSON.stringify(name)).join(', ') + ', monospace',
    fontSize: profile.fontSize || global.fontSize, scrollback: profile.scrollback || global.scrollback,
    fontWeight: profile.fontWeight || global.fontWeight, fontWeightBold: 'bold',
    lineHeight: profile.lineHeight || global.lineHeight,
    letterSpacing: profile.letterSpacing >= 0 ? profile.letterSpacing : global.letterSpacing,
    cursorStyle: profile.cursorStyle || 'bar', cursorBlink: profile.cursorBlink ?? true,
    scrollOnUserInput: global.scrollOnKeypress
  };
}
// Grow xterm's circular list before its scroll operation recycles a row.
function createScrollbackController(terminal, onLimit = () => {}) {
  const service = terminal?._core?._bufferService;
  if (!service?.buffers?.normal?.lines || typeof service.scroll !== 'function' || typeof service.resize !== 'function') throw new Error('xterm 스크롤 버퍼를 사용할 수 없습니다.');
  const MAX = 4294967295, originalScroll = service.scroll, originalResize = service.resize;
  let automatic = false, warned = false, blocked = false;
  function warn() { if (!warned) { warned = true; onLimit(); } }
  function growOption(target) {
    const element = terminal.element;
    const renderer = terminal._core?._renderService?._renderer?.value;
    const hidden = element && (!element.getClientRects().length || !element.getBoundingClientRect().width);
    if (!hidden || !renderer?._rowFactory || typeof renderer._handleOptionsChanged !== 'function') {
      terminal.options.scrollback = target;
      return;
    }
    // Scrollback does not affect DOM styling. xterm 6 nevertheless measures a
    // glyph on every option event, which must not happen under display:none.
    // Keep the event for the buffer and other listeners, suppress only this
    // renderer update, and preserve any pre-existing own method.
    const own = Object.getOwnPropertyDescriptor(renderer, '_handleOptionsChanged');
    const update = renderer._handleOptionsChanged;
    const before = { ...terminal.options };
    renderer._handleOptionsChanged = function (...args) {
      if (Object.keys(before).some(key => key !== 'scrollback' && before[key] !== terminal.options[key])) {
        return update.apply(this, args);
      }
    };
    try { terminal.options.scrollback = target; }
    finally {
      if (own) Object.defineProperty(renderer, '_handleOptionsChanged', own);
      else delete renderer._handleOptionsChanged;
    }
  }
  function ensure(required, rows) {
    const maxHistory = MAX - Math.max(service.rows, rows);
    const needed = Math.max(0, required - Math.min(service.rows, rows));
    if (needed > maxHistory) { blocked = true; warn(); return; }
    if (terminal.options.scrollback >= needed) return;
    if (blocked) return;
    const target = Math.min(maxHistory, Math.max(needed, Math.ceil(terminal.options.scrollback * 1.5), INITIAL_AUTO_SCROLLBACK));
    // Leave space for the new backing array and the existing terminal data.
    const memory = globalThis.performance?.memory;
    if (memory && Number.isFinite(memory.jsHeapSizeLimit) && Number.isFinite(memory.usedJSHeapSize) && (target + service.rows) * 16 > (memory.jsHeapSizeLimit - memory.usedJSHeapSize)) { blocked = true; warn(); return; }
    try {
      // Allocate before changing the option. xterm's event emitter catches
      // listener exceptions, so allocation inside its option handler cannot
      // be recovered reliably by the caller.
      service.buffers.normal.lines.maxLength = target + service.rows;
      growOption(target);
    } catch (error) {
      blocked = true; warn();
    }
  }
  service.scroll = function (...args) {
    const buffer = service.buffers.normal;
    if (automatic && service.buffer === buffer && buffer.scrollTop === 0 && buffer.lines.isFull) ensure(buffer.lines.length + 1, service.rows);
    return originalScroll.apply(this, args);
  };
  service.resize = function (cols, rows) {
    if (automatic) {
      const lines = service.buffers.normal.lines;
      // A wide character can leave one unused cell per reflowed row.
      let estimate = lines.length + Math.max(0, rows - service.rows);
      if (cols < service.cols && cols >= 2) {
        let cells = 0, group = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines.get(i), next = i + 1 < lines.length ? lines.get(i + 1) : null;
          group++;
          cells += next?.isWrapped ? service.cols : line.getTrimmedLength();
          if (!next?.isWrapped) {
            estimate += Math.max(0, Math.ceil(cells / (cols - 1)) - group);
            cells = 0; group = 0;
          }
        }
      }
      ensure(estimate, rows);
    }
    return originalResize.apply(this, arguments);
  };
  return {
    apply(options) {
      automatic = options.scrollback === DEFAULT_SCROLLBACK;
      const scrollback = automatic ? Math.max(terminal.options.scrollback, INITIAL_AUTO_SCROLLBACK) : options.scrollback;
      terminal.options = { ...options, scrollback };
    }
  };
}
module.exports = { DEFAULT_SCROLLBACK, INITIAL_AUTO_SCROLLBACK, APPEARANCE_DEFAULTS, APPEARANCE_KEYS, SESSION_APPEARANCE_KEYS, FONT_SUGGESTIONS, appearanceSettings, terminalAppearance, createScrollbackController };
