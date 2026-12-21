import type { On } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

const alert = (Line: number, Match: string) => ({
  Check: 'AiTells.Adverb',
  Line,
  Span: [1, Match.length],
  Message: `Filler adverb '${Match}': let the verb carry it.`,
  Severity: 'suggestion',
  Match,
})

const result = (exitCode: number, stdout: string, stderr = '') => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})

const vale = (alerts: unknown[], exitCode = 0) => result(exitCode, JSON.stringify(alerts.length ? { x: alerts } : {}))

// How Vale fails: exit 2, with the error as JSON on stderr.
const failure = (Text: string, Code: string) => result(2, '', JSON.stringify({ Text, Code }))

// What Vale reports when it finds no .vale.ini anywhere.
const noConfig = failure('no config file found', 'E100')

// Vale runs with the bundled rules only when they're named with --config;
// without it, Vale searched for the project's or the user's own.
const isBundled = (argv: readonly string[]) => argv.includes('--config')

// The run that lints the file as it stood before an edit, piped in, to tell
// existing alerts from new ones.
const isPiped = (argv: readonly string[]) => argv.some(arg => arg.startsWith('--path='))

const dir = { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }

const editRecord = {
  filePath: '/repo/README.md',
  oldString: 'old',
  newString: 'just a test',
  originalFile: 'a\nold\njust an old line\n',
  // Line 2 replaced; line 3 is context the edit didn't touch.
  structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' a', '-old', '+just a test', ' just an old line'] }],
  userModified: false,
  replaceAll: false,
}

const edit = { tool: 'Edit', file_path: '/repo/README.md', old_string: 'old', new_string: 'just a test' } as const

// A plugin folder with no downloaded packages, on a machine where a download
// fails: every fs.stat misses, and `vale sync` exits 2.
const noPackages = (on: On, runs: string[]) => {
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('process.run', (_, e) => {
    runs.push(e.argv.join(' '))
    if (e.argv.includes('sync')) return failure('x509: certificate signed by unknown authority', 'E100')
    if (!isBundled(e.argv)) return noConfig
    return vale(isPiped(e.argv) ? [] : [alert(2, 'just')])
  })
  on('tool.call', { tool: 'Edit' }, () => ({ result: editRecord }))
}

test('the first bundled lint runs no vale sync', async ($, on) => {
  const runs: string[] = []
  noPackages(on, runs)

  await $.tool.call(edit)

  expect(runs.filter(run => run.includes('sync'))).toEqual([])
})

test("the first bundled lint hands Claude the edit's alerts without downloading anything", async ($, on) => {
  noPackages(on, [])

  const ran = await $.tool.call(edit)

  expect(ran.context?.[0]).toContain('- 2:1')
})

test('an Edit hands Claude the alerts on the lines it added, not the ones already there', async ($, on) => {
  on('fs.stat', () => dir)
  on('process.run', (_, e) =>
    !isBundled(e.argv) ? noConfig : isPiped(e.argv) ? vale([]) : vale([alert(2, 'just'), alert(3, 'just')]),
  )
  on('tool.call', { tool: 'Edit' }, () => ({ result: editRecord }))

  const ran = await $.tool.call(edit)

  expect(ran.context?.length).toBe(1)
  expect(ran.context?.[0]).toContain("- 2:1 Filler adverb 'just'")
  expect(ran.context?.[0]).not.toContain('- 3:1')
})

test('an Edit that rewords a line reports only its new alerts, not the ones the line had', async ($, on) => {
  on('fs.stat', () => dir)
  // Vale finds one filler adverb in the removed line, and two in the new one.
  on('process.run', (_, e) =>
    !isBundled(e.argv)
      ? noConfig
      : isPiped(e.argv)
        ? vale([alert(2, 'just')])
        : vale([alert(2, 'just'), alert(2, 'really')]),
  )
  on('tool.call', { tool: 'Edit' }, () => ({
    result: {
      ...editRecord,
      // The new line keeps the old line's adverb and adds a second.
      structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-It just works.', '+It just really works.'] }],
    },
  }))

  const ran = await $.tool.call(edit)

  expect(ran.context?.[0]).toContain("Filler adverb 'really'")
  expect(ran.context?.[0]).not.toContain("Filler adverb 'just'")
})

test("an alert that only changed case or wrapping counts as existing, not new", async ($, on) => {
  const negParallel = { ...alert(2, "It's not just a tool, it's"), Check: 'AiTells.NegParallel' }
  on('fs.stat', () => dir)
  // In the removed lines, Vale matched the same words in lower case, across the wrap.
  const before = { ...negParallel, Match: "it's not just a\ntool, it's" }
  on('process.run', (_, e) => (!isBundled(e.argv) ? noConfig : isPiped(e.argv) ? vale([before]) : vale([negParallel])))
  on('tool.call', { tool: 'Edit' }, () => ({
    result: {
      ...editRecord,
      // A dash became a full stop, so the next sentence now starts with "It's".
      structuredPatch: [
        { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', "-Fast — it's not just a", "-tool, it's new.", "+Fast. It's not just a tool, it's new."] },
      ],
    },
  }))

  const ran = await $.tool.call(edit)

  expect(ran.context).toBeUndefined()
})

test('a Write of a new file hands Claude every alert', async ($, on) => {
  on('fs.stat', () => dir)
  on('process.run', (_, e) => (isBundled(e.argv) ? vale([alert(1, 'just'), alert(7, 'really')], 1) : noConfig))
  on('tool.call', { tool: 'Write' }, () => ({
    result: { type: 'create', filePath: '/repo/notes.md', content: '...', structuredPatch: [], originalFile: null },
  }))

  const ran = await $.tool.call({ tool: 'Write', file_path: '/repo/notes.md', content: '...' })

  expect(ran.context?.[0]).toContain('- 1:1')
  expect(ran.context?.[0]).toContain('- 7:1')
})

test('the bundled rules run when Vale finds no config of the project or user', async ($, on) => {
  let argv: readonly string[] = []
  on('fs.stat', () => dir)
  on('process.run', (_, e) => {
    if (!isBundled(e.argv)) return noConfig
    if (isPiped(e.argv)) return vale([])
    argv = e.argv
    return vale([alert(2, 'just')])
  })
  on('tool.call', { tool: 'Edit' }, () => ({ result: editRecord }))

  const ran = await $.tool.call(edit)

  expect(argv.join(' ')).toMatch(/--config \S*\/prose-lint\/vale\/\.vale\.ini /)
  expect(ran.context?.[0]).toContain('(bundled rules)')
})

test("a project's .vale.ini wins, and the row names it", async ($, on) => {
  const runs: string[] = []
  on('env.get', () => ({ value: '/home/someone' }))
  on('fs.stat', (_, e) => (e.path === '/repo/.vale.ini' ? dir : { deny: 'ENOENT' }))
  on('process.run', (_, e) => {
    runs.push(e.argv.join(' '))
    return vale(isPiped(e.argv) ? [] : [alert(2, 'just')])
  })
  on('tool.call', { tool: 'Edit' }, () => ({ result: editRecord }))

  const ran = await $.tool.call(edit)

  expect(runs.some(run => run.includes('--config') || run.includes('sync'))).toBe(false)
  expect(ran.context?.[0]).toContain('(/repo/.vale.ini)')
})

test("a project's broken config fails loudly instead of falling back to the bundled rules", async ($, on) => {
  const runs: string[] = []
  on('fs.stat', (_, e) => (e.path === '/repo/.vale.ini' ? dir : { deny: 'ENOENT' }))
  on('process.run', (_, e) => {
    runs.push(e.argv.join(' '))
    return failure("The StylesPath '/repo/styles' doesn't exist.", 'E201')
  })
  on('tool.call', { tool: 'Edit' }, () => ({ result: editRecord }))

  const ran = await $.tool.call(edit)

  expect(runs.some(run => run.includes('--config'))).toBe(false)
  expect(ran.context).toBeUndefined()
})

test('/prose-lint lists every alert of the files it names', async ($, on) => {
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => {
    if (!isBundled(e.argv)) return noConfig
    const file = e.argv.at(-1) ?? ''
    const alerts = file.endsWith('README.md') ? [alert(3, 'just'), alert(1, 'really')] : [alert(2, 'very')]
    return result(0, JSON.stringify({ [file]: alerts }))
  })

  const ran = await $.command.run({
    command: 'prose-lint',
    args: 'README.md notes.md',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })

  expect(ran.text).toContain('prose-lint · 3 alerts in 2 files · bundled rules')
  expect(ran.text).toMatch(/`README.md`\n- 1:1 .*\n- 3:1 /)
  expect(ran.text).toContain('`notes.md`')
})

