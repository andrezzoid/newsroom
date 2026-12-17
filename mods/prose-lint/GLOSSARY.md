# prose-lint

A Claude Code mod that lints the prose Claude writes, hands the results back to Claude so it fixes them, and keeps stats on how its writing changes.

## Language

### Alerts

**Alert**:
One place in a text where a Vale rule flagged the writing, whatever the rule checks: an AI writing habit, a team's terminology, or a house style.
_Avoid_: Tell, issue, finding, lint, warning (a Vale severity level)

**New alert**:
An alert an edit wrote.

**Existing alert**:
An alert on a line an edit added that the lines it replaced already had.
_Avoid_: Carried alert, duplicate, old alert

**Fixed**:
An alert's verdict when it's gone from the file as the turn that wrote it, or a later one, ends.
_Avoid_: Resolved, resolve

**Kept**:
An alert's verdict when it's still in the file as the turn that wrote it ends.
_Avoid_: Ignored, unresolved

**Fix edit**:
An edit that removes the words of an alert Claude hasn't fixed yet.

### Stats

**Kept rate**:
The share of a rule's alerts with a verdict that Claude kept.

**Noise**:
A rule Claude keeps most alerts of. The fix belongs in the config that ran it, not in Claude's writing.
_Avoid_: False positive (one alert, where noise is the rule)

**Habit**:
A rule Claude writes many alerts of and fixes most of. The fix belongs in Claude's instructions, so it stops writing them.

**Coach**:
`/prose-lint coach`: the stats that matter, shown to the user, and Claude's proposals from them. It needs 1,000 words in the stats' window first.

**Proposal**:
A change the coach has Claude suggest from the stats, with its evidence: turn a noisy rule off or down, add a line against a habit to `CLAUDE.md`, or add a project's terms to a config's vocabulary. Claude applies only the proposals the user picks.

### Rules

**Bundled rules**:
The Vale config, rules and vocabulary the mod ships, used where neither a project nor the user has one.
_Avoid_: Default config, our rules

**Project config**:
A `.vale.ini` in the edited file's folder or a folder above it; for a body file, in the session's folder or a folder above it.
_Avoid_: Team config, local config

**User config**:
The user's global `.vale.ini`. `vale ls-dirs` prints its path: by default `~/Library/Application Support/vale/.vale.ini` on macOS and `~/.config/vale/.vale.ini` on Linux.

### What Claude and the user see

**Note**:
What Claude reads after an edit with new alerts, or in place of a refused command's result.
_Avoid_: Feedback, context

**Body file**:
The file a Bash command names with `--body-file`, whose text the command posts, as `gh pr create` does.

**Refused command**:
A Bash command the mod stopped before it ran, because its body file has alerts or the mod can't tell what the file will hold. Sent again with the same file content, it runs.
_Avoid_: Blocked command, denied command

**Row**:
An edit's entry in the transcript, with its alerts drawn under the diff.
_Avoid_: Widget, block
