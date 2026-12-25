import { describe, expect, it, vi } from 'vitest';
import { policyCommand, scopedCommand, type SpawnScope, type SpawnWrapContext } from './spawn-scope.ts';

const context: SpawnWrapContext = { cwd: '/work', env: { A: '1', B: '1' }, purpose: 'preview' };
const placed = (patch: Partial<SpawnScope> = {}): SpawnScope => ({
  command: (file, args) => ['/bin/place', [file, ...args]], started: () => {}, ...patch,
});

describe('scopedCommand', () => {
  it('leaves a command without a scope as it is', () => {
    expect(scopedCommand(undefined, 'npm', ['test'], context)).toEqual({ file: 'npm', argv: ['test'], env: context.env });
  });

  it('only places a command whose task has no policy', () => {
    expect(scopedCommand(placed(), 'npm', ['test'], context)).toEqual({ file: '/bin/place', argv: ['npm', 'test'], env: context.env });
    expect(policyCommand(placed(), 'npm', ['test'], context)).toEqual({ file: 'npm', argv: ['test'], env: context.env });
  });

  it('places the wrapped command, and merges the wrapper env over the process env', () => {
    const wrap = vi.fn((file: string, args: readonly string[]) => ({ file: '/bin/box', argv: ['--', file, ...args], env: { B: '2', C: '3' } }));
    expect(scopedCommand(placed({ wrap }), 'npm', ['test'], context)).toEqual({
      file: '/bin/place', argv: ['/bin/box', '--', 'npm', 'test'], env: { A: '1', B: '2', C: '3' },
    });
    expect(wrap).toHaveBeenCalledWith('npm', ['test'], context);
    expect(context.env).toEqual({ A: '1', B: '1' });
  });

  it('places nothing when the policy refuses', () => {
    const command = vi.fn<SpawnScope['command']>(() => ['/bin/place', []]);
    expect(() => scopedCommand(placed({ command, wrap: () => { throw new Error('refused'); } }), 'npm', [], context)).toThrow('refused');
    expect(command).not.toHaveBeenCalled();
  });
});
