import { lstat, open, readFile } from 'node:fs/promises';
import { expect } from 'vitest';

/**
 * Hold the current receipt open across `action` and prove it was replaced by rename, not rewritten in place:
 * the held descriptor still reads the old bytes from an unlinked inode while the path reads the new receipt.
 * An inode-number comparison alone is not proof, because the file system may reuse a freed inode.
 */
export async function expectReplacedByRename<T>(path: string, action: () => Promise<T>): Promise<T> {
  const before = await readFile(path, 'utf8');
  const held = await open(path, 'r');
  try {
    const result = await action();
    expect(await held.readFile('utf8')).toBe(before);
    expect((await held.stat()).nlink).toBe(0);
    expect((await lstat(path)).ino).not.toBe((await held.stat()).ino);
    expect(await readFile(path, 'utf8')).not.toBe(before);
    return result;
  } finally {
    await held.close();
  }
}
