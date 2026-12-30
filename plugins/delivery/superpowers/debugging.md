# Systematic debugging

Adapted from the Superpowers four-phase debugging process. Keep one concise investigation record. A stopped symptom alone does not establish the cause.

## 1. Find the first failure

Read the complete error and trace, including preceding warnings. Record environment, affected inputs, expected result, actual result, reproducibility and the last working revision when known. Reproduce in an isolated, safe environment with the smallest realistic input. Never replay a destructive production operation.

Trace a bad value backwards through callers to its source. For a multi-component path check what crossed each boundary, what each side expected and where the first invariant broke. Redact sensitive values. If diagnosis needs logs or probes, request minimal reversible instrumentation from the developer. Keep it out of the final patch.

## 2. Compare a working path

Find a passing sibling case. Compare configuration, data, lifetime, ordering and recent changes. Identify what differs before assigning blame. For races prefer controlled ordering, synchronization barriers or a fake clock over sleeps. Collect matching baseline and patched run counts for intermittent failures.

## 3. Test one hypothesis

State the suspected mechanism, supporting evidence and the result that would falsify it. Change one variable in an isolated experiment. If the observation contradicts the prediction, revise the hypothesis. Do not stack speculative fixes. A failing check must exercise the reported behavior, not a setup failure.

## 4. Repair the cause

Fix the smallest causal boundary. Keep a repeatable failing example from before the patch. It can be an existing test, a small script, sanitized fixture or a documented reproduction. After repair, replay that same example, check a passing neighbor and preserve regression coverage where feasible. Use the shared verification policy. When the failure is still unexplained, report the evidence and ask for only what is missing.
