const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const core = require('@actions/core');
const semver = require('semver');
const marked = require('marked');
const changelogFragments = require('../../lib/changelog-fragments');

const DEFAULT_NEXT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'next-template.md'), 'utf8');
const DEFAULT_NEXT_UPGRADE_TEMPLATE = fs.readFileSync(path.join(__dirname, 'next-upgrade-template.md'), 'utf8');

const MODES = ['release', 'hotfix', 'support'];
const LINE_PATTERN = /^(\d+)\.(\d+)$/;
const SOURCE_REF_PATTERN = /^[\w.\-/]+$/;

/**
 * Processes a markdown changelog file in two stages:
 *
 * Stage 1 — Strip template placeholder comments:
 *   marked tokenizes [//]: # (text) as { type: "def", tag: "//", href: "#", title: "text" }.
 *   We filter those tokens out before doing anything else.
 *
 * Stage 2 — Remove empty sections (iterates until stable):
 *   A heading is removed if its direct token body contains no meaningful content
 *   AND the next heading is at the same depth or shallower (not a child).
 *   Repeats so that cascading empty parents are also cleaned up.
 *
 * Stage 3 — Reconstruct markdown from the remaining tokens, preserving original formatting and replace markers.
 *
 * Markdown is reconstructed from token.raw, preserving the original formatting exactly.
 * Returns the processed body without h1, or null if nothing real remained.
 */
function processMarkdownContent(rawContent, args) {
    // Stage 1: tokenize and strip template comments
    const allTokens = marked.lexer(rawContent);
    const tokens = allTokens.filter(
        token => !(token.type === 'def' && token.tag === '//')
    );

    // Group tokens into sections: { heading: token|null, tokens: token[] }
    // Each heading starts a new section; everything until the next heading is its body.
    let sections = [];
    let currentHeading = null;
    let currentTokens = [];

    for (const token of tokens) {
        if (token.type === 'heading') {
            sections.push({ heading: currentHeading, tokens: currentTokens });
            currentHeading = token;
            currentTokens = [];
        } else {
            currentTokens.push(token);
        }
    }
    sections.push({ heading: currentHeading, tokens: currentTokens });

    // A section body has meaningful content if it contains anything other than whitespace
    const hasContent = (sectionTokens) => sectionTokens.some(t => t.type !== 'space');

    // Stage 2: iteratively drop empty sections until the list stabilises
    let changed = true;
    while (changed) {
        changed = false;
        const kept = [];

        for (let i = 0; i < sections.length; i++) {
            const section = sections[i];
            const next = sections[i + 1];

            // Pre-document content (before the first heading): keep if non-empty
            if (section.heading === null) {
                if (hasContent(section.tokens)) kept.push(section);
                else changed = true;
                continue;
            }

            // Direct content present: always keep
            if (hasContent(section.tokens)) {
                kept.push(section);
                continue;
            }

            // Empty body: keep only if the next heading is a child (deeper level),
            // meaning this heading is a container whose children justify its presence
            const nextDepth = next?.heading?.depth ?? null;
            if (nextDepth !== null && nextDepth > section.heading.depth) {
                kept.push(section); // parent container — re-evaluated next iteration
            } else {
                changed = true;
            }
        }

        sections = kept;
    }

    if (sections.length === 0) return null;

    // Reconstruct markdown from token.raw — preserves original formatting exactly
    return sections
        .map(section => {
            const parts = [];
            if (section.heading) {
                parts.push(section.heading.raw.trimEnd());
            }
            const body = section.tokens.map(t => t.raw).join('').trim();
            if (body) parts.push(body);
            return parts.join('\n\n');
        })
        .join('\n\n')
        .trim()
        .replace(/%%VERSION%%/g, args.version || 'unknown-version');
}

/**
 * Resolves a template string from an optional file path (relative to the workspace root)
 * or falls back to the built-in default template.
 *
 * @param {string} inputPath - Path provided via action input (may be empty/undefined).
 * @param {string} defaultTemplate - The bundled default template content.
 * @param {string} workspace - Absolute path to GITHUB_WORKSPACE.
 * @param {string} inputName - Input name used in error messages.
 * @returns {string} The resolved template content.
 */
