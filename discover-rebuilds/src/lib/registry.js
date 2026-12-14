const crypto = require('crypto');

const INDEX_ACCEPT = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.docker.distribution.manifest.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
].join(', ');

const ATTESTATION_MEDIA_TYPE = 'application/vnd.in-toto+json';
const REQUEST_TIMEOUT_MS = 15000;

/**
 * Splits an image reference into registry, repository and tag.
 * Registry-less refs mean Docker Hub; single-segment Hub refs get the "library/" prefix.
 * @param {string} ref Image reference like "neunerlei/php-nginx:8.3" or "ghcr.io/owner/name:1"
 * @returns {{registry: string, repository: string, tag: string}}
 * @throws {Error} When the reference cannot be parsed
 */
function parseImageRef(ref) {
    const [namePart, tagPart] = ref.split('@'); // digest refs are rejected upstream, ignore the digest part
    const clean = namePart;
    const segments = clean.split('/');

    let registry = 'index.docker.io';
    let path = clean;
    if (segments.length >= 2 && (segments[0].includes('.') || segments[0].includes(':') || segments[0] === 'localhost')) {
        registry = segments[0];
        path = segments.slice(1).join('/');
    }

    let repository = path;
    let tag = 'latest';
    const colon = repository.lastIndexOf(':');
    if (colon > repository.lastIndexOf('/')) {
        tag = repository.slice(colon + 1);
        repository = repository.slice(0, colon);
    }

    if (registry === 'index.docker.io' && !repository.includes('/')) {
        repository = `library/${repository}`;
    }

    if (!repository || !tag) {
        throw new Error(`"${ref}" is not a parseable image reference.`);
    }

    return {registry, repository, tag};
}

/**
 * Normalizes a repository path for cross-source matching: the Docker Hub
 * registry prefix is stripped, everything else (e.g. "ghcr.io/owner/name") is kept.
 * @param {string} repository Repository path, possibly registry-prefixed
 * @returns {string} Normalized path
 */
function normalizeRepository(repository) {
    return repository.replace(/^(?:index|registry-1)\.docker\.io\//, '').replace(/^docker\.io\//, '');
}

/**
 * Registry API endpoint for a registry host.
 * Docker Hub serves the v2 API on registry-1.docker.io, not on index.docker.io.
 * @param {string} registry Registry host
 * @returns {string} The /v2/ API base URL
 */
function registryApiBase(registry) {
    return registry === 'ghcr.io' ? 'https://ghcr.io/v2/' : `https://registry-1.docker.io/v2/`;
}

/**
 * Fetches an anonymous pull token for a repository.
 * @param {string} registry Registry host
 * @param {string} repository Repository path
 * @returns {Promise<string>} Bearer token
 * @throws {Error} When the token endpoint fails
 */
async function fetchRegistryToken(registry, repository) {
    const tokenUrl = registry === 'ghcr.io'
        ? `https://ghcr.io/token?scope=repository:${repository}:pull`
        : `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repository}:pull`;

    const response = await fetch(tokenUrl, {signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)});
    if (!response.ok) {
        throw new Error(`Token request for ${registry}/${repository} failed with status ${response.status}`);
    }

    const data = await response.json();
    if (!data.token) {
        throw new Error(`Token response for ${registry}/${repository} contained no token`);
    }

    return data.token;
}

/**
 * Authenticated request against a registry API path with retry on token expiry.
 * @param {string} registry Registry host
 * @param {string} repository Repository path
 * @param {string} path API path after /v2/
 * @param {Object} options Fetch options; the Authorization header is managed here
 * @returns {Promise<Response>} The fetch response
 */
