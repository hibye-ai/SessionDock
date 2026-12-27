import { DEFAULT_UI_THEME, normalizeUiTheme } from '../../lib/ui-themes.cjs';

// The Classic shell stays in place. A saved theme only selects a color sheet.
export function createUiThemeController(doc) {
  let current = DEFAULT_UI_THEME;
  // Keep each local sheet loaded for previews, but exclude inactive selectors
  // from style recalculation as xterm adds and updates rows.
  const sheets = [...doc.querySelectorAll('link[rel="stylesheet"][href^="themes/"]')];
  return {
    apply(value) {
      const requested = normalizeUiTheme(value);
      for (const link of sheets) {
        const disabled = link.getAttribute('href') !== 'themes/' + requested + '.css';
        if (link.sheet && link.sheet.disabled !== disabled) link.sheet.disabled = disabled;
      }
      // An unavailable palette falls back to the built-in Graphite Teal colors.
      const ready = doc.defaultView.getComputedStyle(doc.documentElement)
        .getPropertyValue("--sd-theme-" + requested + "-ready").trim() === "1";
      const next = ready ? requested : DEFAULT_UI_THEME;
      if (next === current) return current;

      current = next;
      if (next === DEFAULT_UI_THEME) delete doc.body.dataset.uiTheme;
      else doc.body.dataset.uiTheme = next;
      return current;
    }
  };
}
