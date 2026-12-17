import { afterEach, describe, expect, it } from 'vitest';
import { sentRequestInstructions } from '../features/conversations/completion-obligations.ts';

const argv = process.argv[1]!;
afterEach(() => { process.argv[1] = argv; });

/** Agents inherit the ambient PATH. Only hsq is installed. */
describe('agent guidance names hsq regardless of the entry point', () => {
  it.each([
    ['/usr/lib/node_modules/@hearsay-tools/squawk/dist/hsq.js', 'hsq'],
    ['/usr/lib/node_modules/@hearsay-tools/squawk/dist/cez.js', 'hsq'],
    ['/usr/lib/node_modules/@wjarka/cezarion/dist/index.js', 'hsq'],
  ])('started as %s', (entry, command) => {
    process.argv[1] = entry;
    const text = sentRequestInstructions([]);
    expect(text).toContain(`\`${command} message wait --request <UUID>\``);
    expect(text).toContain(`\`${command} message cancel-request <UUID>\``);
  });
});