test('/prose-lint on a file with 250 alerts lists 200 and counts the rest', async ($, on) => {
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => {
    if (!isBundled(e.argv)) return noConfig
    const alerts = Array.from({ length: 250 }, (_, index) => alert(index + 1, `adverb${index + 1}`))
    return result(0, JSON.stringify({ [e.argv.at(-1) ?? '']: alerts }))
  })

  const ran = await $.command.run({
    command: 'prose-lint',
    args: 'README.md',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })

  expect(ran.text?.split('\n').filter(line => /^- \d+:\d+ /.test(line))).toHaveLength(200)
  expect(ran.text).toEndWith('\n(50 more not shown)')
})

test('/prose-lint on a file with no alerts says so', async ($, on) => {
  on('fs.stat', () => dir)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => (isBundled(e.argv) ? vale([]) : noConfig))

  const ran = await $.command.run({
    command: 'prose-lint',
    args: 'README.md',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })

  expect(ran.text).toBe('prose-lint: no alerts found (bundled rules).')
})

test('errors come first, as must-fix, ahead of earlier suggestions', async ($, on) => {
  const dash = { ...alert(3, '—'), Check: 'AiTells.Dash', Severity: 'error', Message: 'Em/en dash: recast.' }
  on('fs.stat', () => dir)
  on('process.run', (_, e) => (isBundled(e.argv) ? vale([alert(1, 'just'), dash], 1) : noConfig))
  on('tool.call', { tool: 'Write' }, () => ({
    result: { type: 'create', filePath: '/repo/notes.md', content: '...', structuredPatch: [], originalFile: null },
  }))

  const ran = await $.tool.call({ tool: 'Write', file_path: '/repo/notes.md', content: '...' })

  expect(ran.context?.[0]).toMatch(/Must fix:\n- 3:1 Em\/en dash.*\nFix, or tell the user why not:\n- 1:1 /)
})

// Noon on 9 October 2026, local time, and the day the stats file it under.
const NOON = new Date(2026, 9, 9, 12).getTime()
const STATS = 'stats/2026-10-09/newsroom/s1'

// The plugin's store, in a Map the test reads back.
const storeIn = (on: On, memory = new Map<string, unknown>()) => {
  on('store.get', (_, e) => ({ value: memory.get(e.key) }))
  on('store.set', (_, e) => (memory.set(e.key, e.value), { value: undefined }))
  on('store.delete', (_, e) => (memory.delete(e.key), { value: undefined }))
  on('store.keys', () => ({ value: [...memory.keys()] }))
  return memory
}

// A session in a repo named newsroom, with the store and clock in memory.
const session = (on: On) => {
  mock.clock(on, { now: NOON })
  on('session.root', () => ({ value: '/work/newsroom' }))
  on('session.id', () => ({ value: 's1' }))
  return storeIn(on)
}

const created = (filePath: string) => () => ({
  result: { type: 'create', filePath, content: '...', structuredPatch: [], originalFile: null },
})

// A Write, w1, of a new /repo/notes.md in which Vale finds these alerts.
const writeWith = ($: Engine, on: On, alerts: unknown[]) => {
  on('fs.stat', () => dir)
  on('process.run', (_, e) => (isBundled(e.argv) ? vale(alerts, 1) : noConfig))
  on('tool.call', { tool: 'Write' }, created('/repo/notes.md'))
  return $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/repo/notes.md', content: '...' })
}

// One alert on each of lines 1 to `count`, the error rule's on the last
// `errors` lines and an adverb warning on the rest, each with words of its own.
const manyAlerts = (count: number, errors = 0) =>
  Array.from({ length: count }, (_, index) =>
    index < count - errors
      ? { ...alert(index + 1, `adverb${index + 1}`), Severity: 'warning' }
      : { ...alert(index + 1, `—${index + 1}`), Check: 'AiTells.Dash', Severity: 'error', Message: 'Em/en dash: recast.' },
  )

// The alert rows of Claude's note.
const rowsOf = (note: string | undefined) => (note ?? '').split('\n').filter(line => /^- \d+:\d+ /.test(line))

test("Claude's note lists every alert of a Write that raised 25", async ($, on) => {
  const ran = await writeWith($, on, manyAlerts(25))

  expect(rowsOf(ran.context?.[0])).toHaveLength(25)
})

test("Claude's note of a Write that raised 25 alerts has no line of alerts not shown", async ($, on) => {
  const ran = await writeWith($, on, manyAlerts(25))

  expect(ran.context?.[0]).not.toContain('more not shown')
})

test("Claude's note puts every error of a long Write under must-fix, even the file's last lines", async ($, on) => {
  const ran = await writeWith($, on, manyAlerts(25, 3))

  const mustFix = ran.context?.[0]?.split('Must fix:\n')[1]?.split('\nFix, or tell the user why not:')[0]
  expect(rowsOf(mustFix)).toEqual(['- 23:1 Em/en dash: recast.', '- 24:1 Em/en dash: recast.', '- 25:1 Em/en dash: recast.'])
})

// The terminal row of the Write w1 as it stands now.
const mountRow = ($: Engine) =>
  $.ui.mount({
    plugin: 'prose-lint',
    surface: 'terminal',
    component: 'ToolResult',
    requestId: 'w1',
    props: { tool_use_id: 'w1', tool: 'Write', output: {}, isErrored: false },
  })

// The terminal row of the Write w1, once a Write with these alerts drew it.
const rowOf = async ($: Engine, on: On, alerts: unknown[]) => {
  on('ui.render', { component: 'ToolResult' }, () => ({ type: 'engine', ref: 0 }))
  await writeWith($, on, alerts)
  return mountRow($)
}

test("a Write's row counts its new alerts", async ($, on) => {
  const ui = await rowOf($, on, [alert(1, 'just'), alert(2, 'really'), alert(3, 'very')])

  expect(await ui.find({ type: 'Text', text: 'prose-lint · 3 alerts · bundled rules' })).toBeDefined()
})

test("a Write's row with one new alert says alert", async ($, on) => {
  const ui = await rowOf($, on, [alert(1, 'just')])

  expect(await ui.find({ type: 'Text', text: 'prose-lint · 1 alert · bundled rules' })).toBeDefined()
})

// An alert of the Newsroom style, whose rule name says which style raised it.
const emDash = { ...alert(1, '—'), Check: 'Newsroom.EmDashes', Message: 'Use a comma or a period, not an em dash.' }

test("a Write's row names each open alert's rule in full after its message", async ($, on) => {
  const ui = await rowOf($, on, [emDash])

  expect(
    await ui.find({ type: 'Text', text: /Use a comma or a period, not an em dash\. Newsroom\.EmDashes$/ }),
  ).toBeDefined()
})

