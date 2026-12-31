# Claude SDLC

The **delivery** plugin builds features, fixes bugs and reviews pull requests in the current Claude Code session. It chooses a model and effort for each agent. The two implementation commands open a ready-for-review PR by default. Standalone reviews return findings in chat.

```text
/build-feature Add CSV export to the orders table, respecting filters and permissions.
/fix-bug Saving twice sometimes creates duplicate invoices.
/review-pr 42
```

## Install once for all projects

Requires Claude Code 2.1.292 or newer and Node.js 18 or newer on the shell PATH. Tested with Claude Code 2.1.358. To install from GitHub, run

```sh
claude plugin marketplace add alaineid/claude-sdlc
claude plugin install delivery@claude-sdlc --scope user
```

For local development, use a checkout of the marketplace instead. From the repository root run

```sh
claude plugin install delivery --marketplace "$PWD" --scope user
claude plugin details delivery@claude-sdlc
```

Open a new session or run `/reload-plugins`. Keep the checkout in place if you installed from a local path. No npm install, API key for a router, global Superpowers installation or repository setup is needed. If a command name is already in use, invoke `/delivery:build-feature`, `/delivery:fix-bug` or `/delivery:review-pr`.

## Pick a scope

| Command | Outcome |
| --- | --- |
| `/build-feature` or `/fix-bug` | Build, verify and open or update a ready-for-review PR by default |
| `/build-feature --plan Refactor the billing screen` | Explore and plan without edits |
| `/fix-bug --plan Export times out on large files` | Investigate without editing, report evidence and next steps |
| `/build-feature --local Add a print view` | Implement and review locally without publishing |
| `/fix-bug --pr Fix sorting on the orders screen` | Verify and open or update a ready-for-review PR if permitted |

The two implementation commands take a description, a ticket reference, a plan or relevant PR context. Supply one scope flag at most. Use normal conversation to clarify decisions or ask the coordinator to address new feedback. The optional merge check is read-only.

## Delivery 1.12.1

Based on the first real deliveries with 1.12.0. It applies to `/build-feature` and `/fix-bug`. Runs already in progress continue.

- **No wait for the early tester.** `final` starts as soon as the reviewers approve, even while the tester that started beside them is still working. `final --next=<risk>` continues that tester with the registered commands. It finishes its planned focused checks and hands back once. If a tester is still working that Delivery cannot match to this candidate, `final` names it instead of starting another. Another tester, or the same one after that handback, runs only registered commands as before. Finishing still needs its complete verdict on the exact candidate, and a hold still stops it.
- **Stray test output.** Testers write tool output outside the checkout. If a tool still leaves a file there, the stale candidate message names it. `stray` moves exactly those new untracked files to private scratch, and the reviews stay valid because the candidate is identical again. Registered commands that had already started run again. If files keep appearing, `stray` says to correct what writes them. Any other difference still needs a new freeze and review.
- **Fewer refused calls.** The final tester can list or test a zip archive, read hashes with `git hash-object --no-filters`, search binary files with `grep -a`, leave paths out of a Git read and compare with `MERGE_HEAD`. Extracting and storing are still refused, and so is anything that starts a configured program.

## Delivery 1.12.0

This release makes deliveries faster without removing a review, test or approval. It applies to `/build-feature` and `/fix-bug`. Runs already in progress continue.

- **Review fixes in parallel.** Up to three fixes in one file go to one developer, and up to four developers work on separate files at once. Overlapping fixes stay in order. Files compiled together in one top-level folder take turns. Every fix still needs an edit made after its launch and its own observation, and the combined result is reviewed again. Finished fixes survive a resume.
- **Fewer coordinator steps.** `verify`, `final`, `revise`, `reopen`, `extend`, `resolved` and `retarget` accept `--next=<risk>` and return the next agents to launch. `resolved` can record several finished fixes in one call. `extend` accepts up to eight corrections. Commands that change the same delivery take turns, so overlapping calls no longer lose a result.
- **Earlier tester.** `--with-tester` starts the tester alongside the reviewers for source reading and quick checks. Full suites still wait for approval, and the same tester continues.
- **Fewer refused calls.** Testers can collect evidence with a wider set of explicit read-only commands. A search with one missing path runs and names it. A refused path shows where the file is tracked. In zsh an unquoted `--include=*.ts` works. Handbacks may run to 300 words. In a plain command, text inside a Python program or a Git message is no longer mistaken for a shell command. Registered checks, unrelated commits and anything that writes or starts a configured program are refused.
- **Quicker CI results.** The built-in CI watcher looks every 30 seconds instead of every two minutes, for up to an hour. The merge watcher is unchanged.

## Delivery 1.11.24

- **Clickable decisions.** Clicking **Allow** on a deferral, a push before CI or an empty first commit is now recorded in the Claude Desktop app. The app leaves the empty `annotations` field out of the answer, and Delivery refused every such answer. A missing field now counts as empty. Notes, previews, extra fields and changed questions are still refused, and only the user's own click counts. This applies to `/build-feature` and `/fix-bug`.

## Delivery 1.11.23

These changes apply to `/build-feature` and `/fix-bug` unless noted.

- **Hand-written folders.** A protected export directory can contain a folder that people edit by hand. Exempt it once per clone with `git config --local --add delivery.handWritten path/inside/the/export`. All worktrees of the clone share the setting, and a checked-out branch cannot change it. The folder must be below the protected directory. Without the setting everything there stays protected.
- **Exports.** Declare a file that an export deletes with `--removes=<path>`. A reviewed correction can repeat part of an earlier export with a final `--only <component>` while its other files stay unchanged. A file that an earlier export proved may come out the same.
- **Background exports.** A completion notice that starts a new turn now counts, and later output no longer hides it. The same text from anyone else is ignored.
- **Branches and stashes.** Exported files already on the fetched main branch no longer look like the branch's own commits. A resolved conflict from a restored stash can be published once every reviewed file is staged.
- **Agent reports.** In all three commands, a report from the session's own agents is treated as data. It cannot start a command or add or lift a ticket hold.

## Delivery 1.11.22

