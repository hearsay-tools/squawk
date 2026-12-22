/** Repository-relative paths. Only the top-level screen-src of each feature is browser code. */
export const featureDir = 'packages/cezar/src/features/';
export const isScreenSource = (file: string): boolean => {
  const path = featurePath(file);
  return path.startsWith(featureDir) && /^[^/]+\/screen-src\//.test(path.slice(featureDir.length));
};

/**
 * Rules know a feature by its folder. A feature in its own package, `plugins/<id>/`, gets the same
 * rules through the path its file would have there: `src/screen/` and `.tsx` tests are browser
 * code, all other files in `src/` and `test/` are server code. Other paths stay as they are. Use
 * the result to choose rules only; resolve an import against the real path.
 */
export function featurePath(file: string): string {
  const [, id, folder, rest] = /^plugins\/([^/]+)\/(src|test)\/(.*)$/.exec(file) ?? [];
  if (id === undefined || rest === undefined) return file;
  if (folder === 'test' && rest.endsWith('.tsx')) return `${featureDir}${id}/screen-src/${rest}`;
  return `${featureDir}${id}/${folder === 'src' ? rest.replace(/^screen\//, 'screen-src/') : rest}`;
}

export const cockpitSource = (file: string): boolean => file.startsWith('packages/web/src/') || isScreenSource(file);
export const cockpitRoute = (file: string): boolean => file.startsWith('packages/web/src/routes/') || isScreenSource(file);

/** Existing baselines use web-relative keys. Screen paths must not inherit those exemptions. */
export const cockpitKey = (file: string): string => file.replace(/^packages\/web\/src\//, '');
