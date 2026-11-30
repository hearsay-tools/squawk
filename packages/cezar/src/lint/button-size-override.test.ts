import { describe, expect, it } from 'vitest';
import { scanSource } from './ast-tree.ts';
import { buttonSizeOverride } from './button-size-override.ts';

function scan(file: string, source: string): string[] {
  if (!buttonSizeOverride.applies(file)) return [];
  const messages: string[] = [];
  scanSource(file, source, (sourceCode) =>
    buttonSizeOverride.create((_node, message) => {
      messages.push(message);
    }, { file, sourceCode }),
  );
  return messages;
}

const FILE = 'packages/web/src/components/demo.tsx';
const wrap = (jsx: string) => `export function Demo() { return ${jsx} }`;

describe('cez/button-size-override', () => {
  it.each([
    ['a plain height', '<Button className="h-7">Go</Button>', 'h-7'],
    ['an arbitrary size', '<Button size="icon-sm" className="size-[30px]">Go</Button>', 'size-[30px]'],
    ['a breakpoint floor', '<Button size="sm" className="max-md:min-h-11">Go</Button>', 'max-md:min-h-11'],
    ['a pointer variant', '<Button size="sm" className="w-full pointer-coarse:h-11">Go</Button>', 'pointer-coarse:h-11'],
    ['a stacked variant', '<Button className="md:max-h-8">Go</Button>', 'md:max-h-8'],
    ['a class inside cn()', '<Button className={cn("gap-2", open && "h-9")}>Go</Button>', 'h-9'],
    ['a header button height', '<PageShellActionButton className="h-8">Go</PageShellActionButton>', 'h-8'],
  ])('blocks %s', (_label, jsx, token) => {
    expect(scan(FILE, wrap(jsx))).toEqual([expect.stringContaining(`"${token}"`)]);
  });

  it('blocks a height held in a same-file string constant, declared before or after the button', () => {
    expect(scan(FILE, `const ACTION = 'h-8 px-3'; ${wrap('<Button className={ACTION}>Go</Button>')}`)).toEqual([expect.stringContaining('"h-8"')]);
    expect(scan(FILE, `${wrap('<Button className={cn(ACTION, open && "gap-2")}>Go</Button>')} const ACTION = \`max-md:size-11\`;`)).toEqual([expect.stringContaining('"max-md:size-11"')]);
    expect(scan(FILE, `const ACTION = 'px-3'; ${wrap('<Button className={ACTION}>Go</Button>')}`)).toEqual([]);
  });

  it('resolves a constant by its lexical scope', () => {
    const source = `
      function A() { const classes = 'h-4'; return <span className={classes} /> }
      function B() { const classes = 'px-2'; return <Button className={classes}>Go</Button> }
      function C() { const classes = 'min-h-11'; return <Button className={classes}>Go</Button> }`;
    expect(scan(FILE, source)).toEqual([expect.stringContaining('"min-h-11"')]);
  });

  it('keeps an outer constant when an inner block shadows its name', () => {
    const source = `function Demo() { const classes = 'h-4'; if (flag) { const classes = 'px-2'; consume(classes) } return <Button className={classes}>Go</Button> }`;
    expect(scan(FILE, source)).toEqual([expect.stringContaining('"h-4"')]);
  });

  it('blocks a self-selector variant whose attribute selector holds a combinator character', () => {
    expect(scan(FILE, wrap('<Button className="[&[class~=compact]]:h-4">Go</Button>'))).toEqual([expect.stringContaining('[&[class~=compact]]:h-4')]);
  });

  it('reads both value operands of || and ??', () => {
    expect(scan(FILE, `const ACTION = 'h-8'; ${wrap('<Button className={ACTION || "px-2"}>Go</Button>')}`)).toEqual([expect.stringContaining('"h-8"')]);
    expect(scan(FILE, `const ACTION = 'h-8'; ${wrap('<Button className={ACTION ?? "px-2"}>Go</Button>')}`)).toEqual([expect.stringContaining('"h-8"')]);
  });

  it('stops at an inner binding whose value is unknown', () => {
    const computed = `const classes = 'h-4'; function Demo() { const classes = makeClasses(); return <Button className={classes}>Go</Button> }`;
    const param = `const classes = 'h-4'; function Demo({ classes }) { return <Button className={classes}>Go</Button> }`;
    const plainParam = `const classes = 'h-4'; const Demo = (classes) => <Button className={classes}>Go</Button>`;
    expect(scan(FILE, computed)).toEqual([]);
    expect(scan(FILE, param)).toEqual([]);
    expect(scan(FILE, plainParam)).toEqual([]);
  });

  it('allows a descendant-selector variant that sizes a child, not the button', () => {
    expect(scan(FILE, wrap('<Button size="sm" className="[&_svg]:size-3 [&>span]:h-4">Go</Button>'))).toEqual([]);
  });

  it('blocks a container rule that sizes the buttons inside it', () => {
    expect(scan(FILE, wrap('<div className="flex max-sm:[&>button]:h-11 max-sm:[&>button]:w-full">x</div>'))).toEqual([expect.stringContaining('"max-sm:[&>button]:h-11"')]);
    expect(scan(FILE, wrap('<DialogFooter className="[&_button]:min-h-11">x</DialogFooter>'))).toEqual([expect.stringContaining('"[&_button]:min-h-11"')]);
  });

  it('blocks a container rule that selects Buttons by their marker', () => {
    expect(scan(FILE, wrap('<div className="[&_button[data-button-size]]:h-8">x</div>'))).toEqual([expect.stringContaining('"[&_button[data-button-size]]:h-8"')]);
  });

  it('allows a container rule that sizes an icon in a button or the container itself', () => {
    expect(scan(FILE, wrap('<div className="[&_button>svg]:size-4 [&:has(button)]:h-11">x</div>'))).toEqual([]);
  });

  it('allows a container rule that skips Buttons', () => {
    expect(scan(FILE, wrap('<div className="[&_button:not([data-button-size])]:min-h-11 [&_a]:min-h-11">x</div>'))).toEqual([]);
  });

  it('blocks a height in the style prop', () => {
    expect(scan(FILE, wrap('<Button style={{ minHeight: 24 }}>Go</Button>'))).toEqual([expect.stringContaining('minHeight')]);
  });

  it('allows width, spacing and text classes beside a named size', () => {
    expect(scan(FILE, wrap('<Button size="sm" className="w-full min-w-0 gap-1.5 px-2 text-xs md:ml-auto">Go</Button>'))).toEqual([]);
    expect(scan(FILE, wrap('<div className="h-7"><span className="size-4" /></div>'))).toEqual([]);
  });

  it('covers every cockpit source file except tests', () => {
    expect(buttonSizeOverride.applies('packages/web/src/routes/demo.tsx')).toBe(true);
    expect(buttonSizeOverride.applies('packages/web/src/components/demo.test.tsx')).toBe(false);
    expect(buttonSizeOverride.applies('packages/cezar/src/demo.tsx')).toBe(false);
  });
});