function resolveTemplate(inputPath, defaultTemplate, workspace, inputName) {
    if (!inputPath) return defaultTemplate;

    const fullPath = path.resolve(workspace, inputPath);
    if (!fs.existsSync(fullPath)) {
        core.setFailed(
            `Custom template for "${inputName}" not found at: ${inputPath}`
        );
        process.exit(1);
    }

    const content = fs.readFileSync(fullPath, 'utf8');
    core.info(`Using custom template for "${inputName}" from: ${inputPath}`);
    return content;
}

/**
 * Parses the "version" input in support mode, where it carries the line rather than a
 * patch version. Accepts major.minor (e.g. "2.4"); a full semver (e.g. "2.4.0") is also
 * accepted and its patch part is ignored.
 *
 * @param {string} input - The raw "version" input.
 * @returns {string|null} The line as "major.minor", or null when neither form matches.
 */
function parseSupportLine(input) {
    const lineMatch = input.match(LINE_PATTERN);
    if (lineMatch) return `${lineMatch[1]}.${lineMatch[2]}`;
    if (semver.valid(input)) return `${semver.major(input)}.${semver.minor(input)}`;
    return null;
}

/**
 * Resolves the newest tag of a version line (e.g. "2.4") from the remote with
 * `git ls-remote --tags`, the same technique detect-version uses.
 * Fails the action when the line has no tags on the remote.
 *
 * @param {string} line - The major.minor line, e.g. "2.4".
 * @param {string} mode - The action mode, used in error messages.
 * @param {string} workspace - Absolute path to GITHUB_WORKSPACE.
 * @returns {{name: string, clean: string}} The raw tag name and its cleaned semver.
 */
function resolveLineNewestTag(line, mode, workspace) {
    let raw;
    try {
        raw = execSync(`git ls-remote --tags origin "refs/tags/${line}.*"`, {
            cwd: workspace,
            stdio: 'pipe'
        }).toString();
    } catch (error) {
        core.setFailed(`Could not list remote tags for line ${line}: ${error.message}`);
        process.exit(1);
    }

    const names = raw.split('\n')
        .filter(Boolean)
        .map(row => row.split('\t')[1])
        .filter(ref => ref && ref.startsWith('refs/tags/'))
        .map(ref => ref.replace('refs/tags/', '').replace(/\^\{\}$/, ''));

    const [lineMajor, lineMinor] = line.split('.').map(Number);
    const tags = [...new Set(names)]
        .map(name => ({ name, clean: semver.clean(name) }))
        .filter(tag => tag.clean !== null)
        .filter(tag => !semver.prerelease(tag.clean))
        .filter(tag => semver.major(tag.clean) === lineMajor && semver.minor(tag.clean) === lineMinor)
        .sort((a, b) => semver.rcompare(a.clean, b.clean));

    if (tags.length === 0) {
        core.setFailed(
            `No tags found for line ${line} on the remote. ` +
            (mode === 'hotfix'
                ? 'A patch version is derived from the line\'s newest tag, so a hotfix is impossible without one.'
                : 'A support branch is cut from the line\'s newest tag — pass "source-ref" explicitly to override.')
        );
        process.exit(1);
    }

    return tags[0];
}

/**
 * Version guard for hotfix mode: the requested patch must be exactly the line's
 * newest patch plus one (2.4.5 → 2.4.6). A patch version is derived, never chosen.
 */
function assertPatchFollowsNewestTag(version, lineNewestTag) {
    const newest = lineNewestTag.clean;
    const line = `${semver.major(newest)}.${semver.minor(newest)}`;
    const expected = `${line}.${semver.patch(newest) + 1}`;

    if (version !== expected) {
        core.setFailed(
            `Version guard: "${version}" is not the next patch of line ${line}. ` +
            `Its newest tag is "${newest}", so the next patch release must be "${expected}". ` +
            'A patch version is derived from the line, never chosen.'
        );
        process.exit(1);
    }
    core.info(`Version guard passed: ${version} is the next patch after "${newest}".`);
}

