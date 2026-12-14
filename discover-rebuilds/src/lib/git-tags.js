const {execSync} = require('child_process');
const semver = require('semver');

const BARE_SEMVER_RE = /^\d+\.\d+\.\d+$/;

/**
 * Lists the remote tags and keeps bare semver tags only (x.y.z).
 * "v"-prefixed, prerelease and non-semver stray tags are ignored.
 * Uses ls-remote so it works regardless of the local fetch depth.
 * @param {string} workspace The GitHub workspace path
 * @param {import('./log').Sink} sink Logging sink
 * @returns {string[]} Bare semver tags sorted newest first
 * @throws {Error} When ls-remote fails
 */
function listRemoteTags(workspace, sink) {
    let raw;
    try {
        raw = execSync('git ls-remote --tags --refs origin', {cwd: workspace, stdio: 'pipe'})
            .toString();
    } catch (error) {
        throw new Error(`Failed to list remote tags: ${error.message}`);
    }

    const tags = raw.split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => line.split('\t').pop())
        .map(ref => ref.replace(/^refs\/tags\//, ''))
        .filter(tag => BARE_SEMVER_RE.test(tag));

    return tags.sort((a, b) => semver.rcompare(a, b));
}

/**
 * Reads a file from a git ref's tree (tag commit or HEAD).
 * @param {string} ref Git ref to read from
 * @param {string} filePath File path inside the tree
 * @param {string} workspace The GitHub workspace path
 * @returns {{ok: true, content: string}|{ok: false, error: string}}
 */
function readFileAtRef(ref, filePath, workspace) {
    try {
        const content = execSync(`git show ${JSON.stringify(`${ref}:${filePath}`)}`, {
            cwd: workspace,
            stdio: 'pipe',
            maxBuffer: 4 * 1024 * 1024,
        }).toString();
        return {ok: true, content};
    } catch (error) {
        return {ok: false, error: error.message};
    }
}

/**
 * Ensures the commit object of a tag exists locally, fetching just that tag if needed.
 * A shallow checkout of the default branch does not carry the other tags' trees.
 * @param {string} tag Bare semver tag
 * @param {string} workspace The GitHub workspace path
 * @param {import('./log').Sink} sink Logging sink
 * @returns {boolean} True when the tag's commit object is available afterwards
 */
function ensureTagTree(tag, workspace, sink) {
    try {
        execSync(`git cat-file -e ${JSON.stringify(`${tag}^{commit}`)}`, {cwd: workspace, stdio: 'pipe'});
        return true;
    } catch (error) {
        // object missing locally
    }

    try {
        execSync(`git fetch --no-tags --depth 1 origin refs/tags/${tag}`, {cwd: workspace, stdio: 'pipe'});
        return true;
    } catch (error) {
        sink.warning(`Could not fetch tag "${tag}" to inspect its tree: ${error.message}`);
        return false;
    }
}

module.exports = {listRemoteTags, readFileAtRef, ensureTagTree, BARE_SEMVER_RE};
