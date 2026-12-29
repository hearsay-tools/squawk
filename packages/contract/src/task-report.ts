import { z } from 'zod';
import { runStatusSchema, taskStageSchema } from './run-status.ts';
import { utf8Bytes } from './utf8.ts';

/**
 * The task report (`.ai/specs/2026-12-22-task-brief.md` §1, §2): where a task stands, as its agent
 * writes it with `squawk_report`. The run record keeps the last accepted report whole.
 */

export const TASK_REPORT_LIMITS = {
  headline: 120, line: 200, state: 800, href: 512,
  done: 8, next: 8, decisions: 6, risks: 5, evidence: 8,
  /** The whole report, JSON-encoded. */
  bytes: 12 * 1024,
} as const;
const L = TASK_REPORT_LIMITS;

const oneLine = /^[^\r\n\u2028\u2029]*$/;
const singleLine = (max: number) => z.string().trim().min(1).max(max).regex(oneLine, 'Must be one line, with no line break');
const line = singleLine(L.line);

const WEB_URL = /^https?:\/\/[^\s/?#]+\S*$/i;
/** `hsq artifact publish` prints the `files?artifact=` form; `report/` is the artifact's own tab. */
const ARTIFACT_LINK = /^(?:\/p\/[^\s/?#]+)?\/tasks\/[0-9a-f-]{36}\/(?:files\?artifact=|report\/)[0-9a-f-]{36}(?:#\S*)?$/i;

/** A path inside the project: no root, scheme, backslash, control character or `..` segment. */
function projectRelativePath(value: string): boolean {
  if (value === '' || value.startsWith('/') || /[\\\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return false;
  const path = value.split(/[?#]/, 1)[0]!;
  const segments = path.split('/');
  return path !== '' && !segments[0]!.includes(':') && !segments.includes('..');
}

export function isReportHref(value: string): boolean {
  return WEB_URL.test(value) || ARTIFACT_LINK.test(value) || projectRelativePath(value);
}

const evidence = <H extends z.ZodType<string>>(href: H) => z.array(z.object({ label: line, href })).max(L.evidence).optional();

const sections = {
  headline: singleLine(L.headline),
  stage: taskStageSchema.describe('Optional: plan the work (plan), make changes (build), check them (verify) or ship them (deliver). Omit to keep the last declaration.').optional(),
  state: z.string().trim().max(L.state).optional(),
  done: z.array(line).max(L.done).optional(),
  next: z.array(line).max(L.next).optional(),
  decisions: z.array(z.object({ what: line, why: line })).max(L.decisions).optional(),
  risks: z.array(line).max(L.risks).optional(),
};

/** `squawk_report` input. */
export const taskReportSchema = z.object({
  ...sections,
  evidence: evidence(z.string().max(L.href).refine(isReportHref, 'Must be an http(s) URL, a cockpit artifact link or a project-relative path')),
}).strict().refine(report => utf8Bytes(JSON.stringify(report)) <= L.bytes, `The whole report must be at most ${L.bytes} bytes of JSON`);
export type TaskReport = z.infer<typeof taskReportSchema>;

/** A source that could not be read when the report was written. */
export const REPORT_FACT_UNKNOWN = 'unknown';
const unknownFact = z.literal(REPORT_FACT_UNKNOWN);
const shaFact = z.union([z.string().regex(/^[a-f0-9]{40,64}$/i), unknownFact]);

/** What Squawk itself saw when the report was written, so a reader can name what changed since. */
export const taskReportFingerprintSchema = z.object({
  /** Head of the task's branch; absent for a task that has no branch. */
  branchHead: shaFact.optional(),
  /** Head and state as Squawk last observed them, without a request to the forge. */
  pullRequests: z.array(z.object({
    number: z.number().int().positive(),
    url: z.string().optional(),
    headSha: shaFact,
    state: z.enum(['open', 'closed', 'merged', REPORT_FACT_UNKNOWN]),
  })),
  workers: z.union([z.array(z.object({ id: z.string(), status: z.union([runStatusSchema, unknownFact]) })), unknownFact]),
});
export type TaskReportFingerprint = z.infer<typeof taskReportFingerprintSchema>;

/** `RunRecord.report`. Redaction can change a stored `href` and the encoded size, so only the
 *  input schema checks those two. */
export const storedTaskReportSchema = z.object({
  ...sections,
  evidence: evidence(z.string().max(L.href)),
  updatedAt: z.iso.datetime(),
  fingerprint: taskReportFingerprintSchema,
});
export type StoredTaskReport = z.infer<typeof storedTaskReportSchema>;

/** `GET /runs/:id/report-changes`: what Squawk saw change since the task's report. */
export const reportChangesSchema = z.object({
  changes: z.array(z.string()),
  /** A fact that the report knew could not be read now, so `changes` may miss some. */
  partial: z.literal(true).optional(),
}).strict();
export type ReportChanges = z.infer<typeof reportChangesSchema>;

export const REPORT_ISSUES_MAX = 32;
export const squawkReportAnswerSchema = z.union([
  z.object({ ok: z.literal(true), updatedAt: z.iso.datetime() }).strict(),
  z.object({ ok: z.literal(true), unchanged: z.literal(true) }).strict(),
  z.object({
    ok: z.literal(false),
    code: z.literal('invalid_report'),
    /** `path` is empty for the report as a whole. */
    issues: z.array(z.object({ path: z.string(), message: z.string() }).strict()).min(1).max(REPORT_ISSUES_MAX),
  }).strict(),
  z.object({ ok: z.literal(false), code: z.literal('unavailable') }).strict(),
]);
export type SquawkReportAnswer = z.infer<typeof squawkReportAnswerSchema>;
