import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface, ProcessRunResult, Register, RenderElement, RenderInput } from 'claude-code'

import type { Counts, DayStats, Kind, OpenAlert, ProseAlert, ProseReport } from '../types'

// After each Write or Edit, runs Vale over the file and keeps the alerts on
// the lines Claude added. Claude reads them as context on the tool result, and
// the call's transcript row shows them under the diff. A project's own
// .vale.ini decides the rules when there is one; otherwise vale/.vale.ini
// does. Each edit also feeds the day's stats: words written, alerts written,
// and, when the turn ends, which alerts Claude fixed or kept. Before a Bash
// command with --body-file runs, lints that file, and refuses the command once
// when it has alerts.
// types/index.d.ts declares what the rows and the stats keep.

type Hunk = { oldStart: number; newStart: number; lines: readonly string[] }

// One alert as `vale --output JSON` reports it. Line is 1-based; Span is the
// 1-based, inclusive character range of the match within that line.
type ValeAlert = {
  Check: string
  Line: number
  Span: [number, number]
  Message: string
  Severity: ProseAlert['severity']
  Match: string
}

// What lint() found: the alerts per file, and the config that produced them
// as people read it ("bundled rules", or a .vale.ini path with ~ for home).
// configArgs are the arguments that picked the config: none when Vale found
// the project's or the user's own, else --config with the bundled one.
type Linted = { configLabel: string; configArgs: string[]; byFile: Record<string, ValeAlert[]> }

// Caps the alerts /prose-lint prints, so a folder of old prose stays readable.
const MAX_REPORTED = 200

// The label of the plugin's own rules, which also tells parse() that a failure
// isn't a team's unsynced styles.
const BUNDLED = 'bundled rules'

// What /prose-lint takes, for its hint and its usage line.
const USAGE = '<file or folder>… | stats [project] | coach'

// The report of each flagged Edit or Write, for its transcript row.
const reports = atom({ plugin: 'prose-lint', key: 'reports' } as const, { configLabel: '', alerts: [] })

// The alerts Claude wrote in the current turn, given a verdict when it ends.
const open = atom({ plugin: 'prose-lint', key: 'open' } as const, [] as OpenAlert[])

// Each command the mod refused, with the content its files had then. The same
// pair sent again runs, which is how Claude keeps alerts. Each one stays for
// the session, because parallel calls can refuse several before one comes back,
// and a command that failed for another reason can come back twice. The one
// exception is a file the mod can't read, whose content the pair can't hold:
// its command runs once, then gets refused again.
const refused = atom({ plugin: 'prose-lint', key: 'refused' } as const, [] as string[])

// The window /prose-lint stats reads, in days, today included.
const STATS_DAYS = 30

// How long the store keeps a day's stats: a year of trends, at about a
// kilobyte per day and project, far below the store's 4 MiB limit.
const KEEP_DAYS = 365

// The rules /prose-lint stats lists, by written alerts.
const STATS_RULES = 8

// The rules /prose-lint coach lists, by written alerts.
const COACH_RULES = 5

// The words the coach needs before it proposes anything: the rates are per
// 1,000 words, and below that one alert moves a rule's rate a lot.
const COACH_WORDS = 1000

export const register: Register = on => {
  // A reload fires session.start again, so the command survives one; and the
  // engine awaits this hook, so /prose-lint exists before the first prompt.
  on('session.start', async ($, e, next) => {
    await fold($).catch(() => {})
    await $.command.register({
      name: 'prose-lint',
      description: 'Lint files or folders with Vale, `stats [project]` for your writing stats, or `coach` for changes to make from them',
      argumentHint: USAGE,
    })
    return next(e)
  })

  // Once the main loop's turn has answered, so every fix Claude made in it
  // counts. A subagent's turn ends mid-turn, and an interrupted or failed
  // turn gave Claude no chance to fix: their alerts stay open for the next
  // answered turn.
  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    if (!e.agentId && e.reason === 'answer') await lintOpen($).catch(() => {})
    return ended
  })

  // Lints whole files, where the edit hooks only check the lines an edit
  // added. Each path gets the config an edit in its folder would, so paths
  // from two repos each get their own. Claude reads the output row too, so
  // "fix these" can follow.
  on('command.run', { command: 'prose-lint' }, async ($, e) => {
    const paths = e.args.split(/\s+/).filter(Boolean)
    if (paths.length === 0) return { text: `Usage: /prose-lint ${USAGE}` }
    // `stats` alone, or with a project name (no slash), is the stats view;
    // ./stats lints a folder by that name, and `stats docs/` lints both.
    if (paths[0] === 'stats' && paths.length <= 2 && !paths[1]?.includes('/')) {
      return { text: await statsReport($, paths[1]) }
    }
    // `coach` alone is the coach; ./coach lints a folder by that name.
    if (paths[0] === 'coach' && paths.length === 1) return coachReport($)

    const cwd = await $.session.cwd()
    const results: (Linted | undefined)[] = []
    for (const path of paths) {
      const target = absolute(path, cwd)
      const isDir = (await $.fs.stat(target).catch(() => undefined))?.kind === 'dir'
      results.push(await lint($, [target], isDir ? target : dirname(target)))
    }

    const linted = results.filter(result => result !== undefined)
    if (linted.length === 0) return { text: 'prose-lint: Vale did not run; the toast says why.' }
    const failed = linted.length < results.length ? '\n\n(Vale failed on some paths; the toast says why.)' : ''
    return { text: report(linted, cwd) + failed }
  })

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const ran = await next(e)
    return ran.deny !== undefined || ran.isError || ran.result.staged ? ran : withAlerts($, ran, e.tool_use_id, ran.result)
  })

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const ran = await next(e)
    return ran.deny !== undefined || ran.isError || ran.result.staged ? ran : withAlerts($, ran, e.tool_use_id, ran.result)
  })

  // A command such as `gh pr create` posts the file that --body-file names,
  // where a fix costs another edit in public, so the lint comes before the
  // command. A failure here never blocks Claude's command.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const refusal = await refuse($, e.command).catch(() => undefined)
    return refusal === undefined ? next(e) : { deny: refusal }
  })

  // Each surface draws an Edit's or Write's diff in a different place: the
  // terminal as a ToolResult block under the call's row, the desktop app
  // inside the ToolUse row, with no ToolResult. The docs say neither; both
  // come from trying it. Each hook adds the alerts under the diff where its
  // surface draws it.
  on('ui.render', { component: 'ToolResult' }, ($, e, next) =>
    e.surface === 'terminal' ? annotate($, e, () => next(e)) : next(e),
  )
  on('ui.render', { component: 'ToolUse' }, ($, e, next) =>
    e.surface === 'terminal' ? next(e) : annotate($, e, () => next(e)),
  )
}

