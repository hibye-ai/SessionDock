'use strict';

// Return the first failing relationship in the same order as plan validation.
function batchTimingError({ responseTimeoutMs, timeoutMs, quietMs, loginTimeoutMs, completion }) {
  if (responseTimeoutMs > timeoutMs) return 'response-timeout';
  if (quietMs > timeoutMs) return 'quiet-timeout';
  if (completion !== 'quiet' && quietMs === timeoutMs) return 'quiet-prompt';
  if (quietMs >= loginTimeoutMs) return 'quiet-login';
  return null;
}
module.exports = { batchTimingError };
