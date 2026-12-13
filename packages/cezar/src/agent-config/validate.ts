import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import { stripJsonComments } from './jsonc.ts';
import type { ConfigFormat } from '../core/runner-config-files.ts';

export { stripJsonComments };

/**
 * Validate format syntax only. Do not validate a vendor schema or reserialize the user’s text.
 */

export interface ValidationResult {
  ok: boolean;
  /** Human-readable parser message when `ok` is false. */
  error?: string;
}

/** Validate `content` against `format`. Markdown is always valid; empty is always valid (a new file). */
export function validateConfig(content: string, format: ConfigFormat): ValidationResult {
  if (format === 'markdown') return { ok: true };
  if (content.trim() === '') return { ok: true };
  try {
    switch (format) {
      case 'json':
        JSON.parse(content);
        return { ok: true };
      case 'jsonc':
        JSON.parse(stripJsonComments(content));
        return { ok: true };
      case 'toml':
        parseToml(content);
        return { ok: true };
      case 'yaml':
        // `parse` throws on the first error (duplicate keys and unclosed flow collections included),
        // where `parseDocument` would collect them silently.
        parseYaml(content);
        return { ok: true };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true };
}
