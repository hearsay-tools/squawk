/**
 * Process-wide supervisor card kind registry (spec 2026-12-06-supervisor-cards §4).
 * Built-in core kinds (`manual`) and shell/plugin kinds register before boot seals.
 * Register first, seal at the runtime boot boundary (`boot.ts`), then read.
 */
import { z } from 'zod';
import {
  archivePullRequestIdentitySchema,
  CARD_LIMITS,
  isValidCardPolicy,
  type CardAuthority,
  type CardNotify,
  type CardUiDescriptor,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { RunRecord } from '@open-mercato/cezar-contract';
import type { TaskActor } from './task-actor-policy.ts';
import { createKeyedRegistry } from './registry.ts';

export interface CardUiContext {
  readonly run: Readonly<RunRecord>;
  readonly card: Readonly<SupervisorCard>;
}

export interface CardExecuteContext<TInput = Record<string, unknown>, TSubmit = Record<string, unknown>> {
  readonly run: Readonly<RunRecord>;
  readonly card: Readonly<SupervisorCard>;
  readonly input: TInput;
  readonly values: TSubmit;
  readonly actor: TaskActor;
  readonly submitToken: string;
  readonly signal?: AbortSignal | undefined;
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

// Type-erased storage so strongly typed definitions (`CardKindDefinition<ManualInput, ManualSubmit>`)
// can register without losing type safety at their definition site.
export type AnyCardKindDefinition = CardKindDefinition<any, any>;

const VALID_AUTHORITIES: ReadonlySet<string> = new Set(['supervisor', 'operator']);
const VALID_NOTIFIES: ReadonlySet<string> = new Set(['never', 'while-open', 'always']);

const cardKinds = createKeyedRegistry<string, AnyCardKindDefinition>({
  name: 'Card kinds',
  bootHint: 'register every card kind, then call sealCardKinds() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function hasSafeParse(schema: unknown): boolean {
  return typeof schema === 'object' && schema !== null && typeof (schema as { safeParse?: unknown }).safeParse === 'function';
}

function checkShape(definition: AnyCardKindDefinition): void {
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('Card kinds: a card kind definition must be an object.');
  }
  if (typeof definition.kind !== 'string' || definition.kind.length === 0 || definition.kind.length > CARD_LIMITS.kind) {
    throw new Error(`Card kinds: invalid kind ${JSON.stringify(definition.kind)}.`);
  }
  if (!VALID_AUTHORITIES.has(definition.authority)) {
    throw new Error(`Card kinds: '${definition.kind}' has invalid authority ${JSON.stringify(definition.authority)}.`);
  }
  if (typeof definition.defaultBlocking !== 'boolean' || !VALID_NOTIFIES.has(definition.defaultNotify)) {
    throw new Error(`Card kinds: '${definition.kind}' has invalid default policy.`);
  }
  if (definition.allowedNotify !== undefined && (!Array.isArray(definition.allowedNotify) || definition.allowedNotify.some(n => !VALID_NOTIFIES.has(n)))) {
    throw new Error(`Card kinds: '${definition.kind}' has invalid allowedNotify.`);
  }
  if (!isCardPolicyAllowed(definition, definition.defaultBlocking, definition.defaultNotify)) {
    throw new Error(`Card kinds: '${definition.kind}' default policy (${String(definition.defaultBlocking)}, ${definition.defaultNotify}) is invalid.`);
  }
  if (!hasSafeParse(definition.inputSchema) || !hasSafeParse(definition.submitSchema)) {
    throw new Error(`Card kinds: '${definition.kind}' needs Zod inputSchema and submitSchema.`);
  }
  if (typeof definition.describeUi !== 'function' || typeof definition.execute !== 'function') {
    throw new Error(`Card kinds: '${definition.kind}' needs describeUi and execute functions.`);
  }
}

/** Whether `(blocking, notify)` is allowed globally and by `definition`. */
export function isCardPolicyAllowed(
  definition: Pick<AnyCardKindDefinition, 'allowBlocking' | 'allowNonBlocking' | 'allowedNotify'>,
  blocking: boolean,
  notify: CardNotify,
): boolean {
  if (!isValidCardPolicy(blocking, notify)) return false;
  if (blocking && definition.allowBlocking === false) return false;
  if (!blocking && definition.allowNonBlocking === false) return false;
  if (definition.allowedNotify !== undefined && !definition.allowedNotify.includes(notify)) return false;
  return true;
}

/** Throws what `registerCardKind` would throw, without writing. */
export function checkCardKindRegistration(definition: AnyCardKindDefinition): void {
  checkShape(definition);
  cardKinds.check(definition.kind, definition);
}

export function registerCardKind(definition: AnyCardKindDefinition): void {
  checkShape(definition);
  cardKinds.register(definition.kind, definition);
}

export function sealCardKinds(): void { cardKinds.seal(); }

/** Whether the registry is sealed. Never throws. */
export function cardKindsSealed(): boolean { return cardKinds.isSealed(); }

/** Registered card kind by id, or `undefined` if unknown. Throws until sealed. */
export function cardKindDefinition(kind: string): AnyCardKindDefinition | undefined {
  return cardKinds.get(kind);
}

/** Registered card kinds in registration order. Throws until sealed. */
export function registeredCardKinds(): AnyCardKindDefinition[] {
  return cardKinds.values();
}

export const manualCardInputSchema = z.object({
  url: z.url().optional(),
  urlLabel: z.string().min(1).max(80).optional(),
  pr: archivePullRequestIdentitySchema.optional(),
}).strict();
export type ManualCardInput = z.infer<typeof manualCardInputSchema>;

export const manualCardSubmitSchema = z.object({
  note: z.string().max(CARD_LIMITS.outcomeSummary).optional(),
}).strict();
export type ManualCardSubmit = z.infer<typeof manualCardSubmitSchema>;

/** Built-in `manual` supervisor card kind (spec §1, §4, §5). */
export const manualCardKind: CardKindDefinition<ManualCardInput, ManualCardSubmit> = {
  kind: 'manual',
  authority: 'supervisor',
  // Blocking barrier waits (`kind: 'card'`) arrive in Slice 2 (hearsay-tools/squawk#5039).
  allowBlocking: false,
  allowNonBlocking: true,
  allowedNotify: ['never', 'while-open', 'always'],
  defaultBlocking: false,
  defaultNotify: 'while-open',
  inputSchema: manualCardInputSchema,
  submitSchema: manualCardSubmitSchema,
  describeUi(input) {
    return {
      fields: input.url
        ? [{ id: 'link', type: 'display', label: input.urlLabel ?? 'Link', value: input.url, href: input.url }]
        : [],
      submitLabel: 'Done',
      continueSubmitLabel: 'Done & continue',
      dismissLabel: 'Dismiss',
    };
  },
  async execute(ctx) {
    const note = ctx.values.note?.trim();
    return {
      outcomeSummary: note && note.length > 0 ? note : `Completed: ${ctx.card.title}`,
      ...(note && note.length > 0 ? { outcomeData: { note } } : {}),
    };
  },
};

/** Register built-in core card kinds (`manual`). Safe to repeat before seal. */
export function registerBuiltInCardKinds(): void {
  registerCardKind(manualCardKind);
}
