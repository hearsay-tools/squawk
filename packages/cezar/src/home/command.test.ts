import { expect, it } from 'vitest';
import { commandText } from './command.ts';

it('rewrites standalone command examples before backticks and at end of text', () => {
  const text = 'Run `cez` or `hsq`; finish with cez';
  expect(commandText(text)).toBe('Run `hsq` or `hsq`; finish with hsq');
});

it('preserves path tokens in command examples', () => {
  const text = String.raw`Run cez inspect /tmp/cez /tmp/hsq C:\tools\cez ./hsq tools-cez`;
  expect(commandText(text)).toBe(text.replace('Run cez', 'Run hsq'));
});

it('runs the scoped package in one-off npx examples', () => {
  expect(commandText('Start the cockpit with: npx cezarion')).toBe('Start the cockpit with: npx -p @hearsay-tools/squawk hsq');
  expect(commandText('Run `npx cezarion@1.2.3 run`')).toBe('Run `npx -p @hearsay-tools/squawk@1.2.3 hsq run`');
  expect(commandText('npx cezarion-foreign')).toBe('npx cezarion-foreign');
});
