import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BRIEF_BLOCK_LIMIT_BYTES,
  BRIEF_BODY_LIMIT_BYTES,
  SESSION_CONTEXT_LIMIT_BYTES,
  SESSION_CONTEXT_SEPARATOR,
  buildSessionContext,
  formatSessionContextReport,
  loadSessionContextRules,
  type SessionContextInput,
} from './session-context.ts';
import { z } from 'zod';
import { SESSION_CONTEXT_REPORT_STATUSES } from './session-context.ts';

const REPORT_STATUS = z.enum(SESSION_CONTEXT_REPORT_STATUSES).enum;


let root: string;
let project: string;
let worktree: string;
let handoff: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cez-session-context-'));
  project = join(root, 'project');
  worktree = join(root, 'worktree');
  mkdirSync(join(project, '.ai/squawk/runs'), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  handoff = join(project, '.ai/squawk/runs/run-1.handoff.md');
  writeFileSync(handoff, '# Handoff\n\n## Progress log\n\n## Resume notes\nNext: tests.\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function rules(yaml: string): void {
  writeFileSync(join(project, '.ai/squawk/context.yaml'), yaml);
}

function localRules(yaml: string): void {
  writeFileSync(join(project, '.ai/squawk/context.local.yaml'), yaml);
}

function input(overrides: Partial<SessionContextInput> = {}): SessionContextInput {
  return {
    projectRoot: project,
    cwd: worktree,
    role: 'parent',
    handoffPath: handoff,
    variables: {
      task: 'Fix the bug', 'run.id': 'run-1', role: 'parent', 'workflow.name': 'quick-task', 'step.id': 'task',
      'project.root': project, 'worktree.root': worktree, 'handoff.path': handoff,
    },
    ...overrides,
  };
}

function rule(id: string, template: string, target = 'both'): string {
  return `  - id: ${id}\n    on: session_start\n    target: ${target}\n    template: ${JSON.stringify(template)}\n`;
}

const byId = (context: ReturnType<typeof buildSessionContext>, id: string) => context.reports.find((report) => report.id === id);

describe('session context: handoff', () => {
  it('injects the whole handoff with no configuration and reports it', () => {
    const context = buildSessionContext(input());
    expect(context.handoffInjected).toBe(true);
    expect(context.prefix).toBe(
      `<cezar-context id="handoff" source="${handoff}">\n# Handoff\n\n## Progress log\n\n## Resume notes\nNext: tests.\n</cezar-context>${SESSION_CONTEXT_SEPARATOR}`,
    );
    expect(context.reports).toEqual([{ id: 'handoff', status: 'applied', sources: [handoff], bytes: expect.any(Number) }]);
  });

  it('keeps the read fallback when the handoff is missing', () => {
    rmSync(handoff);
    const context = buildSessionContext(input());
    expect(context).toMatchObject({ prefix: '', handoffInjected: false });
    expect(byId(context, 'handoff')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'not found' });
  });

  it('skips an oversized handoff whole and still applies later rules', () => {
    writeFileSync(handoff, 'h'.repeat(SESSION_CONTEXT_LIMIT_BYTES));
    rules(`version: 1\nrules:\n${rule('vision', 'Vision text')}`);
    const context = buildSessionContext(input());
    expect(context.handoffInjected).toBe(false);
    expect(byId(context, 'handoff')).toMatchObject({ status: REPORT_STATUS.skipped });
    expect(context.prefix).toBe(`<cezar-context id="vision">\nVision text\n</cezar-context>${SESSION_CONTEXT_SEPARATOR}`);
  });

  it('skips a handoff that is not valid UTF-8', () => {
    writeFileSync(handoff, Buffer.from([0xff, 0xfe, 0x00]));
    expect(byId(buildSessionContext(input()), 'handoff')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'not valid UTF-8' });
  });
});

