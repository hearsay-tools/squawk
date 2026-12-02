import { describe, expect, it } from 'vitest';
import { scanSource } from './ast-tree.ts';
import { touchTargetSpacing } from './touch-target-spacing.ts';

function scan(file: string, source: string): string[] {
  if (!touchTargetSpacing.applies(file)) return [];
  const messages: string[] = [];
  scanSource(file, source, (sourceCode) =>
    touchTargetSpacing.create((_node, message) => {
      messages.push(message);
    }, { file, sourceCode }),
  );
  return messages;
}

const FILE = 'packages/web/src/components/demo.tsx';

describe('cez/touch-target-spacing', () => {
  it.each([
    ['a plain floor', '<a className="inline-flex min-h-11 items-center">x</a>', 'min-h-11', 'min-h-tap'],
    ['a breakpoint floor', '<a className="max-md:min-w-11">x</a>', 'max-md:min-w-11', 'max-md:min-w-tap'],
    ['a pointer square', '<button className={cn("p-1", open && "pointer-coarse:size-11")} />', 'pointer-coarse:size-11', 'pointer-coarse:size-tap'],
    ['a container variant', '<div className="[&_button:not([data-button-size])]:h-11" />', '[&_button:not([data-button-size])]:h-11', '[&_button:not([data-button-size])]:h-tap'],
    ['an important width', '<div className="w-11!" />', 'w-11!', 'w-tap!'],
    ['a template literal', '<div className={`flex ${a} touch:min-h-11`} />', 'touch:min-h-11', 'touch:min-h-tap'],
  ])('blocks %s', (_label, jsx, token, fix) => {
    expect(scan(FILE, `export const Demo = () => ${jsx}`)).toEqual([
      expect.stringContaining(`"${token}"`),
    ]);
    expect(scan(FILE, `export const Demo = () => ${jsx}`)[0]).toContain(`(${fix})`);
  });

  it('blocks a class string held in a constant of a .ts file', () => {
    expect(scan('packages/web/src/lib/demo.ts', "export const ROW = 'flex h-11 md:h-8'")).toEqual([expect.stringContaining('"h-11"')]);
  });

  it('allows the -tap size, fixed px, other spacing steps and prose', () => {
    const source = `
      // A comment may name min-h-11.
      export const Demo = () => <div title="min-h-11 is the old size" className="min-h-tap max-md:size-tap min-h-[44px] h-12 max-h-11 gap-11 min-h-110" />`;
    expect(scan(FILE, source)).toEqual([expect.stringContaining('"min-h-11"')]);
  });

  it('leaves tests and files outside the cockpit alone', () => {
    expect(touchTargetSpacing.applies('packages/web/src/components/demo.test.tsx')).toBe(false);
    expect(touchTargetSpacing.applies('packages/web/src/test/demo.testkit.ts')).toBe(false);
    expect(touchTargetSpacing.applies('packages/cezar/src/demo.ts')).toBe(false);
  });

  it('reads every cockpit route file, with no skipped file', () => {
    expect(touchTargetSpacing.applies('packages/web/src/routes/task-git/task-changes.tsx')).toBe(true);
    expect(touchTargetSpacing.applies('packages/web/src/routes/task-thread/review-strip.tsx')).toBe(true);
  });
});
