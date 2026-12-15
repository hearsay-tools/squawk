import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { child, children, nameOf, stringOf, type EsNode, type Report, type Visitors } from './ast-rule.ts';
import { literal, offset, propertyName, unwrap } from './ast-syntax.ts';
import { scanSource } from './ast-tree.ts';
import { repoRoot } from './source-rule.ts';

/** Shared AST analysis for self-contained runner and feature folders.
 * - `new URL(spec, import.meta.url)` (and `new globalThis.URL(...)`) whose relative or
 *   root-relative literal, template with static leading prefix, or `+`-concatenated static prefix
 *   resolves outside the file's own plugin folder;
 * - a `join` or `resolve` call (direct, aliased from `node:path*`/`path*`, or member on
 *   `path`/`posix`/`win32`/`path.posix`/`path.win32` or an imported path namespace) whose literal
 *   `'..'` segments climb out of the file's own plugin folder;
 * - a relative static or dynamic import/export/require specifier (`import`, `export … from`,
 *   `import()`, `import('…')` type, `import x = require('…')`, `require('…')`) that leaves the
 *   file's own plugin folder;
 * - an import/export/require of any non-relative specifier other than `node:*` built-ins and
 *   public plugin entries allowed by the caller.
 *
 * Limits: the rule tracks imports of `node:path*`/`path*` aliases within the file, not arbitrary
 * variable values, helper calls, dynamic bases without a static prefix, or destructured path
 * bindings. `new URL(spec, otherBase)` where the base is not `import.meta.url` is out of scope.
 */
const SOURCE_EXT = /\.[cm]?[jt]sx?$/;
const EXCLUDED_FILE = /\.(?:test|testkit|d)\.[cm]?[jt]sx?$/;
const FIXTURES_SEGMENT = /(?:^|\/)__fixtures__\//;
const PATH_MODULES = new Set(['node:path', 'node:path/posix', 'node:path/win32', 'path', 'path/posix', 'path/win32']);
const DEFAULT_PATH_NAMESPACES = new Set(['path', 'posix', 'win32']);
const PATH_JOIN_METHODS = new Set(['join', 'resolve']);
const URL_SCHEME = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const ABSOLUTE_PATH = /^(?:\/|\\|[a-zA-Z]:[/\\])/;
const VALID_KINDS = new Set<FolderEscapeKind>(['url', 'path', 'import', 'package']);

export type FolderEscapeKind = 'url' | 'path' | 'import' | 'package';

/** One folder escape found in a plugin file. */
export interface FolderEscapeFinding {
  kind: FolderEscapeKind;
  target: string;
}

/** Escapes allowed `count` times in `file` for a given `kind` and `target`. */
export interface FolderEscapeException {
  file: string;
  kind: FolderEscapeKind;
  target: string;
  count: number;
}

export function productionSource(file: string, includeTests = false): boolean {
  return SOURCE_EXT.test(file) && (includeTests || (!EXCLUDED_FILE.test(file) && !FIXTURES_SEGMENT.test(file)));
}

/** Directory depth of `file` inside its plugin folder (0 for `<id>/a.ts`, 1 for `<id>/sub/a.ts`). */
function depthInFolder(file: string, folder: string): number {
  return file.slice(folder.length).split('/').length - 1;
}

/** Normalize WHATWG file-URL dot segments (`%2e`, `.%2e`, `%2e.`, `%2e%2e`, case-insensitive). */
export function normalizeUrlSegment(segment: string): string {
  const lower = segment.toLowerCase();
  if (lower === '.' || lower === '%2e') return '.';
  if (lower === '..' || lower === '.%2e' || lower === '%2e.' || lower === '%2e%2e') return '..';
  return segment;
}

/**
 * Resolve a relative segment sequence from `file` inside `folder`. Returns the target label when
 * the segments climb out of `folder` at any step, or `undefined` when they stay inside `folder`.
 */
