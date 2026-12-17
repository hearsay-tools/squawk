export function e2eBuildEnabled(value: string | undefined): boolean {
  return value === '1' || value === 'true'
}

/** A deployment meta tag wins over the API origin selected at build time. */
export function resolveBuildApiBase(meta: string | null | undefined, apiBase: string | undefined): string {
  return meta?.trim() || apiBase || ''
}