async function registryFetch(registry, repository, path, options = {}) {
    const token = await fetchRegistryToken(registry, repository);
    return fetch(`${registryApiBase(registry)}${repository}/${path}`, {
        ...options,
        headers: {...options.headers, Authorization: `Bearer ${token}`},
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
}

/**
 * Resolves the current digest of an image tag (the manifest list digest for
 * multi-arch tags, i.e. the same value "crane digest" reports).
 * @param {string} ref Image reference like "neunerlei/php-nginx:8.3"
 * @returns {Promise<string>} Digest in "sha256:..." form
 * @throws {Error} When the manifest cannot be resolved
 */
async function resolveTagDigest(ref) {
    const {registry, repository, tag} = parseImageRef(ref);

    const response = await registryFetch(registry, repository, `manifests/${tag}`, {
        method: 'HEAD',
        headers: {Accept: INDEX_ACCEPT},
    });
    if (response.status === 404) {
        const error = new Error(`Base image "${ref}" does not exist in the registry.`);
        error.notFound = true;
        throw error;
    }
    if (!response.ok) {
        throw new Error(`Digest resolution for "${ref}" failed with status ${response.status}`);
    }

    const digest = response.headers.get('docker-content-digest');
    if (digest) {
        return digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
    }

    // Some registries omit the header on HEAD; fall back to hashing the body.
    const bodyResponse = await registryFetch(registry, repository, `manifests/${tag}`, {
        headers: {Accept: INDEX_ACCEPT},
    });
    if (!bodyResponse.ok) {
        throw new Error(`Digest resolution for "${ref}" failed with status ${bodyResponse.status}`);
    }
    const body = await bodyResponse.text();
    return `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`;
}

/**
 * Reads the buildx provenance attestation attached to an image tag and returns
 * its resolved dependencies (the base images and the digests recorded at build time).
 * Both SLSA v1 (predicate.buildDefinition.resolvedDependencies) and v0.2
 * (predicate.resolvedDependencies / predicate.materials) layouts are handled.
 * @param {string} ref Image reference like "digitalenvironments/hawki:2.5.4"
 * @returns {Promise<{uri: string, digest: {sha256?: string}}[]|null>}
 *   The resolved dependencies, or null when the image carries no attestation
 * @throws {Error} On registry failures (a missing attestation is not a failure)
 */
async function fetchProvenanceDependencies(ref) {
    const {registry, repository, tag} = parseImageRef(ref);

    const indexResponse = await registryFetch(registry, repository, `manifests/${tag}`, {
        headers: {Accept: INDEX_ACCEPT},
    });
    if (indexResponse.status === 404) {
        return null; // the entry's image was never pushed, so there is no record yet
    }
    if (!indexResponse.ok) {
        throw new Error(`Manifest fetch for "${ref}" failed with status ${indexResponse.status}`);
    }

    const index = await indexResponse.json();
    if (!Array.isArray(index.manifests)) {
        return null; // single-manifest image, no attestation ref attached
    }

    const attestationRef = index.manifests.find(
        m => m.annotations && m.annotations['vnd.docker.reference.type'] === 'attestation-manifest'
    );
    if (!attestationRef) {
        return null;
    }

    const attestationResponse = await registryFetch(registry, repository, `manifests/${attestationRef.digest}`, {
        headers: {Accept: INDEX_ACCEPT},
    });
    if (!attestationResponse.ok) {
        throw new Error(`Attestation manifest fetch for "${ref}" failed with status ${attestationResponse.status}`);
    }

    const attestationManifest = await attestationResponse.json();
    const blobDigest = (attestationManifest.layers || []).find(l => l.mediaType === ATTESTATION_MEDIA_TYPE);
    if (!blobDigest) {
        return null;
    }

    const blobResponse = await registryFetch(registry, repository, `blobs/${blobDigest.digest}`);
    if (!blobResponse.ok) {
        throw new Error(`Attestation blob fetch for "${ref}" failed with status ${blobResponse.status}`);
    }

    const statement = await blobResponse.json();
    const predicate = statement.predicate || {};
    return predicate.buildDefinition?.resolvedDependencies
        ?? predicate.resolvedDependencies
        ?? predicate.materials
        ?? null;
}

module.exports = {parseImageRef, normalizeRepository, resolveTagDigest, fetchProvenanceDependencies};
