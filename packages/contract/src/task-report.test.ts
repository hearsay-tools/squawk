// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { describe, expect, it } from 'vitest';
import { RUN_STATUS } from './test-factories.testkit.ts';
import { isReportHref, reportChangesSchema, squawkReportAnswerSchema, storedTaskReportSchema, TASK_REPORT_LIMITS, taskReportSchema } from './task-report.ts';
import { utf8Bytes } from './utf8.ts';

const L = TASK_REPORT_LIMITS;
const TASK = '4c4639ea-305a-429a-8227-f588c7070c48';
const ARTIFACT = '11111111-1111-4111-8111-111111111111';
const full = {
  headline: 'The importer reads every format; the pull request waits for review',
  state: 'All five formats parse.\n\nThe **review** has not started.',
  done: ['Parser for `csv`'],
  next: ['Answer the review'],
  decisions: [{ what: 'Stream the file', why: 'The largest input does not fit in memory' }],
  risks: ['The date format is a guess'],
  evidence: [{ label: 'Benchmark', href: `/p/demo/tasks/${TASK}/files?artifact=${ARTIFACT}` }],
};
const issues = (input: unknown) => {
  const parsed = taskReportSchema.safeParse(input);
  return parsed.success ? [] : parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }));
};
const line = 'x'.repeat(L.line);

describe('taskReportSchema', () => {
  it('accepts a full report and one with a headline alone', () => {
    expect(taskReportSchema.parse(full)).toEqual(full);
    expect(taskReportSchema.parse({ headline: 'Started' })).toEqual({ headline: 'Started' });
  });

  it('trims each field before it checks the limits', () => {
    expect(taskReportSchema.parse({ headline: `  ${'x'.repeat(L.headline)}\n`, done: [' a '] })).toEqual({ headline: 'x'.repeat(L.headline), done: ['a'] });
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['headline', { headline: 'x'.repeat(L.headline) }, { headline: 'x'.repeat(L.headline + 1) }],
    ['stage', { stage: 'build' }, { stage: 'other' }],
    ['state', { state: 'x'.repeat(L.state) }, { state: 'x'.repeat(L.state + 1) }],
    ['done', { done: Array(L.done).fill('a') }, { done: Array(L.done + 1).fill('a') }],
    ['done.0', { done: [line] }, { done: [`${line}x`] }],
    ['next', { next: Array(L.next).fill('a') }, { next: Array(L.next + 1).fill('a') }],
    ['next.0', { next: [line] }, { next: [`${line}x`] }],
    ['decisions', { decisions: Array(L.decisions).fill({ what: 'a', why: 'b' }) }, { decisions: Array(L.decisions + 1).fill({ what: 'a', why: 'b' }) }],
    ['decisions.0.what', { decisions: [{ what: line, why: 'b' }] }, { decisions: [{ what: `${line}x`, why: 'b' }] }],
    ['decisions.0.why', { decisions: [{ what: 'a', why: line }] }, { decisions: [{ what: 'a', why: `${line}x` }] }],
    ['risks', { risks: Array(L.risks).fill('a') }, { risks: Array(L.risks + 1).fill('a') }],
    ['risks.0', { risks: [line] }, { risks: [`${line}x`] }],
    ['evidence', { evidence: Array(L.evidence).fill({ label: 'a', href: 'a' }) }, { evidence: Array(L.evidence + 1).fill({ label: 'a', href: 'a' }) }],
    ['evidence.0.label', { evidence: [{ label: line, href: 'a' }] }, { evidence: [{ label: `${line}x`, href: 'a' }] }],
    ['evidence.0.href', { evidence: [{ label: 'a', href: 'a'.repeat(L.href) }] }, { evidence: [{ label: 'a', href: 'a'.repeat(L.href + 1) }] }],
  ])('holds the limit of %s', (path, atLimit, over) => {
    expect(issues({ headline: 'h', ...atLimit })).toEqual([]);
    expect(issues({ headline: 'h', ...over }).map(issue => issue.path)).toEqual([path]);
  });

  it.each(['\n', '\r', '\u2028', '\u2029'])('refuses the line break %j in a one-line field, and keeps it in the state', (separator) => {
    const broken = `a${separator}b`;
    expect(issues({ headline: broken, done: [broken], decisions: [{ what: 'a', why: broken }], evidence: [{ label: broken, href: 'a' }] }))
      .toEqual(['headline', 'done.0', 'decisions.0.why', 'evidence.0.label'].map(path => ({ path, message: 'Must be one line, with no line break' })));
    expect(issues({ headline: 'h', state: broken })).toEqual([]);
  });

  it('refuses an empty line, a missing headline and an unknown field', () => {
    expect(issues({ headline: '  ' }).map(issue => issue.path)).toEqual(['headline']);
    expect(issues({ headline: 'h', next: [''] }).map(issue => issue.path)).toEqual(['next.0']);
    expect(issues({}).map(issue => issue.path)).toEqual(['headline']);
    expect(issues({ headline: 'h', summary: 'x' })).toHaveLength(1);
  });

  it('limits the whole report in UTF-8 bytes, not characters', () => {
    const items = (text: string) => ({
      headline: 'h', done: Array(L.done).fill(text.repeat(L.line)), next: Array(L.next).fill(text.repeat(L.line)), risks: Array(L.risks).fill(text.repeat(L.line)),
    });
    expect(issues(items('x'))).toEqual([]);
    expect(utf8Bytes(JSON.stringify(items('ż')))).toBeLessThan(L.bytes);
    expect(issues(items('ż'))).toEqual([]);
    expect(issues(items('語'))).toEqual([{ path: '', message: `The whole report must be at most ${L.bytes} bytes of JSON` }]);
  });
});

