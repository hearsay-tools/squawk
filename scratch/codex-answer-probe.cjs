'use strict';
// Scratch file for a probe of Codex's thread answers (hearsay-tools/squawk#4734). Not for merge.

/** Returns true when `n` is an even integer. */
function isEven(n) {
  return Number.isInteger(n) && n % 2 === 0;
}

module.exports = { isEven };
