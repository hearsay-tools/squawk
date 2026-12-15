/**
 * Spike prototype A (hearsay-tools/squawk#5381): register-then-seal registry of data-described
 * general cockpit screens. A plugin registers pure JSON metadata; no plugin code runs in the browser.
 */
import { z } from 'zod';
import { createKeyedRegistry } from './registry.ts';

export const cockpitScreenSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/),
  route: z.string().min(1).startsWith('/'),
  kind: z.literal('list-detail'),
  header: z.object({
    title: z.string().min(1).max(80),
    subtitle: z.string().max(200),
  }),
  data: z.object({
    listPath: z.string().min(1).startsWith('/'),
    itemsField: z.string().min(1),
    cursorField: z.string().min(1),
    cursorParam: z.string().min(1),
    search: z.object({
      param: z.string().min(1),
      placeholder: z.string().min(1).max(120),
      ariaLabel: z.string().min(1).max(120),
      maxLength: z.number().int().positive().max(2000).optional(),
    }).optional(),
    live: z.object({
      topicPrefix: z.string().min(1),
      statePath: z.string().startsWith('/').optional(),
      pollIntervalMs: z.number().int().min(1000).max(60_000).optional(),
    }).optional(),
  }),
  row: z.object({
    idField: z.string().min(1),
    keyTemplate: z.string().optional(),
    titleField: z.string().min(1),
    fallbackTitleField: z.string().optional(),
    secondaryTextField: z.string().optional(),
    secondaryLinkTemplate: z.string().optional(),
    timestampField: z.string().optional(),
    timestampPrefix: z.string().optional(),
    badge: z.object({
      countField: z.string().min(1),
      min: z.number().int().min(1).optional(),
      suffix: z.string().min(1).max(40),
    }).optional(),
    icon: z.enum(['file-text', 'activity', 'zap', 'list']).optional(),
  }),
  detail: z.object({
    kind: z.literal('html-document'),
    contentPathTemplate: z.string().min(1).startsWith('/'),
    downloadPathTemplate: z.string().startsWith('/').optional(),
    openFullLabel: z.string().max(60).optional(),
    taskLinkTemplate: z.string().startsWith('/').optional(),
  }),
  empty: z.object({
    title: z.string().min(1).max(120),
    description: z.string().min(1).max(240),
    searchTitle: z.string().min(1).max(120),
    searchDescription: z.string().min(1).max(240),
    actionLabel: z.string().max(60).optional(),
    actionTo: z.string().startsWith('/').optional(),
  }),
}).strict();

export type CockpitScreenDefinition = z.infer<typeof cockpitScreenSchema>;

const screens = createKeyedRegistry<string, CockpitScreenDefinition>({
  name: 'Cockpit screens',
  bootHint: 'register every cockpit screen, then call sealCockpitScreens() at the runtime boot boundary (boot.ts).',
});

export function checkCockpitScreenRegistration(screen: CockpitScreenDefinition): void {
  const parsed = cockpitScreenSchema.safeParse(screen);
  if (!parsed.success) {
    throw new Error(`Cockpit screens: invalid screen definition: ${parsed.error.message}`);
  }
  screens.check(parsed.data.id, parsed.data);
}

export function registerCockpitScreen(screen: CockpitScreenDefinition): void {
  checkCockpitScreenRegistration(screen);
  screens.register(screen.id, screen);
}

export function sealCockpitScreens(): void { screens.seal(); }

export function registeredCockpitScreens(): CockpitScreenDefinition[] {
  return screens.isSealed() ? screens.values() : [];
}
