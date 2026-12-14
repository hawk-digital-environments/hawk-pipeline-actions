const {loadMaintainedVersions, lineOfTag, LINE_RE} = require('./maintained-versions');
const {listRemoteTags, readFileAtRef, ensureTagTree} = require('./git-tags');
const {parseBaseImages} = require('./dockerfile');
const {resolveTagDigest} = require('./registry');
const {createRecordProvider, baseRefKey} = require('./record-providers');

const SCOPES = ['supported', 'all'];
const RECORD_SOURCES = ['provenance', 'last-updated', 'none'];
const DOCKERFILE_PATH = 'Dockerfile';

/**
 * Validates the action inputs.
 * @param {Object} inputs Raw inputs
 * @param {import('./log').Sink} sink Logging sink
 * @returns {{scope: string, force: boolean, lines: string[], recordSource: string}}
 * @throws {Error} On an invalid input value
 */
function validateInputs(inputs, sink) {
    if (!SCOPES.includes(inputs.scope)) {
        throw new Error(`Unknown scope "${inputs.scope}". Valid values: ${SCOPES.join(', ')}.`);
    }
    if (!RECORD_SOURCES.includes(inputs.recordSource)) {
        throw new Error(`Unknown record-source "${inputs.recordSource}". Valid values: ${RECORD_SOURCES.join(', ')}.`);
    }

    const lines = (inputs.lines || '')
        .split(',')
        .map(line => line.trim())
        .filter(Boolean);
    for (const line of lines) {
        if (!LINE_RE.test(line)) {
            throw new Error(`lines entry "${line}" is not a major.minor version like "2.5".`);
        }
    }

    if (lines.length > 0) {
        sink.info(`Line filter active: ${lines.join(', ')}.`);
    }

    return {
        scope: inputs.scope,
        force: inputs.force,
        lines,
        recordSource: inputs.recordSource,
    };
}

/**
 * Collects the entries to check: the checked-out default-branch tip as the "main"
 * entry plus one entry per scope- and filter-selected tag.
 * @param {Object} args
 * @param {string[]} args.tags Bare semver tags, newest first
 * @param {string[]} args.selectedLines Lines whose tags are checked, null to check every tag (scope=all)
 * @param {boolean} args.includeMain Whether the main entry is in scope
 * @param {string[]} args.explicitBaseImages Base refs from the "base-images" input (empty = parse Dockerfiles)
 * @param {string} args.workspace The GitHub workspace path
 * @param {import('./log').Sink} sink Logging sink
 * @returns {Promise<{entries: Object[], skippedTags: {tag: string, reason: string}[]}>}
 */
async function collectEntries({tags, selectedLines, includeMain, explicitBaseImages, workspace}, sink) {
    const entries = [];
    const skippedTags = [];

    for (const tag of tags) {
        const line = lineOfTag(tag);
        if (selectedLines !== null && !selectedLines.includes(line)) {
            continue;
        }

        let dockerfileContent = null;
        if (explicitBaseImages.length > 0) {
            dockerfileContent = ''; // bases come from the explicit list, no tree read needed
        } else {
            if (!ensureTagTree(tag, workspace, sink)) {
                skippedTags.push({tag, reason: 'tag tree could not be fetched'});
                continue;
            }
            const file = readFileAtRef(tag, DOCKERFILE_PATH, workspace);
            if (!file.ok) {
                skippedTags.push({tag, reason: `no ${DOCKERFILE_PATH} in the tag tree`});
                continue;
            }
            dockerfileContent = file.content;
        }

        const parsed = explicitBaseImages.length > 0
            ? {bases: [...explicitBaseImages], skipped: []}
            : parseBaseImages(dockerfileContent);
        if (parsed.bases.length === 0) {
            skippedTags.push({tag, reason: `no resolvable base image in ${DOCKERFILE_PATH}`});
            continue;
        }
        for (const skip of parsed.skipped) {
            sink.warning(`Tag ${tag}: base "${skip.line}" skipped (${skip.reason}).`);
        }

        entries.push({ref: tag, version: tag, line, isMain: false, baseRefs: parsed.bases});
    }

    if (includeMain) {
        let parsed;
        if (explicitBaseImages.length > 0) {
            parsed = {bases: [...explicitBaseImages], skipped: []};
        } else {
            const file = readFileAtRef('HEAD', DOCKERFILE_PATH, workspace);
            if (!file.ok) {
                throw new Error(`No ${DOCKERFILE_PATH} at the checked-out default branch tip (${file.error}). Run this action on a checkout of the default branch.`);
            }
            parsed = parseBaseImages(file.content);
        }
        if (parsed.bases.length === 0) {
            throw new Error(`No resolvable base image in ${DOCKERFILE_PATH} at the checked-out default branch tip.`);
        }
        for (const skip of parsed.skipped) {
            sink.warning(`Main entry: base "${skip.line}" skipped (${skip.reason}).`);
        }
        entries.unshift({ref: 'main', version: 'main', line: null, isMain: true, baseRefs: parsed.bases});
    }

    return {entries, skippedTags};
}

