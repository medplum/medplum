---
name: fhir-ui-audit
description: Fixes a FHIR React display bug with a builder step and an independent adversarial review before anything is pushed.
---
1. Builder: make the smallest type-safe fix in packages/react so the failing test passes.
2. Review: run the adversarial-reviewer subagent on the diff. It works in a fresh context and edits nothing.
3. Apply only the review findings you agree with, and add a test for each. Rerun `cd packages/react && npx vitest run src/<Component>`.
4. Commit cleanly, push to the pull request branch, and comment the root cause on the pull request. Update Jira only after a person approves.
