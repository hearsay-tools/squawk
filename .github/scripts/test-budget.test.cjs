const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkPullRequest } = require('./test-budget.cjs');

test('legacy test-budget drain shim logs a notice and never fails', async () => {
  const infos = [];
  const failures = [];
  await checkPullRequest({
    core: {
      info: msg => infos.push(msg),
      setFailed: msg => failures.push(msg),
    },
  });
  assert.equal(failures.length, 0);
  assert.equal(infos.length, 1);
  assert.match(infos[0], /removed/i);
});
