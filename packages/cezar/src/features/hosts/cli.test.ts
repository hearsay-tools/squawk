import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { HOST_CLI_USAGE, runHostCommand } from './cli.ts';

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => { out.push(line); },
      stderr: (line: string) => { err.push(line); },
    },
  };
}

describe('hsq host CLI (add | list | remove, hearsay-tools/squawk#4537)', () => {
  afterEach(cleanStoreRoots);

  it('prints help without resolving or creating a home', async () => {
    const { out, err, io } = captureIo();
    let homeCalled = false;
    const code = await runHostCommand(['--help'], {}, {
      ...io,
      home: () => { homeCalled = true; throw new Error('should not touch home'); },
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toBe(HOST_CLI_USAGE);
    expect(err).toEqual([]);
    expect(homeCalled).toBe(false);
  });

  it('adds, lists and removes hosts in both human and --json formats', async () => {
    const home = Home.sandbox(storeRoot());

    const empty = captureIo();
    expect(await runHostCommand(['list'], {}, { ...empty.io, home: () => home })).toBe(0);
    expect(empty.out.join('\n')).toContain('no hosts saved');
    expect(existsSync(home.hosts)).toBe(false);

    const add = captureIo();
    expect(await runHostCommand(
      ['add', 'Gpu.Box', '--id', 'gpu-1', '--label', 'GPU Server', '--port', '4325'],
      {},
      { ...add.io, home: () => home },
    )).toBe(0);
    expect(add.out.join('\n')).toContain('added host gpu-1 (GPU Server)');

    const list = captureIo();
    expect(await runHostCommand(['list'], {}, { ...list.io, home: () => home })).toBe(0);
    expect(list.out.join('\n')).toContain('gpu-1');
    expect(list.out.join('\n')).toContain('unreachable (not connected yet)');
    expect(list.out.join('\n')).toContain('ssh=Gpu.Box');
    expect(list.out.join('\n')).toContain('port=4325');

    const listJson = captureIo();
    expect(await runHostCommand(['list', '--json'], {}, { ...listJson.io, home: () => home })).toBe(0);
    const parsedList = JSON.parse(listJson.out.join('\n')) as {
      hosts: Array<{ id: string; label: string; state: string; reason: string; port?: number }>;
    };
    expect(parsedList.hosts).toHaveLength(1);
    expect(parsedList.hosts[0]).toMatchObject({
      id: 'gpu-1',
      label: 'GPU Server',
      state: 'unreachable',
      reason: 'not connected yet',
      port: 4325,
    });

    const remove = captureIo();
    expect(await runHostCommand(['remove', 'gpu-1'], {}, { ...remove.io, home: () => home })).toBe(0);
    expect(remove.out.join('\n')).toContain('removed host gpu-1');

    const after = captureIo();
    expect(await runHostCommand(['list', '--json'], {}, { ...after.io, home: () => home })).toBe(0);
    expect(JSON.parse(after.out.join('\n')).hosts).toEqual([]);
  });

  it('validates id grammar, refuses "local", refuses invalid ports, and refuses duplicates', async () => {
    const home = Home.sandbox(storeRoot());

    for (const argv of [
      ['add', 'box', '--id', 'local'],
      ['add', 'local'],
      ['add', 'box', '--id', 'projects'],
      ['add', 'projects'],
      ['add', 'box', '--id', 'runs-index'],
      ['add', 'runs-index'],
      ['add', 'box', '--id', 'runs-search'],
      ['add', 'runs-search'],
      ['add', 'box', '--id', 'Bad_Id'],
      ['add', 'box', '--port', '0'],
      ['add', 'box', '--port', '70000'],
      ['add', 'box', '--port', 'abc'],
      ['add'],
      ['remove'],
      ['unknown'],
    ]) {
      const cap = captureIo();
      const code = await runHostCommand(argv, {}, { ...cap.io, home: () => home });
      expect(code, argv.join(' ')).toBeGreaterThan(0);
    }

    const first = captureIo();
    expect(await runHostCommand(['add', 'mybox'], {}, { ...first.io, home: () => home })).toBe(0);
    const dup = captureIo();
    expect(await runHostCommand(['add', 'mybox'], {}, { ...dup.io, home: () => home })).toBe(1);
    expect(dup.err.join('\n')).toContain('already exists');
  });

  it('warns on corrupt hosts.json during list and refuses to overwrite it on add or remove', async () => {
    const home = Home.sandbox(storeRoot());
    const corrupt = '{ broken json';
    writeFileSync(home.hosts, corrupt, 'utf8');

    const list = captureIo();
    expect(await runHostCommand(['list'], {}, { ...list.io, home: () => home })).toBe(0);
    expect(list.err.join('\n')).toContain('Warning:');
    expect(list.out.join('\n')).toContain('no hosts saved');

    const listJson = captureIo();
    expect(await runHostCommand(['list', '--json'], {}, { ...listJson.io, home: () => home })).toBe(0);
    const jsonBody = JSON.parse(listJson.out.join('\n')) as { hosts: unknown[]; warning?: string };
    expect(jsonBody.hosts).toEqual([]);
    expect(jsonBody.warning).toBeDefined();

    const add = captureIo();
    expect(await runHostCommand(['add', 'box-1'], {}, { ...add.io, home: () => home })).toBe(1);
    expect(add.err.join('\n')).toContain('Refusing to overwrite');

    const remove = captureIo();
    expect(await runHostCommand(['remove', 'box-1'], {}, { ...remove.io, home: () => home })).toBe(1);
    expect(remove.err.join('\n')).toContain('Refusing to overwrite');

    expect(readFileSync(home.hosts, 'utf8')).toBe(corrupt);
  });
});
