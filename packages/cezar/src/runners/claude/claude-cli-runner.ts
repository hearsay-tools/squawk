import { openingContent, claudeSkillContent, summarizeRunnerStderr, AUTO_END_DELAY_MS, boundOutputDrainAfterExit, DEFAULT_RUNNER_TIMINGS, isSignalTerminationExit, SessionEndedBeforeAcknowledgement, trackChildExit, unknownToolGrant, signalSession, spawnSessionLeader, waitForEofExit, buildChildEnv, squawkToolEnvNames, squawkToolNames, costWeightedTokens, readNdjson, InputSubmissions } from '@hearsay-tools/squawk/plugin/runtime';
import { productEnv, type RunnerTimings, type AgentEvent, type AgentRunResult, type AgentRunSpec, type AgentRunner, type AgentSession, type AgentToolCallMeta, type AgentToolCallRecord, type ContentBlock, type SessionOptions, type InputDelivery, type ToolGrant } from '@hearsay-tools/squawk/plugin';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseEffort } from '@hearsay-tools/squawk/plugin/runtime';
import { resolveClaudeExecutable } from './claude-executable.ts';
import { ClaudeLoginCheck } from './claude-login-check.ts';
import { createClaudeLoginShell } from './claude-login-shell.ts';
import { claudeSettingSourceArgs } from './claude-setting-sources.ts';
import { CLAUDE_FACTS } from './facts.ts';
import { CLAUDE_PROMPT_HOST_ARGS, ClaudePermissions } from './claude-permissions.ts';
import { CLAUDE_SPEC_SUPPORT } from './spec-support.ts';
import { ClaudeSubagentCalls } from './claude-subagent-calls.ts';

// Re-exported for backends and the run manager that still import them from here.
export type { AgentSession, SessionOptions } from '@hearsay-tools/squawk/plugin';
import {
  claudeFrameDidWork,
  isParentAssistantFrame,
  normalizeIntentionalTeardownResult,
  selectedModelRefusal,
  zeroClaudeModelUsage,
  zeroClaudeUsage,
  type ClaudeStreamMessage,
} from './claude-stream.ts';
import {
  claudeTurnStarted,
  createClaudeUiState,
  mapClaudeMessage,
  type ClaudeUiMapping,
} from './claude-ui-mapper.ts';
import { stringifyToolResultContent, toolResultImageBlocks } from './claude-tool-result.ts';

import { closeClaudeStreams } from './claude-partial-messages.ts';

export interface ClaudeCliRunnerOptions {
  /** Override the binary name/path; defaults to `claude` on PATH. */
  bin?: string;
  /** Wall-clock timeout for a run (ms); per-spec `timeoutMs` still wins. */
  timeoutMs?: number;
}

/**
 * `AgentRunner` over the Claude Code CLI in headless stream-json mode. Auth =
 * the host's logged-in Pro/Max subscription (no API key needed). Sandboxing is
 * `--allowedTools` (default-deny for anything not listed) + running inside the
 * repo `cwd`; `Bash` is narrowed to `Bash(<prefix>:*)` patterns only when the
 * grant carries a `bashAllowlist` — the zero-config default has none, so `Bash`
 * is unrestricted shell access (#430).
 * Session mechanics follow github-janitor's `claudeRunner.ts`; the single-turn
 * adaptation came from @cezar/core's `ClaudeCodeCliRunner`.
 */
export class ClaudeCliRunner implements AgentRunner {
  readonly backend = 'claude' as const;
  readonly specSupport = CLAUDE_SPEC_SUPPORT;
  readonly systemPromptOnResume = CLAUDE_FACTS.systemPromptOnResume;
  readonly facts = CLAUDE_FACTS;
  readonly inputDelivery: InputDelivery = CLAUDE_FACTS.inputDelivery;

  private readonly bin: string;
  private readonly timeoutMs: number | undefined;
  private lastSession: AgentSession | null = null;

  constructor(opts: ClaudeCliRunnerOptions = {}) {
    this.bin = resolveClaudeExecutable(opts.bin);
    this.timeoutMs = opts.timeoutMs;
  }

