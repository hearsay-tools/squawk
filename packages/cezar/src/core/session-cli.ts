import { parseArgs } from 'node:util';
import { z } from 'zod';
import { DelegationPolicyError } from './delegation-error.ts';
import { productEnv } from './product-env.ts';
import { sessionBearerToken, sessionEndpoint } from './session-http.ts';

export type SessionCliValues = Record<string, string | boolean | string[] | undefined>;
export const stringFlag = { type: 'string' } as const;
export const repeatedFlag = { type: 'string', multiple: true } as const;

export class SessionCliError extends Error {}

/** Parse a non-negative CLI integer option, throwing `SessionCliError` on non-digit text. */
export function parseCliInteger(operation: string, flag: string, value: SessionCliValues[string]): number | undefined {
  if (value === undefined) return;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new SessionCliError(flag === 'timeout-seconds'
      ? `${operation} --${flag} must be an integer between 1 and 7200`
      : `${operation} has invalid --${flag}`);
  }
  return parsed;
}

/** Return the option arguments before `--` (excluding the subcommand name at index 0). */
export function optionArguments(argv: string[]): string[] {
  const end = argv.indexOf('--');
  return argv.slice(1, end < 0 ? undefined : end);
}

/** Write a JSON `invalid_input` usage failure to stdout and return exit code 64. */
export function cliUsageFailure(error: string): number {
  console.log(JSON.stringify({ code: 'invalid_input', error }));
  return 64;
}

/** Assert the exact positional count for a session CLI operation. */
export function expectPositionals(operation: string, positionals: string[], count: number): void {
  if (positionals.length === count) return;
  throw new SessionCliError(positionals.length > count ? `${operation} has extra argument` : `${operation} is missing a positional`);
}

/** Format a CLI parsing or Zod validation failure into a user-facing message. */
export function formatSessionCliError(
  error: unknown,
  operation: string,
  flagName: (path: PropertyKey[]) => string,
  fallback: string,
): string {
  if (error instanceof SessionCliError) return error.message;
  if (error instanceof z.ZodError) {
    const missing = error.issues.filter(issue => issue.code === 'invalid_type' && issue.message.includes('undefined'));
    if (missing.length) return `${operation} is missing ${missing.map(issue => flagName(issue.path)).join(' and ')}`;
    const first = error.issues[0];
    if (first?.path[0] === 'timeoutSeconds') return `${operation} --timeout-seconds must be an integer between 1 and 7200`;
    return first ? `${operation} has invalid ${flagName(first.path)}` : fallback;
  }
  if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const unknown = error.message.match(/Unknown option ['"]([^'"]+)['"]/);
    return `${operation} has extra argument ${unknown?.[1] ?? 'flag'}`;
  }
  return fallback;
}

/** Resolve the loopback session origin and bearer token from the session environment. */
export function resolveSessionOriginAndToken(env: NodeJS.ProcessEnv): { origin: string; token: string } {
  try {
    return {
      origin: sessionEndpoint(productEnv('DELEGATION_URL', env)).origin,
      token: sessionBearerToken(productEnv('DELEGATION_TOKEN', env)),
    };
  } catch {
    throw new DelegationPolicyError('unavailable_transport', 'Delegation session is unavailable');
  }
}

export interface SessionCliRunOptions {
  argv: string[];
  options: NonNullable<Parameters<typeof parseArgs>[0]>['options'];
  help: () => string;
  formatError: (error: unknown) => string;
  execute: (args: {
    values: SessionCliValues;
    positionals: string[];
    setToken: (token: string) => void;
    print: (value: unknown, stderr?: boolean) => void;
  }) => Promise<number>;
}

/** Shared CLI harness for session commands: redacted JSON printing, `parseArgs` with `--help`, and error formatting. */
export async function runSessionCliOperation({ argv, options, help, formatError, execute }: SessionCliRunOptions): Promise<number> {
  let token: string | undefined;
  const print = (value: unknown, stderr = false) => {
    const json = JSON.stringify(value);
    (stderr ? console.error : console.log)(token ? json.replaceAll(token, '[REDACTED]') : json);
  };
  try {
    const { values, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      strict: true,
      options: { help: { type: 'boolean', short: 'h' }, ...options },
    });
    if (values.help) {
      console.log(help());
      return 0;
    }
    return await execute({
      values: values as SessionCliValues,
      positionals,
      setToken: next => { token = next; },
      print,
    });
  } catch (error) {
    print(error instanceof DelegationPolicyError
      ? { code: error.code, error: error.message }
      : { code: 'invalid_input', error: formatError(error) });
    return 1;
  }
}
