'use strict';

// Shared by the editor and the execution preflight. Keep the expansion pattern
// identical to the one used for dispatch. The post-expansion limit still applies.
const MAX_INPUT = 64 * 1024;
const TOKEN = /\{\{([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/;
const encoder = new TextEncoder();
function fitsInput(text, appendEnter) {
  const bytes = encoder.encode(text).byteLength;
  return bytes < MAX_INPUT || (bytes === MAX_INPUT && (!appendEnter || TOKEN.test(text)));
}

module.exports = {MAX_INPUT, TOKEN, fitsInput};