function escapedRelativeTarget(file: string, folder: string, segments: readonly string[]): string | undefined {
  let depth = depthInFolder(file, folder);
  let escaped = false;
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) escaped = true;
    } else {
      depth += 1;
    }
  }
  if (!escaped) return undefined;
  const dir = posix.dirname(file);
  const resolved = posix.join(dir, ...segments);
  const folderRoot = folder.slice(0, -1);
  if (resolved === folderRoot || resolved.startsWith(folder)) return segments.join('/');
  return resolved;
}

/** Flatten a `+` binary expression left-to-right into operands. */
function flattenPlus(node: EsNode, out: EsNode[]): void {
  const expr = unwrap(node);
  if (!expr) return;
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    const left = child(expr, 'left');
    const right = child(expr, 'right');
    if (left) flattenPlus(left, out);
    if (right) flattenPlus(right, out);
    return;
  }
  out.push(expr);
}

/**
 * Extract a static string, or a template / `+`-concat pattern with a non-empty static leading
 * prefix (substituting `*` for dynamic interpolations).
 */
function staticOrPrefixedText(node: EsNode | undefined): string | undefined {
  const exact = literal(node);
  if (exact !== undefined) return exact;
  const expr = unwrap(node);
  if (!expr) return undefined;
  if (expr.type === 'TemplateLiteral') {
    const quasis = children(expr, 'quasis');
    const parts = quasis.map(q => (q.value as { cooked?: unknown } | undefined)?.cooked);
    if (parts.some(part => typeof part !== 'string') || (parts[0] as string) === '') return undefined;
    return (parts as string[]).join('*');
  }
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    const operands: EsNode[] = [];
    flattenPlus(expr, operands);
    const first = literal(operands[0]);
    if (!first) return undefined;
    return operands.map(op => literal(op) ?? '*').join('');
  }
  return undefined;
}

/** Check whether `node` is `import.meta.url`. */
function isImportMetaUrl(node: EsNode | undefined): boolean {
  const expr = unwrap(node);
  if (expr?.type !== 'MemberExpression') return false;
  const obj = unwrap(child(expr, 'object'));
  if (obj?.type !== 'MetaProperty') return false;
  return nameOf(child(obj, 'meta')) === 'import'
    && nameOf(child(obj, 'property')) === 'meta'
    && propertyName(expr) === 'url';
}

/** Check whether a `NewExpression` constructs `URL` or `globalThis.URL`. */
function isNewUrl(node: EsNode): boolean {
  const callee = unwrap(child(node, 'callee'));
  if (!callee) return false;
  if (callee.type === 'Identifier') return nameOf(callee) === 'URL';
  return callee.type === 'MemberExpression'
    && nameOf(unwrap(child(callee, 'object'))) === 'globalThis'
    && propertyName(callee) === 'URL';
}

/** Resolve a URL string against `file`'s `file:///` base and report if it leaves `folder`. */
function resolvedFileUrlEscape(spec: string, file: string, folder: string, kind: 'url' | 'import'): FolderEscapeFinding | undefined {
  let resolved: URL;
  try {
    resolved = new URL(spec, `file:///${file}`);
  } catch {
    return undefined;
  }
  if (resolved.protocol !== 'file:') return undefined;
  const folderRoot = `/${folder.slice(0, -1)}`;
  const inside = resolved.host === '' && (resolved.pathname === folderRoot || resolved.pathname.startsWith(`/${folder}`));
  if (inside) return undefined;
  const target = resolved.host ? `//${resolved.host}${resolved.pathname}` : resolved.pathname;
  return { kind, target };
}

