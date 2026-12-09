#!/usr/bin/env node
// Fails when a relative link in a tracked Markdown file points at a missing file or a
// missing heading anchor (hearsay-tools/squawk#5067). Usage, from the repository root:
//
//   node .github/scripts/check-markdown-links.cjs
//
// It reads inline links, images and reference definitions outside code fences, code
// spans and HTML comments. A target with a URL scheme (`https:`, `mailto:`) is external
// and is not read. A target must be a tracked file or a folder that holds one, so a file
// that exists only in this checkout still fails. An anchor on a Markdown target must
// match a heading's GitHub slug or an explicit `id`/`name` in that file.
'use strict';

const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, realpathSync } = require('node:fs');
const path = require('node:path');

// A fence may sit in a blockquote or a list item, on the marker's line too.
const QUOTE_MARK = /^ {0,3}> ?/;
const FENCE = /^( *)((?:[-*+]|\d+[.)]) +)?(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ *(`{3,}|~{3,}) *$/;
// Code text in a heading keeps its underscores, which GitHub's slug keeps too.
const CODE_UNDERSCORE = '\u0001';
const SCHEME = /^[a-z][a-z\d+.-]*:/i;
const INLINE = /\]\(\s*(<[^>\n]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
// A footnote definition (`[^1]: text`) holds prose, not a target.
const DEFINITION = /^ {0,3}\[(?!\^)[^\]\n]+\]:\s*(<[^>\n]*>|\S+)/;
// A heading may sit in a blockquote or a list item; GitHub gives it an anchor there too.
const ATX = /^\s*(?:>\s?)*(?:(?:[-*+]|\d+[.)])\s+)?#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const HTML_ID = /<[a-z][^>]*?\s(?:id|name)=["']([^"']+)["']/gi;

/**
 * Drop HTML comments from one line, and drop code spans or, with `keepCode`, keep their text;
 * `state.comment` carries an open comment to the next line.
 */
function prose(line, state, keepCode) {
  let out = '';
  let at = 0;
  while (at < line.length) {
    if (state.comment) {
      const close = line.indexOf('-->', at);
      if (close < 0) return out;
      at = close + 3;
      state.comment = false;
      continue;
    }
    const rest = line.slice(at);
    const tick = /^`+/.exec(rest);
    if (tick) {
      const close = new RegExp(`(?<!\`)\`{${tick[0].length}}(?!\`)`, 'g');
      close.lastIndex = tick[0].length;
      const end = close.exec(rest);
      if (end) {
        // GitHub drops `<` and `>` from code text in a slug and keeps its `_`.
        if (keepCode) out += rest.slice(tick[0].length, end.index).replace(/[<>]/g, '').replace(/_/g, CODE_UNDERSCORE);
        at += end.index + tick[0].length;
        continue;
      }
      out += tick[0];
      at += tick[0].length;
      continue;
    }
    if (rest.startsWith('<!--')) { state.comment = true; at += 4; continue; }
    out += line[at];
    at += 1;
  }
  return out;
}

/** A line's blockquote depth and the text after its `>` markers. */
function container(line) {
  let rest = line;
  let depth = 0;
  for (let mark = QUOTE_MARK.exec(rest); mark; mark = QUOTE_MARK.exec(rest)) {
    depth += 1;
    rest = rest.slice(mark[0].length);
  }
  return { depth, rest };
}

/**
 * Whether a line keeps an open fence open (`true`), closes it (`'close'`), or ends it with its
 * container (`false`): a shallower blockquote, or a non-blank line indented less than the list item's content.
 */
function insideFence(fence, line) {
  const { depth, rest } = container(line);
  if (depth < fence.depth) return false;
  if (depth > fence.depth) return true;
  if (rest.trim() && rest.length - rest.trimStart().length < fence.indent) return false;
  const close = FENCE_CLOSE.exec(rest);
  return close && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length ? 'close' : true;
}

/** The fence a line opens, or null. */
function fenceOf(line) {
  const { depth, rest } = container(line);
  const open = FENCE.exec(rest);
  return open ? { depth, mark: open[3], indent: open[1].length + (open[2]?.length ?? 0) } : null;
}

