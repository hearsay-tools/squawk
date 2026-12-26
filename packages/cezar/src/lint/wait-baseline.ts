import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/** The server and cockpit baseline ratchet, independent of either scanner's rules. */
export interface KeyedSite<Rule extends string> {
  file: string;
  rule: Rule;
  site: string;
}

export interface BaselineEntry<Rule extends string> extends KeyedSite<Rule> {
  count: number;
}

export interface BaselineOptions {
  path: string;
  comment: string;
}

const key = ({ file, rule, site }: KeyedSite<string>): string => JSON.stringify([file, rule, site]);

/** Sites folded to `(file, rule, site) → count`, sorted for a stable file. */
export function tally<Rule extends string>(sites: KeyedSite<Rule>[]): BaselineEntry<Rule>[] {
  const counts = new Map<string, BaselineEntry<Rule>>();
  for (const item of sites) {
    const id = key(item);
    const entry = counts.get(id);
    if (entry) entry.count += 1;
    else counts.set(id, { file: item.file, rule: item.rule, site: item.site, count: 1 });
  }
  return [...counts.values()].sort(
    (a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule) || a.site.localeCompare(b.site),
  );
}

/**
 * `added`: sites the baseline does not cover — a new key, or a known key seen more often than
 * recorded. `stale`: baseline entries the suite no longer has as many of — a fixed site, which
 * the baseline must shrink to match so the ratchet holds at the new level.
 */
export function compareToBaseline<Rule extends string>(
  actual: BaselineEntry<Rule>[],
  baseline: BaselineEntry<Rule>[],
): { added: BaselineEntry<Rule>[]; stale: BaselineEntry<Rule>[] } {
  const recorded = new Map(baseline.map((e) => [key(e), e]));
  const seen = new Map(actual.map((e) => [key(e), e]));
  const added = actual
    .filter((e) => (recorded.get(key(e))?.count ?? 0) < e.count)
    .map((e) => ({ ...e, count: e.count - (recorded.get(key(e))?.count ?? 0) }));
  const stale = baseline.filter((e) => (seen.get(key(e))?.count ?? 0) < e.count);
  return { added, stale };
}

interface BaselineFile<Rule extends string> {
  $comment: string;
  sites: BaselineEntry<Rule>[];
}

export function readBaseline<Rule extends string = string>(path: string): BaselineEntry<Rule>[] {
  if (!existsSync(path)) return [];
  return (JSON.parse(readFileSync(path, 'utf8')) as BaselineFile<Rule>).sites;
}

// Only the oxlint visitors use this index. Keep one version per baseline, never a caller's mutable entries.
const indexes = new Map<string, { text: string; counts: ReadonlyMap<string, number> }>();

function recordedCounts(path: string): ReadonlyMap<string, number> | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8');
  const cached = indexes.get(path);
  if (cached?.text === text) return cached.counts;
  const { sites } = JSON.parse(text) as BaselineFile<string>;
  const counts = new Map(sites.map(entry => [key(entry), entry.count] as const));
  indexes.set(path, { text, counts });
  return counts;
}

/** Oxlint reports every occurrence of an over-limit key. Only the suite runner can judge stale entries. */
export function uncoveredWaitSites<Rule extends string>(sites: KeyedSite<Rule>[], path: string): KeyedSite<Rule>[] {
  // Read even for an empty tally: a malformed baseline must still fail lint.
  const counts = recordedCounts(path);
  if (!sites.length) return [];
  return tally(sites).filter(entry => (counts?.get(key(entry)) ?? 0) < entry.count);
}

/**
 * Shrink the baseline to what the suite has now. Never grows it: a site the baseline does not
 * cover stays a failure, so the only way to land one is to wait on the product's signal or give
 * the bound a reason. A baseline that does not exist yet is written once from `actual`, which is
 * how a new rule lands its first list. A local `npm run lint` runs it when an entry is stale; the
 * first list needs `TEST_WAIT_DISCIPLINE_UPDATE=1` or `UNIT_WAIT_DISCIPLINE_UPDATE=1` (`lint/baseline-mode.ts`).
 */
export function shrinkBaseline<Rule extends string>(actual: BaselineEntry<Rule>[], baseline: BaselineOptions): void {
  if (!existsSync(baseline.path)) {
    writeBaseline(actual, baseline);
    return;
  }
  const seen = new Map(actual.map((e) => [key(e), e]));
  const sites = readBaseline<Rule>(baseline.path)
    .map((e) => ({ ...e, count: Math.min(e.count, seen.get(key(e))?.count ?? 0) }))
    .filter((e) => e.count > 0);
  writeBaseline(sites, baseline);
}

export function writeBaseline<Rule extends string>(sites: BaselineEntry<Rule>[], baseline: BaselineOptions): void {
  const file: BaselineFile<Rule> = { $comment: baseline.comment, sites };
  // `\u` escapes keep the checked-in files ASCII, so two runs on two branches write the same bytes.
  const json = JSON.stringify(file, null, 2).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  writeFileSync(baseline.path, `${json}\n`);
}