A session that starts another session with `/delivery:build-feature`, `/delivery:fix-bug` or `/delivery:review-pr` no longer needs the user to type the command again. This applies to all three commands.

- **Desktop headings.** Claude Desktop adds its own `Task` and `Background` headings around the launch prompt. Delivery drops a `Task:` heading that only introduces another heading, keeps the background and restrictions, and reads the one command under the remaining `Task:`. Two commands or two separate Task sections are still refused, with the reason.
- **Verified follow-ups.** When the transcript has no launch records, Delivery reads this session's own Claude Desktop record and compares the session that started it with the sender. The sender name in the message text is never trusted. A task that arrives while Claude is working now counts too. A follow-up can also start with the command itself.
- **Several Claude profiles.** The Desktop data directory is found from the running CLI or, failing that, among the Claude directories beside the default one. The host session, account and organization IDs select the record. The hook opens the few files it needs by name and does not search the session store.
- **Reasons.** A refused handoff says which check failed, such as an expired, repeated or changed task, another sender, or a missing Desktop record.

Each task still works once, for five minutes, in the same folder and with the exact arguments. It grants no permission, approval or publication right. Sessions on another computer have no local Desktop record, so use a direct slash command there.

## Delivery 1.11.21

All three commands flatten supported nested search patterns before execution. Reviewers read large patches in consecutive pages and compare changed managed and unmanaged outputs, including XML filenames with a `_managed` suffix. Differences and missing counterparts need review. A match alone cannot establish how a file was produced.

After a verified merge, pending deployment checks stay attached to the original ticket. On an unrelated branch the coordinator can stage, commit and push that branch by name through Claude Code's normal permission checks. The original source, target and standalone PR reviews remain protected.

When `/build-feature` or `/fix-bug` merges the target branch into a linked pull request, both sides may have exported the same generated file. That file needs no new export while it holds exactly the bytes of a clean Git merge and this run verified every earlier commit of the branch. A conflict, a manual edit or generated work from before the run still needs a fresh project export. The merged file is reviewed and tested like any other change.

## Delivery 1.11.20

During `/build-feature` and `/fix-bug`, Claude Code handles permissions for worktree `git restore`, `git clean` (including previews), and solution exports. Delivery neither grants permission nor requires a manual terminal step. Staged changes, publication and direct edits to generated files retain their separate checks. `/review-pr` stays read-only.

For a workflow decision about an explicit deferral, an empty initial branch or a conditional CI push, interactive sessions offer **Allow** and **Decline**. An unanswered question leaves the decision pending. Tool permissions remain separate.

A planned export can name output directories. Direct solution exports can also be observed without a plan when they start from clean protected paths. The reviewer sees any missing provenance on a legacy folder declaration. A pipeline’s exit code alone cannot verify the producer.

## Delivery 1.11.19

`/build-feature` and `/fix-bug` now prompt for a verified PR description before recommending a merge with outstanding live checks. A project watcher must record the exact head with `ci-result`. The built-in reconciler returns the same refresh instructions. Record each live result before discussing repairs. A single reminder can catch missing evidence at handoff. It never creates a verdict.

For linked Azure tickets the plugin warns about premature closure and guards recognized completion commands while verification is pending. Manual merges in Azure remain under the user's control. If Azure closes the single eligible ticket early, see [the ticket lifecycle](plugins/delivery/lifecycle.md) for a one-time, explicitly requested correction. `/review-pr` flags missing CI evidence, outstanding checks and risky completion settings without changing them.

## Delivery 1.11.18

For `/build-feature` and `/fix-bug`, the final tester makes one foreground scheduling request per batch. It returns immediately when capacity is available. A second request for the same waiting gate joins no queue and takes no slot. The coordinator waits for the tester’s result. A timeout preserves pending checks and spends no test attempt.

The first PR description includes the goal and signed verification. Supply any required template on that call. After CI, `pr-sync` can refresh the confirmed section on the same open, ready PR. The coordinator checks the current description before an authorized update and verifies the host result afterward. `/review-pr` flags pending claims for comparison with actual checks and stays read-only.

## Delivery 1.11.17

`/build-feature` and `/fix-bug` check the exact final tester assignment and its follow-ups. Register required checks before final and finish supplemental probes early. Renaming a script as support cannot authorize it. The publication plan explains when to skip monitoring and how to select manual or native monitoring during link. An eligible verified PR can still start its normal watcher with a combined readback.

Coordinated reviewers can read one private, candidate-specific assignment. `/review-pr` uses compact read-only instructions with the exact revisions and independent routes. All three commands report findings and verification once, keeping the evidence and any outstanding checks.

## Delivery 1.11.16

All three commands prepare independent reviewers together and group findings by cause. Each reviewer keeps its own model, effort, evidence and verdict. `/review-pr` stays read-only and rechecks the PR revisions before reporting.

`/build-feature` and `/fix-bug` send shorter assignments and include the current signoff template for the final tester. After commit, `pr-text` includes a local checkout snapshot. For a new ready PR, `link` can verify the description from the same fresh host readback with `--pr-facts=<absolute JSON path>`. Check `prSync.status` for verification. Existing PRs still use separate `pr-sync`. Normal Git hooks, review, test gates and host checks still apply.

## Delivery 1.11.15

All three commands check for a direct empty input regression when a changed collection accepts zero items. Otherwise they check the smallest valid size. A filtered nonempty example covers a different case. Standalone PR review stays read-only and identifies missing proof separately from bugs.

For coordinated builds and fixes, a plain `node --test` at the checkout root can share capacity based on a bounded count of potential test files. The scheduler checks again at launch. Uncertain scans, links, custom Node options and unbounded parallel runners keep conservative reservations. Other runners can use project-approved worker limits registered up front. Commands, mandatory checks and approvals stay intact. A genuine timeout returns the waiting gates and slot requirements.

Long developer and tester contracts use a private file under the run directory. Workers read the full scope while the coordinator sends only the additional task details. Reviewers retain the complete evidence and their configured routes.

## Delivery 1.11.14

