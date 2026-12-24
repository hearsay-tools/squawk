/** Registers one execution provider whose behavior a test sets, and seals the registry. Import it
 *  before a testkit that seals every registry without a provider. */
import { registerExecutionProvider, sealExecutionProviders, type ExecutionProviderDefinition } from './execution-policy-registry.ts';

type Behavior = Pick<ExecutionProviderDefinition, 'prepare' | 'wrap'>;

const behavior = (): Behavior => ({ wrap: (file, args) => ({ file, argv: [...args] }) });

export const TEST_PROVIDER = 'test-box';
export const testProvider: Behavior = behavior();

export function resetTestProvider(): void {
  delete testProvider.prepare;
  Object.assign(testProvider, behavior());
}

registerExecutionProvider({
  id: TEST_PROVIDER,
  prepare: context => testProvider.prepare?.(context),
  wrap: (file, args, context) => testProvider.wrap(file, args, context),
});
sealExecutionProviders();