/** Check a relative or `file:` URL/ESM specifier with WHATWG file-URL normalization. */
function checkRelativeFileUrl(raw: string, file: string, folder: string, kind: 'url' | 'import'): FolderEscapeFinding | undefined {
  // WHATWG URL parser strips leading/trailing C0 controls/spaces and removes ASCII tab/CR/LF.
  const cleaned = raw.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\r\n]/g, '');
  let relativeSpec = cleaned;
  if (URL_SCHEME.test(cleaned)) {
    if (!cleaned.toLowerCase().startsWith('file:')) return undefined;
    relativeSpec = cleaned.slice(5);
  }
  const pathPart = (relativeSpec.split(/[?#]/, 1)[0] ?? '').replaceAll('\\', '/');
  if (pathPart.startsWith('/')) {
    return resolvedFileUrlEscape(cleaned, file, folder, kind) ?? { kind, target: posix.resolve('/', pathPart) };
  }
  const segments = pathPart.split('/').map(normalizeUrlSegment);
  const target = escapedRelativeTarget(file, folder, segments);
  if (target !== undefined) return { kind, target };
  return resolvedFileUrlEscape(cleaned, file, folder, kind);
}

/** Inspect `new URL(spec, import.meta.url)` and return its escape finding if it leaves `folder`. */
function checkNewUrl(node: EsNode, file: string, folder: string): FolderEscapeFinding | undefined {
  if (!isNewUrl(node)) return undefined;
  const args = children(node, 'arguments');
  if (args.length < 2 || !isImportMetaUrl(args[1])) return undefined;
  const raw = staticOrPrefixedText(args[0]);
  return raw === undefined ? undefined : checkRelativeFileUrl(raw, file, folder, 'url');
}

/** Extract the literal specifier of a `TSImportType` node across ESTree field shapes. */
function tsImportTypeSpecifier(node: EsNode): string | undefined {
  const source = child(node, 'source') ?? child(node, 'argument');
  if (!source) return undefined;
  return source.type === 'TSLiteralType' ? stringOf(child(source, 'literal')) : stringOf(source);
}

/** Extract a static or static-prefix specifier from an import/export node. */
function specifierOfImportNode(node: EsNode): string | undefined {
  if (node.type === 'TSImportEqualsDeclaration') {
    const ref = child(node, 'moduleReference');
    return ref?.type === 'TSExternalModuleReference' ? stringOf(child(ref, 'expression')) : undefined;
  }
  if (node.type === 'TSImportType') return tsImportTypeSpecifier(node);
  if (node.type === 'ImportExpression') return staticOrPrefixedText(child(node, 'source'));
  return stringOf(child(node, 'source'));
}

/** Classify an import/export/require specifier into an escape finding, or `undefined` if allowed. */
export function classifyInFolder(
  folder: string | undefined,
  allowed: PackagePolicy,
  file: string,
  specifier: string | undefined,
  mode: 'esm' | 'cjs' = 'esm',
): FolderEscapeFinding | undefined {
  if (!folder || specifier === undefined) return undefined;
  if (specifier.startsWith('.')) {
    if (mode === 'cjs') {
      const target = escapedRelativeTarget(file, folder, specifier.split(/[/\\]+/));
      return target === undefined ? undefined : { kind: 'import', target };
    }
    return checkRelativeFileUrl(specifier, file, folder, 'import');
  }
  return allowed(specifier) ? undefined : { kind: 'package', target: specifier };
}

/** Record imported aliases of `join`, `resolve`, `posix`, `win32`, or a `node:path*` namespace. */
function collectPathImports(node: EsNode, pathFns: Map<string, 'join' | 'resolve'>, pathNamespaces: Set<string>): void {
  if (node.importKind === 'type') return;
  if (node.type === 'TSImportEqualsDeclaration') {
    const source = specifierOfImportNode(node);
    const local = nameOf(child(node, 'id'));
    if (source && PATH_MODULES.has(source) && local) pathNamespaces.add(local);
    return;
  }
  const source = stringOf(child(node, 'source'));
  if (!source || !PATH_MODULES.has(source)) return;
  for (const spec of children(node, 'specifiers')) {
    const local = nameOf(child(spec, 'local'));
    if (!local) continue;
    if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
      pathNamespaces.add(local);
    } else if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
      const imported = propertyName(child(spec, 'imported'));
      if (imported === 'join' || imported === 'resolve') pathFns.set(local, imported);
      else if (imported === 'posix' || imported === 'win32') pathNamespaces.add(local);
    }
  }
}

