import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import { stripJsonComments } from '../agent-config/jsonc.ts';
import type { ConfigFormat } from './runner-config-files.ts';

/** Remove JSONC trailing commas without touching commas inside string values. */
function stripJsonTrailingCommas(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const character = input[index]!;
    if (inString) {
      out += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      out += character;
      continue;
    }
    if (character === ',') {
      let next = index + 1;
      while (/\s/.test(input[next] ?? '')) next++;
      if (input[next] === '}' || input[next] === ']') continue;
    }
    out += character;
  }
  return out;
}

export function parseConfigContent(content: string, format: ConfigFormat): unknown {
  if (format === 'toml') return parseToml(content);
  if (format === 'yaml') return parseYaml(content);
  return JSON.parse(format === 'jsonc' ? stripJsonTrailingCommas(stripJsonComments(content)) : content);
}