/**
 * Lazily creates support/<line> from the line's newest tag on the line's first hotfix.
 * Skips quietly when the branch already exists on the remote.
 */
function ensureSupportBranch(line, lineNewestTag, workspace) {
    const supportBranch = `support/${line}`;

    try {
        execSync(`git ls-remote --exit-code origin refs/heads/${supportBranch}`, {
            cwd: workspace,
            stdio: 'pipe'
        });
        core.info(`Support branch "${supportBranch}" already exists on the remote — skipping creation.`);
        return;
    } catch {
        // Not on the remote yet — create it below.
    }

    const tag = lineNewestTag.name;
    execSync(`git fetch origin +refs/tags/${tag}:refs/tags/${tag}`, { cwd: workspace, stdio: 'inherit' });
    const sha = execSync(`git rev-parse "${tag}^{commit}"`, { cwd: workspace, stdio: 'pipe' }).toString().trim();
    execSync(`git push origin ${sha}:refs/heads/${supportBranch}`, { cwd: workspace, stdio: 'inherit' });
    core.info(`Created support branch "${supportBranch}" at tag ${tag} (${sha.slice(0, 12)}).`);
}

async function run() {
    const version = core.getInput('version', { required: true });
    const mode = (core.getInput('mode') || 'release').toLowerCase();
    const sourceRef = core.getInput('source-ref');
    const changelogDir = core.getInput('changelog-dir') || '_changelog';
    const versionJson = core.getInput('version-json');
    const versionUpdater = core.getInput('version-updater');
    const nextTemplatePath = core.getInput('next-template');
    const nextUpgradeTemplatePath = core.getInput('next-upgrade-template');
    const shellScript = core.getInput('shell');

    if (!MODES.includes(mode)) {
        core.setFailed(
            `Unknown mode "${mode}". Valid options are: ${MODES.map(m => `"${m}"`).join(', ')}.`
        );
        return;
    }

    if (versionJson && versionUpdater) {
        core.setFailed(
            'Inputs "version-json" and "version-updater" are mutually exclusive. Please set only one.'
        );
        return;
    }

    let line = null;
    if (mode === 'support') {
        line = parseSupportLine(version);
        if (!line) {
            core.setFailed(
                `"${version}" is not a valid line for support mode. ` +
                'Provide the major.minor line (e.g. 2.4). A full version (e.g. 2.4.0) is also accepted; its patch part is ignored.'
            );
            return;
        }
    } else if (!semver.valid(version)) {
        core.setFailed(
            `"${version}" is not a valid semver version. ` +
            'Please provide a version in the format X.Y.Z (e.g. 2.1.0).'
        );
        return;
    } else {
        line = `${semver.major(version)}.${semver.minor(version)}`;
    }

    if (sourceRef && !SOURCE_REF_PATTERN.test(sourceRef)) {
        core.setFailed(
            `"${sourceRef}" is not a valid git ref for "source-ref". Expected a branch, tag, or SHA.`
        );
        return;
    }

    const branchName = mode === 'release' ? `release/${version}`
        : mode === 'hotfix' ? `hotfix/${version}`
        : `support/${line}`;

    const workspace = process.env.GITHUB_WORKSPACE;
    const changelogDirPath = path.join(workspace, changelogDir);
    const execOpts = { cwd: workspace, stdio: 'inherit' };

    // The line's newest tag anchors the version guard, the lazy support branch, and the derived source.
    let lineNewestTag = null;
    if (mode === 'hotfix' || (mode === 'support' && !sourceRef)) {
        lineNewestTag = resolveLineNewestTag(line, mode, workspace);
    }

    if (mode === 'hotfix') {
        assertPatchFollowsNewestTag(version, lineNewestTag);
    }

    // The next.md templates only matter for release mode's changelog assembly.
    const NEXT_TEMPLATE = mode === 'release'
        ? resolveTemplate(nextTemplatePath, DEFAULT_NEXT_TEMPLATE, workspace, 'next-template')
        : null;
    const NEXT_UPGRADE_TEMPLATE = mode === 'release'
        ? resolveTemplate(nextUpgradeTemplatePath, DEFAULT_NEXT_UPGRADE_TEMPLATE, workspace, 'next-upgrade-template')
        : null;

    try {
        execSync(`git ls-remote --exit-code origin refs/heads/${branchName}`, {
            cwd: workspace,
            stdio: 'pipe'
        });
        core.setFailed(
            `Branch "${branchName}" already exists on the remote. ` +
            'Delete it first, or choose a different version.'
        );
        return;
    } catch {
        core.info(`No existing "${branchName}" found — proceeding.`);
    }

    if (mode !== 'support') {
        const versionMdPath = path.join(changelogDirPath, `${version}.md`);
        if (fs.existsSync(versionMdPath)) {
            core.setFailed(
                `${changelogDir}/${version}.md already exists. ` +
                'Did you already prepare this release? Remove the file if you want to start over.'
            );
            return;
        }
    }

    if (mode === 'hotfix') {
        ensureSupportBranch(line, lineNewestTag, workspace);
    }

    let fetchRef = null;
    let sourceDescription;
    if (sourceRef) {
        fetchRef = sourceRef;
        sourceDescription = `"${sourceRef}" (source-ref)`;
    } else if (mode === 'release') {
        sourceDescription = `the checked-out HEAD (${process.env.GITHUB_REF_NAME || 'unknown ref'}, expected to be "development")`;
    } else {
        fetchRef = `refs/tags/${lineNewestTag.name}`;
        sourceDescription = `the line's newest tag "${lineNewestTag.name}"`;
    }

    core.info(`Creating "${branchName}" (mode: ${mode}) from ${sourceDescription}.`);

    if (fetchRef) {
        execSync(`git fetch origin ${fetchRef}`, execOpts);
        execSync(`git checkout -b ${branchName} FETCH_HEAD`, execOpts);
    } else {
        execSync(`git checkout -b ${branchName}`, execOpts);
    }

    if (mode === 'release') {
        const nextFragmentsDir = path.join(changelogDirPath, 'next');
        if (fs.existsSync(nextFragmentsDir) && fs.statSync(nextFragmentsDir).isDirectory()) {
            compileReleaseChangelogFromFragments(changelogDirPath, changelogDir, version, NEXT_TEMPLATE, NEXT_UPGRADE_TEMPLATE);
        } else {
            processNextMd(changelogDirPath, version, NEXT_TEMPLATE);
            processNextUpgradeMd(changelogDirPath, version, NEXT_UPGRADE_TEMPLATE);
        }
    }
    // Hotfix mode performs no changelog assembly: the fix pull request authors
    // <version>.md on the branch directly, and next.md on development keeps accumulating.

    if (mode === 'support') {
        execSync(`git push origin ${branchName}`, execOpts);
        core.info(`Support branch "${branchName}" created and pushed.`);
        return;
    }

    await updateVersion(version, versionJson, versionUpdater, workspace);

    if (shellScript) {
        core.info('Running custom shell script...');
        execSync(shellScript, { cwd: workspace, stdio: 'inherit', shell: '/bin/sh' });
        core.info('Custom shell script completed.');
    }

    execSync('git config --local user.email "action@github.com"', execOpts);
    execSync('git config --local user.name "GitHub Action"', execOpts);
    execSync(`git add "${changelogDir}"`, execOpts);

    if (versionJson) {
        execSync(`git add "${versionJson}"`, execOpts);
    } else if (versionUpdater) {
        execSync('git add -u', execOpts);
    }

    if (shellScript) {
        core.info('Staging all changes produced by the shell script (git add -u).');
        execSync('git add -u', execOpts);
    }

    execSync(`git commit -m "chore: Prepare release v${version}"`, execOpts);
    execSync(`git push origin ${branchName}`, execOpts);

    core.info(`Branch "${branchName}" created and pushed. Ready for merge-and-tag.`);
}

