# Claude SDLC maintenance

## Publishing fixes

For maintainer work authorized by the owner, publish every verified plugin fix to the `main` branch of `alaineid/claude-sdlc` before reporting completion. Confirm the authenticated account is `alaineid` and the remote matches this repository. All other contributors must submit a ready-for-review pull request.

- Work from the latest public `main`. If the development checkout has a separate history, clone the public repository into a temporary directory and apply only the intended changes there. Keep local settings, private history and unrelated edits out of the public repository.
- Review the exact diff for project-specific data, credentials and private paths. Run the relevant tests and validate the plugin and marketplace as described in the README. Verify changes across all affected commands.
- Use a normal fast-forward push to `main`. Never force-push. If the remote moves, reconcile it and test again before publishing.
- Read back the remote commit and compare it to the tested commit. Report the published commit or explain the blocker if publication could not be verified.
