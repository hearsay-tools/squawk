# Contributing to Squawk

This page is for a contributor from outside the project, and for the agent that works for them.
Everything here works from a fork.

## Before you start

Open an [issue](https://github.com/hearsay-tools/squawk/issues/new/choose) and agree on the change
first when it is:

- a new bundled agent runner. Whether Squawk bundles a runner is the maintainers' decision for each
  runner. You can write one without waiting for it: an
  [outside runner](docs/plugins.md#outside-runners) is a plugin in your own repository. A bundled
  runner follows [Adding a new runner](AGENT_PROTOCOL.md#adding-a-new-runner);
- a new dependency;
- a large change, or a change to how something works today.

For a small fix, open the pull request directly.

## Set up

Fork the repository, then:

```bash
git clone https://github.com/<you>/squawk.git
cd squawk
git remote add upstream https://github.com/hearsay-tools/squawk.git
git fetch upstream
git switch -c <branch> upstream/main
npm install --global pnpm@12.11.2
pnpm install --frozen-lockfile
```

You need Node 24.21 or later. [Local development](docs/development.md) explains the build, the
development servers and each script.

## Check your change

Commit your change, then run the local gate against the upstream branch:

```bash
npm run prepr -- --base upstream/main
```

It runs lint, typecheck, the clone, citation and link checks, and tests. Fix each `FAIL` line, commit
and run it again until the first line says `PASS`. It takes about 10 minutes at most without Squeal.

**Without [Squeal](https://github.com/hearsay-tools/squeal)**, the gate runs the tests closest to your
change, not all of them. Read the `NOT RUN` line: it gives the number of tests that did not run and the
command that runs them. Run that command before you open the pull request, and also the script tests:

```bash
npm test             # all Vitest tests
npm run test:unit    # the node:test files
```

**With Squeal**, a daemon runs the affected tests in the background while you edit, and the gate reads
its results. [Install it](https://github.com/hearsay-tools/squeal#install), then run `squeal start` in the
checkout.

When you change or add a runner, run its guard tests while you work:

```bash
node scripts/runner-guard-tests.mjs <runner id>
```

## Open the pull request

- Write the title as a [Conventional Commit](https://www.conventionalcommits.org/), for example
  `fix(web): keep the draft after a reload`.
- Fill in every section of the [pull request template](.github/pull_request_template.md). `gh pr create`
  with `--body` or `--fill` skips the template: copy the file, fill it in and pass it with `--body-file`.
- Put the output of `npm run prepr` under **Verification**, with the tests that you did not run.
- CI on your first pull request starts only after a maintainer approves it. Until then the local gate is
  the only check of your change.

## Steps that do not apply to you

[AGENTS.md](AGENTS.md), [SDLC.md](SDLC.md) and `docs/sdlc/` also hold the maintainers' own process. Leave
out these steps; a maintainer does them:

- recording delivery evidence (`sdlc-tools`) and running `prepr` in two phases;
- the independent review by a worker, and its review record;
- the project board, labels and the friction inbox;
- auto-merge and the merge queue.

The rule "never run tests by hand" is for checkouts with Squeal. Without it, run the commands on this page.
The code rules apply to every change: [AGENTS.md § Architecture](AGENTS.md#architecture) and the
[review rules](CODE_REVIEW.md).
