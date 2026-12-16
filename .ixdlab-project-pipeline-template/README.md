# Project pipeline template

Skeleton set for adopting the `hawk-pipeline-actions` v2 release cycle. This
directory is not an action: the dot prefix keeps GitHub Actions from scanning
it. It mirrors a project repository one to one — `.github/workflows/`,
`.github/pipeline/`, `bin/changelog` — so adoption is a single copy onto the
repository root. Distribution is copy-based, and each project owns its files
afterwards.

## Adopting

1. From your repository root, copy the template tree onto it (the source is
   the template directory in a checkout of `hawk-pipeline-actions`), then
   review the diff before committing:

   ```bash
   cp -r <actions-checkout>/.ixdlab-project-pipeline-template/. .
   ```

   The template's own `README.md` (this file) is its documentation, not a
   project file — restore your project's README after the copy, or skip that
   one file. Drop the workflows you do not use yet; you can adopt the release
   flows one at a time.
2. Create `.github/pipeline/config/maintained-versions.json` from
   `.github/pipeline/config/maintained-versions.example.json` and declare your
   support set.
3. Replace every `<placeholder>` listed below.
4. Fill the per-project modification points marked with comments in the
   skeletons (the test-suite command, the PR-gate filters, the docs build).
5. Create the changelog fragment directories once the changelog seed files
   (`_changelog/next.md`, `_changelog/next-upgrade.md`) exist: run
   `bin/changelog add "first-entry"` and fill the fragment — or delete the
   file, the directory and its `.gitignore` stay — or create `_changelog/next/`
   and `_changelog/next-upgrade/` by hand, each with the `.gitignore` pattern
   from "Fragment mode" in the actions README. Creating `next/` switches the
   repository to fragment mode.
6. The skeletons already pin the shared actions to `@v2` — keep that pin.
   `v1` of the actions stays frozen and working for unmigrated projects.
7. Set branch protection: pull requests only, with the `PR Gate / PR Gate`
   check required, on `main`, `development`, `support/**`, and wildcard
   patterns for `release/**` and `hotfix/**`. Give the `WORKFLOW_TOKEN` a
   bypass on `release/**`, `hotfix/**`, and action-created `support/x.y` —
   Release 1 pushes those branches directly, before any pull request exists.

## Placeholders

| Placeholder | Meaning | Example |
|---|---|---|
| `<image>` | The published project image, with its registry path | `digitalenvironments/hawki` |
| `<docs-base-url>` | Base URL of the documentation site, used for the release upgrade link | `https://docs.hawki.info` |
| `<version-json path>` | JSON file carrying the `"version"` property, relative to the repo root | `config/hawki_version.json` |
| `<changelog-dir>` | Changelog directory, relative to the repo root | `_changelog` |
| `<dockerfile-target>` | The Dockerfile build target the release images use (default `app_prod`) | `app_prod` |
| `<test-image-name>` | Local tag for the built `app_test` image in the test partial | `my-project-app-test` |

The image registry matters for two hardcoded spots: the Docker Hub login and
the attestation subject name (`index.docker.io/<image>`). For an image on
GHCR, change the login step's registry and drop the `index.docker.io/` prefix
from the subject name.

## The `maintained-versions` file

`.github/pipeline/config/maintained-versions.json` declares the support set.
Schema: a `lines` object mapping each line (`major.minor`) to its status.

```json
{
  "lines": {
    "2.5": "current",
    "2.4": "supported",
    "2.3": "frozen"
  }
}
```

- Statuses are `current`, `supported`, and `frozen`. Exactly one line must be
  `current`; it is the line whose tags live on `main` and the only line that
  may claim `:latest`.
- `supported` lines receive hotfixes and scheduled rebuilds. `frozen` lines
  keep their tags pullable but receive no updates — announce the freeze when a
  line leaves the set.
- Consumers read the file at different moments by design: tag-triggered
  workflows read it as of the tagged tree, the scheduled rebuild checker reads
  it from the default branch. This skew is accepted.
- Absence rule: if the file is absent from the checked-out or tagged tree, the
  consumer reads it from the default branch. If it is absent there too, the
  consumer derives the current line from `<version-json path>` on `main`, and
  a consumer that cannot prove a line is current never claims `:latest`.
  Every tag that predates the adoption lacks the file.

## Workflows

| File | Display name | Purpose |
|---|---|---|
| `pr-gate.yml` | `PR Gate` | Tests and lints on every pull request, with an aggregation gate for branch protection |
| `create-release-branch.yml` | `Release 1 · Create branch` | Cuts `release/x.y.z`, `hotfix/x.y.z`, or `support/x.y` |
| `trigger-release.yml` | `Release 2 · Trigger release` | Validates the branch, runs the suite and a Docker build test, merges, tags |
| `publish-version.yml` | `Release 3 · Publish` | Builds and pushes the image for a pushed tag, creates the GitHub release |
| `check-and-rebuild-supported.yml` | `Rebuild · Check images` | Weekly digest check; rebuilds only moved entries |
| `rebuild-existing-image.yml` | `Rebuild · Single ref` | Manual single-ref emergency rebuild |
| `publish-documentation.yml` | `Docs · Deploy` | Documentation site deployment skeleton |

The release ritual runs in order: Release 1 cuts the branch, Release 2 merges
and tags it, the tag push fires Release 3. Old-line patches run through
`hotfix/x.y.z` branches; the tags live on their `support/x.y` line branch,
never on `main`.

## `bin/changelog`

The authoring helper, copied with the tree into your repository's `bin/`. It
copies the changelog skeleton minus its H1 into a new fragment and stages it:

```bash
bin/changelog add "fix-slider"               # → _changelog/next/…-fix-slider.md
bin/changelog add "migrate-paths" --upgrade  # → _changelog/next-upgrade/…
```

Run `bin/changelog` without arguments for the full help. It needs bash, git,
and coreutils only — no Docker, no language runtime. The fragment directories
and the release-time assembly are described under "Fragment mode" in the
actions README.

## Secrets

| Secret | Used by |
|---|---|
| `WORKFLOW_TOKEN` | Release 1 and Release 2 checkouts and pushes (a PAT that can push branches and tags; `GITHUB_TOKEN` cannot fire the tag-triggered publish workflow) |
| `DOCKER_USERNAME`, `DOCKER_PASSWORD` | Image pushes (Release 3, both rebuild workflows) |
| `DISCORD_UPDATE_WEBHOOK_URL` | Release and rebuild notifications |

## Notes for specific skeletons

- **`scope=all` guard** (`check-and-rebuild-supported.yml`): rebuilding every
  tag requires every tag to carry `<version-json path>`. While legacy tags
  lack the version file, keep the commented guard in place or simply do not
  dispatch with `scope=all`; the commented TODO names the check to implement.
- **The `main` entry** (`check-and-rebuild-supported.yml`): it exists to own
  `:latest`. It is tagged with the version it carries (resolved per entry by
  `detect-version` from `<version-json path>`), plus its rolling line alias -
  never with a `:main` tag.
- **`lint-prettier`** (`pr-gate.yml`) runs on the runner with
  `actions/setup-node`, because the `app_test` image is PHP-only. Adjust its
  globs to the project's prettier script.
- **Cache refs**: the Docker build test and the rebuilds import per-arch
  build caches from `ghcr.io/<repository>:buildcache-<arch>` (lowercased
  repository slug, computed in-workflow). Exporting one combined multi-arch
  cache is known to trigger 504s — keep the per-arch refs.
