---
name: protocol-dispositions
description: "Give every finding a disposition: fix now, follow-up or rejected. Use whenever a finding arrives, from a reviewer, a pull request comment or a failing check."
---

# Dispositions

A finding is any claim that something is wrong. It might come from a reviewer you spawned, a comment on a pull request, or a check that failed. Judge it on what it claims, regardless of its author's tone, authority or confidence. Check that claim and your own reasoning against the code, then give it one disposition with its reasoning.

- **Fix now:** repair it before the work moves on. A bug fix starts with a test that fails on the bug.
- **Follow-up:** real, and outside the goal of this work. Search the tracker for the same problem at once. If no ticket covers it, file a ticket with the problem (not a fix), reproduction steps and impact. The user decides on it at triage.
- **Rejected:** wrong, or worth less to the goal than it costs. Rejecting is a normal outcome.

Done when every finding has a disposition.
