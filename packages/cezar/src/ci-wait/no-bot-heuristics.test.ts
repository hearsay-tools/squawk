/**
 * Structural check SC1 (`.ai/specs/2026-12-09-standing-pr-watch.md` § Structural checks):
 * Core PR waits and `feature:github` PR waits must remain repo-agnostic and bot-agnostic, with
 * zero hardcoded review-bot literals in production source files.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const SELF = relative(ROOT, fileURLToPath(import.meta.url));
const SCANNED_DIRS = [
  'packages/cezar/src/ci-wait',
  'packages/cezar/src/features/github/ci-wait',
] as const;

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const EXCLUDED = /(?:^|\/)(?:__fixtures__|fixtures)(?:\/|$)|\.(?:test|spec|testkit)\.[cm]?[jt]sx?$/;
const FORBIDDEN_BOT_PATTERNS = [
  { name: 'coderabbit', regex: /coderabbit/i },
  { name: 'chatgpt-codex', regex: /chatgpt-codex/i },
  { name: 'copilot', regex: /copilot/i },
  { name: 'macroscope', regex: /macroscope/i },
] as const;

function collectSourceFiles(dir: string): string[] {
  const absolute = join(ROOT, dir);
  return readdirSync(absolute, { recursive: true, encoding: 'utf8' })
    .map(entry => join(dir, entry))
    .filter(entry =>
      entry !== SELF &&
      SOURCE_FILE.test(entry) &&
      !EXCLUDED.test(entry) &&
      statSync(join(ROOT, entry)).isFile(),
    )
    .sort();
}

function findBotLiterals(filePath: string, content: string): string[] {
  const hits: string[] = [];
  content.split('\n').forEach((line, index) => {
    for (const pattern of FORBIDDEN_BOT_PATTERNS) {
      if (pattern.regex.test(line)) {
        hits.push(`${filePath}:${index + 1}: matched "${pattern.name}"`);
      }
    }
  });
  return hits;
}

describe('SC1: zero hardcoded review-bot heuristics in PR wait modules', () => {
  it('scans non-empty production source trees under ci-wait and features/github/ci-wait', () => {
    for (const dir of SCANNED_DIRS) {
      expect(collectSourceFiles(dir).length, dir).toBeGreaterThan(0);
    }
  });

  it('catches forbidden review-bot literals case-insensitively', () => {
    const sample = [
      'const a = "CodeRabbit";',
      'const b = "ChatGPT-Codex";',
      'const c = "Copilot";',
      'const d = "Macroscope";',
    ].join('\n');
    expect(findBotLiterals('synthetic.ts', sample)).toHaveLength(4);
  });

  it('contains zero hardcoded review-bot literals in ci-wait and features/github/ci-wait', () => {
    const violations = SCANNED_DIRS
      .flatMap(collectSourceFiles)
      .flatMap(file => findBotLiterals(file, readFileSync(join(ROOT, file), 'utf8')));
    expect(violations).toEqual([]);
  });
});