test("Claude's note gives an alert's message but not its rule, to cost fewer tokens", async ($, on) => {
  const ran = await writeWith($, on, [emDash])

  expect(ran.context?.[0]).toContain('Use a comma or a period, not an em dash.')
  expect(ran.context?.[0]).not.toContain('EmDashes')
})

test('a flagged Write toasts its count of new alerts', async ($, on) => {
  const toasts: string[] = []
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))

  await writeWith($, on, [alert(1, 'just'), alert(2, 'really'), alert(3, 'very')])

  expect(toasts).toEqual(['prose-lint: 3 alerts in notes.md'])
})

test('a flagged Write adds its words and alerts to the day\'s stats', async ($, on) => {
  const store = session(on)
  on('fs.stat', () => dir)
  on('fs.read', () => ({ value: '# Notes\n\nIt just works.\n' }))
  on('process.run', (_, e) => (isBundled(e.argv) ? vale([alert(3, 'just')]) : noConfig))
  on('tool.call', { tool: 'Write' }, created('/work/newsroom/notes.md'))

  await $.tool.call({ tool: 'Write', file_path: '/work/newsroom/notes.md', content: '...' })

  expect(store.get(STATS)).toEqual({
    configs: ['bundled rules'],
    words: { docs: 4 },
    rules: { 'AiTells.Adverb': { docs: { written: 1, fixed: 0, kept: 0 } } },
    ruleConfigs: { 'AiTells.Adverb': ['bundled rules'] },
    fixEdits: 0,
    examples: { 'AiTells.Adverb': ['just'] },
  })
})

// A project whose .vale.ini has one prose section, [**/docs/*.md]. Like Vale,
// the mock matches the section against the name a run lints: the path it
// names, the path --path gives piped text, or stdin.<ext> for --ext. A run
// whose name doesn't match finds nothing. Piped runs find `before`, the others
// `after`; each run lands in `runs`.
const docsConfig = (
  on: On,
  before: unknown[] | 'fails',
  after: unknown[],
  runs: { argv: readonly string[]; cwd?: string; stdin?: string }[] = [],
) => {
  const store = session(on)
  on('env.get', () => ({ value: '/home/someone' }))
  on('fs.stat', (_, e) => (e.path === '/work/newsroom/.vale.ini' ? dir : { deny: 'ENOENT' }))
  on('fs.read', () => ({ value: 'a\nIt just works now.\n' }))
  on('process.run', (_, e) => {
    runs.push({ argv: e.argv, cwd: e.init?.cwd, stdin: e.init?.stdin })
    const ext = e.argv.find(arg => arg.startsWith('--ext='))?.slice('--ext='.length)
    const name = e.argv.find(arg => arg.startsWith('--path='))?.slice('--path='.length) ?? (ext ? `stdin${ext}` : e.argv.at(-1))
    if (!/^\/.+\/docs\/[^/]+\.md$/.test(name ?? '')) return vale([])
    if (!isPiped(e.argv) && !ext) return vale(after)
    return before === 'fails' ? failure('E100 something broke', 'E100') : vale(before)
  })
  return store
}

// An Edit of /work/newsroom/docs/big.md that rewrites line 2 into `line`.
const docsEdit = ($: Engine, on: On, line: string) => {
  on('tool.call', { tool: 'Edit' }, () => ({
    result: {
      ...editRecord,
      filePath: '/work/newsroom/docs/big.md',
      originalFile: 'a\nIt just works.\n',
      structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-It just works.', `+${line}`] }],
    },
  }))
  return $.tool.call({ ...edit, file_path: '/work/newsroom/docs/big.md' })
}

test('the lint before an edit names the edited file with --path, as the lint after it did, from the same folder', async ($, on) => {
  const runs: { argv: readonly string[]; cwd?: string; stdin?: string }[] = []
  docsConfig(on, [alert(2, 'just')], [alert(2, 'just')], runs)

  await docsEdit($, on, 'It just works now.')

  const piped = runs.find(run => run.stdin !== undefined)
  const file = runs.find(run => run.stdin === undefined)
  expect(file?.argv.at(-1)).toBe('/work/newsroom/docs/big.md')
  expect(piped?.argv).toContain('--path=/work/newsroom/docs/big.md')
  expect(piped?.cwd).toBe(file?.cwd)
})

test('the lint before an edit gives Vale no --ext', async ($, on) => {
  const runs: { argv: readonly string[]; cwd?: string; stdin?: string }[] = []
  docsConfig(on, [alert(2, 'just')], [alert(2, 'just')], runs)

  await docsEdit($, on, 'It just works now.')

  const piped = runs.find(run => run.stdin !== undefined)
  expect(piped).toBeDefined()
  expect(piped?.argv.some(arg => arg.startsWith('--ext'))).toBe(false)
})

test("a project config scoped to a docs folder doesn't report an alert the edited line already had", async ($, on) => {
  docsConfig(on, [alert(2, 'just')], [alert(2, 'just')])

  const ran = await docsEdit($, on, 'It just works now.')

  expect(ran.context).toBeUndefined()
})

test("a project config scoped to a docs folder doesn't count an alert the edited line already had as written", async ($, on) => {
  const store = docsConfig(on, [alert(2, 'just')], [alert(2, 'just')])

  await docsEdit($, on, 'It just works now.')

  const stats = store.get(STATS) as { rules?: Record<string, { docs?: { written: number } }> } | undefined
  expect(stats?.rules?.['AiTells.Adverb']?.docs?.written ?? 0).toBe(0)
})

test('a project config scoped to a docs folder reports the second instance an edit adds to a line, once', async ($, on) => {
  docsConfig(on, [alert(2, 'just')], [alert(2, 'just'), alert(2, 'just')])

  const ran = await docsEdit($, on, 'It just works, just now.')

  expect(rowsOf(ran.context?.[0])).toEqual(["- 2:1 Filler adverb 'just': let the verb carry it."])
})

test('when the lint before an edit fails, the note lists every alert on the added lines', async ($, on) => {
  docsConfig(on, 'fails', [alert(2, 'just'), alert(2, 'really')])

  const ran = await docsEdit($, on, 'It just really works.')

  expect(rowsOf(ran.context?.[0])).toHaveLength(2)
})

test("the turn's end counts what Claude fixed and what it kept", async ($, on) => {
  let lints = 0
  const store = session(on)
  on('fs.stat', () => dir)
  on('fs.read', () => ({ value: 'It just really works.\n' }))
  on('process.run', (_, e) => {
    if (!isBundled(e.argv)) return noConfig
    lints++
    // The edit's lint finds both adverbs; the turn's end finds only the first
    // left. The spans are real ones in the file's line, so the row can match
    // its alerts.
    const just = { ...alert(1, 'just'), Span: [4, 7] }
    const really = { ...alert(1, 'really'), Span: [9, 14] }
    return vale(lints === 1 ? [just, really] : [just])
  })
  on('tool.call', { tool: 'Write' }, created('/work/newsroom/notes.md'))
  on('turn.complete', () => ({ text: '' }))
  on('ui.render', { component: 'ToolResult' }, () => ({ type: 'engine', ref: 0 }))

  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/work/newsroom/notes.md', content: '...' })
  await $.turn.complete({ answer: '', durationMs: 0, isAborted: false, turnId: 't1', reason: 'answer' })

  expect(store.get(STATS)).toMatchObject({
    rules: { 'AiTells.Adverb': { docs: { written: 2, fixed: 1, kept: 1 } } },
  })
  // The terminal row strikes out the fixed match and keeps the other underlined.
  const ui = await mountRow($)
  const struck = (await ui.findAll({ type: 'Text' })).filter(element => element.props.strikethrough === true)
  expect(struck.map(element => element.text)).toContain('really')
  expect(struck.map(element => element.text)).not.toContain('just')
  expect(await ui.find({ type: 'Text', text: 'prose-lint · 2 alerts · 1 fixed · bundled rules' })).toBeDefined()
})

