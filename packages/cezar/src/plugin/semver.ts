/**
 * A zero-dependency semver parser and `engines.squawk` range matcher (spec
 * 2026-12-21-installable-plugins § 4, ADR 0087 § 3). It covers the npm range forms a plugin
 * declares: exact (`0.19.0`), caret (`^0.19.0`), tilde (`~0.19.0`), comparators (`>=`, `>`,
 * `<=`, `<`, `=`), space-separated AND sets, `||` unions, hyphen ranges (`0.19.0 - 0.20.0`),
 * x-ranges (`0.19.x`, `*`) and prerelease builds: a prerelease host version matches a comparator
 * set by its base `major.minor.patch` unless that set explicitly names a prerelease tag on the
 * same `major.minor.patch` (in which case prerelease tags compare strictly).
 * Install, update and boot use it; it never throws for user input.
 */

/** A strict `MAJOR.MINOR.PATCH[-prerelease][+build]` version. Build metadata does not order. */
export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

const NUMERIC = '0|[1-9]\\d*';
const IDENT = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][a-zA-Z0-9-]*)';
const PRERELEASE = `(?:-(${IDENT}(?:\\.${IDENT})*))?`;
const BUILD = '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const STRICT = new RegExp(`^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})${PRERELEASE}${BUILD}$`);
/** A partial version in a range: `1`, `1.2`, `1.2.x`, `*`, with an optional prerelease. */
const XR = '(?:0|[1-9]\\d*|[xX*])';
const PARTIAL = new RegExp(`^v?(${XR})(?:\\.(${XR})(?:\\.(${XR})${PRERELEASE}${BUILD})?)?$`);

/** Longest accepted range text. npm caps a package.json field near this size too. */
const MAX_RANGE_LENGTH = 256;

function identifiers(text: string | undefined): (string | number)[] {
  if (!text) return [];
  return text.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part));
}

/** Parse a strict semver string, or `undefined` when it is not one. */
export function parseSemVer(text: string): SemVer | undefined {
  if (typeof text !== 'string' || text.length > MAX_RANGE_LENGTH) return undefined;
  const match = STRICT.exec(text.trim());
  if (!match) return undefined;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  return { major, minor, patch, prerelease: identifiers(match[4]) };
}

function compareIdentifier(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePrerelease(a: readonly (string | number)[], b: readonly (string | number)[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (index >= a.length) return -1;
    if (index >= b.length) return 1;
    const order = compareIdentifier(a[index]!, b[index]!);
    if (order !== 0) return order;
  }
  return 0;
}

/** Semver precedence: negative when `a` is lower, zero when equal, positive when higher. */
export function compareSemVer(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePrerelease(a.prerelease, b.prerelease);
}

type Operator = '<' | '<=' | '>' | '>=' | '=';
interface Comparator {
  readonly operator: Operator;
  readonly version: SemVer;
  /** True when the range author wrote a prerelease tag (distinct from synthetic `floor()` upper bounds). */
  readonly explicitPrerelease?: boolean;
}
/** One AND set. An empty set matches every release version. */
type ComparatorSet = readonly Comparator[];

interface Partial {
  readonly major: number | undefined;
  readonly minor: number | undefined;
  readonly patch: number | undefined;
  readonly prerelease: readonly (string | number)[];
}

function wild(part: string | undefined): number | undefined {
  return part === undefined || /^[xX*]$/.test(part) ? undefined : Number(part);
}

function parsePartial(text: string): Partial | undefined {
  const match = PARTIAL.exec(text);
  if (!match) return undefined;
  const major = wild(match[1]);
  const minor = major === undefined ? undefined : wild(match[2]);
  const patch = minor === undefined ? undefined : wild(match[3]);
  for (const part of [major, minor, patch]) if (part !== undefined && !Number.isSafeInteger(part)) return undefined;
  return { major, minor, patch, prerelease: patch === undefined ? [] : identifiers(match[4]) };
}

const version = (major: number, minor: number, patch: number, prerelease: readonly (string | number)[] = []): SemVer =>
  ({ major, minor, patch, prerelease });
/** The lowest version above every `<major>.<minor>.<patch>` release: `x.y.z-0`. */
const floor = (major: number, minor: number, patch: number): SemVer => version(major, minor, patch, [0]);
const all: ComparatorSet = [];

function lowerBound(p: Partial): SemVer {
  return version(p.major ?? 0, p.minor ?? 0, p.patch ?? 0, p.prerelease);
}

function explicit(operator: Operator, p: Partial): Comparator {
  return {
    operator,
    version: lowerBound(p),
    ...(p.prerelease.length > 0 ? { explicitPrerelease: true } : {}),
  };
}

/** `<` the first version past the partial: `1.2` → `<1.3.0-0`, `1` → `<2.0.0-0`. */
function upperExclusive(p: Partial): Comparator | undefined {
  if (p.major === undefined) return undefined;
  if (p.minor === undefined) return { operator: '<', version: floor(p.major + 1, 0, 0) };
  return { operator: '<', version: floor(p.major, p.minor + 1, 0) };
}

function caret(p: Partial): ComparatorSet {
  if (p.major === undefined) return all;
  const low: Comparator = explicit('>=', p);
  if (p.major > 0 || p.minor === undefined) return [low, { operator: '<', version: floor(p.major + 1, 0, 0) }];
  if (p.minor > 0 || p.patch === undefined) return [low, { operator: '<', version: floor(0, p.minor + 1, 0) }];
  return [low, { operator: '<', version: floor(0, 0, p.patch + 1) }];
}

function tilde(p: Partial): ComparatorSet {
  if (p.major === undefined) return all;
  return [explicit('>=', p), upperExclusive(p.minor === undefined ? p : { ...p, patch: undefined })!];
}

function exact(p: Partial): ComparatorSet {
  if (p.major === undefined) return all;
  if (p.patch !== undefined) return [explicit('=', p)];
  return [explicit('>=', p), upperExclusive(p)!];
}

/** Comparator forms over a partial: `>1.2` means `>=1.3.0`, `<=1.2` means `<1.3.0-0`. */
function compare(operator: Operator, p: Partial): ComparatorSet | undefined {
  if (operator === '=') return exact(p);
  if (p.major === undefined) return operator === '<' || operator === '>' ? undefined : all;
  if (p.patch !== undefined) return [explicit(operator, p)];
  const next = upperExclusive(p)!.version;
  if (operator === '>') return [{ operator: '>=', version: version(next.major, next.minor, next.patch) }];
  if (operator === '<=') return [{ operator: '<', version: next }];
  return [explicit(operator, p)];
}

function hyphen(fromText: string, toText: string): ComparatorSet | undefined {
  const from = parsePartial(fromText);
  const to = parsePartial(toText);
  if (!from || !to) return undefined;
  const low: Comparator[] = from.major === undefined ? [] : [explicit('>=', from)];
  if (to.major === undefined) return low;
  if (to.patch !== undefined) return [...low, explicit('<=', to)];
  return [...low, upperExclusive(to)!];
}

const OPERATOR_TERM = /^(\^|~>?|>=|<=|>|<|=)?\s*(.+)$/;

function term(text: string): ComparatorSet | undefined {
  const match = OPERATOR_TERM.exec(text);
  if (!match) return undefined;
  const partial = parsePartial(match[2]!);
  if (!partial) return undefined;
  const operator = match[1];
  if (operator === '^') return caret(partial);
  if (operator === '~' || operator === '~>') return tilde(partial);
  if (operator === undefined) return exact(partial);
  return compare(operator as Operator, partial);
}

/** Join an operator to its version (`>= 1.2.0` → `>=1.2.0`) so a set splits on spaces. */
function tokens(text: string): string[] {
  return text.replace(/(\^|~>?|>=|<=|>|<|=)\s+/g, '$1').split(/\s+/).filter(Boolean);
}

function parseSet(text: string): ComparatorSet | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return all;
  const range = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (range) return hyphen(range[1]!, range[2]!);
  const set: Comparator[] = [];
  for (const token of tokens(trimmed)) {
    const parsed = term(token);
    if (!parsed) return undefined;
    set.push(...parsed);
  }
  return set;
}