  /** One-shot run: start a session and auto-end it after the first turn. */
  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, onEvent, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(
    spec: AgentRunSpec,
    onEvent?: (event: AgentEvent) => void,
    opts: SessionOptions = {},
  ): AgentSession {
    const features = claudeHelpFeatures(this.bin);
    const env = buildClaudeChildEnv(spec, process.env);
    const loginShell = spec.agentsLogin && createClaudeLoginShell(spec.agentsLogin, env);

    let child: ChildProcessWithoutNullStreams;
    try {
      // Without a cockpit no one can answer a card: Claude then refuses by itself what it would ask.
      const args = buildClaudeArgs(spec, process.env, { ...features, permissionPromptTool: features.permissionPromptTool && opts.onUiEvent !== undefined }, loginShell?.settingsEnv);
      child = spawnSessionLeader(this.bin, args, {
        cwd: spec.cwd,
        timings: spec.timings,
        scope: spec.scope,
        env,
      });
    } catch (err) {
      loginShell?.remove();
      throw wrapSpawnError(err, this.bin);
    }

    boundOutputDrainAfterExit(child);
    let stdinOpen = true;
    let autoEndTimer: NodeJS.Timeout | undefined;
    let eofTermTimer: NodeJS.Timeout | undefined;
    let eofKillTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    // Protocol v2 emission — additive alongside v1 (`onEvent` keeps flowing
    // byte-identical); the channel is `opts.onUiEvent` (RunManager wiring
    // lands in R2 step 2.1). The mapper never throws, but a defect in it
    // must still never disturb the v1 stream — hence the belt-and-braces try.
    let uiState = createClaudeUiState({ fallbackSessionId: spec.sessionId });
    const emitUi = (map: (state: typeof uiState) => ClaudeUiMapping): void => {
      try {
        const mapped = map(uiState);
        uiState = mapped.state;
        if (opts.onUiEvent) {
          for (const event of mapped.events) opts.onUiEvent(event);
        }
        if (mapped.thinking && !terminatedBySquawk) opts.onThinkingProgress?.();
      } catch {
        // v2 mapping is best-effort; v1 consumers stay unaffected.
      }
    };

    const textChunks: string[] = [];
    child.stdin.on('error', (error: Error) => { onEvent?.({ type: 'note', message: `claude: stdin write failed: ${error.message}` }); });
    let agentInputReady = false;
    let agentWritePending = false;
    // Stdin lines (by uuid) whose `result` has not arrived yet. Claude 2.1.280
    // merges a line written mid-turn into the running turn, and that ONE result
    // lists every line it covered in `user_message_uuids` (#505) — a per-line
    // counter left the runner busy forever after a merged follow-up.
    const unsettled = new Set<string>();
    const humanUnsettled = new Set<string>();
    let queuedTurnPending = false;
    // hearsay-tools/cezarion#1512: after a result with no line queued, Claude may start a parent turn itself.
    // Its `init` frame starts it, seconds before the first assistant frame.
    let nativeTurn: 'none' | 'possible' | 'starting' | 'running' = 'none';
    // `endWhenQuiet`: closed to input, up for a late permission request (hearsay-tools/squawk#5656).
    let closingAfterDone = false;
    const takesInput = () => stdinOpen && !closingAfterDone && !permissions.open;
    const submissions = new InputSubmissions();
    let reportedModel: string | undefined;
    let reportedSession: string | undefined, sessionReported = false;
    let successfulIdentity: string | undefined;
    let attemptDidWork = false;
    const sentLines = new Map<string, string>();
    const deferredHuman: { id: string; content: ContentBlock[] }[] = [];
    let refusalRetry: RefusalRetry | undefined;
    let refusalTimer: NodeJS.Timeout | undefined;
    const cancelRefusalRetry = () => {
      if (refusalTimer) clearTimeout(refusalTimer);
      refusalTimer = undefined;
      refusalRetry = undefined;
    };
    child.once('exit', () => {
      if (refusalTimer) clearTimeout(refusalTimer);
      refusalTimer = undefined;
      // Retain the diagnosis until stdout drains: a final result can still
      // be buffered when the process exit event arrives.
    });
    const scheduleAutoEnd = () => {
      // Never arm the close window while an accepted turn is still running:
      // the timer the opening result would start here has nothing to cancel it,
      // and closing stdin under a queued turn truncates it (#146). The final
      // result brings the count to 0 and arms the window as before.
      if (!(opts.autoEndAfterFirstTurn || closingAfterDone) || !stdinOpen || autoEndTimer || agentWritePending) return;
      if (unsettled.size > 0 || refusalRetry || deferredHuman.length || permissions.open || nativeTurn === 'starting' || nativeTurn === 'running') return;
      autoEndTimer = setTimeout(() => {
        autoEndTimer = undefined;
        if (closingAfterDone || opts.shouldAutoEnd?.() !== false) end();
      }, AUTO_END_DELAY_MS);
      autoEndTimer.unref?.();
    };
    const cancelAutoEnd = () => {
      if (autoEndTimer) clearTimeout(autoEndTimer);
      autoEndTimer = undefined;
    };
    /** Announce the turn that runs after a result: the queued line's, or one Claude starts itself. */
    const reopenTurn = () => {
      if (queuedTurnPending) queuedTurnPending = false;
      else if (nativeTurn === 'possible' || nativeTurn === 'starting') nativeTurn = 'running';
      else return;
      cancelAutoEnd();
      emitUi(claudeTurnStarted);
    };
    const permissions = new ClaudePermissions({
      write: frame => {
        if (!stdinOpen || !child.stdin.writable) return false;
        child.stdin.write(`${JSON.stringify(frame)}\n`);
        return true;
      },
      emit: opts.onUiEvent,
      note: message => onEvent?.({ type: 'note', message }),
      // A background subagent asks after its parent's result too. Claude starts a parent turn once the
      // subagent ends, so the turn reopens here and that turn's result closes it.
      working: () => { cancelAutoEnd(); reopenTurn(); },
      settled: () => { if (takesInput()) opts.onAgentInputReady?.(); },
    });
    const skillInputAllowed = () => this.facts.skillTriggerMidTurn || (unsettled.size === 0 && nativeTurn !== 'running');
    const sendMessage = (content: ContentBlock[], acknowledge?: (error?: Error | null) => void, inputIds: readonly string[] = [], humanFollowUp = false, retryWrite = false): boolean => {
      if (!stdinOpen) return false;
      const wireContent = claudeSkillContent(content, skillInputAllowed());
      if (wireContent === false) return false;
      if (refusalRetry && !retryWrite) {
        if (!humanFollowUp) return false;
        const id = randomUUID();
        // Snapshot now: caller-owned arrays must not change an accepted input.
        deferredHuman.push({ id, content: structuredClone(content) });
        humanUnsettled.add(id);
        return true;
      }
      // A line written while a turn runs joins that turn instead of opening one (#505).
      const opensTurn = unsettled.size === 0 && nativeTurn !== 'running';
      agentInputReady = false;
      if (opensTurn) {
        queuedTurnPending = false;
        nativeTurn = 'none';
        attemptDidWork = false;
      }
      // A follow-up inside the reopen window cancels the scheduled close.
      cancelAutoEnd();
      const uuid = randomUUID();
      const line = JSON.stringify({
        type: 'user',
        uuid,
        message: { role: 'user', content: wireContent },
        session_id: spec.sessionId,
      });
      try {
        afterLoginCheck(() => { child.stdin.write(`${line}\n`, acknowledge); });
        unsettled.add(uuid);
        sentLines.set(uuid, line);
        // Agent writes always pass an acknowledgement, even without inputIds (nudges, #544).
        // The opening/seed prompt shares this path without an ack, but it is not a human
        // follow-up — only session.sendMessage holds (#871 / #486).
        if (humanFollowUp) humanUnsettled.add(uuid);
        submissions.accept(uuid, inputIds, '');
        // A user message written to an idle session begins a turn (§7.1).
        if (opensTurn) emitUi(claudeTurnStarted);
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        onEvent?.({ type: 'note', message: `claude: stdin write failed: ${message}` });
        return false;
      }
    };

    // Set the moment WE signal the child — the EOF watchdog, a cancel, or the
    // wall-clock kill switch. claude installs its own SIGTERM handler and exits
    // 143 instead of dying from the signal, so without this flag our own
    // teardown reads as an agent failure (#703).
    let terminatedBySquawk = false;
    let explicitEnd = false;
    let automaticCleanupStarted = false;
    const signalChild = (signal: 'SIGTERM' | 'SIGKILL', intentional = true): void => {
      terminatedBySquawk ||= intentional;
      signalSession(child, signal);
    };
    // Every watchdog below asks "is the child still alive?" — and that question
    // is NOT `child.killed`, which only reports signal delivery. claude handles
    // SIGTERM itself, so `killed` is true while the process runs on; escalation
    // has to follow real termination or it never fires (#844).
    const hasExited = trackChildExit(child);

    const end = (): void => {
      if (!hasExited()) {
        explicitEnd = true;
        terminatedBySquawk ||= automaticCleanupStarted;
      }
      if (!stdinOpen) return;
      stdinOpen = false;
      permissions.expire();
      cancelRefusalRetry();
      try {
        afterLoginCheck(() => { child.stdin.end(); });
      } catch {
        // already gone
      }
      eofTermTimer = setTimeout(() => {
        if (!hasExited()) signalChild('SIGTERM');
        eofKillTimer = setTimeout(() => {
          if (!hasExited()) signalChild('SIGKILL');
        }, (spec.timings?.eofKillGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofKillGraceMs));
        eofKillTimer.unref?.();
      }, (spec.timings?.eofTermGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofTermGraceMs));
      eofTermTimer.unref?.();
    };

    const interrupt = (intentional = true): void => {
      if (!hasExited()) terminatedBySquawk ||= intentional;
      stdinOpen = false;
      loginCheck?.close();
      permissions.expire();
      cancelRefusalRetry();
      if (hasExited() || killTimer) return;
      signalChild('SIGTERM', intentional);
      killTimer = setTimeout(() => {
        if (!hasExited()) signalChild('SIGKILL', intentional);
      }, (spec.timings?.killGraceMs ?? DEFAULT_RUNNER_TIMINGS.killGraceMs));
      killTimer.unref?.();
    };

    let loginRefusal: Error | undefined;
    const loginCheck = spec.agentsLogin && new ClaudeLoginCheck(spec.agentsLogin, env, {
      write: frame => { child.stdin.write(`${JSON.stringify(frame)}\n`); },
      refused: error => { loginRefusal = error; interrupt(); },
    });
    const afterLoginCheck = (write: () => void): void => loginCheck ? loginCheck.send(write) : write();

    // Claude refuses a missing --resume id before any turn; this adapter never starts a replacement.
    sendMessage(openingContent(spec, Boolean(spec.resume && spec.sessionId)));

    const toolCalls: AgentToolCallRecord[] = [];
    let tokensUsed = 0;
    let sawUsage = false;
    let spawnFailed: Error | null = null;

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnFailed = wrapSpawnError(err, this.bin);
    });

    const stderrChunks: string[] = [];
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => stderrChunks.push(chunk));

    // Optional wall-clock kill switch (disabled for interactive sessions).
    const limitMs = spec.timeoutMs ?? this.timeoutMs ?? spec.timings?.runTimeoutMs ?? DEFAULT_RUNNER_TIMINGS.runTimeoutMs;
    let timedOut = false;
    let deadline: NodeJS.Timeout | undefined;
    if (limitMs > 0) {
      deadline = setTimeout(() => {
        timedOut = true;
        interrupt();
        child.stdout.destroy();
      }, limitMs);
      deadline.unref?.();
    }

    // EOF retains the existing grace and escalation order. Only attribution depends on evidence.
    const cleanupAfterEof = async (): Promise<void> => {
      if (!timedOut && !hasExited()) {
        const state = await waitForEofExit(child);
        if (state !== 'exited') {
          automaticCleanupStarted = true;
          interrupt(explicitEnd || state === 'live');
        }
      }
    };

    // ---- native message dispatch -------------------------------------------
    // One stdout frame passes these steps in order (hearsay-tools/cezarion#1954).

    // Returns undefined only for an unparseable line: JSON.parse never yields
    // undefined, so a parsed `null` still reaches the reads below and fails
    // the output loop as before.
    const parseStreamLine = (line: string): ClaudeStreamMessage | undefined => {
      try {
        return JSON.parse(line) as ClaudeStreamMessage;
      } catch {
        onEvent?.({ type: 'note', message: `claude: skipped unparseable stream line: ${truncate(line)}` });
        return undefined;
      }
    };

    const announceQueuedTurn = (msg: ClaudeStreamMessage): void => {
      const frameOfTurn = msg.type === 'assistant' || msg.type === 'user' || msg.type === 'result';
      if (isParentAssistantFrame(msg) || (queuedTurnPending && frameOfTurn)) reopenTurn();
      else if (nativeTurn === 'possible' && msg.type === 'system' && msg.subtype === 'init') {
        nativeTurn = 'starting';
        cancelAutoEnd();
      }
    };

    // `--replay-user-messages` echoes a line when the model consumes it (#505).
    // Presentation-free: it is the user's own text, and it carries no tool_result.
    const consumeReplay = (msg: ClaudeStreamMessage): boolean => {
      if (msg.type !== 'user' || msg.isReplay !== true) return false;
      if (typeof msg.uuid === 'string') humanUnsettled.delete(msg.uuid);
      const ids = typeof msg.uuid === 'string' ? submissions.consume(msg.uuid) : [];
      if (ids.length) opts.onAgentInputConsumed?.(ids);
      return true;
    };

    /** Claude Code retries a failing API call itself and says so in a `system`/`api_retry` frame.
     *  A note names the provider error, so a no-progress kill during the retries holds the run
     *  instead of failing it (hearsay-tools/squawk#3337). */
    const noteApiRetry = (msg: ClaudeStreamMessage): void => {
      if (msg.type !== 'system' || msg.subtype !== 'api_retry') return;
      const frame = msg as Record<string, unknown>;
      const status = typeof frame.error_status === 'number' ? ` ${frame.error_status}` : '';
      const error = typeof frame.error === 'string' ? ` ${frame.error}` : '';
      const attempt = typeof frame.attempt === 'number' ? ` (attempt ${frame.attempt})` : '';
      onEvent?.({ type: 'note', message: `Claude API retry: API Error:${status}${error}${attempt}` });
    };

    let resolveOpening!: () => void;
    const openingReady = new Promise<void>(resolve => { resolveOpening = resolve; });

    /** Record the reported model and session, mark attempt work, and return the identity. */
    const observeFrame = (msg: ClaudeStreamMessage): string | undefined => {
      if (msg.type === 'system' && msg.subtype === 'init') {
        resolveOpening();
        reportedModel = typeof msg.model === 'string' && msg.model !== '' ? msg.model : undefined;
        reportedSession = typeof msg.session_id === 'string' && msg.session_id !== '' ? msg.session_id : undefined;
        if (reportedSession && !sessionReported) {
          sessionReported = true;
          onEvent?.({ type: 'session', sessionId: reportedSession, resumed: Boolean(spec.resume && spec.sessionId === reportedSession) });
        }
      }
      if (claudeFrameDidWork(msg, reportedModel)) attemptDidWork = true;
      return reportedModel && reportedSession ? JSON.stringify([reportedSession, reportedModel]) : undefined;
    };

    const retryableRefusal = (msg: ClaudeStreamMessage, identity: string | undefined): boolean =>
      !terminatedBySquawk && stdinOpen && !attemptDidWork
        && msg.type === 'result' && msg.is_error === true
        && identity !== undefined && identity === successfulIdentity
        && selectedModelRefusal(msg.result) === reportedModel
        && zeroClaudeUsage(msg.usage)
        && zeroClaudeModelUsage(msg.modelUsage)
        && (msg.total_cost_usd === undefined || msg.total_cost_usd === 0)
        && unsettled.size === 1
        && (msg.user_message_uuids === undefined || (Array.isArray(msg.user_message_uuids) && msg.user_message_uuids.length === 1
          && msg.user_message_uuids[0] === [...unsettled][0]));

    const abandonRefusalRetry = (message: string): void => {
      cancelRefusalRetry();
      onEvent?.({ type: 'error', message });
      interrupt();
    };

    const replayRefusedInput = (retry: RefusalRetry): void => {
      refusalTimer = undefined;
      if (!stdinOpen || hasExited() || refusalRetry !== retry) return;
      const input = JSON.parse(retry.line) as { message: { content: ContentBlock[] } };
      // A fresh native UUID, the same logical input IDs, and byte-for-byte
      // content. Already-observed consumption is never acknowledged twice.
      const ids = submissions.consume(retry.uuid);
      const human = humanUnsettled.delete(retry.uuid);
      unsettled.delete(retry.uuid);
      sentLines.delete(retry.uuid);
      if (!sendMessage(input.message.content, error => {
        if (!error || !stdinOpen) return;
        abandonRefusalRetry(retry.message);
      }, ids, human, true)) {
        abandonRefusalRetry(retry.message);
        return;
      }
      retry.uuid = [...unsettled][0]!;
      retry.line = sentLines.get(retry.uuid)!;
    };

    /** Hold a retryable model refusal and arm its replay; true when the frame is consumed. */
    const scheduleRefusalRetry = (msg: ClaudeStreamMessage, identity: string | undefined): boolean => {
      const retryable = retryableRefusal(msg, identity);
      const uuid = [...unsettled][0];
      const lineToRetry = uuid ? sentLines.get(uuid) : undefined;
      if (!(retryable && uuid && lineToRetry && (!refusalRetry || refusalRetry.attempts < 2))) return false;
      // Native attempts remain balanced, but a retryable result must not
      // emit v1 error/turn-end: those would fail or park the workflow.
      emitUi(state => mapClaudeMessage(msg, state));
      refusalRetry ??= { uuid, line: lineToRetry, message: msg.result!, attempts: 0 };
      const retry = refusalRetry;
      const delay = retry.attempts++ === 0 ? 5000 : 15000;
      onEvent?.({ type: 'note', message: `Claude model refusal: ${retry.message}; retrying (${retry.attempts}/2) in ${delay / 1000}s` });
      refusalTimer = setTimeout(() => replayRefusedInput(retry), delay);
      refusalTimer.unref?.();
      return true;
    };

    /** Emit the frame's v1 and v2 events and count its usage; false for a malformed frame. */
    const deliverFrame = (msg: ClaudeStreamMessage): boolean => {
      // Keep the original diagnosis on exhaustion, even if the final result
      // differs. Other errors outside a retry still use their native message.
      const originalRefusal = msg.type === 'result' && msg.is_error && refusalRetry?.message;
      // Claude reports `error_during_execution` while reacting to our
      // teardown signal. Once Squawk has signalled the child, that frame
      // describes the intentional stop rather than an agent failure.
      // Normalize only this precise wire shape so genuine result errors
      // (authentication, limits, malformed sessions) stay authoritative.
      const mappedMessage = normalizeIntentionalTeardownResult(
        originalRefusal ? { ...msg, result: originalRefusal } : msg, terminatedBySquawk);
      emitUi((state) => mapClaudeMessage(mappedMessage, state));

      let delta = 0;
      try {
        delta = handleClaudeMessage(mappedMessage, { toolCalls, textChunks, onEvent });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        onEvent?.({ type: 'note', message: `claude: skipped malformed event (${msg.type ?? 'unknown'}): ${message}` });
        return false;
      }
      if (delta > 0) {
        sawUsage = true;
        tokensUsed += delta;
        onEvent?.({ type: 'token-usage', tokensUsed });
      }
      return true;
    };

    // ---- output settlement ---------------------------------------------------

    const settleResultInputs = (msg: ClaudeStreamMessage): void => {
      // The named lines are exact; `queued_turn_count: 0` is only a fallback, because a
      // line still in the pipe when the CLI computed this result is not covered by it.
      const named = Array.isArray(msg.user_message_uuids) ? msg.user_message_uuids.map(String) : null;
      const settled = named ?? (msg.queued_turn_count === 0 ? [...unsettled] : [...unsettled].slice(0, 1));
      // A line this result covered was read even if its replay echo was missed.
      // An error result settles its lines but proves nothing reached the model: they
      // stay pending, so a closing session returns them to the queue (#505 review).
      // Fallback settlement must not clear humanUnsettled: a line may still be in the
      // pipe, and only a named UUID or a replay echo proves the model read it (#486).
      const covered = settled.flatMap(id => {
        unsettled.delete(id);
        sentLines.delete(id);
        if (named) humanUnsettled.delete(id);
        return msg.is_error === true ? [] : submissions.consume(id);
      });
      if (covered.length) opts.onAgentInputConsumed?.(covered);
    };

    // Drain later human input only after a successful logical turn.
    // Failed turns retain the hold until the workflow tears down.
    const drainDeferredHumanInput = (): void => {
      for (const input of deferredHuman.splice(0)) {
        humanUnsettled.delete(input.id);
        sendMessage(input.content, undefined, [], true);
      }
      opts.onAgentInputReady?.();
    };

    const settleResult = (msg: ClaudeStreamMessage, identity: string | undefined): void => {
      if (msg.is_error !== true && msg.subtype === 'success' && costWeightedTokens(msg.usage) > 0) successfulIdentity = identity;
      const wasRetrying = refusalRetry !== undefined;
      cancelRefusalRetry();
      if (typeof msg.total_cost_usd === 'number' && Number.isFinite(msg.total_cost_usd) && msg.total_cost_usd >= 0) {
        onEvent?.({ type: 'cost', usd: msg.total_cost_usd });
      }
      settleResultInputs(msg);
      // A result is not idle if human stdin messages already queued later turns.
      agentInputReady = unsettled.size === 0;
      // A line written after this turn's last model call runs as the CLI's next
      // queued turn; its replay/result reports consumption then (#505). Announce
      // that turn when its first frame arrives, never speculatively: a line the
      // CLI never runs must not look like activity. Decided before the turn-end
      // callback, which may itself submit (and announce) the next prompt.
      queuedTurnPending = unsettled.size > 0;
      nativeTurn = queuedTurnPending ? 'none' : 'possible';
      // Remaining inputs belong to the next turn. Clear the completed
      // turn's work before any queued frame (including system activity)
      // arrives; resetting at its first assistant frame would erase work.
      if (queuedTurnPending) attemptDidWork = false;
      onEvent?.({ type: 'turn-end' });
      if (wasRetrying && msg.is_error !== true && stdinOpen) drainDeferredHumanInput();
      scheduleAutoEnd();
    };

    const subagentCalls = new ClaudeSubagentCalls(spec.squawkTools?.name);
    const handleStreamLine = (line: string): void => {
      const msg = parseStreamLine(line);
      if (msg === undefined || loginCheck?.handle(msg)) return;
      subagentCalls.observe(msg);
      announceQueuedTurn(msg);
      if (consumeReplay(msg)) return;
      opts.onActivity?.();
      if (permissions.handle(msg)) return;
      noteApiRetry(msg);
      const identity = observeFrame(msg);
      if (scheduleRefusalRetry(msg, identity)) return;
      if (msg.type === 'result') permissions.endTurn();
      if (!deliverFrame(msg)) return;
      if (msg.type === 'result') settleResult(msg, identity);
    };

    // ---- process cleanup -----------------------------------------------------

    const closeOutput = (): void => {
      emitUi(closeClaudeStreams);
      if (deadline) clearTimeout(deadline);
      if (autoEndTimer) clearTimeout(autoEndTimer);
      if (refusalRetry && stdinOpen && !terminatedBySquawk && !timedOut) {
        onEvent?.({ type: 'error', message: refusalRetry.message });
      }
      stdinOpen = false;
      loginCheck?.close();
      permissions.expire();
      cancelRefusalRetry();
    };

    // Draining/destroying stdout is not process exit. Keep timeout escalation
    // armed until the child has actually settled.
    const clearExitTimers = (): void => {
      if (killTimer) clearTimeout(killTimer);
      if (eofTermTimer) clearTimeout(eofTermTimer);
      if (eofKillTimer) clearTimeout(eofKillTimer);
    };

    /** An exit Squawk did not cause: an outside signal or a non-zero code fails the run. */
    const failAbnormalExit = (exitCode: number | null): void => {
      if (exitCode === null && child.signalCode !== null) {
        const message = `claude CLI was killed by signal ${child.signalCode}`;
        onEvent?.({ type: 'error', message });
        throw new Error(message);
      }

      if (exitCode !== 0 && exitCode !== null) {
        const stderr = stderrChunks.join('');
        if (stderr.trim()) onEvent?.({ type: 'note', message: `claude CLI stderr:\n${stderr}` });
        const summary = summarizeRunnerStderr(stderr);
        const detail = summary ? ` — ${summary}` : '';
        const msg = `claude CLI exited with code ${exitCode}${detail}`;
        onEvent?.({ type: 'error', message: msg });
        throw new Error(msg);
      }
    };

    const settleExit = (exitCode: number | null): AgentRunResult => {
      const text = textChunks.join('\n').trim();

      if (timedOut) {
        const mins = Math.round((limitMs / 60_000) * 10) / 10;
        onEvent?.({ type: 'error', message: `claude CLI timed out after ${mins}m and was killed` });
        onEvent?.({ type: 'done' });
        return { text, toolCalls, tokensUsed, sessionId: spec.sessionId };
      }

      // A session Squawk itself tore down (EOF watchdog after `end()`, or a
      // cancel) exits 143/137 — that is our own signal coming back, not an
      // agent failure, so it settles on the normal path with a note (#703).
      if (terminatedBySquawk && (isSignalTerminationExit(exitCode) || (exitCode === null && child.signalCode !== null))) {
        onEvent?.({
          type: 'note',
          message: `claude CLI did not exit on its own after close; terminated by Squawk (${exitCode === null ? child.signalCode : `code ${exitCode}`})`,
        });
        onEvent?.({ type: 'done' });
        return { text, toolCalls, tokensUsed, sessionId: spec.sessionId };
      }

      failAbnormalExit(exitCode);

      if (!sawUsage) {
        onEvent?.({ type: 'note', message: 'token usage not reported by claude CLI' });
      }

      onEvent?.({ type: 'done' });
      return { text, toolCalls, tokensUsed, sessionId: spec.sessionId };
    };

    const result = (async (): Promise<AgentRunResult> => {
      let outputFailure: { error: unknown } | undefined;
      try {
        for await (const line of readNdjson(child.stdout)) {
          if (timedOut) break;
          handleStreamLine(line);
        }
      } catch (err) {
        // Timeout teardown can close stdout. Any other live-child read failure
        // must stop the agent before result releases its execution capacity.
        if (!timedOut && !hasExited()) {
          outputFailure = { error: err };
          interrupt();
        }
      } finally {
        closeOutput();
      }

      await cleanupAfterEof();

      const exitCode = await waitForExit(child, spec.timings);
      clearExitTimers();
      loginShell?.remove();

      if (outputFailure) throw outputFailure.error;
      if (spawnFailed) throw spawnFailed;
      if (loginRefusal) {
        onEvent?.({ type: 'error', message: loginRefusal.message });
        throw loginRefusal;
      }

      return settleExit(exitCode);
    })();

    const session: AgentSession = {
      result,
      openingReady,
      sendMessage: content => takesInput() && sendMessage(content, undefined, [], true),
      sendAgentMessage: (content, inputIds = []) => {
        // #505: allowed mid-turn — the CLI steers the line into the running turn.
        if (!takesInput() || refusalRetry || agentWritePending) return false;
        let resolve!: () => void, reject!: (error: Error) => void;
        const acknowledged = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
        agentWritePending = true;
        // After this session's own end(), a close or write error before the write completed is the close.
        const failed = (error: Error) => reject(explicitEnd ? new SessionEndedBeforeAcknowledgement() : error);
        const closed = () => { agentWritePending = false; failed(new Error('claude closed before stdin delivery completed')); };
        child.once('close', closed);
        const sent = sendMessage(content, error => {
          child.off('close', closed);
          agentWritePending = false;
          if (error) failed(error);
          else resolve();
          if (takesInput() && agentInputReady) opts.onAgentInputReady?.();
          if (stdinOpen && agentInputReady) scheduleAutoEnd();
        }, inputIds);
        if (!sent) { agentWritePending = false; child.off('close', closed); return false; }
        // Claude has no per-prompt RPC receipt: successful pipe write is the
        // transport boundary, not a promise that the model executed the input.
        return acknowledged;
      },
      discardQueuedMessages: () => {
        for (const input of deferredHuman.splice(0)) humanUnsettled.delete(input.id);
      },
      holdsHumanInput: () => humanUnsettled.size > 0,
      isSubagentToolCall: (meta: AgentToolCallMeta) => subagentCalls.has(meta),
      heldHumanInputCount: () => humanUnsettled.size,
      respondPermission: (requestId, optionId) => permissions.answer(requestId, optionId),
      end,
      // hearsay-tools/squawk#1680: a line Claude still runs keeps the plain close, whose EOF lets it finish.
      endWhenQuiet: () => {
        if (!stdinOpen || closingAfterDone) return;
        closingAfterDone = true;
        if (unsettled.size > 0) end();
        else scheduleAutoEnd();
      },
      get closingQuietly() { return closingAfterDone && stdinOpen; },
      interrupt,
      pid: child.pid,
      get open() {
        return stdinOpen && !closingAfterDone;
      },
    };
    this.lastSession = session;
    return session;
  }
}

