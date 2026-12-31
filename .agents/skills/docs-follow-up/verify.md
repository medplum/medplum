# Verify the Draft

Read `context.json`, `source.diff`, `report.md`, `docs.patch`, and `pr.json` in `.docs-run/`. Check that the PR title and body describe the actual patch. Use the landed diff to identify what changed. Independently check the plan and patch against current code, tests, and docs. Use [draft.md](draft.md) as the checklist for writing, examples, and visuals.

Check each changed claim against the full code path, including guards, early returns, and exceptions that limit broad claims. Trace each failure condition to its own outcome. Check permissions, defaults, release assumptions, companion guides, links, code block markers, and visual assets where relevant. Clinical, reimbursement, and compliance claims need approved evidence. Look for missing work, unrelated edits, and existing guidance the change makes inaccurate.

Walk through the procedure as a user, checking first-time use, retries, replacements, and concurrent changes where relevant.

Use the exact first line `## Verification (revise)` if at least one required correction to a drafted page or PR text can be resolved from the repo. Otherwise use `## Verification (no edits)`, including when only human questions remain. Separate corrections from questions.

Cite the sources you checked in the report's evidence by path, line, and a short note. Put confirmations there, never in findings.

Report every correction required before publication and every specific question a maintainer must answer, not only the most important. Required corrections include a claim about earlier or later Medplum behavior without a cited release, and an inline example that uses undefined names or would not run as written. Point to the affected passage, say what a reader could misunderstand or do incorrectly, and give the smallest correction or ask the question. For a new or changed inline executable example that needs a human test, say what to run and what result to expect. Treat violations of explicit rules in [draft.md](draft.md) as required corrections. Skip optional polish, routine or preview checks, and questions already in `.docs-run/report.md`.

Group related fixes. If more than eight independent findings remain, report the seven most consequential and use the eighth to say the review is incomplete and name the remaining affected pages. State when nothing needs action.
