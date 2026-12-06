// real-clock: pure registry and schema unit tests with fixed ISO fixture strings
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { manualCardKind } from './manual-card.ts';
import { validateCardPolicy, type CardKindDefinition } from './card-kind-registry.ts';
import { OPERATOR_ACTOR } from './task-actor-policy.ts';

async function freshRegistry() {
  vi.resetModules();
  const registry = await import('./card-kind-registry.ts');
  const manual = await import('./manual-card.ts');
  return { registry, manual };
}

describe('CardKindRegistry and built-in manual kind', () => {
  it('registers, seals, reads, and rejects duplicates or post-seal writes', async () => {
    const { registry, manual } = await freshRegistry();
    expect(registry.cardKindsSealed()).toBe(false);
    expect(() => registry.cardKind('manual')).toThrow(/unsealed/);

    manual.registerBuiltInCardKinds();
    // Same reference re-registration is idempotent.
    registry.registerCardKind(manual.manualCardKind);
    // Different object with same kind conflicts.
    expect(() => registry.registerCardKind({ ...manual.manualCardKind })).toThrow(/conflicting registration for 'manual'/);

    registry.sealCardKinds();
    expect(registry.cardKindsSealed()).toBe(true);
    expect(registry.cardKind('manual')).toBe(manual.manualCardKind);
    expect(registry.registeredCardKinds().map(entry => entry.kind)).toEqual(['manual']);

    expect(() => registry.registerCardKind({
      ...manual.manualCardKind,
      kind: 'late',
    })).toThrow(/sealed/);
  });

  it('rejects malformed card kind definitions', async () => {
    const { registry } = await freshRegistry();
    expect(() => registry.registerCardKind({ ...manualCardKind, kind: '' })).toThrow(/invalid kind/);
    expect(() => registry.registerCardKind({ ...manualCardKind, authority: 'admin' as never })).toThrow(/authority/);
    expect(() => registry.registerCardKind({ ...manualCardKind, allowedNotify: [] })).toThrow(/allowedNotify/);
    expect(() => registry.registerCardKind({ ...manualCardKind, execute: null as never })).toThrow(/execute/);
  });

  it('validates (blocking, notify) policies with invalid_card_policy taking priority', () => {
    expect(validateCardPolicy(manualCardKind, false, 'never')).toEqual({ ok: true });
    expect(validateCardPolicy(manualCardKind, false, 'while-open')).toEqual({ ok: true });
    expect(validateCardPolicy(manualCardKind, false, 'always')).toEqual({ ok: true });

    expect(validateCardPolicy(manualCardKind, true, 'never')).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(validateCardPolicy(manualCardKind, true, 'always')).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    // Slice 1a refuses blocking: true + while-open explicitly instead of silently pretending to block.
    expect(validateCardPolicy(manualCardKind, true, 'while-open')).toMatchObject({ ok: false, code: 'blocking_cards_unsupported' });

    const restricted: CardKindDefinition = {
      kind: 'restricted',
      authority: 'operator',
      allowBlocking: false,
      allowNonBlocking: true,
      allowedNotify: ['while-open'],
      defaultBlocking: false,
      defaultNotify: 'while-open',
      inputSchema: z.object({}).strict(),
      submitSchema: z.object({}).strict(),
      describeUi: () => ({ fields: [] }),
      execute: async () => ({ outcomeSummary: 'ok' }),
    };
    expect(validateCardPolicy(restricted, true, 'while-open')).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(validateCardPolicy(restricted, false, 'never')).toMatchObject({ ok: false, code: 'invalid_card_policy' });
  });

  it('manual kind validates payload, describes optional link pill, and records completion', async () => {
    expect(manualCardKind.inputSchema.parse({})).toEqual({});
    expect(manualCardKind.inputSchema.parse({
      url: 'https://github.com/hearsay-tools/squawk/pull/5037',
      description: 'Check deploy logs',
      label: 'Mark checked',
    })).toMatchObject({ label: 'Mark checked' });
    expect(manualCardKind.inputSchema.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false);

    const openPhase: SupervisorCard['phase'] = 'open';
    const card = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'manual',
      authority: 'supervisor' as const,
      blocking: false,
      notify: 'while-open' as const,
      phase: openPhase,
      title: 'Verify release',
      payload: { url: 'https://example.com/release', label: 'Open release' },
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      createdByRunId: 'run-1',
    };
    const ui = manualCardKind.describeUi({ url: 'https://example.com/release', label: 'Open release' }, { run: {} as never, card });
    expect(ui.fields).toEqual([{ id: 'link', type: 'display', label: 'Open release', value: 'https://example.com/release', href: 'https://example.com/release' }]);
    expect(manualCardKind.describeUi({}, { run: {} as never, card }).fields).toEqual([]);

    const result = await manualCardKind.execute({
      run: {} as never,
      card,
      input: {},
      values: { note: 'Verified in staging' },
      actor: OPERATOR_ACTOR,
      submitToken: '22222222-2222-4222-8222-222222222222',
    });
    expect(result).toEqual({
      outcomeSummary: 'Completed "Verify release": Verified in staging',
      outcomeData: { note: 'Verified in staging' },
    });
  });
});
