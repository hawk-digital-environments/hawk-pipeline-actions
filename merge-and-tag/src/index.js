const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const core = require('@actions/core');
const changelogFragments = require('../../lib/changelog-fragments');

const SYNC_FORMS = ['merge', 'cherry-pick', 'none'];
const PREPARE_COMMIT_PREFIX = 'chore: Prepare release v';
const HOTFIX_CHANGELOG_COMMIT_PREFIX = 'chore: Changelog v';
const STRICT_VERSION = /^\d+\.\d+\.\d+$/;
// A leading "-" would be parsed as a git option, not a name.
const SAFE_NAME = /^(?!-)[A-Za-z0-9._/-]+$/;

function run() {
    const version = core.getInput('version', { required: true });
    const releaseBranch = core.getInput('release-branch', { required: true });
    const targetInput = core.getInput('target');
    const changelogDir = core.getInput('changelog-dir') || '_changelog';
    const maintainedVersions = core.getInput('maintained-versions') || '.github/pipeline/config/maintained-versions.json';
    const versionJson = core.getInput('version-json');
    const developmentBranch = core.getInput('development-branch') || 'development';
    const syncFormInput = core.getInput('bookkeeping-sync');

    // Every input lands in an execSync shell string — validate before any git runs.
    if (!STRICT_VERSION.test(version)) {
        core.setFailed(
            `Invalid "version" input "${version}". ` +
            'Expected bare semver like "2.1.0" — no "v" prefix, no prerelease.'
        );
        return;
    }
    if (!SAFE_NAME.test(releaseBranch)) {
        core.setFailed(
            `Invalid "release-branch" input "${releaseBranch}". ` +
            'Only letters, digits, ".", "_", "-", "/" are allowed.'
        );
        return;
    }
    if (!SAFE_NAME.test(developmentBranch)) {
        core.setFailed(
            `Invalid "development-branch" input "${developmentBranch}". ` +
            'Only letters, digits, ".", "_", "-", "/" are allowed.'
        );
        return;
    }
    for (const [input, value] of [['changelog-dir', changelogDir], ['maintained-versions', maintainedVersions], ['version-json', versionJson]]) {
        if (value && !SAFE_NAME.test(value)) {
            core.setFailed(
                `Invalid "${input}" input "${value}". ` +
                'Only letters, digits, ".", "_", "-", "/" are allowed.'
            );
            return;
        }
    }

    if (targetInput && targetInput !== 'main' && !/^support\/\d+\.\d+$/.test(targetInput)) {
        core.setFailed(
            `Invalid target "${targetInput}". ` +
            'Expected "main" or a support line like "support/2.4".'
        );
        return;
    }

    if (syncFormInput && !SYNC_FORMS.includes(syncFormInput)) {
        core.setFailed(
            `Invalid bookkeeping-sync "${syncFormInput}". ` +
            `Valid options are: ${SYNC_FORMS.map(f => `"${f}"`).join(', ')}.`
        );
        return;
    }

    const workspace = process.env.GITHUB_WORKSPACE;
    const execOpts = { cwd: workspace, stdio: 'inherit' };

    execSync('git config --local user.email "action@github.com"', execOpts);
    execSync('git config --local user.name "GitHub Action"', execOpts);
    execSync('git fetch origin', execOpts);

    // The derived default inspects origin/<development-branch>, so it needs the fetch.
    const syncForm = syncFormInput || deriveSyncForm(releaseBranch, { developmentBranch, changelogDir, workspace });

    // ── 1. Derive the merge target when not given ───────────────────────────
    let target = targetInput;
    if (!target) {
        target = deriveTarget(releaseBranch, version, { maintainedVersions, versionJson, developmentBranch, workspace });
        if (!target) return;
    }

    // ── 2. Existing-tag guard ────────────────────────────────────────────────
    const tagStatus = remoteTagStatus(version, workspace);
    if (tagStatus === 'exists') {
        core.setFailed(
            `Tag ${version} already exists on origin. ` +
            'A re-run would push a second merge commit to ' + target + '. Nothing has been merged or pushed. ' +
            'If the release is already out, clean up the released branch manually instead.'
        );
        return;
    }
    if (tagStatus === 'unknown') {
        core.setFailed(
            'Could not check remote tags for an existing ' + version + '. ' +
            'Refusing to merge in an unknown tag state. Nothing has been pushed. Check the connection and re-run.'
        );
        return;
    }
    core.info(`Tag ${version} does not exist yet — proceeding.`);

    // ── 3. Changelog assembly and pre-merge changelog validation ─────────────
    // The merge below merges this ref: the local branch after a hotfix compile,
    // the remote branch otherwise (plan: changelog-fragments, 04-02 rule 3).
    let mergeRef = `origin/${releaseBranch}`;

    if (releaseBranch.startsWith('hotfix/')) {
        const nextMdNames = remoteMdNames(releaseBranch, `${changelogDir}/next`, workspace);
        const upgradeMdNames = remoteMdNames(releaseBranch, `${changelogDir}/next-upgrade`, workspace);
        const fragmentCount = nextMdNames.length + upgradeMdNames.length;
        const hasVersionMd = remoteFileExists(releaseBranch, `${changelogDir}/${version}.md`, workspace);

        if (fragmentCount > 0) {
            if (hasVersionMd) {
                core.setFailed(
                    `${releaseBranch} carries changelog fragments and a hand-authored ${changelogDir}/${version}.md. ` +
                    'The compile must not overwrite a hand-authored entry — remove the fragments or the file on the branch and re-run. ' +
                    'Nothing has been merged or pushed.'
                );
                return;
            }
            if (!compileHotfixChangelog(version, releaseBranch, changelogDir, workspace, upgradeMdNames.length)) return;
            mergeRef = releaseBranch;
        } else if (hasVersionMd) {
            core.info(`Changelog entry ${changelogDir}/${version}.md found on ${releaseBranch}.`);
        } else {
            core.setFailed(
                `No changelog fragments in ${changelogDir}/next/ or ${changelogDir}/next-upgrade/ and ` +
                `${changelogDir}/${version}.md does not exist on ${releaseBranch}. ` +
                `Add a fragment under ${changelogDir}/next/ to the fix pull request ` +
                '(or author the entry directly — the interim rule) and re-run. ' +
                'Nothing has been merged or pushed.'
            );
            return;
        }
    } else if (releaseBranch.startsWith('release/')) {
        if (!assertNoStrayFragments(releaseBranch, changelogDir, workspace)) return;
        if (!assertNoOverviewMarker(releaseBranch, changelogDir, version, workspace)) return;
    }

    // ── 4. Merge released branch → target ───────────────────────────────────
    core.info(`Merging ${releaseBranch} into ${target}...`);
    try {
        execSync(`git checkout -B ${target} origin/${target}`, execOpts);
        execSync(`git merge --no-ff ${mergeRef} -m "Release ${version}"`, execOpts);
    } catch (error) {
        try {
            execSync('git merge --abort', execOpts);
        } catch (abortError) {
            // No merge in progress to abort — ignore.
        }
        core.setFailed(
            `Failed to merge ${releaseBranch} into ${target}. ` +
            'Nothing has been pushed. Resolve any conflicts on the release branch and re-run.'
        );
        return;
    }

    const sha = execSync('git rev-parse HEAD', { cwd: workspace, stdio: 'pipe' })
        .toString()
        .trim();
    core.info(`Merge commit on ${target}: ${sha}`);

    // ── 5. Tag the merge commit ─────────────────────────────────────────────
    core.info(`Creating tag ${version} at ${sha}...`);
    execSync(`git tag ${version} ${sha}`, execOpts);

    // ── 6. Push target and tag ──────────────────────────────────────────────
    execSync(`git push origin ${target}`, execOpts);
    core.info(`Pushed to ${target}.`);
    execSync(`git push origin ${version}`, execOpts);
    core.info(`Tag ${version} pushed.`);

    // ── 7. Bookkeeping sync → development (best effort) ─────────────────────
    if (syncForm === 'none') {
        core.info(`bookkeeping-sync is "none" — no sync to ${developmentBranch}.`);
    } else {
        syncBookkeeping(syncForm, version, releaseBranch, mergeRef, developmentBranch, workspace);
    }

    // ── 8. Delete the released branch ────────────────────────────────────────
    core.info(`Deleting ${releaseBranch}...`);
    execSync(`git push origin --delete ${releaseBranch}`, execOpts);
    core.info(`${releaseBranch} deleted. Release ${version} is complete.`);
}

