# prose-lint

A Claude Code plugin that runs [Vale](https://vale.sh) over the prose Claude writes: Markdown, text, and comments in code.

- After each Write or Edit, it lints the file and keeps the alerts on the lines Claude added. Claude reads them and rewrites what it got wrong. The transcript shows them under the diff, with each match underlined. When the turn ends, the alerts that got fixed, by Claude or by you, show struck through.
- Before a Bash command with `--body-file <path>` runs, such as `gh pr create` or `gh issue comment`, it lints that file as Markdown. When the file has alerts, or the plugin can't tell what it will hold (a shell variable, standard input, a file the same command writes with `>`), the command doesn't run and Claude reads why. Claude fixes the file, or sends the same command again, which then runs.
- `/prose-lint <file or folder>…` lints whole files. Claude reads the output too, so "fix these" works after it.
- `/prose-lint stats [project]` shows Claude's writing in this session and the last 30 days: alerts per 1,000 words by week, the rules it trips most, each with how often it kept their alerts and the config that raised them, and docs against code comments. The plugin keeps these counts on your machine, in its own store, with no text but a few example matches per rule.
- `/prose-lint coach` turns those stats into changes. It shows this session's line and the five rules Claude writes the most alerts of, each with how often Claude kept them, a few examples and the config that ran it. Claude then proposes up to three changes, such as turning a noisy rule off in its config or adding a line to `CLAUDE.md`, and applies only the ones you pick. It needs 1,000 words of writing in the last 30 days first.

## What it looks like

The same file, written in the terminal and in the Code tab of the Claude Desktop app:

<!-- vale off -->
![A Write row in the Claude Code terminal: the new file's six lines, then "prose-lint · 3 alerts · bundled rules". Line 3 has its em dash underlined in red, with the Dash message boxed under it. Line 6 has "really" and "serves as a" underlined in blue, with the Adverb and CopulaInflation messages boxed under it.](https://raw.githubusercontent.com/andrezzoid/newsroom/main/static/cc_terminal.png)
<!-- vale on -->

![The same file in the Claude Desktop app: the diff of the new file, then the same three alerts on lines 3 and 6, underlined and boxed the same way.](https://raw.githubusercontent.com/andrezzoid/newsroom/main/static/cc_desktop.png)

When the turn ends, the row strikes out what got fixed. Here Claude fixed the dash in a second edit, which raised no alerts of its own:

![The same Write row after a follow-up edit: the header reads "3 alerts · 1 fixed", and the Dash message on line 3 has a green check and a line through it, while line 6 keeps its two open alerts. Below it, the Update row replaces the dash with a comma and shows no prose-lint block.](https://raw.githubusercontent.com/andrezzoid/newsroom/main/static/cc_terminal_fix.png)

## Install

It needs Claude Code v2.1.287 or later, which runs mods, and Vale 3.18 or later on your `PATH` (`brew install vale`). Then, in your shell:

```sh
claude plugin marketplace add andrezzoid/newsroom
claude plugin install prose-lint@newsroom
```

## Which rules run

The plugin uses the first config it finds:

1. A `.vale.ini` in the edited file's folder or a folder above it: the project's own rules. For a `--body-file`, which often sits in a temp folder, the search starts at the session's folder.
2. Your global `.vale.ini`. `vale ls-dirs` prints its path: by default `~/Library/Application Support/vale/.vale.ini` on macOS and `~/.config/vale/.vale.ini` on Linux.
3. The bundled rules in `vale/.vale.ini`: the `Newsroom` style in `vale/styles/Newsroom`, which this repo keeps, so the plugin downloads nothing. Each rule targets one sign in Wikipedia's [Signs of AI writing](https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing) or one line of its author's writing rules, and each alert's message names it before the fix.

<!-- The table quotes what each rule flags, so Vale skips it. -->
<!-- vale off -->

| Rule | Level | Flags |
|---|---|---|
| `EmDashes` | error | An em dash, or an en dash with a space on each side. "1–3" passes. |
| `NeverTag` | error | A ", never X" tag: "keeps the hash, never the account number". |
| `NegativeParallelisms` | warning | "Not just X, but Y", "it's not X, it's Y", "is X, not Y", "no X, no Y". |
| `AIVocabulary` | warning | Wikipedia's AI vocabulary for each model era ("delve", "pivotal", "crucial"), plus "genuine", "meaningful", "actionable" and a few more. |
| `Copulatives` | warning | "Serves as a", "stands as a", "boasts a" in place of "is" or "has". |
| `Adverbs` | warning | Filler adverbs: "really", "just", "very" and 33 more. |
| `BoldLabels` | warning | A label and a colon in place of a sentence: "The tell: …". |
| `Passive` | warning | Passive voice, in documents but not in code comments. |

<!-- vale on -->

`vale/styles/Newsroom/NOTICE` names the package each rule comes from. Words in `vale/styles/config/vocabularies/Newsroom/accept.txt`, such as "leverage", don't raise `AIVocabulary`, `Adverbs`, `Copulatives` or `Passive`. The bundled rules need Vale 3.18 or later: older versions read the `*.test.yml` files beside the rules as rules and fail.

The transcript row and Claude's note name the config that ran. A project's styles are the project's to download: run `vale sync` in the repo if Vale reports them missing.

To keep the bundled rules and add your own, copy `vale/.vale.ini` and its `styles` folder into your repo and edit from there.

## Catch what the plugin can't see

The plugin sees the Write and Edit tools and the `--body-file` flag, so any other file Claude writes through Bash (`cat >`, `sed`) goes unchecked, and so does text a command gets another way, such as `gh pr create --body`, its `-F`, `git commit -m`, or a `--body-file` inside quotes, as in `url="$(gh pr create …)"`. A pre-commit hook with the same `.vale.ini` covers every staged file. Save this as `.git/hooks/pre-commit` and make it executable:

```sh
#!/bin/sh
# Lints the staged files with the repo's .vale.ini; error-level alerts block the commit.
git diff --cached --name-only --diff-filter=ACM -z | xargs -0 sh -c '[ $# -eq 0 ] || exec vale "$@"' vale
```
