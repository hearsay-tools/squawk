import { cockpitRoute, featureDir, isScreenSource } from './screen-source.ts';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { guardianFile, guardianFindings, stripComments } from './design-guardian.ts';
import { repoRoot } from './source-rule.ts';

/** Stylesheets oxlint cannot read, including nested styles and e2e fixtures. */
export function guardianCssFiles(root: string, rel = 'packages/web'): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const file = `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...guardianCssFiles(root, file));
    else if (file.endsWith('.css')) out.push(file);
  }
  return out;
}

/** The original stylesheet status-key check; StatusDot and Pill own their appearance. */
export function statusStyleProblems(file: string, source: string): string[] {
  const input = guardianFile(file, source);
  if (!input || input.ext !== '.css') return [];
  // The dot's tone and shape are the status; a sheet that hides the dot (or paints a done pill
  // as a teal chip) replaces the key with a second, surface-local one. StatusDot and Pill own
  // their look; a sheet may only position them.
  const offenders: string[] = [];
  const css = input.lines.join('\n');
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1]!.trim(), body = match[2]!;
    const dot = /data-slot=["']status-dot["']/.test(selector);
    const statusPill = /\[data-status=[^\]]+\][^,{]*\[data-slot=["']pill["']\]/.test(selector);
    if ((dot && /display:\s*none|background|color|width|height/.test(body)) ||
        (statusPill && /background|color:|display:\s*none/.test(body))) {
      offenders.push(`${file}: ${selector.replace(/\s+/g, ' ')}`);
    }
  }
  return offenders;
}

/** Route stylesheets must not override PageShell width, gutter, or header button sizing. */
export function pageShellStyleProblems(file: string, source: string): string[] {
  if (!cockpitRoute(file) || !file.endsWith('.css')) return [];
  const input = guardianFile(file, source);
  if (!input || input.ext !== '.css') return [];
  const offenders: string[] = [];
  const css = input.lines.join('\n');
  const shellSlot = /data-slot=["']page-shell(?:-(?:frame|header|header-title|header-actions))?["']/;
  const shellProp = /--page-shell-(?:max-w|gutter)|(?:^|[;\s])(?:max-width|max-inline-size|width|inline-size|padding(?:-(?:inline|block|left|right|top|bottom|inline-start|inline-end|block-start|block-end))?|margin-inline(?:-(?:start|end))?|margin-left|margin-right|height|min-height|max-height|block-size|min-block-size|max-block-size|font-size)\s*:/;
  const routeRoot = /(?:^|,)\s*\[data-route=[^\]]+\](?:\[[^\]]+\])*\s*(?:,|$)/;
  const routeRootProp = /(?:^|[;\s])(?:max-width|max-inline-size|padding-inline(?:-(?:start|end))?|padding-left|padding-right|margin-inline(?:-(?:start|end))?|margin-left|margin-right)\s*:/;
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1]!.trim(), body = match[2]!;
    if ((shellSlot.test(selector) && shellProp.test(body))
        || (routeRoot.test(selector) && routeRootProp.test(body))) {
      offenders.push(`${file}: ${selector.replace(/\s+/g, ' ')} page-shell-style: PageShell owns shell width, gutter, and header sizing → hearsay-tools/squawk#4373`);
    }
  }
  return offenders;
}

/** Same guardian rules and messages for the CSS files outside oxlint's language set. */
export function guardianCssProblems(root = repoRoot): string[] {
  const files = ['src', 'e2e'].flatMap((dir) => guardianCssFiles(root, `packages/web/${dir}`));
  for (const dir of globSync(`${featureDir}*/screen-src`, { cwd: root, withFileTypes: true })) {
    if (dir.isDirectory()) files.push(...guardianCssFiles(root, `${featureDir}${basename(dir.parentPath)}/screen-src`));
  }
  for (const dir of globSync('plugins/*/src/screen', { cwd: root })) files.push(...guardianCssFiles(root, dir.replaceAll('\\', '/')));
  return files.flatMap((file) => {
    const source = readFileSync(join(root, file), 'utf8');
    return [
      ...guardianFindings(file, source).map((finding) => `${file}:${finding.line}:${(finding.column ?? 0) + 1} cez/design-guardian: ${finding.message}`),
      ...statusStyleProblems(file, source).map((problem) => `${problem} status-style: StatusDot and Pill own their look → hearsay-tools/cezarion#2422`),
      ...pageShellStyleProblems(file, source),
      ...pluginFeatureStyleProblems(file, source),
      ...rootStyleProblems(file, source),
    ];
  });
}

/** Screen styles share the host document. They must not redefine its theme. */
function rootStyleProblems(file: string, source: string): string[] {
  if (!isScreenSource(file)) return [];
  const css = stripComments(source, false).replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, '');
  return /:root(?![\w-])[^{};]*\{/i.test(css) ? [`${file}: :root overrides are forbidden in screen styles`] : [];
}

const BLOCKED_COCKPIT_CSS_SELECTORS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  ...['project-webhooks', 'webhook-card', 'handoff-dialog', 'notifying-status', 'task-row-notify', 'notify-webhook-toggle'].map(slot => ({
    label: `[data-slot="${slot}"]`,
    pattern: new RegExp(String.raw`\[\s*data-slot\s*=\s*(?:"${slot}"|'${slot}'|${slot})(?:\s+[is])?\s*\]`, 'i'),
  })),
  { label: '.automation-editor', pattern: /\.automation-editor(?![\w-])/ },
  { label: '[data-route="automations"]', pattern: /\[data-route\s*=\s*(?:["']automations["']|automations)\]/ },
  { label: '[data-slot="automation-inline-log"]', pattern: /\[data-slot\s*=\s*(?:["']automation-inline-log["']|automation-inline-log)\]/ },
  { label: '[data-slot="task-automation-badge"]', pattern: /\[data-slot\s*=\s*(?:["']task-automation-badge["']|task-automation-badge)\]/ },
  { label: '[data-slot="task-row-automation"]', pattern: /\[data-slot\s*=\s*(?:["']task-row-automation["']|task-row-automation)\]/ },
  { label: '[data-slot="run-tabs-reports"]', pattern: /\[data-slot\s*=\s*(?:["']run-tabs-reports["']|run-tabs-reports)\]/ },
];

const COCKPIT_PRODUCTION_CSS = /^packages\/web\/src\/(?!test\/)(?!.*\.(?:test|spec|testkit)\.css$).+\.css$/;

/** Cockpit stylesheets must not reference plugin-owned Reports, Automations or Webhooks selectors (ADRs 0084 and 0085, hearsay-tools/squawk#5512). */
export function pluginFeatureStyleProblems(file: string, source: string): string[] {
  if (!COCKPIT_PRODUCTION_CSS.test(file)) return [];
  const css = stripComments(source, false);
  const offenders: string[] = [];
  for (const { label, pattern } of BLOCKED_COCKPIT_CSS_SELECTORS) {
    for (const match of css.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
      const line = css.slice(0, match.index).split('\n').length;
      const column = match.index - css.lastIndexOf('\n', match.index);
      offenders.push(`${file}:${line}:${column} plugin-feature-css: cockpit stylesheet must not reference plugin selector \`${label}\` (ADRs 0084 and 0085, hearsay-tools/squawk#5512)`);
    }
  }
  return offenders;
}