/**
 * Derived bookkeeping-sync default, computed per call after "git fetch origin".
 * release/*: "merge" when the repository is in fragment mode — a
 * "<changelog-dir>/next" directory exists on origin/<development-branch> — because the
 * prepare commit deletes the fragments and adds the compiled file, so the back-merge
 * cannot conflict on a shared file; "cherry-pick" otherwise, the accepted interim of
 * single-file repositories whose next.md conflict is theirs. hotfix/*: "none" — the
 * fix was born on a newer line and its forward port is a separate step.
 */
function deriveSyncForm(releaseBranch, opts) {
    if (!releaseBranch.startsWith('release/')) return 'none';
    try {
        execSync(
            `git cat-file -e "origin/${opts.developmentBranch}:${opts.changelogDir}/next"`,
            { cwd: opts.workspace, stdio: 'pipe' }
        );
        return 'merge';
    } catch (error) {
        return 'cherry-pick';
    }
}

/**
 * Target derivation is defined for release/* and hotfix/x.y.z only:
 * a release goes to main; a hotfix goes to main when its line is the
 * current line, else to the line's support branch.
 */
function deriveTarget(releaseBranch, version, opts) {
    if (releaseBranch.startsWith('release/')) {
        return 'main';
    }

    if (!releaseBranch.startsWith('hotfix/')) {
        core.setFailed(
            `Cannot derive a target for "${releaseBranch}". ` +
            'Target derivation is defined for release/* and hotfix/* branches only. ' +
            'Pass the target input explicitly to override.'
        );
        return null;
    }

    const line = lineOf(version);
    if (!line) {
        core.setFailed(
            `"${version}" is not a full X.Y.Z version — cannot derive the hotfix target. ` +
            'Pass the target input explicitly to override.'
        );
        return null;
    }

    const current = resolveCurrentLine(opts);
    if (current === null) return null;

    if (line === current) {
        core.info(`Line ${line} is the current line — hotfix target is main.`);
        return 'main';
    }
    core.info(`Line ${line} is not the current line (${current}) — hotfix target is support/${line}.`);
    return `support/${line}`;
}