/** Whether `obj` is `path`, `posix`, `win32`, `path.posix`, `path.win32`, or an imported path namespace. */
function isPathNamespace(obj: EsNode | undefined, pathNamespaces: ReadonlySet<string>): boolean {
  if (!obj) return false;
  if (obj.type === 'Identifier') {
    const name = nameOf(obj);
    return name !== undefined && (DEFAULT_PATH_NAMESPACES.has(name) || pathNamespaces.has(name));
  }
  if (obj.type !== 'MemberExpression') return false;
  const rootName = nameOf(unwrap(child(obj, 'object')));
  const sub = propertyName(obj);
  return rootName !== undefined && (rootName === 'path' || pathNamespaces.has(rootName)) && (sub === 'posix' || sub === 'win32');
}

/** Whether `callee` is a recognized path `join` or `resolve` function or member. */
function pathCallMethod(callee: EsNode | undefined, pathFns: ReadonlyMap<string, 'join' | 'resolve'>, pathNamespaces: ReadonlySet<string>): 'join' | 'resolve' | undefined {
  const expr = unwrap(callee);
  if (!expr) return undefined;
  if (expr.type === 'Identifier') {
    const name = nameOf(expr);
    if (name === 'join' || name === 'resolve') return name;
    return name === undefined ? undefined : pathFns.get(name);
  }
  if (expr.type !== 'MemberExpression') return undefined;
  const method = propertyName(expr);
  if (!method || !PATH_JOIN_METHODS.has(method)) return undefined;
  return isPathNamespace(unwrap(child(expr, 'object')), pathNamespaces) ? (method as 'join' | 'resolve') : undefined;
}

/** Inline literal spreads before deciding whether the first argument is a dynamic base. */
function pathArguments(args: readonly EsNode[]): EsNode[] {
  return args.flatMap(arg => {
    const value = arg.type === 'SpreadElement' ? unwrap(child(arg, 'argument')) : undefined;
    return value?.type === 'ArrayExpression' ? pathArguments(children(value, 'elements')) : [arg];
  });
}

/** Extract path segments from arguments of a `join`/`resolve` call, skipping a non-literal base. */
function pathCallSegments(args: readonly EsNode[], method: 'join' | 'resolve'): string[] | undefined {
  if (args.length === 0) return undefined;
  const firstText = staticOrPrefixedText(args[0]);
  if (firstText !== undefined && ABSOLUTE_PATH.test(firstText)) return undefined;
  const start = firstText === undefined ? 1 : 0;
  const segments: string[] = [];
  for (let i = start; i < args.length; i += 1) {
    const text = staticOrPrefixedText(args[i]);
    if (text === undefined) {
      segments.push('*');
      continue;
    }
    if (method === 'resolve' && ABSOLUTE_PATH.test(text)) return undefined;
    for (const part of text.split(/[/\\]+/)) {
      if (part !== '') segments.push(part);
    }
  }
  return segments.includes('..') ? segments : undefined;
}

/** Inspect a `join`/`resolve` call and return its escape finding if literal `'..'` climbs out. */
function checkPathCall(
  node: EsNode,
  file: string,
  folder: string,
  pathFns: ReadonlyMap<string, 'join' | 'resolve'>,
  pathNamespaces: ReadonlySet<string>,
): FolderEscapeFinding | undefined {
  const method = pathCallMethod(child(node, 'callee'), pathFns, pathNamespaces);
  if (!method) return undefined;
  const segments = pathCallSegments(pathArguments(children(node, 'arguments')), method);
  if (!segments) return undefined;
  const target = escapedRelativeTarget(file, folder, segments);
  return target === undefined ? undefined : { kind: 'path', target };
}

/** Inspect a bare `require('...')` call expression. */
function checkRequireCall(node: EsNode, classify: ImportCheck): FolderEscapeFinding | undefined {
  const callee = unwrap(child(node, 'callee'));
  if (callee?.type !== 'Identifier' || nameOf(callee) !== 'require') return undefined;
  const args = children(node, 'arguments');
  if (args.length !== 1) return undefined;
  return classify(node, staticOrPrefixedText(args[0]), 'cjs');
}