describe('session context: the task brief (hearsay-tools/squawk#5701)', () => {
  it('comes before the handoff and the rules, which keep their order', () => {
    rules(`version: 1\nrules:\n${rule('one', 'One')}${rule('two', 'Two')}`);
    const without = buildSessionContext(input());
    const block = '<cezar-context id="brief">\nWhere it stands\n</cezar-context>';
    const context = buildSessionContext(input({ brief: 'Where it stands' }));
    expect(context.prefix).toBe(`${block}\n\n${without.prefix}`);
    expect(context.briefBytes).toBe(Buffer.byteLength(block));
    expect(without.briefBytes).toBeUndefined();
    // The brief has its own event, once the runner sent it.
    expect(context.reports).toEqual(without.reports);
  });

  it('is counted before the rules, so a rule that no longer fits is skipped', () => {
    writeFileSync(join(worktree, 'big.txt'), 'x'.repeat(SESSION_CONTEXT_LIMIT_BYTES - 10_000));
    rules(`version: 1\nrules:\n${rule('big', '{{file:big.txt}}')}${rule('small', 'Small rule')}`);
    expect(byId(buildSessionContext(input()), 'big')?.status).toBe('applied');
    const context = buildSessionContext(input({ brief: 'b'.repeat(BRIEF_BODY_LIMIT_BYTES) }));
    expect(context.briefBytes).toBe(BRIEF_BLOCK_LIMIT_BYTES);
    expect(byId(context, 'big')?.status).toBe(REPORT_STATUS.skipped);
    expect(byId(context, 'small')?.status).toBe('applied');
    expect(Buffer.byteLength(context.prefix)).toBeLessThanOrEqual(SESSION_CONTEXT_LIMIT_BYTES);
  });
});

describe('session context: budget', () => {
  // The whole prefix, labels and separators included, against the cap.
  function fill(bytes: number, char = 'x'): string {
    const handoffBlock = buildSessionContext(input()).prefix.length - SESSION_CONTEXT_SEPARATOR.length;
    const overhead = handoffBlock + '\n\n<cezar-context id="fill">\n\n</cezar-context>'.length + SESSION_CONTEXT_SEPARATOR.length;
    return char.repeat((bytes - overhead) / Buffer.byteLength(char));
  }

  it('applies a block that makes the prefix exactly the limit', () => {
    writeFileSync(join(worktree, 'fill.txt'), fill(SESSION_CONTEXT_LIMIT_BYTES));
    rules(`version: 1\nrules:\n${rule('fill', '{{file:fill.txt}}')}`);
    const context = buildSessionContext(input());
    expect(byId(context, 'fill')?.status).toBe('applied');
    expect(Buffer.byteLength(context.prefix, 'utf8')).toBe(SESSION_CONTEXT_LIMIT_BYTES);
  });

  it('skips a block one byte over the limit, without truncating, and tries later rules', () => {
    writeFileSync(join(worktree, 'fill.txt'), fill(SESSION_CONTEXT_LIMIT_BYTES + 1));
    rules(`version: 1\nrules:\n${rule('fill', '{{file:fill.txt}}')}${rule('small', 'Small rule')}`);
    const context = buildSessionContext(input());
    expect(byId(context, 'fill')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('limit') });
    expect(byId(context, 'small')?.status).toBe('applied');
    expect(context.prefix).not.toContain('xxxx');
  });

  it('stops reading included files once a block cannot fit, so repeats cannot grow it unbounded', () => {
    writeFileSync(join(worktree, 'big.txt'), 'x'.repeat(40_000));
    rules(`version: 1\nrules:\n${rule('repeat', '{{file:big.txt}}'.repeat(20))}${rule('small', 'Small rule')}`);
    const context = buildSessionContext(input());
    const repeat = byId(context, 'repeat')!;
    expect(repeat).toMatchObject({ status: REPORT_STATUS.skipped, reason: `does not fit the ${SESSION_CONTEXT_LIMIT_BYTES}-byte limit` });
    expect(repeat.sources.length).toBeLessThanOrEqual(2);
    expect(byId(context, 'small')?.status).toBe('applied');
  });

  it('counts what the includes render to, not the token text, so many empty includes still fit', () => {
    writeFileSync(join(worktree, 'empty.txt'), '');
    rules(`version: 1\nrules:\n${rule('empties', `ok${'{{file:empty.txt}}'.repeat(4000)}`)}`);
    const context = buildSessionContext(input());
    expect(byId(context, 'empties')?.status).toBe('applied');
    expect(context.prefix).toContain('\nok\n');
  });

  it('does not count trailing newlines that the block drops, so a block that fits still applies', () => {
    writeFileSync(join(worktree, 'pad.txt'), '\n'.repeat(SESSION_CONTEXT_LIMIT_BYTES - 1));
    rules(`version: 1\nrules:\n${rule('padded', 'ok{{file:pad.txt}}')}`);
    expect(byId(buildSessionContext(input()), 'padded')?.status).toBe('applied');
  });

  it('counts UTF-8 bytes, not characters', () => {
    // 4-byte characters: the prefix is within the limit in characters but over it in bytes.
    const fourByte = '😀';
    const handoffBlock = buildSessionContext(input()).prefix.length - SESSION_CONTEXT_SEPARATOR.length;
    const overhead = handoffBlock + '\n\n<cezar-context id="fill">\n\n</cezar-context>'.length + SESSION_CONTEXT_SEPARATOR.length;
    writeFileSync(join(worktree, 'fill.txt'), fourByte.repeat(Math.floor((SESSION_CONTEXT_LIMIT_BYTES - overhead) / 4) + 1));
    rules(`version: 1\nrules:\n${rule('fill', '{{file:fill.txt}}')}`);
    expect(byId(buildSessionContext(input()), 'fill')?.status).toBe('skipped');
    writeFileSync(join(worktree, 'fill.txt'), fourByte.repeat(Math.floor((SESSION_CONTEXT_LIMIT_BYTES - overhead) / 4)));
    expect(byId(buildSessionContext(input()), 'fill')?.status).toBe('applied');
  });

  it('puts the handoff first, then rules in file order', () => {
    rules(`version: 1\nrules:\n${rule('second', 'B')}${rule('first', 'A')}`);
    const prefix = buildSessionContext(input()).prefix;
    expect(prefix.indexOf('id="handoff"')).toBeLessThan(prefix.indexOf('id="second"'));
    expect(prefix.indexOf('id="second"')).toBeLessThan(prefix.indexOf('id="first"'));
  });
});