function lineOf(version) {
    const match = String(version).match(/^v?(\d+\.\d+)\.\d+$/);
    return match ? match[1] : null;
}

/**
 * The current line comes from maintained-versions on the development branch.
 * Every repository predates that file, so an absent file falls back to the
 * version carried on main. A present-but-broken file fails loudly instead.
 */
function resolveCurrentLine(opts) {
    const { maintainedVersions, versionJson, developmentBranch, workspace } = opts;

    let raw;
    try {
        raw = execSync(
            `git show "origin/${developmentBranch}:${maintainedVersions}"`,
            { cwd: workspace, stdio: 'pipe' }
        ).toString();
    } catch (error) {
        core.warning(
            `${maintainedVersions} not found on origin/${developmentBranch} — ` +
            'deriving the current line from the version on main.'
        );
        return fallbackCurrentLine(versionJson, workspace);
    }

    let current;
    try {
        const parsed = JSON.parse(raw);
        const map = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.lines : null;
        current = map && typeof map === 'object' && !Array.isArray(map)
            ? Object.keys(map).filter(line => map[line] === 'current')
            : null;
    } catch (error) {
        current = null;
    }

    if (!current || current.length !== 1) {
        core.setFailed(
            `Expected ${maintainedVersions} on origin/${developmentBranch} to map exactly one line to "current" ` +
            'under a "lines" key (each line maps to "current", "supported" or "frozen"), ' +
            `but found: ${current && current.length ? current.join(', ') : 'none'}. ` +
            'Fix the file or pass the target input explicitly.'
        );
        return null;
    }

    return current[0];
}

