import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { realJobHelper } from '../../core/os-win-job.ts';
import { launchChromium } from './chromium.ts';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn }));

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.restoreAllMocks();
  spawn.mockReset();
});

it.each([
  ['target-missing', 'not-installed'],
  ['ready', 'exited'], // Another native error before admission.
  ['owned', 'exited'], // Chromium itself exited with the helper's failure code.
  ['helper-missing', 'exited'],
])('classifies a Windows Chromium launch with %s', async (state, kind) => {
  const root = mkdtempSync(join(tmpdir(), 'chromium-job-'));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(realJobHelper, 'call').mockImplementation(([mode]) => mode === 'probe' ? `ok ${process.execPath}` : 'absent');
  spawn.mockImplementationOnce((_file, args) => {
    writeFileSync(args[2], 'ready');
    const stdin = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    return Object.assign(new EventEmitter(), { stdin, pid: 42, unref: vi.fn(), exitCode: null, signalCode: null });
  }).mockImplementationOnce((_file, args) => {
    const child = Object.assign(new EventEmitter(), { pid: state === 'helper-missing' ? undefined : 43, stdio: [], exitCode: 126, signalCode: null });
    queueMicrotask(() => {
      if (state === 'helper-missing') child.emit('error', Object.assign(new Error('missing helper'), { code: 'ENOENT' }));
      else {
        writeFileSync(args[3], state);
        child.emit('exit', 126);
      }
      child.emit('close', 126);
    });
    return child;
  });
  try {
    await expect(launchChromium('chrome.exe', join(root, 'profile'), {})).rejects.toMatchObject({ kind });
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