describe('session context: configuration', () => {
  it('treats a missing file as no rules and no warning', () => {
    expect(loadSessionContextRules(project)).toEqual({ rules: [], reports: [] });
  });

  it.each([
    ['invalid YAML', 'version: 1\nrules: [\n', /invalid YAML/],
    ['an unsupported version', 'version: 2\nrules: []\n', /unsupported version 2/],
    ['a missing version', 'rules: []\n', /unsupported version null/],
    ['a non-list rules key', 'version: 1\nrules: nope\n', /rules must be a list/],
    ['a scalar document', 'just text\n', /expected a mapping/],
  ])('skips every custom rule on %s and keeps the handoff', (_name, yaml, reason) => {
    rules(yaml);
    const context = buildSessionContext(input());
    expect(context.handoffInjected).toBe(true);
    expect(byId(context, 'context.yaml')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringMatching(reason) });
  });

  it('skips a context.yaml that is not readable', () => {
    mkdirSync(join(project, '.ai/squawk/context.yaml'));
    expect(loadSessionContextRules(project).reports).toEqual([
      expect.objectContaining({ id: 'context.yaml', status: REPORT_STATUS.skipped, reason: expect.stringContaining('is a directory') }),
    ]);
  });

  it('skips invalid, unsupported-trigger, reserved and duplicate rules while valid rules still run', () => {
    rules([
      'version: 1',
      'rules:',
      '  - id: no-template',
      '    on: session_start',
      '  - id: first-edit',
      '    on: first_edit',
      '    template: x',
      rule('handoff', 'mine'),
      rule('twice', 'one'),
      rule('twice', 'two'),
      '  - id: bad target',
      '    on: session_start',
      '    target: nobody',
      '    template: x',
      rule('brief', 'my own brief'),
      rule('kept', 'Kept rule'),
    ].join('\n'));
    const context = buildSessionContext(input());
    expect(byId(context, 'no-template')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('template') });
    expect(byId(context, 'first-edit')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('on must be session_start') });
    expect(context.reports.filter((report) => report.id === 'handoff').map((report) => report.status)).toEqual(['applied', 'skipped']);
    expect(byId(context, 'brief')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'id "brief" is reserved for the built-in task brief' });
    expect(context.prefix).not.toContain('my own brief');
    expect(context.reports.filter((report) => report.id === 'twice')).toHaveLength(2);
    expect(context.reports.filter((report) => report.id === 'twice').every((report) => report.reason === 'duplicate id')).toBe(true);
    expect(byId(context, 'rules[5]')).toMatchObject({ status: REPORT_STATUS.skipped });
    expect(byId(context, 'kept')?.status).toBe('applied');
    expect(context.prefix).toContain('Kept rule');
    expect(context.prefix).not.toContain('mine');
  });

  it('renders only rules targeted at the recipient; target defaults to both', () => {
    rules([
      'version: 1',
      'rules:',
      rule('for-parent', 'P', 'parent'),
      rule('for-worker', 'W', 'worker'),
      '  - id: for-all',
      '    on: session_start',
      '    template: A',
    ].join('\n'));
    const parent = buildSessionContext(input());
    const worker = buildSessionContext(input({ role: 'worker' }));
    expect(parent.reports.map((report) => report.id)).toEqual(['handoff', 'for-parent', 'for-all']);
    expect(worker.reports.map((report) => report.id)).toEqual(['handoff', 'for-worker', 'for-all']);
  });
});