function fallbackCurrentLine(versionJson, workspace) {
    if (!versionJson) {
        core.setFailed(
            'Cannot derive the hotfix target: no maintained-versions file and no version-json input. ' +
            'Set version-json (path to the project\'s version file) or pass the target input explicitly.'
        );
        return null;
    }

    let data;
    try {
        data = JSON.parse(
            execSync(`git show "origin/main:${versionJson}"`, { cwd: workspace, stdio: 'pipe' }).toString()
        );
    } catch (error) {
        core.setFailed(
            `Could not read the version from "${versionJson}" on origin/main: ${error.message}. ` +
            'Pass the target input explicitly.'
        );
        return null;
    }

    const line = lineOf(data.version);
    if (!line) {
        core.setFailed(
            `"version" in "${versionJson}" on origin/main ("${data.version}") is not an X.Y.Z version. ` +
            'Pass the target input explicitly.'
        );
        return null;
    }

    return line;
}

/**
 * Checks the remote for an existing tag. Uses ls-remote --exit-code:
 * status 2 means the tag is absent; anything else is an unknown state.
 */
function remoteTagStatus(version, workspace) {
    try {
        execSync(
            `git ls-remote --exit-code --tags origin refs/tags/${version}`,
            { cwd: workspace, stdio: 'pipe' }
        );
        return 'exists';
    } catch (error) {
        return error.status === 2 ? 'absent' : 'unknown';
    }
}

/**
 * Best effort: the tag is already out when this runs, so a failed sync
 * only logs — the caller deletes the released branch regardless. An
 * automated conflicting sync on an ephemeral runner cannot hand its tree
 * to a human; the fallback is a manual sync by the maintainer.
 */
function syncBookkeeping(syncForm, version, releaseBranch, mergeRef, developmentBranch, workspace) {
    const execOpts = { cwd: workspace, stdio: 'inherit' };

    if (syncForm === 'merge') {
        core.info(`Merging ${releaseBranch} into ${developmentBranch}...`);
        try {
            execSync(`git checkout -B ${developmentBranch} origin/${developmentBranch}`, execOpts);
            execSync(`git merge --no-ff ${mergeRef} -m "chore: Back-merge release ${version} into ${developmentBranch}"`, execOpts);
            execSync(`git push origin ${developmentBranch}`, execOpts);
            core.info(`Pushed back-merge to ${developmentBranch}.`);
        } catch (error) {
            try {
                execSync('git merge --abort', execOpts);
            } catch (abortError) {
                // No merge in progress to abort — ignore.
            }
            core.error(
                `Failed to merge ${releaseBranch} into ${developmentBranch}.\n` +
                `Tag ${version} has already been pushed — the release pipeline is running.\n` +
                `Please resolve the conflict manually and push the back-merge to ${developmentBranch}.`
            );
        }
        return;
    }

    core.info(`Cherry-picking the prepare commit onto ${developmentBranch}...`);

    let prepareSha = '';
    try {
        prepareSha = execSync(
            `git log ${mergeRef} --fixed-strings --grep "${PREPARE_COMMIT_PREFIX}${version}" --format=%H -1`,
            { cwd: workspace, stdio: 'pipe' }
        ).toString().trim();
    } catch (error) {
        // Fall through to the missing-commit error below.
    }

    if (!prepareSha) {
        core.error(
            `No prepare commit "${PREPARE_COMMIT_PREFIX}${version}" found on ${releaseBranch}.\n` +
            `Tag ${version} has already been pushed — the release pipeline is running.\n` +
            `Please sync the bookkeeping to ${developmentBranch} manually.`
        );
        return;
    }

    try {
        execSync(`git checkout -B ${developmentBranch} origin/${developmentBranch}`, execOpts);
        execSync(`git cherry-pick -x ${prepareSha}`, execOpts);
        execSync(`git push origin ${developmentBranch}`, execOpts);
        core.info(`Cherry-picked ${prepareSha} onto ${developmentBranch} and pushed.`);
    } catch (error) {
        try {
            execSync('git cherry-pick --abort', execOpts);
        } catch (abortError) {
            // No cherry-pick in progress to abort — ignore.
        }
        core.error(
            `Failed to cherry-pick the prepare commit onto ${developmentBranch}.\n` +
            `Tag ${version} has already been pushed — the release pipeline is running.\n` +
            'Fragment-mode repositories sync by merge instead (bookkeeping-sync: "merge"); ' +
            `the interim cherry-pick conflicts on next.md by construction when ${developmentBranch} accumulated entries. ` +
            `Please complete the sync manually: cherry-pick ${prepareSha} onto ${developmentBranch}, resolve the conflict, and push.`
        );
    }
}

