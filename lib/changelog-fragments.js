'use strict';

const marked = require('marked');

/**
 * Shared changelog-fragment machinery for the release compilers: the
 * `create-release-branch` release mode and the `merge-and-tag` hotfix mode.
 *
 * Pure functions only — content and filenames in, parsed structures and assembled
 * documents out. All filesystem and git IO stays in the actions. See the
 * changelog-fragments plan (01-01-contracts-and-stability, 04-01-fragment-format,
 * 04-02-assembly) for the contracts implemented here:
 *
 * - One `*.md` fragment per pull request under `_changelog/next/` (changelog) or
 *   `next-upgrade/` (upgrade guide), named `<YYYYMMDD>-<HHMMSS>-<slug>.md`.
 * - A fragment is the skeleton minus its H1; unfilled sections remain as
 *   `[//]: # (…)` hint comments.
 * - The filename timestamp orders fragments; mtime is never used.
 * - Parsing is `marked.lexer` based, never line regexes, so a `###` inside a code
 *   fence is body content and cannot fail the anchor check.
 */

const FRAGMENT_NAME_PATTERN = /^\d{8}-\d{6}-[a-z0-9]+(-[a-z0-9]+)*\.md$/;

const OVERVIEW_HEADING = '## Overview';
const OVERVIEW_MARKER = '> **TODO:** Summarise why this upgrade needs manual intervention.';

/** Validation failure inside one fragment; the message names the fragment. */
class FragmentError extends Error {}

/**
 * GitHub-style heading anchor: lowercase, strip everything but letters, digits,
 * spaces and hyphens, then turn spaces into hyphens ("What's New" → "whats-new").
 *
 * @param {string} text - Heading text.
 * @returns {string} The anchor.
 */
function githubAnchor(text) {
    return text
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, '')
        .replace(/ /g, '-');
}

/**
 * Enumerates fragment files from a directory listing: `*.md` only, dotfiles ignored.
 * Every remaining name is validated against FRAGMENT_NAME_PATTERN; a violation is a
 * malformed-filename error, not a skip. Names come back sorted by their filename
 * timestamp (the fixed-width prefix makes lexicographic order chronological).
 *
 * @param {string[]} entries - Directory listing (fs.readdirSync result).
 * @returns {{names: string[], errors: Array<{name: string, reason: string}>}}
 */
function selectFragmentNames(entries) {
    const names = [];
    const errors = [];
    for (const entry of entries) {
        if (entry.startsWith('.') || !entry.endsWith('.md')) continue;
        if (FRAGMENT_NAME_PATTERN.test(entry)) {
            names.push(entry);
        } else {
            errors.push({
                name: entry,
                reason: `does not match <YYYYMMDD-HHMMSS>-<slug>.md (expected pattern ${FRAGMENT_NAME_PATTERN})`
            });
        }
    }
    names.sort();
    return { names, errors };
}

/**
 * Parses a skeleton (the `next.md` / `next-upgrade.md` template content) into what
 * validation and assembly need: the H1 (its anchor is the only heading text that
 * merges away inside a fragment), the valid depth → anchors mapping, the deepest
 * skeleton depth, and the raw token blocks for skeleton-seeded emission.
 *
 * @param {string} content - The skeleton markdown.
 * @returns {{h1: object|null, h1Anchor: string|null, depthAnchors: Map<number, string[]>, maxDepth: number, blocks: Array<{heading: object|null, tokens: object[]}>}}
 */
function parseSkeleton(content) {
    const tokens = marked.lexer(content);
    const blocks = [];
    let heading = null;
    let body = [];
    for (const token of tokens) {
        if (token.type === 'heading') {
            blocks.push({ heading, tokens: body });
            heading = token;
            body = [];
        } else {
            body.push(token);
        }
    }
    blocks.push({ heading, tokens: body });

    const headings = blocks.map(block => block.heading).filter(Boolean);
    const h1 = headings.find(h => h.depth === 1) || null;
    const depthAnchors = new Map();
    let maxDepth = 0;
    for (const h of headings) {
        maxDepth = Math.max(maxDepth, h.depth);
        if (h.depth === 1) continue;
        const anchor = githubAnchor(h.text);
        const anchors = depthAnchors.get(h.depth) || [];
        if (!anchors.includes(anchor)) anchors.push(anchor);
        depthAnchors.set(h.depth, anchors);
    }

    return {
        h1,
        h1Anchor: h1 ? githubAnchor(h1.text) : null,
        depthAnchors,
        maxDepth,
        blocks
    };
}

/**
 * Human-readable list of the skeleton's valid headings, for failure messages:
 * "depth 2: overview, steps; depth 3: whats-new, bugfix".
 *
 * @param {object} skeleton - A parseSkeleton() result.
 * @returns {string}
 */