describe('session context: templates', () => {
  it('expands every documented variable', () => {
    const names = ['task', 'run.id', 'role', 'workflow.name', 'step.id', 'project.root', 'worktree.root', 'handoff.path'];
    rules(`version: 1\nrules:\n${rule('vars', names.map((name) => `${name}={{ ${name} }}`).join('\n'))}`);
    const prefix = buildSessionContext(input()).prefix;
    expect(prefix).toContain(`task=Fix the bug\nrun.id=run-1\nrole=parent\nworkflow.name=quick-task\nstep.id=task\nproject.root=${project}\nworktree.root=${worktree}\nhandoff.path=${handoff}`);
  });

  it('skips a rule with an unknown or unavailable variable, without guessing', () => {
    rules(`version: 1\nrules:\n${rule('unknown', '{{branch}}')}${rule('absent', '{{step.id}}')}`);
    const context = buildSessionContext(input({ variables: { task: 't' } }));
    expect(byId(context, 'unknown')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'unknown variable {{branch}}' });
    expect(byId(context, 'absent')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'variable {{step.id}} is not available for this launch' });
  });

  it('keeps tokens inside variable values and file contents literal', () => {
    writeFileSync(join(worktree, 'notes.txt'), 'see {{task}} and {{file:secret.txt}}');
    writeFileSync(join(worktree, 'secret.txt'), 'SECRET');
    rules(`version: 1\nrules:\n${rule('literal', '{{task}}|{{file:notes.txt}}')}`);
    const prefix = buildSessionContext(input({ variables: { task: 'run {{run.id}}' } })).prefix;
    expect(prefix).toContain('run {{run.id}}|see {{task}} and {{file:secret.txt}}');
    expect(prefix).not.toContain('SECRET');
  });

  it('reads included files from the recipient worktree, fresh each launch', () => {
    mkdirSync(join(worktree, 'docs'));
    writeFileSync(join(worktree, 'docs/vision.md'), 'Vision v1');
    rules(`version: 1\nrules:\n${rule('vision', 'Project vision:\n{{file:docs/vision.md}}')}`);
    expect(buildSessionContext(input()).prefix).toContain('Project vision:\nVision v1');
    writeFileSync(join(worktree, 'docs/vision.md'), 'Vision v2');
    const context = buildSessionContext(input());
    expect(context.prefix).toContain('Vision v2');
    expect(byId(context, 'vision')).toMatchObject({ status: 'applied', sources: ['docs/vision.md'] });
  });

  it('refuses absolute paths, escaping paths and escaping symlinks', () => {
    writeFileSync(join(root, 'outside.txt'), 'OUTSIDE');
    symlinkSync(join(root, 'outside.txt'), join(worktree, 'link.txt'));
    writeFileSync(join(worktree, 'inside.txt'), 'INSIDE');
    symlinkSync(join(worktree, 'inside.txt'), join(worktree, 'inside-link.txt'));
    rules(`version: 1\nrules:\n${[
      rule('absolute', `{{file:${join(root, 'outside.txt')}}}`),
      rule('dotdot', '{{file:../outside.txt}}'),
      rule('symlink', '{{file:link.txt}}'),
      rule('inner-link', '{{file:inside-link.txt}}'),
    ].join('')}`);
    const context = buildSessionContext(input());
    expect(byId(context, 'absolute')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('absolute paths are not allowed') });
    expect(byId(context, 'dotdot')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('outside the worktree') });
    expect(byId(context, 'symlink')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('outside the worktree') });
    expect(byId(context, 'inner-link')?.status).toBe('applied');
    expect(context.prefix).not.toContain('OUTSIDE');
  });

  it('skips missing and unreadable files with the path in the report', () => {
    writeFileSync(join(worktree, 'locked.txt'), 'locked');
    chmodSync(join(worktree, 'locked.txt'), 0o000);
    rules(`version: 1\nrules:\n${rule('missing', '{{file:nope.md}}')}${rule('locked', '{{file:locked.txt}}')}${rule('dir', '{{file:.}}')}`);
    const context = buildSessionContext(input());
    expect(byId(context, 'missing')).toMatchObject({ status: REPORT_STATUS.skipped, sources: ['nope.md'], reason: 'file nope.md: not found' });
    // Root can read a mode-000 file; the rule then applies, which is still not a crash.
    if (process.getuid?.() !== 0) expect(byId(context, 'locked')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('unreadable') });
    expect(byId(context, 'dir')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('outside the worktree') });
  });
});

