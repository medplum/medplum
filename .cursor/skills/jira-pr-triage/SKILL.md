---
name: jira-pr-triage
description: Reads a Jira bug through the Atlassian MCP, inspects its linked pull request diff, and reproduces the bug with a failing test. Use at the start of a bug ticket.
---
1. Read the Jira issue (summary, description, acceptance criteria) with the Atlassian MCP. Extract the pull request URL.
2. Inspect the diff with `gh pr diff <number> --repo <owner>/medplum`. Use the fork named in the ticket, never medplum/medplum.
3. Write a failing test in the co-located `.test.tsx` file that reproduces the bug. Run it with `cd packages/react && npx vitest run src/<Component>`. Confirm it fails for the reason in the ticket.
4. Stop and report: root cause, the failing test, and a proposed fix. Do not change source code yet.