interface CollectedSite {
  node: EsNode;
  kind: FolderEscapeKind;
  target: string;
}

const IMPORT_VISITORS = ['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration', 'ImportExpression', 'TSImportType', 'TSImportEqualsDeclaration'] as const;

/** Visitors that collect every escape site in `file` and pass them in source order to `done`. */
function collectVisitors(file: string, { folder, classify, importsOnly }: FolderScope, done: (sites: readonly CollectedSite[]) => void): Visitors {
  const pathFns = new Map<string, 'join' | 'resolve'>();
  const pathNamespaces = new Set<string>();
  const sites: CollectedSite[] = [];
  const calls: EsNode[] = [];

  const record = (node: EsNode, finding: FolderEscapeFinding | undefined) => {
    if (finding) sites.push({ node, ...finding });
  };

  const inspectImport = (node: EsNode) => {
    if (node.type === 'ImportDeclaration' || node.type === 'TSImportEqualsDeclaration') {
      collectPathImports(node, pathFns, pathNamespaces);
    }
    const mode = node.type === 'TSImportEqualsDeclaration' ? 'cjs' : 'esm';
    record(node, classify(node, specifierOfImportNode(node), mode));
  };

  const visitors: Visitors = Object.fromEntries(IMPORT_VISITORS.map(type => [type, inspectImport]));
  if (!importsOnly) visitors.NewExpression = (node: EsNode) => record(node, checkNewUrl(node, file, folder));
  visitors.CallExpression = (node: EsNode) => calls.push(node);
  visitors['Program:exit'] = () => {
    for (const call of calls) {
      record(call, checkRequireCall(call, classify) ?? (importsOnly ? undefined : checkPathCall(call, file, folder, pathFns, pathNamespaces)));
    }
    sites.sort((a, b) => offset(a.node) - offset(b.node));
    done(sites);
  };
  return visitors;
}

type PackagePolicy = (specifier: string) => boolean;
type ImportCheck = (node: EsNode, specifier: string | undefined, mode: 'esm' | 'cjs') => FolderEscapeFinding | undefined;
export interface FolderScope {
  folder: string;
  classify: ImportCheck;
  importsOnly?: boolean;
}
interface FolderPolicy {
  kind: 'feature' | 'runner';
  dir: string;
  ids(dir: string): readonly string[];
  idOf(file: string): string | undefined;
  applies(file: string): boolean;
  allowed: PackagePolicy;
  scope?(file: string, folder: string, allowed: PackagePolicy): FolderScope;
  noExceptions?(file: string): boolean;
  messageFor(kind: FolderEscapeKind, target: string, folder: string): string;
  mustBeEmpty?(id: string): boolean;
}

