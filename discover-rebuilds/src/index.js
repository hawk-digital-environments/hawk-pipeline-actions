const core = require('@actions/core');
const {discover} = require('./lib/discover');

async function run() {
    const inputs = {
        maintainedVersionsPath: core.getInput('maintained-versions-path') || '.github/pipeline/config/maintained-versions.json',
        scope: core.getInput('scope') || 'supported',
        force: core.getBooleanInput('force'),
        lines: core.getInput('lines'),
        recordSource: core.getInput('record-source') || 'provenance',
        image: core.getInput('image'),
        baseImages: core.getInput('base-images'),
    };

    const sink = {
        info: message => core.info(message),
        warning: message => core.warning(message),
    };

    const outputs = await discover({inputs, workspace: process.env.GITHUB_WORKSPACE}, sink);

    core.setOutput('build-matrix', outputs.buildMatrix);
    core.setOutput('build-needed', String(outputs.buildNeeded));
    core.setOutput('skipped-tags', outputs.skippedTags);
    core.setOutput('tag-list-maintained', outputs.tagListMaintained);
    core.setOutput('tag-list-frozen', outputs.tagListFrozen);
    core.setOutput('tag-list-all', outputs.tagListAll);
}

run().catch(error => core.setFailed(error.message));
