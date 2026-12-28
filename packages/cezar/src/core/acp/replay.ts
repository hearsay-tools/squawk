import { z } from 'zod';
import type { TokenUsage, UiEvent } from '../ui-events.ts';
import { AcpEvents } from './events.ts';
import type { AcpHooks } from './protocol.ts';
import { addUsage } from './usage.ts';

/** The hooks a runner maps its frames with. `fork` copies the state those hooks keep, so that
 *  mapping one frame leaves the state of the frame before it unchanged. */
export interface AcpReplayHooks {
  readonly hooks: AcpHooks;
  fork(): AcpReplayHooks;
}
export interface AcpReplayState {
  readonly events: AcpEvents;
  readonly agent: AcpReplayHooks;
  /** The IDs of the open prompts, oldest first. */
  readonly prompts: Array<string | number>;
  promptUsage?: TokenUsage | undefined;
  turnCancelled?: boolean | undefined;
  /** A session/load request whose history replay is not live work. */
  loading?: string | number | undefined;
}

/** Hooks that keep no state between frames. */
export function statelessReplay(hooks: AcpHooks): AcpReplayHooks {
  const agent: AcpReplayHooks = { hooks, fork: () => agent };
  return agent;
}

export function createAcpReplay(agent: AcpReplayHooks): AcpReplayState {
  return { events: new AcpEvents({}, agent.hooks), agent, prompts: [] };
}

const envelopeSchema = z.object({ from: z.enum(['client', 'agent']), frame: z.record(z.string(), z.unknown()) });
const resultSchema = z.object({ stopReason: z.enum(['end_turn', 'max_tokens', 'max_turn_requests', 'cancelled', 'refusal']) }).passthrough();
const requestIdSchema = z.union([z.string(), z.number()]);
const updateParamsSchema = z.object({ update: z.record(z.string(), z.unknown()) });

/** Map one recorded frame to the UI events a live `AcpSession` sends for it. Fixture envelopes
 *  retain both directions, as `AcpSession` sees them. */
export function mapAcpFrame(value: unknown, state: AcpReplayState): { state: AcpReplayState; events: UiEvent[] } {
  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) return { state, events: [] };
  const events: UiEvent[] = [];
  const agent = state.agent.fork();
  const next: AcpReplayState = {
    ...state,
    agent,
    prompts: [...state.prompts],
    events: state.events.fork({ uiEvent: event => events.push(event) }, agent.hooks),
  };
  const { frame, from } = envelope.data;
  try { if (from === 'client') clientFrame(frame, next); else agentFrame(frame, next); }
  catch { /* Malformed frames do not poison the next valid frame. */ }
  return { state: next, events };
}

function clientFrame(frame: Record<string, unknown>, state: AcpReplayState): void {
  if (frame.method === 'session/prompt') {
    const id = requestIdSchema.parse(frame.id);
    if (!state.prompts.length) beginPrompt(state);
    state.prompts.push(id);
  }
  if (frame.method === 'session/cancel') state.turnCancelled = true;
  if (frame.method === 'session/load') state.loading = requestIdSchema.parse(frame.id);
}

function agentFrame(frame: Record<string, unknown>, state: AcpReplayState): void {
  if (frame.id !== undefined && frame.id === state.loading && frame.method === undefined) delete state.loading;
  if (frame.method === 'session/update' && state.loading === undefined) {
    const { update } = updateParamsSchema.parse(frame.params);
    if (state.agent.hooks.filterUpdate?.(update) !== false) state.events.update(update);
  }
  if (frame.id !== undefined && frame.method === undefined) finishResponse(frame, state);
}

function beginPrompt(state: AcpReplayState): void {
  delete state.promptUsage;
  delete state.turnCancelled;
  if (state.events.agentTurn) state.events.adopt();
  else state.events.begin();
}

function finishResponse(frame: Record<string, unknown>, state: AcpReplayState): void {
  const index = state.prompts.findIndex(id => id === frame.id);
  if (index < 0) return;
  const result = frame.error !== undefined ? undefined : resultSchema.safeParse(frame.result);
  state.prompts.splice(index, 1);
  const usage = result?.success ? state.agent.hooks.normalizeUsage?.(result.data.usage) : undefined;
  if (usage) state.promptUsage = addUsage(state.promptUsage, usage);
  if (index !== 0) return;
  const reason = result?.success ? result.data.stopReason : state.turnCancelled ? 'cancelled' : 'error';
  // The steered prompt still pending carries the turn: the agent ended this prompt to read it.
  if (state.prompts.length && reason === 'end_turn') return;
  state.events.finish(reason === 'max_turn_requests' ? 'max_tokens' : reason, state.promptUsage);
  delete state.promptUsage;
  delete state.turnCancelled;
  if (state.prompts.length) beginPrompt(state);
}
