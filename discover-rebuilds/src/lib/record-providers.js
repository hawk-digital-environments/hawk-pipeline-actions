const {parseImageRef, normalizeRepository, fetchProvenanceDependencies} = require('./registry');

const HUB_API_BASE = 'https://hub.docker.com/v2/repositories';
const REQUEST_TIMEOUT_MS = 15000;

/**
 * Matches a Dockerfile base ref against a provenance purl: both normalize to
 * "repository@tag", with the Docker Hub registry prefix stripped.
 * @param {string} ref Image reference like "neunerlei/php-nginx:8.3"
 * @returns {string} Match key like "neunerlei/php-nginx@8.3"
 */
function baseRefKey(ref) {
    const {repository, tag} = parseImageRef(ref);
    return `${normalizeRepository(repository)}@${tag}`;
}

/**
 * Converts a provenance purl ("pkg:docker/name@tag?platform=...") to the match key.
 * @param {string} uri The purl from a provenance resolvedDependencies entry
 * @returns {string|null} Match key like "neunerlei/php-nginx@8.3", or null when unparsable
 */
function provenanceKey(uri) {
    const withoutQuery = uri.split('?')[0];
    if (!withoutQuery.startsWith('pkg:docker/')) {
        return null;
    }
    const purl = withoutQuery.slice('pkg:docker/'.length);
    const at = purl.lastIndexOf('@');
    if (at <= 0) {
        return null;
    }
    return `${normalizeRepository(purl.slice(0, at))}@${purl.slice(at + 1)}`;
}

/**
 * Reads a Docker Hub tag's last_updated timestamp via the Hub API.
 * @param {string} ref Image reference on Docker Hub, e.g. "digitalenvironments/hawki:latest"
 * @returns {Promise<Date|null>} The last push time, or null when the tag does not exist
 * @throws {Error} When the tag is not on Docker Hub or the API fails
 */
async function fetchHubLastUpdated(ref) {
    const {registry, repository, tag} = parseImageRef(ref);
    if (registry !== 'index.docker.io') {
        throw new Error(`The "last-updated" record source supports Docker Hub images only, got "${ref}".`);
    }

    const response = await fetch(`${HUB_API_BASE}/${repository}/tags/${tag}`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404) {
        return null;
    }
    if (!response.ok) {
        throw new Error(`Docker Hub API request for "${ref}" failed with status ${response.status}`);
    }

    const data = await response.json();
    return data.last_updated ? new Date(data.last_updated) : null;
}

/**
 * Creates the record provider for the "record-source" input.
 * Providers read the record of when/how an entry was last built:
 *  - "provenance": the base digests recorded in the pushed image's buildx attestation
 *  - "last-updated": the Docker Hub push timestamp of the entry's image tag
 *  - "none": no record; the caller treats every entry as moved
 * @param {string} source One of "provenance", "last-updated", "none"
 * @param {string} image The published project image, e.g. "digitalenvironments/hawki"
 * @param {import('./log').Sink} sink Logging sink
 * @returns {{name: string, getRecord: (entry: Object) => Promise<Object>}}
 */
function createRecordProvider(source, image, sink) {
    if (source === 'none') {
        return {name: source, getRecord: async () => ({kind: 'none'})};
    }

    if (!image || !image.trim()) {
        throw new Error(`record-source "${source}" requires the "image" input (the published project image, e.g. "digitalenvironments/hawki").`);
    }

    if (source === 'provenance') {
        return {
            name: source,
            /**
             * Reads the attestation of the image tag the entry last pushed.
             * @param {{ref: string, isMain: boolean}} entry Matrix entry
             * @returns {Promise<{kind: 'digests', digests: Object<string, string>}|{kind: 'missing', reason: string}>}
             */
            async getRecord(entry) {
                const recordRef = `${image}:${entry.isMain ? 'latest' : entry.ref}`;
                const dependencies = await fetchProvenanceDependencies(recordRef);
                if (!dependencies || dependencies.length === 0) {
                    return {
                        kind: 'missing',
                        reason: `no provenance attestation on ${recordRef} (the image was built without buildx attestations, or has never been pushed)`,
                    };
                }

                const digests = {};
                for (const dependency of dependencies) {
                    const key = provenanceKey(dependency.uri || '');
                    const sha = dependency.digest && dependency.digest.sha256;
                    if (!key || !sha) {
                        sink.warning(`Attestation entry "${dependency.uri}" on ${recordRef} has no usable base digest.`);
                        continue;
                    }
                    digests[key] = `sha256:${sha}`;
                }

                return {kind: 'digests', digests};
            },
        };
    }

    if (source === 'last-updated') {
        return {
            name: source,
            /**
             * Reads the Docker Hub push timestamp of the image tag the entry last pushed.
             * @param {{ref: string, isMain: boolean}} entry Matrix entry
             * @returns {Promise<{kind: 'timestamp', ts: Date}|{kind: 'missing', reason: string}>}
             */
            async getRecord(entry) {
                const recordRef = `${image}:${entry.isMain ? 'latest' : entry.ref}`;
                const ts = await fetchHubLastUpdated(recordRef);
                if (!ts) {
                    return {kind: 'missing', reason: `no Docker Hub record for ${recordRef} (tag was never pushed)`};
                }
                return {kind: 'timestamp', ts};
            },
            /**
             * Reads the current push timestamp of a base image tag; a base pushed
             * after the entry's own push means the base moved since the build.
             * @param {string} baseRef Base image reference
             * @returns {Promise<{kind: 'timestamp', ts: Date}|{kind: 'missing', reason: string}>}
             */
            async getBaseStatus(baseRef) {
                const ts = await fetchHubLastUpdated(baseRef);
                if (!ts) {
                    return {kind: 'missing', reason: `no Docker Hub record for base "${baseRef}"`};
                }
                return {kind: 'timestamp', ts};
            },
        };
    }

    throw new Error(`Unknown record-source "${source}". Valid values: provenance, last-updated, none.`);
}

module.exports = {createRecordProvider, baseRefKey};
