#!/usr/bin/env node
// Fails when a relative link in a tracked Markdown file points at a missing file or a
// missing heading anchor (hearsay-tools/squawk#5067). Usage, from the repository root:
//
//   node .github/scripts/check-markdown-links.cjs
//
// Each file is parsed as CommonMark with GitHub extensions, so links, images and reference
// definitions are read as GitHub reads them. A target with a URL scheme (`https:`, `mailto:`)
// is external and is not read. A target must be a tracked file or a folder that holds one, so
// a file that exists only in this checkout still fails. An anchor on a Markdown target must
// match a heading's GitHub slug or an explicit `id`/`name` in that file.
'use strict';

const { execFileSync } = require('node:child_process');
const { existsSync, lstatSync, readFileSync, readlinkSync } = require('node:fs');
const path = require('node:path');
const { fromMarkdown } = require('mdast-util-from-markdown');
const { gfmFromMarkdown } = require('mdast-util-gfm');
const { toString } = require('mdast-util-to-string');
const { gfm } = require('micromark-extension-gfm');
const { decodeNamedCharacterReference } = require('decode-named-character-reference');
const GithubSlugger = require('github-slugger').default;

const SCHEME = /^[a-z][a-z\d+.-]*:/i;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
// An HTML open tag and its attributes, by CommonMark's open-tag grammar, so a quoted value is never read as an attribute.
const ATTRIBUTE = String.raw`[a-zA-Z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?`;
const OPEN_TAG = new RegExp(String.raw`<[a-zA-Z][a-zA-Z\d-]*((?:\s+${ATTRIBUTE})*)\s*\/?>`, 'g');
const ANY_ATTRIBUTE = /([a-zA-Z_:][\w.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const LINK_TYPES = new Set(['link', 'image', 'definition']);
const SYMLINK_DEPTH = 8;

/** The syntax tree of one Markdown file. */
function parse(text) {
  return fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

/** Every node of a tree in document order. */
function* nodesOf(node) {
  yield node;
  for (const child of node.children ?? []) yield* nodesOf(child);
}

/** An attribute value with its character references (`&amp;`, `&#38;`, `&#x26;`) decoded, as a browser reads it. */
function decodeReferences(value) {
  return value.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z\d]+));/g, (reference, decimal, hex, name) => {
    if (name) return decodeNamedCharacterReference(name) || reference;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : reference;
  });
}

/** HTML with its comments blanked, newlines kept, so offsets still give source lines. */
function withoutComments(html) {
  return html.replace(HTML_COMMENT, comment => comment.replace(/[^\n]/g, ' '));
}

/** Every decoded attribute value of every HTML open tag in a fragment whose name matches `names`, with the tag's offset. */
function* htmlAttributes(html, names) {
  for (const tag of withoutComments(html).matchAll(OPEN_TAG)) {
    for (const [, name, double, single, bare] of tag[1].matchAll(ANY_ATTRIBUTE)) {
      const value = double ?? single ?? bare;
      if (names.test(name) && value) yield { value: decodeReferences(value), offset: tag.index };
    }
  }
}

/** Every anchor a Markdown file defines: heading slugs with GitHub's `-N` duplicate suffix, and explicit ids. */
function anchorsOf(text) {
  const anchors = new Set();
  const slugger = new GithubSlugger();
  for (const node of nodesOf(parse(text))) {
    if (node.type === 'heading') anchors.add(slugger.slug(toString(node, { includeHtml: false })));
    if (node.type === 'html') {
      for (const { value } of htmlAttributes(node.value, /^(?:id|name)$/i)) anchors.add(value.toLowerCase());
    }
  }
  return anchors;
}

/** The link targets of one node with their source lines: a Markdown link, image or definition, or `href`/`src` in raw HTML. */
function* targetsOf(node) {
  if (LINK_TYPES.has(node.type)) yield { line: node.position.start.line, target: node.url };
  if (node.type !== 'html') return;
  for (const { value, offset } of htmlAttributes(node.value, /^(?:href|src)$/i)) {
    yield { line: node.position.start.line + (node.value.slice(0, offset).match(/\n/g)?.length ?? 0), target: value };
  }
}

/** Each relative link target in a Markdown file, with its line number, in document order. */
function linksOf(text) {
  const links = [];
  for (const node of nodesOf(parse(text))) {
    for (const { line, target } of targetsOf(node)) {
      if (target && !SCHEME.test(target) && !target.startsWith('//')) links.push({ line, target });
    }
  }
  return links;
}

