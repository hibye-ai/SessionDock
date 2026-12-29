'use strict';

// Independent rules inspired by WindTerm's semantic coloring; never rewrite terminal data.
const MAX_TEXT = 8192;
const PRESETS = require('./terminal-color-presets.cjs');
function colorMode(settings = {}) { return ['securecrt','classic'].includes(settings.terminalColorScheme) ? 'securecrt' : 'wind'; }
const palettes = require('./classic-palettes.cjs');
function colorPreset(settings = {}) {
  const mode = colorMode(settings), brightness = settings.theme === 'light' ? 'light' : 'dark';
  const preset = PRESETS[mode][brightness];
  if (settings.terminalTransparency) return preset;
  if (mode === 'securecrt') {
    const theme = { ...preset.theme };
    if (brightness === 'dark') { theme.blue = '#7676dd'; theme.brightBlack = '#a5a5a5'; }
    else { theme.white = '#3a3a3a'; theme.brightWhite = '#555555'; }
    return { ...preset, theme: selectionTheme(theme, brightness) };
  }
  if (!Object.hasOwn(palettes, settings.uiTheme)) return preset;
  const [background,foreground,cursor,secondary,selectionBackground,ansiBackground = background] =
    palettes[settings.uiTheme][brightness].split(' ').map(hex => '#' + hex);
  const theme = { ...preset.theme, background, foreground, cursor, cursorAccent:background, selectionBackground };
  const readable = color => readableColor(color, ansiBackground, standardContrast(settings));
  const tint = (color, target, amount) => '#' + color.slice(1).match(/../g).map((byte,i) =>
    Math.round(parseInt(byte,16)*(1-amount) + parseInt(target.slice(1+2*i,3+2*i),16)*amount).toString(16).padStart(2,'0')).join('');
  // Reserve the full accent for the cursor and UI. Soften only our default
  // text, keeping explicit terminal colors and the three status hues intact.
  const emphasis = tint(cursor, foreground, settings.uiTheme === 'neon' ? .42 : .25);
  for (const key of Object.keys(preset.theme)) {
    if (!/^(bright)?(black|red|green|yellow|blue|magenta|cyan|white)$/i.test(key)) continue;
    const tone = tint(theme[key], key.startsWith('bright') ? secondary : emphasis, .12);
    theme[key] = /black|white/i.test(key) ? tone : readable(tint(tone, foreground, .16));
  }
  if (brightness === 'dark') {
    theme.black = readableColor('#899795', background, 5.4);
    theme.brightBlack = readableColor('#b5c4c3', background, 7);
    if (settings.uiTheme === 'graphite-teal') theme.red = readableColor(theme.red, background, 5);
  } else {
    if (['graphite-teal', 'cobalt', 'sage', 'plum', 'neon'].includes(settings.uiTheme)) {
      theme.cyan = readableColor('#00645b', background, 7.5);
    }
    if (settings.uiTheme === 'amber') theme.brightBlue = readableColor('#145091', background, 7.5);
    if (settings.uiTheme === 'ice') { theme.white = '#383f45'; theme.brightWhite = '#555e66'; }
  }
  const semantic = { ...preset.semantic, prompt:emphasis, command:foreground, number:secondary,
    address:emphasis, path:secondary, string:secondary, info:theme.brightBlue };
  for (const key of ['option', 'permissions', 'boolean', 'sign', 'debug']) {
    semantic[key] = tint(semantic[key], foreground, .2);
  }
  return { theme: selectionTheme(theme, brightness), semantic };
}
function selectionTheme(theme, brightness) {
  const selectionForeground = brightness === 'light' ? '#ffffff' : '#000000';
  const againstBackground = readableColor(theme.selectionBackground, theme.background, 3.5);
  const selectionBackground = readableColor(againstBackground, selectionForeground, 4.6);
  return { ...theme, selectionBackground, selectionForeground };
}
function terminalTheme(settings = {}) { return { ...colorPreset(settings).theme }; }
function standardContrast(settings) { return settings.theme === 'light' ? 7 : 4.5; }
function terminalContrast(settings = {}) {
  const standard = standardContrast(settings);
  if (colorMode(settings) !== 'wind' || Number(settings.terminalTransparency) > 0) return standard;
  // Retain extra contrast headroom on these palettes.
  switch (settings.uiTheme) {
    case 'cobalt': return standard === 7 ? 7.4 : standard;
    case 'amber': return standard === 7 ? 7.2 : standard;
    case 'ice':
    case 'sage': return standard === 4.5 ? 4.8 : standard;
    default: return standard;
  }
}
function luminance(color) {
  return color.slice(1).match(/../g).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
}
function readableColor(color, background, minimum = 4.5) {
  const bg=luminance(background),ratio=c=>(Math.max(luminance(c),bg)+.05)/(Math.min(luminance(c),bg)+.05);
  if(ratio(color)>=minimum)return color;
  const rgb=color.slice(1).match(/../g).map(v=>parseInt(v,16)),target=bg>.18?0:255;
  for(let step=1;step<=100;step++){
    const c='#'+rgb.map(v=>Math.round(v+(target-v)*step/100).toString(16).padStart(2,'0')).join('');
    if(ratio(c)>=minimum)return c;
  }
  return target?'#ffffff':'#000000';
}
function semanticPalette(settings = {}, opaqueBackground) {
  const preset = colorPreset(settings), base = preset.theme.foreground;
  // A verified opaque surface replaces the nominal background. Alpha colors
  // cannot tell us what desktop pixels are behind a transparent terminal.
  const background = typeof opaqueBackground === 'string' && /^#[0-9a-f]{6}$/i.test(opaqueBackground) ? opaqueBackground : preset.theme.background;
  return Object.fromEntries(Object.entries({prompt:base,command:base,path:base,option:base,string:base,number:base,boolean:base,permissions:base,sign:base,...preset.semantic}).map(([kind,color])=>[kind,readableColor(color,background,standardContrast(settings))]));
}

