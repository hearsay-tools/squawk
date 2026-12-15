import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { checkRule } from './ast-rule.testkit.ts';
import { automationsCapabilityReadOutsideOwner } from './automations-capability-read-outside-owner.ts';
import { buttonSizeOverride } from './button-size-override.ts';
import { capabilityReadOutsideOwner } from './capability-read-outside-owner.ts';
import { card2Contrast } from './card-2-contrast.ts';
import { designGuardian } from './design-guardian.ts';
import { guardianCssProblems } from './design-guardian-css.ts';
import { disclosureChevron } from './disclosure-chevron.ts';
import { liveTransportOutsideOwner } from './live-transport-outside-owner.ts';
import { pageShellOverride } from './page-shell-override.ts';
import { rawQuerySetter, scanSetters } from './raw-query-setter.ts';
import { scannedFiles } from './server-wait-baseline.ts';
import { testWaitDiscipline } from './test-wait-discipline.ts';
import { touchTargetSpacing } from './touch-target-spacing.ts';
import { unitWaitDiscipline } from './unit-wait-discipline.ts';
import { useDataPrimitives } from './use-data-primitives.ts';

const feature = 'packages/cezar/src/features/automations/';
const screen = `${feature}screen-src/nested/`;
const router = "import { useSearchParams } from 'react-router';";
const setter = `${router} const [, setParams] = useSearchParams(); setParams({ q: 'x' });`;

for (const [rule, valid, invalid] of [
  [designGuardian, '<p className="text-pending-strong" />', ['<p className="text-amber-400" />', 'alert(1)']],
  [card2Contrast, '<p className="bg-card-2 text-muted-foreground">OK</p>', ['<p className="bg-card-2 text-soft-foreground">Bad</p>']],
  [pageShellOverride, '<TablePage />', ['<TablePage className="max-w-3xl" />']],
  [buttonSizeOverride, '<Button size="sm" />', ['<Button className="h-7 px-2" />']],
  [disclosureChevron, '<DisclosureButton />', ['<DisclosureButton><ChevronDownIcon /></DisclosureButton>']],
  [touchTargetSpacing, '<div className="size-tap" />', ['<div className="size-11" />', '<div className="min-h-11" />']],
  [useDataPrimitives, '<span>{sha}</span>', ['sha.slice(0, 7)', '<p>{shortAge(ts)}</p>']],
  [rawQuerySetter, `${router} const [params] = useSearchParams();`, [setter]],
  [liveTransportOutsideOwner, 'onWorkspaceEvent(cb)', ["new WebSocket('/ws')", "new EventSource('/events')"]],
  [capabilityReadOutsideOwner, "useCapabilityAvailability('reports')", ['health.capabilities.reports']],
  [automationsCapabilityReadOutsideOwner, "useCapabilityAvailability('automations')", ['health.capabilities.automations']],
] as const) {
  it(`runs ${rule.name} only on the browser side of a feature`, () => {
    const file = `${screen}probe.tsx`;
    expect(rule.applies(`${feature}server.tsx`)).toBe(false);
    expect(checkRule(rule, file, valid)).toEqual([]);
    for (const code of invalid) expect(checkRule(rule, file, code)).toHaveLength(1);
  });
}

it('checks TypeScript helpers too and keeps the full path in the setter scan', () => {
  const file = `${screen}helper.ts`;
  for (const rule of [designGuardian, rawQuerySetter, liveTransportOutsideOwner, capabilityReadOutsideOwner, automationsCapabilityReadOutsideOwner]) {
    expect(rule.applies(file)).toBe(true);
  }
  expect(scanSetters(file, setter)).toEqual([{ file, site: '[, setParams] = useSearchParams()' }]);
});

it.each(['ts', 'tsx'])('checks screen .test.%s waits once, as UI tests', ext => {
  const file = `${screen}probe.test.${ext}`;
  const wait = "import { waitFor } from '@testing-library/react'; await waitFor(() => expect(true).toBe(true)";
  expect(checkRule(unitWaitDiscipline, file, `${wait});`)).toEqual([]);
  expect(checkRule(unitWaitDiscipline, file, `${wait}, { timeout: 500 });`)).toHaveLength(1);
  expect(testWaitDiscipline.applies(file)).toBe(false);
});

it('scans nested styles as route CSS and excludes screens from server wait baselines', () => {
  const root = mkdtempSync(join(tmpdir(), 'screen-lint-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['packages/web/src', 'packages/web/e2e', screen]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, feature, 'server.test.ts'), '');
  writeFileSync(join(root, screen, 'probe.test.ts'), '');
  expect(scannedFiles(join(root, 'packages/cezar/src'))).toEqual(['features/automations/server.test.ts']);
  const css = join(root, screen, 'probe.css');
  writeFileSync(css, '/* :root {} */ .title::after { content: ":root {"; } .item { color: var(--foreground); }');
  expect(guardianCssProblems(root)).toEqual([]);
  writeFileSync(css, `@layer components {
    .item::before { content: "/*"; }
    :root { --spacing-tap: 1px; }
    [data-slot="status-dot"] { display: none; }
    [data-slot="page-shell"] { max-width: 900px; color: #ff0000; }
    .item::after { content: "*/"; }
  }`);
  const problems = guardianCssProblems(root);
  for (const marker of ['no-raw-hex-colors', ':root', 'status-style', 'page-shell-style']) {
    expect(problems).toContainEqual(expect.stringContaining(marker));
  }
});
