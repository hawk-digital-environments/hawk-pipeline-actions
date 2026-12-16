# hawk-pipeline-actions

Reusable GitHub Actions for a line-based release pipeline: changelog management,
release, hotfix, and support branch preparation, merging, version tagging, GitHub
Release creation, Docker image freshness checks, and Discord notifications —
consistently across every repository that adopts it.

Distribution is copy-based: every project owns its workflow files. This repository
ships the shared logic as actions plus a template directory
(`.ixdlab-project-pipeline-template/`) that mirrors a project repository —
`.github/workflows/`, `.github/pipeline/`, `bin/changelog` — and is copied onto
the repository root in one step. A new project can adopt the whole release cycle
from this README and the template alone.

---

## What changed in v2

| Change | What you do |
|--------|-------------|
| `trigger-release` is renamed to **`merge-and-tag`** | Edit your `uses:` line. The rename rides the migration: the copied v2 skeletons already call the new name. |
| `create-release-branch` gains `mode` (`release` \| `hotfix` \| `support`), `source-ref`, the patch version guard, and lazy `support/x.y` creation | Set `mode` instead of picking the source branch by hand. Patch versions are derived, never chosen. |
| `merge-and-tag` gains `target` (`main` or `support/x.y`, derived when omitted), the existing-tag guard, the hotfix changelog guard, and a conditional best-effort bookkeeping sync | No action needed; the guards protect you from double merges and hotfixes without changelog entries. |
| `validate-release-branch` accepts `hotfix/x.y.z` branches and rejects `support/x.y` with guidance | Run release 2 from the `hotfix/x.y.z` branch, never from the support branch. |
| `detect-version` gains the optional `line` filter for the `changelog` strategy | Only needed when several lines' changelog files coexist. |
| New action **`discover-rebuilds`** | Powers the weekly image freshness check. |
| New template directory **`.ixdlab-project-pipeline-template/`** | Copy the whole tree onto your repository root in one step — it mirrors `.github/` and `bin/`. |
| `v1` is frozen and keeps working | Consumers pin `@v1` or `@v2`; nothing changes until a project migrates. |

---

## The release model

The model is a GitFlow-derived hybrid. `main` is always the latest stable release:
release and hotfix merges advance it, and every merge is tagged. `development`
integrates the next release. Fixes are born on the newest affected line and port to
older supported lines by `cherry-pick`. Nothing ever merges an older line into a
newer one.

```
 feature PRs ──► development ──●────●────●──►   (the next release)
                                 │ cut release/3.0.0, stabilize
 main ──[2.5.4]──────[2.5.5]──────[3.0.0]──►    merge --no-ff, tag, publish
                                 └─ the bookkeeping syncs back to development once

 support/2.4 ──[2.4.6]──fix PR──[2.4.7]──►      old-line patches: fix PRs target
   (hotfix/2.4.7 cut from tag 2.4.6)            the line branch; tags land on it,
                                                never on main
```

### Branches

| Branch | Lifetime | Named after | Receives |
|--------|----------|-------------|----------|
| `main` | forever | role | release and current-line hotfix merges; the current line's tags |
| `development` | forever | role | feature pull requests for the next release |
| `release/x.y.z` | weeks | the version it produces | stabilization fixes; merged into `main`, tagged, deleted |
| `hotfix/x.y.z` | days | the version it produces | one fix; merged into its target, tagged, deleted |
| `support/x.y` | the line's support window | the line | the line's hotfix pull requests; the line's tags live here |

Naming rules:

- Branch names carry roles or lines. Tags carry versions. Nothing is renamed — a
  branch named after a version (`release/`, `hotfix/`) is short-lived and dies with
  its tag.
- A patch version is **derived** by the version guard: the line's newest patch plus
  one. A patch version is never chosen. Minor and major versions are chosen at
  release-cut time.
- Git tags are bare semver: `2.5.4`, never `v2.5.4`. Old-line tags are reachable
  from `support/x.y`, not from `main` — only the current line's tags live on `main`.

| Thing | Format | Example |
|-------|--------|---------|
| Git tag | no prefix | `2.5.4` |
| Release branch | `release/` prefix | `release/3.0.0` |
| Hotfix branch | `hotfix/` prefix | `hotfix/2.5.5` |
| Support branch | `support/` prefix | `support/2.4` |
| GitHub Release name | `v` prefix | `v2.5.4` |
| Docker image tag | no prefix | `your-org/your-image:2.5.4` |

### The three flows

**Normal release.** Cut `release/x.y.z` from `development`, stabilize, merge into
`main` with `--no-ff`, tag, publish, delete the branch. The release's bookkeeping
(changelog assembly and version bump, the prepare commit) syncs back to
`development` once — see `merge-and-tag`'s `bookkeeping-sync`.

**Current-line hotfix.** Cut `hotfix/x.y.z` from the line's newest tag, cherry-pick
the fix, merge into `main`, tag, publish, delete. The version guard enforces
`newest patch + 1`, so an accidental `2.5.0` cut from an old line cannot happen.
The fix's forward port to `development` is the default expectation — the hotfix's
bookkeeping sync is `none` by default.

**Old-line hotfix.** Same as a current-line hotfix, but the derived target is
`support/x.y` instead of `main`. The support branch is created lazily on the line's
first hotfix. The line's tags land on the support branch, keeping them out of
`main`'s history.

### The support set

- The support set is the current line plus the previous minor, plus exception lines
  where users need them. The maintainer declares it in `maintained-versions`.
- A fix ports only to supported lines where the bug exists. Worst case per
  cross-line fix: one cherry-pick per supported affected line. Unsupported users
  are told to upgrade.
- One branch per line, not per version: `2.4.5`, `2.4.6`, and `2.4.7` are one
  `support/2.4` branch with many tags.
- Retirement stops the ports and the rebuilds. The branch may be deleted; tags keep
  the history. Retirement is reversible — cut the branch again from the line's
  newest tag.