// ── Changelog assembly and pre-merge validation ─────────────────────────────

/**
 * `*.md` names of the DIRECT children of one directory on the remote branch. A
 * directory holding only its ".gitignore" returns [], and a nested "next/sub/x.md"
 * is not counted either — the compile's fs.readdirSync is non-recursive, so the
 * remote presence check must see exactly what the local compile would see
 * (plan: changelog-fragments, 04-02 rule 1). An absent directory returns [].
 */
function remoteMdNames(releaseBranch, dir, workspace) {
    try {
        return execSync(
            `git ls-tree --name-only "origin/${releaseBranch}" -- "${dir}/"`,
            { cwd: workspace, stdio: 'pipe' }
        ).toString().split('\n').filter(name => name.endsWith('.md'));
    } catch (error) {
        return [];
    }
}

function remoteFileExists(releaseBranch, filePath, workspace) {
    try {
        execSync(
            `git cat-file -e "origin/${releaseBranch}:${filePath}"`,
            { cwd: workspace, stdio: 'pipe' }
        );
        return true;
    } catch (error) {
        return false;
    }
}

/**
 * Release-mode refusal: fragments added after Release 1 was compiled can no longer be
 * consumed, so they must not ride the merge into the target branches. A directory with
 * only its ".gitignore" does not refuse.
 */
function assertNoStrayFragments(releaseBranch, changelogDir, workspace) {
    const strays = remoteMdNames(releaseBranch, `${changelogDir}/next`, workspace);
    if (strays.length === 0) return true;

    core.setFailed(
        `${changelogDir}/next/ still holds fragment(s) on ${releaseBranch}: ${strays.join(', ')}. ` +
        'A fragment added after the release was compiled can no longer be consumed — ' +
        'move its content into the compiled changelog entry on the branch and delete the fragment. ' +
        'Nothing has been merged or pushed.'
    );
    return false;
}

/**
 * Release-mode refusal: the release manager must replace or remove the Overview TODO
 * marker on the release branch during the review window (plan: changelog-fragments,
 * 04-02 "The Overview marker"). An absent "<version>-upgrade.md" passes.
 */