// A session's Write, w1, of a new /work/newsroom/notes.md in which Vale
// finds 25 alerts, 3 of them errors, until isFixed() turns true; from then
// on it finds none.
const writeManyInSession = ($: Engine, on: On, isFixed: () => boolean) => {
  const store = session(on)
  on('fs.stat', () => dir)
  on('fs.read', () => ({ value: 'Notes.\n' }))
  on('process.run', (_, e) => (isBundled(e.argv) ? vale(isFixed() ? [] : manyAlerts(25, 3), 1) : noConfig))
  on('tool.call', { tool: 'Write' }, created('/work/newsroom/notes.md'))
  on('turn.complete', () => ({ text: '' }))
  return store
}

const answered = { answer: '', durationMs: 0, isAborted: false, turnId: 't1', reason: 'answer' } as const

test('the turn\'s end counts every alert a long Write kept, past the 20th', async ($, on) => {
  const store = writeManyInSession($, on, () => false)

  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/work/newsroom/notes.md', content: '...' })
  await $.turn.complete(answered)

  expect(store.get(STATS)).toMatchObject({
    rules: {
      'AiTells.Adverb': { docs: { written: 22, fixed: 0, kept: 22 } },
      'AiTells.Dash': { docs: { written: 3, fixed: 0, kept: 3 } },
    },
  })
})

test('the turn\'s end counts every alert an Edit removed from a long Write, past the 20th', async ($, on) => {
  let isFixed = false
  const store = writeManyInSession($, on, () => isFixed)
  // The Edit rewrites the file, so every lint from then on finds nothing.
  on('tool.call', { tool: 'Edit' }, () => {
    isFixed = true
    return {
      result: {
        ...editRecord,
        filePath: '/work/newsroom/notes.md',
        originalFile: 'Notes, with every alert.\n',
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-Notes, with every alert.', '+Notes.'] }],
      },
    }
  })

  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/work/newsroom/notes.md', content: '...' })
  await $.tool.call({ ...edit, tool_use_id: 'e1', file_path: '/work/newsroom/notes.md' })
  await $.turn.complete(answered)

  expect(store.get(STATS)).toMatchObject({
    rules: {
      'AiTells.Adverb': { docs: { written: 22, fixed: 22, kept: 0 } },
      'AiTells.Dash': { docs: { written: 3, fixed: 3, kept: 0 } },
    },
  })
})

// A session's Write, w1, of a new /work/newsroom/notes.md whose line 1 raises
// one alert, then an Edit, e1, with this patch, which adds no line. Vale finds
// the alert until the Edit lands. Returns the day's stats before the Edit, the
// Edit's result, and the Vale runs from the Edit on.
const deleteInSession = async ($: Engine, on: On, structuredPatch: unknown[]) => {
  let isEdited = false
  const runs: string[] = []
  const store = session(on)
  on('fs.stat', () => dir)
  on('fs.read', () => ({ value: isEdited ? 'Notes.\n' : 'It just works.\nNotes.\n' }))
  on('process.run', (_, e) => {
    if (isEdited) runs.push(e.argv.join(' '))
    return isBundled(e.argv) ? vale(isEdited ? [] : [alert(1, 'just')]) : noConfig
  })
  on('tool.call', { tool: 'Write' }, created('/work/newsroom/notes.md'))
  on('tool.call', { tool: 'Edit' }, () => {
    isEdited = true
    return {
      result: { ...editRecord, filePath: '/work/newsroom/notes.md', originalFile: 'It just works.\nNotes.\n', structuredPatch },
    }
  })
  on('turn.complete', () => ({ text: '' }))

  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/work/newsroom/notes.md', content: '...' })
  // A copy, since the store hands out the record the next update changes.
  const before = JSON.parse(JSON.stringify(store.get(STATS)))
  const ran = await $.tool.call({ ...edit, tool_use_id: 'e1', file_path: '/work/newsroom/notes.md' })
  return { store, before, ran, runs }
}

// Removes line 1, which holds the alert.
const deleteFlaggedLine = [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 1, lines: ['-It just works.', ' Notes.'] }]

test('an Edit that only deletes the line of an open alert counts a fix edit', async ($, on) => {
  const { store, before } = await deleteInSession($, on, deleteFlaggedLine)

  expect((store.get(STATS) as { fixEdits: number }).fixEdits).toBe(before.fixEdits + 1)
})

test('an Edit that only deletes lines runs no Vale', async ($, on) => {
  const { runs } = await deleteInSession($, on, deleteFlaggedLine)

  expect(runs).toEqual([])
})

test("an Edit that only deletes lines leaves the day's words alone", async ($, on) => {
  const { store, before } = await deleteInSession($, on, deleteFlaggedLine)

  expect((store.get(STATS) as { words: unknown }).words).toEqual(before.words)
})

test('an Edit that only deletes lines hands Claude no note', async ($, on) => {
  const { ran } = await deleteInSession($, on, deleteFlaggedLine)

  expect(ran.context).toBeUndefined()
})

test('an alert whose line an Edit deleted counts fixed at the turn\'s end', async ($, on) => {
  const { store } = await deleteInSession($, on, deleteFlaggedLine)
  await $.turn.complete(answered)

  expect(store.get(STATS)).toMatchObject({ rules: { 'AiTells.Adverb': { docs: { written: 1, fixed: 1, kept: 0 } } } })
})

test("an Edit that only deletes lines without an open alert's words counts no fix edit", async ($, on) => {
  const { store, before } = await deleteInSession($, on, [
    { oldStart: 1, oldLines: 2, newStart: 1, newLines: 1, lines: [' It just works.', '-Notes.'] },
  ])

  expect((store.get(STATS) as { fixEdits: number }).fixEdits).toBe(before.fixEdits)
})

test('an Edit with an empty diff counts no fix edit', async ($, on) => {
  const { store, before } = await deleteInSession($, on, [])

  expect((store.get(STATS) as { fixEdits: number }).fixEdits).toBe(before.fixEdits)
})

test("a fixed alert's row names its rule in full after the struck message", async ($, on) => {
  let lints = 0
  session(on)
  on('fs.stat', () => dir)
  on('fs.read', () => ({ value: 'It works — mostly.\n' }))
  // The edit's lint finds the dash; the turn's end finds it gone.
  on('process.run', (_, e) => (isBundled(e.argv) ? vale(++lints === 1 ? [{ ...emDash, Span: [10, 10] }] : []) : noConfig))
  on('tool.call', { tool: 'Write' }, created('/work/newsroom/notes.md'))
  on('turn.complete', () => ({ text: '' }))
  on('ui.render', { component: 'ToolResult' }, () => ({ type: 'engine', ref: 0 }))

  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/work/newsroom/notes.md', content: '...' })
  await $.turn.complete({ answer: '', durationMs: 0, isAborted: false, turnId: 't1', reason: 'answer' })

  const ui = await mountRow($)
  const struck = (await ui.findAll({ type: 'Text' })).filter(element => element.props.strikethrough === true)
  expect(struck.map(element => element.text)).toContain('Use a comma or a period, not an em dash.')
  expect(
    await ui.find({ type: 'Text', text: /✓ Use a comma or a period, not an em dash\. Newsroom\.EmDashes$/ }),
  ).toBeDefined()
})

