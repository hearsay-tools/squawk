# Count timer wake-ups against their own limit

A task can do periodic work in one conversation: it sets a timer, ends its turn, and works again
when the timer wakes it (hearsay-tools/squawk#188). Two bounds stopped that. A timer lasted 2 hours
at most, and all automatic turns together stopped at 40.

## Decision

**A run may have a `wakeLimit`: 1 to 10,000, or `none`.** The start takes the task's value, then the
workflow's, then the project's, and stores it on the run. A run without one keeps the single count
of 40 in `automaticWakes`.

**With a `wakeLimit`, timers have their own count, `timerWakes`.** The other automatic turns (nudges,
peer messages, process results) keep the fixed limit of 40, also with `none`, because they can follow
each other with no pause. A timer waits a minute or more. A timer wake-up restarts their count
when its turn starts, so what they spend during that turn stays counted.
When the timer limit is reached, no automatic turn starts and the run waits for the user. When only
the count of 40 is used up, an open timer still fires. Both decisions are in
[`wake-budget.ts`](../../packages/cezar/src/workflows/run/wake-budget.ts).

**Only the user sets it.** The agent tools do not offer `wakeLimit`, and the server refuses it on a
task that a task starts. A worker never has one, whatever its workflow or project says.

**A timer lasts up to 7 days, and a long one holds no session.** A timer over 2 hours, or one with
`close_session: true`, gives its slot back when the run parks. The idle close then ends the session
after 15 minutes, and the wake-up resumes the same conversation, as a wait on workers does. Among
several open timers, one that keeps the session keeps it for all. A command that still runs in a
closed session may stop, so the answer to such a timer names `hsq job start`. Squawk compares a long
timer with the wall clock every hour, because the process clock stops while the computer sleeps.

## Consequences

- A run with `none` ends only when its agent finishes or the user stops it. The cockpit warns about
  that beside the setting and does not block the start.
- An earlier Squawk version does not read a timer over 2 hours or one with `closeSession`. After a
  downgrade that timer is dropped and its task waits for the user.
- A step that repeats inside a workflow is separate work: hearsay-tools/squawk#5779.
