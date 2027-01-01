import { sealTestRunners } from './runner-registry.testkit.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// No built-in runner keeps its providers in YAML; the fixture stands for a plugin runner that does.
const yamlRunner = { ...fixtureRunner, env: { ...fixtureRunner.env,
  providerKeyFiles: [{ path: 'models.yml', format: 'yaml' as const, collection: ['providers'], fields: ['apiKey'] }] } };
sealTestRunners(codexRunner, opencodeRunner, yamlRunner);
import { discoverProviderKeyNames } from './provider-key-names.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function home(): string {
  const root = mkdtempSync(join(tmpdir(), 'cez-provider-key-names-'));
  roots.push(root);
  return root;
}

describe('discoverProviderKeyNames', () => {
  it('reads only runner-owned provider fields and preserves exact names', () => {
    const root = home();
    writeFileSync(join(root, 'config.toml'), [
      '[model_providers.custom]',
      'env_key = "Custom_Provider_Key"',
      '',
      '[model_providers.literal]',
      'env_key = "value with spaces"',
    ].join('\n'));
    expect(discoverProviderKeyNames('codex', root)).toEqual(['Custom_Provider_Key']);
  });

  it('requires the OpenCode environment marker and does not use literal or command-like values', () => {
    const root = home();
    writeFileSync(join(root, 'opencode.jsonc'), `{
      // This text contains comma,} and must stay a string.
      "provider": {
        "custom": { "options": { "apiKey": "{env:Custom_OpenCode_Key}" } },
        "literal": { "options": { "apiKey": "literal-value" } },
        "command": { "options": { "apiKey": "{command:echo secret}" } }
      }
    }`);
    expect(discoverProviderKeyNames('opencode', root)).toEqual(['Custom_OpenCode_Key']);
  });

  it('reads provider fields from a YAML file', () => {
    const root = home();
    writeFileSync(join(root, 'models.yml'), 'providers:\n  custom:\n    apiKey: CUSTOM_YAML_KEY\n  literal:\n    apiKey: value with spaces\n');
    expect(discoverProviderKeyNames('fixture', root)).toEqual(['CUSTOM_YAML_KEY']);
  });

  it('rejects linked homes and linked config files', () => {
    const root = home();
    const real = join(root, 'real'); mkdirSync(real);
    writeFileSync(join(real, 'config.toml'), '[model_providers.custom]\nenv_key = "CUSTOM_KEY"\n');
    const linkedHome = join(root, 'linked-home'); symlinkSync(real, linkedHome, 'dir');
    expect(discoverProviderKeyNames('codex', linkedHome)).toEqual([]);

    const account = join(root, 'account'); mkdirSync(account);
    symlinkSync(join(real, 'config.toml'), join(account, 'config.toml'));
    expect(discoverProviderKeyNames('codex', account)).toEqual([]);
  });

  it('rejects a valid declaration in an oversized file', () => {
    const root = home();
    writeFileSync(join(root, 'config.toml'), '[model_providers.custom]\nenv_key = "CUSTOM_VAR"\n#' + 'x'.repeat(1024 * 1024));
    expect(discoverProviderKeyNames('codex', root)).toEqual([]);
  });

  it('rejects malformed JSON and requires the environment marker on a direct apiKey', () => {
    const root = home();
    writeFileSync(join(root, 'opencode.json'), '{ not json');
    expect(discoverProviderKeyNames('opencode', root)).toEqual([]);
    writeFileSync(join(root, 'opencode.json'), `{"provider":{"custom":{"apiKey":"{env:CUSTOM_KEY}"}}}`);
    expect(discoverProviderKeyNames('opencode', root)).toEqual(['CUSTOM_KEY']);
    writeFileSync(join(root, 'opencode.json'), `{"provider":{"custom":{"apiKey":"CUSTOM_KEY"}}}`);
    expect(discoverProviderKeyNames('opencode', root)).toEqual([]);
  });
});
