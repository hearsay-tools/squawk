import { productEnv } from '../../core/product-env.ts';
/** Live preview is on when unset or exactly `1`. */
export function previewToolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = productEnv('PREVIEW', env);
  return value === undefined || value === '1';
}