/** A parsed `engines.squawk` range: one or more AND sets joined by `||`. */
export interface SemVerRange {
  readonly text: string;
  readonly sets: readonly ComparatorSet[];
}

/**
 * Parse an npm-style range, or `undefined` when it is not a non-empty string or does not parse.
 * An empty or whitespace-only range is refused: `engines.squawk` must name the versions a plugin
 * supports.
 */
export function parseSemVerRange(text: unknown): SemVerRange | undefined {
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_RANGE_LENGTH) return undefined;
  const sets: ComparatorSet[] = [];
  for (const part of text.split('||')) {
    const set = parseSet(part);
    if (!set) return undefined;
    sets.push(set);
  }
  return { text, sets };
}

function test(comparator: Comparator, candidate: SemVer): boolean {
  const order = compareSemVer(candidate, comparator.version);
  switch (comparator.operator) {
    case '<': return order < 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '>=': return order >= 0;
    case '=': return order === 0;
  }
}

/** Whether `set` explicitly specifies a prerelease tag on `candidate`'s `major.minor.patch`. */
function hasExplicitPrereleaseOnTuple(set: ComparatorSet, candidate: SemVer): boolean {
  return set.some(comparator => comparator.explicitPrerelease === true
    && comparator.version.major === candidate.major
    && comparator.version.minor === candidate.minor
    && comparator.version.patch === candidate.patch);
}

/**
 * Match a comparator set against `candidate`. For a prerelease host version (such as a nightly or
 * PR snapshot), compare its base `major.minor.patch` unless `set` explicitly names a prerelease on
 * that tuple — in which case prerelease identifiers compare strictly.
 */
function satisfiesSet(set: ComparatorSet, candidate: SemVer): boolean {
  const effective = candidate.prerelease.length > 0 && !hasExplicitPrereleaseOnTuple(set, candidate)
    ? version(candidate.major, candidate.minor, candidate.patch)
    : candidate;
  return set.every(comparator => test(comparator, effective));
}

function isParsed<T>(value: unknown, key: string): value is T {
  return typeof value === 'object' && value !== null && key in value;
}

/** Whether `candidate` satisfies `range`. A version or range that does not parse never matches. */
export function satisfiesRange(candidate: string | SemVer, range: string | SemVerRange): boolean {
  // Callers pass untrusted JSON values: anything that is not a parsed object goes through the parser.
  const parsedVersion = isParsed<SemVer>(candidate, 'prerelease') ? candidate : parseSemVer(candidate as string);
  const parsedRange = isParsed<SemVerRange>(range, 'sets') ? range : parseSemVerRange(range);
  if (!parsedVersion || !parsedRange) return false;
  return parsedRange.sets.some(set => satisfiesSet(set, parsedVersion));
}
