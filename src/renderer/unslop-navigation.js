/** In-place page navigation only; jumps never call imports, exports or IPC. */
export function installSessionDataNavigation() {
  const nav = document.getElementById('session-data-nav');
  if (!nav) return;
  const sections = new Map(['session-import', 'session-export'].map(id => [id, document.getElementById(id)]));
  const scroller = nav.closest('.session-options-body');
  if (!scroller) return;

  nav.addEventListener('click', event => {
    const button = event.target.closest?.('button[data-session-data-jump]');
    if (!button || !nav.contains(button)) return;
    const heading = sections.get(button.dataset.sessionDataJump);
    if (!heading || !heading.checkVisibility()) return;
    // Scroll the settings pane alone. Same-document anchors would also move
    // the dialog/document in Electron and add navigation history.
    if (heading.id === 'session-import') {
      // It is the first section after the jump links. At the very top the
      // sticky bar returns to normal flow, so the heading cannot tuck under it.
      scroller.scrollTop = 0;
    } else {
      const inset = 8 + (getComputedStyle(nav).position === 'sticky' ? nav.getBoundingClientRect().height : 0);
      scroller.scrollTop += heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset;
    }
    heading.focus({ preventScroll: true });
  });
}