/** Each folder has a separate shrink-only list. CI compares the entries as a multiset. */
export function folderCheck(policy: FolderPolicy) {
  const rule = `cez/${policy.kind}-folder-escape`;
  const baselineDir = `packages/cezar/src/lint/${policy.kind}-folder-escape`;
  const baselineFile = (id: string) => `${baselineDir}/${id}.baseline.json`;
  const cache = new Map<string, FolderEscapeException[]>();

  function read(id: string, root = repoRoot): FolderEscapeException[] {
    const rel = baselineFile(id);
    const path = join(root, rel);
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { entries?: unknown };
    if (!Array.isArray(parsed?.entries)) throw new Error(`${rel}: expected { "entries": [...] }`);
    if (parsed.entries.length && policy.mustBeEmpty?.(id)) throw new Error(`${rel}: entries must be empty`);
    return parsed.entries as FolderEscapeException[];
  }

  function cached(id: string) {
    const entries = cache.get(id) ?? read(id);
    cache.set(id, entries);
    return entries;
  }

  function scope(file: string, id: string): FolderScope {
    const folder = `${policy.dir}${id}/`;
    return policy.scope?.(file, folder, policy.allowed) ?? {
      folder, classify: (_, spec, mode) => classifyInFolder(folder, policy.allowed, file, spec, mode),
    };
  }

  function limit(file: string, id: string, exceptions?: readonly FolderEscapeException[]) {
    return overLimit(file, policy.noExceptions?.(file) ? [] : exceptions ?? cached(id));
  }

  function findings(file: string, source: string): FolderEscapeFinding[] {
    const id = policy.idOf(file);
    if (!id || !policy.applies(file)) return [];
    let found: FolderEscapeFinding[] = [];
    scanSource(file, source, () => collectVisitors(file, scope(file, id), sites => {
      found = sites.map(({ kind, target }) => ({ kind, target }));
    }));
    return found;
  }

  function scan(file: string, source: string, exceptions?: readonly FolderEscapeException[]) {
    const id = policy.idOf(file);
    if (!id || !policy.applies(file)) return [];
    return findings(file, source).filter(limit(file, id, exceptions));
  }

  function visitors(report: Report, file: string, exceptions?: readonly FolderEscapeException[]): Visitors {
    const id = policy.idOf(file);
    if (!id) return {};
    const boundary = scope(file, id);
    const exceeds = limit(file, id, exceptions);
    return collectVisitors(file, boundary, sites => {
      for (const site of sites) {
        if (exceeds(site)) report(site.node, policy.messageFor(site.kind, site.target, boundary.folder));
      }
    });
  }

  function validate(root: string, id: string): string[] {
    const rel = baselineFile(id);
    let entries: FolderEscapeException[];
    try {
      entries = read(id, root);
    } catch (error) {
      return [`${rel} ${rule}: invalid baseline file (${error instanceof Error ? error.message : String(error)})`];
    }
    const seen = new Set<string>();
    const files = new Map<string, FolderEscapeFinding[]>();
    function fileFindings(file: string): FolderEscapeFinding[] {
      if (!policy.applies(file) || policy.noExceptions?.(file) || posix.normalize(file) !== file) return [];
      const existing = files.get(file);
      if (existing) return existing;
      const full = join(root, file);
      const found = existsSync(full) ? findings(file, readFileSync(full, 'utf8')) : [];
      files.set(file, found);
      return found;
    }
    return entries.flatMap(entry => {
      const file = typeof entry?.file === 'string' ? entry.file : '';
      const kind = entry?.kind;
      const target = typeof entry?.target === 'string' ? entry.target : '';
      const count = entry?.count;
      const key = `${file}\n${kind}\n${target}`;
      const valid = policy.idOf(file) === id && VALID_KINDS.has(kind) && target.length > 0
        && Number.isInteger(count) && count > 0 && !seen.has(key);
      seen.add(key);
      const actual = fileFindings(file).filter(item => item.kind === kind && item.target === target).length;
      return valid && actual === count ? [] : [
        `${rel} ${rule}: stale or invalid entry ${file} [${String(kind)}] → ${target} (lists ${String(count)}, the file has ${actual}); lower the count or remove the entry`,
      ];
    });
  }

  function stale(root = repoRoot): string[] {
    const dir = join(root, baselineDir);
    if (!existsSync(dir)) return [`${baselineDir} ${rule}: baseline directory is missing`];
    const files = readdirSync(dir).filter(name => name.endsWith('.baseline.json')).sort();
    const source = join(root, policy.dir);
    const ids = existsSync(source) ? policy.ids(source) : [];
    const problems = ids.filter(id => !files.includes(`${id}.baseline.json`)).map(id =>
      `${baselineFile(id)} ${rule}: missing baseline file for bundled ${policy.kind} ${id}`);
    for (const name of files) problems.push(...validate(root, name.slice(0, -'.baseline.json'.length)));
    return problems;
  }

  return { baselineDir, baselineFile, read, findings, scan, visitors, stale };
}

function overLimit(file: string, entries: readonly FolderEscapeException[]) {
  const seen = new Map<string, number>();
  return ({ kind, target }: FolderEscapeFinding) => {
    const key = `${kind}\n${target}`;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    const allowance = entries.find(entry => entry.file === file && entry.kind === kind && entry.target === target);
    return count > (allowance?.count ?? 0);
  };
}