/** The lines of a Markdown file outside fences, comments removed, and their 1-based numbers. */
function proseLines(text, keepCode = false) {
  const lines = [];
  const state = { comment: false };
  let fence = null;
  text.split(/\r?\n/).forEach((line, index) => {
    if (fence) {
      const inside = insideFence(fence, line);
      if (inside) { if (inside === 'close') fence = null; return; }
      fence = null;
    }
    fence = state.comment ? null : fenceOf(line);
    if (!fence) lines.push({ number: index + 1, text: prose(line, state, keepCode) });
  });
  return lines;
}

/** GitHub's heading slug: lowercase rendered text, punctuation and symbols (emoji too) dropped, spaces to hyphens. */
function slug(heading) {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*]/g, '')
    // `_emphasis_` markers render as nothing; `snake_case` keeps its underscore.
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replaceAll(CODE_UNDERSCORE, '_');
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}

/** Every anchor a Markdown file defines: heading slugs with GitHub's `-N` duplicate suffix, and explicit ids. */
function anchorsOf(text) {
  const anchors = new Set();
  const seen = new Map();
  const add = (heading) => {
    const base = slug(heading);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count ? `${base}-${count}` : base);
  };
  const lines = proseLines(text, true);
  lines.forEach(({ number, text: line }, index) => {
    for (const match of line.matchAll(HTML_ID)) anchors.add(match[1].toLowerCase());
    const atx = ATX.exec(line);
    if (atx) { add(atx[1]); return; }
    const previous = lines[index - 1];
    if (SETEXT.test(line) && previous && previous.number === number - 1 && previous.text.trim() && !ATX.test(previous.text)) add(previous.text.trim());
  });
  return anchors;
}

/** Each relative link target in a Markdown file, with its line number. */
function linksOf(text) {
  const links = [];
  for (const { number, text: line } of proseLines(text)) {
    const definition = DEFINITION.exec(line);
    const targets = definition ? [definition[1]] : [...line.matchAll(INLINE)].map(match => match[1]);
    for (const raw of targets) {
      const target = raw.replace(/^<|>$/g, '');
      if (target && !SCHEME.test(target) && !target.startsWith('//')) links.push({ line: number, target });
    }
  }
  return links;
}

function decode(part) {
  try { return decodeURIComponent(part); } catch { return part; }
}

/**
 * Check every link in the given Markdown files. `files` are paths relative to `root`, and
 * `tracked` is the set of tracked file paths. Returns one `{ file, line, target, reason }` per dead link.
 */
function checkLinks(root, files, tracked) {
  const folders = new Set();
  for (const file of tracked) for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) folders.add(dir);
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
  // A path through a tracked symbolic link (`.claude/skills/<name>`) resolves to its tracked target.
  const resolve = (relative) => {
    if (tracked.has(relative) || folders.has(relative) || relative === '') return relative;
    try {
      const real = path.relative(realpathSync(root), realpathSync(path.join(root, relative))).split(path.sep).join('/');
      return tracked.has(real) || folders.has(real) ? real : null;
    } catch {
      return null;
    }
  };
  const dead = [];
  for (const file of files) {
    for (const { line, target } of linksOf(read(file))) {
      const hash = target.indexOf('#');
      const pathPart = decode((hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, ''));
      const anchor = hash < 0 ? '' : decode(target.slice(hash + 1)).toLowerCase();
      const joined = pathPart.startsWith('/') ? pathPart.slice(1) : path.posix.join(path.posix.dirname(file), pathPart);
      const relative = path.posix.normalize(pathPart ? joined : file).replace(/\/$/, '').replace(/^\.$/, '');
      if (relative.startsWith('../')) { dead.push({ file, line, target, reason: 'points outside the repository' }); continue; }
      const resolved = resolve(relative);
      if (resolved === null) { dead.push({ file, line, target, reason: 'missing file' }); continue; }
      if (anchor && resolved.endsWith('.md') && tracked.has(resolved) && !anchors(resolved).has(anchor)) {
        dead.push({ file, line, target, reason: 'missing anchor' });
      }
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

module.exports = { anchorsOf, checkLinks, linksOf, slug };

if (require.main === module) process.exitCode = main();