function assertNoOverviewMarker(releaseBranch, changelogDir, version, workspace) {
    let upgradeMd;
    try {
        upgradeMd = execSync(
            `git show "origin/${releaseBranch}:${changelogDir}/${version}-upgrade.md"`,
            { cwd: workspace, stdio: 'pipe' }
        ).toString();
    } catch (error) {
        return true;
    }

    if (upgradeMd.includes(changelogFragments.OVERVIEW_MARKER)) {
        core.setFailed(
            `${changelogDir}/${version}-upgrade.md on ${releaseBranch} still carries the Overview TODO marker. ` +
            'Replace or remove the marker on the release branch, then re-run. ' +
            'Nothing has been merged or pushed.'
        );
        return false;
    }
    return true;
}

/**
 * Reads and validates one fragment directory of the local checkout: enumerates the
 * `*.md` fragments (a malformed filename fails), then parses each fragment against
 * the skeleton, reporting all validation failures together. An absent or empty
 * directory yields no fragments — the no-content check downstream decides whether
 * that is fatal. Returns null (after setFailed) on validation failure.
 */
function collectHotfixFragments(dir, label, skeleton) {
    let entries;
    try {
        entries = fs.readdirSync(dir);
    } catch (error) {
        return { names: [], parsed: [] };
    }

    const selection = changelogFragments.selectFragmentNames(entries);
    if (selection.errors.length > 0) {
        core.setFailed(
            `Invalid changelog fragment filename(s) in "${label}": ` +
            selection.errors.map(error => `"${error.name}" ${error.reason}`).join('; ') + '. ' +
            'Nothing has been merged or pushed.'
        );
        return null;
    }

    const parsed = [];
    const failures = [];
    for (const name of selection.names) {
        try {
            parsed.push(changelogFragments.parseFragment(fs.readFileSync(path.join(dir, name), 'utf8'), name, skeleton));
        } catch (error) {
            failures.push(`- ${error.message}`);
        }
    }

    if (failures.length > 0) {
        core.setFailed(`Changelog fragment validation failed:\n${failures.join('\n')}\nNothing has been merged or pushed.`);
        return null;
    }

    return { names: selection.names, parsed };
}

/**
 * Hotfix assembly (plan: changelog-fragments, 04-02 rules 2-6): compiles the branch's
 * fragments into "<version>.md" / "<version>-upgrade.md" on a LOCAL checkout of the
 * branch and commits them there ("chore: Changelog v<version>"). The merge then
 * merges that local ref, so the compile commit rides the merge while nothing is
 * pushed early. The "next.md" skeleton must exist on origin/<branch>; the
 * "next-upgrade.md" skeleton only while next-upgrade/ carries fragments
 * (upgradeFragmentCount comes from the same remote listing that triggered the
 * compile). The marker is never emitted in hotfix mode — a guide without
 * "## Overview" prose fails the compile instead. Returns false (after setFailed)
 * when the compile fails; nothing has been merged or pushed at that point.
 */
