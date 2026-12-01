#!/usr/bin/env node
// Move members behind a new segment, as one command, and list every site a type check cannot see:
//
//   node scripts/move-member.mjs <member…> --to <segment> [--receiver <expr>]… [--write]
//   node scripts/move-member.mjs writeRefusal adoptFamily --to claims --receiver store --receiver this.store --write
//
// TypeScript 7 has no JavaScript compiler API, so the script parses with `@babel/parser` and has
// no types. It rewrites `<receiver>.<member>` to `<receiver>.<segment>.<member>` only where the
// receiver's source text, without whitespace and with any parentheses, equals a `--receiver`
// value. An optional site keeps its guard on the segment (`store.claims?.m?.()`), and the first
// argument of `.bind`, `.call` or `.apply` moves with the member when it is the receiver. Every
// other site is listed with its file, line, kind and the reason it was left: another receiver
// (the typecheck judges it), a `.bind`, `.call` or `.apply` whose first argument is not the
// receiver, an object or class key (a fake or stub), a string or template literal (a
// child-process script, a `Pick<…, 'member'>`), and a file that does not parse. A site in a
// `.js`, `.mjs` or `.cjs` file is marked untyped: `tsc` never checks it. Without `--write`
// nothing changes. A site that already reads `<receiver>.<segment>.<member>`
// is skipped, so a second run rewrites nothing.
//
// It reads every tracked and untracked, not ignored, file of the checkout, as scripts/readers.mjs does.
import { parse } from '@babel/parser';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { groupByTree } from './readers.mjs';

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const UNTYPED = /\.[cm]?js$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const USAGE = 'Usage: node scripts/move-member.mjs <member…> --to <segment> [--receiver <expr>]… [--write]';

const REASONS = {
  receiver: 'another receiver: the typecheck decides it',
  this: 'this mismatch: the first argument of .bind, .call or .apply is not the receiver',
  key: 'object or class key: a fake, stub or destructuring may need the member under the segment',
  string: 'string literal: a key name, a Pick<…> or a script in a string',
  template: 'template literal: a script or code built in a string',
  parse: 'the file does not parse: check it by hand',
};

function optionValue(argv, index, name) {
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) throw new Error(`${name} needs a value`);
  return value;
}

export function parseArgs(argv) {
  const members = [];
  const receivers = [];
  let segment;
  let write = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--to') segment = optionValue(argv, index++, '--to');
    else if (arg === '--receiver') receivers.push(optionValue(argv, index++, '--receiver').replace(/\s+/g, ''));
    else if (arg === '--write') write = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else members.push(arg);
  }
  if (!members.length || segment === undefined) throw new Error(USAGE);
  for (const name of [...members, segment]) if (!IDENTIFIER.test(name)) throw new Error(`Not an identifier: ${name}`);
  return { members, segment, receivers, write };
}

function plugins(file) {
  if (file.endsWith('.tsx')) return ['typescript', 'jsx'];
  if (/\.[cm]?ts$/.test(file)) return ['typescript'];
  return file.endsWith('.jsx') ? ['jsx'] : [];
}

function sourceFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z', '-c', '-o', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return [...new Set(output.split('\0'))].filter(file => SOURCE.test(file)).sort();
}

/** Every node with its parent, depth first, in source order. */
function walk(node, visit, parent = undefined) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, parent);
    return;
  }
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const [key, child] of Object.entries(node)) {
    if (key !== 'loc' && child && typeof child === 'object') walk(child, visit, node);
  }
}

const isMember = node => node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';
const isCall = node => node?.type === 'CallExpression' || node?.type === 'OptionalCallExpression';
const isKeyed = node => /^(?:Object(?:Property|Method)|Class(?:Property|Method|PrivateProperty|AccessorProperty)|TSPropertySignature|TSMethodSignature)$/.test(node?.type ?? '');

const THIS_METHODS = new Set(['bind', 'call', 'apply']);

