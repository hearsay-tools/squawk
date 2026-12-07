import { describe, expect, it } from 'vitest';
import { scanSource } from './ast-tree.ts';
import { disclosureChevron } from './disclosure-chevron.ts';

function scan(file: string, source: string): string[] {
  if (!disclosureChevron.applies(file)) return [];
  const messages: string[] = [];
  scanSource(file, source, (sourceCode) =>
    disclosureChevron.create((_node, message) => {
      messages.push(message);
    }, { file, sourceCode }),
  );
  return messages;
}

const FILE = 'packages/web/src/components/demo.tsx';
const wrap = (jsx: string) => `export function Demo() { return ${jsx} }`;

describe('cez/disclosure-chevron', () => {
  it.each([
    ['a button with aria-expanded', '<button aria-expanded={open}><ChevronDownIcon />Title</button>', 'ChevronDownIcon'],
    ['a chevron nested in a span', '<button aria-expanded={open}><span><ChevronRightIcon /></span></button>', 'ChevronRightIcon'],
    ['a chevron behind a condition', '<button aria-expanded={open}>{open ? <ChevronUpIcon /> : null}</button>', 'ChevronUpIcon'],
    ['a lucide chevron', '<button aria-expanded={open}><ChevronRight /></button>', 'ChevronRight'],
    ['a native summary', '<details><summary>Title<ChevronDownIcon /></summary></details>', 'ChevronDownIcon'],
    ['a Radix trigger', '<CollapsibleTrigger><ChevronRightIcon />Title</CollapsibleTrigger>', 'ChevronRightIcon'],
    ['a member Radix trigger', '<Collapsible.Trigger><ChevronRightIcon /></Collapsible.Trigger>', 'ChevronRightIcon'],
    ['a second chevron in a DisclosureButton', '<DisclosureButton open={open}>Title<ChevronDownIcon /></DisclosureButton>', 'ChevronDownIcon'],
    ['a second chevron in a DisclosureTrigger', '<DisclosureTrigger><span>Title</span><ChevronRightIcon /></DisclosureTrigger>', 'ChevronRightIcon'],
    ['a second chevron in a DisclosureSummary', '<DisclosureSummary>Title<ChevronUpIcon /></DisclosureSummary>', 'ChevronUpIcon'],
  ])('blocks %s', (_label, jsx, tag) => {
    expect(scan(FILE, wrap(jsx))).toEqual([expect.stringContaining(`<${tag}>`)]);
  });

  it.each([
    ['a menu trigger', '<button aria-expanded={open} aria-haspopup="menu">Pick<ChevronDownIcon /></button>'],
    ['a chevron outside any trigger', '<div><ChevronRightIcon /></div>'],
    ['a text toggle', '<button aria-expanded={open}>Show all</button>'],
    ['a chevron in a function passed to a trigger', '<button aria-expanded={open}>{items.map(() => <ChevronRightIcon />)}</button>'],
  ])('allows %s', (_label, jsx) => {
    expect(scan(FILE, wrap(jsx))).toEqual([]);
  });

  it('skips the primitive and tests', () => {
    const source = wrap('<summary><ChevronRightIcon /></summary>');
    expect(scan('packages/web/src/components/ui/disclosure.tsx', source)).toEqual([]);
    expect(scan('packages/web/src/components/demo.test.tsx', source)).toEqual([]);
  });
});
