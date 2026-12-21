# Disposable Codex reply probe

Temporary fixture for hearsay-tools/squawk#5644. Never merge this file.
This example does not implement or approve a product change.

## Contract

`takeFirst(items, limit)` accepts an array and a nonnegative integer limit.
It returns a new array with at most `limit` items in their original order.
It leaves the input array unchanged. A zero limit returns an empty array.

```js
function takeFirst(items, limit) {
  return items.slice(0, limit);
}

const input = ['a', 'b', 'c'];
console.assert(JSON.stringify(takeFirst(input, 2)) === '["a","b"]');
console.assert(JSON.stringify(takeFirst(input, 0)) === '[]');
console.assert(JSON.stringify(input) === '["a","b","c"]');
```

The probe compares a standalone thread question sent during a requested head
review with the same question sent after that review settles, on one stable
commit. Human-started threads cannot establish the app-authored-thread
precondition of the production resolver. No probe thread will be resolved.
