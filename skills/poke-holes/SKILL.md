---
name: poke-holes
description: "Poke holes in a plan or a solution before anyone builds on it. Spawns fresh reviewers to check each claim through several lenses. Use before creating a ticket, starting implementation or opening a pull request."
---

An author can't see their own gap-filling. Fresh reviewers catch it by checking the map (the **plan**) against the **territory** (the code, docs, tests and running app). A plan can be a ticket, a spec, a conversation or an instruction.

Each reviewer runs one **lens**:

| Target | Lenses |
|---|---|
| A plan, before the user agrees to it | Territory, Simplicity, Failure, Cold |
| A solution, before it merges | Territory, Failure, Scope |

Scale the lenses to the stakes, never to zero. A small solution might get one reviewer running Territory and Scope.

# Run a review

1. Commit first: reviewers see commits, not your working tree. Spawn one `poke-holes-reviewer` per lens, all in one message, each with this prompt and nothing else. Spawn fresh agents rather than forks, since a fork inherits your conversation and its guesses.

       You are the <lens> reviewer. Run the <lens> lens for a <plan or solution>.
       Repo: <its path> at <commit>, base <commit>
       The plan, verbatim:
       <the spec, the ticket or the instruction, exactly as written>

    Cloud sessions can lack the `poke-holes-reviewer` type, under that name and under a plugin's, as `newsroom:poke-holes-reviewer`, or refuse its worktree isolation. In either case spawn one `general-purpose` agent per lens instead, on the model and effort the definition's frontmatter names or the nearest the session offers. Nothing isolates it, so put these lines above its prompt, with the values filled in:

       Read <this skill's folder>/../../agents/poke-holes-reviewer.md and follow it. Spawn no agents.
       Its worktree is a clone you make: d=$(mktemp -d "${TMPDIR:-/tmp}/review.XXXXXX") && git clone -q <repo path> "$d" && git -C "$d" remote set-url origin <the repo's origin URL> && git -C "$d" checkout -q --detach <commit> && echo "$d"
       Your shell starts in the author's working tree, and may go back there after each command. Start every command and every script with cd <your clone> || exit 1, and give each script a full path to any other folder it makes. If you can't read the definition or make the clone, reply with the error and stop.

    Note what `git status -sb` and `git rev-parse HEAD` print in your own tree before you spawn them. Once they reply, check that both still print the same, and name any change to the user.

    Cold's prompt carries the plan's problem statement instead of the plan. Keep your summary, suspicions and reading of the plan out of every prompt: they carry the guesses this review exists to catch. On a run after fixes, scope the prompt to the repaired area plus the acceptance tests, and leave the previous table out: confirming a list is how the list gets gamed. Spawn a reviewer once more when it replies with an error instead of a review. Done when every reviewer has replied. Wait for any still running: one that hasn't replied when the session ends loses its findings but looks like a finished check.

2. Merge their rows into one table. Above it, name the target, the commit the reviewers checked and the lenses that ran. Every assumption or acceptance criterion gets a row, and holds only when no reviewer broke it. Every other finding gets a row after them, and on a plan so does every place where Cold's picture and the plan disagree. Done when every assumption or criterion has a row.

       | # | Item | Result | Evidence | Disposition |
       |---|---|---|---|---|
       | 1 | "<the assumption or criterion>" | holds | <file:line, or a command and its output> | |
       | 2 | "<…>" | fails | <…> | fix now |
       | F1 | <the finding> (<lens>) | finding | <…> | follow-up |

3. Call the Skill tool with "protocol-dispositions" and give every failing row and every finding a disposition. Done when every row that needs a disposition has one.

If you can't spawn reviewers, or a lens gets an error on its second try too, call the Skill tool with "protocol-report" and hand back, naming each lens that didn't run. A review you narrate yourself looks like one and isn't.