function describeSkeletonHeadings(skeleton) {
    return [...skeleton.depthAnchors.entries()]
        .map(([depth, anchors]) => `depth ${depth}: ${anchors.join(', ')}`)
        .join('; ');
}

/**
 * Parses and validates one fragment against a parsed skeleton.
 *
 * The fragment is tokenized with marked.lexer and split into sections keyed by
 * depth + anchor; the `[//]: # (…)` hint tokens are stripped inside each section
 * and each body is trimmed. A heading fails unless its depth is a skeleton depth
 * with a matching anchor, or it is deeper than the deepest skeleton depth
 * (free-form body content). Only the skeleton's own H1 merges to nothing; content
 * before the first section heading and duplicate anchors fail.
 *
 * @param {string} content - The fragment markdown.
 * @param {string} filename - Fragment filename, used in error messages.
 * @param {object} skeleton - A parseSkeleton() result.
 * @returns {{filename: string, sections: Array<{anchor: string, body: string, hasContent: boolean, startsWithList: boolean, endsWithList: boolean}>}}
 * @throws {FragmentError} On any validation failure.
 */
function parseFragment(content, filename, skeleton) {
    const fail = (message) => {
        throw new FragmentError(`${filename}: ${message}`);
    };
    const validHeadings = describeSkeletonHeadings(skeleton);

    const sections = [];
    const seenAnchors = new Set();
    let current = null;

    for (const token of marked.lexer(content)) {
        if (token.type === 'heading') {
            const anchor = githubAnchor(token.text);

            if (token.depth === 1) {
                if (anchor !== skeleton.h1Anchor) {
                    fail(
                        `heading "${token.raw.trim()}" is an H1 but not the skeleton's own H1, ` +
                        `so it cannot merge away. Valid headings: ${validHeadings}`
                    );
                }
                current = null; // the skeleton's own H1: merge to nothing
                continue;
            }

            if (token.depth > skeleton.maxDepth) {
                if (!current) {
                    fail(
                        `body content ("${token.raw.trim()}") before the first section heading; ` +
                        `a fragment starts with a section. Valid headings: ${validHeadings}`
                    );
                }
                current.tokens.push(token);
                continue;
            }

            const validAnchors = skeleton.depthAnchors.get(token.depth) || [];
            if (!validAnchors.includes(anchor)) {
                const knownDepths = [...skeleton.depthAnchors.entries()]
                    .filter(([, anchors]) => anchors.includes(anchor))
                    .map(([depth]) => depth);
                if (knownDepths.length > 0) {
                    fail(
                        `heading "${token.raw.trim()}" uses anchor "${anchor}" at depth ${token.depth}, ` +
                        `but the skeleton declares that anchor at depth ${knownDepths.join('/')}. ` +
                        `Valid headings: ${validHeadings}`
                    );
                }
                fail(
                    `unknown section heading "${token.raw.trim()}" (anchor "${anchor}"). ` +
                    `Valid headings: ${validHeadings}`
                );
            }

            if (seenAnchors.has(anchor)) {
                fail(
                    `duplicate section "${token.raw.trim()}" (anchor "${anchor}"); ` +
                    'one section, one block per fragment'
                );
            }
            seenAnchors.add(anchor);
            current = { heading: token, anchor, tokens: [] };
            sections.push(current);
            continue;
        }

        if (token.type === 'space') {
            if (current) current.tokens.push(token);
            continue;
        }

        if (!current) {
            fail(
                `content outside of any section (${token.type}); ` +
                'a fragment starts with a section heading and its body stays inside it'
            );
        }
        current.tokens.push(token);
    }

    return {
        filename,
        sections: sections.map(section => {
            const kept = section.tokens.filter(t => !(t.type === 'def' && t.tag === '//'));
            const meaningful = kept.filter(t => t.type !== 'space');
            return {
                anchor: section.anchor,
                body: kept.map(t => t.raw).join('').trim(),
                hasContent: meaningful.length > 0,
                startsWithList: meaningful.length > 0 && meaningful[0].type === 'list',
                endsWithList: meaningful.length > 0 && meaningful[meaningful.length - 1].type === 'list'
            };
        })
    };
}

/**
 * Assembles the compiled document from the skeleton and the parsed fragments (pass
 * them in filename-timestamp order): the skeleton stands as it is — H1 and hints
 * included — and each skeleton section that received fragment content has its body
 * replaced by the timestamp-ordered concatenation of those bodies. Sections without
 * fragment content keep their hints.
 *
 * Two bodies join with `\n` only when a list body meets a list body (a bare `\n`
 * elsewhere would let a retained hint ride a lazy list continuation and would fuse a
 * list with a following paragraph); `\n\n` otherwise. Cross-root relative links in
 * the fragment bodies are rewritten for the compiled file's location.
 *
 * @param {string} skeletonContent - The skeleton markdown.
 * @param {Array<{filename: string, sections: object[]}>} parsedFragments - parseFragment() results in timestamp order.
 * @returns {string} The assembled document, ready for the action's processMarkdownContent pipeline.
 */