function decode(part) {
  try { return decodeURIComponent(part); } catch { return part; }
}

/** The folders that hold a tracked file. */
function foldersOf(tracked) {
  const folders = new Set();
  for (const file of tracked) for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) folders.add(dir);
  return folders;
}

/** Whether a path is a tracked symbolic link in the working tree. */
function trackedLink(root, tracked, relative) {
  try { return tracked.has(relative) && lstatSync(path.join(root, relative)).isSymbolicLink(); } catch { return false; }
}

/**
 * A function that maps a repository-relative path to the tracked file or folder it names, or null.
 * A path through a symbolic link counts only when the link, and each link it points through, is tracked.
 */
function resolverFor(root, tracked) {
  const folders = foldersOf(tracked);
  const resolve = (relative, depth = 0) => {
    if (tracked.has(relative) || folders.has(relative) || relative === '') return relative;
    const parts = relative.split('/');
    for (let size = parts.length - 1; size > 0 && depth < SYMLINK_DEPTH; size -= 1) {
      const link = parts.slice(0, size).join('/');
      if (!trackedLink(root, tracked, link)) continue;
      // One hop at a time, so the next link in a chain must be tracked too.
      const target = readlinkSync(path.join(root, link)).split(path.sep).join('/');
      if (path.posix.isAbsolute(target)) return null;
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(link), target, ...parts.slice(size)));
      return next.startsWith('../') ? null : resolve(next.replace(/\/$/, ''), depth + 1);
    }
    return null;
  };
  return (relative) => {
    try { return resolve(relative); } catch { return null; }
  };
}

/** The repository-relative path, query-free file part and lowercased anchor of a link target in `file`. */
function splitTarget(file, target) {
  const hash = target.indexOf('#');
  const pathPart = decode((hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, ''));
  const anchor = hash < 0 ? '' : decode(target.slice(hash + 1)).toLowerCase();
  const joined = pathPart.startsWith('/') ? pathPart.slice(1) : path.posix.join(path.posix.dirname(file), pathPart);
  const relative = path.posix.normalize(pathPart ? joined : file).replace(/\/$/, '').replace(/^\.$/, '');
  return { relative, anchor };
}

/**
 * Check every link in the given Markdown files. `files` are paths relative to `root`, and
 * `tracked` is the set of tracked file paths. Returns one `{ file, line, target, reason }` per dead link.
 */
function checkLinks(root, files, tracked) {
  const resolve = resolverFor(root, tracked);
  const texts = new Map();
  const read = (file) => {
    if (!texts.has(file)) texts.set(file, readFileSync(path.join(root, file), 'utf8'));
    return texts.get(file);
  };
  const anchorCache = new Map();
  const anchors = (file) => {
    if (!anchorCache.has(file)) anchorCache.set(file, anchorsOf(read(file)));
    return anchorCache.get(file);
  };
  const reasonFor = (file, target) => {
    const { relative, anchor } = splitTarget(file, target);
    if (relative.startsWith('../')) return 'points outside the repository';
    const resolved = resolve(relative);
    if (resolved === null) return 'missing file';
    const anchored = anchor && resolved.endsWith('.md') && tracked.has(resolved);
    return anchored && !anchors(resolved).has(anchor) ? 'missing anchor' : null;
  };
  const dead = [];
  for (const file of files) {
    for (const { line, target } of linksOf(read(file))) {
      const reason = reasonFor(file, target);
      if (reason) dead.push({ file, line, target, reason });
    }
  }
  return dead;
}

function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean);
}

function main(root = process.cwd()) {
  // A tracked file deleted from the working tree but not from the index is gone: links to it are dead.
  const tracked = trackedFiles(root).filter(file => existsSync(path.join(root, file)));
  const files = tracked.filter(file => file.endsWith('.md'));
  const dead = checkLinks(root, files, new Set(tracked));
  for (const { file, line, target, reason } of dead) console.error(`${file}:${line}: ${reason}: ${target}`);
  if (dead.length) {
    console.error(`${dead.length} dead relative Markdown link(s). Link a moved file at its new path, and a deleted one by a permalink to the last commit that held it.`);
    return 1;
  }
  console.log(`Markdown links: ${files.length} tracked file(s), no dead relative link.`);
  return 0;
}

module.exports = { anchorsOf, checkLinks, linksOf };

if (require.main === module) process.exitCode = main();
