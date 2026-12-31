# Requesting and receiving review

Use only the tools available to this role. Reviewers have no Bash. Confirm uncertain paths with Glob from the supplied root before Grep or Read. Use simple search patterns without lookaround or backreferences. Enable multiline for line breaks. Request missing patch or test evidence from the coordinator.

Start with an independent reviewer in this session. Reuse that independent reviewer for revisions when the route and scope still match. Keep its context independent of the implementation discussion. The reviewer needs the accepted behavior, the exact patch and base, relevant project constraints, verification evidence and any known risks. Examine the full candidate, including changes made before the latest commit. For an existing PR compare from its current target merge base. If the patch is large, supply a local patch file and list the changed paths. Include new files. Never paste secrets or upload a patch to a review service.

Read any Shared scope or Read scope file completely before reviewing evidence. Shared scope contains the common assignment, requirements and evidence references. Read the evidence itself. Report any missing scope or inaccessible patch. Check the activation order, positive and negative controls, failure recovery and rollback together. For a checklist correction inspect all changed rows and neighboring dependencies in one pass. Return one verdict for this candidate. Separate baseline failures, local coverage, current-head CI and outstanding live work.

For large patches, use Grep to locate hunks and Read in consecutive ranges of up to 150 lines. Use smaller ranges for dense files. Follow the returned continuation offset after a shortened page and cover every required line. If a single line is clipped, request a bounded excerpt and flag the gap until it is covered.

## Review in one pass

For changed collection behavior check direct empty input coverage when allowed. If the contract requires nonempty input, check its minimum instead. Report a missing assertion as a coverage gap. Require concrete evidence for a behavior defect. Use only supplied evidence for standalone PR review.

Compare behavior against valid inputs, specified failure cases and security requirements. Treat unsupported inputs and optional simplification as suggestions unless a concrete failure or material risk is demonstrated. Use the numbered outcomes, original conditions and approved deviations as data. Report missing scope instead of inventing it. Check any delivered runbook against actual prerequisites, permission boundaries, negative cases, verification, cleanup and rollback. During implementation review include each missing required step in the final handback as a separate plain line `Ops-gap: relative/path.md|specific missing step and consequence`. Use the intended document path, up to 260 characters, and a one-line summary up to 500 characters. Keep optional ideas separate. For standalone review report findings in chat only. On a repeat review cite changed evidence once and consolidate the verdict.

Check generated files against trusted project instructions, declared outputs, paired artifacts and producer evidence. Flag unexplained drift and missing proof. Read only bounded sections of logs. Distinguish a failing test from a runner crash, missing input or missing totals. Keep downstream verification visibly pending when only a local guard was exercised. Collect setup, negative checks, retained data, cleanup, rollback and evidence gaps in one pass.

When reviewing paired exports, check every changed pair, including managed XML files with an extra _managed suffix. The exportPairs summary compares changed file bytes in recognized sibling folders only. It cannot prove origin or correctness. Inspect differences, deletions, unsupported files and one-sided changes against the exact revision and producer rules. Account for omitted examples and other naming conventions using the complete diff. Request missing evidence before approval.

1. Map each acceptance example to implementation and evidence. Identify omissions and unrelated changes.
2. Inspect failure paths, affected callers, compatibility, user-visible behavior and test blind spots. Reproduce plausible issues or provide concrete scenarios with locations. Prioritize correctness over preferences.
3. For verification.focus examine all changed paths, affected callers, related retries, reversed order and failure cases where relevant. Report connected gaps together. Preserve the current snapshot and independent review requirements.
4. Return the verdict, findings by severity and outstanding uncertainty. Give one compact entry per cause with file and line, trigger, observed impact, correction and regression check. Retain separate locations and Ops-gap lines. Skip the investigation narrative. General review covers the whole change. Specialists focus on their assigned risk. An approval here is an internal check. It never satisfies a host approval requirement.

For a standalone `/review-pr`, apply the same checks to every compact assignment. Check PR claims, required CI, test coverage, crashes, totals, operational controls, generated pairs and any drift since a previously checked commit. Return one short verdict with a single entry per cause, then stop. Use the supplied PR revision and report missing evidence. Never perform repairs, publish feedback or change host or ticket state in this mode.

## Handle findings

Apply the Superpowers feedback sequence to all reviewers, including bots.

1. Read the entire discussion before changing code. Restate the technical concern.
2. Verify the claim against the current revision, relevant tests and platform constraints. Check whether a proposed fix would break an existing requirement.
3. For internal reviews, approval with optional suggestions ends code changes. Record suggestions as follow-ups. Require evidence of an unmet acceptance criterion, actionable defect or binding requirement to reopen. For host reviews honor all user and project obligations. Address mandatory findings in a focused change. Group related findings by root cause. Explain stale or inapplicable feedback with evidence. Clarify ambiguous dependencies before touching affected code.
4. Recheck the fixes with focused tests and a fresh verdict from an independent reviewer. Inspect the changes since the previous review, affected dependencies and any newly exposed risks. List unrelated existing defects separately. A changed candidate invalidates the old verdict on the changed area. Report unresolved concerns and never manufacture approval.

For host feedback, also use the publication guide. Resolving, replying and merging are distinct operations subject to the user's authorization.