/**
 * Resolves the current digest for each unique base reference across all entries.
 * A base that no longer exists in the registry resolves to null: that entry is
 * then reported as moved (it cannot be verified), the run continues.
 * @param {Object[]} entries Matrix entries with baseRefs
 * @param {import('./log').Sink} sink Logging sink
 * @returns {Promise<Map<string, Object>>} Per entry, a map of base ref to digest (null when the base is gone)
 */
async function resolveBaseDigests(entries, sink) {
    const digestCache = new Map();
    const resolve = async (ref) => {
        if (!digestCache.has(ref)) {
            digestCache.set(ref, resolveTagDigest(ref).catch(error => {
                if (error.notFound) {
                    sink.warning(`Base image "${ref}" no longer exists in the registry; entries built on it are marked as moved.`);
                    return null;
                }
                throw error;
            }));
        }
        return digestCache.get(ref);
    };

    const perEntry = new Map();
    for (const entry of entries) {
        const digests = {};
        for (const ref of entry.baseRefs) {
            digests[ref] = await resolve(ref);
        }
        perEntry.set(entry, digests);
    }
    return perEntry;
}

/**
 * Decides whether an entry's base images moved since its last build.
 * @param {Object} entry Matrix entry
 * @param {Object<string, string>} currentDigests Base ref to current digest
 * @param {Object} provider Record provider
 * @param {boolean} force Whether the digest check is skipped
 * @param {import('./log').Sink} sink Logging sink
 * @returns {Promise<boolean>} True when the entry must rebuild
 */
async function isEntryMoved(entry, currentDigests, provider, force, sink) {
    if (force || provider.name === 'none') {
        return true;
    }

    for (const [ref, digest] of Object.entries(currentDigests)) {
        if (digest === null) {
            sink.warning(`Entry ${entry.ref}: base "${ref}" no longer exists in the registry. Marking it as moved.`);
            return true;
        }
    }

    const record = await provider.getRecord(entry);
    if (record.kind === 'missing') {
        sink.warning(`Entry ${entry.ref}: ${record.reason}. Marking it as moved.`);
        return true;
    }

    if (record.kind === 'digests') {
        for (const [ref, digest] of Object.entries(currentDigests)) {
            const recorded = record.digests[baseRefKey(ref)];
            if (!recorded) {
                sink.warning(`Entry ${entry.ref}: attestation has no record for base "${ref}". Marking it as moved.`);
                return true;
            }
            if (recorded !== digest) {
                sink.info(`Entry ${entry.ref}: base "${ref}" moved (${recorded} -> ${digest}).`);
                return true;
            }
        }
        return false;
    }

    if (record.kind === 'timestamp') {
        for (const ref of entry.baseRefs) {
            const status = await provider.getBaseStatus(ref);
            if (status.kind === 'missing') {
                sink.warning(`Entry ${entry.ref}: ${status.reason}. Marking it as moved.`);
                return true;
            }
            if (status.ts > record.ts) {
                sink.info(`Entry ${entry.ref}: base "${ref}" pushed at ${status.ts.toISOString()} after the entry's build at ${record.ts.toISOString()}.`);
                return true;
            }
        }
        return false;
    }

    throw new Error(`Unknown record kind "${record.kind}".`);
}

/**
 * Groups tags by their line for the tag-list outputs.
 * @param {string[]} tags Bare semver tags, newest first
 * @returns {Object<string, string[]>} Line to sorted tags (newest first)
 */
function groupTagsByLine(tags) {
    const grouped = {};
    for (const tag of tags) {
        const line = lineOfTag(tag);
        (grouped[line] = grouped[line] || []).push(tag);
    }
    return grouped;
}

