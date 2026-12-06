/**
 * Process-wide Supervisor Card kind registry (`.ai/specs/2026-12-06-supervisor-cards.md` §4).
 * Built-ins and plugins register kinds before runtime boot seals the registry (`boot.ts`).
 */
import { z } from 'zod';
import {
  CARD_AUTHORITIES,
  CARD_LIMITS,
  CARD_NOTIFIES,
  type CardAuthority,
  type CardNotify,
  type CardUiDescriptor,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { RunRecord } from '../runs/store.ts';
import type { TaskActor } from './task-actor-policy.ts';
import { createKeyedRegistry } from './registry.ts';

export interface CardUiContext {
  readonly run: RunRecord;
  readonly card: SupervisorCard;
}

export interface CardExecuteContext<TInput = Record<string, unknown>, TSubmit = Record<string, unknown>> {
  readonly run: RunRecord;
  readonly card: SupervisorCard;
  readonly input: TInput;
  readonly values: TSubmit;
  readonly actor: TaskActor;
  readonly submitToken: string;
}

export interface CardExecutionResult {
  readonly outcomeSummary: string;
  readonly outcomeData?: Record<string, unknown> | undefined;
}

export interface CardKindDefinition<TInput = Record<string, unknown>, TSubmit = Record<string, unknown>> {
  readonly kind: string;
  readonly authority: CardAuthority;
  readonly allowBlocking?: boolean | undefined;
  readonly allowNonBlocking?: boolean | undefined;
  readonly allowedNotify?: readonly CardNotify[] | undefined;
  readonly defaultBlocking: boolean;
  readonly defaultNotify: CardNotify;
  readonly inputSchema: z.ZodType<TInput>;
  readonly submitSchema: z.ZodType<TSubmit>;
  describeUi(input: TInput, ctx: CardUiContext): CardUiDescriptor;
  execute(ctx: CardExecuteContext<TInput, TSubmit>): Promise<CardExecutionResult>;
}

const cardKinds = createKeyedRegistry<string, CardKindDefinition<any, any>>({
  name: 'Card kinds',
  bootHint: 'register every card kind, then call sealCardKinds() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

const AUTHORITIES = new Set<string>(CARD_AUTHORITIES);
const NOTIFIES = new Set<string>(CARD_NOTIFIES);

function hasSafeParse(schema: unknown): boolean {
  return Boolean(schema && typeof schema === 'object' && typeof (schema as { safeParse?: unknown }).safeParse === 'function');
}

function checkPolicyShape(definition: CardKindDefinition<any, any>): void {
  if (!AUTHORITIES.has(definition.authority)) {
    throw new Error(`Card kinds: '${definition.kind}' needs authority 'supervisor' or 'operator'.`);
  }
  if (typeof definition.defaultBlocking !== 'boolean') {
    throw new Error(`Card kinds: '${definition.kind}' defaultBlocking must be a boolean.`);
  }
  if (!NOTIFIES.has(definition.defaultNotify)) {
    throw new Error(`Card kinds: '${definition.kind}' defaultNotify must be 'never', 'while-open', or 'always'.`);
  }
  if (definition.allowBlocking !== undefined && typeof definition.allowBlocking !== 'boolean') {
    throw new Error(`Card kinds: '${definition.kind}' allowBlocking must be a boolean.`);
  }
  if (definition.allowNonBlocking !== undefined && typeof definition.allowNonBlocking !== 'boolean') {
    throw new Error(`Card kinds: '${definition.kind}' allowNonBlocking must be a boolean.`);
  }
  if (definition.allowedNotify !== undefined) {
    const valid = Array.isArray(definition.allowedNotify)
      && definition.allowedNotify.length > 0
      && definition.allowedNotify.every(entry => NOTIFIES.has(entry));
    if (!valid) {
      throw new Error(`Card kinds: '${definition.kind}' allowedNotify must be a non-empty array of valid notify values.`);
    }
  }
}

function checkHandlerShape(definition: CardKindDefinition<any, any>): void {
  if (!hasSafeParse(definition.inputSchema)) {
    throw new Error(`Card kinds: '${definition.kind}' needs a Zod inputSchema.`);
  }
  if (!hasSafeParse(definition.submitSchema)) {
    throw new Error(`Card kinds: '${definition.kind}' needs a Zod submitSchema.`);
  }
  if (typeof definition.describeUi !== 'function') {
    throw new Error(`Card kinds: '${definition.kind}' needs a describeUi function.`);
  }
  if (typeof definition.execute !== 'function') {
    throw new Error(`Card kinds: '${definition.kind}' needs an execute function.`);
  }
}

function checkShape(definition: CardKindDefinition<any, any>): void {
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('Card kinds: a card kind definition must be an object.');
  }
  if (typeof definition.kind !== 'string' || definition.kind.length === 0 || definition.kind.length > CARD_LIMITS.kind) {
    throw new Error(`Card kinds: invalid kind ${JSON.stringify(definition.kind)}.`);
  }
  checkPolicyShape(definition);
  checkHandlerShape(definition);
}

/** Throws what `registerCardKind` would throw, without writing. */
export function checkCardKindRegistration(definition: CardKindDefinition<any, any>): void {
  checkShape(definition);
  cardKinds.check(definition.kind, definition);
}

export function registerCardKind(definition: CardKindDefinition<any, any>): void {
  checkShape(definition);
  cardKinds.register(definition.kind, definition);
}

export function sealCardKinds(): void {
  cardKinds.seal();
}

/** Whether the registry is sealed. Never throws. */
export function cardKindsSealed(): boolean {
  return cardKinds.isSealed();
}

/** Look up one registered card kind by id. Throws until sealed. */
export function cardKind(kind: string): CardKindDefinition<any, any> | undefined {
  return cardKinds.get(kind);
}

/** Registered card kinds in registration order. Throws until sealed. */
export function registeredCardKinds(): CardKindDefinition<any, any>[] {
  return cardKinds.values();
}

export type CardPolicyCheck =
  | { ok: true }
  | { ok: false; code: 'invalid_card_policy' | 'blocking_cards_unsupported'; message: string };

/**
 * Validate `(blocking, notify)` against universal controller rules and per-kind bounds.
 * Universal invalid policies (`blocking: true` + `notify: 'never' | 'always'`) are rejected
 * with `invalid_card_policy` before any Slice 1a blocking-barrier refusal.
 */
export function validateCardPolicy(
  definition: Pick<CardKindDefinition<any, any>, 'kind' | 'allowBlocking' | 'allowNonBlocking' | 'allowedNotify'>,
  blocking: boolean,
  notify: CardNotify,
): CardPolicyCheck {
  if (blocking && notify === 'never') {
    return {
      ok: false,
      code: 'invalid_card_policy',
      message: 'blocking: true cannot be combined with notify: "never" because a blocked task would deadlock.',
    };
  }
  if (blocking && notify === 'always') {
    return {
      ok: false,
      code: 'invalid_card_policy',
      message: 'blocking: true cannot be combined with notify: "always"; use notify: "while-open" for blocking cards.',
    };
  }
  if (blocking && definition.allowBlocking === false) {
    return {
      ok: false,
      code: 'invalid_card_policy',
      message: `Card kind '${definition.kind}' does not allow blocking: true.`,
    };
  }
  if (!blocking && definition.allowNonBlocking === false) {
    return {
      ok: false,
      code: 'invalid_card_policy',
      message: `Card kind '${definition.kind}' does not allow blocking: false.`,
    };
  }
  const allowedNotify = definition.allowedNotify ?? CARD_NOTIFIES;
  if (!allowedNotify.includes(notify)) {
    return {
      ok: false,
      code: 'invalid_card_policy',
      message: `Card kind '${definition.kind}' does not allow notify: "${notify}".`,
    };
  }
  if (blocking) {
    return {
      ok: false,
      code: 'blocking_cards_unsupported',
      message: 'Blocking cards (blocking: true) are not yet supported; omit blocking or pass blocking: false.',
    };
  }
  return { ok: true };
}
