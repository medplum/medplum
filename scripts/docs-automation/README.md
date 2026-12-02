# Documentation Assistant

In **Actions → Documentation assistant (manual pilot) → Run workflow**, enter a merged PR number. Choose `classify` for a decision, `draft` (default) for a verified patch and docs build, or `open-pr` to publish. The workflow uses the same Claude Action as `@claude` reviews and the [docs-follow-up skill](../../.agents/skills/docs-follow-up/SKILL.md).

To test from the CLI, run `gh workflow run docs-automation.yml --repo medplum/medplum -f pr_number=11443 -f mode=draft`.

Opus 5.5 classifies and drafts in one session; Sonnet 5.5 verifies independently. Both use high effort. Limits are $3 for classify-only, or $8 for classification/drafting plus $3 for verification. [Configuration](config.json) · [Classification](../../.agents/skills/docs-follow-up/classify.md) · [Writing guidelines](../../.agents/skills/docs-follow-up/draft.md)

The model has no shell or GitHub write tools. The controller validates the plan and docs-only diff after drafting; a separate job publishes the checked patch after the docs build. `open-pr` assigns a draft PR to the source author, flags unresolved findings, and links the source PR and Actions report. Reruns preserve reviewer edits. Blocking questions or a build failure get a source-PR comment; `no-docs` and `already-covered` appear in the Actions summary. Artifacts are public for 14 days. Set `fallbackAssignee` for bot authors.

Use the existing `ANTHROPIC_API_KEY` secret and enable **Allow GitHub Actions to create and approve pull requests**. A maintainer approves CI on the new docs PR to get its preview. A later merge trigger can dispatch this workflow in `open-pr` mode without approvals between stages. For unattended previews, use a GitHub App token to publish and update the comment author lookup. [GitHub token behavior](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
