const fs = require('fs');
const path = require('path');

const STATUSES = ['current', 'supported', 'frozen'];
const LINE_RE = /^\d+\.\d+$/;

/**
 * Loads and validates the maintained-versions file.
 * Expected shape: {lines: {"2.5": "current", "2.4": "supported", "2.3": "frozen"}}
 * Exactly one line may be "current".
 * @param {string} workspace The GitHub workspace path
 * @param {string} filePath Path to the file, relative to the workspace
 * @returns {{lines: Object<string, string>, currentLine: string}} The parsed declaration
 * @throws {Error} When the file is missing, unparsable, or violates the schema
 */
function loadMaintainedVersions(workspace, filePath) {
    const resolved = path.resolve(workspace, filePath);

    if (!fs.existsSync(resolved)) {
        throw new Error(`maintained-versions file not found at "${filePath}". Expected the schema {"lines": {"2.5": "current", ...}}.`);
    }

    let data;
    try {
        data = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch (error) {
        throw new Error(`Failed to parse "${filePath}" as JSON: ${error.message}`);
    }

    if (!data || typeof data !== 'object' || !data.lines || typeof data.lines !== 'object') {
        throw new Error(`"${filePath}" must contain a "lines" object mapping each line to its status.`);
    }

    const lines = {};
    const currentLines = [];
    for (const [line, status] of Object.entries(data.lines)) {
        if (!LINE_RE.test(line)) {
            throw new Error(`"${filePath}": line "${line}" is not a major.minor version like "2.5".`);
        }
        if (!STATUSES.includes(status)) {
            throw new Error(`"${filePath}": line "${line}" has status "${status}". Valid statuses: ${STATUSES.join(', ')}.`);
        }
        lines[line] = status;
        if (status === 'current') {
            currentLines.push(line);
        }
    }

    if (currentLines.length !== 1) {
        throw new Error(`"${filePath}": exactly one line must have status "current", found ${currentLines.length}${currentLines.length ? ` (${currentLines.join(', ')})` : ''}.`);
    }

    return {lines, currentLine: currentLines[0]};
}

/**
 * Returns the line (major.minor) of a bare semver tag.
 * @param {string} tag A tag like "2.5.4"
 * @returns {string} The line like "2.5"
 */
function lineOfTag(tag) {
    return tag.split('.').slice(0, 2).join('.');
}

module.exports = {loadMaintainedVersions, lineOfTag, STATUSES, LINE_RE};
