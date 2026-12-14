const { execSync } = require('child_process');
const core = require('@actions/core');

const SYNC_FORMS = ['merge', 'cherry-pick', 'none'];
const PREPARE_COMMIT_PREFIX = 'chore: Prepare release v';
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
    const syncForm = core.getInput('bookkeeping-sync') || deriveSyncForm(releaseBranch);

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

    if (!SYNC_FORMS.includes(syncForm)) {
        core.setFailed(
            `Invalid bookkeeping-sync "${syncForm}". ` +
            `Valid options are: ${SYNC_FORMS.map(f => `"${f}"`).join(', ')}.`
        );
        return;
    }

    const workspace = process.env.GITHUB_WORKSPACE;
    const execOpts = { cwd: workspace, stdio: 'inherit' };

    execSync('git config --local user.email "action@github.com"', execOpts);
    execSync('git config --local user.name "GitHub Action"', execOpts);
    execSync('git fetch origin', execOpts);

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

    // ── 3. Hotfix changelog guard ───────────────────────────────────────────
    if (releaseBranch.startsWith('hotfix/')) {
        try {
            execSync(
                `git cat-file -e "origin/${releaseBranch}:${changelogDir}/${version}.md"`,
                { cwd: workspace, stdio: 'pipe' }
            );
            core.info(`Changelog entry ${changelogDir}/${version}.md found on ${releaseBranch}.`);
        } catch (error) {
            core.setFailed(
                `${changelogDir}/${version}.md does not exist on ${releaseBranch}. ` +
                'A hotfix carries its changelog entry directly on the branch — add it to the fix pull request and re-run. ' +
                'Nothing has been merged or pushed.'
            );
            return;
        }
    }

    // ── 4. Merge released branch → target ───────────────────────────────────
    core.info(`Merging ${releaseBranch} into ${target}...`);
    try {
        execSync(`git checkout -B ${target} origin/${target}`, execOpts);
        execSync(`git merge --no-ff origin/${releaseBranch} -m "Release ${version}"`, execOpts);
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
        syncBookkeeping(syncForm, version, releaseBranch, developmentBranch, workspace);
    }

    // ── 8. Delete the released branch ────────────────────────────────────────
    core.info(`Deleting ${releaseBranch}...`);
    execSync(`git push origin --delete ${releaseBranch}`, execOpts);
    core.info(`${releaseBranch} deleted. Release ${version} is complete.`);
}

/**
 * Interim default until the changelog fragments initiative lands:
 * releases cherry-pick their prepare commit onto development; hotfixes
 * skip the sync because their forward port is a separate step.
 */
function deriveSyncForm(releaseBranch) {
    return releaseBranch.startsWith('release/') ? 'cherry-pick' : 'none';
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
function syncBookkeeping(syncForm, version, releaseBranch, developmentBranch, workspace) {
    const execOpts = { cwd: workspace, stdio: 'inherit' };

    if (syncForm === 'merge') {
        core.info(`Merging ${releaseBranch} into ${developmentBranch}...`);
        try {
            execSync(`git checkout -B ${developmentBranch} origin/${developmentBranch}`, execOpts);
            execSync(`git merge --no-ff origin/${releaseBranch} -m "chore: Back-merge release ${version} into ${developmentBranch}"`, execOpts);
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
            `git log origin/${releaseBranch} --fixed-strings --grep "${PREPARE_COMMIT_PREFIX}${version}" --format=%H -1`,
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
            `The interim sync conflicts on next.md by construction when ${developmentBranch} accumulated entries. ` +
            `Please complete the sync manually: cherry-pick ${prepareSha} onto ${developmentBranch}, resolve the conflict, and push.`
        );
    }
}

run();
