// What one flagged Edit or Write keeps for its transcript row.
export type ProseReport = {
  // Which Vale config produced the alerts, as the row names it: "bundled
  // rules", or the path of a project's or the user's own .vale.ini.
  configLabel: string
  alerts: ProseAlert[]
}

// One Vale alert on a line Claude added, as the call's transcript row draws it.
export type ProseAlert = {
  // 1-based, in the file as the edit left it.
  line: number
  // The match within `text`: 1-based, inclusive, in characters.
  start: number
  end: number
  // The words Vale matched, whole even when they run onto the next line.
  match: string
  // Vale's rule as Style.Rule, such as Newsroom.EmDashes.
  check: string
  // Vale's message, which quotes the match.
  message: string
  // The rule's Vale level; picks the colour of the underline and the dot.
  severity: 'error' | 'warning' | 'suggestion'
  // The whole line at the time of the edit; a later edit doesn't change it.
  text: string
  // Set when the turn that wrote it ends: gone from the file (by Claude's
  // hand or the user's) or still there. A kept one turns fixed when a later
  // turn's end finds it gone. Unset until the first verdict.
  status?: 'fixed' | 'kept'
}

// Where the prose sits: a document's text, or the comments in code.
export type Kind = 'docs' | 'comments'

// What became of the alerts on prose Claude wrote. A written alert counts as
// fixed or kept at the end of the next turn Claude answers, except when the
// file no longer exists or Vale failed on it then: those count in neither.
export type Counts = { written: number; fixed: number; kept: number }

// One day's writing in one project: a session's own record until a later
// session folds it into the day's, in $.store under stats/<day>/<project>
// (/<session id> while unfolded).
export type DayStats = {
  // The configs that ran, as their labels: where this list changes, a jump in
  // the all-rules rate comes from the rules, not the writing.
  configs: string[]
  // Prose words Claude added: lines of documents outside code blocks, and
  // comment lines in code (counted by their comment marker, so approximate).
  words: Partial<Record<Kind, number>>
  // By Vale rule, such as Newsroom.EmDashes, then by kind.
  rules: Record<string, Partial<Record<Kind, Counts>>>
  // By Vale rule, the configs that raised its alerts, as their labels. Holds
  // no entry for a rule of an earlier day's alerts that only got its verdicts
  // in this record.
  ruleConfigs: Record<string, string[]>
  // Writes and Edits to a file that still had open alerts: the round trips
  // the alerts cost.
  fixEdits: number
  // Up to three matched words or phrases per rule, for the stats view.
  examples: Record<string, string[]>
}

// An alert Claude wrote this session that isn't fixed yet: waiting for its
// turn to end, or kept then and watched for a later fix.
export type OpenAlert = {
  // The tool_use_id of the Write or Edit that wrote it, whose transcript row
  // shows it as fixed or kept once it has a verdict.
  id: string
  // Its position among that row's alerts.
  index: number
  // 'kept' once a turn's end found it still there; the stats count it then
  // and never again, while the row can still turn it fixed.
  status?: 'kept'
  // The file's modification time at that lint, in Unix milliseconds: an
  // unchanged file can't have fixed it, so the next turn's end skips the lint.
  lintedMs?: number
  // The written file's absolute path, as the Write or Edit named it.
  file: string
  // Vale's rule as Style.Rule.
  check: string
  // The words the rule matched; the turn's end looks for them again.
  match: string
  kind: Kind
}

declare module 'claude-code' {
  interface PluginState {
    'prose-lint': {
      // Keyed by the Edit or Write call's tool_use_id.
      reports: StateFamily<ProseReport>
      open: OpenAlert[]
      // Each Bash command the mod refused this session, as the JSON of an
      // array: its text, then the content of each file it names with
      // --body-file, null where there is no file to read.
      refused: string[]
    }
  }
}