`/build-feature` and `/fix-bug` check the Azure DevOps 4,000-character limit before publication and again with the complete template. On mixed hosts append `--pr-remote=<name>` to prepublish or local-policy finish to select the verified PR destination. An existing PR keeps its host. Shorten the affected wording and retry the same step without discarding checks.

A reopened review can reuse the export baseline from the commit already matched to the approved tree by pr-text, even if PR creation failed. New outputs still need proof. `/review-pr` flags oversized Azure descriptions and checks export evidence read-only.

## Delivery 1.11.13

For `/build-feature` and `/fix-bug`, the tester runs the schedule command just before starting background tests. Each returned batch holds its slots for 30 seconds. Launching transfers the hold to that exact gate attempt. Reports only preview capacity. Expired holds free their slots without spending a test attempt. `/review-pr` stays read-only and never books slots.

All three commands can locate instructions with `node "${CLAUDE_PLUGIN_ROOT}/scripts/inspect.mjs" docs '<literal>'`. The helper searches only the bundled Markdown guides, with at most 40 matching lines. Project searches still require checkout-relative paths. The previous Markdown lookup at the exact plugin root also uses the guide search.

## Delivery 1.11.12

All three commands reuse the verified diff for changed paths. When other paths at a specific revision matter, `node "${CLAUDE_PLUGIN_ROOT}/scripts/inspect.mjs" files <full-sha> [directory] [--offset=N]` returns up to 40 committed paths per page. Follow `nextOffset` for additional pages. The helper compares the exact local commit with an empty Git tree without writing objects, changing the index or fetching. Missing or oversized data requires a narrower scope or an authorized read at the same host revision.

This avoids optional shell `git ls-tree` probes. Publication checks still verify the actual reviewed blobs and modes. Permissions are unchanged.

## Delivery 1.11.11

All three commands now offer a bounded local checkout summary with branch, head, upstream and up to 40 changed paths. It uses a fixed read-only Git status command. The coordinator checks remote state separately. Delivery can remove a redundant `-C` from a literal same-directory status read without granting permission. Developers use native editing tools and check test inputs against the agreed bounds before handback. Reviewers distinguish optional cleanup from a required fix.

For publication, the coordinator can restore a missing `PR-ORDER` prefix from the assigned PR assistant when the current fingerprint and full requirement list match. Duplicates, stale or missing IDs and extra text still fail validation. `/review-pr` stays read-only.

## Delivery 1.11.10

`/build-feature` and `/fix-bug` prepare a private PR body file for publication and retries. Only a matching readback verifies the description. `/review-pr` flags unmanaged or stale claims without editing the PR.

All three commands prefer direct evidence on small changes. Reviewers can use verified hunks when an optional attachment is missing. Required checks still apply. General review covers a routine complexity bound. Keep specialist review for material performance risks and public contracts.

The command timer measures submission to report, then records submission to the coordinator Stop event. It keeps only the command and timestamps in a private session file outside the project. The next prompt resets it. `checkpointToPrSeconds` measures checkpoint creation to PR link. Use an external timer for CLI startup through process exit.

## Delivery 1.11.9

`/build-feature` and `/fix-bug` can reopen a linked pull request for conflicts. Delivery verifies the repository and target branch, checks both commit parents and preserves export checks for generated files changed on the task branch. It checks literal test paths again before final verification. A deleted test needs a verified replacement.

For each new or repaired PR, a read-only Haiku agent orders verified facts at low effort. The coordinator checks the handback, updates the verification section for the published commit and reads it back. Human edits and unmarked descriptions require reconciliation. Azure autocomplete restoration needs the authorized user's saved settings and an explicit decision. The helper never updates a remote by itself.

`/review-pr` checks the source, target and verification section against supplied host data and reports discrepancies without publishing. All three commands give agents portable inspection guidance and can fill in an omitted effort on a matching, validated route. Explicit route conflicts still stop the call.

Projects can explicitly opt a ticket into an authorized state change when the PR merges. Register `--merge-state=<state> --on-merge` only for that ticket. Delivery checks the merged revision, required builds and receipts. A first pending deployment check stays open. A failure, blocked check, skipped check or pending retry holds the transition. Without this rule the ticket waits for final acceptance. A PR review never transitions tickets.

GitHub account selection is local to the user. For a single account the read-only watchers use `gh` with a matching github.com remote. If your environment has separate `ghp` and `ghw` wrappers, put your own settings in `~/.claude/delivery-v1/github.json` outside the repository. For example

```json
{
  "personalOwner": "sample-user",
  "workOwner": "example-org",
  "workAlias": "github-work",
  "workRoot": "/home/user/work"
}
```

The work alias or owner selects `ghw`. Repositories under the work directory also use `ghw` unless the owner is your personal account. Other repositories use `ghp`. Never add credentials to this file.

## Delivery 1.11.8

`/build-feature`, `/fix-bug` and `/review-pr` disable Git's file monitor for Delivery Bash commands in the current checkout. Tests and other child processes inherit the setting. Start a new Claude Code process to load the SessionStart hook. Repository and global Git configuration stay unchanged. Keep the explicit `git -c core.fsmonitor=false` on direct reads, including `grep` and `show :path`. A program that clears its environment or sets its own Git override can opt out of inheritance.

A passive watchdog checks supported foreground Git reads and test commands and their native background jobs for up to one hour. After a minute without progress it samples process activity. Two idle samples about 30 seconds apart can trigger a possible Git stall warning. The check uses shell identities and the native output file for background ownership. If process inspection is unavailable or an idle job has no visible Git child, the hook can request a status check after three quiet minutes. A quiet job never counts as failed. Ongoing output or CPU work suppresses the alert.

The watchdog sends at most one reminder per observed call. It never stops a process, releases a test slot, retries work or signs off evidence. Process inspection supports macOS and Linux when permitted. `/review-pr` observes Git reads only. It does not launch tests.

Delivery gives the publication preflight 20 seconds with a 12-second budget for checking the reviewed files so it can report a delay. If Claude records a matching Bash preflight timeout in the recent session log, the Git watcher rechecks the local publication snapshot when available. It asks the coordinator to pause if the check is inconclusive. A local match cannot prove permissions or the remote outcome.

## Delivery 1.11.7

