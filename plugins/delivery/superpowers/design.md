# From a request to a design

Adapted from Superpowers brainstorming and writing plans.

Start with who needs the change, what they can do today and the outcome they need. Inspect the current code, tests, product notes and comparable examples before asking. Reuse an approved design. When a decision changes observable behavior, ask one concrete question with a recommendation. Keep routine choices with the coordinator.

Write testable examples for normal behavior, failure or empty state and relevant compatibility constraints. Separate must-haves from exclusions. If alternatives matter, compare them by user outcome, complexity, reversibility and fit with the project. Recommend one and show its data flow and failure modes. For a small fully specified change a short statement of intent and a check suffice.

For material changes present a concise design for agreement. Use the project's documentation convention when it calls for a durable spec. Otherwise keep it in the session. Do not solicit a second approval of an already agreed approach unless new findings change the trade-offs.

Build the plan from independently verifiable deliverables. Each task names owned files, dependencies, risk, expected behavior, the smallest credible check and what the reviewer should inspect. Group setup and docs with the change they support. Cover every acceptance example and exclude unrequested work. For high risk state how to recover or roll back before touching shared behavior.