/**
 * Runs the rebuild discovery.
 * The main entry is always in scope except when the lines filter excludes the
 * current line: a filtered run must never be able to refresh :latest.
 * @param {Object} args
 * @param {Object} args.inputs Raw inputs (scope, force, lines, recordSource, image, baseImages, maintainedVersionsPath)
 * @param {string} args.workspace The GitHub workspace path
 * @param {import('./log').Sink} sink Logging sink
 * @returns {Promise<{buildMatrix: string, buildNeeded: boolean, skippedTags: string, tagListMaintained: string, tagListFrozen: string, tagListAll: string}>}
 *   Values ready to be passed to core.setOutput
 */
async function discover({inputs, workspace}, sink) {
    const {scope, force, lines, recordSource} = validateInputs(inputs, sink);

    const maintained = loadMaintainedVersions(workspace, inputs.maintainedVersionsPath);
    sink.info(`Maintained lines: ${Object.entries(maintained.lines).map(([line, status]) => `${line} (${status})`).join(', ')}. Current line: ${maintained.currentLine}.`);

    const provider = force ? null : createRecordProvider(recordSource, inputs.image, sink);

    const tags = listRemoteTags(workspace, sink);
    sink.info(`Found ${tags.length} bare semver tag(s) on the remote.`);

    // The tag-list outputs are a full inventory; scope and lines only bound the digest check.
    const checkScopeLines = scope === 'supported'
        ? Object.entries(maintained.lines).filter(([, status]) => status !== 'frozen').map(([line]) => line)
        : null;
    const selectedLines = lines.length > 0
        ? checkScopeLines ? checkScopeLines.filter(line => lines.includes(line)) : lines
        : checkScopeLines;

    const includeMain = selectedLines === null || selectedLines.includes(maintained.currentLine);

    const explicitBaseImages = (inputs.baseImages || '')
        .split(/[\n,]/)
        .map(ref => ref.trim())
        .filter(Boolean);
    if (explicitBaseImages.length > 0) {
        sink.info(`Using the explicit base image list: ${explicitBaseImages.join(', ')}.`);
    }

    const {entries, skippedTags} = await collectEntries({
        tags,
        selectedLines,
        includeMain,
        explicitBaseImages,
        workspace,
    }, sink);
    const checkedTagCount = entries.length - (includeMain ? 1 : 0);
    sink.info(`Checking ${checkedTagCount} tag entry/entries${includeMain ? ' plus the main entry' : ''}; ${skippedTags.length} tag(s) skipped.`);
    if (skippedTags.length > 0) {
        for (const skip of skippedTags) {
            sink.warning(`Tag ${skip.tag} skipped: ${skip.reason}.`);
        }
    }

    const currentDigests = await resolveBaseDigests(entries, sink);

    const moved = [];
    for (const entry of entries) {
        if (await isEntryMoved(entry, currentDigests.get(entry), provider, force, sink)) {
            moved.push(entry);
        }
    }

    const matrixEntries = moved.map(entry => ({
        ref: entry.ref,
        version: entry.version,
        line: entry.isMain ? maintained.currentLine : entry.line,
        isMain: entry.isMain,
        baseDigests: currentDigests.get(entry),
    }));
    sink.info(`Matrix: ${matrixEntries.length} moved entr(y/ies).`);
    for (const entry of matrixEntries) {
        sink.info(` - ${entry.ref} (line ${entry.line}${entry.isMain ? ', owns :latest' : ''})`);
    }

    const grouped = groupTagsByLine(tags);
    const tagListMaintained = {};
    const tagListFrozen = {};
    for (const [line, status] of Object.entries(maintained.lines)) {
        const list = {status, tags: grouped[line] || [], alias: line};
        if (status === 'frozen') {
            tagListFrozen[line] = list;
        } else {
            tagListMaintained[line] = list;
        }
    }

    return {
        buildMatrix: JSON.stringify({include: matrixEntries}),
        buildNeeded: matrixEntries.length > 0,
        skippedTags: JSON.stringify(skippedTags),
        tagListMaintained: JSON.stringify(tagListMaintained),
        tagListFrozen: JSON.stringify(tagListFrozen),
        tagListAll: JSON.stringify(tags),
    };
}

module.exports = {discover, isEntryMoved};
