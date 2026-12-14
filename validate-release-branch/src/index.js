const core = require('@actions/core');

function run() {
    const refName = process.env.GITHUB_REF_NAME;

    if (!refName) {
        core.setFailed('GITHUB_REF_NAME is not set.');
        return;
    }

    const releaseMatch = refName.match(/^release\/(\d+\.\d+\.\d+)$/);
    const hotfixMatch = refName.match(/^hotfix\/(\d+\.\d+\.\d+)$/);
    const match = releaseMatch || hotfixMatch;

    if (match) {
        const version = match[1];
        core.info(`${releaseMatch ? 'Release' : 'Hotfix'} branch validated. Version: ${version}`);
        core.setOutput('version', version);
        return;
    }

    if (/^support\/\d+\.\d+$/.test(refName)) {
        core.setFailed(
            `"${refName}" is a support branch. Old-line patches run through a hotfix/X.Y.Z branch, ` +
            'not from "support/X.Y": cut the hotfix branch from the line\'s newest tag with the create workflow. ' +
            'Select the correct branch from the "Run workflow from" dropdown.'
        );
        return;
    }

    core.setFailed(
        'This workflow must be run from a release branch named "release/X.Y.Z" ' +
        'or a hotfix branch named "hotfix/X.Y.Z". ' +
        `Current branch is "${refName}". ` +
        'Select the correct branch from the "Run workflow from" dropdown.'
    );
}

run();