// A FIFO would block a synchronous open until a writer appears, stalling the launch path; a
// stalled read would freeze this worker too, so the case runs only where `mkfifo` exists.
describe.skipIf(process.platform === 'win32')('session context: special files', () => {
  it('refuses a FIFO as context.yaml, as an included file and as the handoff, without blocking', () => {
    execFileSync('mkfifo', [join(project, '.ai/squawk/context.yaml')]);
    expect(loadSessionContextRules(project).reports).toEqual([
      expect.objectContaining({ id: 'context.yaml', status: REPORT_STATUS.skipped, reason: 'not a regular file; custom rules skipped' }),
    ]);
    rmSync(join(project, '.ai/squawk/context.yaml'));
    execFileSync('mkfifo', [join(worktree, 'pipe')]);
    rules(`version: 1\nrules:\n${rule('pipe', '{{file:pipe}}')}`);
    rmSync(handoff);
    execFileSync('mkfifo', [handoff]);
    const context = buildSessionContext(input());
    expect(byId(context, 'pipe')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'file pipe: not a regular file' });
    expect(context).toMatchObject({ prefix: '', handoffInjected: false });
    expect(byId(context, 'handoff')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'not a regular file' });
  });
});

describe('session context: report line', () => {
  it('names each block, its size, sources and reason, and never its contents', () => {
    writeFileSync(join(worktree, 'vision.md'), 'TOP-SECRET-VISION');
    rules(`version: 1\nrules:\n${rule('vision', '{{file:vision.md}}')}${rule('gone', '{{file:gone.md}}')}`);
    const line = formatSessionContextReport(buildSessionContext(input()).reports);
    expect(line).toMatch(new RegExp(`^session context: handoff applied \\(\\d+ B, ${handoff.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\); vision applied \\(\\d+ B, vision\\.md\\); gone skipped \\(gone\\.md\\) — file gone\\.md: not found$`));
    expect(line).not.toContain('TOP-SECRET-VISION');
  });
});

