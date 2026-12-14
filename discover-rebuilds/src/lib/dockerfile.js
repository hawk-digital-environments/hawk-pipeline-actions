const FROM_RE = /^\s*FROM\s+((?:--[^\s]+\s+)*)(\S+)(?:\s+AS\s+\S+)?\s*$/i;

/**
 * Parses the base image references out of a Dockerfile.
 * Conservative by design: only literal "FROM image:tag" lines are resolved.
 * Build-arg substitutions, scratch and digest-pinned bases are reported as skipped.
 * @param {string} dockerfileContent The Dockerfile text
 * @returns {{bases: string[], skipped: {line: string, reason: string}[]}}
 *   bases are "image:tag" refs with an implicit ":latest" appended where the tag was omitted
 */
function parseBaseImages(dockerfileContent) {
    const bases = [];
    const skipped = [];

    for (const line of dockerfileContent.split('\n')) {
        const match = line.match(FROM_RE);
        if (!match) {
            continue;
        }

        const image = match[2];
        if (image.includes('${')) {
            skipped.push({line: image, reason: 'build-arg substitution cannot be resolved statically'});
            continue;
        }
        if (image === 'scratch') {
            skipped.push({line: image, reason: 'scratch has no registry digest'});
            continue;
        }
        if (/^[^\s]+@sha256:[0-9a-f]{64}$/i.test(image)) {
            skipped.push({line: image, reason: 'pinned by digest, never moves'});
            continue;
        }
        if (!/^[\w.\-]+(?:\/[\w.\-]+)*(?::[\w.\-]+)?$/.test(image)) {
            skipped.push({line: image, reason: 'unrecognized image reference format'});
            continue;
        }

        const ref = image.includes(':') ? image : `${image}:latest`;
        if (!bases.includes(ref)) {
            bases.push(ref);
        }
    }

    return {bases, skipped};
}

module.exports = {parseBaseImages};
