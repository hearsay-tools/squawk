# Cockpit Web UI (`packages/web`)

Enforced rules (`cez/design-guardian`, `cez/card-2-contrast`, `cez/page-shell-override`, `cez/button-size-override`, `cez/touch-target-spacing`, `cez/use-data-primitives`, `cez/raw-query-setter`, `cez/attention-bucket-compare-outside-owner`, `cez/automations-capability-read-outside-owner`, `cez/capability-read-outside-owner`, `cez/live-transport-outside-owner`, `cez/runner-id-branch`, `cez/runner-roster-literal`, and `packages/web/src/styles/token-contrast.test.ts`) are not restated here.

## Irreducible UI and accessibility rules

- **Testing layers:** Keep `motion-safe:` / `motion-reduce:` checks in unit tests, forbidden-class checks in lint, and layout/hit-area/computed-contrast checks in browser E2E (`packages/web/e2e/touch-targets.e2e.ts`, `packages/web/e2e/contrast.ts`). Never assert `min-h-11` in jsdom.
- **External touch & contrast constraints:** Maintain >= 44x44 CSS px touch targets (24px `diff-gutter` exception), >= 16px editable inputs (prevents iOS Safari auto-zoom), visible solid focus rings in `forced-colors`, and >= 4.5:1 small text / 3:1 icon contrast on rendered dynamic or translucent surfaces (static `cez/card-2-contrast` cannot see runtime-composed classes).
- **Settings save UX:** Pickers and toggles save immediately with a `SavedCue`; text fields register with the sticky save bar (`settings-save-bar`). Never add duplicate standalone Save buttons inside settings sections.
- **Activity view:** Keep reduced-motion support, suppress motion on the first snapshot, and restrain `aria-live` announcements so live ticks do not spam screen readers.
- **GitHub list:** Keep no inline detail pane beside the GitHub list; navigate to item views/routes.
- **HTML reports:** `HtmlReportFrame` renders in a nested opaque sandboxed iframe (`ADR 0057`); never mutate report DOM from the cockpit.
- **Virtualized lists (`virtua`):** Do not write `ul > li` or `li + li` CSS selectors on virtualized list containers (virtua injects wrapper elements).
- **Unsent drafts:** Register unsent form/composer drafts with `useUnsentDraft` (`packages/web/src/lib/version-reload.ts`) so server-upgrade reloads do not discard user text.
