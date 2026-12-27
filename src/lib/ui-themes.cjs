'use strict';

const DEFAULT_UI_THEME = 'graphite-teal';
const UI_THEMES = Object.freeze([DEFAULT_UI_THEME, 'cobalt', 'amber', 'ice', 'sage', 'plum', 'neon']);

// Use the same closed set when loading settings and applying a renderer skin.
// Unknown or future IDs must not break settings load or select a CSS path.
function normalizeUiTheme(value) {
  return UI_THEMES.includes(value) ? value : DEFAULT_UI_THEME;
}

module.exports = { DEFAULT_UI_THEME, UI_THEMES, normalizeUiTheme };