function compileHotfixChangelog(version, releaseBranch, changelogDir, workspace, upgradeFragmentCount) {
    const execOpts = { cwd: workspace, stdio: 'inherit' };

    let nextSkeleton;
    try {
        nextSkeleton = execSync(
            `git show "origin/${releaseBranch}:${changelogDir}/next.md"`,
            { cwd: workspace, stdio: 'pipe' }
        ).toString();
    } catch (error) {
        core.setFailed(
            `The skeleton "${changelogDir}/next.md" must exist on origin/${releaseBranch} for the hotfix compile — ` +
            'it ships with the repository\'s fragment adoption. ' +
            'Nothing has been merged or pushed.'
        );
        return false;
    }

    let upgradeSkeleton = null;
    if (upgradeFragmentCount > 0) {
        try {
            upgradeSkeleton = execSync(
                `git show "origin/${releaseBranch}:${changelogDir}/next-upgrade.md"`,
                { cwd: workspace, stdio: 'pipe' }
            ).toString();
        } catch (error) {
            core.setFailed(
                `The skeleton "${changelogDir}/next-upgrade.md" must exist on origin/${releaseBranch} ` +
                `while ${changelogDir}/next-upgrade/ carries fragments — it ships with the repository's fragment adoption. ` +
                'Nothing has been merged or pushed.'
            );
            return false;
        }
    }

    core.info(`Compiling the changelog from fragments on ${releaseBranch}...`);
    try {
        execSync(`git checkout -B ${releaseBranch} origin/${releaseBranch}`, execOpts);
    } catch (error) {
        core.setFailed(
            `Failed to check out ${releaseBranch} for the compile: ${error.message}. ` +
            'Nothing has been merged or pushed.'
        );
        return false;
    }

    const changelogDirPath = path.join(workspace, changelogDir);
    const skeleton = changelogFragments.parseSkeleton(nextSkeleton);
    const next = collectHotfixFragments(path.join(changelogDirPath, 'next'), `${changelogDir}/next/`, skeleton);
    if (next === null) return false;
    const upgrade = upgradeFragmentCount > 0
        ? collectHotfixFragments(
            path.join(changelogDirPath, 'next-upgrade'),
            `${changelogDir}/next-upgrade/`,
            changelogFragments.parseSkeleton(upgradeSkeleton)
        )
        : { names: [], parsed: [] };
    if (upgrade === null) return false;

    const processed = changelogFragments.processMarkdownContent(changelogFragments.assembleDocument(nextSkeleton, next.parsed), { version });
    if (!processed) {
        core.setFailed(
            'The changelog fragments contain no content beyond the skeleton hints. ' +
            `Add your changes under the relevant section headings in ${changelogDir}/next/ on ${releaseBranch}. ` +
            'Nothing has been merged or pushed.'
        );
        return false;
    }

    let upgradeNames = [];
    if (upgrade.names.length > 0) {
        const upgradeProcessed = changelogFragments.processMarkdownContent(changelogFragments.assembleDocument(upgradeSkeleton, upgrade.parsed), { version });
        if (upgradeProcessed) {
            if (!changelogFragments.hasOverviewSection(upgradeProcessed)) {
                core.setFailed(
                    `The upgrade fragments produced a ${version}-upgrade.md guide but none of them contributed "## Overview" prose. ` +
                    'A hotfix has no review window for the TODO marker, so the compile fails: ' +
                    'add the prose to the upgrade fragment, or remove the upgrade fragment. ' +
                    'Nothing has been merged or pushed.'
                );
                return false;
            }
            fs.writeFileSync(path.join(changelogDirPath, `${version}-upgrade.md`), `${upgradeProcessed}\n`);
            core.info(`Created ${version}-upgrade.md from ${upgrade.names.length} upgrade fragment(s).`);
        } else {
            core.info('The upgrade fragments contain only skeleton hints — no upgrade guide will be included.');
        }
        upgradeNames = upgrade.names;
    } else {
        core.info(`No upgrade fragments in "${changelogDir}/next-upgrade/" — no upgrade guide will be included.`);
    }

    fs.writeFileSync(path.join(changelogDirPath, `${version}.md`), `${processed}\n`);
    core.info(`Created ${version}.md from ${next.names.length} changelog fragment(s).`);

    const consumed = [
        ...next.names.map(name => `"${changelogDir}/next/${name}"`),
        ...upgradeNames.map(name => `"${changelogDir}/next-upgrade/${name}"`)
    ];
    try {
        if (consumed.length > 0) execSync(`git rm -q -- ${consumed.join(' ')}`, execOpts);
        execSync(`git add "${changelogDir}"`, execOpts);
        execSync(`git commit -m "${HOTFIX_CHANGELOG_COMMIT_PREFIX}${version}"`, execOpts);
    } catch (error) {
        core.setFailed(
            `Failed to commit the compiled changelog on ${releaseBranch}: ${error.message}. ` +
            'Nothing has been merged or pushed.'
        );
        return false;
    }
    core.info(`Committed the compiled changelog on ${releaseBranch} ("${HOTFIX_CHANGELOG_COMMIT_PREFIX}${version}").`);
    return true;
}

run();