test("a subagent's or an interrupted turn leaves the alerts open for the next answer", async ($, on) => {
  const store = session(on)
  on('fs.stat', () => dir)
  on('fs.read', () => ({ value: 'It just works.\n' }))
  on('process.run', (_, e) => (isBundled(e.argv) ? vale([alert(1, 'just')]) : noConfig))
  on('tool.call', { tool: 'Write' }, created('/work/newsroom/notes.md'))
  on('turn.complete', () => ({ text: '' }))
  const ended = { answer: '', durationMs: 0, isAborted: false, turnId: 't1' } as const

  await $.tool.call({ tool: 'Write', file_path: '/work/newsroom/notes.md', content: '...' })
  await $.turn.complete({ ...ended, reason: 'answer', agentId: 'subagent' })
  await $.turn.complete({ ...ended, reason: 'aborted', isAborted: true })
  expect(store.get(STATS)).toMatchObject({ rules: { 'AiTells.Adverb': { docs: { written: 1, fixed: 0, kept: 0 } } } })

  await $.turn.complete({ ...ended, reason: 'answer' })
  expect(store.get(STATS)).toMatchObject({ rules: { 'AiTells.Adverb': { docs: { written: 1, fixed: 0, kept: 1 } } } })
})

test('a kept alert fixed in a later turn turns fixed on its row, and its stats stay as first counted', async ($, on) => {
  let mtimeMs = 1
  let isFixed = false
  const store = session(on)
  on('fs.stat', () => ({ value: { ...dir.value, mtimeMs } }))
  on('fs.read', () => ({ value: 'It just works.\n' }))
  on('process.run', (_, e) =>
    isBundled(e.argv) ? vale(isFixed ? [] : [{ ...alert(1, 'just'), Span: [4, 7] }]) : noConfig,
  )
  on('tool.call', { tool: 'Write' }, created('/work/newsroom/notes.md'))
  on('turn.complete', () => ({ text: '' }))
  on('ui.render', { component: 'ToolResult' }, () => ({ type: 'engine', ref: 0 }))
  const answered = { answer: '', durationMs: 0, isAborted: false, turnId: 't1', reason: 'answer' } as const

  await $.tool.call({ tool: 'Write', tool_use_id: 'w1', file_path: '/work/newsroom/notes.md', content: '...' })
  await $.turn.complete(answered)
  // The next turn fixes it, so the file changes and Vale finds nothing.
  isFixed = true
  mtimeMs = 2
  await $.turn.complete({ ...answered, turnId: 't2' })

  expect(store.get(STATS)).toMatchObject({ rules: { 'AiTells.Adverb': { docs: { written: 1, fixed: 0, kept: 1 } } } })
  const ui = await mountRow($)
  expect((await ui.find({ type: 'Text', text: 'all fixed' })) !== undefined).toBe(true)
})

// Two days of writing in two projects, for the stats view.
const history = () =>
  new Map<string, unknown>([
    [
      'stats/2026-10-08/newsroom',
      {
        configs: ['bundled rules'],
        words: { docs: 1000 },
        rules: { 'AiTells.Adverb': { docs: { written: 10, fixed: 8, kept: 2 } } },
        fixEdits: 2,
        examples: { 'AiTells.Adverb': ['just', 'really'] },
      },
    ],
    [
      'stats/2026-10-09/other/s1',
      {
        configs: ['bundled rules'],
        words: { comments: 500 },
        rules: { 'AiTells.Dash': { comments: { written: 5, fixed: 5, kept: 0 } } },
        fixEdits: 1,
        examples: { 'AiTells.Dash': ['—'] },
      },
    ],
  ])

const stats = (args: string) =>
  ({
    command: 'prose-lint',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  }) as const

test('/prose-lint stats sums every project, by week, rule and kind', async ($, on) => {
  storeIn(on, history())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats'))

  // s1's record, in the other project, is this session's.
  expect(ran.text).toContain(
    '**This session** · 500 words · 10.0 alerts and 2.0 fix edits per 1,000 words · 5 written, 5 fixed, 0 kept',
  )
  expect(ran.text).toContain('1,500 words · 10.0 alerts and 2.0 fix edits per 1,000 words')
  expect(ran.text).toContain('| 2026-10-05 | 1,500 | 10.0 |')
  expect(ran.text).toContain('| AiTells.Adverb | 10 | 20% | "just", "really" |')
  expect(ran.text).toContain('| comments | 500 | 10.0 |')
  expect(ran.text).toContain('| Week of | Words | Alerts per 1,000 |')
  expect(ran.text).toContain('| Where | Words | Alerts per 1,000 |')
  expect(ran.text).not.toMatch(/\btells\b/i)
})

test('/prose-lint stats names each rule in full, so two styles with the same rule show apart', async ($, on) => {
  const passive = (written: number) => ({ docs: { written, fixed: 0, kept: written } })
  storeIn(
    on,
    new Map([
      [
        'stats/2026-10-09/newsroom/s1',
        {
          configs: ['bundled rules'],
          words: { docs: 1000 },
          rules: { 'AiTells.Passive': passive(3), 'write-good.Passive': passive(2) },
          fixEdits: 0,
          examples: {},
        },
      ],
    ]),
  )
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats'))

  expect(ran.text).toContain('| AiTells.Passive | 3 |')
  expect(ran.text).toContain('| write-good.Passive | 2 |')
})

test("/prose-lint stats with a project counts only that project, and this session only if it wrote there", async ($, on) => {
  storeIn(on, history())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats newsroom'))

  expect(ran.text).toContain('1,000 words · 10.0 alerts')
  expect(ran.text).not.toContain('Dash')
  expect(ran.text).not.toContain('This session')
})

// A day that ran two configs: a Write of notes.md, where the bundled rules
// raise Newsroom.EmDashes, then one of docs/guide.md, where the project's
// docs/.vale.ini raises Newsroom.Passive. Ends at noon the next day, once a
// session's start has folded the day's record, as most days the stats read
// are. Each Write adds 600 words, so the coach has enough to go on.
const twoConfigDay = async ($: Engine, on: On) => {
  const clock = mock.clock(on, { now: NOON })
  const store = storeIn(on)
  on('session.root', () => ({ value: '/work/newsroom' }))
  on('session.id', () => ({ value: 's1' }))
  on('env.get', () => ({ value: '/home/someone' }))
  on('fs.stat', (_, e) => (e.path === '/work/newsroom/docs/.vale.ini' ? dir : { deny: 'ENOENT' }))
  on('fs.read', () => ({ value: 'word '.repeat(600) }))
  on('process.run', (_, e) => {
    if (e.argv.at(-1) === '/work/newsroom/docs/guide.md') return vale([{ ...alert(1, 'was written'), Check: 'Newsroom.Passive' }])
    return isBundled(e.argv) ? vale([{ ...alert(1, '—'), Check: 'Newsroom.EmDashes' }]) : noConfig
  })
  on('tool.call', { tool: 'Write' }, (_, e) => created(e.file_path)())
  on('command.register', () => ({ deny: 'not in this test' }))
  on('session.start', () => ({ cwd: '/work/newsroom' }))

  await $.tool.call({ tool: 'Write', file_path: '/work/newsroom/notes.md', content: '...' })
  await $.tool.call({ tool: 'Write', file_path: '/work/newsroom/docs/guide.md', content: '...' })
  await clock.set(NOON + 24 * 60 * 60 * 1000)
  await $.session.start({ cwd: '/work/newsroom', surface: 'terminal', isInteractive: true }).catch(() => {})
  // The mod drops a failed fold, so a test can't tell one from its output.
  expect([...store.keys()]).toEqual(['stats/2026-10-09/newsroom'])
}

