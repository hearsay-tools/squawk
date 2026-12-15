# Deliver cockpit items as data
Status: active

## Goal

Deliver [the two places](2026-12-15-cockpit-items.md) for hearsay-tools/squawk#5382 on one integration branch. Each slice has a child issue. No saved data migration is needed. A revert restores the old rendering.

## Plan

| Slice | Work | Evidence |
| --- | --- | --- |
| S0 | Land the spec and plan. Link the child issues to the epic. | Check both item shapes, default placement and restore cases against the existing shell. |
| S1 | Add staged registration, contract validation, health navigation, the project task read and typed client. | Exercise invalid, blank, oversized and duplicate items, route ownership, setup rollback, absent tasks and provider failure. |
| S2 | Register navigation in the three features. Replace shell lists and availability props, including saved locations and mobile More. | Check order, icons, labels, keyboard selection, nested routes, phone grouping, host changes, empty and stale replies. |
| S3 | Register the automation line. Render task lines in Workflow and refresh with the run. | Cover enabled, disabled and absent plugins, no steps, failed providers, task switches and reconnect. |
| S4 | Exercise the built cockpit with isolated plugin folders. Record the ADR, plugin guide, remaining roadmap places and completion. | Check default and absent views, open external Reports, then see and follow a second plugin's link and see its task line. |

S2 and S3 use S1. Keep their changes to Automations in separate modules and integrate setup in one place. S4 checks both together. Review desktop and 360×640 screenshots in light and dark themes. Check focus, reduced motion and touch targets. Run the repository checks on the integrated commit and record remaining findings in the PR.
