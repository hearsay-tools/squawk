# Pending asks (`packages/contract/src/pending-ask.ts`)

Single-projection reading and compile-time field exhaustiveness are enforced by `cez/ask-requested-read-outside-projection` (covers `.ts` and `.tsx`) and `packages/contract/src/pending-ask.test.ts`.

## Irreducible rules

- `allowFreeText` defaults to `true`. Native option-only asks set `allowFreeText: false`, visibly refuse unmatched answers, and close the native request rather than silently accepting free text.
- Unsupported native option counts cancel with a visible notice; never degrade them silently into open free-text questions.
- `hsq task status` and webhooks read `ask.requested` events through the projection, not the raw human wait row.