test('/prose-lint stats names only the bundled rules for a rule they raised, on a day a project config ran too', async ($, on) => {
  await twoConfigDay($, on)

  const ran = await $.command.run(stats('stats'))

  expect(ran.text).toContain('| Newsroom.EmDashes | 1 | – | "—" | bundled rules |')
})

test('/prose-lint stats names only the project config for a rule it raised, on a day the bundled rules ran too', async ($, on) => {
  await twoConfigDay($, on)

  const ran = await $.command.run(stats('stats'))

  expect(ran.text).toContain('| Newsroom.Passive | 1 | – | "was written" | /work/newsroom/docs/.vale.ini |')
})

// The last cell of each rule's row, by rule.
const configCells = (table: string | undefined) =>
  Object.fromEntries([...(table ?? '').matchAll(/^\| (Newsroom\.\w+) \|.* \| (.*) \|$/gm)].map(([, rule, config]) => [rule, config]))

test('/prose-lint coach names the same config for each rule as /prose-lint stats, on a day two configs ran', async ($, on) => {
  await twoConfigDay($, on)

  const coached = await $.command.run(stats('coach'))
  const listed = await $.command.run(stats('stats'))

  expect(configCells(coached.text)).toEqual({
    'Newsroom.EmDashes': 'bundled rules',
    'Newsroom.Passive': '/work/newsroom/docs/.vale.ini',
  })
  expect(configCells(listed.text)).toEqual(configCells(coached.text))
})

test('/prose-lint stats shows every config of the day on each rule of a record stored before rules kept their own', async ($, on) => {
  storeIn(
    on,
    new Map([
      [
        'stats/2026-10-08/newsroom',
        {
          configs: ['bundled rules', '/repo/.vale.ini'],
          words: { docs: 1000 },
          rules: { 'Newsroom.EmDashes': { docs: { written: 3, fixed: 3, kept: 0 } } },
          fixEdits: 0,
          examples: { 'Newsroom.EmDashes': ['—'] },
        },
      ],
    ]),
  )
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats'))

  expect(ran.text).toContain('| Newsroom.EmDashes | 3 | 0% | "—" | bundled rules, /repo/.vale.ini |')
})

const counts = (written: number, fixed: number, kept: number) => ({ docs: { written, fixed, kept } })

// 1,300 words of writing: a day under the bundled rules, then this session's
// record under a project's config. Six rules, so the coach's top five leave
// Copulatives out.
const coachHistory = () =>
  new Map<string, unknown>([
    [
      'stats/2026-10-08/newsroom',
      {
        configs: ['bundled rules'],
        words: { docs: 1000 },
        rules: {
          'Newsroom.Adverbs': counts(30, 27, 3),
          'Newsroom.Passive': counts(20, 2, 18),
          'Newsroom.AIVocabulary': counts(12, 6, 6),
          'Newsroom.EmDashes': counts(8, 8, 0),
          'Newsroom.Copulatives': counts(2, 2, 0),
        },
        fixEdits: 4,
        examples: { 'Newsroom.Adverbs': ['just', 'really', 'very'], 'Newsroom.Passive': ['was written'] },
      },
    ],
    [
      STATS,
      {
        configs: ['/repo/.vale.ini'],
        words: { docs: 300 },
        rules: { 'Team.Terms': counts(5, 1, 4) },
        fixEdits: 1,
        examples: { 'Team.Terms': ['newsroom', 'Vale'] },
      },
    ],
  ])

const coach = stats('coach')

test('/prose-lint coach leads with this session\'s line', async ($, on) => {
  storeIn(on, coachHistory())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.text).toContain(
    '**This session** · 300 words · 16.7 alerts and 3.3 fix edits per 1,000 words · 5 written, 1 fixed, 4 kept',
  )
})

test("/prose-lint coach says when this session hasn't written yet", async ($, on) => {
  const earlier = coachHistory()
  earlier.delete(STATS)
  storeIn(on, earlier)
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.text?.split('\n')[0]).toBe('**This session** · no prose written yet')
})

test('/prose-lint coach heads its table with the window it covers', async ($, on) => {
  storeIn(on, coachHistory())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.text).toContain('**prose-lint coach** · last 30 days · all projects · 1,300 words\n\n| Rule |')
})

test('/prose-lint coach lists the five rules with the most written alerts, most first', async ($, on) => {
  storeIn(on, coachHistory())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.text).toMatch(
    /\| Newsroom\.Adverbs \|[^\n]*\n\| Newsroom\.Passive \|[^\n]*\n\| Newsroom\.AIVocabulary \|[^\n]*\n\| Newsroom\.EmDashes \|[^\n]*\n\| Team\.Terms \|/,
  )
  expect(ran.text).not.toContain('Copulatives')
})

test('/prose-lint coach shows each rule\'s written count, kept rate, examples and the config that ran it', async ($, on) => {
  storeIn(on, coachHistory())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.text).toContain('| Rule | Written | Kept | Examples | Config |')
  expect(ran.text).toContain('| Newsroom.Passive | 20 | 90% | "was written" | bundled rules |')
  expect(ran.text).toContain('| Newsroom.EmDashes | 8 | 0% |  | bundled rules |')
  expect(ran.text).toContain('| Team.Terms | 5 | 80% | "newsroom", "Vale" | /repo/.vale.ini |')
})

// A day of 1,000 words, enough for the coach, whose one rule kept `examples`
// as Vale matched them.
const withExamples = (...examples: string[]) =>
  new Map<string, unknown>([
    [
      STATS,
      {
        configs: ['bundled rules'],
        words: { docs: 1000 },
        rules: { 'Newsroom.Adverbs': counts(2, 1, 1) },
        fixEdits: 0,
        examples: { 'Newsroom.Adverbs': examples },
      },
    ],
  ])

// A table row's cells, split as GitHub Flavored Markdown splits them: at each
// pipe no backslash escapes. The pipes at either end close the row.
const cellsOf = (row: string): string[] => {
  const cells = ['']
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '|') cells.push('')
    else cells[cells.length - 1] += row[i] === '\\' ? row[i] + (row[++i] ?? '') : row[i]
  }
  if (cells[0]?.trim() === '') cells.shift()
  if (cells.at(-1)?.trim() === '') cells.pop()
  return cells.map(cell => cell.trim())
}

