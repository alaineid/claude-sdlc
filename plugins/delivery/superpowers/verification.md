# Targeted verification

Adapted from Superpowers verification-before-completion. Build a short map of each acceptance example to the cheapest check that can distinguish success from failure. Use the actual project commands. A snapshot means the same code, untracked inputs, lockfiles, configuration and relevant environment.

| Change | During work | On the stable candidate |
| --- | --- | --- |
| Low risk, no behavior change | Reuse an existing test or inspect the rendered output or artifact | Check the affected surface and review the diff. No duplicate test for an already covered case |
| New behavior | Extend the nearest test for each uncovered behavior. Implementation and tests can be written together | Run affected tests plus applicable integration, build or type checks |
| Defect | Capture a failing example before changing the cause. Existing tests, deterministic probes or sanitized replays count | Repeat the same example, check a working neighbor and retain a regression test for lasting behavior when feasible |
| High risk | Identify invariants and exercise failure and recovery paths. Use test-first where it materially reduces risk | Exercise boundaries and affected consumers. Run broader relevant suites, including negative cases |

When collection behavior changes, check the smallest valid size. If zero is allowed, add or reuse a durable regression that passes an empty input directly and asserts the exact result. A filtered nonempty input or a one-off probe cannot substitute. Developers cite the test. Testers inspect the assertion and its result, report missing coverage and never edit or duplicate a gate. Follow project restrictions when execution is deferred.

Reuse the coordinator's confirmed tools and paths. For unknown optional executables use the plugin's `scripts/probe.mjs` from the intended directory. Confirm Terraform initialization before schema, validation or plan. Prefer bounded Read and `ls -l` on confirmed files. Avoid platform-specific `stat` formats and combined `which` probes.

Finish setup, reproduction and any authorized supplemental probes before final. A tester that was still working when final started finishes its planned focused checks before its next handback. Otherwise the final tester runs only pending registered gates and inspects evidence. Use the supplied foreground schedule once per batch. Await the original result if backgrounded. Keep suites in the requested mode and never inspect shared slots or poll output. Return gaps without relabeling rejected commands or adding exception scripts. Project-required checks and normal hooks always apply. Never suppress, weaken or remove a failing check to get a pass. Run independent checks together only if they do not contend for ports, shared data or build output. During review, use quick focused checks. After approval the tester runs expensive suites once on the final candidate. On a confirmed blocker stop launching checks and preserve running results. Developers run focused checks. Overlap independent browser and automated checks when safe, after shared build prerequisites complete. On revisions recheck changed paths, relevant callers and affected scenarios. Retain all mandatory gates. Reuse fresh evidence for identical inputs. Invalidate affected results after any edit, tool-generated change, rebase or review fix.

Record the command, directory, snapshot, exit code, relevant counts and observed behavior. Read the actual result. An unclear failure calls for the debugging guide. If no automation is feasible, supply concrete reproduction steps and observed results. Name gaps, pre-existing failures, unavailable tooling and checks that were skipped. An unrun required check blocks publication.

## Evidence checklist from Superpowers

| Claim | Requires | Not Sufficient |
|-------|----------|----------------|
| Tests pass | Test command with zero failures | Previous run, "should pass" |
| Linter clean | Linter with zero errors | Partial check, extrapolation |
| Build succeeds | Build exits successfully | Linter passing, logs look good |
| Bug fixed | Original symptom disproved by replay | Code changed, assumed fixed |
| Regression test works | Failure and repair observed | Test passes once |
| Agent completed | VCS diff shows changes | Agent reports "success" |
| Requirements met | Line-by-line checklist | Tests passing |

## Bounded comparisons

Use an existing inspected harness and the same approved fixture identity. Compare every relevant row once. For unordered pairs, a reduced scan is sound only with stable identities in the same order, independent symmetric pairs, unchanged scoring and thresholds, and a complete key for every input that can affect each row. Explicit exhaustive requirements always win. On uncertain dependencies, global effects, changed scoring, missing or reordered rows, or unexplained drift, run the full comparison.

For a proven reduction, evaluate each pair with at least one changed key exactly once. State the invariants, total and evaluated counts. Check unchanged controls and boundary cases too. For JS harnesses the adjacent plugin scripts/pairs.mjs exports planPairs(beforeKeys, afterKeys, proof). Only set stableRows, independent and unchangedScoring true after validating them. Set requiredFull when applicable. Use complete string keys. Iterate plan.pairs() locally. If sizes differ, compare each dataset in full separately. Equivalent native runners may use the same rule. Do not export records, skip mandatory suites or count inferred unchanged pairs as executed.