function processNextMd(changelogDirPath, version, nextTemplate) {
    const nextMdPath = path.join(changelogDirPath, 'next.md');
    const versionMdPath = path.join(changelogDirPath, `${version}.md`);

    if (!fs.existsSync(nextMdPath)) {
        core.setFailed(
            'No next.md found in the changelog directory. ' +
            'Please write the changelog entry before creating a release branch.'
        );
        process.exit(1);
    }

    const processed = processMarkdownContent(fs.readFileSync(nextMdPath, 'utf8'), {version});

    if (!processed) {
        core.setFailed(
            'next.md contains no content beyond the template placeholders. ' +
            'Add your changes under the relevant section headings before creating a release branch.'
        );
        process.exit(1);
    }

    fs.writeFileSync(versionMdPath, `${processed}\n`);
    core.info(`Created ${version}.md.`);

    fs.writeFileSync(nextMdPath, nextTemplate);
    core.info('Reset next.md to template.');
}

function processNextUpgradeMd(changelogDirPath, version, nextUpgradeTemplate) {
    const nextUpgradeMdPath = path.join(changelogDirPath, 'next-upgrade.md');
    const versionUpgradeMdPath = path.join(changelogDirPath, `${version}-upgrade.md`);

    if (!fs.existsSync(nextUpgradeMdPath)) {
        core.info('No next-upgrade.md found — no upgrade guide will be included.');
        fs.writeFileSync(nextUpgradeMdPath, nextUpgradeTemplate);
        core.info('Created next-upgrade.md from template.');
        return;
    }

    const processed = processMarkdownContent(fs.readFileSync(nextUpgradeMdPath, 'utf8'), {version});

    if (!processed) {
        core.info('next-upgrade.md contains only template placeholders — no upgrade guide will be included.');
    } else {
        fs.writeFileSync(versionUpgradeMdPath, `${processed}\n`);
        core.info(`Created ${version}-upgrade.md.`);
    }

    fs.writeFileSync(nextUpgradeMdPath, nextUpgradeTemplate);
    core.info('Reset next-upgrade.md to template.');
}

