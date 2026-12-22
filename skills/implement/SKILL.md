---
name: implement
description: "Implement a plan: a ticket (ENG-123 in Linear, owner/repo#12 or #12 in GitHub Issues), a spec file, or what this conversation settled. Use when asked to implement, build or pick up any of these."
---

Implement the plan: a ticket, a spec, or what this conversation settled, and commit as you progress. Call the Skill tool with "principle-human-on-the-loop" before you start. The run pauses when you hand back and ends when you're done.

Done means every acceptance criterion has deterministic proof, every gate the repository defines passes, you've committed the solution and you've debriefed the user.

# Ground rules

- Keep the solution to what the acceptance criteria need. Anything else you find is a follow-up.
- Circuit breaker: when you've gone back to the same step three times, hand back.

# Process 

1. If you have a ticket reference, fetch it from the issue tracker and state its title before starting. If you have nothing to work from, or the reference is ambiguous, hand back.

2. Check for blockers in the plan. If any is still open, hand back.

3. Claim the ticket when there is one.

4. Quote each acceptance criterion and state the observation that would falsify it. When there are none, or one has no such observation, hand back: vague acceptance criteria are a shaping problem.

5. Create `<id-or-slug>.md` in your scratchpad or temp folder for working notes. At the end of each step, add what the debrief will need: deviations from the plan, decisions, follow-ups and open loops. It is yours, it is disposable, and it only has to survive the session.

6. Call the Skill tool with "tdd". Each acceptance criterion gets one acceptance test that proves it, at the layer and seam the plan agrees on, or else where its falsifying observation shows. Add other tests only to drive a bug fix. An acceptance test proves its criterion only while it asserts what the criterion says and goes red when you remove its "when" step, so weakening it fails the criterion. Done when every acceptance test passes.

    - Before you write code, call the Skill tool with "principle-paved-path", "principle-comments-as-design", "principle-deep-module-design" and "principle-define-errors-away".

7. Call the Skill tool with "code-review" (args: max), "security-review" and "complexity-red-flags", then call it with "protocol-dispositions" and give every finding a disposition. Done when each has returned its findings, or you have recorded why it does not apply, and every finding has a disposition.

    - "code-review" and "security-review" diff from where the branch left `origin/HEAD`. A cloud clone can lack that ref, or the history back to that point. Before you call them, run `git fetch -q --depth=2147483647 origin +HEAD:refs/remotes/origin/HEAD`, which brings both up to date. If the fetch fails, go on only when `git merge-base origin/HEAD HEAD` prints a commit.

8. Call the Skill tool with "poke-holes" on the final solution. Done when a fresh pass over every fix that changes behaviour finds no new fix-now finding.

9. Run every gate the repository defines. Done when every gate passes.

10. Call the Skill tool with "protocol-report" and debrief the user.