/** The name of a member's property: an identifier, or a string literal in brackets. */
const propertyName = member => (member.computed ? member.property?.type === 'StringLiteral' && member.property.value : member.property?.name);

/** Wrappers that leave the value and its `this` as they are: parentheses and TypeScript's `x!`,
 *  `x as T`, `x satisfies T`, `<T>x` and `x<T>`. */
const TRANSPARENT = new Set(['ParenthesizedExpression', 'TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSInstantiationExpression']);

/** The node's parent past any transparent wrapper, and the outermost wrapper below it. */
function outer(node, parents) {
  let inner = node;
  let parent = parents.get(node);
  while (TRANSPARENT.has(parent?.type)) [inner, parent] = [parent, parents.get(parent)];
  return { inner, parent };
}

/** `<node>.bind(...)`, `.call(...)` or `.apply(...)`: the call that sets `this`, through wrappers. */
function thisCall(node, parents) {
  const member = outer(node, parents);
  if (!isMember(member.parent) || member.parent.object !== member.inner || !THIS_METHODS.has(propertyName(member.parent))) return undefined;
  const call = outer(member.parent, parents);
  return isCall(call.parent) && call.parent.callee === call.inner ? { member: member.parent, call: call.parent } : undefined;
}

function memberKind(node, parents) {
  const explicit = thisCall(node, parents);
  if (explicit) return `.${propertyName(explicit.member)}`;
  const { inner, parent } = outer(node, parents);
  if (isCall(parent) && parent.callee === inner) return node.optional || parent.optional ? 'optional' : 'call';
  // An optional link right after the member (`store.m?.name`) guards against a missing member, so
  // the site keeps that guard on the new segment.
  const guardedRead = isMember(parent) && parent.object === inner && parent.optional;
  return node.optional || guardedRead ? 'optional' : 'reference';
}

/** The edit that puts the segment after the receiver. A guarded site keeps its absence guard on
 *  the segment: `store.m?.()` reads `store.claims?.m?.()`, so a store without it still answers
 *  undefined. */
function segmentEdit(node, segment, guarded) {
  const insert = node.optional ? `?.${segment}` : `.${segment}`;
  return guarded ? { at: node.object.end, end: node.property.start, text: `${insert}?.` } : { at: node.object.end, text: insert };
}

/** A `.bind`, `.call` or `.apply` site: its `this` argument moves with the member, or the site is
 *  reported when that argument is not the receiver. */
function thisSite(node, parents, site, segment) {
  const { member, call } = thisCall(node, parents);
  const [argument] = call.arguments;
  const self = argument && argument.type !== 'SpreadElement' ? site.source.slice(argument.start, argument.end).replace(/\s+/g, '') : undefined;
  const { source: _source, ...rest } = site;
  if (self !== site.receiver) return { ...rest, reason: 'this' };
  const guarded = Boolean(node.optional || member.optional || call.optional);
  return { ...rest, edits: [segmentEdit(node, segment, guarded), { at: argument.end, text: `.${segment}` }] };
}

function memberSite(node, parents, context) {
  const { source, segment, receivers } = context;
  if (isMember(node.object) && !node.object.computed && node.object.property?.name === segment) return undefined;
  const receiver = source.slice(node.object.start, node.object.end).replace(/\s+/g, '');
  const kind = memberKind(node, parents);
  const site = { kind, start: node.start, receiver };
  if (!receivers.includes(receiver)) return { ...site, reason: 'receiver' };
  if (kind.startsWith('.')) return thisSite(node, parents, { ...site, source }, segment);
  return { ...site, edits: [segmentEdit(node, segment, kind === 'optional')] };
}

function textSite(node, kind, context) {
  const text = kind === 'template' ? node.value.raw : node.value;
  return context.pattern.test(text) ? { kind, start: node.start, reason: kind } : undefined;
}

