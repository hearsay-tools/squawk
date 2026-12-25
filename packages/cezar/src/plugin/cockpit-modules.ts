/**
 * The modules that the cockpit supplies to a plugin screen, from its browser import map (ADR 0083
 * section 2). A screen bundles every other module that it imports.
 */
export const COCKPIT_MODULES: readonly string[] = ['react', 'react/jsx-runtime', 'react-router', '@hearsay-tools/squawk/cockpit-kit'];

/**
 * The npm packages of those modules and of the kit. The cockpit has one copy of each, and a second copy
 * in a screen breaks its hooks, routes or queries.
 */
export const COCKPIT_LIBRARIES: readonly string[] = ['react', 'react-dom', 'react-router', '@tanstack/react-query'];
