// real-clock: static ISO times are compared only with each other, never with the current time
import { describe, expect, it } from 'vitest';
import { cardOpenPhaseSchema, type SupervisorCardSummary } from './cards.ts';
import {
  changeProjectSignal, needsYouSince, projectSignal, projectSignalSchema, projectSignalsEqual,
  type ProjectSignalRunInput,
} from './project-signal.ts';
import { RUN_STATUS } from './test-factories.testkit.ts';
import { WAIT_KIND } from './wait-factories.testkit.ts';

const at = (hour: number) => `2026-12-20T0${hour}:00:00.000Z`;

function run(over: Partial<ProjectSignalRunInput>): ProjectSignalRunInput {
  return { status: RUN_STATUS.running, archived: false, ...over };
}

function card(over: Partial<SupervisorCardSummary>): SupervisorCardSummary {
  return { id: 'c', kind: 'manual', title: 'c', authority: 'supervisor', blocking: false, notify: 'while-open', phase: cardOpenPhaseSchema.enum.open, ...over };
}

const permission = (permissionSince?: string) => run({ status: RUN_STATUS.waiting, hasPendingPermission: true, permissionSince });
const reply = (replySince?: string) => run({ status: RUN_STATUS.waiting, replySince });
const failed = (finishedAt: string, seenAt?: string) => run({ status: RUN_STATUS.failed, finishedAt, seenAt });

describe('needsYouSince', () => {
  const asked = { status: RUN_STATUS.waiting, waitingOn: { kind: WAIT_KIND.human, shown: true }, humanWaitSince: at(3) } as const;
  it.each([
    ['a permission', permission(at(2)), at(2)],
    ['a permission over an older question', { ...permission(at(4)), ...asked }, at(4)],
    ['a permission with no recorded start', permission(), undefined],
    ['a question', run(asked), at(3)],
    ['a question over an optional card', run({ ...asked, openCards: [card({ createdAt: at(1) })] }), at(3)],
    ['a plain reply', reply(at(5)), at(5)],
    ['a plain reply over an older optional card', { ...reply(at(5)), openCards: [card({ createdAt: at(1) })] }, at(5)],
    ['a blocking card over a plain reply', { ...reply(at(1)), openCards: [card({ blocking: true, createdAt: at(2) })] }, at(2)],
    ['a plain reply with no recorded start', reply(), undefined],
    ['the oldest blocking card', run({ openCards: [card({ createdAt: at(1) }), card({ blocking: true, createdAt: at(5) }), card({ blocking: true, createdAt: at(4) })] }), at(4)],
    ['a review', run({ status: RUN_STATUS.review, finishedAt: at(6) }), at(6)],
    ['a review with an optional card', run({ status: RUN_STATUS.review, finishedAt: at(6), openCards: [card({ createdAt: at(1) })] }), at(6)],
    ['an operator card over an older optional one', run({ openCards: [card({ createdAt: at(1) }), card({ authority: 'operator', createdAt: at(2) })] }), at(2)],
    ['an optional card', run({ status: RUN_STATUS.done, finishedAt: at(1), openCards: [card({ createdAt: at(2) })] }), at(2)],
    ['a card with no time', run({ openCards: [card({})] }), undefined],
  ])('dates %s', (_name, input, expected) => {
    expect(needsYouSince(input)).toBe(expected);
  });
});

describe('projectSignal times', () => {
  it('names the longest wait and the oldest unread failure', () => {
    expect(projectSignal([permission(at(4)), permission(), permission(at(2)), reply(at(1)), failed(at(5)), failed(at(3)), failed(at(1), at(6))])).toEqual({
      needsYou: 4, needsYouSince: at(1), failedUnread: 2, failedUnreadSince: at(3), inMotion: 0, finishedUnread: 0,
    });
  });

  it('parses a signal from an older host, which has no times', () => {
    const older = { needsYou: 1, failedUnread: 0, inMotion: 0, finishedUnread: 0 };
    expect(projectSignalSchema.parse(older)).toEqual(older);
    expect(projectSignalsEqual(older, { ...older, needsYouSince: at(1) })).toBe(false);
    expect(projectSignalsEqual(older, { ...older, failedUnreadSince: at(1) })).toBe(false);
  });
});

describe('changeProjectSignal', () => {
  it('answers what a full count of the project answers, for every change of one run', () => {
    const states = [
      undefined, run({}), run({ status: RUN_STATUS.queued }), permission(), permission(at(1)), permission(at(3)), permission(at(5)), reply(), reply(at(2)),
      failed(at(2)), failed(at(4)), failed(at(2), at(6)), run({ status: RUN_STATUS.done, finishedAt: at(1) }),
    ];
    const others = [[], [permission(at(3))], [permission(at(3)), failed(at(3))], [permission(), run({})]];
    const present = (...runs: (ProjectSignalRunInput | undefined)[]) => runs.filter((entry) => entry !== undefined);
    const nonZero = (runs: ProjectSignalRunInput[]) => {
      const signal = projectSignal(runs);
      return signal.needsYou + signal.failedUnread + signal.inMotion + signal.finishedUnread > 0 ? signal : undefined;
    };
    for (const rest of others) for (const previous of states) for (const next of states) {
      const after = present(...rest, next);
      expect(changeProjectSignal(nonZero(present(...rest, previous)), previous, next, () => after)).toEqual(nonZero(after));
    }
  });

  it('keeps the same object, and reads no runs, when the run adds the same as before', () => {
    const signal = projectSignal([permission(at(1))]);
    const unread = () => { throw new Error('read the project runs'); };
    expect(changeProjectSignal(signal, permission(at(1)), permission(at(1)), unread)).toBe(signal);
    expect(changeProjectSignal(signal, undefined, permission(at(2)), unread)).toMatchObject({ needsYou: 2, needsYouSince: at(1) });
  });
});