// Paint the background once, behind both the transparent xterm canvas and gutter.
// A CSS opacity on the terminal would also fade glyphs, selections and the cursor.
function terminalSurface(settings) {
  const theme = terminalTheme(settings);
  const transparency = Number.isInteger(settings.terminalTransparency) ? Math.max(0, Math.min(100, settings.terminalTransparency)) : 0;
  return { background: theme.background + Math.round(255 * (1 - transparency / 100)).toString(16).padStart(2, '0'), theme: { ...theme, background: theme.background + '00' } };
}

function semanticTokens(input, settings = {}) {
  const wind = colorMode(settings) === 'wind';
  const text = input.slice(0, MAX_TEXT), candidates = [];
  const add = (start, end, kind, priority) => { if (end > start) candidates.push({ start, end, kind, priority }); };
  const matches = (regex, kind, priority, valid) => {
    for (const match of text.matchAll(regex)) if (!valid || valid(match[0])) add(match.index, match.index + match[0].length, kind, priority);
  };
  // Recognize shell/network prompts conservatively, so prose containing $ or # remains prose.
  const prompt = /^\s*(?:\[[^\]\r\n]{1,160}\]|[\w.-]+@[\w.-]+(?::[^\r\n$#>]{0,256})?|(?:PS\s+)?[A-Za-z]:\\[^\r\n>]{0,256}|(?:~|\/[\w./~-]*)|[\w.-]+(?:\([\w./-]+\))?)[#$>%](?=\s|$)/.exec(text);
  if (wind && prompt) {
    add(0, prompt[0].length, 'prompt', 45);
    add(prompt[0].length - 1, prompt[0].length, 'sign', 80);
    const command = /^\s*([\w./~-]+)/.exec(text.slice(prompt[0].length));
    if (command) add(prompt[0].length + command[0].length - command[1].length, prompt[0].length + command[0].length, 'command', 75);
  }
  matches(/\b(?:ERROR|FAILED?|FAILURE|FATAL|PANIC|DENIED|REFUSED|UNREACHABLE|DOWN|OFFLINE|CRITICAL)\b/gi, 'error', 90);
  matches(/\b(?:WARNING|WARN|DEPRECATED|TIMEOUT|PENDING)\b/gi, 'warning', 85);
  matches(/\b(?:OK|SUCCESS(?:FUL)?|PASSED?|ENABLED|CONNECTED|ESTABLISHED|RUNNING|ONLINE|UP)\b/gi, 'success', 85);
  if(wind)matches(/\b(?:true|false|null|none|yes|no)\b/gi, 'boolean', 70);
  matches(/\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/g, 'address', 65, value => { const [address, prefix] = value.split('/'); return address.split('.').every(part => Number(part) <= 255) && (prefix === undefined || Number(prefix) <= 32); });
  matches(/(?<![\w:])[a-f\d]{0,4}:[a-f\d:]{1,39}(?![\w:])/gi, 'address', 65, value => {
    const compressed = value.split('::');
    if (compressed.length > 2) return false;
    const groups = compressed.flatMap(part => part ? part.split(':') : []);
    return groups.every(part => /^[a-f\d]{1,4}$/i.test(part)) && (compressed.length === 2 ? groups.length < 8 : groups.length === 8);
  });
  matches(/\b(?:[a-f\d]{2}:){5}[a-f\d]{2}\b/gi, 'address', 66);
  if(wind){
  matches(/(?:https?|sftp|ssh):\/\/[^\s<>"']+|(?<![\w/])(?:~\/|\.{1,2}\/|\/)[^\s<>"'|;,\[\]{}()]+|\b[A-Za-z]:\\[^\s<>"'|;,\[\]{}()]+/g, 'path', 60);
  matches(/(?<!\S)--?[A-Za-z][\w-]*(?:=[^\s"']+)?/g, 'option', 55);
  matches(/"[^"\r\n]{0,1024}"|'[^'\r\n]{0,1024}'/g, 'string', 95);
  matches(/(?<!\S)[dlcbps-][rwxstST-]{9}(?!\S)/g, 'permissions', 50);
  matches(/(?<![\w.])(?:0x[a-f\d]+|\d+(?:\.\d+)?(?:%|[KMGT]i?B)?)(?![\w.])/gi, 'number', 20);
  }
  const colors = new Array(text.length), weights = new Uint8Array(text.length);
  for (const token of candidates) for (let i = token.start; i < token.end; i++) if (token.priority > weights[i]) { weights[i] = token.priority; colors[i] = token.kind; }
  const result = [];
  for (let i = 0; i < colors.length;) {
    const kind = colors[i], start = i++;
    while (i < colors.length && colors[i] === kind) i++;
    if (kind) result.push({ start, end: i, kind });
  }
  return result;
}

function semanticRuns(line, tokens, offset, cols) {
  const runs = [];
  let position = offset, tokenIndex = 0, reusable;
  for (let x = 0; x < Math.min(cols, line.length); x++) {
    const cell = line.getCell(x, reusable); if (!cell) break; reusable = cell;
    const width = cell.getWidth(); if (!width) continue;
    const end = position + (cell.getChars() || ' ').length;
    while (tokenIndex < tokens.length && tokens[tokenIndex].end <= position) tokenIndex++;
    const token = tokens[tokenIndex];
    // Devices often explicitly select black/gray/white for ordinary text. These
    // neutral palette slots can use semantic colors in either UI theme. Preserve
    // chromatic ANSI/truecolor, backgrounds, reverse video and invisible/italic.
    const neutral=cell.isFgDefault()||(cell.isFgPalette?.()&&[0,7,8,15].includes(cell.getFgColor()));
    if (token && token.start < end && token.end > position && neutral && cell.isBgDefault() && !cell.isItalic() && !cell.isInverse() && !cell.isInvisible()) {
      const previous = runs.at(-1);
      if (previous && previous.kind === token.kind && previous.x + previous.width === x) previous.width += width;
      else runs.push({ x, width, kind: token.kind });
    }
    position = end;
  }
  return runs;
}

module.exports = { MAX_TEXT, colorMode, terminalTheme, terminalSurface, terminalContrast, readableColor, semanticPalette, semanticTokens, semanticRuns };
