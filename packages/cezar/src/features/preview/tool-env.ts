import { productEnv } from '../../core/product-env.ts';
/**
 * Live preview is on by default. `HSQ_PREVIEW` decides when it is set, else `CEZ_PREVIEW`; the
 * value is not trimmed. Unset or exactly `1` is on; `0`, empty or any other value is off, so an
 * explicit empty `HSQ_PREVIEW` wins over a legacy `CEZ_PREVIEW=1`.
 */
export function previewToolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = productEnv('PREVIEW', env);
  return value === undefined || value === '1';
}
