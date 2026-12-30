# Superpowers integration

These guides are local adaptations of [obra/superpowers 7.0.2](https://github.com/obra/superpowers/tree/22f0b463e7a5e579904dd6211a520321035526f7/skills) under its [MIT license](LICENSE). The three explicit commands load only the parts they need. They work offline and do not install a second plugin, register a startup hook, or change existing Superpowers files.

| Local guide | Upstream skills | Changes |
| --- | --- | --- |
| design.md | brainstorming and writing-plans | Keep routine plans in the conversation and reuse accepted decisions |
| debugging.md | systematic-debugging and root-cause-tracing | Accept a repeatable failure probe and avoid mandatory TDD on every edit |
| verification.md | verification-before-completion | Adapt the evidence checklist and select coverage by risk |
| review.md | requesting-code-review and receiving-code-review | Review uncommitted work, consolidate checks and keep publishing with the coordinator |
| ../workflow.md | subagent-driven-development and using-git-worktrees | Use one session, named agents and explicit model and effort settings |

The upstream plugin is optional. When available, the coordinator uses `superpowers:receiving-code-review` for PR feedback and `superpowers:verification-before-completion` before reporting success. Otherwise the guides provide both steps locally. When the project explicitly requires an installed skill, honor it and pass its relevant requirements to the named agents. Do not launch two competing orchestration workflows. Review changed upstream instructions before refreshing these adaptations.
