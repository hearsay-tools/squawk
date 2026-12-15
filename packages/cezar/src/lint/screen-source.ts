/** Repository-relative paths. Only the top-level screen-src of each feature is browser code. */
export const featureDir = 'packages/cezar/src/features/';
export const isScreenSource = (file: string): boolean =>
  file.startsWith(featureDir) && /^[^/]+\/screen-src\//.test(file.slice(featureDir.length));

export const cockpitSource = (file: string): boolean => file.startsWith('packages/web/src/') || isScreenSource(file);
export const cockpitRoute = (file: string): boolean => file.startsWith('packages/web/src/routes/') || isScreenSource(file);

/** Existing baselines use web-relative keys. Screen paths must not inherit those exemptions. */
export const cockpitKey = (file: string): string => file.replace(/^packages\/web\/src\//, '');
