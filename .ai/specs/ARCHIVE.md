# Archived specs and evidence
Status: done

hearsay-tools/squawk#4920 removed these from the tree: specs with status done or superseded and
their assets (`.ai/specs`), run journals (`.ai/runs`), analyses (`.ai/analysis`), benchmark reports
(`docs/benchmarks`) and most performance reports (`docs/performance`). The history keeps them.
Links to them in this repository are permalinks to the last commit that held them.

Read one, or list a folder, at that commit:

```sh
git show 39efa00d380dcaec8490a88ea8019d9a817bbec1:.ai/specs/<file>.md
git ls-tree --name-only 39efa00d380dcaec8490a88ea8019d9a817bbec1 .ai/specs/ .ai/analysis/ docs/benchmarks/
```

The area documents that hearsay-tools/squawk#4917 removed (`docs/areas`, `docs/sdlc/lint.md`,
`GLOSSARY.md`, `CONVENTIONS.md`) are at `37a06d142ce08d085db7da6bc7271eb237d6a3f5` in the same way.
They described code; read the code first.