/**
 * Fragment mode (plan: changelog-fragments, 04-02): `_changelog/next/` exists, so the
 * release compiles from fragments instead of the single-file `next.md`. Assembles
 * `<version>.md` from the `next/` fragments and `<version>-upgrade.md` from the
 * `next-upgrade/` fragments against the resolved templates (the skeletons), then
 * deletes the consumed fragments — the `.gitignore` files stay, so the directories
 * remain tracked and fragment mode stays active. The skeletons are permanent: no
 * template reset happens in this mode. An empty or all-hint `next-upgrade/` produces
 * no `<version>-upgrade.md`; a produced guide without `## Overview` prose gets the
 * visible TODO marker for the release manager.
 */
function compileReleaseChangelogFromFragments(changelogDirPath, changelogDir, version, nextTemplate, nextUpgradeTemplate) {
    const nextDir = path.join(changelogDirPath, 'next');
    const upgradeDir = path.join(changelogDirPath, 'next-upgrade');

    core.info(`Fragment mode: "${changelogDir}/next/" found — assembling the changelog from fragments.`);

    const skeleton = changelogFragments.parseSkeleton(nextTemplate);
    const next = collectFragments(nextDir, `${changelogDir}/next/`, skeleton, false);
    const upgradeDirFound = fs.existsSync(upgradeDir) && fs.statSync(upgradeDir).isDirectory();
    const upgrade = upgradeDirFound
        ? collectFragments(upgradeDir, `${changelogDir}/next-upgrade/`, changelogFragments.parseSkeleton(nextUpgradeTemplate), true)
        : {names: [], parsed: []};

    const processed = processMarkdownContent(changelogFragments.assembleDocument(nextTemplate, next.parsed), {version});
    if (!processed) {
        core.setFailed(
            'The changelog fragments contain no content beyond the skeleton hints. ' +
            `Add your changes under the relevant section headings in ${changelogDir}/next/ before creating a release branch.`
        );
        process.exit(1);
    }

    fs.writeFileSync(path.join(changelogDirPath, `${version}.md`), `${processed}\n`);
    core.info(`Created ${version}.md from ${next.names.length} changelog fragment(s).`);

    if (upgrade.names.length > 0) {
        const upgradeProcessed = processMarkdownContent(changelogFragments.assembleDocument(nextUpgradeTemplate, upgrade.parsed), {version});
        if (upgradeProcessed) {
            const output = changelogFragments.insertOverviewMarker(upgradeProcessed);
            fs.writeFileSync(path.join(changelogDirPath, `${version}-upgrade.md`), `${output}\n`);
            core.info(`Created ${version}-upgrade.md from ${upgrade.names.length} upgrade fragment(s).`);
        } else {
            core.info('The upgrade fragments contain only skeleton hints — no upgrade guide will be included.');
        }
    } else if (upgradeDirFound) {
        core.info(`No upgrade fragments in "${changelogDir}/next-upgrade/" — no upgrade guide will be included.`);
    } else {
        core.info(`No "${changelogDir}/next-upgrade/" directory — no upgrade guide will be included.`);
    }

    const consumed = [
        ...next.names.map(name => ({dir: nextDir, name})),
        ...upgrade.names.map(name => ({dir: upgradeDir, name}))
    ];
    for (const {dir, name} of consumed) {
        fs.unlinkSync(path.join(dir, name));
    }
    core.info(`Deleted ${consumed.length} consumed fragment(s); the ".gitignore" files are kept.`);
}

