# Cleanup review

The coordinator's review is the campaign's scope gate. When the Phase 2
coordinator of hearsay-tools/cezarion#2051 skipped the diff reads, it rewrote 8 refactor squash
subjects on main as feat. With the reads, every rebased patch matched the
reviewed one.

## Commit review

For each commit, as it lands:

- The changed names match the issue's list. Each extra helper or constant has a
  reason.
- Moved bodies are verbatim. Read the removed and the added hunk of at least two
  bodies side by side, and every non-verbatim hunk in full, comments included.
- Every removed doc-comment line reappears at the code's new home (grep it).
- Every seam the issue names still exists: delegators, getters, calls routed
  through the facade.
- A dropped promise (`void x()`) still gets an `async` wrapper, so a rejection
  keeps reaching Node's unhandled-rejection path.
- No new blank-line padding, no wrong length pin, no missing direct import.

Send all findings for one commit as one `hsq message request`.

## Mutation review

Workers who kill mutants have proposed fake kills, dead-code deletions and
equivalent entries with reasons that sounded right. In
hearsay-tools/squawk#3624, an independent reviewer overturned 9 deletions and
about 14 equivalence claims. The coordinator had already approved 2 of the
false entries. For each mutation commit:

- Each new or changed stub, fixture and response matches real server, browser
  or file system output, and the PR names its source. Reject a removed field
  that the real response returns. Reject invented padding, size or timing.
- An input the product can produce kills each killed mutant.
- Each deletion and each new `.github/mutants/equivalent/` entry has the
  mutation brief's item 6 record: every listed input and its outcome. Check each
  outcome against the code. A reason that names none of the inputs is
  incomplete.
- Reject an equivalent entry on a boundary or contract check.
- Approve each deletion in writing, and name the inputs that were checked.

## Standard answers

Workers ask about every helper and constant the issue does not name. These
answers held across hearsay-tools/cezarion#2051:

- A constant the facade still reads: pass it as a constructor value.
- A helper local to the facade: pass it as a host callback.
- A private constant only the moved code reads: move it.
- A pure helper that several modules need: move it to the lowest module that
  all of them import.
- A member a test calls, spies on or reaches unbound from the prototype: keep a
  delegator on the facade (find the callers with grep).
- A module-namespace `vi.spyOn` is process-wide: keep a per-instance facade seam
  when a fixture stubs one instance.
- A length pin: make room by a verbatim move to a sibling module, never by
  joining lines. `node packages/cezar/src/lint/file-length.ts headroom <path>`
  prints the lines left. A local `npm run lint` lowers the pin; commit it. After
  a rebase, start from main's pin.

## Scope acceptance

At the current head, confirm only the issue's files, named test files and
necessary length baseline changed. Compare changed names and exports with the
approved list; record a reason for each extra. Grep every required seam at that
head. Every non-verbatim hunk needs your written approval and an order table in
the body. The Verification claim (verbatim or risky) must match the diff.

Done when every commit through the head satisfies this review and each finding
is resolved. Record that head and evidence for the campaign's landing step.
