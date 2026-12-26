# Write a Squawk plugin

This guide goes from an empty repository to a released plugin. It is for people and for agents. The
[plugin reference](plugins.md) has the details of each part.

## Before you start

You need Node.js 24.21 or later, npm, Git, a GitHub account, and an npm account for the release.

> **Squawk versions.** `hsq plugins build`, `check`, `compat` and `inspect` are not in the stable version 0.20.0. They
> are in the `dev` and `nightly` builds. The template installs such a build in its `node_modules`, so run these commands
> there with `npx hsq`. To use them outside a plugin, run `npx -p @hearsay-tools/squawk@nightly hsq plugins --help`.
> `hsq plugins compat` cannot test your plugin with 0.20.0, because that version has no `build` and no test cockpit.
> The page **Settings → Plugins** is not in 0.20.0 either.

A plugin runs inside Squawk, with all of its permissions and logins. Read
[what the trust step protects against](plugins.md#trust-a-plugin-runs-as-squawk).

## Make your repository

1. Open the [plugin template](https://github.com/hearsay-tools/squawk-plugin-template) and select **Use this template**.
   Or use the GitHub CLI:

   ```bash
   gh repo create my-squawk-plugin --public --clone --template hearsay-tools/squawk-plugin-template
   cd my-squawk-plugin
   ```

2. Run the checks. They pass before you change a file:

   ```bash
   npm ci
   npm run check
   npx playwright install chromium
   npm run test:browser
   ```

3. Change the names. The template's
   [README](https://github.com/hearsay-tools/squawk-plugin-template#first-steps) lists each value. Two plugins with the
   same id, route or saved key do not work together.

`AGENTS.md` in your repository has the commands, the layout and the rules.

## Choose what to add

[What a plugin can add](plugins.md#what-a-plugin-can-add) lists each part, such as a page, a route, a command or a task
badge. Your editor shows the fields of each part, because the types are in the package.

Import only the [stable entries](plugins.md#stable-and-unstable-entries). Each release can change an unstable one.

## Make a first change

This change marks each failed task with a badge.

1. In `src/index.ts`, add this to the `setup` function:

   ```ts
   api.registerCockpitTaskBadge({
     id: 'needs-look',
     order: 90,
     describe: (_project, task) => task.status === 'failed'
       ? { icon: 'zap', label: 'Needs a look', tone: 'danger' }
       : null,
   });
   ```

2. Add the test `test/badge.test.ts`:

   ```ts
   import { expect, it } from 'vitest';
   import setup from 'plugin/index.js';
   import { createPluginTestHost } from '@hearsay-tools/squawk/plugin/test';

   it('marks a failed task and no other task', async () => {
     const host = await createPluginTestHost(setup);
     try {
       await host.createProject();
       const failed = await host.seedRun({ status: 'failed' });
       const done = await host.seedRun({ status: 'done' });
       expect(await host.taskBadges(failed.id)).toMatchObject([{ label: 'Needs a look' }]);
       expect(await host.taskBadges(done.id)).toEqual([]);
     } finally {
       await host.close();
     }
   });
   ```

3. Run `npm run check`.

Make each change in this way: register the part, test it, run the checks. Then remove the parts of the example that you
do not need.

## Test it

| Test | Finds | Command |
| --- | --- | --- |
| Server, `test/*.test.ts` | Errors in routes, commands, saved data and task items | `npm test` |
| Screen, `test/*.test.tsx` | Errors in a page or a component, without a cockpit | `npm test` |
| Browser, `test/browser/` | Errors that a user sees in a real cockpit with your plugin installed | `npm run test:browser` |
| Package | Files that are missing or that an install refuses | `npm run check:package` |

`npm run check` runs all of them except the browser test. The reference describes the
[test tools](plugins.md#test-a-plugin-package).

To test with another Squawk, name a version or a tag of npm:

```bash
npx hsq plugins compat --squawk nightly
npm ci
```

`hsq plugins compat` works only with npm. It replaces the Squawk in `node_modules`, and `npm ci` goes back to yours.

## Try it in your Squawk

Install the plugin from its folder. It does not have to be on npm. Do this in a terminal of your computer: `install`,
`update` and `remove` refuse to run inside a Squawk task.

1. In the folder of your plugin, build it and install it in the Squawk that you use:

   ```bash
   npm run build
   hsq plugins install .
   ```

2. Squawk shows the package and its digest, and asks `Trust and install plugin "my-squawk-plugin"? [y/N]`. Answer `y`.
3. Restart `hsq serve`. Then `hsq plugins` lists your plugin as `installed` with the parts that it adds, or the reason why
   Squawk skipped it.
4. Open a project in the cockpit. The **Ground** menu has the page of your plugin. In the template, it is **Notes**.

After a change, build again, update the plugin and restart `hsq serve`. The id is the package name without its scope:

```bash
npm run build
hsq plugins update my-squawk-plugin
```

`hsq plugins remove my-squawk-plugin` removes the plugin. It keeps the data that the plugin saved.

## Release it

Release your plugin on npm. Users then install a built package, and can ask for a range of versions.

1. In `package.json`, keep the keyword `squawk-plugin`, set `repository` to your repository, and set `engines.squawk` to
   the versions that your plugin works with. The Marketplace of Squawk reads them from the version that you publish.
2. On GitHub, make your repository public and add the topic `squawk-plugin`. People find a package by the keyword and a
   repository by the topic:

   ```bash
   gh repo edit --add-topic squawk-plugin
   ```

3. Follow [Release](https://github.com/hearsay-tools/squawk-plugin-template#release) in the template's README. It has the
   setup of npm, which you do once, and the steps for each version.
4. Look at the published package, as a user does:

   ```bash
   npx hsq plugins inspect @scope/my-squawk-plugin --name release-check
   ```

   `inspect` refuses a plugin that is already installed, such as the one from your folder. With `--name`, the package gets
   another id in this command only. Users do not need it.
5. [Check your entry in the Marketplace](#check-your-entry-in-the-marketplace).

Users install it with `hsq plugins install @scope/my-squawk-plugin`. To accept only the files that they reviewed, they add
`--expect-digest` with the digest that `inspect` shows
([Review a package](plugins.md#review-a-package-before-you-install-it)).

**Without npm,** users can install the default branch of your repository:

```bash
hsq plugins install git+https://github.com/<owner>/<repository>.git
```

Squawk builds nothing, so commit the built files: remove `dist/` from `.gitignore`, and commit `dist/` after each build. The
repository must have no symlink. If your plugin has runtime `dependencies`, also commit them in `node_modules/`.

## Check your entry in the Marketplace

1. Open **Settings → Plugins** in a cockpit that runs a `dev` or `nightly` build, and select the tab **Marketplace**.
2. Type the full name of your package in **Search plugins**. For a plugin that is only on GitHub, type the name of the
   repository.
3. Compare your entry with this table:

| The entry shows | Meaning |
| --- | --- |
| **Compatible** | `engines.squawk` accepts the Squawk of this cockpit |
| **Not compatible** | `engines.squawk` does not accept the Squawk of this cockpit, or is missing or not valid. The entry says which. It has no install command |
| **Not checked** | Squawk could not read the details of the plugin. The entry keeps its install command, and the review before the install does the checks |
| **This repository has no built files.** | Source only: the entry is a repository, and Squawk cannot install it. It has no install command |
| **Official** | The npm name starts with `@hearsay-tools/`, or the repository belongs to `hearsay-tools` and is not a fork |
| **Third-party** | Every other plugin. No field of your `package.json` changes this. The user must select **I trust the author of this plugin** before the install |
| The links **npm** and **GitHub** | The package and the repository are one entry |

**One entry for npm and GitHub.** A package and its repository become one entry when each names the other:

- `repository` in the published `package.json` is the address of the GitHub repository, without a path to a folder or a
  branch.
- `name` in the `package.json` at the root of the default branch is the name of the npm package.

The one entry installs from npm, so the repository needs no built files. If one of the two names is missing or wrong, the
page shows two entries. The entry of the repository is then often source only, because the template does not commit
`dist/`.

**Source only.** Squawk reads the default branch of a repository that is not one entry with a package. The repository is
source only in each of these cases:

- It has no `package.json` at its root, or that file has no valid `name` or `version`.
- The entry file that `package.json` names is not in the repository. Without a name, it is `index.mjs` or `index.js`.
- The entry file is not a `.js` or `.mjs` file, for example `src/index.ts`.

To make such a plugin installable, publish it on npm or commit the built files, as [Without npm](#release-it) describes.

**When the entry appears.** npm and GitHub must first add your plugin to their own search. Squawk then keeps the full list
for 15 minutes and the result of each search for 5 minutes, so a new entry can take that long to appear. When a saved
result is older, the page shows it and reads a new one in the background. Squawk reads the details of a plugin again for
each new version on npm and each push to GitHub. Without one, it reads them again after 24 hours.

**If the entry is missing,** look for a line such as **npm did not answer.** or **GitHub did not answer.** above the list.
It gives the time of the next try. Then check these points:

- The keyword is in the version that npm shows as the latest, and the package is public.
- The repository has the topic, is public and is not archived. The search of GitHub also leaves out forks.
- **All** is selected, and **Compatible only** is off.

The list holds at most 100 packages and 100 repositories. A search also finds the others.

## Move to a new Squawk

The workflow **Daily** of the template tests your plugin with the newest `dev`, `nightly` and `latest` builds. When it
fails, or when you want a newer part of Squawk:

1. Install the Squawk that you want to build with:

   ```bash
   npm install --save-dev --save-exact @hearsay-tools/squawk@nightly
   ```

2. Run `npm run check`. When a library such as React does not fit the cockpit of that Squawk, the check names it and
   prints the command that installs the correct version.
3. Run `npm run test:browser`.
4. Set `engines.squawk` in `package.json` to the versions that your plugin works with. Squawk does not load the plugin in
   another version. The reference explains [how prerelease builds match](plugins.md#stable-and-unstable-entries).
5. Release a new version of the plugin.

## Work with an agent

Give the agent your repository and this guide. Inside a Squawk task it can build, check, inspect and run all tests. The
browser test starts its own cockpit with an empty home. The agent cannot install the plugin in your Squawk, and only you
can approve a release.