/**
 * Reads and validates one fragment directory: enumerates the `*.md` fragments
 * (a malformed filename fails), then parses each fragment against the skeleton,
 * reporting all validation failures together. An empty directory fails for `next/`
 * (a release needs changelog content) but not for `next-upgrade/`, where it simply
 * produces no upgrade guide.
 */
function collectFragments(dir, label, skeleton, allowEmpty) {
    const selection = changelogFragments.selectFragmentNames(fs.readdirSync(dir));

    if (selection.errors.length > 0) {
        core.setFailed(
            `Invalid changelog fragment filename(s) in "${label}": ` +
            selection.errors.map(error => `"${error.name}" ${error.reason}`).join('; ') + '.'
        );
        process.exit(1);
    }

    if (selection.names.length === 0) {
        if (allowEmpty) return {names: [], parsed: []};
        core.setFailed(
            `No changelog fragments (*.md) found in "${label}". ` +
            'Add at least one fragment before creating a release branch.'
        );
        process.exit(1);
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
        core.setFailed(`Changelog fragment validation failed:\n${failures.join('\n')}`);
        process.exit(1);
    }

    return {names: selection.names, parsed};
}

async function updateVersion(version, versionJson, versionUpdater, workspace) {
    if (!versionJson && !versionUpdater) {
        core.info('No version file configuration provided — skipping version update.');
        return;
    }

    if (versionJson) {
        const filePath = path.resolve(workspace, versionJson);
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        data.version = version;
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
        core.info(`Updated "version" to "${version}" in ${versionJson}.`);
        return;
    }

    if (versionUpdater) {
        const scriptPath = path.resolve(workspace, versionUpdater);

        if (!fs.existsSync(scriptPath)) {
            core.setFailed(`Version updater script not found at: ${versionUpdater}`);
            process.exit(1);
        }

        const mod = require(scriptPath);
        const updateFn = typeof mod === 'function' ? mod : mod.default;

        if (typeof updateFn !== 'function') {
            core.setFailed(
                `The version updater at "${versionUpdater}" must export a function as its default export.`
            );
            process.exit(1);
        }

        const resolve = (filePath) =>
            path.isAbsolute(filePath) ? filePath : path.join(workspace, filePath);

        await updateFn(version, resolve);
        core.info(`Version updater at "${versionUpdater}" executed successfully.`);
    }
}

run().catch(error => {
    core.setFailed(error.message);
});
