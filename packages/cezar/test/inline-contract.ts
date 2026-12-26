import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

export async function checkContractDeclarations(declarations: readonly { file: string }[]): Promise<void> {
  // `skipLibCheck` is on in every tsconfig here, which is precisely what hid the broken import.
  // The probe turns it off and imports each repointed module the way a consumer would.
  const scratch = await mkdtemp(join(tmpdir(), 'cezar-inline-contract-'));
  try {
    const imports = declarations
      .map(({ file }, i) => `import type * as m${i} from '${file.replace(/\.d\.ts$/, '.js')}';`)
      .join('\n');
    const probe = join(scratch, 'probe.ts');
    await writeFile(probe, `${imports}\nexport type Probe = ${declarations.map((_, i) => `typeof m${i}`).join(' | ')};\n`);

    const require_ = createRequire(import.meta.url);
    const manifest = require_.resolve('typescript/package.json');
    const tsc = join(dirname(manifest), (require_(manifest) as { bin: { tsc: string } }).bin.tsc);

    const { stdout, stderr } = await execFile(
      process.execPath,
      [tsc, '--noEmit', '--skipLibCheck', 'false', '--strict', '--module', 'nodenext', '--target', 'es2022', probe],
      { cwd: scratch },
    ).catch((err: { stdout?: string; stderr?: string }) => ({ stdout: err.stdout ?? '', stderr: err.stderr ?? '' }));

    const output = `${stdout}${stderr}`;
    // TS7016 = no declaration file for the module; TS2307 = cannot find the module at all. Other
    // diagnostics are not this suite's business — a strict-mode complaint inside an unrelated
    // declaration should not fail the build gate.
    const unresolved = output
      .split('\n')
      .filter((line) => line.includes('TS7016') || line.includes('TS2307'));
    assert.deepEqual(
      unresolved,
      [],
      `a repointed declaration names a module TypeScript cannot resolve:\n${unresolved.join('\n')}`,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