/**
 * Build the headless argv. `--input-format stream-json` reads user messages
 * from stdin; `--output-format stream-json --verbose` gives per-event NDJSON;
 * `--permission-mode dontAsk` keeps headless runs non-interactive: tools in
 * `--allowedTools` proceed and everything else is denied instead of prompting.
 * `HSQ_CLAUDE_PERMISSION_MODE` selects `dontAsk` / `acceptEdits` / `bypass`
 * (`bypass` emits `--dangerously-skip-permissions` instead). Unset or unknown
 * keeps today's path: `HSQ_APPROVAL_GATE=1` opts into `acceptEdits` (#435).
 * Every mode but `dontAsk` can ask, and its requests open permission cards (`claude-permissions.ts`).
 * `HSQ_CLAUDE_SETTING_SOURCES` optionally adds `--setting-sources`.
 */
/** Optional CLI flags Squawk feature-detects, because an older CLI rejects unknown options
 * at startup. `--replay-user-messages` is the read signal (#505); without it, result
 * coverage (`user_message_uuids`) still reports reads. `--include-hook-events` streams every
 * hook's lifecycle (#961); without it the CLI still reports SessionStart/Setup hooks.
 * `--permission-prompt-tool` sends permission requests; without it Claude refuses the calls itself. */
export interface ClaudeHelpFeatures {
  replayUserMessages: boolean;
  includeHookEvents: boolean;
  includePartialMessages: boolean;
  permissionPromptTool: boolean;
}