function siteOf(node, parents, context) {
  if (isMember(node) && !node.computed && context.members.has(node.property?.name)) return memberSite(node, parents, context);
  if (isKeyed(node) && !node.computed && context.members.has(node.key?.name)) return { kind: 'key', start: node.key.start, reason: 'key' };
  if (node.type === 'StringLiteral') return textSite(node, 'string', context);
  if (node.type === 'TemplateElement') return textSite(node, 'template', context);
  return undefined;
}

/** A member name as a whole word: `$` is an identifier character, so names are escaped. */
function memberPattern(members) {
  const names = members.map(name => name.replace(/[$]/g, '\\$')).join('|');
  return new RegExp(`(?<![\\w$])(?:${names})(?![\\w$])`);
}

function lineAndColumn(source, offset) {
  const before = source.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - before.lastIndexOf('\n') };
}

/** Each site of the members in one file, and the file's text after the rewrites. */
export function scanSource(file, source, { members, segment, receivers }) {
  const context = { source, segment, receivers, members: new Set(members), pattern: memberPattern(members) };
  let ast;
  try {
    ast = parse(source, { sourceType: 'unambiguous', plugins: plugins(file), createParenthesizedExpressions: true });
  } catch {
    return { sites: [{ file, kind: 'file', line: 1, column: 1, untyped: UNTYPED.test(file), rewrite: false, reason: 'parse' }], output: source };
  }
  const parents = new Map();
  const sites = [];
  walk(ast.program, (node, parent) => {
    parents.set(node, parent);
    const site = siteOf(node, parents, context);
    if (site) sites.push({ ...site, file, untyped: UNTYPED.test(file), ...lineAndColumn(source, site.start) });
  });
  const edits = sites.flatMap(site => site.edits ?? []).sort((left, right) => right.at - left.at);
  let output = source;
  for (const edit of edits) output = output.slice(0, edit.at) + edit.text + output.slice(edit.end ?? edit.at);
  return { sites: sites.map(({ start: _start, edits: siteEdits, ...site }) => ({ ...site, rewrite: Boolean(siteEdits) })), output };
}

/** Every site in the checkout at root; with write, the rewritten files are saved. */
export function moveMember(root, options) {
  const pattern = memberPattern(options.members);
  const sites = [];
  const changed = [];
  for (const file of sourceFiles(root)) {
    const path = join(root, file);
    // A tracked file deleted from the worktree has no text left to move.
    if (!existsSync(path)) continue;
    const source = readFileSync(path, 'utf8');
    if (!pattern.test(source)) continue;
    const result = scanSource(file, source, options);
    sites.push(...result.sites);
    if (result.output === source) continue;
    changed.push(file);
    if (options.write) writeFileSync(path, result.output);
  }
  return { sites, changed };
}

function siteLine(site, write) {
  const action = site.rewrite ? (write ? 'rewritten' : 'would rewrite') : `check: ${REASONS[site.reason]}`;
  const receiver = site.receiver === undefined ? '' : ` ${site.receiver}`;
  return `  ${site.file}:${site.line}:${site.column} ${site.kind}${site.untyped ? ' untyped' : ''}${receiver} - ${action}`;
}

export function formatReport({ sites, changed }, { members, segment, write }) {
  const rewrites = sites.filter(site => site.rewrite).length;
  const lines = [`## ${members.join(', ')} -> .${segment}: ${sites.length} sites, ${rewrites} ${write ? 'rewritten' : 'to rewrite'} in ${changed.length} files, ${sites.length - rewrites} to check`];
  for (const [tree, hits] of groupByTree(sites)) {
    if (!hits.length) continue;
    lines.push(`${tree}: ${hits.length}`, ...hits.map(site => siteLine(site, write)));
  }
  if (!write && rewrites) lines.push('', 'Nothing changed: add --write to rewrite.');
  lines.push('', 'Then run npm run typecheck for typed receivers under other names, and run this again without --write.');
  return lines.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  process.stdout.write(`${formatReport(moveMember(root, options), options)}\n`);
}