describe('isReportHref', () => {
  it.each([
    'https://github.com/o/r/pull/12#discussion', 'http://localhost:4321/x', 'HTTPS://example.org',
    `/tasks/${TASK}/files?artifact=${ARTIFACT}`, `/p/demo/tasks/${TASK}/files?artifact=${ARTIFACT}`, `/p/demo/tasks/${TASK}/report/${ARTIFACT}`,
    'docs/waits.md', './docs/waits.md#finishing-a-task', 'src/a b.ts', 'docs/a:b.md',
  ])('accepts %s', href => { expect(isReportHref(href)).toBe(true); });

  it.each([
    '', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'mailto:a@b.c', 'java\nscript:alert(1)',
    'https://', 'https:///x', '//evil.example/x', '/etc/passwd', '/api/v1/runs', `/tasks/${TASK}/files?artifact=../../x`,
    '../secret', 'docs/../../secret', 'docs/..', '..\\secret', '\\\\host\\share', '#only', '?only',
  ])('refuses %j', href => { expect(isReportHref(href)).toBe(false); });
});

describe('storedTaskReportSchema', () => {
  const stored = { ...full, updatedAt: '2026-12-22T10:00:00.000Z', fingerprint: { branchHead: 'a'.repeat(40), pullRequests: [{ number: 12, headSha: 'unknown', state: 'open' }], workers: [{ id: TASK, status: RUN_STATUS.running }] } };

  it('reads a stored report, a fingerprint with nothing readable, and a href that redaction changed', () => {
    expect(storedTaskReportSchema.parse(stored)).toEqual(stored);
    const unread = { branchHead: 'unknown', pullRequests: [{ number: 12, headSha: 'unknown', state: 'unknown' }], workers: 'unknown' };
    expect(storedTaskReportSchema.parse({ ...stored, fingerprint: unread }).fingerprint).toEqual(unread);
    expect(storedTaskReportSchema.parse({ ...stored, evidence: [{ label: 'a', href: '[redacted]:x' }] }).evidence).toEqual([{ label: 'a', href: '[redacted]:x' }]);
  });

  it('refuses a report without its time or its fingerprint', () => {
    expect(storedTaskReportSchema.safeParse(full).success).toBe(false);
  });
});

describe('squawkReportAnswerSchema', () => {
  it.each([
    { ok: true, updatedAt: '2026-12-22T10:00:00.000Z' }, { ok: true, unchanged: true },
    { ok: false, code: 'invalid_report', issues: [{ path: 'headline', message: 'Too long' }] }, { ok: false, code: 'unavailable' },
  ])('accepts %j', answer => { expect(squawkReportAnswerSchema.parse(answer)).toEqual(answer); });

  it('refuses an invalid report that names no issue', () => {
    expect(squawkReportAnswerSchema.safeParse({ ok: false, code: 'invalid_report', issues: [] }).success).toBe(false);
  });
});

describe('reportChangesSchema', () => {
  it('names the changes, and says partial only when a source could not be read', () => {
    for (const answer of [{ changes: [] }, { changes: ['#42 merged'], partial: true }]) expect(reportChangesSchema.parse(answer)).toEqual(answer);
    expect(reportChangesSchema.safeParse({ changes: [], partial: false }).success).toBe(false);
  });
});
