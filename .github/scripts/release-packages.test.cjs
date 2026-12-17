const test = require('node:test');
const assert = require('node:assert/strict');
const { publishedNames } = require('./release-packages.cjs');

test('the release publishes only the scoped service', () => {
  assert.deepEqual(publishedNames(), ['@hearsay-tools/squawk']);
});