// Claude Code's own drawing (`engine`), then each flagged line of the call
// with its matches underlined and the messages boxed under it. The engine's
// drawing alone when the call has no alerts.
const annotate = async (
  $: EngineInterface,
  e: RenderInput<'ToolUse'> | RenderInput<'ToolResult'>,
  engine: () => Promise<RenderElement>,
): Promise<RenderElement> => {
  const isRunning = 'isRunning' in e.props && e.props.isRunning
  if ((e.props.tool !== 'Edit' && e.props.tool !== 'Write') || isRunning || e.props.isErrored) return engine()

  const { configLabel, alerts: list } = await read($, memberOf(reports, e))
  if (list.length === 0) return engine()

  const { Box, Text } = $.ui.resolve(e)
  const lines = [...new Set(list.map(a => a.line))].sort((a, b) => a - b)
  const gutter = String(lines.at(-1)).length
  // Where a line's text starts, past the "12 │ " gutter; its box aligns to it.
  const textColumn = gutter + 3
  const fixed = list.filter(a => a.status === 'fixed').length

  // Indented to line up with the text of Claude Code's own result block. A
  // fixed alert stays in view, struck through, so the row tells the whole
  // story of the edit: what the lint found, and what got fixed.
  return (
    <Box flexDirection="column">
      {await engine()}
      <Box flexDirection="column" marginTop={1} marginLeft={5}>
        <Text>
          <Text bold>prose-lint</Text>
          <Text dimColor>
            {' '}
            · {plural(list.length, 'alert')}
            {fixed > 0 ? ` · ${fixed === list.length ? 'all' : fixed} fixed` : ''} · {configLabel}
          </Text>
        </Text>
        {lines.map(line => {
          const onLine = list.filter(a => a.line === line).sort((a, b) => a.start - b.start)
          return (
            <Box flexDirection="column" marginTop={1}>
              <Text>
                <Text dimColor>{String(line).padStart(gutter)} │ </Text>
                {runs(onLine[0]?.text ?? '', onLine).map(run =>
                  !run.severity ? (
                    run.text
                  ) : run.isFixed ? (
                    <Text strikethrough dimColor>
                      {run.text}
                    </Text>
                  ) : (
                    <Text underline color={COLOR[run.severity]}>
                      {run.text}
                    </Text>
                  ),
                )}
              </Text>
              <Box
                flexDirection="column"
                borderStyle="round"
                borderColor="gray"
                borderDimColor
                marginLeft={textColumn}
                paddingX={1}
              >
                {onLine.map(a =>
                  a.status === 'fixed' ? (
                    <Text dimColor>
                      <Text color="green">✓ </Text>
                      <Text strikethrough>{a.message}</Text> {a.check}
                    </Text>
                  ) : (
                    <Text>
                      <Text color={COLOR[a.severity]}>● </Text>
                      {a.message} <Text dimColor>{a.check}</Text>
                    </Text>
                  ),
                )}
              </Box>
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}

const RANK = { suggestion: 1, warning: 2, error: 3 } as const
const COLOR = { suggestion: 'blue', warning: 'yellow', error: 'red' } as const

type Run = { text: string; severity?: ProseAlert['severity']; isFixed?: boolean }

// Splits a line into runs of plain and flagged characters. Where alerts
// overlap, an unfixed one wins over a fixed one, then the most severe one
// colours the run; a run only fixed alerts cover draws as fixed.
const runs = (text: string, onLine: ProseAlert[]): Run[] => {
  const out: Run[] = []
  Array.from(text).forEach((char, i) => {
    const covering = onLine
      .filter(a => i + 1 >= a.start && i + 1 <= a.end)
      .sort((a, b) => Number(a.status === 'fixed') - Number(b.status === 'fixed') || RANK[b.severity] - RANK[a.severity])
    const severity = covering[0]?.severity
    const isFixed = covering[0]?.status === 'fixed'
    const last = out.at(-1)
    if (last && last.severity === severity && last.isFixed === isFixed) last.text += char
    else out.push({ text: char, severity, isFixed })
  })
  return out
}

// Lints the written file and hands Claude the alerts on the lines the write
// added, so it fixes its own prose and leaves the prose that was already there
// alone. With no original to diff against (a new file, or an old one too large
// for Claude Code to keep), every line counts. An edit that adds no line adds
// no alerts or words, so it lints nothing, but it still counts a fix edit when
// it deleted an open alert's words; an empty diff (nothing changed, or the diff
// timed out) is one such edit. Also keeps the alerts under the call's id for
// its transcript row. Returns `ran` unchanged when no alert lands.
const withAlerts = async <R extends { context?: readonly string[] }>(
  $: EngineInterface,
  ran: R,
  id: string,
  written: {
    filePath: string
    originalFile: string | null
    structuredPatch: readonly Hunk[]
    // A Write's; an Edit names none.
    type?: 'create' | 'update'
  },
): Promise<R> => {
  const { filePath: path, originalFile, structuredPatch } = written
  const lines = originalFile === null ? undefined : addedLines(structuredPatch)
  const removed = structuredPatch.flatMap(hunk => hunk.lines.filter(l => l.startsWith('-')).map(l => l.slice(1)))
  if (lines?.size === 0) {
    // Stats must never fail Claude's edit, so this drops a failure there.
    await countFixEdit($, path, removed).catch(() => {})
    return ran
  }

  const linted = await lint($, [path], dirname(path))
  if (!linted) return ran
  const found = await newAlerts(
    $,
    (Object.values(linted.byFile)[0] ?? []).filter(a => lines === undefined || lines.has(a.Line)),
    written,
    linted.configArgs,
  )

  const text = (await $.fs.read(path).catch(() => '')).split(/\r?\n/)
  // An old file too large to diff would count all its words and the alerts it
  // already had as Claude's; only a new one can count whole.
  if (lines !== undefined || written.type === 'create') {
    const added = lines === undefined ? text : [...lines].map(line => text[line - 1] ?? '')
    // Stats must never cost Claude its alerts, so this drops a failure there.
    await recordEdit($, id, path, linted.configLabel, { added, removed }, found).catch(() => {})
  }
  if (found.length === 0) return ran

  const kept: ProseReport = {
    configLabel: linted.configLabel,
    alerts: found.map(a => ({
      line: a.Line,
      start: a.Span[0],
      end: a.Span[1],
      match: a.Match,
      check: a.Check,
      message: a.Message,
      severity: a.Severity,
      text: text[a.Line - 1] ?? '',
    })),
  }
  await update($, memberOf(reports, { requestId: id }), () => kept)

  $.ui.toast(`prose-lint: ${plural(found.length, 'alert')} in ${basename(path)}`)
  return { ...ran, context: [...(ran.context ?? []), describe(found, linted.configLabel)] }
}

// What Claude reads in place of a Bash command's result when the mod refuses
// it, or undefined to let it run: a command with no --body-file, one refused
// before with the same file content, or one whose files have no alerts. A file
// the mod can't lint before the command runs refuses it too, or prose would
// go out unlinted with nobody told.
const refuse = async ($: EngineInterface, command: string): Promise<string | undefined> => {
  const named = bodyFiles(command)
  if (named.length === 0) return undefined
  const cwd = await $.session.cwd()
  const files = await Promise.all(
    named.map(async file => ({ ...file, text: await readFile($, absolute(file.path, cwd)) })),
  )
  const key = JSON.stringify([command, ...files.map(file => file.text)])
  if ((await read($, refused)).includes(key)) {
    // Nothing shows whether a file the mod can't read changed since, so its
    // refusal covers this resend only.
    if (files.some(file => file.text === undefined)) await update($, refused, list => list.filter(other => other !== key))
    return undefined
  }

  const reasons: string[] = []
  for (const { path, isRewritten, text } of files) {
    // A missing file lints as empty text, which finds nothing but tells
    // whether Vale runs: where it doesn't, the mod refuses no command.
    const linted = await lint($, { markdown: text ?? '' }, cwd)
    if (!linted) return undefined
    const found = Object.values(linted.byFile)[0] ?? []
    if (text === undefined || isRewritten) {
      reasons.push(
        `prose-lint can't tell what --body-file ${path} will post. Write the file in an earlier command, then pass its ` +
          'literal absolute path. Sent again, the same command posts it unlinted.',
      )
    } else if (found.length > 0) {
      reasons.push(
        `Fix ${path}, then send the command again. To keep alerts other than the must-fix ones, send it with the file ` +
          `as it is.\n${describe(found, linted.configLabel)}`,
      )
    }
  }
  if (reasons.length === 0) return undefined

  await update($, refused, list => [...list, key])
  return ['This command did not run.', ...reasons].join('\n')
}

// A heredoc, from its << to the line that ends it. $3 is the rest of the line
// that opens it, which is still part of the command.
const HEREDOC = /<<-?[ \t]*\\?(['"]?)([\w-]+)\1([^\n]*)\n(?:[^]*?\n)??[ \t]*\2(?=\n|$)/g

// A comment, a redirect into a file, or one word as the shell splits them, with
// its quotes on.
const WORD = /#[^\n]*|>>?|(?:'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]|[^\s'"`\\;&|<>()])+/g

const FLAG = '--body-file'

type BodyFile = {
  // As the command gives it, without quotes: a variable stays unexpanded, so
  // it names no file.
  path: string
  // The command writes the file before it posts it, as in `cat > body.md` then
  // `gh pr create --body-file body.md`, so what the file holds now is not what
  // gets posted.
  isRewritten: boolean
}

// The files a Bash command gives --body-file. It reads only this flag, and
// only enough shell to tell the flag from text that mentions it, in quotes,
// comments and heredocs. So it misses a flag inside a quoted substitution,
// url="$(gh pr create …)", and a write other than a redirect. Reading the prose
// out of every git and gh flag took 335 lines (PR #22).
const bodyFiles = (command: string): BodyFile[] => {
  // HEREDOC scans to the command's end for each << that opens no heredoc, such
  // as a bit shift, so a command without the flag must not get that far.
  if (!command.includes(FLAG)) return []
  const words = command.replace(HEREDOC, '$3').replace(/\\\n/g, '').match(WORD) ?? []
  return words.flatMap((word, index) => {
    const isValue = words[index - 1] === FLAG
    if (!isValue && !word.startsWith(`${FLAG}=`)) return []
    const path = unquote(isValue ? word : word.slice(FLAG.length + 1))
    // By its name alone, since a command can spell the folder another way: cd
    // first, or a variable.
    const isRewritten = words
      .slice(0, index)
      .some((other, at) => /^>>?$/.test(words[at - 1] ?? '') && basename(unquote(other)) === basename(path))
    return [{ path, isRewritten }]
  })
}

const unquote = (word: string): string => word.replace(/\\([^])|['"]/g, '$1')

// Every alert Vale reports for the input, keyed by file: paths of files or
// folders, or the text of a Markdown document. Vale omits files without
// alerts. Vale itself picks the config, from `dir`:
// a .vale.ini there or in a folder above, else the user's global one, the
// same search a team's own `vale` runs make. Only when it finds neither do
// the bundled rules run. A project config wins because it states the team's
// goals for the prose in their repo, and their git hook or CI can run the same
// file over what this mod never sees, such as files Claude writes through Bash.
// Never throws: a failure (Vale missing, a project config with unsynced
// styles) shows a toast and returns undefined, so a lint problem never fails
// Claude's edit.
const lint = async (
  $: EngineInterface,
  input: string[] | { markdown: string },
  dir: string,
): Promise<Linted | undefined> => {
  const [args, stdin] = Array.isArray(input) ? [input] : [['--ext=.md'], input.markdown]
  const root = pluginRoot($)
  const bundled = bundledConfig($)

  // Vale would find the bundled config above the plugin's own files and label
  // it as a project's.
  const isOwnFile = dir === root || dir.startsWith(`${root}/`)
  if (!isOwnFile) {
    const run = await vale($, ['--output', 'JSON', ...args], dir, stdin)
    if (!run) return undefined
    if (!isNoConfig(run)) return parse($, run, await labelFor($, dir), [])
  }

  const run = await vale($, ['--config', bundled, '--output', 'JSON', ...args], dir, stdin)
  return run && parse($, run, BUNDLED, ['--config', bundled])
}

// The docs say `root` is the folder holding plugin.json, which could mean
// .claude-plugin/ itself; the plugin's files sit beside .claude-plugin/ either way.
const pluginRoot = ($: EngineInterface): string => $.plugin.root.replace(/\/\.claude-plugin\/?$/, '')

const bundledConfig = ($: EngineInterface): string => `${pluginRoot($)}/vale/.vale.ini`

// The alerts in `text`, linted as the file at `path` from `dir` with the
// config arguments an earlier lint() settled on, so no config search or label
// runs again. Vale matches a config's sections against the path string as it
// is given, so `path` and `dir` must be the ones that lint got for the same
// sections to apply. Undefined, with no toast, when Vale fails: the caller
// treats that as "no alerts known".
const lintText = async (
  $: EngineInterface,
  text: string,
  path: string,
  dir: string,
  configArgs: string[],
): Promise<ValeAlert[] | undefined> => {
  const run = await $.process
    .run(['vale', ...configArgs, `--path=${path}`, '--output', 'JSON'], { cwd: dir, timeoutMs: 60_000, stdin: text })
    .catch(() => undefined)
  if (!run || run.exitCode > 1) return undefined
  try {
    return Object.values(JSON.parse(run.stdout) as Record<string, ValeAlert[]>)[0] ?? []
  } catch {
    return undefined
  }
}

// Runs vale from `dir`, with `stdin` piped in; undefined, after a toast, when
// it can't start. Vale lints one file in well under a second; the timeout only
// guards against a hang holding Claude's call, and leaves room for a folder.
const vale = ($: EngineInterface, args: string[], dir: string, stdin?: string): Promise<ProcessRunResult | undefined> =>
  $.process.run(['vale', ...args], { cwd: dir, timeoutMs: 60_000, stdin }).catch(err => {
    $.ui.toast(`prose-lint: vale did not run (${String(err).slice(0, 120)}). Is it installed? (brew install vale)`)
    return undefined
  })

// True when Vale found no .vale.ini at all, the one failure that means "use
// the bundled rules" rather than "this config is broken".
const isNoConfig = (run: ProcessRunResult): boolean =>
  run.exitCode === 2 && run.stderr.includes('"no config file found"')

// Vale's report, or undefined after a toast when Vale failed. Vale exits 1
// when it finds an error-level alert and 2 when it fails; with --output JSON
// it reports the failure as JSON on stderr, with the message under Text.
const parse = (
  $: EngineInterface,
  run: ProcessRunResult,
  configLabel: string,
  configArgs: string[],
): Linted | undefined => {
  if (run.exitCode > 1) {
    let reason = (run.stderr || run.stdout).trim()
    try {
      reason = (JSON.parse(run.stderr) as { Text?: string }).Text ?? reason
    } catch {}
    const hint = configLabel === BUNDLED ? '' : ` (${configLabel}: does it need \`vale sync\`?)`
    $.ui.toast(`prose-lint: vale failed: ${reason.slice(0, 160)}${hint}`)
    return undefined
  }

  try {
    return { configLabel, configArgs, byFile: JSON.parse(run.stdout) as Record<string, ValeAlert[]> }
  } catch {
    $.ui.toast(`prose-lint: could not read vale's report${run.isStdoutTruncated ? ' (too long)' : ''}`)
    return undefined
  }
}

// The config Vale used for `dir`, as people read it. For display only: it
// looks for the file names Vale looks for, nearest folder first, but Vale's
// own search decided the run.
const labelFor = async ($: EngineInterface, dir: string): Promise<string> => {
  for (let folder = dir; ; folder = dirname(folder)) {
    for (const name of ['.vale.ini', '_vale.ini']) {
      const path = `${folder}/${name}`.replace(/^\/\//, '/')
      if (await $.fs.stat(path).then(() => true, () => false)) return shorten($, path)
    }
    if (dirname(folder) === folder) return 'your global .vale.ini'
  }
}

// A config path as the row shows it, with the home folder as ~.
const shorten = async ($: EngineInterface, path: string): Promise<string> => {
  const home = await $.env.get('HOME')
  return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

// The new alerts of an edit, without its existing ones: a diff shows a
// reworded line as removed and added whole, so the alerts it already had land
// on an added line too. Vale lints the whole pre-edit file, so code blocks and
// comment delimiters read as they did, and each alert on a
// removed line cancels one of the same alert on an added line of the same
// hunk. A line that goes from one filler word to two still reports the new
// one, and a word removed in one section never hides the same word added in
// another.
// When that lint fails, nothing cancels: better a repeated alert than a hidden
// one.
const newAlerts = async (
  $: EngineInterface,
  found: ValeAlert[],
  written: { filePath: string; originalFile: string | null; structuredPatch: readonly Hunk[] },
  configArgs: string[],
): Promise<ValeAlert[]> => {
  if (found.length === 0 || written.originalFile === null) return found
  const before = await lintText($, written.originalFile, written.filePath, dirname(written.filePath), configArgs)
  if (!before) return found

  // Which hunk each removed line (old numbering) and added line (new) is in.
  const removedIn = new Map<number, number>()
  const addedIn = new Map<number, number>()
  written.structuredPatch.forEach((hunk, index) => {
    let oldLine = hunk.oldStart
    let newLine = hunk.newStart
    for (const line of hunk.lines) {
      if (line.startsWith('-')) removedIn.set(oldLine++, index)
      else if (line.startsWith('+')) addedIn.set(newLine++, index)
      else if (line.startsWith(' ')) {
        oldLine++
        newLine++
      }
    }
  })

  const existing = new Map<string, number>()
  for (const alert of before) {
    const hunk = removedIn.get(alert.Line)
    if (hunk === undefined) continue
    const key = `${hunk}\n${alertKey(alert.Check, alert.Match)}`
    existing.set(key, (existing.get(key) ?? 0) + 1)
  }
  return found.filter(alert => {
    const key = `${addedIn.get(alert.Line)}\n${alertKey(alert.Check, alert.Match)}`
    const left = existing.get(key) ?? 0
    if (left === 0) return true
    existing.set(key, left - 1)
    return false
  })
}

// What makes two alerts, in two versions of a file, the same alert: the rule
// and the words it matched, ignoring case and spacing, since a reworded
// sentence can capitalize its first word ("it's" becomes "It's") or wrap
// differently. Every comparison between versions keys on this.
const alertKey = (check: string, match: string): string => `${check}\n${sameWords(match)}`

const sameWords = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim()

// The 1-based line numbers, in the new file, of the lines a patch added.
const addedLines = (patch: readonly Hunk[]): Set<number> => {
  const added = new Set<number>()
  for (const hunk of patch) {
    let line = hunk.newStart
    for (const text of hunk.lines) {
      if (text.startsWith('+')) added.add(line++)
      else if (text.startsWith(' ')) line++
    }
  }
  return added
}

// Adds one Write or Edit to today's stats: the prose words it added, every
// alert on them, and a fix edit when it removed words an open alert matched
// in that file. Opens every alert for the turn's end to give a verdict.
// Files whose kind it can't tell don't count.
const recordEdit = async (
  $: EngineInterface,
  id: string,
  path: string,
  configLabel: string,
  change: { added: string[]; removed: string[] },
  found: ValeAlert[],
): Promise<void> => {
  const kind = kindOf(path)
  if (!kind) return

  const isFixEdit = await removesOpen($, path, change.removed)
  await updateStats($, stats => {
    if (!stats.configs.includes(configLabel)) stats.configs.push(configLabel)
    stats.words[kind] = (stats.words[kind] ?? 0) + countWords(change.added, path)
    if (isFixEdit) stats.fixEdits++
    for (const a of found) {
      countsOf(stats, a.Check, kind).written++
      const ruleConfigs = (stats.ruleConfigs[a.Check] ??= [])
      if (!ruleConfigs.includes(configLabel)) ruleConfigs.push(configLabel)
      const examples = (stats.examples[a.Check] ??= [])
      if (examples.length < 3 && !examples.includes(a.Match)) examples.push(a.Match)
    }
  })
  const opened: OpenAlert[] = found.map((a, index) => ({ id, index, file: path, check: a.Check, match: a.Match, kind }))
  if (opened.length > 0) await update($, open, list => [...list, ...opened])
}

// Adds a fix edit to today's stats for an edit that added no line, when it
// removed an open alert's words. No config linted it, so `configs` stays as is.
const countFixEdit = async ($: EngineInterface, path: string, removed: string[]): Promise<void> => {
  if (await removesOpen($, path, removed)) {
    await updateStats($, stats => {
      stats.fixEdits++
    })
  }
}

// True when the removed lines of `path` hold the words of an alert still open
// in that file. Removing no words fixes nothing, even an alert that matched
// only spaces.
const removesOpen = async ($: EngineInterface, path: string, removed: string[]): Promise<boolean> => {
  const removedWords = sameWords(removed.join(' '))
  if (removedWords === '') return false
  return (await read($, open)).some(alert => alert.file === path && removedWords.includes(sameWords(alert.match)))
}

// Lints each file with open alerts again and counts how often each alert
// (rule and words) still shows up there: open alerts of that rule and words
// take those as kept, in the order Claude wrote them, and the rest count as
// fixed. Matching by rule and words, not line, survives the line shifts edits
// cause; the cost is that a match the file already had before counts a new
// one as kept too.
//
// An alert counts in the stats once, at its first verdict. A kept one stays
// open, so a later fix still strikes it out on its row; its file's
// modification time skips the lint while the file hasn't changed. Alerts in a
// file that no longer exists, or that Vale failed on, wait deferred for the
// next turn.
const lintOpen = async ($: EngineInterface): Promise<void> => {
  // Taken and cleared in one step, so an edit that lands meanwhile opens its
  // alerts for the next turn rather than losing them to this one.
  let opened: OpenAlert[] = []
  await update($, open, list => ((opened = list), []))
  // Alerts stored by an older version of the module carry no row to update.
  opened = opened.filter(alert => alert.id !== undefined)
  if (opened.length === 0) return

  const verdicts = new Map<OpenAlert, { status: 'fixed' | 'kept'; lintedMs: number }>()
  const deferred: OpenAlert[] = []
  await Promise.all(
    [...new Set(opened.map(alert => alert.file))].map(async file => {
      const ofFile = opened.filter(alert => alert.file === file)
      const mtimeMs = await $.fs.stat(file).then(stat => stat.mtimeMs, () => undefined)
      if (mtimeMs !== undefined && ofFile.every(alert => alert.status === 'kept' && alert.lintedMs === mtimeMs)) {
        deferred.push(...ofFile)
        return
      }
      const linted = mtimeMs === undefined ? undefined : await lint($, [file], dirname(file))
      if (!linted || mtimeMs === undefined) {
        deferred.push(...ofFile)
        return
      }
      const left = new Map<string, number>()
      for (const a of Object.values(linted.byFile)[0] ?? []) {
        left.set(alertKey(a.Check, a.Match), (left.get(alertKey(a.Check, a.Match)) ?? 0) + 1)
      }
      for (const alert of ofFile) {
        const key = alertKey(alert.check, alert.match)
        const count = left.get(key) ?? 0
        left.set(key, count - 1)
        verdicts.set(alert, { status: count > 0 ? 'kept' : 'fixed', lintedMs: mtimeMs })
      }
    }),
  )

  const firstVerdicts = [...verdicts].filter(([alert]) => alert.status === undefined)
  if (firstVerdicts.length > 0) {
    await updateStats($, stats => {
      for (const [alert, { status }] of firstVerdicts) countsOf(stats, alert.check, alert.kind)[status]++
    })
  }

  const stillKept = [...verdicts]
    .filter(([, verdict]) => verdict.status === 'kept')
    .map(([alert, verdict]): OpenAlert => ({ ...alert, status: 'kept', lintedMs: verdict.lintedMs }))
  if (stillKept.length > 0 || deferred.length > 0) await update($, open, list => [...deferred, ...stillKept, ...list])

  // Each row whose alerts got a new verdict: a first one, or kept turned fixed.
  const changed = [...verdicts].filter(([alert, verdict]) => alert.status !== verdict.status)
  for (const id of new Set(changed.map(([alert]) => alert.id))) {
    const byIndex = new Map(changed.filter(([alert]) => alert.id === id).map(([alert, verdict]) => [alert.index, verdict.status]))
    await update($, memberOf(reports, { requestId: id }), report => ({
      ...report,
      alerts: report.alerts.map((alert, index) => {
        const status = byIndex.get(index)
        return status ? { ...alert, status } : alert
      }),
    }))
  }
}

// The day record stored under `key`, or an empty one. A record stored before
// rules kept their own configs can't say which one raised a rule, so each of
// its rules gets every config of the record.
const readStats = async ($: EngineInterface, key: string): Promise<DayStats> => {
  const stored = (await $.store.get(key)) as DayStats | Omit<DayStats, 'ruleConfigs'> | undefined
  if (!stored) return emptyStats()
  if ('ruleConfigs' in stored) return stored
  // Copied for each rule, because each list grows on its own from here.
  const ruleConfigs = Object.fromEntries(Object.keys(stored.rules).map(check => [check, [...stored.configs]]))
  return { ...stored, ruleConfigs }
}

// Today's stats for this project, under a key of this session's own, so two
// open sessions never overwrite each other. Updates run one at a time, since
// parallel edits in one session would otherwise lose each other's counts.
let statsQueue: Promise<void> = Promise.resolve()

const updateStats = ($: EngineInterface, change: (stats: DayStats) => void): Promise<void> => {
  const run = statsQueue.then(async () => {
    const key = `stats/${day(await $.clock.now())}/${basename(await $.session.root())}/${await $.session.id()}`
    const stats = await readStats($, key)
    change(stats)
    await $.store.set(key, stats)
  })
  // One failed update must not stop the ones queued after it.
  statsQueue = run.catch(() => {})
  return run
}

// Folds each session's record from an earlier day into that day's record for
// its project, so the store grows by the day, not by the session, and drops
// days older than KEEP_DAYS, so it stops growing. Two sessions starting at
// the same moment could fold one record twice; rare enough to accept.
const fold = async ($: EngineInterface): Promise<void> => {
  const now = await $.clock.now()
  const today = day(now)
  const oldest = day(now - (KEEP_DAYS - 1) * DAY_MS)
  for (const key of await $.store.keys()) {
    const [prefix, date, project, session] = key.split('/')
    if (prefix !== 'stats' || !date) continue
    if (date < oldest) {
      await $.store.delete(key)
      continue
    }
    if (!session || date >= today) continue

    const target = `stats/${date}/${project}`
    await $.store.set(target, merge(await readStats($, target), await readStats($, key)))
    await $.store.delete(key)
  }
}

// /prose-lint stats: the last STATS_DAYS days, for every project or one: the
// rate across all rules by week, the rules Claude trips most, and docs
// against comments, led by this session's line when the session wrote within
// the view. A rule's kept rate is a hint about the rule more than the
// writing: a high one points at noise worth tuning in the config.
const statsReport = async ($: EngineInterface, project?: string): Promise<string> => {
  const scope = project ?? 'all projects'
  const { total, current, weeks } = await gather($, project)

  const words = wordsOf(total)
  if (words === 0) return `prose-lint: no stats for ${scope} in the last ${STATS_DAYS} days yet.`

  const sessionLine = wordsOf(current) > 0 ? [sessionSummary(current), ''] : []

  return [
    ...sessionLine,
    `**prose-lint stats** · last ${STATS_DAYS} days · ${scope}`,
    '',
    `${thousands(words)} words · ${per1000(writtenOf(total), words)} alerts and ` +
      `${per1000(total.fixEdits, words)} fix edits per 1,000 words · rules: ${total.configs.join(', ')}`,
    '',
    '| Week of | Words | Alerts per 1,000 |',
    '| - | - | - |',
    ...[...weeks]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([week, stats]) => `| ${week} | ${thousands(wordsOf(stats))} | ${per1000(writtenOf(stats), wordsOf(stats))} |`),
    '',
    ...ruleTable(total, STATS_RULES),
    '',
    '| Where | Words | Alerts per 1,000 |',
    '| - | - | - |',
    ...(['docs', 'comments'] as const).map(kind => {
      const written = sumCounts(Object.values(total.rules).map(byKind => byKind[kind])).written
      return `| ${kind} | ${thousands(total.words[kind] ?? 0)} | ${per1000(written, total.words[kind] ?? 0)} |`
    }),
  ].join('\n')
}

// /prose-lint coach: this session's line and the rules Claude writes most, for
// the user; for Claude alone, how to turn them into proposals.
const coachReport = async ($: EngineInterface): Promise<{ text: string; context?: string[] }> => {
  const { total, current } = await gather($)
  const words = wordsOf(total)
  if (words < COACH_WORDS) {
    return {
      text:
        `prose-lint: not enough writing yet to coach from: ${thousands(words)} words in the last ${STATS_DAYS} days, ` +
        `and the coach needs ${thousands(COACH_WORDS)}.`,
    }
  }
  // A command's context waits for the user's next prompt, and a command.run
  // hook can't submit one (it would wait on the turn the hook holds). A local
  // command ends no turn either, so a timer submits it once the hook returns,
  // and Claude answers the table without the user asking.
  $.clock.after(0, () => void $.prompt.submit({ text: 'Propose changes from the /prose-lint coach table.' }).catch(() => {}))
  return {
    context: [coaching(bundledConfig($))],
    text: [
      sessionSummary(current),
      '',
      `**prose-lint coach** · last ${STATS_DAYS} days · all projects · ${thousands(words)} words`,
      '',
      ...ruleTable(total, COACH_RULES),
    ].join('\n'),
  }
}

// What Claude reads after /prose-lint coach. The evidence decides the kind of
// change: a rule Claude keeps is noise in the config, a rule Claude writes and
// fixes is a habit for its instructions. `bundled` is the plugin's own config,
// which an update overwrites.
const coaching = (bundled: string): string =>
  [
    `The user ran /prose-lint coach. Its table lists the rules you wrote the most alerts of in the last ${STATS_DAYS} days, ` +
      'across projects. Propose up to three changes the table supports, each with its evidence: the rule, its written ' +
      'count, its kept rate and the examples. Each change is one of these:',
    '- A high kept rate means the rule is noise: turn it off or down in the config that ran it.',
    "- Many written alerts with a low kept rate mean a habit: add a line to your instructions (CLAUDE.md) that stops it.",
    "- Examples that are the project's own terms: add them to the vocabulary of the config that ran the rule.",
    'Find CLAUDE.md and the config files yourself. ' +
      `"${BUNDLED}" is the plugin's own config, ${bundled}, which a plugin update overwrites, so a change to it ` +
      "starts by copying it and its styles folder to Vale's global config folder: `vale ls-dirs` names it. " +
      'Tell the user what the copy costs: it then runs in every project without its own config, and later ' +
      "updates to the plugin's rules stop reaching them. " +
      "A project's .vale.ini belongs to its team: say so when you propose a change to one.",
    'Number the proposals and ask the user which to apply. Apply only the changes the user picks, and change no file ' +
      'before they pick.',
  ].join('\n')

// The table stats and the coach share, of the `count` rules Claude wrote the
// most alerts of.
const ruleTable = (stats: DayStats, count: number): string[] => [
  '| Rule | Written | Kept | Examples | Config |',
  '| - | - | - | - | - |',
  ...topRules(stats, count).map(rule => `| ${ruleCells(rule, stats).map(cell).join(' | ')} |`),
]

// Text as one Markdown table cell that reads as the text: a pipe would end the
// cell, so it's escaped, and so is each backslash right before it, which would
// otherwise escape the escape. Other backslashes stay as written, as Claude
// reads the coach's table raw. A line break would end the row, so it folds,
// with the spaces around it, into one space.
const cell = (text: string): string =>
  text.replace(/(\\*)\|/g, '$1$1\\|').replace(/\s*[\r\n]\s*/g, ' ')

// A rule's row in that table: the rule, its written alerts, its kept rate (the
// share of its alerts with a verdict that Claude kept), its example matches and
// the configs that raised it.
const ruleCells = (rule: { check: string } & Counts, stats: DayStats): string[] => {
  const judged = rule.kept + rule.fixed
  return [
    rule.check,
    String(rule.written),
    judged > 0 ? `${Math.round((100 * rule.kept) / judged)}%` : '–',
    (stats.examples[rule.check] ?? []).map(match => `"${match}"`).join(', '),
    (stats.ruleConfigs[rule.check] ?? []).join(', '),
  ]
}

// The `count` rules Claude wrote the most alerts of, with their counts summed
// across kinds.
const topRules = (stats: DayStats, count: number): ({ check: string } & Counts)[] =>
  Object.entries(stats.rules)
    .map(([check, byKind]) => ({ check, ...sumCounts(Object.values(byKind)) }))
    .sort((a, b) => b.written - a.written)
    .slice(0, count)

// The stats of the last STATS_DAYS days, for every project or one: summed,
// by week, and this session's own records, which a project's view counts
// only when the session wrote in that project.
const gather = async ($: EngineInterface, project?: string) => {
  const since = day((await $.clock.now()) - (STATS_DAYS - 1) * DAY_MS)
  const sessionId = await $.session.id()
  const total = emptyStats()
  const current = emptyStats()
  const weeks = new Map<string, DayStats>()
  for (const key of await $.store.keys()) {
    const [prefix, date, from, session] = key.split('/')
    if (prefix !== 'stats' || !date || !from || (project && from !== project)) continue
    if (date < since && session !== sessionId) continue
    const stats = await readStats($, key)
    if (session === sessionId) merge(current, stats)
    if (date < since) continue
    merge(total, stats)
    const week = weekOf(date)
    if (!weeks.has(week)) weeks.set(week, emptyStats())
    merge(weeks.get(week) as DayStats, stats)
  }
  return { total, current, weeks }
}

// This session's line: its words, its rates per 1,000 words, and its alerts'
// verdicts.
const sessionSummary = (current: DayStats): string => {
  const words = wordsOf(current)
  if (words === 0) return '**This session** · no prose written yet'
  const session = sumCounts(Object.values(current.rules).flatMap(byKind => Object.values(byKind)))
  return (
    `**This session** · ${thousands(words)} words · ${per1000(session.written, words)} alerts and ` +
    `${per1000(current.fixEdits, words)} fix edits per 1,000 words · ` +
    `${session.written} written, ${session.fixed} fixed, ${session.kept} kept`
  )
}

const DAY_MS = 86_400_000

// The Monday that starts the week of a YYYY-MM-DD day.
const weekOf = (date: string): string => {
  const [year, month, dayOfMonth] = date.split('-').map(Number)
  const at = new Date(year ?? 0, (month ?? 1) - 1, dayOfMonth ?? 1)
  at.setDate(at.getDate() - ((at.getDay() + 6) % 7))
  return day(at.getTime())
}

const sumCounts = (all: (Counts | undefined)[]): Counts =>
  all.reduce<Counts>(
    (sum, c) => ({ written: sum.written + (c?.written ?? 0), fixed: sum.fixed + (c?.fixed ?? 0), kept: sum.kept + (c?.kept ?? 0) }),
    { written: 0, fixed: 0, kept: 0 },
  )

const wordsOf = (stats: DayStats): number => Object.values(stats.words).reduce((sum, n) => sum + n, 0)
const writtenOf = (stats: DayStats): number =>
  sumCounts(Object.values(stats.rules).flatMap(byKind => Object.values(byKind))).written
const per1000 = (count: number, words: number): string => (words > 0 ? ((1000 * count) / words).toFixed(1) : '–')
// 1234567 as "1,234,567" whatever the machine's locale, unlike toLocaleString.
const thousands = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
// 1 as "1 alert", 3 as "3 alerts".
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

const emptyStats = (): DayStats => ({ configs: [], words: {}, rules: {}, ruleConfigs: {}, fixEdits: 0, examples: {} })

const countsOf = (stats: DayStats, check: string, kind: Kind): Counts =>
  ((stats.rules[check] ??= {})[kind] ??= { written: 0, fixed: 0, kept: 0 })

// Adds `from` into `into` and returns `into`, which it changes; `from` stays
// untouched. Examples stay capped at three per rule.
const merge = (into: DayStats, from: DayStats): DayStats => {
  for (const config of from.configs) if (!into.configs.includes(config)) into.configs.push(config)
  for (const [kind, words] of Object.entries(from.words) as [Kind, number][]) {
    into.words[kind] = (into.words[kind] ?? 0) + words
  }
  for (const [check, byKind] of Object.entries(from.rules)) {
    for (const [kind, counts] of Object.entries(byKind) as [Kind, Counts][]) {
      const total = countsOf(into, check, kind)
      total.written += counts.written
      total.fixed += counts.fixed
      total.kept += counts.kept
    }
  }
  for (const [check, configs] of Object.entries(from.ruleConfigs)) {
    into.ruleConfigs[check] = [...new Set([...(into.ruleConfigs[check] ?? []), ...configs])]
  }
  into.fixEdits += from.fixEdits
  for (const [check, examples] of Object.entries(from.examples)) {
    into.examples[check] = [...new Set([...(into.examples[check] ?? []), ...examples])].slice(0, 3)
  }
  return into
}

// A timestamp's local calendar day, as YYYY-MM-DD, which sorts by date.
const day = (ms: number): string => {
  const date = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Documents count all their prose; the code types the bundled .vale.ini lints
// count their comments. Keep these lists in step with its section glob.
const DOCS = new Set(['md', 'mdx', 'markdown', 'txt', 'org', 'html'])
const CODE = new Set(
  'c h cc cpp hpp cs css go java kt js jsx mjs cjs ts tsx lua php py rb rs swift scala sh bash zsh'.split(' '),
)

// The file name's extension, lowercased; '' for a name without one, such as
// CODEOWNERS, or a dotted folder above it.
const extOf = (path: string): string => {
  const name = basename(path)
  return name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
}

const kindOf = (path: string): Kind | undefined =>
  DOCS.has(extOf(path)) ? 'docs' : CODE.has(extOf(path)) ? 'comments' : undefined

// Where a line comment starts, by the code type's own markers, so a Rust
// attribute (#[derive]) or a shell flag (--output) never reads as one.
const COMMENT_START: Record<string, RegExp> = {
  py: /^#(?!!)/,
  rb: /^#(?!!)/,
  sh: /^#(?!!)/,
  bash: /^#(?!!)/,
  zsh: /^#(?!!)/,
  lua: /^--/,
  php: /^(?:\/\/+|#(?!\[)|\/?\*+)/,
}
const C_STYLE = /^(?:\/\/+|\/?\*+)/

const wordCount = (text: string): number => text.match(/\p{L}[\p{L}'’-]*/gu)?.length ?? 0

// Words in the added lines of `path`: a document's prose, without code
// blocks, inline code, HTML tags or link targets; or the comment lines of
// code, found by their leading marker. Close enough for a rate, not exact:
// the fence state starts at each edit's first added line, and trailing
// comments after code and Python docstrings go uncounted.
const countWords = (lines: string[], path: string): number => {
  const commentStart = COMMENT_START[extOf(path)] ?? C_STYLE
  let inFence = false
  let words = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (kindOf(path) === 'docs') {
      if (/^(```|~~~)/.test(trimmed)) inFence = !inFence
      else if (!inFence) {
        words += wordCount(trimmed.replace(/`[^`]*`|<[^>]*>/g, ' ').replace(/\]\([^)]*\)/g, ']'))
      }
    } else {
      const marker = trimmed.match(commentStart)
      if (marker) words += wordCount(trimmed.slice(marker[0].length))
    }
  }
  return words
}

const byPosition = (a: ValeAlert, b: ValeAlert): number => a.Line - b.Line || a.Span[0] - b.Span[0]

// The output of /prose-lint: a count and the configs that ran, then each file
// (relative to `cwd` when inside it) with its alerts in file order, cut at
// MAX_REPORTED alerts.
const report = (linted: Linted[], cwd: string): string => {
  const configs = [...new Set(linted.map(one => one.configLabel))].join(', ')
  const files = linted
    .flatMap(one => Object.entries(one.byFile))
    .filter(([, found]) => found.length > 0)
  const total = files.reduce((sum, [, found]) => sum + found.length, 0)
  if (total === 0) return `prose-lint: no alerts found (${configs}).`

  const lines = [
    `prose-lint · ${plural(total, 'alert')} in ${plural(files.length, 'file')} · ${configs}`,
  ]
  let shown = 0
  for (const [file, found] of files) {
    if (shown === MAX_REPORTED) break
    lines.push('', `\`${file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file}\``)
    for (const a of [...found].sort(byPosition).slice(0, MAX_REPORTED - shown)) {
      lines.push(`- ${a.Line}:${a.Span[0]} ${a.Check}: ${a.Message}`)
      shown++
    }
  }
  if (total > shown) lines.push('', `(${total - shown} more not shown)`)
  return lines.join('\n')
}

// The note Claude reads after a flagged edit, or in a refused command's result,
// terse because it costs context each time. It lists every alert, in file order within each section: later
// edits report only the lines they add, so an alert left out would never
// reach Claude. Errors encode hard rules, so they have no way out; Claude
// keeps any other alert only by telling the user why, so a quiet reply means
// it fixed them all.
const describe = (found: ValeAlert[], configLabel: string): string => {
  const inOrder = [...found].sort(byPosition)
  const row = (a: ValeAlert) => `- ${a.Line}:${a.Span[0]} ${a.Message}`
  const errors = inOrder.filter(a => a.Severity === 'error').map(row)
  const others = inOrder.filter(a => a.Severity !== 'error').map(row)

  return [
    `Vale (${configLabel}). Don't mention fixes.`,
    ...(errors.length > 0 ? ['Must fix:', ...errors] : []),
    ...(others.length > 0 ? ['Fix, or tell the user why not:', ...others] : []),
  ].join('\n')
}

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

// `path` as an absolute one, a relative one taken from `cwd`.
const absolute = (path: string, cwd: string): string => (path.startsWith('/') ? path : `${cwd}/${path}`)

// A regular file's text, or undefined when there is none: no such file, or a
// pipe or device such as /dev/stdin, where a read could wait for input that
// never comes.
const readFile = async ($: EngineInterface, path: string): Promise<string | undefined> =>
  (await $.fs.stat(path).catch(() => undefined))?.kind === 'file' ? $.fs.read(path).catch(() => undefined) : undefined

// The folder holding `path`: "/" for a file at the root, "." for a bare name.
const dirname = (path: string): string => {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '.' : path.slice(0, slash) || '/'
}