### `maintained-versions`

One file declares the supported set:
`.github/pipeline/config/maintained-versions.json`.

```json
{
    "lines": {
        "2.5": "current",
        "2.4": "supported",
        "2.3": "frozen"
    }
}
```

Rules:

- Each line maps to `current`, `supported`, or `frozen`. **Exactly one line must be
  `current`** — the consumers validate this and fail loudly on a broken file.
- Four consumers read the file: the create guard (is the line supported?), the
  `merge-and-tag` target derivation (which line is current?), the publish workflow's
  `latest` gate (is the tagged line current?), and `discover-rebuilds` (which lines
  to check).
- The maintainer edits the file when a line enters or leaves support. Leaving
  support is announced — the freeze (see [Image freshness](#image-freshness)).
- **Absence rule:** tag-triggered consumers read the file as of the tagged tree; the
  scheduled checker reads it from the default branch. If the file is absent from the
  checked-out or tagged tree, the consumer reads it from the default branch. If it
  is absent there too, the consumer treats the line as not current. `latest` is
  never claimed when the consumer cannot prove the line is current. `merge-and-tag`
  instead falls back to the version on `main` (via its `version-json` input) to
  derive the current line.
- Every tag that predates your adoption of v2 lacks the file. That is expected and
  safe: no consumer will claim `latest` or rebuild those tags from the file alone.

---

## Adopting the pipeline

A new project adopts the release cycle in one change: copy the template tree
onto the repository root, adjust the marked parts, pin `@v2`.

### 1. Secrets

| Secret | Purpose |
|--------|---------|
| `WORKFLOW_TOKEN` | A personal access token with `repo` scope. Release-path checkouts use it to push branches, tags, and merges. |
| `DOCKER_USERNAME` / `DOCKER_PASSWORD` | Registry login for the image build and push jobs. |
| `DISCORD_UPDATE_WEBHOOK_URL` | Discord webhook for the release announcement. |

> `GITHUB_TOKEN` cannot replace `WORKFLOW_TOKEN` — GitHub prevents it from
> triggering new workflow runs, so the tag push would never fire the publish
> workflow.
>
> **IMPORTANT**
> In all repositories of `hawk-digital-environments` you already have access to an
> organization secret called `WORKFLOW_TOKEN`, meaning you have no setup to do!

### 2. Copy the template

The template mirrors a repository layout, so adoption is one copy. From your
repository root, with a checkout of `hawk-pipeline-actions` available:

```bash
cp -r <actions-checkout>/.ixdlab-project-pipeline-template/. .
```

Then review the diff before committing. The template's own `README.md` is its
documentation, not a project file — restore your project's README after the
copy, or skip that one file. Drop the workflows you do not use yet — you can
adopt the release flows one at a time.

The skeletons are deliberately thin. The designated parts carry the placeholders
below; everything else works as copied.

### 3. Replace the placeholders

| Placeholder | Meaning |
|-------------|---------|
| `<image>` | The Docker image your publish workflow pushes, e.g. `digitalenvironments/hawki` — no registry prefix unless you use one, no tag |
| `<docs-base-url>` | Base URL of your documentation site, e.g. `https://docs.example.com` |
| `<version-json path>` | Repository-relative path to the JSON file carrying your `"version"` key, e.g. `config/hawki_version.json` |
| `<changelog-dir>` | Your changelog directory (default `_changelog`) |
| `<dockerfile-target>` | The Dockerfile stage that carries your test suite — must be `app_test` |
| `<test-image-name>` | Local tag for the built test image, e.g. `my-app-test` |

### 4. Create `maintained-versions.json`

Copy `.github/pipeline/config/maintained-versions.example.json` to
`.github/pipeline/config/maintained-versions.json` and declare your set — the
current line, any supported older lines, and nothing else:

```json
{
    "lines": {
        "2.5": "current"
    }
}
```

### 5. Add the `app_test` Docker target

The CI gate and the release workflow run your test suite inside a Docker target
named `app_test`. Add it beside your production target, from the same runtime base:

```dockerfile
FROM app_root AS app_test
COPY --chown=www-data:www-data . .
RUN composer install --no-interaction --no-progress --prefer-dist
```

The contract is "a target named `app_test` that runs the suite". It carries
sources, the full dependency install with dev dependencies, and test-only tooling;
production never sees this layer. Only the run command differs per project.

### 6. Changelog seed files

Add the changelog directory with the two working files
(see [Changelog convention](#changelog-convention) for the file contents and the
processing rules). Then create the fragment directories: run
`bin/changelog add "first-entry"` once and fill the fragment — or delete the
file, the directory and its `.gitignore` stay — or create `_changelog/next/`
and `_changelog/next-upgrade/` by hand, each with the `.gitignore` pattern from
[Fragment mode](#fragment-mode). Creating `next/` switches the repository to
fragment mode.

### 7. Pin to `@v2`

Reference the actions by tag rather than `@main` so pipeline updates reach you only
when you move the pin:

```yaml
uses: hawk-digital-environments/hawk-pipeline-actions/create-release-branch@v2
```

### 8. Branch protection

| Branch | Protection |
|--------|------------|
| `main` | Pull requests only; the gate's aggregation check required |
| `development` | Pull requests only; the gate's aggregation check required |
| `support/x.y` | Pull requests only; the gate's aggregation check required |
| `release/**`, `hotfix/**` | Wildcard patterns with the same required check |

`WORKFLOW_TOKEN` needs a bypass on `release/**`, `hotfix/**`, and action-created
`support/x.y` branches: `Release 1 · Create branch` pushes those branches directly,
before any pull request exists.

---

## The template directory

```
.ixdlab-project-pipeline-template/
├── README.md
├── .github/
│   ├── workflows/
│   │   ├── pr-gate.yml
│   │   ├── create-release-branch.yml
│   │   ├── trigger-release.yml
│   │   ├── publish-version.yml
│   │   ├── check-and-rebuild-supported.yml
│   │   ├── rebuild-existing-image.yml
│   │   └── publish-documentation.yml
│   └── pipeline/
│       ├── actions/
│       │   └── run-test-suite/
│       │       └── action.yml
│       └── config/
│           └── maintained-versions.example.json
└── bin/
    └── changelog
```

| File | What it does | Placeholders |
|------|--------------|--------------|
| `README.md` | Per-file notes for the template itself | — |
| `.github/workflows/pr-gate.yml` | The pull-request gate: change detection, conditional suite jobs, aggregation check. Adjust the path filters and the job list to your project. | `<dockerfile-target>`, `<test-image-name>` (through the partial it calls) |
| `.github/workflows/create-release-branch.yml` | Manual dispatch that calls `create-release-branch@v2` with `version`, `mode`, and `source-ref` inputs. Pins `next-template`/`next-upgrade-template` to the repository's own skeletons. | `<version-json path>`, `<changelog-dir>` |
| `.github/workflows/trigger-release.yml` | Manual dispatch run from the branch being released: validate, run the suite and a Docker build test, then `merge-and-tag@v2`. The file keeps its v1 name; the action it calls is `merge-and-tag`. | `<changelog-dir>`, `<version-json path>` |
| `.github/workflows/publish-version.yml` | Tag-push pipeline: build and push the multi-arch image, attest, create the GitHub Release, notify Discord. The designated `latest` gate lives here. | `<image>`, `<docs-base-url>`, `<changelog-dir>` |
| `.github/workflows/check-and-rebuild-supported.yml` | Weekly freshness check plus manual dispatch: `discover-rebuilds@v2`, then one rebuild job per moved entry. | `<image>` |
| `.github/workflows/rebuild-existing-image.yml` | Manual single-ref emergency rebuild (`rebuild_ref` + `reason`). | `<image>` |
| `.github/workflows/publish-documentation.yml` | Docs build and deploy to GitHub Pages, including the generated version page. | — |
| `.github/pipeline/actions/run-test-suite/action.yml` | Local composite action: builds the `app_test` target and runs a passed command inside it. Called by the gate and release workflows with `uses: ./.github/pipeline/actions/run-test-suite`. | `<dockerfile-target>`, `<test-image-name>` |
| `.github/pipeline/config/maintained-versions.example.json` | The schema example a project copies to `maintained-versions.json`. | — |
| `bin/changelog` | The changelog-fragment authoring helper: copies the skeleton minus its H1 into a new fragment and stages it. See [Fragment mode](#fragment-mode). | — |

---

## The workflows

| File | Display name | Trigger | Parameters | What it does |
|------|--------------|---------|------------|--------------|
| `pr-gate.yml` | `PR Gate` | automatic: every pull request, any target | none | change detection → conditional suite jobs inside the `app_test` image → aggregation gate |
| `create-release-branch.yml` | `Release 1 · Create branch` | manual dispatch | `version` (semver, required); `mode` (`release` \| `hotfix` \| `support`, default `release`); `source-ref` (optional, default derived) | cuts the branch from the chosen ref, assembles the changelog in release mode only, enforces the version guard, creates `support/x.y` lazily on the line's first hotfix |
| `trigger-release.yml` | `Release 2 · Trigger release` | manual dispatch, run from the branch being released | `target` (optional, derived; a dispatch from `support/x.y` is not a defined flow) | validate → suite in `app_test` plus Docker build test → `merge-and-tag`: verify the hotfix changelog entry, merge into the target, tag, best-effort bookkeeping sync, delete the branch |
| `publish-version.yml` | `Release 3 · Publish` | automatic: bare semver tag push | none | build and push multi-arch `:x.y.z` plus rolling `:x.y`; `:latest` only for the current line; attest → GitHub release → Discord |
| `check-and-rebuild-supported.yml` | `Rebuild · Check images` | weekly schedule plus manual dispatch | `reason`; `scope` (`supported` \| `all`); `force`; `lines` | `discover-rebuilds` → matrix plus `build-needed` → rebuild moved entries (native arm64, aliases refreshed, attest, Discord); the `main` entry refreshes `latest` |
| `rebuild-existing-image.yml` | `Rebuild · Single ref` | manual dispatch | `rebuild_ref` plus `reason` | single-ref emergency rebuild for one tag, `main`, or a full SHA |
| `publish-documentation.yml` | `Docs · Deploy` | automatic: push to `main`, docs paths | none | docs build plus the generated version page to GitHub Pages |

Display names follow the `<Area> · <Action>` scheme, with step numbers only where
ritual order exists. The old `[MANUAL]` prefix is dropped — the "Run workflow"
button already marks manual workflows.

Deployment workflows (`deploy-hawk-prod.yml` and friends) are project-internal and
not part of the template; the pipeline never touches them.

### Rituals

**Normal release (`3.0.0`)**

1. Feature pull requests merge into `development` through the gate.
2. Run `Release 1 · Create branch` with `version` `3.0.0`, `mode` `release`. It
   creates `release/3.0.0`, assembles the changelog, bumps the version.
3. Optional: stabilization pull requests onto `release/3.0.0`.
4. Run `Release 2 · Trigger release` from `release/3.0.0`. The workflow validates
   the branch and runs the suite and the Docker build test. `merge-and-tag` then
   merges into `main`, tags, syncs the bookkeeping, and deletes the branch. If the
   sync conflicts, the action logs an error and completes the release; the
   maintainer finishes the cherry-pick by hand.
5. The tag push fires `Release 3 · Publish`. Discord announces the release.

**Current-line hotfix (`2.5.5`)**

1. The fix lands on the newest line first, through the gate.
2. Run `Release 1 · Create branch` with `mode` `hotfix`, `version` `2.5.5`. The
   guard enforces `2.5.4` + 1. It cuts `hotfix/2.5.5` from tag `2.5.4`.
3. Cherry-pick the fix onto the branch. Author `_changelog/2.5.5.md` in the same
   pull request. Merge it.
4. Run `Release 2 · Trigger release` from `hotfix/2.5.5`. The target derives to
   `main`. Merge, tag, publish.
5. The forward port of the fix to `development` is the default.

**Old-line hotfix (`2.4.7`)**

1. The fix lands on the newest line first.
2. Run `Release 1 · Create branch` with `mode` `hotfix`, `version` `2.4.7`. It cuts
   `hotfix/2.4.7` from the line's newest tag and creates `support/2.4` lazily if it
   does not exist.
3. Cherry-pick the fix onto the branch. Author `_changelog/2.4.7.md` in the same
   pull request. Merge it.
4. Run `Release 2 · Trigger release` from `hotfix/2.4.7`. The target derives to
   `support/2.4`. Merge, tag on the line branch, publish.

**Weekly freshness**

Nothing to run. The schedule checks digests and rebuilds only moved entries. Manual
dispatch with `reason` covers advisories; `force` overrides the digest check;
`scope=all` covers a base-level CVE.

---

## Action reference

### `create-release-branch`

Prepares a release, hotfix, or support branch from the source ref, with changelog
assembly (release mode) and version management. Requires a prior `actions/checkout`
with `token: ${{ secrets.WORKFLOW_TOKEN }}` and `fetch-depth: 0` — unless
`source-ref` is set, in which case the action fetches and checks out the ref itself.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `version` | ✅ | — | Release and hotfix modes: full semver (`X.Y.Z`, e.g. `2.1.0`). Support mode: the line (`major.minor`, e.g. `2.4`); a full version is also accepted and its patch part is ignored. |
| `mode` | | `release` | `release`: cuts `release/<version>` from the source ref and assembles the changelog from `next.md`. `hotfix`: cuts `hotfix/<version>` from the line's newest tag, enforces the patch version guard, creates `support/<x.y>` lazily if missing; no changelog assembly — the fix pull request authors `<changelog-dir>/<version>.md` directly. `support`: creates `support/<x.y>` from the line's newest tag as optional early line creation and does nothing else. |
| `source-ref` | | derived | The git ref (branch, tag, or SHA) to cut from. When set, the action fetches and checks it out before cutting. When omitted: the checked-out HEAD for release mode (expected to be `development`), the line's newest tag for hotfix and support mode. |
| `changelog-dir` | | `_changelog` | Path to the changelog directory, relative to the repository root. |
| `version-json` | | — | Path to a JSON file whose `"version"` property is updated. Mutually exclusive with `version-updater`. |
| `version-updater` | | — | Path to a `.js` file exporting a default updater function. Mutually exclusive with `version-json`. |
| `next-template` | | built-in | Custom Markdown template replacing `next.md` after each release. Release mode only. |
| `next-upgrade-template` | | built-in | Custom Markdown template replacing `next-upgrade.md` after each release. Release mode only. |
| `shell` | | — | Shell script run in the release branch after the changelog and version updates, before the prepare commit. |

Behavior notes:

- Guards, in order: mode must be one of the three; `version-json`/`version-updater`
  mutual exclusion; semver validation (release and hotfix) or line parsing
  (support); the target branch must not exist on the remote; `<version>.md` must
  not exist (release and hotfix); the **version guard** in hotfix mode — the
  requested patch must be exactly the line's newest patch plus one, resolved via
  `git ls-remote --tags`.
- Release mode assembles the changelog: strips the template comments from
  `next.md`, drops empty sections, writes `<version>.md`, resets `next.md` and
  `next-upgrade.md` to their templates, bumps the version, commits
  `chore: Prepare release v<version>`, and pushes.
- Hotfix mode performs no changelog assembly and creates `support/<x.y>` lazily on
  the line's first hotfix (skipping quietly when the branch already exists).
- Support mode pushes the line branch and returns — no changelog, no version bump.
- The `shell` script runs in the repository root via `/bin/sh`. A non-zero exit
  fails the action before anything is committed or pushed. Modified and deleted
  files are staged automatically (`git add -u`); untracked files must be staged by
  the script itself.

Version-file options are described in [Version management](#version-management).

### `merge-and-tag`

Merges a release or hotfix branch into its target (`main` or a support line), tags
the version, syncs the release bookkeeping back to `development`, and deletes the
branch. Was named `trigger-release` in v1. Requires a prior `actions/checkout` with
`token: ${{ secrets.WORKFLOW_TOKEN }}` and `fetch-depth: 0`.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `version` | ✅ | — | The version being released. Bare semver: no `v` prefix, no prerelease. |
| `release-branch` | ✅ | — | Full name of the branch being released (e.g. `release/2.1.0` or `hotfix/2.4.1`). |
| `target` | | derived | The branch to merge into: `main` or a support line like `support/2.4`. Derived when omitted: `release/*` goes to `main`; `hotfix/x.y.z` goes to `main` when `x.y` is the current line, else to `support/x.y`. Pass it explicitly for anything else. |
| `changelog-dir` | | `_changelog` | Only checked for `hotfix/*` branches: the release refuses to run when the branch carries no `<version>.md` entry. |
| `maintained-versions` | | `.github/pipeline/config/maintained-versions.json` | Read from the development branch to find the current line during hotfix target derivation. When absent, the current line is derived from the version on `main` instead (needs `version-json`). A present-but-broken file fails the run. |
| `version-json` | | — | Path to the project's version JSON file on `main`, used to derive the current line when the maintained-versions file is absent. Only needed for `hotfix/*` target derivation. |
| `development-branch` | | `development` | The integration branch; it receives the bookkeeping sync and carries the maintained-versions file. |
| `bookkeeping-sync` | | derived | `cherry-pick` (default for `release/*`): cherry-picks the prepare commit onto the development branch — the interim form until changelog fragments land. `merge`: merges the released branch into development (the form once fragments land). `none` (default for `hotfix/*`): no sync — the fix was born on a newer line and its forward port is a separate step. |

Step order:

1. Validate the inputs.
2. Derive the merge target when `target` is not given.
3. **Existing-tag guard** — if the version tag already exists on the remote, the
   action fails before merging. A re-run can no longer push a second, empty merge
   commit to the target.
4. **Hotfix changelog guard** — a `hotfix/*` branch must carry
   `<changelog-dir>/<version>.md`; the check runs before any push, so a missing
   entry cannot produce a tagless or entryless release.
5. Merge the branch into the target with `--no-ff`. A merge conflict aborts with
   nothing pushed — resolve on the release branch and re-run.
6. Tag the merge commit (bare semver).
7. Push the target branch, then the tag. The tag push fires the publish pipeline.
8. Best-effort bookkeeping sync to `development`.
9. Delete the released branch.

Input validation rules: `version` must match strict `X.Y.Z`; `release-branch`,
`development-branch`, and the path inputs (`changelog-dir`, `maintained-versions`,
`version-json`) must be safe git ref names (letters, digits, `.`, `_`, `-`, `/`,
no leading `-` — every input lands in a shell command, so nothing looser is
accepted); `target` must be `main` or `support/x.y`; `bookkeeping-sync` must be one
of the three forms.

Behavior notes:

- Target derivation reads `maintained-versions` from the development branch. If
  the file is absent there, the action derives the current line from the version
  carried on `main` (through `version-json`); without either input it fails with
  guidance to pass `target` explicitly.
- **The sync is best effort and its conflict is advisory.** After step 7 the tag is
  already out, so a failed sync only logs an error annotation and the release
  completes; the branch is still deleted. The interim `cherry-pick` form conflicts
  on `next.md` by construction when `development` accumulated entries — the
  maintainer completes the cherry-pick by hand using the prepare-commit SHA from
  the error message.
- A dispatch from `support/x.y` is not a defined flow: target derivation is defined
  for `release/*` and `hotfix/*` branches only and fails with guidance otherwise.

### `validate-release-branch`

Validates that the workflow runs from a `release/x.y.z` or `hotfix/x.y.z` branch
and outputs the parsed version. No inputs — the branch name comes from
`GITHUB_REF_NAME` automatically.

| Output | Description |
|--------|-------------|
| `version` | The version parsed from the branch name, e.g. `2.1.0` |

A `support/x.y` branch is recognized and rejected with guidance: old-line patches
run through a `hotfix/x.y.z` branch, cut with `Release 1 · Create branch`. Run the
workflow from the release or hotfix branch selected in the "Run workflow from"
dropdown.

### `detect-version`

Detects the current project version using one of four strategies, then checks
whether that version has already been released by looking for a matching tag on the
remote. The version output is always normalized to `X.Y.Z` without a leading `v`.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `strategy` | | `tag` | `tag`, `static`, `version-json`, or `changelog`. |
| `version` | | — | The version to use. Only for the `static` strategy. |
| `version-json` | | — | Path to a JSON file with a `"version"` property. Only for `version-json`. |
| `changelog-dir` | | `_changelog` | Changelog directory to scan. Only for `changelog`. |
| `line` | | — | Optional line filter (`major.minor`, e.g. `2.4`). Only for `changelog`: only files of that line are considered, so the highest-wins rule cannot resolve a newer line's version when several lines' files coexist. |

| Output | Description |
|--------|-------------|
| `version` | Detected version in `X.Y.Z` format |
| `major-version` | The major version number (`X`) of the detected version |
| `should-release` | `'true'` if the version does not yet exist as a git tag on the remote |

**Strategies:**

| Strategy | Behaviour |
|----------|-----------|
| `tag` | Reads the semver tag on the current HEAD commit. Fails if there is no tag or the tag is not valid semver. Designed for tag-push triggered workflows. |
| `static` | Passes the `version` input through after validating it is valid semver. |
| `version-json` | Reads and validates the `"version"` property from a JSON file. Line-agnostic — safe under multi-line. |
| `changelog` | Scans `changelog-dir` for `.md` files named with valid semver (e.g. `2.1.0.md`), returns the highest. Combine with `line` under multi-line. |

```yaml
# Tag-push pipeline (default)
- uses: hawk-digital-environments/hawk-pipeline-actions/detect-version@v2
  id: detect

# Gate subsequent steps on should-release
- name: Build and publish
  if: steps.detect.outputs.should-release == 'true'
```

### `discover-rebuilds`

Computes the image rebuild matrix: reads `maintained-versions`, enumerates the
repository's bare-semver tags per line, resolves each entry's current base-image
digests, compares them against the record of the entry's last build, and emits only
the moved entries. See [Image freshness](#image-freshness) for the policy behind
it.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `maintained-versions-path` | | `.github/pipeline/config/maintained-versions.json` | Path to the maintained-versions file, relative to the workspace. |
| `scope` | | `supported` | `supported` checks the current and supported lines from maintained-versions. `all` checks every bare-semver tag in the repository (emergency base-image rebuilds). |
| `force` | | `false` | Skip the digest comparison and mark every entry as moved. |
| `lines` | | — | Optional comma-separated line filter, e.g. `2.5,2.4`. The `main` entry is only included when the current line passes the filter, so a filtered run can never refresh `:latest`. |
| `record-source` | | `provenance` | Where the last-build record is read from: `provenance`, `last-updated` (Docker Hub only), or `none`. |
| `image` | unless `record-source: none` | — | The published project image the record providers read, e.g. `digitalenvironments/hawki` or `ghcr.io/owner/name`. The `main` entry is read from `:latest`. |
| `base-images` | | — | Optional explicit base image list (`image:tag` refs) used for every entry instead of parsing each tag's Dockerfile. |

| Output | Description |
|--------|-------------|
| `build-matrix` | JSON object `{include: [...]}` containing **only the moved entries**. Each entry: `{ref, version, line, isMain, baseDigests}`. |
| `build-needed` | `'true'` iff the matrix contains at least one entry. |
| `skipped-tags` | JSON array of `{tag, reason}` for tags excluded from the check — no `Dockerfile` in the tag tree, no resolvable base image, or an unfetchable tree. |
| `tag-list-maintained` | JSON object `{line: {status, tags, alias}}` for the current and supported lines with all their bare-semver tags. Feeds the docs version page. |
| `tag-list-frozen` | Same shape, for the frozen lines declared in maintained-versions. |
| `tag-list-all` | JSON array of every bare-semver tag in the repository, newest first. |

Behavior notes:

- The maintained-versions file is validated against the schema: `major.minor` line
  keys, the three statuses, exactly one `current`. A missing or broken file fails
  the run.
- Base digests are resolved with a native registry client (Docker Hub and GHCR,
  anonymous token handshake) against the `FROM` images parsed from each tag's
  Dockerfile — or against the explicit `base-images` list.
- Record providers: `provenance` reads the buildx provenance attestation attached
  to the pushed image; `last-updated` reads Docker Hub timestamps (fallback with
  false positives); `none` marks every entry moved (escape hatch alongside
  `force`).
- The gating is per entry: only moved entries land in the matrix. A rebuild of one
  base image never rebuilds the whole matrix.

```yaml
# Typical wiring inside check-and-rebuild-supported.yml
- id: discover
  uses: hawk-digital-environments/hawk-pipeline-actions/discover-rebuilds@v2
  with:
    image: <image>

- name: Rebuild moved entries
  needs: discover
  if: needs.discover.outputs.build-needed == 'true'
  strategy:
    matrix: ${{ fromJson(needs.discover.outputs.build-matrix) }}
```

### `create-github-release`

Creates a GitHub Release from the versioned changelog file. Requires `actions/checkout`
so the changelog file is present. The tag must already exist.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `version` | ✅ | — | Version to release. A leading `v` is accepted and stripped for file lookup. |
| `token` | ✅ | — | GitHub token with permission to create releases (`GITHUB_TOKEN` is sufficient). |
| `changelog-dir` | | `_changelog` | Path to the changelog directory. |
| `docs-base-url` | | — | Base URL of your documentation site. When set and an upgrade guide exists, a link to `{docs-base-url}/changelog/{version}-upgrade` is appended to the release body. |

| Output | Description |
|--------|-------------|
| `release-name` | Name of the created release (`v{version}`) |
| `release-body` | Full body/description of the created release |
| `release-url` | HTML URL of the created release |

The release body is the content of `{changelog-dir}/{version}.md` with the top-level
heading stripped. If a matching `{version}-upgrade.md` exists, an upgrade-guide
section is appended — with the docs-site link when `docs-base-url` is set, or a
pointer to the repository changelog when it is not.

### `send-discord-notification`

Sends a formatted release notification to a Discord channel via webhook.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `webhook-url` | ✅ | — | Discord webhook URL. |
| `release-name` | ✅ | — | Title of the release. |
| `release-body` | ✅ | — | Release description in markdown. |
| `release-url` | ✅ | — | URL to the release page. |
| `content` | | — | Optional message content sent outside the embed (useful for `@everyone` mentions). |

The action formats the release body for Discord: removes GitHub reference links,
converts `@mentions` to profile links, downsizes headings to bold text, and enforces
Discord's embed character limits (256 title / 4096 description).

---

## Image freshness

Published images must inherit base-image fixes without a manual mass rebuild. The
weekly check compares digests and rebuilds only what moved.

**Scope.** The scheduled check covers `main`'s tip plus every tag of every supported
line, from `maintained-versions`. A manual dispatch with `scope=all` covers every
bare-semver tag in the repository plus `main`'s tip, so `latest` moves together with
the newest tag — one dispatch covers a base-level CVE. Legacy tags that predate the
pipeline stay outside the supported set: no scheduled rebuilds, no hotfixes.

**The weekly check.** A scheduled run (plus manual dispatch for critical advisories,
with `reason` recorded, `force` to skip the check, `lines` to filter). The check is
a few registry API calls.

**The record mechanism.** For each entry, the discover step resolves the current
digest of the base image the entry's Dockerfile builds on and compares it against
the digest recorded at the entry's last build. Only moved entries rebuild.

| `record-source` | Trade-off |
|-----------------|-----------|
| `provenance` (default) | The buildx provenance attestation on the pushed image carries the base-image digests in its `resolvedDependencies`. Exact and stateless — the registry itself holds the record. Its only gap degrades safely: a tag built before attestations existed is rebuilt once, and that rebuild populates the record. |
| `last-updated` | Docker Hub `last_updated` timestamps. The documented fallback for images without attestations; Docker Hub only, and the timestamp moves on any push or retention event, so false positives cause spurious rebuilds. |
| `none` | Marks every entry moved — an escape hatch alongside `force`. |

A base tag that vanished from the registry marks only the entries built on it as
moved, with a warning. Authentication and server errors fail the run.

**Re-push and aliases.** Rebuilt entries re-push the same tag — the registry school
(Docker Official Images, linuxserver.io) — and refresh their rolling minor alias:
`2.5` always points to the newest `2.5.z` image. Docker Hub's immutable-tags setting
must stay off, because same-tag re-push is the policy. Watchtower-style updaters act
on digest changes, so same-tag re-push reaches self-hosters: instruct them to run
`docker compose up --pull always -d`. A rebuild from a tag inherits the newest base
build while the application version stays pinned by the tag checkout.

**The `latest` rule.** `:latest` is pushed only for the current line. A `2.4.7`
published after `3.0.0` exists must never claim `latest`. The publish workflow
checks the tagged line against `maintained-versions`; under the absence rule,
`latest` is never claimed when the line cannot be proven current. Only the `main`
entry of a rebuild may refresh `latest`, and the `lines` filter excludes `main`
unless the current line passes it.

**Freeze and announce.** When a line leaves the support set, the maintainer freezes
it in `maintained-versions`: no rebuilds, no hotfixes. The freeze is announced, and
the docs site's tag list page (generated from `maintained-versions` and the
repository's tags) shows each line's status — current, supported, or frozen — its
tags, its rolling alias, the `latest` pointer, and upgrade guidance for unsupported
lines.

**Native arm64 runners.** Rebuilds build per architecture on native runners — arm64
on `ubuntu-24.04-arm`, free for public repositories — push per-arch by digest, and
merge with `buildx imagetools create`. QEMU is dropped for the rebuild path:
emulation is slow and flaky. `fail-fast: false` keeps independent per-entry pushes,
so one flaky arm64 job cannot leave the registry half-advanced.

**Rollback.** Docker users pin the previous version tag
(`image: your-org/your-image:2.5.4`, then `docker compose up --pull always -d`);
bare-metal users check out the previous tag (`git checkout 2.5.4` — previous tags
remain, by design). The fix ships as the next patch through the normal hotfix flow.

---

## CI gates

**The PR gate.** One gate workflow per project, copied from the template. It runs
on every pull request, whatever the target branch. Its shape:

1. A `changes` job computes what changed (path filters).
2. Conditional suite jobs run the checks: PHP jobs inside the `app_test` image,
   node-based lint jobs on the runner with `actions/setup-node` (the `app_test`
   image is PHP-only).
3. An aggregation `gate` job runs `if: always()` and fails if any needed job
   failed. Branch protection requires exactly this check name.

The workflow **always runs; only jobs skip**. Job-level skips count as success for
branch protection, so the required check always reports.

**The `app_test` contract.** Every PHP gate job runs the same way: build the
project's `app_test` Docker target, run the command inside the image. `bin/env` is
a local development helper and never runs in CI. Lint jobs verify — CI never
rewrites files.

**The `run-test-suite` partial.** A local composite action under
`.github/pipeline/actions/run-test-suite/` that builds the `app_test` target and
runs a passed command inside it. It supplies the runtime environment the suite
needs (for example a sqlite in-memory database and a generated `APP_KEY` when the
suite's config does not set one). Composite actions cannot use secrets — the suite
needs none.

**Required checks.** One stable aggregation gate job per workflow; branch
protection lists that name. The trap: a workflow skipped by trigger-level `paths:`
never reports its checks, and a required check then stays "Expected" forever. Never
combine trigger-level `paths` with required checks — use the changes-job shape
above.

---

## Changelog convention

The pipeline uses a two-file convention for tracking what goes into the next
release. Both files live in the changelog directory (`_changelog` by default).

**`_changelog/next.md`** — the next release notes:

```markdown
# v%%VERSION%%

### What's New

[//]: # (- The main new features and changes in this version.)

### Quality of Life

[//]: # (- Improvements and enhancements that improve the user experience.)

### Bugfix

[//]: # (- List of bugs that have been fixed in this version.)

### Internals

[//]: # (- Changes that are mostly relevant to maintainers and contributors, such as refactors, dependency updates, CI changes, etc.)

### Deprecation

[//]: # (- List of features or functionalities that have been deprecated in this version.)
```

**`_changelog/next-upgrade.md`** — the next upgrade guide (optional content):

```markdown
# Upgrading to version %%VERSION%%

## Overview

[//]: # (Briefly describe what makes this upgrade different from a routine upgrade)
[//]: # (and why manual intervention is required.)

## Steps

### 1. Example step

[//]: # (Describe what the user needs to do.)

## Notes

[//]: # (Any additional warnings or tips for administrators performing the upgrade.)
```

Rules:

- `%%VERSION%%` is replaced with the released version when the release branch is
  created — in the heading and in the body.
- Lines written as `[//]: # (text)` are template hints: visible in your editor,
  invisible when rendered. Write real content as normal lines under the appropriate
  heading.
- **Every pull request that introduces a change worth communicating updates
  `next.md` as part of the PR.** Both files are reset to their templates after
  every release — you never clear them manually.
- `next-upgrade.md` is filled in only when administrators must take manual action
  when upgrading (migrations, config changes). If it still contains only template
  content when the release branch is created, it is silently skipped.
- The two-pass processing when a release branch is created: template comments are
  stripped first; any heading whose body is then empty is dropped, cascading to
  empty parent headings. A completely empty `next.md` fails the release — write at
  least one real line first.
- **Hotfix entries are authored differently:** the fix pull request onto the
  `hotfix/x.y.z` branch adds `_changelog/<version>.md` directly on that branch.
  `merge-and-tag` refuses to run the release without it. A patch never sweeps the
  pending entries of another line — accumulation never mixes lines.

### Fragment mode

When the changelog directory contains a `next/` directory, the pipeline
switches to changelog fragments: one small file per pull request instead of a
shared `next.md`. A repository without `next/` keeps the single-file behavior
above, unchanged — fragment mode is opt-in per repository.

- `_changelog/next/` holds changelog fragments, `_changelog/next-upgrade/`
  holds upgrade fragments. Each directory carries a `.gitignore` that keeps it
  tracked without a keep-file and keeps stray non-markdown files out of git:

  ```
  *
  !.gitignore
  !*.md
  ```

- The skeletons `_changelog/next.md` and `_changelog/next-upgrade.md` declare
  the sections and are never edited by a pull request. A fragment is an exact
  copy of the skeleton minus the H1: the contributor fills in the sections that
  apply and leaves the rest as hints (one fragment per change, not per
  category).
- Filename: `<YYYYMMDD-HHMMSS>-<slug>.md`. The timestamp orders the fragments
  in the compiled notes; the slug makes the file identifiable months later.
- Links are written relative to the fragment's own path —
  `../../_documentation/…` is correct at pull-request review time; the compiler
  rewrites the depth for the compiled file's location in `_changelog/`.
- Create and stage a fragment with the helper the template ships:

  ```bash
  bin/changelog add "fix-slider"             # → _changelog/next/…-fix-slider.md
  bin/changelog add "migrate-paths" --upgrade  # → _changelog/next-upgrade/…
  ```

  A pull request that needs upgrade steps AND changelog sections writes two
  fragments, one per directory.
- At release time the compiler assembles the fragments into
  `_changelog/<version>.md` (and `<version>-upgrade.md` when upgrade fragments
  exist), ordered by filename timestamp with the sections emitted in skeleton
  order — then deletes the fragments it consumed. `create-release-branch`
  compiles normal releases (Release 1); `merge-and-tag` compiles hotfixes on
  the branch, before the merge and the tag (Release 2). Because assembly
  deletes what it consumed, the bookkeeping sync back to `development` merges
  conflict-free — git never conflicts on files the other branch never had. The
  create workflow pins `next-template: _changelog/next.md` and
  `next-upgrade-template: _changelog/next-upgrade.md` so the compiler always
  validates against the same skeletons `bin/changelog` copies from.

---

## Version management

The `create-release-branch` action supports two ways to update a version file when
a release branch is prepared. Set one or the other, not both.

### Option A — `version-json`

Points to any JSON file in your repository. The action updates the `"version"` key
and writes the file back. Works for `package.json`, custom config files, or anything
else that follows the `{ "version": "x.y.z" }` convention.

```yaml
- uses: hawk-digital-environments/hawk-pipeline-actions/create-release-branch@v2
  with:
    version: ${{ inputs.version }}
    version-json: config/my-app-version.json
```

### Option B — `version-updater`

Points to a `.js` file in your repository that exports a default function. Use this
when you need to update multiple files, use a non-JSON format, or run any custom
logic at version bump time.

**Function signature:**

```typescript
(version: string, resolve: (path: string) => string) => void | Promise<void>
```

The `resolve` function converts a repository-relative path to an absolute path safe
for use in the runner environment. Always use it instead of `__dirname` or
`process.cwd()`.

```javascript
const fs = require('fs');

module.exports = async function (version, resolve) {
    // Update package.json
    const pkgPath = resolve('package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = version;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

    // Update a PHP constant, a Swift file, a .env — whatever you need
    const phpPath = resolve('src/Version.php');
    let php = fs.readFileSync(phpPath, 'utf8');
    php = php.replace(/VERSION = '[^']+'/, `VERSION = '${version}'`);
    fs.writeFileSync(phpPath, php);
};
```

### Option C — `shell`

Runs an arbitrary shell script inside the release branch after the changelog and
version files have been updated, but **before** the prepare commit. The script runs
in the repository root via `/bin/sh`; after it completes, the action stages modified
and deleted files with `git add -u` — newly created files must be staged explicitly
within the script.

```yaml
- uses: hawk-digital-environments/hawk-pipeline-actions/create-release-branch@v2
  with:
    version: ${{ inputs.version }}
    shell: |
      node .github/scripts/generate-api-docs.js
      php artisan generate:config-reference > docs/config.md
```

> If the script exits with a non-zero status the action fails immediately and
> nothing is committed or pushed.

In release mode these options run as part of the changelog assembly. In hotfix mode
they run without it — the version bump and branch cut only.

---

## Migrating from v1

Per repository, in one change. `v1` keeps working until you merge it.

- [ ] Copy the template tree onto the repository root in one step:
      `cp -r <actions-checkout>/.ixdlab-project-pipeline-template/. .` — it
      mirrors `.github/workflows/`, `.github/pipeline/`, and `bin/`. Keep your
      project README (the template ships its own).
- [ ] Replace the placeholders (`<image>`, `<docs-base-url>`,
      `<version-json path>`, `<changelog-dir>`, `<dockerfile-target>`,
      `<test-image-name>`).
- [ ] Rename the `uses:` line of the renamed action in any workflow you carry by
      hand. The v2 name is `merge-and-tag`; it was `hawk-pipeline-actions/trigger-release@v1`.
      The copied skeletons already use the new name.
- [ ] Create `.github/pipeline/config/maintained-versions.json` from the example —
      declare the current line and any supported older line.
- [ ] Add the `app_test` Docker target to your Dockerfile.
- [ ] Pin `@v2` on every `uses:` line that references this repository.
- [ ] Set branch protection: pull requests only plus the gate's aggregation check
      on `main`, `development`, and `support/*`; wildcard rules with the same
      check on `release/**` and `hotfix/**`; a `WORKFLOW_TOKEN` bypass on
      `release/**`, `hotfix/**`, and action-created `support/x.y`.
- [ ] Confirm the secrets: `WORKFLOW_TOKEN`, `DOCKER_USERNAME`/`DOCKER_PASSWORD`,
      `DISCORD_UPDATE_WEBHOOK_URL`.

Nothing else changes for consumers: tag and branch formats, the changelog files,
and the two-step release ritual keep their shape. The manual "pick the source
branch in step 1, pick the release branch in step 2" selection becomes `mode` +
"run from the branch" — the workflows' own inputs guide you.

---

## Versioning and stability

- **`v1` is frozen and stays working.** Unmigrated projects are unaffected; their
  `@v1` pins keep resolving to the last v1 state.
- **`v2` is the current major.** Consumers pin `@v2`. The `v2` tag is a moving
  major tag: it advances to the newest change of the v2 line, so fixes and template
  improvements reach every consumer without an edit — the same convention as
  `actions/checkout@v4`.
- The `v2` tag moves only after a canary run in one repository has exercised a
  normal release and a hotfix.
- Changed actions ship with their rebuilt committed `dist/` bundles; the
  repository's own CI rejects a stale dist, so a `@v2` pin always runs the source
  that is checked in.
- Internal deployment pipelines are not governed by this versioning — they are
  project files and stay untouched by tag moves.