describe('session context: shared and local layering', () => {
  it('injects handoff, then shared context.yaml rules, then context.local.yaml rules within the 65,536-byte cap', () => {
    writeFileSync(join(worktree, 'team.md'), 'TEAM-DOC');
    writeFileSync(join(worktree, 'local.md'), 'LOCAL-DOC');
    rules(`version: 1\nrules:\n${rule('team', '{{file:team.md}}')}`);
    localRules(`version: 1\nrules:\n${rule('host', '{{file:local.md}}')}`);
    const context = buildSessionContext(input());
    expect(context.prefix.indexOf('id="handoff"')).toBeLessThan(context.prefix.indexOf('id="team"'));
    expect(context.prefix.indexOf('id="team"')).toBeLessThan(context.prefix.indexOf('id="host"'));
    expect(context.prefix).toContain('TEAM-DOC');
    expect(context.prefix).toContain('LOCAL-DOC');
    expect(byId(context, 'team')).toMatchObject({ status: 'applied', sources: ['team.md'] });
    expect(byId(context, 'host')).toMatchObject({ status: 'applied', sources: ['local.md'] });
  });

  it('replaces a shared rule in place when context.local.yaml reuses its id and reports the override', () => {
    rules(`version: 1\nrules:\n${rule('first', 'SHARED-FIRST')}${rule('second', 'SHARED-SECOND')}`);
    localRules(`version: 1\nrules:\n${rule('local-extra', 'LOCAL-EXTRA')}${rule('first', 'LOCAL-FIRST')}`);
    const context = buildSessionContext(input());
    expect(context.prefix).toContain('LOCAL-FIRST');
    expect(context.prefix).not.toContain('SHARED-FIRST');
    expect(context.prefix.indexOf('id="first"')).toBeLessThan(context.prefix.indexOf('id="second"'));
    expect(context.prefix.indexOf('id="second"')).toBeLessThan(context.prefix.indexOf('id="local-extra"'));
    expect(byId(context, 'first')).toMatchObject({ status: 'applied', reason: 'overrides context.yaml' });
    expect(formatSessionContextReport(context.reports)).toContain('first applied');
    expect(formatSessionContextReport(context.reports)).toContain('— overrides context.yaml');
  });

  it('mutes a shared rule locally with enabled: false without requiring a template', () => {
    rules(`version: 1\nrules:\n${rule('vision', 'SHARED-VISION')}${rule('kept', 'SHARED-KEPT')}`);
    localRules('version: 1\nrules:\n  - id: vision\n    on: session_start\n    enabled: false\n  - id: idle\n    on: session_start\n    enabled: false\n');
    const context = buildSessionContext(input());
    expect(context.prefix).not.toContain('SHARED-VISION');
    expect(context.prefix).toContain('SHARED-KEPT');
    expect(byId(context, 'vision')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'muted by context.local.yaml' });
    expect(byId(context, 'idle')).toMatchObject({ status: REPORT_STATUS.skipped, reason: 'disabled' });
    expect(formatSessionContextReport(context.reports)).toContain('vision skipped — muted by context.local.yaml');
  });

  it('keeps same-file duplicates skipped while letting the other file still run', () => {
    rules(`version: 1\nrules:\n${rule('shared-only', 'SHARED')}${rule('overlap', 'SHARED-OVERLAP')}`);
    localRules(`version: 1\nrules:\n${rule('overlap', 'ONE')}${rule('overlap', 'TWO')}${rule('local-ok', 'LOCAL-OK')}`);
    const context = buildSessionContext(input());
    expect(context.prefix).toContain('SHARED-OVERLAP');
    expect(context.prefix).toContain('LOCAL-OK');
    expect(context.reports.filter((r) => r.id === 'overlap' && r.reason === 'duplicate id')).toHaveLength(2);
    expect(context.reports.filter((r) => r.id === 'overlap' && r.status === 'applied')).toHaveLength(1);
  });

  it('keeps shared rules working when context.local.yaml is malformed and vice versa', () => {
    rules(`version: 1\nrules:\n${rule('team', 'TEAM-OK')}`);
    localRules('version: 99\nrules: []\n');
    const badLocal = buildSessionContext(input());
    expect(byId(badLocal, 'team')?.status).toBe('applied');
    expect(byId(badLocal, 'context.local.yaml')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('unsupported version 99') });

    rules('version: 99\nrules: []\n');
    localRules(`version: 1\nrules:\n${rule('host', 'HOST-OK')}`);
    const badShared = buildSessionContext(input());
    expect(byId(badShared, 'host')?.status).toBe('applied');
    expect(byId(badShared, 'context.yaml')).toMatchObject({ status: REPORT_STATUS.skipped, reason: expect.stringContaining('unsupported version 99') });
  });
});
