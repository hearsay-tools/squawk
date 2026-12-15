# Let plugins describe cockpit items as data

## Context

Squawk builds the cockpit before a host operator adds a plugin. A feature flag can hide a
link compiled into the shell but cannot add a new one. The Reports copy-out test already
checks its HTTP routes. It must also check that the host copy supplies the same navigation.

## Decision

Use two registrations on the same plugin API for bundled and host features. Validate setup
as a unit and seal the registry at boot. Only data crosses the server boundary. The cockpit
owns rendering, icons, focus, routing and mobile layout.

- `registerCockpitNavigation` contributes `{ id, scope, label, icon, order, mobile?, target }`.
  An optional server predicate controls visibility. Send visible items with health, not a
  second list inferred from capability flags. Keep the project and workspace entries distinct
  even when both use the same page. Order by number then ID. A separate phone placement keeps
  the order of tabs and More independent of the desktop order.
- `registerCockpitTaskLine` supplies an ID and a synchronous function of task facts and the
  host environment. `GET /runs/:id/cockpit-items` returns `{ lines: [{ id, text, link? }] }`.
  A link contains a label and target. A null result omits the line. A bad result or exception
  affects only that provider. Project the saved facts at read time rather than persisting
  display strings: an automation can be switched off after the task finishes.
- A target has a kind and path. A page is a known cockpit destination. A route is a literal
  GET handler from the same plugin setup, opened separately. Neither target embeds a component
  or accepts an arbitrary URL. See the [schemas](../../packages/contract/src/cockpit-items.ts)
  for bounds and the [plugin guide](../plugins.md#cockpit-items) for an example.

## Consequences

A missing plugin leaves no items. A disabled Automations plugin still contributes provenance
but no link. Switching hosts changes the source of navigation; switching tasks changes the
source of lines. Existing pages still ship in the cockpit. Rich screens and lists remain
separate decisions (hearsay-tools/squawk#5381). This does not change the host operator's
trust in installed server code under [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md).