function assembleDocument(skeletonContent, parsedFragments) {
    const skeleton = parseSkeleton(skeletonContent);
    const byAnchor = new Map();
    for (const fragment of parsedFragments) {
        for (const section of fragment.sections) {
            if (!section.hasContent) continue;
            const bodies = byAnchor.get(section.anchor) || [];
            bodies.push(section);
            byAnchor.set(section.anchor, bodies);
        }
    }

    return skeleton.blocks
        .map(block => {
            if (!block.heading || block.heading.depth === 1) return renderSkeletonBlock(block);
            const contributions = byAnchor.get(githubAnchor(block.heading.text));
            if (!contributions) return renderSkeletonBlock(block);
            return `${block.heading.raw.trimEnd()}\n\n${joinSectionBodies(contributions)}`;
        })
        .filter(Boolean)
        .join('\n\n');
}

/** Renders one untouched skeleton block (heading + original body, hints included). */
function renderSkeletonBlock(block) {
    const parts = [];
    if (block.heading) parts.push(block.heading.raw.trimEnd());
    const body = block.tokens.map(t => t.raw).join('').trim();
    if (body) parts.push(body);
    return parts.join('\n\n');
}

/** Joins a section's bodies in fragment order with the conditional `\n` / `\n\n` rule. */
function joinSectionBodies(sections) {
    let joined = '';
    for (let i = 0; i < sections.length; i++) {
        const body = rewriteFragmentLinks(sections[i].body);
        if (i === 0) {
            joined = body;
        } else {
            const separator = sections[i - 1].endsWithList && sections[i].startsWithList ? '\n' : '\n\n';
            joined += `${separator}${body}`;
        }
    }
    return joined;
}

/**
 * Rewrites cross-root relative links in a fragment body for the compiled file's
 * location in `_changelog/`: `../../_documentation/…` and `../../_changelog/…` lose
 * one `../` level (inline links, images, and reference definitions). A link already
 * written with a single `../` is already correct and stays untouched; absolute URLs
 * and anchors are untouched.
 *
 * @param {string} body - A trimmed fragment body.
 * @returns {string}
 */
function rewriteFragmentLinks(body) {
    return body.replace(
        /(\]\([ \t]*|\]:[ \t]*)\.\.\/\.\.\/(?=_documentation\/|_changelog\/)/g,
        '$1../'
    );
}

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
 * True when the document carries an `## Overview` section: a depth-2 heading whose
 * anchor is "overview", checked at the token level.
 *
 * @param {string} document - The compiled upgrade guide.
 * @returns {boolean}
 */
function hasOverviewSection(document) {
    return marked.lexer(document)
        .some(token => token.type === 'heading' && token.depth === 2 && githubAnchor(token.text) === 'overview');
}

/**
 * Inserts the Overview marker into a compiled upgrade guide that has no `## Overview`
 * section: the heading plus the marker line, after the H1 and before the first
 * depth-2 heading (at the end when the guide has no depth-2 heading). Call this only
 * with a non-null pipeline output; null passes through and no guide is written.
 * Release mode only — hotfix mode fails the compile instead of emitting the marker.
 *
 * @param {string|null} processed - The pipeline output.
 * @returns {string|null} The guide with the marker, or the untouched input.
 */
function insertOverviewMarker(processed) {
    if (!processed || hasOverviewSection(processed)) return processed;

    const markerBlock = `${OVERVIEW_HEADING}\n\n${OVERVIEW_MARKER}`;
    const lines = processed.split('\n');
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        if (/^(```|~~~)/.test(lines[i])) {
            inFence = !inFence;
        } else if (!inFence && /^##(?: |$)/.test(lines[i])) {
            return [...lines.slice(0, i), markerBlock, '', ...lines.slice(i)].join('\n');
        }
    }
    return `${processed.trimEnd()}\n\n${markerBlock}`;
}

module.exports = {
    FRAGMENT_NAME_PATTERN,
    OVERVIEW_HEADING,
    OVERVIEW_MARKER,
    FragmentError,
    githubAnchor,
    selectFragmentNames,
    parseSkeleton,
    describeSkeletonHeadings,
    parseFragment,
    assembleDocument,
    rewriteFragmentLinks,
    processMarkdownContent,
    hasOverviewSection,
    insertOverviewMarker
};