// What a reader sees of a cell: Markdown drops the backslash that escapes a
// punctuation mark.
const seen = (cell: string | undefined) => cell?.replace(/\\([!-/:-@[-`{-~])/g, '$1')

// The lines of the rule table, from its header to the blank line after it.
const ruleTableOf = (text: string | undefined) => {
  const lines = (text ?? '').split('\n')
  const start = lines.indexOf('| Rule | Written | Kept | Examples | Config |')
  const end = lines.indexOf('', start)
  return lines.slice(start, end === -1 ? undefined : end)
}

const adverbsRow = (text: string | undefined) => ruleTableOf(text).find(line => line.startsWith('| Newsroom.Adverbs |')) ?? ''

test('/prose-lint stats keeps an example with a pipe in its own cell', async ($, on) => {
  storeIn(on, withExamples('a | b'))
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats'))

  const [header] = ruleTableOf(ran.text)
  expect(cellsOf(adverbsRow(ran.text)).length).toBe(cellsOf(header ?? '').length)
})

test('/prose-lint stats shows an example with a pipe as Vale matched it', async ($, on) => {
  storeIn(on, withExamples('a | b'))
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats'))

  expect(seen(cellsOf(adverbsRow(ran.text))[3])).toBe('"a | b"')
})

test('/prose-lint stats keeps an example whose pipe has a backslash before it in its own cell, as Vale matched it', async ($, on) => {
  storeIn(on, withExamples('a \\| b'))
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats'))

  const [header] = ruleTableOf(ran.text)
  const cells = cellsOf(adverbsRow(ran.text))
  expect(cells.length).toBe(cellsOf(header ?? '').length)
  expect(seen(cells[3])).toBe('"a \\| b"')
})

test('/prose-lint coach hands Claude a config path with backslashes as written', async ($, on) => {
  const history = withExamples('just')
  history.set(STATS, { ...(history.get(STATS) as object), ruleConfigs: { 'Newsroom.Adverbs': ['C:\\repo\\.vale.ini'] } })
  storeIn(on, history)
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(adverbsRow(ran.text)).toContain('| C:\\repo\\.vale.ini |')
})

test('/prose-lint stats keeps an example Vale matched across a line break on its row, as one line', async ($, on) => {
  storeIn(on, withExamples('line\nbreak'))
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(stats('stats'))

  expect(cellsOf(adverbsRow(ran.text))).toEqual(['Newsroom.Adverbs', '2', '50%', '"line break"', 'bundled rules'])
})

test('/prose-lint coach keeps each row of its table as wide as the header, whatever its examples hold', async ($, on) => {
  storeIn(on, withExamples('a | b', 'line\nbreak'))
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  const [header = '', ...rows] = ruleTableOf(ran.text)
  // The delimiter row and the rule's row.
  expect(rows).toHaveLength(2)
  for (const row of rows) expect(cellsOf(row).length).toBe(cellsOf(header).length)
})

test('/prose-lint coach asks Claude, out of the user\'s sight, for up to three changes', async ($, on) => {
  storeIn(on, coachHistory())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.context?.join('\n')).toContain('Propose up to three changes')
  expect(ran.text).not.toContain('Propose')
})

test('/prose-lint coach starts a turn, so Claude proposes without the user asking again', async ($, on) => {
  const prompts: string[] = []
  on('prompt.submit', (_, e) => (prompts.push(e.text), { text: e.text }))
  storeIn(on, coachHistory())
  const clock = mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  await $.command.run(coach)
  await clock.settle()

  expect(prompts).toEqual(['Propose changes from the /prose-lint coach table.'])
})

test('/prose-lint coach tells Claude to apply only the changes the user picks', async ($, on) => {
  storeIn(on, coachHistory())
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.context?.join('\n')).toContain('Apply only the changes the user picks')
})

test('/prose-lint coach under 1,000 words says there is not enough writing yet', async ($, on) => {
  // 999 words: this session's 300 and 699 of another day's.
  const thin = coachHistory()
  thin.set('stats/2026-10-08/newsroom', { ...(thin.get('stats/2026-10-08/newsroom') as object), words: { docs: 699 } })
  storeIn(on, thin)
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.text).toBe(
    'prose-lint: not enough writing yet to coach from: 999 words in the last 30 days, and the coach needs 1,000.',
  )
})

test('/prose-lint coach under 1,000 words hands Claude nothing', async ($, on) => {
  storeIn(on, new Map([[STATS, { ...(coachHistory().get(STATS) as object) }]]))
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  const ran = await $.command.run(coach)

  expect(ran.context).toBeUndefined()
})

test('/prose-lint ./coach lints the folder named coach', async ($, on) => {
  const linted: string[] = []
  on('fs.stat', () => dir)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => {
    linted.push(e.argv.at(-1) ?? '')
    return isBundled(e.argv) ? vale([]) : noConfig
  })

  const ran = await $.command.run(stats('./coach'))

  expect(linted).toContain('/repo/./coach')
  expect(ran.text).toBe('prose-lint: no alerts found (bundled rules).')
})

// The test answers no fs or process call, so a coach that wrote a file or ran
// a command would fail; the store is the one place it could still write.
const coachChangesNothing = async ($: Engine, on: On, memory: Map<string, unknown>) => {
  const before = JSON.stringify([...memory])
  storeIn(on, memory)
  mock.clock(on, { now: NOON })
  on('session.id', () => ({ value: 's1' }))

  await $.command.run(coach)

  expect(JSON.stringify([...memory])).toBe(before)
}

test('/prose-lint coach changes nothing', ($, on) => coachChangesNothing($, on, coachHistory()))

test('/prose-lint coach under 1,000 words changes nothing', ($, on) =>
  coachChangesNothing($, on, new Map([[STATS, coachHistory().get(STATS)]])))

test("a session's start folds earlier days into one record per day and project", async ($, on) => {
  const day = (written: number) => ({
    configs: ['bundled rules'],
    words: { docs: 100 },
    rules: { 'AiTells.Dash': { docs: { written, fixed: written, kept: 0 } } },
    fixEdits: 1,
    examples: { 'AiTells.Dash': ['—'] },
  })
  const store = storeIn(
    on,
    new Map<string, unknown>([
      ['stats/2026-10-08/newsroom/s0', day(2)],
      ['stats/2026-10-08/newsroom/s9', day(3)],
      [STATS, day(1)],
    ]),
  )
  mock.clock(on, { now: NOON })
  on('command.register', () => ({ deny: 'not in this test' }))
  on('session.start', () => ({ cwd: '/work/newsroom' }))

  await $.session.start({ cwd: '/work/newsroom', surface: 'terminal', isInteractive: true }).catch(() => {})

  expect([...store.keys()].sort()).toEqual(['stats/2026-10-08/newsroom', STATS])
  expect(store.get('stats/2026-10-08/newsroom')).toMatchObject({
    words: { docs: 200 },
    rules: { 'AiTells.Dash': { docs: { written: 5, fixed: 5, kept: 0 } } },
    fixEdits: 2,
  })
})

test('a vale failure leaves the result alone', async ($, on) => {
  on('fs.stat', () => dir)
  on('process.run', () => failure('Runtime error', 'E100'))
  on('tool.call', { tool: 'Edit' }, () => ({ result: editRecord }))

  const ran = await $.tool.call(edit)

  expect(ran.context).toBeUndefined()
})

// A session in /repo where Vale finds the filler adverb alert in each file that
// holds that adverb. `files` are the files on disk, by path, read when the test
// runs. Without `hasVale`, Vale can't start. `ran` holds each Bash command that
// got past the mod, `linted` each text Vale read.
const bash = (on: On, files: Record<string, string>, { hasVale = true } = {}) => {
  const ran: string[] = []
  const linted: { argv: readonly string[]; cwd?: string; text?: string }[] = []
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.stat', (_, e) =>
    e.path in files ? { value: { kind: 'file' as const, size: 0, mtimeMs: 0, isLink: false } } : { deny: 'ENOENT' },
  )
  on('fs.read', (_, e) => (e.path in files ? { value: files[e.path]! } : { deny: 'ENOENT' }))
  on('process.run', (_, e) => {
    if (!hasVale) return { deny: 'ENOENT' }
    if (!isBundled(e.argv)) return noConfig
    linted.push({ argv: e.argv, cwd: e.init?.cwd, text: e.init?.stdin })
    return vale(e.init?.stdin?.includes('just') ? [alert(1, 'just')] : [])
  })
  on('tool.call', { tool: 'Bash' }, (_, e) => {
    ran.push(e.command)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  return { ran, linted }
}

test('a command whose --body-file has an alert does not run', async ($, on) => {
  const { ran } = bash(on, { '/tmp/body.md': 'It just works.' })

  const result = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Do it" --body-file /tmp/body.md' })

  expect(result.deny).toBeDefined()
  expect(ran).toEqual([])
})

test("a refused command hands Claude the note with the file's alert", async ($, on) => {
  bash(on, { '/tmp/body.md': 'It just works.' })

  const result = await $.tool.call({ tool: 'Bash', command: 'gh pr create --body-file /tmp/body.md' })

  expect(result.deny).toContain("- 1:1 Filler adverb 'just': let the verb carry it.")
})

test('a refused command runs when Claude sends it again and its file is the same', async ($, on) => {
  const { ran } = bash(on, { '/tmp/body.md': 'It just works.' })
  const command = 'gh pr create --body-file /tmp/body.md'

  await $.tool.call({ tool: 'Bash', command })
  const again = await $.tool.call({ tool: 'Bash', command })

  expect(again.deny).toBeUndefined()
  expect(ran).toEqual([command])
})

test('a refused command whose file changed and still has an alert does not run', async ($, on) => {
  const files = { '/tmp/body.md': 'It just works.' }
  const { ran } = bash(on, files)
  const command = 'gh pr create --body-file /tmp/body.md'

  await $.tool.call({ tool: 'Bash', command })
  files['/tmp/body.md'] = 'It still just works.'
  const again = await $.tool.call({ tool: 'Bash', command })

  expect(again.deny).toContain("- 1:1 Filler adverb 'just'")
  expect(ran).toEqual([])
})

test('the first of two refused commands runs when Claude sends it again', async ($, on) => {
  const { ran } = bash(on, { '/tmp/a.md': 'It just works.', '/tmp/b.md': 'It just fails.' })
  const first = 'gh issue comment 1 --body-file /tmp/a.md'

  await $.tool.call({ tool: 'Bash', command: first })
  await $.tool.call({ tool: 'Bash', command: 'gh issue comment 2 --body-file /tmp/b.md' })
  const again = await $.tool.call({ tool: 'Bash', command: first })

  expect(again.deny).toBeUndefined()
  expect(ran).toEqual([first])
})

test('a houston command whose --body-file has no alerts runs', async ($, on) => {
  const { ran, linted } = bash(on, { '/tmp/report.md': 'It works.' })
  const command = 'houston pr report 7 --body-file /tmp/report.md'

  const result = await $.tool.call({ tool: 'Bash', command })

  expect(linted.map(run => run.text)).toEqual(['It works.'])
  expect(result.deny).toBeUndefined()
  expect(ran).toEqual([command])
})

test('a command whose --body-file does not exist yet is refused, with the advice to write it in an earlier command', async ($, on) => {
  const { ran } = bash(on, {})

  const result = await $.tool.call({ tool: 'Bash', command: 'gh pr create --body-file /tmp/body.md' })

  expect(result.deny).toContain('/tmp/body.md')
  expect(result.deny).toContain('earlier command')
  expect(ran).toEqual([])
})

test('a Bash command without --body-file runs with no lint', async ($, on) => {
  const { ran, linted } = bash(on, { '/tmp/body.md': 'It just works.' })

  await $.tool.call({ tool: 'Bash', command: 'cat /tmp/body.md' })

  expect(linted).toEqual([])
  expect(ran).toEqual(['cat /tmp/body.md'])
})

for (const [what, files] of [
  ['exists', { '/tmp/body.md': 'It just works.' }],
  ['does not exist', {}],
] as const) {
  test(`without Vale, a command whose --body-file ${what} runs`, async ($, on) => {
    const { ran } = bash(on, files, { hasVale: false })
    const command = 'gh pr create --body-file /tmp/body.md'

    const result = await $.tool.call({ tool: 'Bash', command })

    expect(result.deny).toBeUndefined()
    expect(ran).toEqual([command])
  })
}

// What these files hold now isn't what the command would post.
for (const command of [
  'gh pr create --body-file "$BODY"',
  'gh pr create --body-file -',
  "cat > /tmp/body.md <<'EOF'\nIt just works.\nEOF\ngh pr create --body-file /tmp/body.md",
  'cd /tmp && date > body.md && gh pr create --body-file /tmp/body.md',
]) {
  test(`${JSON.stringify(command)} is refused once`, async ($, on) => {
    const { ran } = bash(on, { '/tmp/body.md': 'It works.' })

    const result = await $.tool.call({ tool: 'Bash', command })
    await $.tool.call({ tool: 'Bash', command })

    expect(result.deny).toContain('earlier command')
    expect(ran).toEqual([command])
  })
}

test("a --body-file lints as Markdown from the session's folder, wherever the file is", async ($, on) => {
  const { linted } = bash(on, { '/tmp/body': 'It works.' })

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --body-file /tmp/body' })

  expect(linted.map(run => [run.argv.includes('--ext=.md'), run.cwd, run.text])).toEqual([[true, '/repo', 'It works.']])
})

// Every way a command writes the flag reaches the file, and a mention of the
// flag in other text doesn't.
for (const [command, read] of [
  ['gh issue comment 1 --body-file=notes.md', ['Notes.']],
  ['gh pr create \\\n  --title "Fix #12" \\\n  --body-file "/tmp/my body.md"', ['Body.']],
  ["# Don't merge yet\ngh pr create --body-file notes.md --title 'Do it'", ['Notes.']],
  ['gh issue comment 1 --body-file notes.md && gh issue comment 2 --body-file "/tmp/my body.md"', ['Notes.', 'Body.']],
  ['gh issue comment 1 --body-file notes.md && rm notes.md && gh issue comment 2 --body-file "/tmp/my body.md"', ['Notes.', 'Body.']],
  ['# Post notes.md\ngh issue comment 1 --body-file notes.md', ['Notes.']],
  ['cat notes.md && gh issue create --title "Rework notes.md" --body-file notes.md', ['Notes.']],
  ['url=`gh issue comment 1 --body-file notes.md`', ['Notes.']],
  ['grep -rn -- "--body-file notes.md" skills', []],
  ["cat > guide.md <<'EOF'\nIt doesn't read --body-file notes.md\nEOF", []],
] as const) {
  test(`${JSON.stringify(command)} lints ${read.length === 0 ? 'nothing' : read.join(' and ')}`, async ($, on) => {
    const { ran, linted } = bash(on, { '/repo/notes.md': 'Notes.', '/tmp/my body.md': 'Body.' })

    await $.tool.call({ tool: 'Bash', command })

    expect(linted.map(run => run.text)).toEqual([...read])
    expect(ran).toEqual([command])
  })
}

test('a command that writes its own --body-file is refused again once that file has changed', async ($, on) => {
  const files: Record<string, string> = {}
  const { ran } = bash(on, files)
  const command = './report > /tmp/body.md && gh issue comment 1 --body-file /tmp/body.md'

  await $.tool.call({ tool: 'Bash', command })
  await $.tool.call({ tool: 'Bash', command })
  files['/tmp/body.md'] = 'It works.'
  const later = await $.tool.call({ tool: 'Bash', command })

  expect(later.deny).toContain('earlier command')
  expect(ran).toEqual([command])
})

test('a command with thousands of << that open no heredoc runs without a wait', async ($, on) => {
  const { ran } = bash(on, {})
  const command = `python3 -c "${'x = 1 << shift\n'.repeat(4000)}"`

  const start = Date.now()
  await $.tool.call({ tool: 'Bash', command })

  expect(Date.now() - start).toBeLessThan(1000)
  expect(ran).toEqual([command])
})

test('a command whose path is a variable is refused again after the resend that ran', async ($, on) => {
  const { ran } = bash(on, {})
  const command = 'houston pr report 7 --body-file "$TMPDIR/report.md"'

  await $.tool.call({ tool: 'Bash', command })
  await $.tool.call({ tool: 'Bash', command })
  const later = await $.tool.call({ tool: 'Bash', command })

  expect(later.deny).toContain('earlier command')
  expect(ran).toEqual([command])
})
