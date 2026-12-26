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
      .map(({ file }, i) => `import type * as m${i} from '${file.replaceAll('\\', '/').replace(/\.d\.ts$/, '.js')}';`)
      .join('\n');
    const probe = join(scratch, 'probe.ts');
    await writeFile(probe, `${imports}\nexport type Probe = ${declarations.map((_, i) => `typeof m${i}`).join(' | ')};\n`);

    const require_ = createRequire(import.meta.url);
    const manifest = require_.resolve('typescript/package.json');
    const tsc = join(dirname(manifest), (require_(manifest) as { bin: { tsc: string } }).bin.tsc);

    const { stdout, stderr } = await execFile(
      process.execPath,
      [tsc, '--pretty', 'false', '--noEmit', '--skipLibCheck', 'false', '--strict', '--module', 'nodenext', '--target', 'es2022', probe],
      { cwd: scratch },
    ).catch((err: { stdout?: string; stderr?: string }) => ({ stdout: err.stdout ?? '', stderr: err.stderr ?? '' }));

    const output = `${stdout}${stderr}`;
    // Keep missing declarations/modules fatal everywhere. For missing exports (including
    // spelling suggestions and locally declared names), check only the bundled contract.
    const unresolved = output.split('\n').filter((line) => {
      if (line.includes('TS7016') || line.includes('TS2307')) return true;
      return /error TS(?:2305|2459|2460|2614|2694|2724):/.test(line)
        && /\/contract\/index(?:\.js)?["']/.test(line);
    });
    assert.deepEqual(
      unresolved,
      [],
      `TypeScript cannot resolve a module or bundled contract export:\n${unresolved.join('\n')}`,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