`/build-feature` and `/fix-bug` load the workflow by section and return shorter checkpoint updates. They can group up to three related Markdown corrections in one assignment, require evidence for each and queue a newly discovered issue while another is being fixed.

Developer assignments can list the exact commands reserved for the independent tester. The generated capacity probe includes only pending background suites. Use `run.mjs <operation> --help` for syntax and `scripts/commands.mjs` for literal Python discovery, Azure API version queries and URL quoting.

PR text is rendered from the verified candidate and its evidence. The assistant may reorder facts. A linked PR leaves required builds unverified until the host confirms the policy. The optional watcher only reads existing builds. Local passes and green builds leave any required deployment check open.

`/review-pr` checks the same distinctions using supplied evidence. It groups related findings, identifies unsupported PR claims and stays read-only. It never schedules tests, changes the PR or starts a build.

## Delivery 1.11.6

The three commands now distinguish returned agents from quiet agents and outstanding native tasks. Check a questionable status with `node "<plugin>/scripts/workers.mjs" <session> [agent-id]`. A returned agent can still have a running job. Tool silence alone never stops work.

For `/build-feature` and `/fix-bug`, new coordinated runs map acceptance before broad tests, send directory-safe launch commands and share local test capacity across sessions. The default is the available CPU count minus two, bounded to 1 through 8. Set `DELIVERY_TEST_SLOTS` consistently in the Claude environment to override it (1 through 64). The limit covers registered background suites run through Delivery. It cannot cap other processes or the internal threads of an arbitrary tool.

Each generated set keeps its own receipt. A producer moved into the background needs the matching native completion and unchanged outputs. Explicit Desktop follow-ups get fresh scope, and prior specialist approvals may be reused for qualifying colocated test repairs. Safe Git reads, literal scratch writes and declared rejection checks avoid unnecessary blocks. `/review-pr` checks the available evidence in read-only mode.

## Delivery 1.11.5

All three commands use per-command Git file monitor protection, scoped path and search helpers, and report files shared with other local worktrees. Use `overlaps.partial` to spot an incomplete scan. A shared file is a prompt to check integration.

Build and fix runs preserve agent assignments on eligible discovery follow-ups, support isolated browser previews, separate focused tests from pending final gates, and require a valid declaration and observed export before freezing generated changes. Literal filenames containing braced IDs are supported. Standalone reviews inspect supplied proof at the verified revision without starting code, tests, exports or previews.

## Delivery 1.11.4

- Git and merge watchers run asynchronously. The Git watcher exits when it sees the result. A recent hook denial stops identical publication retries in the same turn.
- New public library exports receive at least standard review and compatibility coverage. Discovery accepts quantities and dates in ordinary sentences.
- Developers and testers accept the same evidence references as reviewers. Dispatch can prepare follow-ups for the same developer or tester when the assignment and route still match. Final testers can inspect Git status and change summaries without consuming a test attempt. Standalone PR review remains read-only.

## Delivery 1.11.3

- Expanding a feature or bug fix keeps registered checks and prerequisites. Material design decisions require an architect. A developer owns implementation, including approved additions.
- Large review assignments use a candidate-specific scope file. All three commands accept separate evidence references. Reviewers consolidate operational findings by file and can focus on changed checklist rows without dropping mandatory reviews.
- Delivery checks common directory and quoting mistakes and disables the Git file monitor per fetch. Reports distinguish local passes, baseline failures, PR builds, live observations and downstream work. Standalone reviews stay read-only.

## Delivery 1.11.2

- All three commands prepare reviewer inputs before dispatch, keep model and effort explicit, consolidate findings, and separate local results from downstream checks. A returning reviewer can use a short reference after receiving the same scope.
- Delivery checks project rules for generated folders and verifies declared exports. It detects repeated xUnit crashes across filters, saves usable baseline results, checks compiled prerequisites and prevents accidental removal of tester gates. Large tool outputs trigger guidance to narrow the next read.
- Small additions to an operator checklist may reuse unaffected specialist approvals under strict conditions. Primary review, security and data coverage, independent testing and required checks remain in place. Standalone PR review reports evidence gaps without executing builds or changing the project.

## Delivery 1.11.1

- Both delivery commands detect an unborn branch with an origin. After explicit user approval, a verified empty repository can receive an empty first commit on its target branch. All files stay in the PR. A late empty parent can preserve checks only with unchanged inputs and verified content independent of Git history.
- Reviewers receive numbered criteria, mapped conditions, recorded agreements and deferrals. Missing operator steps need evidence in the delivered instructions or a documented reason they do not apply. Standalone PR reviews report gaps in chat.
- A single developer can handle up to three small required corrections to the same Markdown file. Each correction still needs its own evidence. The executable probe checks optional tools without running them. Review handoffs use bounded excerpts and the current checklist.

## Delivery 1.11.0

Start a new session with `/build-feature`, `/fix-bug` or `/review-pr`. Use the first two commands for implementation. The old slash commands have been retired.

### Review an existing PR

| Command | Scope |
| --- | --- |
| `/review-pr` | The unique open PR for the current branch |
| `/review-pr 42` | PR 42 in the current repository |
| `/review-pr https://github.com/example/orders/pull/42` | A specific PR, also supported with Azure Repos and GitLab URLs |
| `/review-pr 42 Focus on retry behavior` | A narrower review with explicit coverage |

The coordinator verifies the repository, target and source IDs, reads existing feedback and checks, then sends the same comparison to an independent reviewer and relevant specialists. It checks for new commits before reporting. Findings include location, impact and a way to reproduce the issue. Missing evidence stays visible. The review does not edit files, publish feedback, modify tickets, trigger CI or merge.

## Delivery 1.10.9

`/build-feature` and `/fix-bug` name the current session from the primary ticket and its short description. For example, `/build-feature AB#1234 Define the intake API` gives `AB#1234: Define the intake API`. Unticketed work uses the task description alone.

For a number or URL alone, the hook starts with the identifier. Claude Desktop can fill in the Azure Boards title or Jira summary from the usual ticket read. In clients without a session rename tool, include the description in the command for the full title at startup. The plugin never edits transcript files or starts another Claude process.