/** Read the installed CLI's own `--help` once per binary. */
const helpFeatures = new Map<string, ClaudeHelpFeatures>();
export function claudeHelpFeatures(bin: string): ClaudeHelpFeatures {
  const known = helpFeatures.get(bin);
  if (known !== undefined) return known;
  let help = '';
  try {
    help = execFileSync(bin, ['--help'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { help = ''; }
  const features = {
    replayUserMessages: help.includes('--replay-user-messages'),
    includeHookEvents: help.includes('--include-hook-events'),
    includePartialMessages: help.includes('--include-partial-messages'),
    permissionPromptTool: help.includes('--permission-prompt-tool'),
  };
  helpFeatures.set(bin, features);
  return features;
}

export function buildClaudeArgs(
  spec: AgentRunSpec,
  env: NodeJS.ProcessEnv = process.env,
  features: { replayUserMessages: boolean; includeHookEvents?: boolean; includePartialMessages?: boolean; permissionPromptTool?: boolean } = { replayUserMessages: true },
  settingsEnv?: Readonly<Record<string, string>>,
): string[] {
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
  ];
  // Echo each stdin line when the model consumes it: the consumption signal (#505).
  if (features.replayUserMessages) args.push('--replay-user-messages');
  // Every hook's lifecycle, so the transcript can show what hooks told the agent (#961).
  if (features.includeHookEvents) args.push('--include-hook-events');
  if (features.includePartialMessages) args.push('--include-partial-messages');
  const permissionArgs = claudePermissionArgs(env);
  args.push(...permissionArgs);
  if (features.permissionPromptTool && !spec.minimal && !permissionArgs.includes('dontAsk')) args.push(...CLAUDE_PROMPT_HOST_ARGS);
  // Refuse other Claude sessions' SendMessage on every launch; fails open (spec 2026-10-27-task-communication-protocol § 11).
  args.push('--settings', JSON.stringify({ crossSessionInbound: 'refuse', ...(settingsEnv ? { env: settingsEnv } : {}) }));
  args.push(...claudeSettingSourceArgs(env));
  if (spec.minimal) args.push('--safe-mode', '--disable-slash-commands', '--no-session-persistence');
  if (spec.systemPrompt) args.push('--append-system-prompt', spec.systemPrompt);
  args.push(...claudeSessionArgs(spec), ...claudeToolArgs(spec));
  if (spec.model) args.push('--model', spec.model);
  const effort = parseEffort(spec.effort);
  if (effort) args.push('--effort', effort);
  for (const dir of spec.additionalDirectories ?? []) {
    args.push('--add-dir', dir);
  }
  return args;
}

function claudePermissionArgs(env: NodeJS.ProcessEnv): string[] {
  const args: string[] = [];
  const permissionMode = productEnv('CLAUDE_PERMISSION_MODE', env);
  if (permissionMode === 'bypass') {
    args.push('--dangerously-skip-permissions');
  } else if (permissionMode === 'dontAsk' || permissionMode === 'acceptEdits') {
    args.push('--permission-mode', permissionMode);
  } else {
    args.push(
      '--permission-mode',
      productEnv('APPROVAL_GATE', env) === '1' ? 'acceptEdits' : 'dontAsk',
    );
  }
  return args;
}

function claudeSessionArgs(spec: AgentRunSpec): string[] {
  const args: string[] = [];
  // Pin the session so the user can `claude --resume <sessionId>` in the repo
  // to take over interactively after a run. With `resume` we reopen the
  // existing on-disk conversation instead.
  if (spec.sessionId) {
    if (spec.resume) {
      args.push('--resume', spec.sessionId);
    } else {
      args.push('--session-id', spec.sessionId);
    }
  }
  return args;
}

function claudeToolArgs(spec: AgentRunSpec): string[] {
  const args: string[] = [];
  // hearsay-tools/cezarion#2279: governed sessions keep native subagents. SendMessage and
  // ListAgents also reach the session's own subagents, so no deny applies; inbound messages
  // from other sessions stay refused on every launch (crossSessionInbound, D3).
  const allowed = claudeAllowedTools(spec.toolGrant);
  // An empty list removes every built-in tool; Squawk's own tools are MCP tools, so they stay.
  if (allowed?.length === 0) args.push('--tools', '');
  if (spec.squawkTools) {
    const { name, command, args: toolArgs } = spec.squawkTools;
    args.push('--mcp-config', JSON.stringify({ mcpServers: { [name]: {
      command, args: toolArgs,
      env: Object.fromEntries(squawkToolEnvNames(spec.env ?? {}).map(key => [key, `\${${key}}`])),
    } } }));
    allowed?.push(...squawkToolNames(spec.env ?? {}).map(tool => `mcp__${name}__${tool}`));
  }
  if (allowed !== undefined && allowed.length > 0) {
    args.push('--allowedTools', allowed.join(','));
  }
  return args;
}

/**
 * The `--allowedTools` entries for each grant kind. An unset grant sends no flag, so
 * Claude's permission mode and the user's settings decide. An empty list sends
 * `--tools ""` instead (hearsay-tools/squawk#1849).
 */
function claudeAllowedTools(grant: ToolGrant): string[] | undefined {
  switch (grant.kind) {
    case 'unset': return undefined;
    case 'step-default':
    case 'inherited':
    case 'explicit': return buildAllowedTools(grant.tools, grant.bashAllowlist);
    default: return unknownToolGrant(grant);
  }
}

const CLAUDE_ARTIFACT_TOOLS: ReadonlySet<string> = new Set(['Artifact', 'ArtifactData', 'ArtifactComments']);
const CLAUDE_ARTIFACTS_MCP = 'mcp__claude-artifacts';

function hasClaudeArtifactTool(tools: readonly string[]): boolean {
  return tools.some(
    tool => CLAUDE_ARTIFACT_TOOLS.has(tool) || tool === CLAUDE_ARTIFACTS_MCP || tool.startsWith(`${CLAUDE_ARTIFACTS_MCP}__`),
  );
}

function allowsClaudeArtifacts(grant: ToolGrant): boolean {
  switch (grant.kind) {
    case 'unset': return true;
    case 'step-default':
    case 'inherited':
    case 'explicit': return hasClaudeArtifactTool(grant.tools);
    default: return unknownToolGrant(grant);
  }
}

/**
 * Curate the child environment for a Claude session. Claude Code disables Artifacts by default
 * in headless `stream-json` mode (`sdk_default_off`), so Squawk defaults `CLAUDE_CODE_ARTIFACT=1`
 * when the session admits artifact tools and the caller did not already set it. Explicit
 * `CLAUDE_CODE_ARTIFACT=0`, `CLAUDE_CODE_DISABLE_ARTIFACT=1`, and `"enableArtifact": false` in
 * Claude settings still take precedence.
 */
export function buildClaudeChildEnv(
  spec: Pick<AgentRunSpec, 'env' | 'minimal' | 'toolGrant'>,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = buildChildEnv({ backend: 'claude', extraEnv: spec.env, source });
  if (
    !spec.minimal
    && allowsClaudeArtifacts(spec.toolGrant)
    && !Object.keys(env).some(key => key.toUpperCase() === 'CLAUDE_CODE_ARTIFACT')
  ) {
    env.CLAUDE_CODE_ARTIFACT = '1';
  }
  return env;
}

/**
 * Map `allowedTools` onto claude's `--allowedTools` syntax. `Bash` with a
 * `bashAllowlist` becomes one `Bash(<prefix>:*)` entry per allowed prefix;
 * `Bash` with no allowlist stays plain `Bash`. Artifact tool names also
 * authorize the dynamic `claude-artifacts` MCP server prefix (`mcp__claude-artifacts`)
 * used by `claude.ai` logins under `--permission-mode dontAsk`.
 */
export function buildAllowedTools(allowedTools: readonly string[], bashAllowlist?: readonly string[] | undefined): string[] {
  const out: string[] = [];
  let needsArtifactsMcp = false;
  for (const tool of allowedTools) {
    if (tool === 'Bash' && bashAllowlist && bashAllowlist.length > 0) {
      for (const prefix of bashAllowlist) {
        const p = prefix.trim();
        if (p) out.push(`Bash(${p}:*)`);
      }
    } else {
      out.push(tool);
      if (CLAUDE_ARTIFACT_TOOLS.has(tool)) needsArtifactsMcp = true;
    }
  }
  if (needsArtifactsMcp && !out.includes(CLAUDE_ARTIFACTS_MCP)) {
    out.push(CLAUDE_ARTIFACTS_MCP);
  }
  return out;
}

function truncate(s: string, max = 200): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// ---- stream-json event handling -------------------------------------------

/** A model refusal held for replay (hearsay-tools/cezarion#1351). */
interface RefusalRetry {
  uuid: string;
  line: string;
  message: string;
  attempts: number;
}

type ClaudeMessageCtx = {
  toolCalls: AgentToolCallRecord[];
  textChunks: string[];
  onEvent?: ((e: AgentEvent) => void) | undefined;
};

function handleClaudeMessage(msg: ClaudeStreamMessage, ctx: ClaudeMessageCtx): number {
  if (msg.type === 'assistant' && msg.message?.content) return handleAssistantBlocks(msg, ctx);
  if (msg.type === 'user' && msg.message?.content) return handleUserToolResults(msg, ctx);
  if (msg.type === 'result') return handleResultMessage(msg, ctx);
  // system/init and anything else: nothing actionable.
  return 0;
}

function handleAssistantBlocks(msg: ClaudeStreamMessage, ctx: ClaudeMessageCtx): number {
  // Iterate `msg.message.content` by that path so a non-iterable still throws
  // `msg.message.content is not iterable` (claude-cli-runner.test.ts).
  for (const block of msg.message!.content!) {
    const b = block as { type?: string; text?: string; id?: string; name?: string; input?: unknown };
    if (b.type === 'text' && typeof b.text === 'string') {
      // The mapper keeps child text nested on v2. Neither v1 marker parsing
      // nor the result fallback buffer may consume it as parent prose (#149).
      if (typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id !== '') continue;
      ctx.textChunks.push(b.text);
      ctx.onEvent?.({ type: 'text', text: b.text });
    } else if (b.type === 'tool_use' && b.id && b.name) {
      ctx.toolCalls.push({ id: b.id, name: b.name, input: b.input });
      ctx.onEvent?.({ type: 'tool-call', id: b.id, tool: b.name, input: b.input });
    }
  }
  // Assistant-frame usage belongs to the individual API calls inside this
  // agentic turn. Claude's terminal result frame already aggregates those
  // calls, so adding both sources inflates the run total (#716). Keep these
  // frames presentation-only; the result branch below is authoritative,
  // matching the v2 `usage.updated` mapping in `claude-ui-mapper.ts`.
  return 0;
}

function handleUserToolResults(msg: ClaudeStreamMessage, ctx: ClaudeMessageCtx): number {
  for (const block of msg.message!.content!) {
    const b = block as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
    if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
      ctx.onEvent?.({
        type: 'tool-result',
        toolCallId: b.tool_use_id,
        result: stringifyToolResultContent(b.content),
        isError: b.is_error === true,
      });
      // Screenshots and other images inside the result get their own
      // events — the text path above renders them as a placeholder.
      for (const img of toolResultImageBlocks(b.content)) {
        ctx.onEvent?.({ type: 'image', mediaType: img.media_type, data: img.data });
      }
    }
  }
  return 0;
}

function handleResultMessage(msg: ClaudeStreamMessage, ctx: ClaudeMessageCtx): number {
  // Final message of a turn: `result` is the full assistant text; only fall
  // back to it if we never saw streamed assistant text blocks.
  if (typeof msg.result === 'string' && ctx.textChunks.length === 0) {
    ctx.textChunks.push(msg.result);
    ctx.onEvent?.({ type: 'text', text: msg.result });
  }
  if (msg.is_error) {
    ctx.onEvent?.({
      type: 'error',
      message: typeof msg.result === 'string' && msg.result.trim() !== ''
        ? msg.result
        : `claude reported result error${msg.subtype ? ` (${msg.subtype})` : ''}`,
    });
  }
  return costWeightedTokens(msg.usage);
}

// stringify/image helpers moved to claude-ui-mapper.ts (shared by v1 and v2).

// ---- subprocess plumbing --------------------------------------------------

function waitForExit(child: ChildProcessWithoutNullStreams, timings?: Partial<RunnerTimings>): Promise<number | null> {
  // A signal exit leaves exitCode null; its events may precede stdout drain.
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    let done = false;
    const fin = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(safety);
      resolve(code);
    };
    child.once('close', (code) => fin(code));
    child.once('exit', (code) => fin(code));
    // Don't swallow a late error as a clean null exit — fall back to the
    // child's own exit code (which is non-null/non-zero on failure).
    child.once('error', () => fin(child.exitCode ?? null));
    // A SIGKILLed process may never emit 'close' through some edge cases.
    const safety = setTimeout(
      () => fin(child.exitCode ?? null),
      (timings?.eofTermGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofTermGraceMs) + (timings?.eofKillGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofKillGraceMs) + (timings?.killGraceMs ?? DEFAULT_RUNNER_TIMINGS.killGraceMs) + 5_000,
    );
    safety.unref?.();
  });
}

function wrapSpawnError(err: unknown, bin: string): Error {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') {
    return new Error(
      `\`${bin}\` not found on PATH — install Claude Code (https://claude.com/claude-code) and run \`claude\` once to log in`,
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}