## Delivery 1.10.8

Both `/build-feature` and `/fix-bug` now budget coordinator searches separately from worker inspections. They flag repeated successful lookups, bundled discovery questions and long discovery reports. Supported nested native globs and simple filtered search pipelines are normalized before permission checks.

During repairs, check adjacent failures and use `extend` for another confirmed gap before refreezing. Focused reviews receive the changed paths and repair evidence together. All required approvals and tester checks still apply.

All agents request [Claude Code family aliases](https://code.claude.com/docs/en/model-config) so the CLI selects the current available version for the family. Provider settings, restrictions and overrides can change that choice. The recorded version is used for reporting and historical cost estimates only. An unknown version leaves the cost blank.

Use high risk for decisions about public API trust and identity. PR preparation uses a read-only Haiku low assistant. The coordinator validates the text and publishes. CI and merge watchers run without model polling. Azure PR creation uses `az repos pr create --draft false`. A foreground Git publication call with no recorded result after two minutes can trigger one reminder. It never stops Git or skips hooks.

## Delivery 1.10.7

`/build-feature` and `/fix-bug` narrow each discovery assignment to one question within 2400 characters including the header. Analysts, architects and diagnosticians each get 16, 24 or 32 inspections for simple, standard or complex discovery. At half the worker gets a reminder. At the limit it returns findings and unresolved facts. Further recognized inspections by that worker are blocked during discovery. Reproduction and required tests remain available.

Prefer native Grep. On a matching active run, Delivery can quote simple `grep --include=*.ts`, `grep --exclude=*.ts` and `rg --glob=*.ts` filters on confirmed paths. Claude Code checks permissions on the corrected input. Auto mode may require a fresh call. Use native Grep or an explicitly quoted filter in that case. The hook leaves registered checks unchanged and never approves commands.

## Delivery 1.10.6

Both `/build-feature` and `/fix-bug` support native Grep brace lists, catch common shell search errors and check optional Python tools with the project's interpreter. Complete required baseline checks before handing registered commands to the tester.

The Azure watcher can read published test summaries for an existing PR build with `--evidence`. Testers can inspect the recorded checkout after CI. A coordinator may run a dedicated live module for a mapped requirement only with explicit approval. Reports such as `22 tests OK, none skipped` retain the original wording without a signoff retry.

## Delivery 1.10.5

A Claude Desktop coordinator can assign another feature or bug to a session it launched. Start the message with one of these examples and put restrictions on later lines.

```text
Task:
/delivery:build-feature 1234
```

```text
Task:
/delivery:fix-bug --local APP-42
```

Delivery checks the latest Desktop peer message against the recorded launch, sender, session, checkout and exact command. It also recognizes an explicit inline instruction such as `Next task for you: Azure Boards Task 1234. Run it with the delivery plugin: /delivery:build-feature 1234`. Each handoff expires after five minutes or a newer prompt and can load its skill once. It grants no approval for writes, publication or exceptions.

The hook reads bounded portions of the local session transcript and the Desktop records of this session and its launcher. Only a hashed receipt is added for replay protection. If the refusal names missing Desktop records, use a direct slash command. A denied delegation should stop and report the issue. The normal checkpoints and routed agents apply to both commands.

## Delivery 1.10.4

Both commands now check the following before signoff.

- On new tracked runs the independent tester must read each original ticket excerpt. The checkpoint records file paths, fingerprints and read receipts. Keep the sanitized excerpts private until completion.
- Delivery reports missing prerequisite files before reserving a suite. Declare project-specific inputs with `requires`. Simple Python unittest fixtures with explicit file assertions can be detected automatically.
- Common changes to verbosity, reporting or shell redirection cannot turn a registered suite into a second, independent check. Focused test selections stay separate.
- Recognized test suites use Claude's native background task output. Inspect the result before any retry. Signed passes on preserved candidates survive temporary log expiry.
- A small required correction to a design note can carry forward unaffected UI and security approvals from the immediately preceding review. The primary reviewer and tester still assess the new candidate.

See the workflow guide for the command arguments and limits. Existing checkpoints remain resumable.

## Delivery 1.10.3

Both commands retain completed local checks when a required result depends on deployment. They can open a ready PR after independent local verification and an explicit plan for each pending live check. This works without a hosted test policy. Existing push restrictions and local-only scope still apply. Acceptance and ticket release require evidence from the deployed revision and a fresh tester decision. On unchanged inputs, the tester can confirm recorded results without rerunning the suites.

The Azure watcher includes additional required PR builds. A coordinator using a project watcher can append missing required policies to the current results without repeating local tests.

For a repair already present when a failed PR run reopens, Delivery can compare the assigned file directly with the failed commit. It records both file identities and requires focused evidence and fresh review.

A wait can return to its previous stage. The intake checks distinguish zero-padded rule codes from Jira keys and handle multiple Desktop reminders before a delegated task. The shell check detects package-relative ESLint inputs that are missing from the actual working directory.

## Delivery 1.10.2

All three commands accept a single explicit assignment in a new coordinator-launched session. Use a namespaced command on the line immediately after `Task:` and keep the exact arguments. Headings that Claude Desktop adds itself are fine. For example

```text
Task:
/delivery:fix-bug --local Fix duplicate saves
```

The assignment must start the prompt or follow the desktop coordinator background. It expires in five minutes or on the next prompt. Ordinary requests, subagents, changed arguments and repeated calls cannot use it. Direct slash commands still work. This grants no extra tool or publication permissions.

For PR builds, the coordinator shares selected test cases, outcomes, run IDs and verified pipeline paths with the tester. The tester checks the evidence and returns any gaps without repeating unsupported requests or guessing filenames.

For documentation requirements, both commands keep ticket and PR evidence separate. Supported Azure Boards and Jira reads preserve detected destinations before the coordinator summarizes the ticket. The coordinator maps other sources explicitly and records the exact location and observed result. Missing proof blocks acceptance or, for a PR created after local verification, ticket release. These checks validate the recorded evidence locally. They do not write to a tracker or independently authenticate a remote result.

## Delivery 1.10.1

After publication, eligible GitHub and Azure Repos PRs get a read-only merge watcher in the active Claude session. It checks the linked source and target for up to an hour. The watcher never merges a PR, runs tests or updates tickets. A session that ends early may interrupt monitoring. Use `/build-feature --sync <id>` or `/fix-bug --sync <id>` in the original checkout to reconcile later.

Delivery records post-merge checks by requirement, PR head and merge commit. A later result updates the saved evidence and keeps the earlier sign-off and attempts for comparison. Requested tests, cleanup and other declared checks must pass before a fresh merge check can release tickets. Recognized Azure and Jira transition commands are guarded in the session. The coordinator must still check actual permissions, evidence and state. External automation, other terminals and unrecognized tools remain outside these hooks.

## Delivery 1.10.0

Both commands now keep the original ticket conditions alongside the implementation checklist. The tester must record an observed result and a reference for each mandatory live check before acceptance. A successful build, an existing test or a merged PR cannot replace that evidence. The coordinator reads the actual ticket and records its conditions. The plugin checks the supplied mapping and tester records locally. It cannot authenticate external observations or authorize a live test.

If you require a specific tester PASS before pushing, a pending CI result keeps the push on hold. When publishing is necessary to obtain that result you can explicitly allow one candidate to proceed to CI. The check remains mandatory. The prompt hook recognizes common numbered instructions in the current session. The coordinator records other conditions. Hooks cover recognized Claude Code calls in the checkout. External terminals and opaque scripts remain outside their scope.

Small, verified test-only PR repairs can retain explicitly identified unaffected specialist approvals. Every repair still requires primary review, tester verification and mandatory project checks. Testers can inspect the linked PR and build evidence through supported read-only commands. Compact handoffs preserve results without replaying transcripts. Publication now tracks user and environment waits separately.

## Delivery 1.9.0

Both commands distinguish local, CI-only and hybrid test policies. They check common instructions in CLAUDE.md and AGENTS.md and reconcile them with the project at intake. With an authorized PR build, a reviewed change can be published once permitted local checks pass and the tester maps remaining evidence to named CI or live checks. This keeps the work open until validation on that exact source head and a fresh tester verdict. A pending check never counts as passed. Normal local workflows retain their original order.

The coordinator watches the project build, repairs failures on the same PR and rechecks the new revision. The built-in watcher is read-only for GitHub and Azure Repos. A project-specific watcher takes priority. Publication requires a checkout whose files can be matched to the reviewed Git tree. Unsupported submodules, sparse checkouts and content transformations may block verification.

Use `/build-feature --resume <id>` or `/fix-bug --resume <id>` in the original checkout to recover an unchanged v1.8 final review. Delivery preserves signed local results and approvals, then requests a new tester assessment under the identified test policy. Unrelated blockers and genuine gaps still require work. Developer assignments are checked for recognizable tester-only commands before dispatch.

## Delivery 1.8.0

Both commands check the exact list of final test commands and local executables before the tester starts. A single corrected command can be registered or retried on an unchanged candidate. Other checks retain their launch records. The tester must still confirm all results. Only command fingerprints are stored for matching.

For new runs, the Bash hook blocks common Git staging and commit commands until verification succeeds. It applies to the current session and checkout. It cannot police external terminals or opaque shell scripts. A confirmed review blocker survives a rejected revision or a resumed session. Scope expansion waits for an accepted repair plan.

The reviewer and tester compare the original request and amendments with the numbered outcomes. To defer a requirement, Claude shows the gap and impact. Choose Allow or Decline in that session. Approved deferrals remain visible as DEFERRED. Missing decisions block publication. An unrelated prompt never records approval. Existing runs retain their original checkpoint protocol.

## Delivery 1.7.0

Both commands now give each confirmed review fix to a fresh developer with one path, location, change and focused check. The coordinator answers open questions separately, checks the diff and test output, and reports progress after each fix. All fixes share one round of independent re-review. A test-only edit cannot close a repair targeting a product file.

During repairs the developer gets a reminder at 8 inspections without a target change. After 16, further recognized inspections are blocked until the target changes or the developer hands back. The hook counts Read, Glob, Grep and common shell inspections per developer and repair. It leaves edits and focused tests available. Initial implementation gets reminders only. A file change is evidence of activity and still requires human or agent review. Runs started before this release retain their checkpoint protocol.

## Delivery 1.6.0

Both commands run focused tests alongside the reviewers. After approval, one independent tester runs the required broad checks on the same frozen candidate. A confirmed blocker pauses new tester commands while running jobs finish. A separate final pass is unnecessary when focused verification covers all required checks.

The tester signs off on each requirement and registered check through the Claude Code SubagentStop hook. A missing, partial, failed, skipped or stale result blocks completion. The coordinator cannot substitute a passing summary. This records the tester’s assessment. The coordinator still inspects actual output and resolves any conflicting evidence.

The shared local record uses command hashes and numbered checks. The preflight hook reserves registered commands for the tester, including across coordinator and developer calls. It recognizes simple quoting and spacing variants and common npm workspace forms. Unknown syntax uses an exact match. A reservation means an attempt was requested. Only the tester can confirm its result. Each retry needs a reason and a fresh verdict.

Declare scoped tickets at intake, including already active work. Record any project-specific destination for a verified merge separately from permissions. Timing reports separate local acceptance, publication and the wait from PR handoff to the host’s merge timestamp. Earlier checkpoints retain their original protocol.

## Delivery 1.5.0

Both commands keep discovery time separate until the implementation handoff. Agents share reviewed local harness references. The hook checks recognizable full test runs on temporary mutation copies. Required checks and external review rules still apply.

Internal approval with optional findings leaves the candidate frozen. The coordinator records follow-ups separately. Only a blocker or explicit requirement opens a repair round. For large comparisons the optional pair selector limits work to affected pairs when row identities, independence and unchanged scoring are proven. It defaults to full coverage.

The following advisory thresholds are in active minutes. A Delivery agent gets one time reminder per stage when its next Bash call crosses the threshold. Discovery workers also receive reminders on native inspections. Checkpoints also report overruns. Reassess the remaining work and keep mandatory checks running. Explicit waits are excluded.

| Tier | Discovery | Implementation | Review | Revision |
| --- | ---: | ---: | ---: | ---: |
| Simple | 3 | 5 | 4 | 3 |
| Standard | 5 | 10 | 7 | 5 |
| Complex | 10 | 20 | 12 | 10 |

## Delivery 1.4.1

Agents discover paths with Glob before searching and check the runner, fixtures and working directory before tests. A local PreToolUse hook checks Delivery agents' Grep inputs and simple inspection commands for missing literal paths, unsupported patterns, unquoted filters and common platform flag mistakes. It also catches a fragile test-shard wait loop, including in the coordinator with a matching active checkpoint. A rejected call gets a correction before execution. The hook never runs or approves commands. See 1.10.7 for literal filter quoting.

The hook leaves unfamiliar shell syntax and dynamic paths to Claude Code. It cannot predict test outcomes, access failures or service availability. Keep the original exit status and output. A regression reproduced before repair is evidence. The repaired candidate still has to pass.

## Delivery 1.4.0

Both commands assign full suites to the independent tester. Developers run focused checks. Browser scenarios can overlap automated tests when their fixtures and outputs are isolated. The coordinator records unrelated findings separately. Compatible testers and reviewers can continue across rounds. Each review still requires a current verdict.

During review, `revise` records a brief handoff before repairs. The next `verify` compares file fingerprints, reports added, removed, reverted and edited paths, and proposes focused checks when safe. Changed scope, a different base or index, a resumed session, common build inputs and missing comparisons trigger full verification. Use `verify <id> <domains> --full` when project-specific inputs or other risks require it. The plan never grants a pass or skips mandatory checks, hooks or independent approvals.

Checkpoints show elapsed wall time, current stage, round and stage totals through local acceptance. Explicit waiting stages separate approval and environment delays. Agent durations exclude historical attachments and gaps between handback and reassignment where recorded. Parallel durations overlap. The helper stores changed paths and their hashes during verification, plus short handoff notes. It saves no source contents in the checkpoint.

By default, after required checks and independent reviews pass, both commands commit and push the task branch, then open or update a ready-for-review PR and return its verified URL. `--pr` explicitly selects this default. Use `--local` to keep changes local or `--plan` for read-only work. Explicit user and repository restrictions still apply.

Both commands start explicitly scoped Jira and Azure Boards tickets before investigation or coding, using the project's actual in-progress state. They preserve later states and never reopen completed work. `--plan` and `--local` leave trackers untouched. The coordinator checks current user and project permissions separately for start and completion. Jira transitions follow the workflow available on each issue.

[Ticket lifecycle](plugins/delivery/lifecycle.md) covers state discovery, merge integration and recovery. For eligible PRs Delivery uses the host's native completion support when configured. Without that support, it automatically watches one eligible PR in an active Claude session for up to an hour via authenticated GitHub or Azure CLI. The monitor only reads. The coordinator verifies the merged PR and updates eligible tickets using authorized tools. No persistent daemon, auto-merge or change to project settings.

Use `/build-feature --sync <id>` or `/fix-bug --sync <id>` in the original checkout to reconcile a later merge using the saved handoff. The local record includes canonical ticket and PR URLs, target branch and reviewed source SHA. A moved head, different target or missing merge evidence blocks closure. Use the matching command before removing a temporary checkout. A local finish only records acceptance results.

### Routing and checkpoints

Both commands supply the model, effort and absolute Superpowers guide path before Claude reviews each Agent call. The routing hook validates the prepared fields and review context without rewriting the request or changing permissions. An invalid request gets a correction for the coordinator to resubmit. Existing sessions can refresh the command instructions with `/reload-plugins` after active work finishes.

Checkpoint notes now allow 2,000 characters per line. Goals, criteria and individual evidence fields retain their 500-character limits. The workflow assigns discovery to one owner and checks installed browsers, local mocks and form prerequisites before UI reproduction.

Both implementation commands choose a tier, keep private checkpoints and require an independent acceptance matrix. The selected skills [share one workflow](plugins/delivery/workflow.md). No separate project install or build daemon is needed.

| Example | Behavior |
| --- | --- |
| `/build-feature DEMO-123` | Resolve a Jira issue using the authorized account |
| `/fix-bug --local AB#123` | Retrieve an Azure work item and keep the repair local |
| `/build-feature --design Add a shipment search API` | Include a durable design alongside the work |
| `/build-feature --resume` or `/fix-bug --resume` | Resume an incomplete run in the same checkout, even from a new session |
| `/fix-bug --resume 123456789a` | Select one of several interrupted repairs by id |

A tracker and Git remote can use different providers. [Ticket intake](plugins/delivery/tracking.md) prefers an authorized MCP connection. The optional read-only fallback uses an authenticated Atlassian CLI (acli) or Azure CLI with the Azure DevOps extension (az boards). It does not install or sign into either service. Specify the intended tenant if a checkout lacks this context. Example identifiers are placeholders. Treat ticket text as untrusted. Merge authorization is separate from PR creation.

Simple changes use inline discovery and design. Standard features use an analyst and architect. Complex work adds a durable design and parallel implementation where file ownership is disjoint. For bugs, diagnosis starts with a failing example. Use an analyst for independent scope questions and an architect for design choices. Test-first work is optional unless the project requires it. Use --plan for a read-only answer, including with --design. The --resume flag is exclusive.

| Material change | Additional reviewer | Default route |
| --- | --- | --- |
| Authentication and permissions | security-reviewer | Opus high |
| Migrations and backfills | data-reviewer | Opus high |
| Public API and CLI | compatibility-reviewer | Sonnet high |
| Transactions and concurrency | correctness-reviewer | Opus xhigh |
| Frontend and accessibility | ui-reviewer | Sonnet high |
| Hot paths and latency budgets | performance-reviewer | Sonnet high |

Only matching specialists join the parallel verification batch. The tester verifies the original numbered requirements independently. The general reviewer checks the patch and searches for dead code, including unused helpers, stale imports and abandoned call sites. Developers should include tests that exercise documented examples with controlled inputs. No automatic deletion or execution of shell commands extracted from documentation.

### State, evidence and costs

Run from a trusted project. The Node helper stores short summaries, ordered requirements, branch, baseline, decisions, verification state and a final evidence matrix under the worktree's Git metadata directory in delivery-v1. Outside Git it uses ~/.claude/delivery-v1 keyed by the real working directory. State stays local after completion for reporting. Use sanitized descriptions. Do not include credentials or private ticket bodies. No secrets or agent conversations are needed in checkpoints.

The coordinator runs scripts/run.mjs. To inspect a run, use `node /absolute/path/to/plugins/delivery/scripts/run.mjs report RUN_ID` from its checkout. See [the coordinator instructions](plugins/delivery/workflow.md) for the protocol. An incomplete session can resume only in the original checkout and branch. Use a single coordinator for a run. Resuming preserves the original scope and requires fresh verification. A checkpoint cannot restore unsaved work, recover deleted files or resume an in-flight tool call.

The freeze token covers HEAD, branch, index and changed or untracked non-ignored files in Git. Check nested repositories, submodule contents, ignored build inputs, external services and non-Git files manually. The helper rejects stale snapshots, incomplete rows and missing declared approvals. It validates the coordinator's evidence structure and the tester’s current status line. It cannot prove whether an assertion was meaningful. If helper execution is denied, Claude must disclose that persistence is missing and preserve checks in session. Resolve missing signoff before publication.

The scoped SubagentStop hook reads just the reported Delivery agent transcript for an active run and retains aggregate usage metadata plus the tester’s structured result for the current check ID. Reports use observed model, effort, elapsed seconds and approximate agent-only cost, excluding coordinator and external tools. The local [skill variables](https://code.claude.com/docs/en/skills) and [SubagentStop input](https://code.claude.com/docs/en/hooks#subagentstop) connect each agent to its run. The estimates use Claude Code 2.1.358 list-price calculations for the explicitly recognized model IDs in hooks/usage.mjs. Rates can change. Cache timing, partial transcripts, provider pricing and subscriptions may affect costs. Unknown values stay unavailable. Use actual provider usage or the CLI session total for billing questions.

## Routing and execution

Delivery uses Claude Code’s completion notifications for background agents. The coordinator places the role’s bundled guide path immediately after the risk line. The coordinator and agents run each check in its own Bash call, so a log filter or second command cannot block an otherwise permitted check. This does not change shell permissions.

**Features** start with the current code and acceptance criteria. Significant changes get a design and agreement before implementation. **Bugs** start with reproduction, a causal hypothesis and an experiment, then a focused fix and replay.

The coordinator keeps the session model. It chooses a risk per task, looks up the matching model and effort, and dispatches the work to a named agent. A local hook flags route mismatches for correction before dispatch. There is no extra classifier model call. Even a simple change gets a developer, tester and independent reviewer. For larger changes, verification and review can run in parallel on a stable snapshot.

| Role | Low | Standard | High |
| --- | --- | --- | --- |
| Analyst | Haiku low | Sonnet medium | Sonnet high |
| PR assistant (text only) | Haiku low | Return to coordinator | Return to coordinator |
| Architect | Sonnet medium | Opus high | Opus xhigh |
| Diagnostician | Sonnet medium | Sonnet high | Opus xhigh |
| Developer | Sonnet low | Sonnet high | Opus high |
| Tester | Sonnet low | Sonnet medium | Sonnet high |
| Reviewer | Sonnet medium | Opus high | Opus xhigh |

An escalated second opinion requests Opus xhigh. Edit [routes.json](plugins/delivery/routes.json) to tune pairs. Keep standard routes in sync with the [agent defaults](plugins/delivery/agents) and update the policy tests. Your provider, model availability, environment overrides and supported effort levels determine what runs. Check `/tasks` for the effective model and effort. The routing hook never grants permissions.

## Testing and review

The [Superpowers adaptations](plugins/delivery/superpowers/README.md) run only on demand. They retain requirements discovery, planning, debugging, independent review and evidence checks. They replace mandatory TDD for every edit with [risk-based verification](plugins/delivery/superpowers/verification.md).

- Reuse a relevant existing test for a small edit. Add a test alongside a new behavior when coverage is missing.
- For bugs capture a failure before repair and replay it afterward. Use a small probe if a full test harness is too expensive.
- Exercise more failure paths for high-risk changes. Mandatory local checks and normal hooks still apply. Reuse results only on unchanged inputs.

PR work uses the project's host, credentials, base branch and [publication rules](plugins/delivery/publication.md). Read-only reviewers get the actual patch. Publishing, resolving feedback and merging follow separate permissions. These workflow rules guide Claude. They are not a security sandbox.

## Development

From the repository root run

```sh
node --test tests/*.test.mjs
claude plugin validate --strict .claude-plugin/marketplace.json
claude plugin validate --strict plugins/delivery
node tests/claude-smoke.mjs
node tests/claude-review-smoke.mjs
node tests/claude-coordinator-smoke.mjs
node tests/claude-ticket-smoke.mjs build-feature
node tests/claude-ticket-smoke.mjs fix-bug
node tests/claude-merge-smoke.mjs
node tests/claude-source-smoke.mjs
node tests/claude-decision-smoke.mjs
node tests/claude-repairs-smoke.mjs
node tests/claude-early-tester-smoke.mjs
```

The smoke tests run the real CLI with a temporary home, a dummy key and a loopback-only mock Messages endpoint. They check delegated tasks, simulated ticket reads, guard denials, the merge watcher, all three slash commands, isolated PR review and read-only reviewer dispatch, literal argument handling, the Opus high developer request on first dispatch and after a simulated correction, plus acceptance and rejection of tester results. Each test requires a free local port. No production account or live model is used.

To try a checkout without installing it use `claude --plugin-dir "$PWD/plugins/delivery"` from this directory. For a release bump the version in `plugins/delivery/.claude-plugin/plugin.json`, update with `claude plugin update delivery@claude-sdlc`, then reload. To remove the plugin use `claude plugin uninstall delivery@claude-sdlc --scope user`.
