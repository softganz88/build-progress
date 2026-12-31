import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { checksIn, covers, failedTests, isAbout, isCheckCommand, looksFailed, verdictOf, writesFiles } from '../hooks/checks'
import { cellTrack, track } from '../hooks/draw'
import { parseProgress } from '../hooks/parse'

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const
const pane = (bodyColumns = 46, placement: 'dock' | 'inline' | 'widget' = 'dock') =>
  ({
    plugin: 'build-progress',
    component: 'Pane',
    requestId: 'build-progress',
    props: { title: 'Build progress', isFocused: false, bodyColumns, placement, scroll: { offset: 0, bodyRows: 40 }, view: {} },
  }) as const
const PLAN = 'mcp__ccd_turn__update_plan'

/** Stands for the engine: files from `files`, tool answers from `answers`. */
const engine = (on: On, files: Record<string, string> = {}, isIntroduced = true, root = '/p', cwd = root) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  type Answer = { text: string; isError?: true; takes?: number; result?: object }
  // A list holds one answer for each time that the command runs.
  const answers: Record<string, Answer | Answer[]> = {}
  mock.store(on, isIntroduced ? { isIntroduced: true } : {})
  on('command.register', () => ({ value: { command: 'progress' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.root', () => ({ value: root }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.stat', (_, e) => {
    const text = files[e.path.slice(3)]
    if (text === undefined) throw new Error('failed: ENOENT')
    return { value: { kind: 'file', size: text.length, mtimeMs: text.length, isLink: false } }
  })
  on('fs.read', (_, e) => ({ value: files[e.path.slice(3)] ?? '' }))
  on('fs.exists', (_, e) => ({ value: files[e.path.slice(3)] !== undefined }))
  on('fs.list', (_, e) => {
    const inside = Object.keys(files).filter(file => `/p/${file}`.startsWith(`${e.path}/`)).map(file => `/p/${file}`.slice(e.path.length + 1))
    const kindOf = (name: string) => (inside.includes(name) ? 'file' : 'dir') as 'file' | 'dir'
    return { value: [...new Set(inside.map(file => file.split('/')[0] ?? ''))].map(name => ({ name, kind: kindOf(name), size: 100, mtimeMs: 0 })) as never }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  let id = 0
  on('tool.call', async (_, e) => {
    const known = answers[String((e as { command?: string }).command)] ?? answers[e.tool]
    const said = (Array.isArray(known) ? known.shift() : known) ?? { text: '' }
    if (said.takes) await clock.advance(said.takes)
    if (said.isError) return { isError: true, result: said.text, text: said.text } as never
    if (e.tool === 'TaskCreate') return { result: { task: { id: String(++id), subject: '' } } } as never
    return { result: said.result ?? {}, text: said.text } as never
  })
  return { clock, answers }
}
const START = { cwd: '/p', surface: 'desktop', isInteractive: true } as const
const call = ($: { tool: { call: unknown } }, tool: string, args: object = {}) =>
  ($.tool.call as (e: object) => Promise<unknown>)({ tool, ...args })
const items = (...rows: [string, string][]) => ({ items: rows.map(([content, status]) => ({ content, status })) })

describe('parsing', () => {
  test('checkboxes: phases, marks, blocked reasons, checks, no nested or fenced', () => {
    const { steps, isLog } = parseProgress(
      '# App\n## One\n- [x] A thing\n  - [ ] detail\n- [~] B\n## Two\n- [ ] C (check: `pnpm test`)\n- [ ] D — blocked: no key\n- [!] E\n```\n- [ ] no\n```\n## Out of scope\n- [ ] never\n',
    )
    expect(isLog).toBe(false)
    expect(steps.map(s => [s.phase, s.title, s.claim, s.note ?? ''])).toEqual([
      ['One', 'A thing', 'done', ''],
      ['One', 'B', 'current', ''],
      ['Two', 'C', 'todo', ''],
      ['Two', 'D', 'blocked', 'no key'],
      ['Two', 'E', 'blocked', ''],
    ])
    expect(steps[2]?.checks).toEqual(['pnpm test'])
  })

  test('a step can be blocked before or after its check', () => {
    const read = (line: string) => parseProgress(line).steps.map(s => [s.title, s.claim, s.note ?? '', s.checks])[0]
    const blocked = ['C', 'blocked', 'no key', ['npm test']]
    expect(read('- [~] C — blocked: no key (check: `npm test`)')).toEqual(blocked)
    expect(read('- [~] C (check: `npm test`) — blocked: no key')).toEqual(blocked)
    expect(read('- [ ] C (check: `npm test`) - blocked: no key')).toEqual(blocked)
    expect(read('- [ ] C (check: `npm test`) (blocked: no key)')).toEqual(blocked)
    expect(read('- [ ] C (check: `npm test` — blocked: no key)')).toEqual(blocked)
    expect(read('- [ ] C — check: `npm test` — blocked: no key')).toEqual(blocked)
    expect(read('- [!] C (check: `npm test`) — blocked: no key')).toEqual(blocked)
    expect(read('- [ ] C (check: `npm test`) — blocked')).toEqual(['C', 'blocked', '', ['npm test']])
  })

  test('but not once it is done, or when only its check speaks of it', () => {
    const read = (line: string) => parseProgress(line).steps.map(s => [s.title, s.claim, s.note ?? '', s.checks])[0]
    expect(read('- [x] C (check: `npm test`) — blocked: no key')).toEqual(['C', 'done', '', ['npm test']])
    expect(read('- [ ] C (check: `grep -c "(a) - blocked: b" log.txt`)')).toEqual(['C', 'todo', '', ['grep -c "(a) - blocked: b" log.txt']])
    expect(read('- [ ] C (check: a private address is blocked)')).toEqual(['C', 'todo', '', []])
    expect(read('- [~] C (check: `npm test`) — no longer blocked')).toEqual(['C', 'current', '', ['npm test']])
  })

  test('tables: a step and a status column; acceptance tables are left out', () => {
    const { steps } = parseProgress(
      '## Slices\n| # | Slice | Status | Verified in app |\n|---|---|---|---|\n| 1 | Shell | done | yes |\n| 2 | Data | done | no |\n| 3 | List | in progress | |\n\n## AC\n| AC | Status |\n|---|---|\n| 1.1 | pass |\n',
    )
    expect(steps.map(s => [s.title, s.claim, s.isProven ?? false, s.isUnproven ?? false])).toEqual([
      ['Shell', 'done', true, false],
      ['Data', 'done', false, true],
      ['List', 'current', false, false],
    ])
  })

  test('feature tables drop the slug and keep the blocker', () => {
    const { steps } = parseProgress(
      '| Feature | Status | Note |\n|---|---|---|\n| f01-empty — Empty state | passing | |\n| f19-seed — Demo seed | blocked | test defect |\n| f20-x — Later one | failing | |\n',
    )
    expect(steps.map(s => [s.title, s.claim, s.note ?? ''])).toEqual([
      ['Empty state', 'done', ''],
      ['Demo seed', 'blocked', 'test defect'],
      ['Later one', 'todo', ''],
    ])
  })

  test('gate lines are a log', () => {
    const { isLog, steps } = parseProgress('p0/intake | a1 | - | - | PASS\np4/01-import | b2 | LOW | 1 | PASS\n')
    expect(isLog).toBe(true)
    expect(steps.map(s => [s.phase, s.title])).toEqual([['Phase 0', 'intake'], ['Phase 4', 'import']])
  })
})

test('which commands are checks, failures and writes', () => {
  for (const c of ['pnpm test', 'cd app && cargo clippy -- -D warnings', 'CI=1 npx vitest run | tail -5', './scripts/check.sh', 'npm run build', 'pnpm --filter web run lint', 'python3 -m pytest -q'])
    expect([c, isCheckCommand(c)]).toEqual([c, true])
  for (const c of ['cat tests/a.ts', 'grep -r test src', 'git commit -m "test"', 'ls build', 'npm install'])
    expect([c, isCheckCommand(c)]).toEqual([c, false])
  expect(looksFailed('3 passed, 1 failed')).toBe(true)
  expect(looksFailed('12 passed, 0 failed')).toBe(false)
  expect(looksFailed('# pass 3\n# fail 2\n')).toBe(true)
  expect(looksFailed('ℹ fail 0\n')).toBe(false)
  expect(['3 passed, 1 failed', 'ℹ fail 2\n', 'error: nope'].map(failedTests)).toEqual([1, 2, 0])
  expect(writesFiles('sed -i s/a/b/ x.ts')).toBe(true)
  expect(writesFiles('echo hi > src/a.ts')).toBe(true)
  expect(writesFiles('ls 2>/dev/null; x 2>&1')).toBe(false)
})

test('a comment is no part of a check, and runs none', () => {
  const RUNS: [string, string[]][] = [
    ['npm test # 6', ['npm test']],
    ['npm test 2>&1 | tail -3 # all of it', ['npm test']],
    ["npm test # don't stop\nnpm run lint # it's quick", ['npm test', 'npm run lint']],
    ['# first; npm run lint\nnpm test;# then && npm run build', ['npm test']],
    ['ls # later: a; npm test', []],
    // These are no comments.
    ['npm test -- a#b', ['npm test -- a#b']],
    ['npm test -- "a # b"', ['npm test -- "a # b"']],
    ['echo "$(grep " # " a.sh)"; npm test', ['npm test']],
    ["echo $'it\\'s # x'; npm test", ['npm test']],
  ]
  for (const [command, runs] of RUNS) expect([command, checksIn(command)]).toEqual([command, runs])
})

test('a step that changed files is done only once a check passes after it', async ($, on) => {
  const { clock, answers } = engine(on)
  answers['pnpm test'] = { text: 'Exit code 1\n1 failed', isError: true }
  await $.session.start(START)
  await call($, PLAN, items(['Read', 'in_progress'], ['Write it', 'pending'], ['Ship', 'pending']))
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  const has = async (text: RegExp) => (await ui.find({ type: 'Text', text })) !== undefined
  const count = async () => {
    const alts = (await ui.findAll({ type: 'Svg' })).map(s => String(s.props.alt))
    return alts.find(alt => alt.endsWith('steps done'))?.replace(' steps done', '')
  }

  await clock.advance(65_000)
  expect(await has(/^1:05$/)).toBe(true)

  // No files changed: done on Claude's word.
  await call($, PLAN, { advance: true })
  expect(await count()).toBe('1 of 3')

  await call($, 'Edit', { file_path: '/p/a.ts' })
  await clock.advance(1000)
  await call($, PLAN, { advance: true })
  expect(await count()).toBe('1 of 3')
  expect(await has(/no passing check seen/)).toBe(true)

  await call($, 'Bash', { command: 'pnpm test' })
  expect(await count()).toBe('1 of 3')
  expect(await has(/^1 test failed$/)).toBe(true)

  // A zero exit that hides a failure is no pass.
  answers['pnpm test'] = { text: '2 failed' }
  await call($, 'Bash', { command: 'pnpm test' })
  expect(await count()).toBe('1 of 3')

  answers['pnpm test'] = { text: '9 passed' }
  await call($, 'Bash', { command: 'pnpm test' })
  expect(await count()).toBe('2 of 3')
  await call($, 'mcp__ccd_turn__wrap_up', { recap: 'x' })
  expect(await count()).toBe('3 of 3')
  await ui.unmount()
})

test('wrapping up ends the list, unless work is left', async ($, on) => {
  engine(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  const count = async () =>
    (await ui.findAll({ type: 'Svg' })).map(s => String(s.props.alt)).find(alt => alt.endsWith('steps done'))
  const after = async (end: object, last = 'Summarize') => {
    await call($, PLAN, items(['Search', 'in_progress'], ['Read', 'pending'], [last, 'pending']))
    await call($, PLAN, { advance: true })
    await call($, 'mcp__ccd_turn__wrap_up', { recap: 'x', ...end })
    return count()
  }
  // Claude never started the last step, as in a real search session.
  expect(await after({})).toBe('3 of 3 steps done')
  expect(await after({ ask: 'Which fix first?' })).toBe('2 of 3 steps done')
  expect(await after({ ask: 'Is it light?', blocked: true })).toBe('1 of 3 steps done')
  expect(await after({}, 'Sign (blocked: no key)')).toBe('2 of 3 steps done')
  // A last step that changed files still waits for its check.
  await call($, PLAN, items(['Write', 'in_progress']))
  await call($, 'Edit', { file_path: '/p/a.ts' })
  await call($, 'mcp__ccd_turn__wrap_up', { recap: 'x' })
  expect(await count()).toBe('0 of 1 steps done')
  await ui.unmount()
})

test('TaskCreate and TaskUpdate make a list too', async ($, on) => {
  engine(on)
  await $.session.start(START)
  await call($, 'TaskCreate', { subject: 'One', description: '' })
  await call($, 'TaskCreate', { subject: 'Two (blocked: no key)', description: '' })
  await call($, 'TaskUpdate', { taskId: '1', status: 'completed' })
  const ui = await $.ui.mount({ ...pane(), surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^of 2 steps$/ }))?.text).toBe('of 2 steps')
  expect((await ui.find({ type: 'Text', text: /^1 needs you$/ }))?.props.color).toBe('error')
  expect(await ui.find({ type: 'Text', text: /^no key$/ })).toBeDefined()
  await ui.unmount()
})

test('a progress file wins, updates live, and needs its named check', async ($, on) => {
  const files: Record<string, string> = { 'WORK.md': 'Just prose.', 'docs/PROGRESS.md': '## A\n- [x] Old\n- [ ] New (check: `cargo test`)\n## B\n- [ ] Last\n' }
  const { clock } = engine(on, files)
  await $.session.start(START)
  await call($, PLAN, items(['From Claude', 'in_progress']))
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  const has = async (text: RegExp) => (await ui.find({ type: 'Text', text })) !== undefined
  const count = async () =>
    (await ui.findAll({ type: 'Svg' })).map(x => String(x.props.alt)).find(alt => alt.endsWith('steps done'))
  expect(await count()).toBe('1 of 3 steps done')
  expect(await has(/From Claude/)).toBe(false)

  files['docs/PROGRESS.md'] = '## A\n- [x] Old\n- [x] New (check: `cargo test`)\n## B\n- [ ] Last one\n'
  await clock.advance(3000)
  expect(await has(/Last one/)).toBe(true)
  expect(await count()).toBe('1 of 3 steps done')
  await call($, 'Bash', { command: 'pnpm lint' })
  expect(await count()).toBe('1 of 3 steps done')
  await call($, 'Bash', { command: 'cargo test' })
  expect(await count()).toBe('2 of 3 steps done')
  await ui.unmount()
})

test('a failing check counts its attempts and says what Claude is doing', async ($, on) => {
  const { clock, answers } = engine(on)
  await $.session.start(START)
  await call($, PLAN, items(['Build it', 'in_progress'], ['Ship', 'pending']))
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  const has = async (text: RegExp) => (await ui.find({ type: 'Text', text })) !== undefined
  await call($, 'Edit', { file_path: '/p/src/grid.ts' })
  expect(await has(/^Editing grid\.ts$/)).toBe(true)
  await clock.advance(1000)
  answers['pnpm test'] = { text: 'Exit code 1\n2 failed', isError: true }
  await call($, 'Bash', { command: 'pnpm test', description: 'Run the tests' })
  expect(await has(/^2 tests failed\. Fixing, attempt 1$/)).toBe(true)
  await clock.advance(1000)
  await call($, 'Bash', { command: 'pnpm test' })
  expect(await has(/attempt 2$/)).toBe(true)
  const line = await $.ui.mount({ ...pane(28), surface: 'vscode' })
  expect((await line.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['Build it', '0:02', 'Check failed', '0/2'])
  await line.unmount()
  answers['pnpm test'] = { text: '9 passed' }
  await call($, 'Bash', { command: 'pnpm test', description: 'Run the tests' })
  expect(await has(/failed/)).toBe(false)
  expect(await has(/^Run the tests$/)).toBe(true)
  await ui.unmount()
})

test("a step's clock starts when its first command does", async ($, on) => {
  const { answers } = engine(on, { 'WORK.md': '- [ ] One\n- [ ] Two\n' })
  await $.session.start(START)
  answers['pnpm test'] = { text: '', takes: 30_000 }
  await call($, 'Bash', { command: 'pnpm test', description: 'Run the tests' })
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^0:30$/ })).toBeDefined()
  await ui.unmount()
})

test('a build without checks does not claim that they passed', async ($, on) => {
  engine(on)
  await $.session.start(START)
  await call($, PLAN, items(['Read', 'completed']))
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^All steps done$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /checks passed/ })).toBeUndefined()
  await ui.unmount()
})

test('the bar has one segment per step, also when steps outnumber cells', () => {
  const done = (n: number) => Array.from({ length: n }, () => 'done' as const)
  expect(track([done(3), done(4)]).match(/<rect/g)).toHaveLength(7)
  expect(track([done(200)])).not.toContain('width="-')
  for (const phases of [[done(3), done(4)], [done(68)], [done(1)]])
    expect(cellTrack(phases, 42).map(c => c.text).join('')).toHaveLength(42)
})

test('plays its three states, then switches to live; finished phases open on a press; one line when narrow', async ($, on) => {
  const { clock } = engine(on, {}, false)
  await $.session.start(START)
  const texts = async (surface: (typeof SURFACES)[number], columns = 46) => {
    const ui = await $.ui.mount({ ...pane(columns), surface })
    const all = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    await ui.unmount()
    return all
  }
  const scenes: [string[], string[]][] = [
    [['1 needs you', 'Foundations, 3 steps', '31:36', 'Writing the arrow-key handler', '1:52', 'Needs your signing key'], ['Keyboard navigation', '1:52', '1 needs you', '7/12']],
    [['5 left', '2 tests failed. Fixing, attempt 2 of 3', '4:31'], ['Keyboard navigation', '4:31', 'Check failed', '7/12']],
    [['All checks passed', 'Release, 2 steps', '5:24', 'Total build time', '1:04:00'], ['Build finished', '1:04:00', '12/12']],
  ]
  for (const [full, narrow] of scenes) {
    for (const surface of SURFACES) {
      const all = await texts(surface)
      for (const text of [...full, 'of 12 steps']) expect([surface, all]).toEqual([surface, expect.arrayContaining([text])])
      const line = await texts(surface, 28)
      expect(surface === 'terminal' ? line.slice(1) : line).toEqual(narrow)
    }
    await clock.advance(12_000)
  }
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Full-text search/ })).toBeUndefined()
  await ui.press({ key: 'phase:1:Core' })
  expect(await ui.find({ type: 'Text', text: /Full-text search/ })).toBeDefined()
  await ui.press({ key: 'phase:1:Core' })
  expect(await ui.find({ type: 'Text', text: /Full-text search/ })).toBeUndefined()
  await ui.press({ key: 'live' })
  expect(await ui.find({ type: 'Text', text: /No steps yet/ })).toBeDefined()
  await ui.unmount()
})

/** Runs tool calls and gives the state of each step, from its icon. */
const played = async ($: Parameters<typeof call>[0] & { session: any; ui: any }, on: On, calls: [string, object?][], answers = {}, cwd = '/p', files: Record<string, string> = {}) => {
  const its = engine(on, files, true, '/p', cwd)
  Object.assign(its.answers, answers)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  for (const [tool, args] of calls) {
    await call($, tool, args)
    await its.clock.advance(10)
  }
  const icons = (await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))
  const texts = (await ui.findAll({ type: 'Text' })).map((s: any) => String(s.text))
  await ui.unmount()
  return { icons, texts }
}
const RUN: [string, object?][] = [['TaskCreate', { subject: 'Run' }], ['TaskCreate', { subject: 'Next' }]]
const START_1: [string, object] = ['TaskUpdate', { taskId: '1', status: 'in_progress' }]
const DONE_1: [string, object] = ['TaskUpdate', { taskId: '1', status: 'completed' }]
const EDIT: [string, object] = ['Edit', { file_path: '/p/a.ts' }]
const bash = (command: string): [string, object] => ['Bash', { command }]
const FAILS = { text: 'Exit code 1\nℹ pass 0\nℹ fail 1', isError: true }

describe('a failing check never shows ✓', () => {
  test('on a step that changed no files', async ($, on) => {
    const { icons } = await played($, on, [...RUN, START_1, bash('node --test'), DONE_1], { 'node --test': FAILS })
    expect(icons).toEqual(['failed', 'todo'])
  })
  test('when another kind of check passes after it', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash('node --test'), bash('npm run lint'), DONE_1]
    expect((await played($, on, calls, { 'node --test': FAILS })).icons).toEqual(['failed', 'todo'])
  })
  test('when the same kind passes on another file; the failed one passing clears it', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash('node --test b.test.mjs'), bash('node --test a.test.mjs'), DONE_1]
    const { icons } = await played($, on, calls, { 'node --test b.test.mjs': FAILS })
    expect(icons).toEqual(['failed', 'todo'])
  })
  test('when all of that kind passes later, it is mended', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash('node --test b.test.mjs'), bash('npm test'), DONE_1]
    expect((await played($, on, calls, { 'node --test b.test.mjs': FAILS })).icons).toEqual(['done', 'todo'])
  })
  test('when it passed before', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash('npm test'), bash('node --test'), DONE_1]
    expect((await played($, on, calls, { 'node --test': FAILS })).icons).toEqual(['failed', 'todo'])
  })
  test('on a step that was never marked as started', async ($, on) => {
    const { icons } = await played($, on, [...RUN, EDIT, bash('node --test'), DONE_1], { 'node --test': FAILS })
    expect(icons).toEqual(['failed', 'todo'])
  })
})

describe('no ✓ without a check that passed', () => {
  test('files changed while no step was in progress', async ($, on) => {
    expect((await played($, on, [...RUN, EDIT, DONE_1])).icons).toEqual(['unchecked', 'todo'])
  })
  test('the step was reworded after its files changed', async ($, on) => {
    const calls: [string, object?][] = [
      [PLAN, items(['Write a', 'in_progress'], ['Next', 'pending'])],
      EDIT,
      [PLAN, items(['Write a.ts', 'in_progress'], ['Next', 'pending'])],
      [PLAN, { advance: true }],
    ]
    expect((await played($, on, calls)).icons).toEqual(['unchecked', 'current'])
  })
  test('the command only mentions a check', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash("cat > ci.sh <<'E'\nnpm test\nE"), bash('git commit -m "wip; npm test later"'), DONE_1]
    expect((await played($, on, calls)).icons).toEqual(['unchecked', 'todo'])
  })
  test('the exit code and the result are hidden', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash('node --test 2>&1 | tail -1'), DONE_1]
    const { icons } = await played($, on, calls, { 'node --test 2>&1 | tail -1': { text: '# duration_ms 40' } })
    expect(icons).toEqual(['unchecked', 'todo'])
  })
  test('the output is hidden but the exit code is printed', async ($, on) => {
    const hidden = 'node --test > /dev/null 2>&1; echo "exit $?"'
    const calls = [...RUN, START_1, EDIT, bash(hidden), DONE_1]
    expect((await played($, on, calls, { [hidden]: { text: 'exit 1' } })).icons).toEqual(['failed', 'todo'])
  })
  test('the check was moved to the background', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash('node --test'), DONE_1]
    const moved = { text: 'Command running in background with ID: b1', result: { backgroundTaskId: 'b1' } }
    expect((await played($, on, calls, { 'node --test': moved })).icons).toEqual(['unchecked', 'todo'])
  })
})

describe('commands that only look like a pass', () => {
  const after = async ($: any, on: On, command: string, text: string, first: [string, object][] = []) =>
    (await played($, on, [...RUN, START_1, EDIT, ...first, bash(command), DONE_1], { [command]: { text }, 'node tests/a.test.js': FAILS })).icons
  test('npm ci installs', async ($, on) => {
    expect(await after($, on, 'npm ci', 'added 90 packages')).toEqual(['unchecked', 'todo'])
  })
  test('a check left running with &', async ($, on) => {
    expect(await after($, on, 'npm test > log.txt 2>&1 &', '')).toEqual(['unchecked', 'todo'])
  })
  test('a first check whose exit code the next one replaces', async ($, on) => {
    expect(await after($, on, 'npm test > /dev/null; npm run lint', '')).toEqual(['unchecked', 'todo'])
  })
  test('another test script than the one that failed', async ($, on) => {
    expect(await after($, on, 'node tests/b.test.js', '', [bash('node tests/a.test.js')])).toEqual(['failed', 'todo'])
  })
  test('a type check that prints nothing through head did pass', async ($, on) => {
    expect(await after($, on, 'tsc --noEmit 2>&1 | head -20', '')).toEqual(['done', 'todo'])
  })
})

test('a check that fails after the last step takes back "All checks passed"', async ($, on) => {
  const calls: [string, object?][] = [RUN[0]!, START_1, bash('npm test'), DONE_1]
  expect((await played($, on, calls)).texts).toContain('All checks passed')
})
test('the same, with the failure', async ($, on) => {
  const calls: [string, object?][] = [RUN[0]!, START_1, bash('npm test'), DONE_1, bash('node --test')]
  const { texts } = await played($, on, calls, { 'node --test': FAILS })
  expect(texts).not.toContain('All checks passed')
  expect(texts).toContain('Check failed')
})

test('a step added in place of a dropped one starts its own clock', async ($, on) => {
  const { clock } = engine(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  await call($, PLAN, items(['Old', 'in_progress'], ['Next', 'pending']))
  await clock.advance(60_000)
  await call($, PLAN, items(['Next', 'in_progress'], ['New', 'pending']))
  await call($, PLAN, { advance: true })
  expect(await ui.find({ type: 'Text', text: /^1:0/ })).toBe(undefined)
  await ui.unmount()
})

test('a refused command is not a failed check', async ($, on) => {
  const refused = { text: "The user doesn't want to proceed with this tool use.", isError: true }
  const { icons } = await played($, on, [...RUN, START_1, bash('npm test')], { 'npm test': refused })
  expect(icons).toEqual(['current', 'todo'])
})

test('a script that only reads does not wait for a check', async ($, on) => {
  const calls = [...RUN, START_1, bash("awk '$3 > 5' data.csv"), bash("python3 - <<'E'\nif a > b: print(1)\nE"), DONE_1]
  expect((await played($, on, calls)).icons).toEqual(['done', 'todo'])
})

test('two steps in progress both show as current', async ($, on) => {
  const { icons } = await played($, on, [...RUN, START_1, ['TaskUpdate', { taskId: '2', status: 'in_progress' }]])
  expect(icons).toEqual(['current', 'current'])
})

test('a resume brings the list back: every write is kept with the conversation', async ($, on) => {
  const kept: unknown[] = []
  on('state.set', { plugin: 'build-progress', key: 'board' } as never, (_: unknown, e: any, next: any) => {
    kept.push(e.lasts)
    return next(e)
  })
  await played($, on, [...RUN, START_1, EDIT, bash('npm test'), DONE_1])
  expect(kept.length > 0).toBe(true)
  expect(kept.every(lasts => lasts === 'transcript')).toBe(true)
})

test('after /clear the progress file shows again', async ($, on) => {
  const { clock } = engine(on, { 'WORK.md': '- [~] Write the parser\n- [ ] Publish\n' })
  // Stands for /clear: the board reads as never written, until the next write.
  let isCleared = false
  const BOARD = { plugin: 'build-progress', key: 'board' } as never
  on('state.get', BOARD, (_: unknown, e: any, next: any) =>
    isCleared ? { value: { value: undefined, version: 0 } } : next(e),
  )
  on('state.set', BOARD, (_: unknown, e: any, next: any) => {
    isCleared = false
    return next(e)
  })
  await $.session.start(START)
  isCleared = true
  await clock.advance(2000)
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Write the parser$/ })).not.toBe(undefined)
  await ui.unmount()
})

// The scroll itself needs a real window: the kit has no `ui.scroll`.
test('a long plan scrolls under a count that stays put', async ($, on) => {
  engine(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...pane(), surface: 'terminal' })
  const plan = Array.from({ length: 40 }, (_, i): [string, string] => [
    `Step ${i + 1}`,
    i < 25 ? 'completed' : i === 25 ? 'in_progress' : 'pending',
  ])
  await call($, PLAN, items(...plan))
  const list = (await ui.findAll({ type: 'Box' })).find((box: any) => box.props.overflowY === 'scroll') as any
  expect(/Step 26/.test(list?.text ?? '')).toBe(true)
  expect(/of 40 steps/.test(list?.text ?? '')).toBe(false)
  expect((await ui.findAll({ type: 'Box' })).some((box: any) => (box.key ?? box.props.key) === 'step:Step 26')).toBe(true)
  await ui.unmount()
})

test('off the terminal a long plan folds its earlier finished steps, so the current one is near the top', async ($, on) => {
  engine(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  const words = async () => (await ui.findAll({ type: 'Text' })).map((text: any) => String(text.text))
  const plan = (length: number, at: number) =>
    items(
      ...Array.from({ length }, (_, i): [string, string] => [
        `Step ${i + 1}`,
        i < at ? 'completed' : i === at ? 'in_progress' : 'pending',
      ]),
    )
  await call($, PLAN, plan(40, 25))
  // No times: these steps were done before they were seen.
  expect((await words()).slice(0, 7)).toEqual(['of 40 steps', '15 left', 'Earlier, 23 steps', '', 'Step 24', 'Step 25', 'Step 26'])
  expect(await words()).not.toContain('Step 1')
  const fold = (await ui.findAll({ type: 'Button' })).find((button: any) => /Earlier/.test(String(button.props.label))) as any
  await ui.press({ key: String(fold.key ?? fold.props.key) } as never)
  expect(await words()).toContain('Step 1')
  // Unfinished steps are never folded.
  for (const at of [0, 1, 2, 3]) {
    await call($, PLAN, plan(40, at))
    expect((await words()).filter(text => /^Step/.test(text)).length).toBe(40)
  }
  // A short list shows every step.
  await call($, PLAN, plan(10, 8))
  expect(await words()).toContain('Step 1')
  expect((await words()).some(text => /^Earlier/.test(text))).toBe(false)
  await ui.unmount()
})

/** Says that a command in the background has ended, as the engine does. */
const ended = ($: any, id: string, how: string) =>
  $.prompt.submit({
    text: `<task-notification>\n<task-id>${id}</task-id>\n<output-file>/p/${id}.output</output-file>\n<status>x</status>\n<summary>Background command "Test" ${how}</summary>\n</task-notification>`,
    origin: { kind: 'task-notification' },
    wait: false,
  })
const MOVED = { text: 'Command running in background with ID: b1', result: { backgroundTaskId: 'b1' } }

describe('a finished build shows as finished', () => {
  const VERIFY = 'sh "/home/me/.claude/skills/verify/check.sh"'
  const after = async ($: any, on: On, calls: [string, object?][], answers = {}) => (await played($, on, [...RUN, START_1, ...calls, DONE_1], answers)).icons
  test('its check script has a quoted path', async ($, on) => {
    expect(await after($, on, [EDIT, bash(VERIFY)], { [VERIFY]: { text: 'VERIFY: PASS' } })).toEqual(['done', 'todo'])
  })
  test('the same through tail', async ($, on) => {
    const command = `${VERIFY} 2>&1 | tail -3`
    expect(await after($, on, [EDIT, bash(command)], { [command]: { text: 'VERIFY: PASS' } })).toEqual(['done', 'todo'])
  })
  test('but not when that script says it failed', async ($, on) => {
    const command = `${VERIFY} | tail -3`
    const text = '  ok  npm test   exit 0\nVERIFY: FAIL (a test was deleted)'
    expect(await after($, on, [EDIT, bash(command)], { [command]: { text } })).toEqual(['failed', 'todo'])
  })
  test('and a script that found nothing to check did not fail', async ($, on) => {
    const text = 'Exit code 2\nVERIFY: FAIL (no test command found, so nothing was checked)'
    expect(await after($, on, [EDIT, bash(VERIFY)], { [VERIFY]: { text, isError: true } })).toEqual(['unchecked', 'todo'])
  })
  test('sed changed only notes after the check', async () => {
    for (const files of ['docs/RESULTS.md', 'docs/V.txt "docs/R.md"'])
      expect([files, writesFiles(`cd /p; sed -i 's/Four fresh ones\\./Five; done > all/' ${files}; git status`)]).toEqual([files, false])
  })
  test('only scratch files outside the project changed after the check', async ($, on) => {
    for (const command of ['S=/tmp/x/pad; sed s/a/b/ $S/lab.py > $S/lab5.py', 'export T="/tmp/x"\necho 1 > "${T}/a.js"'])
      expect([command, writesFiles(command)]).toEqual([command, false])
    for (const command of ['S=src; echo 1 > $S/a.js', 'S=/tmp/x; echo 1 > src/a.js', 'echo 1 > $S/a.js'])
      expect([command, writesFiles(command)]).toEqual([command, true])
    expect(await after($, on, [['Write', { file_path: '/tmp/x/lab.py' }]])).toEqual(['done', 'todo'])
  })
  test('but sed on code needs a check again', async () => {
    for (const files of ['src/a.ts', 'src/a.ts README.md', 'Makefile README.md', '"src/a.ts" README.md', "-e 's/c/d/' src/a.ts"])
      expect([files, writesFiles(`sed -i 's/a b/c/' ${files}`)]).toEqual([files, true])
    expect(writesFiles("grep -rl a src | xargs sed -i 's/a/b/'")).toBe(true)
    // What a script calls W is not the shell's W.
    expect(writesFiles("cat > $W/a.sh <<'E'\nW=/tmp/s\nE")).toBe(true)
  })
})

describe('test scripts in a tests folder are checks', () => {
  test('by their name', () => {
    for (const command of [
      'tests/app/run.sh',
      './tests/run.sh --shots out',
      'bash tests/run_gui.sh',
      'DISPLAY=:97 timeout 900 tests/smoke.sh S0',
      '"$P/tests/gui/run.sh" $S/shots',
      'tests/scenario2.sh 20 burst',
      'node tests/e2e/run.mjs --bin target/debug/app',
      'python3 -I tests/gui_check.py big',
      'test/acceptance.sh',
    ])
      expect([command, isCheckCommand(command)]).toEqual([command, true])
  })
  test('but no helpers, and none that only runs the script it is given', () => {
    for (const command of [
      'tests/make_fixtures.sh',
      'python3 tests/seed.py',
      '. tests/e2e/env.sh',
      'tests/runtime_env.sh',
      'scripts/dryrun.sh',
      './dry-run.sh',
      'tests/run.sh /tmp/x/try.py',
      'bash -n tests/app/run.sh',
      'cat tests/smoke.sh',
      'chmod +x tests/gui/run.sh',
      './run.sh',
      'latest/run.sh',
    ])
      expect([command, isCheckCommand(command)]).toEqual([command, false])
  })
  test('what they print', () => {
    const says = (text: string) => verdictOf('tests/run.sh 2>&1 | tail -4', { text })
    for (const text of ['passed 129, failed 0', 'smoke: 0 failed', 'scenario2 burst: 20/20 passed', '13 of 13 parts passed', '41 PASS, 0 FAIL', 'verify: all checks passed'])
      expect([text, says(text)]).toEqual([text, 'passed'])
    for (const text of ['scenario2 burst: 13/20 passed', '1/10 passed', '11 of 13 parts passed', '40 PASS, 1 FAIL', 'smoke: 1 failed'])
      expect([text, says(text)]).toEqual([text, 'failed'])
    // The end of a list says nothing about what came before it.
    for (const text of ['PASS: opens a file\nPASS: no panic in the log', 'not all checks passed', '2 not passed'])
      expect([text, says(text)]).toEqual([text, 'unknown'])
  })
  const RUN_SH = 'tests/app/run.sh 2>&1 | tail -4'
  const after = async ($: any, on: On, text: string) =>
    (await played($, on, [...RUN, START_1, EDIT, bash(RUN_SH), DONE_1], { [RUN_SH]: { text } })).icons
  test('one that passes completes the step', async ($, on) => {
    expect(await after($, on, 'passed 129, failed 0\nartifacts: /tmp/x')).toEqual(['done', 'todo'])
  })
  test('one that fails does not', async ($, on) => {
    expect(await after($, on, 'run 3: FAIL\nrun 4: PASS\nburst: 3/4 passed')).toEqual(['failed', 'todo'])
  })
})

describe('a failure that is not about the code as it is now', () => {
  const says = (command: string, text: string, isError?: true) => verdictOf(command, { text, isError })
  const F = 'FAILED test_a.py::test_last - assert 3 == 4\n1 failed, 1 passed in 0.13s'
  const P = '2 passed in 0.09s'
  test('on files that the same command puts back shows nothing', () => {
    for (const command of [
      'git stash -q; pytest -q | tail -2; git stash pop -q',
      "cp src/a.py /tmp/a.bak; sed -i 's/1/2/' src/a.py; pytest -q | tail -2; cp /tmp/a.bak src/a.py",
      "S=/tmp/s\ncp src/a.py src/b.py $S/\nsed -i 's/1/2/' src/a.py\npytest -q | tail -2\ncp $S/a.py $S/b.py src/",
      "sed -i 's/1/2/' src/a.py && pytest -q | tail -2; git checkout -q -- src/a.py",
      "python3 - <<'E'\nopen('src/a.py', 'w').write('')\nE\npytest -q | tail -2; git restore src/a.py",
      'S=/tmp/s; cp $S/out.pdf $S/keep.pdf; cp $S/bad.pdf $S/out.pdf; python3 tests/check.py | tail -2; cp $S/keep.pdf $S/out.pdf',
    ])
      expect([command, says(command, F)]).toEqual([command, 'unknown'])
    const two = 'cp a.py a.bak; sed -i s/1/2/ a.py; pytest -q | tail -1; sed -i s/3/4/ a.py; pytest -q | tail -1; cp a.bak a.py'
    expect(says(two, `${F}\n${P}`)).toBe('unknown')
  })
  test('but any other failure stays one', () => {
    for (const command of [
      'pytest -q | tail -2; git stash -q; git stash pop -q',
      'pytest -q | tail -2; git checkout -q main',
      'cp a.txt b.txt; pytest -q | tail -2; cp out.log /tmp/out.log',
      "sed -i 's/1/2/' src/a.py; pytest -q | tail -2",
      'git stash -q; git stash pop -q; pytest -q | tail -2',
    ])
      expect([command, says(command, F)]).toEqual([command, 'failed'])
    expect(says('git stash -q; git stash pop -q && pytest -q', `Exit code 1\n${F}`, true)).toBe('failed')
  })
  test('the last run of a check in one command is the one that counts', () => {
    const twice = 'pytest -q test_a.py | tail -2; git checkout -q -- a.py; pytest -q | tail -1'
    expect(says(twice, `${F}\n${P}`)).toBe('passed')
    expect(says(twice, `${P}\n${F}`)).toBe('failed')
    expect(says(twice, F)).toBe('failed')
    const exits = './tools/smoke.sh > a.txt; echo "exit $?"; cp good.sh tools/smoke.sh; ./tools/smoke.sh > b.txt; echo "exit $?"'
    expect([says(exits, 'exit 1\nexit 0'), says(exits, 'exit 0\nexit 1'), says(exits, 'exit 1')]).toEqual(['passed', 'failed', 'failed'])
    const marked = 'npm test | tail -2; echo "== after"; npm test | grep Tests'
    expect(says(marked, 'Tests  1 failed | 2 passed (3)\nTests  4 passed (4)\n== after')).toBe('failed')
    expect(says(marked, 'Tests  1 failed | 2 passed (3)\n== after\nTests  3 passed (3)')).toBe('passed')
  })
  test('a check of something else does not mend it', () => {
    const other = 'bash perf/015.sh; echo "exit $?"; cargo fmt --check; echo fmt $?; cargo clippy; echo clippy $?'
    expect(says(other, 'test result: FAILED. 0 passed; 1 failed;\nexit 101\nfmt 0\nclippy 0')).toBe('failed')
    expect(says('pytest -q | tail -1; ruff check . | tail -1', `${F}\nAll checks passed!`)).toBe('failed')
    expect(says('pytest -q | tail -1; pytest -q test_b.py | tail -1', `${F}\n${P}`)).toBe('failed')
  })
  test('nor does another tool of its kind, or a run beside it', () => {
    expect(says('cargo test | tail -1; npm test | tail -1', 'test result: FAILED. 1 passed; 2 failed;\nTests  3 passed (3)')).toBe('failed')
    expect(says('cargo fmt --check; echo fmt=$?; cargo clippy; echo clippy=$?', 'fmt=1\nclippy=0')).toBe('failed')
    expect(says('cargo fmt --check | head -3; cargo clippy; echo clippy=$?', 'Diff in src/a.rs:1\nclippy=0')).toBe('unknown')
    expect(says('npm test > a.log & npm test > b.log; wait; cat a.log b.log', 'Tests  1 failed (3)\nTests  3 passed (3)')).toBe('failed')
  })
  test('nor do a script that is shown, or a test about exit codes, show one', () => {
    const run = 'cat run.sh; node --test | tail -9'
    expect(says(run, 'cd "$1" || exit 1\nnode --test || exit 1\n# pass 3\n# fail 0')).toBe('passed')
    expect(says(run, '  exit 1\nfi\n# pass 3\n# fail 0')).toBe('passed')
    expect(says('node --test', '# Subtest: invalid names exit 2\nok 1 - invalid names exit 2\n# fail 0')).toBe('passed')
    expect(says('npm test | tail -1; echo "exit ${PIPESTATUS[0]}"', 'done\nexit 1')).toBe('failed')
    expect(says('npm test | tail -1', 'npm: exited with code 1\nexit code 1')).toBe('failed')
    expect(says('npm test | tail -1', 'gate exit=1')).toBe('failed')
    for (const shown of ['gui exit 1', 'PASS 54 FAIL 1', 'PASS=54 FAIL=1'])
      expect([shown, says('cat gui.log; npm test | tail -1', `${shown}\n3 passed`)]).toEqual([shown, 'failed'])
    expect(says('npm test | tail -1', 'PASS=54 FAIL=0')).toBe('unknown')
  })
  test('a broader run mends a part of it', () => {
    for (const [passed, failed] of [
      ['cargo test --lib cache', 'cargo test --lib cache::tests::a_corrupt'],
      ['cargo test cache::', 'cargo test cache::tests::a_corrupt'],
      ['python3 -m unittest test_a', 'python3 -m unittest test_a.Window.test_sorted'],
      ['pytest tests', 'pytest tests/test_a.py::test_last'],
    ] as const)
      expect([passed, covers(passed, failed), covers(failed, passed)]).toEqual([passed, true, false])
    expect(covers('pytest test_a', 'pytest test_ab.py')).toBe(false)
  })
  const PUT_BACK = 'git stash -q; npm test | tail -1; git stash pop -q'
  test('leaves a step open, neither failed nor done', async ($, on) => {
    const { icons } = await played($, on, [...RUN, START_1, EDIT, bash(PUT_BACK), DONE_1], { [PUT_BACK]: { text: '1 failed' } })
    expect(icons).toEqual(['unchecked', 'todo'])
  })
  test('and does not mend one that failed before', async ($, on) => {
    const { icons } = await played($, on, [...RUN, START_1, EDIT, bash('npm test'), bash(PUT_BACK), DONE_1], {
      'npm test': { text: 'Exit code 1\n1 failed', isError: true },
      [PUT_BACK]: { text: '1 failed' },
    })
    expect(icons).toEqual(['failed', 'todo'])
  })
})

describe('a pass that does not show what failed is mended', () => {
  test('is that of another tool', () => {
    for (const [passed, failed] of [
      ['npm test', 'cargo test'],
      ['cargo test', 'npx vitest run'],
      ['pnpm test', 'python3 -m unittest discover'],
      ['pnpm build', 'cargo build'],
      ['npm run lint', 'cargo clippy'],
      ['cargo clippy', 'shellcheck a.sh'],
      ['cargo fmt --check', 'cargo clippy'],
      ['cargo clippy', 'cargo fmt --check'],
      ['npx eslint .', 'npx prettier --check .'],
      ['cargo test', 'make test'],
    ] as const)
      expect([passed, failed, covers(passed, failed)]).toEqual([passed, failed, false])
  })
  test('but not that of the same tool under another name, or of all checks', () => {
    for (const [passed, failed] of [
      ['npm test', 'npx vitest run a.test.ts'],
      ['npx tsc --noEmit', 'npm run typecheck'],
      ['uv run pytest', 'python3 -m unittest test_a'],
      ['npx prettier --check src', 'npx prettier --check src/a.ts'],
      ['make test', 'cargo test'],
      ['pnpm verify', 'cargo test'],
      ['just verify', 'npm run lint'],
    ] as const)
      expect([passed, failed, covers(passed, failed)]).toEqual([passed, failed, true])
  })
  test('is one on files that the same command puts back', () => {
    const says = (command: string) => verdictOf(command, { text: '3 passed' })
    for (const command of [
      'git stash -q; npm test | tail -1; git stash pop -q',
      "cp src/a.ts /tmp/a.keep; sed -i 's/1/2/' src/a.ts; npm test | tail -1; cp /tmp/a.keep src/a.ts",
      "sed -i 's/1/2/' src/a.ts; npm test; git checkout -q -- .",
    ])
      expect([command, says(command)]).toEqual([command, 'unknown'])
    for (const command of [
      'S=/tmp/s; cp src/a.ts $S/a.keep; npm test; cp $S/out/app $S/app.keep',
      'cp a.txt b.txt; npm test; cp /tmp/app.good target/release/app',
      'git checkout -qb next; npm test; git checkout -q main; git merge -q next',
      'npm test; git stash -q; git stash pop -q',
    ])
      expect([command, says(command)]).toEqual([command, 'passed'])
  })
  const FAILS = { text: 'Exit code 1\n1 failed', isError: true } as const
  const after = async ($: any, on: On, runs: [string, { text: string; isError?: true }][]) =>
    (await played($, on, [...RUN, START_1, EDIT, ...runs.map(([command]) => bash(command)), DONE_1], Object.fromEntries(runs))).icons
  test('another tool leaves the step failed', async ($, on) => {
    expect(await after($, on, [['cargo test', FAILS], ['npm test', { text: '3 passed' }]])).toEqual(['failed', 'todo'])
  })
  test('files put back leave the step open', async ($, on) => {
    expect(await after($, on, [['git stash -q; npm test; git stash pop -q', { text: '3 passed' }]])).toEqual(['unchecked', 'todo'])
  })
  test('a formatter that writes the files mends its own check, and nothing else', async ($, on) => {
    const passes = { text: '3 passed' }
    expect(await after($, on, [['cargo fmt --check', FAILS], ['cargo fmt', { text: '' }], ['cargo test', passes]])).toEqual(['done', 'todo'])
  })
  test('a formatter does not mend a lint', async ($, on) => {
    const passes = { text: '3 passed' }
    expect(await after($, on, [['cargo clippy', FAILS], ['cargo fmt', { text: '' }], ['cargo test', passes]])).toEqual(['failed', 'todo'])
  })
})

describe('code broken in one command and put back in a later one', () => {
  const [FAILS, PASSES, DONE] = [{ text: 'Exit code 1\n1 failed', isError: true }, { text: '3 passed' }, { text: '' }] as const
  const [SAVE, BACK] = ['S=/tmp/s; cp src/a.ts $S/a.bak', 'S=/tmp/s; cp $S/a.bak src/a.ts']
  const BREAK = "sed -i 's/1/2/' src/a.ts"
  type Ran = { text: string; isError?: true }
  // One command can run several times, with another result each time.
  const after = async ($: any, on: On, ...runs: [string, Ran][]) => {
    const named = runs.map(([command, ran], i) => [`${command} # ${i}`, ran] as const)
    return (await played($, on, [...RUN, START_1, ...named.map(([command]) => bash(command)), DONE_1], Object.fromEntries(named))).icons[0]
  }
  const broken: [string, Ran][] = [[SAVE, DONE], [BREAK, DONE], ['npm test', FAILS]]
  test('leaves the step open, neither failed nor done', async ($, on) => {
    expect(await after($, on, ...broken, [BACK, DONE])).toBe('unchecked')
  })
  for (const command of ['cp /tmp/s/a.bak src/a.ts 2>/dev/null', '(cd /p && cp -f /tmp/s/a.bak ./src/a.ts)', 'mv "/tmp/s/a.bak" "src/a.ts" > /dev/null 2>&1'])
    test(`also with ${command}`, async ($, on) => {
      expect(await after($, on, ...broken, [command, DONE])).toBe('unchecked')
    })
  test('and a check that passes then completes it', async ($, on) => {
    expect(await after($, on, ...broken, [BACK, DONE], ['cargo test', PASSES])).toBe('done')
  })
  test('is a failure until it is put back', async ($, on) => {
    expect(await after($, on, ...broken, ['cargo test', PASSES])).toBe('failed')
  })
  test('does not hide one from before the file was saved', async ($, on) => {
    expect(await after($, on, ['npm test', FAILS], ...broken, [BACK, DONE], ['cargo test', PASSES])).toBe('failed')
  })
  test('nor one that a change since undone had mended', async ($, on) => {
    const runs: [string, Ran][] = [['npm test', FAILS], [SAVE, DONE], [BREAK, DONE], ['npm test', PASSES], [BACK, DONE]]
    expect(await after($, on, ...runs, ['cargo test', PASSES])).toBe('failed')
  })
  test('nor one that may come from another file', async ($, on) => {
    expect(await after($, on, [SAVE, DONE], [`${BREAK} src/b.ts`, DONE], ['npm test', FAILS], [BACK, DONE])).toBe('failed')
  })
  test('nor when another copy is put there', async ($, on) => {
    expect(await after($, on, ...broken, ['cp /tmp/other/a.ts src/a.ts', DONE])).toBe('failed')
  })
  test('can be put back by git', async ($, on) => {
    const commit = ['git add -A && git commit -qm x', DONE] as [string, Ran]
    expect(await after($, on, commit, [BREAK, DONE], ['npm test', FAILS], ['git checkout -q -- src/a.ts', DONE])).toBe('unchecked')
  })
  test('but not by a checkout of something else', async ($, on) => {
    const commit = ['git add -A && git commit -qm x', DONE] as [string, Ran]
    expect(await after($, on, commit, [BREAK, DONE], ['npm test', FAILS], ['git checkout -q -- src/b.ts', DONE])).toBe('failed')
  })
  test('nor by a new branch', async ($, on) => {
    const commit = ['git add -A && git commit -qm x', DONE] as [string, Ran]
    expect(await after($, on, commit, [BREAK, DONE], ['npm test', FAILS], ['git checkout -qb fix/a.b', DONE])).toBe('failed')
  })
  const both: [string, Ran][] = [['cp src/a.ts src/b.ts /tmp/s/', DONE], [BREAK, DONE], ['npm test', FAILS], ['cp /tmp/s/a.ts src/a.ts', DONE]]
  const next: [string, Ran][] = [["sed -i 's/1/2/' src/b.ts", DONE], ['npm test', FAILS]]
  test('also when several files were saved', async ($, on) => {
    expect(await after($, on, ...both)).toBe('unchecked')
  })
  test('and broken in turn', async ($, on) => {
    expect(await after($, on, ...both, ...next, ['cp /tmp/s/b.ts src/b.ts', DONE])).toBe('unchecked')
  })
  test('but not when another one of them is put back', async ($, on) => {
    expect(await after($, on, ...both, ...next, ['cp /tmp/s/a.ts src/a.ts', DONE])).toBe('failed')
  })
  test('nor by a copy put over an unchanged file', async ($, on) => {
    expect(await after($, on, [SAVE, DONE], ['npm test', FAILS], [BACK, DONE])).toBe('failed')
  })
  test('nor by a copy that waited for the check to pass', async ($, on) => {
    expect(await after($, on, [SAVE, DONE], [BREAK, DONE], ['npm test && cp /tmp/s/a.bak src/a.ts', FAILS])).toBe('failed')
  })
  test('nor by a copy that failed', async ($, on) => {
    expect(await after($, on, ...broken, [BACK, { text: 'Exit code 1\ncp: cannot stat', isError: true }])).toBe('failed')
  })
  test('nor by a stash put back with a change on top', async ($, on) => {
    expect(await after($, on, ['git stash -q', DONE], [BREAK, DONE], ['npm test', FAILS], ['git stash pop -q', DONE])).toBe('failed')
  })
  test('nor by git in another folder', async ($, on) => {
    const commit = ['git commit -qm x', DONE] as [string, Ran]
    expect(await after($, on, commit, [BREAK, DONE], ['npm test', FAILS], ['cd /tmp/other && git reset -q --hard', DONE])).toBe('failed')
  })
  for (const command of ['git checkout .', 'git reset -q --hard', 'git reset --hard HEAD'])
    test(`${command} puts back every file`, async ($, on) => {
      const commit = ['git commit -qm x', DONE] as [string, Ran]
      expect(await after($, on, commit, [BREAK, DONE], ['npm test', FAILS], [command, DONE])).toBe('unchecked')
    })
  for (const command of ['git reset -q', 'git reset --hard HEAD~1', 'git checkout main', 'git checkout abc123 -- src/a.ts'])
    test(`${command} does not`, async ($, on) => {
      const commit = ['git commit -qm x', DONE] as [string, Ran]
      expect(await after($, on, commit, [BREAK, DONE], ['npm test', FAILS], [command, DONE])).toBe('failed')
    })
  test('but leaves a new one', async ($, on) => {
    const made: [string, object] = ['Write', { file_path: '/p/new.ts' }]
    const runs = [...RUN, START_1, bash('git commit -qm x'), made, bash('npm test'), bash('git checkout .'), DONE_1]
    const answers = { 'npm test': FAILS, 'git commit -qm x': DONE, 'git checkout .': DONE, undefined: { text: '', result: { type: 'create' } } }
    expect((await played($, on, runs, answers)).icons[0]).toBe('failed')
  })
  // The files are changed, a check fails, and then the last command puts a whole folder back.
  const withFolder = async ($: any, on: On, changes: ([string, object] | string)[], back: string, cwd = '/p') => {
    const calls = ['git commit -qm x', ...changes, 'npm test', back].map(one => (typeof one === 'string' ? bash(one) : one))
    return (await played($, on, [...RUN, START_1, ...calls, DONE_1], { 'npm test': FAILS }, cwd)).icons[0]
  }
  const edited = (path: string): [string, object] => ['Edit', { file_path: `/p/${path}` }]
  const FOLDERS: [string, ([string, object] | string)[], string, string?][] = [
    ['git checkout', [edited('src/a.ts'), edited('src/ui/b.ts')], 'git checkout -- src'],
    ['git checkout without --', [edited('src/a.ts')], 'git checkout -q src/ 2>&1'],
    ['git restore', [edited('docs/a.ts')], 'git restore docs'],
    ['a change with sed', ["sed -i 's/1/2/' src/a.ts"], 'git checkout -- ./src'],
    ['a change with sed in another folder', ["cd ui && sed -i 's/1/2/' src/a.ts"], 'git checkout -- ui/src'],
    ['a change with Python', ["python3 - <<'E'\nopen('src/a.ts', 'w').write('2')\nE"], 'git checkout -- src'],
    ['two folders', [edited('src/a.ts'), edited('src-tauri/src/b.rs')], 'git checkout -q -- src src-tauri/src'],
    ['a folder in another one', [edited('src-tauri/src/b.rs')], 'cd src-tauri && git checkout -- src'],
    ['the folder the shell is in', [edited('src-tauri/src/b.rs')], 'git checkout -- src', '/p/src-tauri'],
    ['all of the folder the shell is in', [edited('src-tauri/src/b.rs')], 'git checkout .', '/p/src-tauri'],
    ['after something ran in another one', [edited('src/a.ts')], '(cd src-tauri && ls); git checkout -- src'],
    ['a copy of its files', ['cp -r src /tmp/s/src.good', edited('src/a.ts')], 'cp -r /tmp/s/src.good/. src/'],
    ['a copy of it', ['cp -r src /tmp/s/', edited('src/a.ts')], 'cp -r /tmp/s/src .'],
  ]
  for (const [name, changes, back, cwd] of FOLDERS)
    test(`a whole folder can be put back: ${name}`, async ($, on) => {
      expect(await withFolder($, on, changes, back, cwd)).toBe('unchecked')
    })
  test('also when nothing was committed since the session began', async ($, on) => {
    expect(await after($, on, [BREAK, DONE], ['npm test', FAILS], ['git checkout -- src', DONE])).toBe('unchecked')
  })
  test('but what failed before the change still does', async ($, on) => {
    expect(await after($, on, ['npm test', FAILS], [BREAK, DONE], ['npm test', FAILS], ['git checkout -- src', DONE])).toBe('failed')
  })
  const OTHERS: typeof FOLDERS = [
    ['another folder of the same name', [edited('src-tauri/src/b.rs')], 'git checkout -- src'],
    ['the same, by the folder the shell is in', [edited('src/a.ts')], 'git checkout -- src', '/p/src-tauri'],
    ['the same, by cd', [edited('src/a.ts')], 'cd src-tauri && git checkout -- src'],
    ['the same, with sed', ["cd src-tauri && sed -i 's/1/2/' src/b.rs"], 'git checkout -- src'],
    ['a name that only starts the same', [edited('src-tauri/b.rs')], 'git checkout -- src'],
    ['only one of two folders', [edited('src/a.ts'), edited('docs/b.ts')], 'git checkout -- src'],
    ['all of another folder', [edited('src/a.ts')], 'cd src-tauri && git checkout .'],
    ['a new file, which git leaves', [edited('src/a.ts'), "cat > src/new.test.ts <<'E'\n1\nE"], 'git checkout -- src'],
    ['the same, for all files', [edited('src/a.ts'), "cat > src/new.test.ts <<'E'\n1\nE"], 'git checkout .'],
    ['a look at the changes only', [edited('src/a.ts')], 'git checkout -p -- src/a.ts </dev/null'],
    ['another commit', [edited('src/a.ts')], 'git restore --source=HEAD~1 src'],
    ['another commit, in short', [edited('src/a.ts')], 'git restore -s HEAD~1 src'],
    ['what may be a branch', [edited('src/a.ts')], 'git checkout src'],
    ['a copy of one file in it', ['cp src/a.ts /tmp/s/keep/', edited('src/a.ts'), edited('src/b.ts')], 'cp /tmp/s/keep/a.ts src/a.ts'],
  ]
  for (const [name, changes, back, cwd] of OTHERS)
    test(`but that is not: ${name}`, async ($, on) => {
      expect(await withFolder($, on, changes, back, cwd)).toBe('failed')
    })
  test('can be the code without the changes, looked at with a stash', async ($, on) => {
    expect(await after($, on, ['git stash -q', DONE], ['npm test', FAILS], ['git stash pop -q', DONE])).toBe('unchecked')
  })
})

describe('what other commands print is not the result of the check', () => {
  const says = (command: string, text: string) => verdictOf(command, { text })
  test('such as the exit code of one that only looks', () => {
    expect(says('grep -n TODO a.ts; echo "grep exit $?"; npm test | tail -1', 'grep exit 1\n3 passed')).toBe('passed')
    expect(says('npm test > a.log; echo "exit $?"; diff a.log b.log; echo "exit $?"', 'exit 0\nexit 1')).toBe('passed')
    expect(says('npm test > a.log; echo "exit $?"; diff a.log b.log; echo "exit $?"', 'exit 1\nexit 0')).toBe('failed')
    expect(says('./bench; echo "bench exit $?"; npm test | tail -1', 'bench exit 1\n3 passed')).toBe('failed')
  })
  test('or an old log, when a title says where the check begins', () => {
    const run = 'cat old.log; echo "== now"; npm test | tail -3'
    expect(says(run, 'Tests  2 failed\n== now\nTests  3 passed (3)')).toBe('passed')
    expect(says(run, 'Tests  3 passed (3)\n== now\nTests  2 failed')).toBe('failed')
    expect(says(run, 'Tests  3 passed (3)\n== now\nstarting')).toBe('unknown')
    expect(says('echo "== now"; npm test | tail -3; echo "== old"; cat old.log', '== now\nTests  3 passed (3)\n== old\n2 failed')).toBe('passed')
  })
  test('but not when that is not clear', () => {
    expect(says('cat old.log; npm test | tail -3', '2 failed\n3 passed')).toBe('failed')
    expect(says('cat old.log; echo "== now"; npm test | tail -3', '== now\n2 failed\n== now\n3 passed')).toBe('failed')
    expect(says('./bench; echo "== now"; npm test | tail -3', 'bench: 2 failed\n== now\n3 passed')).toBe('failed')
    expect(says('set -o pipefail; npm test | grep -c ok; echo "exit $?"; npm run lint', '3\nexit 1\n0 errors')).toBe('failed')
    const own = `grep -q key a.ts || echo "FAIL: no key"; echo "== now"; npm test | tail -3`
    expect(says(own, 'FAIL: no key\n== now\n3 passed')).toBe('failed')
    expect(says(own, '== now\n3 passed')).toBe('passed')
    expect(says('echo "== now"; npm test | tail -3; echo "== more"; test -s a.log || echo "FAILED: empty"', '== now\n3 passed\n== more\nFAILED: empty')).toBe('failed')
    expect(says('cat old.log; echo now; npm test | tail -3', 'now\n2 failed, see now\n3 passed')).toBe('failed')
  })
})

describe('a dry run in a tests folder is a check', () => {
  test('by its name', () => {
    for (const command of ['tests/dryrun.sh', 'bash tests/dry-run.sh login', 'python3 -I tests/cli/dry_run.py'])
      expect([command, isCheckCommand(command)]).toEqual([command, true])
  })
  test('that has to say it passed: that it ended is not enough', () => {
    const says = (command: string, text: string, isError?: true) => verdictOf(command, { text, isError })
    expect(says('bash tests/dryrun.sh 2>&1 | tail -1', 'ALL PASS')).toBe('passed')
    expect(says('tests/dryrun.sh', 'PASS  copies a file\n\nALL PASS')).toBe('passed')
    expect(says('bash tests/dryrun.sh 2>&1 | tail -1', '5 FAILED')).toBe('failed')
    expect(says('tests/dryrun.sh', 'Exit code 1\nno such case', true)).toBe('failed')
    expect(says('tests/dryrun.sh', 'would copy 3 files')).toBe('unknown')
    expect(says('tests/dryrun.sh > out.log 2>&1; echo "dry=$?"', 'dry=0')).toBe('unknown')
  })
  const DRY = 'bash tests/dryrun.sh 2>&1 | tail -1'
  const after = async ($: any, on: On, text: string) =>
    (await played($, on, [...RUN, START_1, EDIT, bash(DRY), DONE_1], { [DRY]: { text } })).icons
  test('one that passes completes the step', async ($, on) => {
    expect(await after($, on, 'ALL PASS')).toEqual(['done', 'todo'])
  })
  test('one that fails does not', async ($, on) => {
    expect(await after($, on, '5 FAILED')).toEqual(['failed', 'todo'])
  })
})

describe('test scripts outside a tests folder are checks', () => {
  test('by their exact name', () => {
    for (const command of [
      'scripts/smoke.sh',
      './tools/smoke.sh target/release/app',
      'DISPLAY=:97 timeout 60 bash smoke.sh',
      'python3 -I scripts/e2e.py target/release/app data.db',
      'node e2e.mjs',
      'bash harness/accept.sh f05-login',
      '"$P/scripts/acceptance.py"',
    ])
      expect([command, isCheckCommand(command)]).toEqual([command, true])
  })
  test('but not what runs the app, measures it, or is a variant made for one try', () => {
    for (const command of [
      'scripts/run.sh',
      './scenario1.sh',
      'scripts/bench.sh',
      'tools/smoke-undo.sh',
      '$S/old-smoke.sh',
      'python3 edit_smoke.py',
      'python3 -I tools/approve.py',
      'scripts/accept-cookies.sh',
      'bash -n tools/smoke.sh',
      'cp tools/smoke.sh /tmp/x/smoke.sh',
    ])
      expect([command, isCheckCommand(command)]).toEqual([command, false])
  })
  test('what they print', () => {
    const says = (text: string) => verdictOf('scripts/smoke.sh 2>&1 | tail -4', { text })
    for (const text of ['smoke: PASS', 'ACCEPT PASS f05-login', '36/36 PASS'])
      expect([text, says(text)]).toEqual([text, 'passed'])
    for (const text of ['smoke: FAIL: no window', 'ACCEPT FAIL f05-login (log: /p/a.log)', 'SMOKE FAIL (log: /p/s.log)', "34/36 PASS; failing: ['A23']"])
      expect([text, says(text)]).toEqual([text, 'failed'])
    // The last ones: a line in the notes, and a failure shown on purpose before the check itself.
    for (const text of ['smoke: ok: the window opens', 'log PASS nothing yet', 'docs/A.md:12:- `npm test`: 58/58 pass.', 'RESULT FAIL walls: 15 dead stops', 'TOTAL FAIL 0'])
      expect([text, says(text)]).toEqual([text, 'unknown'])
  })
  test('in colour too', () => {
    const says = (text: string) => verdictOf('npm test 2>&1 | tail -4', { text })
    const FAILS_3 = '\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[31m3 failed\x1b[39m\x1b[22m | \x1b[1m\x1b[32m69 passed\x1b[39m\x1b[22m'
    expect([says(FAILS_3), failedTests(FAILS_3)]).toEqual(['failed', 3])
    expect(says('\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[32m72 passed\x1b[39m\x1b[22m')).toBe('passed')
  })
  test('one that passes completes the step', async ($, on) => {
    const SMOKE = 'scripts/smoke.sh 2>&1 | tail -4'
    const calls = [...RUN, START_1, EDIT, bash(SMOKE), DONE_1]
    expect((await played($, on, calls, { [SMOKE]: { text: 'smoke: PASS' } })).icons).toEqual(['done', 'todo'])
  })
  test('one that fails does not', async ($, on) => {
    const SMOKE = 'scripts/smoke.sh 2>&1 | tail -4'
    const calls = [...RUN, START_1, EDIT, bash(SMOKE), DONE_1]
    expect((await played($, on, calls, { [SMOKE]: { text: 'SMOKE FAIL (log: /p/s.log)' } })).icons).toEqual(['failed', 'todo'])
  })
})

const py = (script: string, args = '') => `python3 -${args} <<'E'\n${script}\nE`

describe('code changed by an inline Python script needs a check again', () => {
  const EDITS = [
    py("p='src/a.ts'; s=open(p).read()\nassert s.count('a')==1\nopen(p,'w').write(s.replace('a','b'))"),
    py("import re\ndef sub(p, a, b):\n    s = open(p).read(); open(p, 'w').write(s.replace(a, b))\nsub('README.md', 'a', 'b')\nsub('src/a.rs', 'a', 'b')"),
    py("from pathlib import Path\nfor f in Path('src').glob('*.rs'):\n    f.write_text(f.read_text().replace('a', 'b'))"),
    py("import json\nwith open('package.json', mode='w') as f: json.dump({}, f)"),
    py('import sys\nopen(sys.argv[1], "w").write("x")', ' src/a.ts'),
    py("import sys\nopen(sys.argv[2], 'w').write(open(sys.argv[1]).read())", ' /tmp/x/a.ts $f'),
    py("import shutil\nshutil.copy('/tmp/x/a.ts', 'src/a.ts')"),
    `python3 -c "open('src/a.ts','w').write('x')"`,
    `python3 -c 'import sys; open("src/a.ts","a").write("x")' && git diff --stat`,
    `S=/tmp/x; cat > $S/e.py <<'E'\np='src/a.ts'; open(p,'w').write('x')\nE\npython3 $S/e.py`,
    `cd /p && ${py("open('src/a.ts','w').write('/tmp/x/a.ts')")}`,
    py("for name in ['a', 'b']: open(f'src/{name}.ts', 'w').write(open('/tmp/x/a.ts').read())"),
  ]
  const OTHERS = [
    py("import json; print(json.load(open('package.json'))['name'], open('src/a.ts', 'r').read())"),
    py("p='docs/PLAN.md'; s=open(p).read()\nopen(p,'w').write(s.replace('src/a.ts','src/b.ts'))"),
    py("s=open('src/a.ts').read()\nopen('/tmp/x/a.ts','w').write(s)"),
    `S=/tmp/x; ${py("import sys\nopen(sys.argv[1]+'/out.json','w').write('{}')", ' "$S"')}`,
    `S=/tmp/x; cd $S && ${py("open('lab.py','w').write('x')")}`,
    `S=/tmp/x; cat > $S/e.py <<'E'\nopen('/tmp/x/b.py','w').write('x')\nE`,
    `grep -rn "open(p,'w')" src`,
    `git commit -F - <<'E'\nCall open('src/a.ts','w') from python\nE`,
  ]
  test('the scripts that write to the project, and no others', () => {
    for (const command of EDITS) expect([command, writesFiles(command)]).toEqual([command, true])
    for (const command of OTHERS) expect([command, writesFiles(command)]).toEqual([command, false])
  })
  const after = async ($: any, on: On, calls: [string, object?][], answers = {}) =>
    (await played($, on, [...RUN, START_1, EDIT, bash('node --test'), ...calls, DONE_1], answers)).icons
  test('after the last check, until one passes', async ($, on) => {
    expect(await after($, on, [bash(EDITS[0]!)])).toEqual(['unchecked', 'todo'])
  })
  test('and that check then counts', async ($, on) => {
    expect(await after($, on, [bash(EDITS[0]!), bash('node --test')])).toEqual(['done', 'todo'])
  })
  test('a check after the script in the same command counts too', async ($, on) => {
    expect(await after($, on, [bash(`${EDITS[0]}\nnode --test`)])).toEqual(['done', 'todo'])
  })
  test('when a later command in the same call fails', async ($, on) => {
    const command = `${EDITS[0]}\ngrep -c nothing src/a.ts`
    expect(await after($, on, [bash(command)], { [command]: { text: 'Exit code 1\n0', isError: true } })).toEqual(['unchecked', 'todo'])
  })
  test('but not when the command never ran', async ($, on) => {
    expect(await after($, on, [bash(EDITS[0]!)], { [EDITS[0]!]: { text: 'Permission denied by the user', isError: true } })).toEqual(['done', 'todo'])
  })
  test('a script saved to a scratch folder to change the project', async ($, on) => {
    const saved = (content: string): [string, object] => ['Write', { file_path: '/tmp/x/e.py', content }]
    expect(await after($, on, [saved("p='src/a.ts'; open(p,'w').write('x')"), bash('python3 /tmp/x/e.py')])).toEqual(['unchecked', 'todo'])
  })
  test('one that only reads the project does not', async ($, on) => {
    const saved = (content: string): [string, object] => ['Write', { file_path: '/tmp/x/e.py', content }]
    expect(await after($, on, [saved("print(open('src/a.ts').read())"), bash('python3 /tmp/x/e.py')])).toEqual(['done', 'todo'])
  })
})

test('files of a project that is itself in /tmp do need a check', async ($, on) => {
  engine(on, {}, true, '/tmp/app')
  await $.session.start(START)
  for (const command of ['echo 1 > /tmp/app/a.ts', py("open('/tmp/app/a.ts','w').write('x')"), `cd /tmp/app && ${py("open('a.ts','w').write('x')")}`])
    expect([command, writesFiles(command, '/tmp/app'), writesFiles(command, '/p')]).toEqual([command, true, false])
  for (const [tool, args] of [...RUN, START_1, ['Write', { file_path: '/tmp/app/a.ts' }] as const, DONE_1]) await call($, tool, args)
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  expect((await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))).toEqual(['unchecked', 'todo'])
  await ui.unmount()
})

describe('a check in the background', () => {
  const run = async ($: any, on: On, then: (engine: { clock: any; answers: any }, icons: () => Promise<string[]>) => Promise<void>, files = {}) => {
    const its = engine(on, files)
    its.answers['npm test'] = MOVED
    await $.session.start(START)
    const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
    for (const [tool, args] of [...RUN, START_1, EDIT, bash('npm test'), DONE_1]) await call($, tool, args)
    const icons = async () => (await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))
    expect(await icons()).toEqual(['unchecked', 'todo'])
    await its.clock.advance(5000)
    await then(its, icons)
    await ui.unmount()
  }
  test('counts once it has passed', async ($, on) => {
    await run($, on, async (_, icons) => {
      await ended($, 'b1', 'completed (exit code 0)')
      expect(await icons()).toEqual(['done', 'todo'])
    })
  })
  test('counts once it has failed', async ($, on) => {
    await run($, on, async (_, icons) => {
      await ended($, 'b1', 'failed with exit code 1')
      expect(await icons()).toEqual(['failed', 'todo'])
    })
  })
  test('is no pass when its output says it failed', async ($, on) => {
    await run($, on, async (_, icons) => {
      await ended($, 'b1', 'completed (exit code 0)')
      expect(await icons()).toEqual(['failed', 'todo'])
    }, { 'b1.output': '3 passed, 1 failed' })
  })
  test('is no pass when it was stopped, or when another task ended', async ($, on) => {
    await run($, on, async (_, icons) => {
      await ended($, 'b2', 'completed (exit code 0)')
      await ended($, 'b1', 'was stopped')
      expect(await icons()).toEqual(['unchecked', 'todo'])
    })
  })
  test('says nothing about files changed since it started', async ($, on) => {
    await run($, on, async (_, icons) => {
      await call($, ...START_1)
      await call($, ...EDIT)
      await call($, ...DONE_1)
      await ended($, 'b1', 'completed (exit code 0)')
      expect(await icons()).toEqual(['unchecked', 'todo'])
    })
  })
  test('does not mend a check that failed since it started', async ($, on) => {
    await run($, on, async ({ answers }, icons) => {
      answers['npm test'] = FAILS
      await call($, ...bash('npm test'))
      await ended($, 'b1', 'completed (exit code 0)')
      expect(await icons()).toEqual(['failed', 'todo'])
    })
  })
})

test("a step's clock stops when Claude calls it done, also while its check is still open", async ($, on) => {
  const { clock } = engine(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
  const words = async () => (await ui.findAll({ type: 'Text' })).map((text: any) => String(text.text))
  await call($, ...RUN[0]!)
  await call($, ...START_1)
  await call($, ...EDIT)
  await clock.advance(60_000)
  await call($, ...DONE_1)
  await clock.advance(90_000)
  expect(await words()).toContain('1:00')
  expect(await words()).toContain('Done, but no passing check seen')
  await call($, ...bash('npm test'))
  expect(await words()).toContain('1:00')
  expect(await words()).toContain('All checks passed')
  // Taken up again, it runs on.
  await call($, ...START_1)
  await clock.advance(5000)
  expect(await words()).toContain('0:05')
  await ui.unmount()
})

describe('results as real sessions printed them', () => {
  const verdict = (command: string, text: string, isError?: true) => verdictOf(command, { text, isError })
  test('a count of 0 after the word is no failure, whatever number is before it', () => {
    for (const text of ['passed 463 failed 0', 'bundleKB=152.5 coldStartMs=569 failures=0 (vitest 0, cargo 0)', 'light 1100px  scrollWidth 1100  errors []', '951782400 4102444800\ntest error::tests::codes ... ok', 'kill -0 $XVFB || { echo "Xvfb did not start"; exit 2; }'])
      expect([text, looksFailed(text)]).toEqual([text, false])
    for (const text of ['passed 460 failed 3', 'failures=2', '12 passed, 1 failed', '    Tests  1 failed | 37 passed (38)', 'Found 4 errors.', 'smoke exit: 124', 'perf: FAIL: too slow', '386:53  error  Bad ref', ' 54 pass\n 5 fail\n', '(fail) a step > is done [38.12ms]'])
      expect([text, looksFailed(text)]).toEqual([text, true])
  })
  test('an exit code printed for the check itself counts', () => {
    const command = 'cargo fmt --check > f.out 2>&1; echo "fmt=$?"\ncargo test > t.out 2>&1; echo "test=$?"; ls nothing'
    expect(verdict(command, 'fmt=0\ntest=0')).toBe('passed')
    expect(verdict(command, 'Exit code 2\nfmt=0\ntest=0\nls: cannot access', true)).toBe('passed')
    expect(verdict(command, 'fmt=0\ntest=101')).toBe('failed')
    expect(verdict(command, 'fmt=0')).toBe('unknown')
  })
  test('one printed after a pipe is not that of the check', () => {
    expect(verdict('npm test 2>&1 | tail -1; echo "exit $?"', '# duration_ms 40\nexit 0')).toBe('unknown')
    expect(verdict('npm test 2>&1 | tail -1; echo "exit $?"', '9 passed\nexit 0')).toBe('passed')
  })
  test('cargo says itself that a build has finished', () => {
    const done = '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 1.4s'
    expect(verdict('cargo clippy --all-targets 2>&1 | tail -1; echo "exit $?"', `${done}\nexit 0`)).toBe('passed')
    expect(verdict('cargo build 2>&1 | tail -1; cargo clippy 2>&1 | tail -1', done)).toBe('unknown')
    expect(verdict('cargo test 2>&1 | head -1', done)).toBe('unknown')
  })
  test('an error of a later command is not that of the check, one of the check is', () => {
    expect(verdict('npm test | tail -3; ls nothing', 'Exit code 2\n9 passed\nls: cannot access', true)).toBe('passed')
    expect(verdict('npm test | tail -1; ls nothing', 'Exit code 2\n# duration_ms 40', true)).toBe('unknown')
    expect(verdict('npm test > t.out; npm run lint', 'Exit code 1\n', true)).toBe('failed')
    expect(verdict('cargo build 2>&1 | grep Finished; time python3 tests/e2e.py', 'Exit code 1\n    Finished `release` profile\n14 of 16 parts passed', true)).toBe('failed')
    expect(verdict('npm test && ls nothing', 'Exit code 1\n', true)).toBe('failed')
  })
  test('all of cargo test shows that the build is mended, a part of it does not', () => {
    expect(covers('cargo test', 'cargo build --release')).toBe(true)
    expect(covers('cargo clippy --all-targets -- -D warnings', 'cargo check')).toBe(true)
    expect(covers('cargo test --lib', 'cargo build')).toBe(false)
    expect(covers('cargo test foo', 'cargo build')).toBe(false)
    expect(covers('cargo build', 'cargo test')).toBe(false)
    expect(covers('npm test', 'npm run build')).toBe(false)
  })
})

describe('the progress file is read before each tool call', () => {
  const [now, next] = ['- [~] One (check: `npm test`)\n- [ ] Two (check: `npm run lint`)\n', '- [x] One (check: `npm test`)\n- [~] Two (check: `npm run lint`)\n\n']
  const starts = async ($: any, on: On) => {
    const files: Record<string, string> = { 'WORK.md': now }
    const { clock, answers } = engine(on, files)
    answers['npm test'] = { text: '3 passed' }
    await $.session.start(START)
    const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
    await clock.advance(1100)
    await call($, 'Write', { file_path: '/p/one.ts' })
    await clock.advance(100)
    const ends = async () => {
      await clock.advance(2100)
      const icons = (await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))
      await ui.unmount()
      return icons
    }
    return { files, clock, answers, ends }
  }

  test('so a file written right after a step was marked done belongs to the next step', async ($, on) => {
    const { files, clock, ends } = await starts($, on)
    await call($, 'Bash', { command: 'npm test' })
    await clock.advance(100)
    files['WORK.md'] = next
    await call($, 'Edit', { file_path: '/p/WORK.md' })
    await clock.advance(100)
    await call($, 'Write', { file_path: '/p/two.ts' })
    expect(await ends()).toEqual(['done', 'current'])
  })

  test('and so does a check that fails right after it', async ($, on) => {
    const { files, clock, answers, ends } = await starts($, on)
    answers['npm run lint'] = { text: 'Exit code 1\n2 errors', isError: true }
    await call($, 'Bash', { command: 'npm test' })
    await clock.advance(100)
    files['WORK.md'] = next
    await call($, 'Edit', { file_path: '/p/WORK.md' })
    await clock.advance(100)
    await call($, 'Bash', { command: 'npm run lint' })
    expect(await ends()).toEqual(['done', 'failed'])
  })

  test('but a file written by the command that marks the step done is still one of that step', async ($, on) => {
    const { files, clock, answers, ends } = await starts($, on)
    const command = "echo 'x' > one.ts && sed -i 's/~/x/' WORK.md"
    Object.defineProperty(answers, command, {
      get: () => {
        files['WORK.md'] = next
        return { text: '' }
      },
    })
    await call($, 'Bash', { command: 'npm test' })
    await clock.advance(100)
    await call($, 'Bash', { command })
    expect(await ends()).toEqual(['unchecked', 'current'])
  })
})

describe('a command that is a check only because a step names it', () => {
  const NODE = `node -e "if (!require('fs').readFileSync('README.md', 'utf8').includes('--json')) process.exit(1)"`
  const bad = { text: 'Exit code 1', isError: true } as const
  type Did = [command: string, said?: { text: string; isError?: true; result?: object }]
  /** How a step shows that wrote a file, ran these commands and was then marked done. */
  const shown = async ($: any, on: On, check: string, did: Did[], file = 'README.md') => {
    const files: Record<string, string> = { 'WORK.md': `- [~] One (check: ${check})\n- [ ] Two\n` }
    const { clock, answers } = engine(on, files)
    await $.session.start(START)
    const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
    await clock.advance(1100)
    await call($, 'Write', { file_path: `/p/${file}` })
    for (const [command, said] of did) {
      if (said) answers[command] = said
      await clock.advance(100)
      const edited = /^Edit (.*)/.exec(command)?.[1]
      await (edited ? call($, 'Edit', { file_path: `/p/${edited}` }) : call($, 'Bash', { command }))
    }
    files['WORK.md'] = `- [x] One (check: ${check})\n- [ ] Two\n\n`
    await clock.advance(2100)
    const icon = (await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))[0]
    await ui.unmount()
    return icon
  }
  const named = `\`${NODE}\``

  test('failed: no tick, also when the step changed only notes', async ($, on) => {
    expect(await shown($, on, named, [[NODE, bad]])).toBe('failed')
  })
  test('failed, as the exit code it printed says', async ($, on) => {
    expect(await shown($, on, named, [[`${NODE}; echo "exit=$?"`, { text: 'exit=1' }]])).toBe('failed')
  })
  test('failed, and a check of another kind does not mend it', async ($, on) => {
    expect(await shown($, on, named, [[NODE, bad], ['npm test', { text: '3 passed' }]])).toBe('failed')
  })
  test('failed and then passed', async ($, on) => {
    expect(await shown($, on, named, [[NODE, bad], [`${NODE} && echo ok`, { text: 'ok' }]])).toBe('done')
  })
  test('passed: the step is done at once', async ($, on) => {
    expect(await shown($, on, named, [[NODE]], 'package.json')).toBe('done')
  })
  test('passed, as the exit code it printed says', async ($, on) => {
    expect(await shown($, on, named, [[`cd /p && ${NODE}; echo "exit=$?"`, { text: 'exit=0' }]], 'package.json')).toBe('done')
  })
  test('still running in the background shows nothing', async ($, on) => {
    expect(await shown($, on, named, [[NODE, { text: '', result: { backgroundTaskId: 'b1' } }]])).toBe('unchecked')
  })
  test('in the background counts once it has ended', async ($, on) => {
    const files = { 'WORK.md': `- [~] One (check: ${named})\n- [ ] Two\n` }
    const { clock, answers } = engine(on, files)
    answers[NODE] = MOVED
    await $.session.start(START)
    const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
    await clock.advance(1100)
    await call($, 'Bash', { command: NODE })
    files['WORK.md'] = `- [x] One (check: ${named})\n- [ ] Two\n\n`
    await clock.advance(2100)
    const icon = async () => (await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))[0]
    expect(await icon()).toBe('unchecked')
    await ended($, 'b1', 'failed with exit code 1')
    expect(await icon()).toBe('failed')
    await ui.unmount()
  })
  test('never ran: another check that passes says nothing about it', async ($, on) => {
    expect(await shown($, on, named, [['npm test', { text: '3 passed' }]], 'package.json')).toBe('unchecked')
  })
  test('never ran: it was only searched for, printed or written down', async ($, on) => {
    const cite = `grep -n ${JSON.stringify(NODE)} WORK.md`
    expect(await shown($, on, '`./tally add 2`', [["echo 'then; ./tally add 2'"], ['grep -n "./tally add 2" WORK.md'], ['cat > NOTES.md <<E\n./tally add 2\nE'], [cite]])).toBe('unchecked')
  })
  test('is not one with more to its name', async ($, on) => {
    expect(await shown($, on, '`node cli.js a`', [['node cli.js a.txt'], ['node cli.js a --quiet']])).toBe('unchecked')
  })
  test('with a pipe is run as a whole', async ($, on) => {
    const pipe = 'node cli.js --json a.txt | node -e "JSON.parse(1)"'
    expect(await shown($, on, `\`${pipe}\``, [[`chmod +x cli.js && ${pipe}; echo "exit=$?"; node cli.js a.txt`, { text: 'exit=0\n{"lines":2}' }]], 'cli.js')).toBe('done')
  })
  test('whose result is hidden shows nothing', async ($, on) => {
    expect(await shown($, on, named, [[`${NODE} | tail -3`]])).toBe('unchecked')
  })
  test('beside a build needs to pass as well', async ($, on) => {
    expect(await shown($, on, '`npm run build && node dist/cli.js --version`', [['npm run build']], 'cli.ts')).toBe('unchecked')
  })
  test('beside a build, both passed', async ($, on) => {
    const both = 'npm run build && node dist/cli.js --version'
    expect(await shown($, on, `\`${both}\``, [[both]], 'cli.ts')).toBe('done')
  })

  describe('needs to pass again', () => {
    const OK = [NODE, { text: '' }] as Did
    const again = (command: string, check = named, first = NODE, then: Did[] = []) => async ($: any, on: On) =>
      shown($, on, check, [[first], [command], ...then])

    test('once the notes it looks at are changed', async ($, on) => {
      expect(await shown($, on, named, [OK, ['Edit README.md']])).toBe('unchecked')
    })
    test('by a shell command', async ($, on) => {
      expect(await again("sed -i 's/--json//' README.md")($, on)).toBe('unchecked')
    })
    test('by a line added to them', async ($, on) => {
      expect(await again('cd /p && echo more >> README.md')($, on)).toBe('unchecked')
    })
    test('by a script', async ($, on) => {
      expect(await again("python3 - <<'E'\nopen('README.md', 'w').write('x')\nE")($, on)).toBe('unchecked')
    })
    test('and has then passed', async ($, on) => {
      expect(await again('echo more >> README.md', named, NODE, [OK])($, on)).toBe('done')
    })
    test('or passes in the command that changes them', async ($, on) => {
      expect(await again(`echo more >> README.md && ${NODE}`)($, on)).toBe('done')
    })
    test('when it looks at the folder they are in', async ($, on) => {
      const grep = 'grep -rq "## Use" docs'
      expect(await again('echo more >> docs/guide/a.md', `\`${grep}\``, grep)($, on)).toBe('unchecked')
    })
    test('also when it is a known check', async ($, on) => {
      const lint = 'npx prettier --check README.md'
      expect(await again('echo more >> README.md', `\`${lint}\``, lint)($, on)).toBe('unchecked')
    })

    test('which files a check looks at', () => {
      const about = (path: string, ...checks: string[]) => checks.map(check => isAbout(check, path))
      const yes = ['grep -q x docs/a.md', 'cd docs && grep -q x a.md', 'grep -q x ./docs/a.md', 'grep -q x /p/docs/a.md', 'grep -rq x docs/', 'grep -rq x .', 'npx markdownlint "**/*.md"', 'cat docs/*.md']
      expect(about('docs/a.md', ...yes)).toEqual(yes.map(() => true))
      const no = ['grep -q x README.md', 'grep -q x docs/b.md', 'grep -rq x src', 'npx eslint .', 'npm test', 'node -e "2 * 3"', 'cat src/*.md', 'node docs/a.mjs']
      expect(about('docs/a.md', ...no)).toEqual(no.map(() => false))
    })

    test('but not for other notes', async ($, on) => {
      expect(await shown($, on, named, [OK, ['Edit CHANGELOG.md'], ['echo more >> docs/a.md'], ['cat README.md > /tmp/README.md']])).toBe('done')
    })
    test('nor for notes that a test run does not name', async ($, on) => {
      expect(await again('echo more >> README.md', '`npm test`', 'npm test')($, on)).toBe('done')
    })
    test('nor when only the progress file changed, which marks the step', async ($, on) => {
      const grep = 'grep -q "One" WORK.md'
      expect(await shown($, on, `\`${grep}\``, [[grep], ['Edit WORK.md'], ["sed -i 's/~/x/' WORK.md"]])).toBe('done')
    })
  })

  test('is one only where the plan names a command', () => {
    const checksOf = (check: string) => parseProgress(`- [ ] One (check: ${check})\n`).steps[0]?.checks
    expect(checksOf('`node a.js` and `test -f b.txt`')).toEqual(['node a.js', 'test -f b.txt'])
    expect(checksOf('run `./smoke`')).toEqual(['./smoke'])
    expect(checksOf('`cd app && node a.js`')).toEqual(['node a.js'])
    expect(checksOf('`README.md` exists')).toEqual([])
    expect(checksOf('`countText(text)` works')).toEqual([])
    expect(checksOf('the list shows `two items`')).toEqual([])
    expect(checksOf('`node a.js` prints `two items`')).toEqual(['node a.js'])
    expect(checksOf('`npm test`, which prints `all good`')).toEqual(['npm test'])
    expect(checksOf('the app opens with `npm run dev`')).toEqual([])
    const table = parseProgress('| Step | Status | Check |\n|---|---|---|\n| One | done | `node a.js \\| node b.js` |\n')
    expect(table.steps[0]?.checks).toEqual(['node a.js | node b.js'])
  })
})

describe('a failure on code that is put back while other files stay changed', () => {
  type Ran = { text: string; isError?: true }
  type Did = [command: string, ran?: Ran] | [tool: 'Edit' | 'Write', file: string]
  const [FAILED, PASSED]: [Ran, Ran] = [{ text: 'Exit code 1\n1 failed', isError: true }, { text: '3 passed' }]
  const fails = (command = 'npm test'): Did => [command, FAILED]
  const passes = (command = 'npm test'): Did => [command, PASSED]
  const [SAVE, BREAK, BACK]: [Did, Did, Did] = [['cp src/a.ts /tmp/s/a.bak'], ["sed -i 's/1/2/' src/a.ts"], ['cp /tmp/s/a.bak src/a.ts']]
  const OTHER: Did = ['Edit', 'src/b.ts']
  const CHECKOUT: Did = ['git checkout -- src/a.ts']
  /** How the step shows after these commands, when it is marked done; each can run several times. */
  const after = async ($: any, on: On, did: Did[], files: Record<string, string> = {}) => {
    const answers: Record<string, object[]> = { Write: did.map(() => ({ text: '', result: { type: 'create' } })) }
    const calls = did.map(([command, ran]): [string, object] => {
      if (typeof ran === 'string') return [command, { file_path: `/p/${ran}` }]
      answers[command] = [...(answers[command] ?? []), ran ?? { text: '' }]
      return bash(command)
    })
    return (await played($, on, [...RUN, START_1, ...calls, DONE_1], answers, '/p', files)).icons[0]
  }
  const CLEARED: [string, Did[]][] = [
    ['from a copy made before the other change', [SAVE, OTHER, passes(), BREAK, fails(), BACK]],
    ['by git', [OTHER, passes(), BREAK, fails(), CHECKOUT]],
    ['a whole folder, with a new file beside the changes', [['Write', 'src/new.ts'], passes(), BREAK, fails(), ['git checkout -- src']]],
    ['several times', [OTHER, passes(), BREAK, fails(), CHECKOUT, BREAK, fails(), CHECKOUT]],
    ['after a broader check had passed', [OTHER, passes(), BREAK, fails('npm test -- a'), CHECKOUT]],
  ]
  for (const [name, did] of CLEARED)
    test(`is cleared when the check had passed with those: ${name}`, async ($, on) => {
      expect(await after($, on, did)).toBe('unchecked')
    })
  test('and the step then needs a check again', async ($, on) => {
    expect(await after($, on, [OTHER, passes(), BREAK, fails(), CHECKOUT, passes()])).toBe('done')
  })
  const KEPT: [string, Did[]][] = [
    ['no check had seen the other change', [OTHER, BREAK, fails(), CHECKOUT]],
    ['it failed with the other change too', [OTHER, fails(), BREAK, fails(), CHECKOUT]],
    ['it passed, and then failed with the other change', [OTHER, passes(), fails(), BREAK, fails(), CHECKOUT]],
    ['only another kind of check had passed', [OTHER, passes('npm run lint'), BREAK, fails(), CHECKOUT]],
    ['only a part of it had passed', [OTHER, passes('npm test -- b'), BREAK, fails(), CHECKOUT]],
    ['the other file changed after that pass', [SAVE, passes(), BREAK, OTHER, fails(), BACK]],
    ['both changed in one command', [OTHER, passes(), ["sed -i 's/1/2/' src/a.ts src/b.ts"], fails(), CHECKOUT]],
    ['what is put back is older than what passed', [['Edit', 'src/a.ts'], OTHER, passes(), BREAK, fails(), CHECKOUT]],
    ['what else changed is not known', [SAVE, ["python3 - <<'E'\nimport sys\nopen(sys.argv[1], 'w').write('x')\nE"], passes(), BREAK, fails(), BACK]],
    ['another file is put back', [OTHER, passes(), BREAK, fails(), ['git checkout -- src/c.ts']]],
  ]
  for (const [name, did] of KEPT)
    test(`stays when ${name}`, async ($, on) => {
      expect(await after($, on, did)).toBe('failed')
    })

  describe('or in a new file that is deleted again', () => {
    const PROBE = 'src/probe.test.ts'
    const MADE = `cat > ${PROBE} <<'E'\n1\nE`
    const RUN_IT = `npx vitest run ${PROBE}`
    const GONE: [string, Did[]][] = [
      ['made with a tool', [['Write', PROBE], fails(RUN_IT), [`rm ${PROBE}`]]],
      ['made in the shell', [[MADE], fails(RUN_IT), [`rm -f ./${PROBE}`]]],
      ['changed since', [['Write', PROBE], ['Edit', PROBE], fails(RUN_IT), [`rm ${PROBE}`]]],
      ['all in one command', [[`${MADE}\n${RUN_IT} 2>&1 | tail -3; rm ${PROBE}`, { text: '1 failed' }]]],
      ['and another file too, which is a change like any other', [['Write', PROBE], fails(), [`rm ${PROBE} src/a.ts`]]],
      ['two of them', [['Write', PROBE], ['Write', 'src/other.test.ts'], fails(), [`rm ${PROBE} src/other.test.ts`]]],
      ['beside a change that had passed', [OTHER, passes(), ['Write', PROBE], fails(RUN_IT), [`rm ${PROBE}`]]],
    ]
    for (const [name, did] of GONE)
      test(`is cleared: ${name}`, async ($, on) => {
        expect(await after($, on, did)).toBe('unchecked')
      })
    const STAYS: [string, Did[], Record<string, string>?][] = [
      ['the file was there before', [[MADE], fails(RUN_IT), [`rm ${PROBE}`]], { [PROBE]: '1' }],
      ['another file is deleted', [['Write', PROBE], fails(), ['rm src/a.ts']], { 'src/a.ts': '1' }],
      ['it is written again after that', [[`echo 1 > ${PROBE}; ${RUN_IT}; rm ${PROBE}; echo 2 > ${PROBE}`, { text: '1 failed' }]]],
      ['its whole folder is deleted', [['Write', PROBE], fails(), ['rm -rf src']], { 'src/a.ts': '1' }],
      ['another change had not passed', [OTHER, ['Write', PROBE], fails(RUN_IT), [`rm ${PROBE}`]]],
      ['another file changed after it', [['Write', PROBE], OTHER, fails(), [`rm ${PROBE}`]]],
      ['it could not be deleted', [['Write', PROBE], fails(RUN_IT), [`rm ${PROBE}`, { text: 'Exit code 1\nrm: cannot remove', isError: true }]]],
    ]
    for (const [name, did, files] of STAYS)
      test(`stays when ${name}`, async ($, on) => {
        expect(await after($, on, did, files)).toBe('failed')
      })
  })

  describe('and another check follows in the same command', () => {
    const [CHANGE, UNDO] = ["sed -i 's/1/2/' src/a.ts", 'git checkout -q -- src/a.ts']
    const run = async ($: any, on: On, command: string, text: string, isError?: true) => after($, on, [[command, isError ? { text, isError } : { text }]])
    const COUNTS: [string, string, string][] = [
      ['by how the command ended', `${CHANGE}; npm test; ${UNDO}; npm run lint`, '1 failed'],
      ['by the exit code it printed', `${CHANGE}; npm test | tail -1; ${UNDO}; npm run lint > l.txt; echo "lint=$?"; tail -3 l.txt`, '1 failed\nlint=0\nok'],
      ['under its own title', `${CHANGE}; npm test | tail -1; ${UNDO}; echo "== put back"; npm run lint | tail -2`, '1 failed\n== put back\n0 errors'],
      ['as cargo says that it finished', `${CHANGE}; cargo test | tail -1; ${UNDO}; cargo build 2>&1 | tail -1`, 'test result: FAILED. 0 passed; 1 failed\n    Finished `dev` profile in 1s'],
      ['as cargo stops at the first failure', `${CHANGE}; cargo test a | grep "test result"; ${UNDO}; cargo test b | grep "test result"`, 'test result: FAILED. 0 passed; 1 failed\ntest result: ok. 1 passed; 0 failed'],
      ['from a copy', `cp src/a.ts /tmp/s/a.bak; ${CHANGE}; npm test; cp /tmp/s/a.bak src/a.ts; npm run lint`, '1 failed'],
      ['after a new file is deleted', "cat > src/p.test.ts <<'E'\n1\nE\nnpx vitest run src/p.test.ts; rm src/p.test.ts; npm run lint", '1 failed'],
    ]
    for (const [name, command, text] of COUNTS)
      test(`that one counts: ${name}`, async ($, on) => {
        expect(await run($, on, command, text)).toBe('done')
      })
    test('but the first one does not, also when it passed', async ($, on) => {
      const files: Record<string, string> = { 'WORK.md': '- [~] One (check: `npm test`)\n- [ ] Two\n' }
      const { clock, answers } = engine(on, files)
      const command = `${CHANGE}; npm test; ${UNDO}; npm run lint`
      answers[command] = { text: '3 passed' }
      await $.session.start(START)
      const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
      await clock.advance(1100)
      await call($, 'Bash', { command })
      files['WORK.md'] = '- [x] One (check: `npm test`)\n- [ ] Two\n\n'
      await clock.advance(2100)
      expect((await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))[0]).toBe('unchecked')
      await ui.unmount()
    })
    const NOT: [string, string, string, true?][] = [
      ['it failed', `${CHANGE}; npm test; ${UNDO}; npm run lint`, 'Exit code 1\n1 failed', true],
      ['it failed under its own title', `${CHANGE}; npm test | tail -1; ${UNDO}; echo "== put back"; npm run lint | tail -2`, '1 failed\n== put back\n2 errors'],
      ['its exit code says it failed', `${CHANGE}; npm test | tail -1; ${UNDO}; npm run lint > l.txt; echo "lint=$?"`, '1 failed\nlint=1'],
      ['its result is hidden', `${CHANGE}; npm test; ${UNDO}; npm run lint | tail -2`, '1 failed\nx'],
      ['it is a script, which may say so only in words', `${CHANGE}; npm test; ${UNDO}; ./check.sh`, '1 failed'],
      ['the file may not have been put back', `${CHANGE}; npm test && ${UNDO}; npm run lint`, '1 failed'],
      ['putting it back failed', `cp src/a.ts /tmp/s/a.bak; ${CHANGE}; npm test; cp /tmp/s/a.bak src/a.ts; npm run lint`, '1 failed\ncp: cannot stat x'],
      ['another file is put back', `${CHANGE}; npm test; git checkout -- src/b.ts; npm run lint`, '1 failed'],
      ['another file was changed too', `${CHANGE}; sed -i 's/1/2/' src/b.ts; npm test; ${UNDO}; npm run lint`, '1 failed'],
    ]
    const REAL: [string, string][] = [
      ['a file is changed and put back', `npm test; ${CHANGE}; npm run lint; ${UNDO}`],
      ['a new file is made and deleted', "npm test; cat > src/p.test.ts <<'E'\n1\nE\nnpx vitest run src/p.test.ts; rm src/p.test.ts"],
      ['a file is changed and put back, and another check runs', `npm test; ${CHANGE}; npm run lint; ${UNDO}; npm run build`],
      ['a script changes a file, after which it is put back', `npm test; python3 - <<'E'\nopen('src/a.ts', 'w').write('x')\nE\nnpm run lint; ${UNDO}; npm run build`],
    ]
    for (const [name, command] of REAL)
      test(`stays when the first check fails before ${name}`, async ($, on) => {
        expect(await run($, on, command, '1 failed\n0 errors')).toBe('failed')
      })
    const SHOWN: [string, string, string][] = [
      ['by its result', `cargo test a | grep "test result"; ${CHANGE}; cargo test a | grep "test result"; ${UNDO}`, 'test result: ok. 1 passed; 0 failed\ntest result: FAILED. 0 passed; 1 failed'],
      ['by its exit code', `npm test > t.txt; echo "test=$?"; ${CHANGE}; npm test | tail -1; ${UNDO}`, 'test=0\n1 failed'],
      ['before a title', `npm test | tail -1; echo "== without the fix"; ${CHANGE}; npm test | tail -1; ${UNDO}`, '3 passed\n== without the fix\n1 failed'],
      ['as a build that finished', `cargo build 2>&1 | tail -1; ${CHANGE}; cargo test a | tail -1; ${UNDO}`, '    Finished `dev` profile in 1s\ntest result: FAILED. 0 passed; 1 failed'],
    ]
    for (const [name, command, text] of SHOWN)
      test(`is cleared when the check had passed before the change: ${name}`, async ($, on) => {
        expect(await run($, on, command, text)).toBe('unchecked')
      })
    test('stays when it failed both before the change and with it', async ($, on) => {
      const command = `cargo test | grep "test result"; ${CHANGE}; cargo test | grep "test result"; ${UNDO}`
      const text = 'test result: ok. 9 passed; 0 failed\ntest result: FAILED. 0 passed; 1 failed\ntest result: FAILED. 0 passed; 1 failed'
      expect(await run($, on, command, text)).toBe('failed')
    })
    test('stays when only a build of the changed code is seen to end well', async ($, on) => {
      const command = `${CHANGE}; cargo test | tail -1; cargo build 2>&1 | tail -1; ${UNDO}; cargo build 2>&1 | tail -1`
      const text = 'test result: FAILED. 0 passed; 1 failed\n    Finished `dev` profile in 1s\nwarning: build failed, waiting for other jobs to finish...'
      expect(await run($, on, command, text)).toBe('failed')
    })
    for (const [name, command, text, isError] of NOT)
      test(`stays when ${name}`, async ($, on) => {
        expect(await run($, on, command, text, isError)).toBe('failed')
      })
  })

  describe('or only in an old log that the command shows first', () => {
    const LOG = { 'old.log': 'start\nTests  2 failed\n' }
    const shown = (command: string, text: string, files: Record<string, string> = LOG) => async ($: any, on: On) => after($, on, [['Edit', 'a.ts'], [command, { text }]], files)
    test('is none: all of it', async ($, on) => {
      expect(await shown('cat old.log; npm test | tail -1', 'start\nTests  2 failed\nTests  3 passed')($, on)).toBe('done')
    })
    test('its end', async ($, on) => {
      expect(await shown('cd /p && tail -n 1 old.log; npm test | tail -1', 'Tests  2 failed\nTests  3 passed')($, on)).toBe('done')
    })
    test('its start', async ($, on) => {
      expect(await shown('head -2 old.log; npm test | tail -1', 'start\nTests  2 failed\nTests  3 passed')($, on)).toBe('done')
    })
    const STAYS: [string, string, string, Record<string, string>?][] = [
      ['the check says it too', 'tail -1 old.log; npm test | tail -1', 'Tests  2 failed\nTests  2 failed'],
      ['the check fails with another number', 'tail -1 old.log; npm test | tail -1', 'Tests  2 failed\nTests  1 failed'],
      ['the log is not what was shown', 'cat old.log; npm test | tail -1', 'Tests  2 failed\nTests  3 passed'],
      ['the log is that of this check', 'npm test > old.log; cat old.log; npm run lint | tail -1', 'start\nTests  2 failed\n0 errors'],
      ['something may have written it just now', './run-all; cat old.log; npm test | tail -1', 'start\nTests  2 failed\nTests  3 passed'],
      ['the log is not there', 'cat old.log; npm test | tail -1', 'start\nTests  2 failed\nTests  3 passed', {}],
    ]
    for (const [name, command, text, files] of STAYS)
      test(`but stays when ${name}`, async ($, on) => {
        expect(await shown(command, text, files)($, on)).toBe('failed')
      })
  })
})

describe('notes that a test opens itself need its check again when they change', () => {
  const READS = "const text = readFileSync('README.md', 'utf8')\n"
  /** A step that passed its check, after which a notes file changes. */
  const after = async ($: any, on: On, files: Record<string, string>, check = 'npm test', note = 'README.md') => {
    const calls = [...RUN, START_1, EDIT, bash(check), ['Edit', { file_path: `/p/${note}` }] as [string, object], DONE_1]
    return (await played($, on, calls, { [check]: { text: '3 passed' } }, '/p', files)).icons[0]
  }
  const OPENS: [string, Record<string, string>, string?, string?][] = [
    ['a test', { 'test/readme.test.js': READS }],
    ['by a path', { 'src/a/readme.test.ts': "const url = new URL('../../README.md', import.meta.url)" }],
    ['in Python', { 'tests/test_docs.py': "text = (ROOT / 'docs/use.md').read_text()" }, 'pytest', 'docs/use.md'],
    ['in Rust', { 'crates/app/tests/docs.rs': 'const TEXT: &str = include_str!("../../../README.md");' }, 'cargo test'],
    ['by joined names', { 'tests/docs.rs': 'let text = fs::read_to_string(root().join("docs").join("use.md")).unwrap();' }, 'cargo test', 'docs/use.md'],
    ['a script that looks for the word "saved" in them', { 'check.sh': 'grep -q "the saved theme" docs/use.md\ngrep -q "^S1:" docs/use.md\n' }, './check.sh', 'docs/use.md'],
    ['a script that the check names', { 'scripts/check-docs.sh': '#!/bin/sh\ngrep -q "## Use" README.md\n' }, 'sh scripts/check-docs.sh'],
    ['a script among those the check runs', { 'check.sh': 'for t in tests/*.sh; do sh "$t"; done', 'tests/docs.sh': 'grep -q Use README.md\n' }, './check.sh'],
    ['by a name of its own', { 'tests/docs.rs': 'const NOTES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/README.md");' }, 'cargo test'],
    ['by a name that other code has', { 'test/a.test.js': "import { GUIDE } from '../src/paths.js'\nreadFileSync(GUIDE)", 'src/paths.js': "export const GUIDE = 'docs/use.md'" }, 'npm test', 'docs/use.md'],
    ['by a name that code behind other code has', { 'test/a.test.ts': "import { list } from '../src/list'", 'src/list/index.ts': "export * from '@/lib/paths'", 'src/lib/paths.ts': "export const PATHS = {\n  notes: 'README.md',\n}" }],
    ['by a name that a Python module has', { 'tests/test_a.py': 'from app.paths import GUIDE\n', 'src/app/paths.py': 'GUIDE = DOCS / "use.md"\n' }, 'pytest', 'docs/use.md'],
    ['by a name that a module beside a Python test has', { 'app/test_a.py': 'from . import (\n    names,\n    paths,\n)\n', 'app/paths.py': 'GUIDE = "README.md"\n' }, 'pytest'],
    ['by a name that a helper of the tests has', { 'tests/a.test.ts': "import { FILES } from './names'", 'tests/names.ts': "export const FILES = { notes: 'README.md' }" }],
    ['by a list of names in Rust', { 'src/docs.rs': 'pub const DOCS: &[&str] = &["LICENSE", "README.md"];' }, 'cargo test'],
    ['by a name that Go code beside it has', { 'cmd/a_test.go': 'func TestA(t *testing.T) { check(t, notes) }', 'cmd/notes.go': 'const notes = "README.md"' }, 'go test ./...'],
    ['by a name that code of the script has', { 'tools/check.mjs': "import { NOTES } from './names.mjs'", 'tools/names.mjs': "export const NOTES = ['README.md', 'docs/use.md']" }, 'node tools/check.mjs'],
    ['a script behind npm test', { 'package.json': '{"scripts":{"test":"node tools/docs.mjs"}}', 'tools/docs.mjs': READS }],
  ]
  for (const [name, files, check, note] of OPENS)
    test(`${name}`, async ($, on) => {
      expect(await after($, on, files, check, note)).toBe('unchecked')
    })
  const NOT: [string, Record<string, string>, string?, string?][] = [
    ['no test names it', { 'test/a.test.js': "readFileSync('LICENSE')" }],
    ['another file of that name ending', { 'test/a.test.js': "readFileSync('OLD-README.md')" }],
    ['a test writes one of its own', { 'test/a.test.js': "writeFileSync(join(dir, 'README.md'), '# hi')\nexpect(readFileSync(join(dir, 'README.md'))).toBe(1)" }],
    ['only a comment on Rust code names it', { 'src/lib.rs': '//! Reads the form (see `docs/README.md`).\n/// Opens what README.md says.\nfn a() {}' }, 'cargo test'],
    ['it is only a word in a list', { 'src/find.rs': 'assert!(rank("read", "README.md", "spread.md"));' }, 'cargo test'],
    ['only a script in the tests folder names it, which this check does not run', { 'tests/bench.sh': 'cat docs/README.md\n' }, 'cargo test'],
    ['a Python test writes one of its own', { 'tests/test_a.py': '(tmp / "README.md").write_text("# hi")\nassert (tmp / "README.md").read_text()' }, 'pytest'],
    ['a script writes one of its own', { 'check.sh': 'echo hi > "$T/README.md"\ngrep -q hi "$T/README.md"\n' }, './check.sh'],
    ['only a comment names it', { 'test/a.test.js': "// See README.md, or open('README.md')\ntest('x')" }],
    ['the check runs no tests', { 'test/readme.test.js': READS }, 'npm run lint'],
    ['only other code names it', { 'src/release.js': READS }],
    ['code that a test imports only says it', { 'test/a.test.js': "import { help } from '../src/help.js'", 'src/help.js': "export const help = 'See README.md for more.'" }],
    ['code that a test imports writes it', { 'test/a.test.js': "import '../src/release.js'", 'src/release.js': "writeFileSync('README.md', text)" }],
    ['only code with the name of a package that a test imports names it', { 'test/a.test.js': "import { x } from 'release'", 'src/release.js': READS }],
    ['only code that no test imports names it', { 'test/a.test.js': "import '../src/a.js'", 'src/a.js': 'export {}', 'src/b/a.js': READS }],
    ['it is in a package', { 'node_modules/x/test/readme.test.js': READS }],
  ]
  for (const [name, files, check, note] of NOT)
    test(`but not when ${name}`, async ($, on) => {
      expect(await after($, on, files, check, note)).toBe('done')
    })
  test('and the check then completes the step', async ($, on) => {
    const calls = [...RUN, START_1, EDIT, bash('npm test'), ['Edit', { file_path: '/p/README.md' }] as [string, object], bash('npm test'), DONE_1]
    expect((await played($, on, calls, { 'npm test': { text: '3 passed' } }, '/p', { 'test/readme.test.js': READS })).icons[0]).toBe('done')
  })
})

describe('a command counts in its own order', () => {
  const after = async ($: any, on: On, commands: [string, string][]) => {
    const answers: Record<string, { text: string }[]> = {}
    for (const [command, text] of commands) answers[command] = [...(answers[command] ?? []), { text }]
    return (await played($, on, [...RUN, START_1, ...commands.map(([command]) => bash(command)), DONE_1], answers)).icons[0]
  }
  const NOT_SEEN: [string, string][] = [
    ['sed', "npm test; sed -i 's/1/2/' src/a.ts"],
    ['a new file', 'npm test 2>&1 | tail -3; echo 1 > src/b.ts'],
    ['a copy of another file', 'npm test; cp /tmp/s/new.ts src/a.ts'],
    ['another branch', 'npm test; git switch old'],
    ['a patch', 'npm test; git apply a.patch'],
    ['put back by git', 'npm test; git checkout -- src/a.ts'],
    ['a script', "npm test && python3 - <<'E'\nopen('src/a.ts', 'w').write('x')\nE"],
  ]
  for (const [name, command] of NOT_SEEN)
    test(`code changed after its check needs another: ${name}`, async ($, on) => {
      expect(await after($, on, [[command, '3 passed']])).toBe('unchecked')
    })
  const SEEN: [string, string][] = [
    ['before it', "sed -i 's/1/2/' src/a.ts; npm test"],
    ['by a script before it, and another script only reads after it', "python3 - <<'E'\nopen('src/a.ts', 'w').write('x')\nE\nnpm test\npython3 - <<'E'\nprint(open('src/a.ts').read())\nE"],
    ['before a function that checks it is called', "t(){\nnpm test\n}\nsed -i 's/1/2/' src/a.ts\nt"],
    ['only notes after it', 'npm test; echo done >> notes.txt; cp out.png /tmp/x.png'],
    ['not at all, by git that only looks or names a branch', 'npm test; git switch -c next; git merge-base --is-ancestor a main; git apply --stat a.patch'],
    ['only pictures for the docs after it', 'npm test; cp target/a.png docs/a.png; cd $S/try && rm -f *'],
    ['in a new file that is deleted again', "npm test; echo 1 > src/p.ts; node src/p.ts; rm src/p.ts"],
  ]
  for (const [name, command] of SEEN)
    test(`and else it does not: changed ${name}`, async ($, on) => {
      expect(await after($, on, [[command, '3 passed']])).toBe('done')
    })
  test('a temporary test that passed and is deleted leaves the step done', async ($, on) => {
    const commands: [string, string][] = [["sed -i 's/1/2/' src/a.ts; npm test", '3 passed'], ["echo 1 > src/p.test.ts; npx vitest run src/p.test.ts", '1 passed'], ['rm src/p.test.ts', '']]
    expect(await after($, on, commands)).toBe('done')
  })
  const A = "sed -i 's/1/2/' src/a.ts"
  const DELETED: [string, [string, string][]][] = [
    ['after an edit', [[A, ''], ['echo 1 > src/p.ts', ''], ['npm test', '3 passed'], ['rm src/p.ts', '']]],
    ['in the command that checks', [[A, ''], ['echo 1 > src/p.ts', ''], ['npm test; rm src/p.ts', '3 passed']]],
    ['before an edit', [['echo 1 > src/p.ts', ''], [A, ''], ['npm test', '3 passed'], ['rm src/p.ts', '']]],
  ]
  for (const [when, commands] of DELETED) {
    test(`other changes need a check without a new file that is deleted: made ${when}`, async ($, on) => {
      expect(await after($, on, commands)).toBe('unchecked')
    })
    test(`and one that passes then is enough: made ${when}`, async ($, on) => {
      expect(await after($, on, [...commands, ['npm test', '3 passed']])).toBe('done')
    })
  }
  const NO_OTHER: [string, [string, string][]][] = [
    ['nothing else changed', []],
    ['a check had passed before it was made', [[A, ''], ['npm test', '3 passed']]],
  ]
  for (const [why, commands] of NO_OTHER)
    test(`a new file that is deleted needs no other check when ${why}`, async ($, on) => {
      expect(await after($, on, [...commands, ['echo 1 > src/p.ts', ''], ['npm run lint', '0 errors'], ['rm src/p.ts', '']])).toBe('done')
    })
  const PIPED: [string, string, string][] = [
    ['done', 'before', "./a_10_b.sh | grep -v x | grep ok; sed -i 's/1/2/' src/a.ts; ./a_10_b.sh | grep -v x | grep ok"],
    ['unchecked', 'after', "./a_10_b.sh | grep -v x | grep ok; sed -i 's/1/2/' src/a.ts"],
  ]
  for (const [shown, when, command] of PIPED)
    test(`a named check of several parts, and a change ${when} it`, async ($, on) => {
      const files: Record<string, string> = { 'WORK.md': '- [~] One (check: `./a_10_b.sh | grep -v x | grep ok`)\n- [ ] Two\n' }
      const { clock, answers } = engine(on, files)
      answers[command] = { text: 'ok' }
      await $.session.start(START)
      const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
      await clock.advance(1100)
      await call($, 'Bash', { command })
      files['WORK.md'] = '- [x] One (check: `./a_10_b.sh | grep -v x | grep ok`)\n- [ ] Two\n\n'
      await clock.advance(2100)
      expect((await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))[0]).toBe(shown)
      await ui.unmount()
    })
  test('each check is about the code at its time', async ($, on) => {
    const files: Record<string, string> = { 'WORK.md': '- [~] One (check: `npm test`)\n- [ ] Two\n' }
    const { clock, answers } = engine(on, files)
    const command = "npm test; sed -i 's/1/2/' src/a.ts; npm run lint"
    answers[command] = { text: '3 passed\n0 errors' }
    await $.session.start(START)
    const ui = await $.ui.mount({ ...pane(), surface: 'desktop' })
    await clock.advance(1100)
    await call($, 'Bash', { command })
    files['WORK.md'] = '- [x] One (check: `npm test`)\n- [ ] Two\n\n'
    await clock.advance(2100)
    expect((await ui.findAll({ type: 'Svg' })).slice(2).map((s: any) => String(s.props.alt))[0]).toBe('unchecked')
    await ui.unmount()
  })
  const OTHER_FILE: [string, string][] = [
    ['by git', "sed -i 's/1/2/' src/a.ts; npm test | tail -1; git checkout -- src/b.ts"],
    ['from a copy', "sed -i 's/1/2/' src/a.ts; npm test | tail -1; cp /tmp/s/b.bak src/b.ts"],
    ['after only a copy was made', 'cp src/a.ts /tmp/s/a.bak; npm test | tail -1; git checkout -- src/b.ts'],
  ]
  for (const [name, command] of OTHER_FILE)
    test(`a failure stays when another file is put back ${name}`, async ($, on) => {
      expect(await after($, on, [[command, '1 failed']])).toBe('failed')
    })
  const SAME: [string, string][] = [
    ['a script changed it', 'python3 /tmp/s/break.py; npm test | tail -1; git checkout -- src/a.ts'],
    ['it is named by a variable', 'sed -i "s/1/2/" $F; npm test | tail -1; git checkout -- src/a.ts'],
    ['its copy is in the build folder', "cp src/a.ts target/a.narrow; sed -i 's/1/2/' src/a.ts; npm test | tail -1; cp target/a.narrow src/a.ts"],
    ['its copy has a name of two words', "cp src/a.ts /tmp/s/a.ts.pre-break; sed -i 's/1/2/' src/a.ts; npm test | tail -1; cp /tmp/s/a.ts.pre-break src/a.ts"],
    ['git asks about each change', "sed -i 's/1/2/' src/a.ts; npm test | tail -1; git checkout -p -- src/a.ts; sed -i 's/2/1/' src/a.ts"],
    ['a function changes, checks and puts back', "cp src/a.ts /tmp/s/a.bak\nt(){ npm test | tail -1; cp /tmp/s/a.bak src/a.ts; }\nsed -i 's/1/2/' src/a.ts; t one\nsed -i 's/1/3/' src/a.ts; t two"],
    ['its folder is put back', "sed -i 's/1/2/' src/a.ts; npm test | tail -1; git checkout -- src"],
  ]
  for (const [name, command] of SAME)
    test(`but not when it may be the same: ${name}`, async ($, on) => {
      expect(await after($, on, [[command, '1 failed']])).toBe('unchecked')
    })
  const STAYS: [string, [string, string][]][] = [
    ['checks run at the same time', [
      ["npm test > $t/a 2>&1 & npm run lint > $t/b 2>&1 & wait; cat $t/b $t/a", '0 errors\n1 failed'],
      ['npm run lint', '0 errors'],
    ]],
    ['a file that had not changed is put back twice', [
      ['git commit -qam x; git checkout -- src/b.ts', ''],
      ['npm test | tail -1', '1 failed'],
      ['git checkout -- src/b.ts', ''],
    ]],
    ['or from its copy', [
      ["sed -i 's/1/2/' src/b.ts; cp src/a.ts /tmp/s/a.bak; npm run lint | tail -1; cp /tmp/s/a.bak src/a.ts; npm test | tail -1", '0 errors\n1 failed'],
      ["sed -i 's/1/2/' src/a.ts", ''],
      ['cp /tmp/s/a.bak src/a.ts', ''],
    ]],
    ['the change was committed before its file is put back', [
      ["sed -i 's/1/2/' src/a.ts; npm test | tail -1; git commit -qam x; git checkout -- src/a.ts; npm run lint | tail -1", '1 failed\n0 errors'],
      ['npm run lint', '0 errors'],
    ]],
    ['only the first of two checks before a change is seen to pass', [
      ["npm test | tail -1; npm run lint | tail -1; sed -i 's/1/2/' src/a.ts; npm test | tail -1", '3 passed\n2 errors\n3 passed'],
      ['npm test', '3 passed'],
    ]],
    ['the tests that fail before a change only compiled', [
      ["cargo test 2>&1 | tail -9; sed -i 's/1/2/' src/a.rs; cargo clippy 2>&1 | tail -1", 'Finished `test` profile\ntest result: FAILED. 1 passed; 1 failed\n    Finished `dev` profile'],
    ]],
  ]
  for (const [name, commands] of STAYS)
    test(`a failure stays when ${name}`, async ($, on) => {
      expect(await after($, on, commands)).toBe('failed')
    })
  /** What was failing on code that may be back has to pass again; another check is not enough. */
  const MAY_BE_BACK: [string, string, [string, string][], [string, string]?][] = [
    ['one of two files is put back to a commit that failed', 'unchecked', [
      ["sed -i 's/1/2/' src/a.ts; npm test | tail -1; git commit -qam x", '1 failed'],
      ["sed -i 's/2/3/' src/a.ts; sed -i 's/2/3/' src/b.ts; npm test | tail -1", '3 passed'],
      ['git checkout -- src/a.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['a copy of failing code comes back after all files were put back', 'unchecked', [
      ["sed -i 's/1/2/' src/a.ts; cp src/a.ts /tmp/s/a.bak; npm test | tail -1; git checkout -- .; npm test | tail -1", '1 failed\n3 passed'],
      ['cp /tmp/s/a.bak src/a.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['the file that git put back may not have changed at all', 'unchecked', [
      ['cp src/b.ts /tmp/s/b.bak', ''],
      ['git checkout -- src/b.ts', ''],
      ['npm test | tail -1', '1 failed'],
      ['cp /tmp/s/b.bak src/b.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['the command puts back another file only', 'failed', [
      ["sed -i 's/1/2/' src/a.ts; npm test | tail -1; sed -i 's/1/2/' src/b.ts; npm run lint | tail -1; git checkout -- src/c.ts", '1 failed\n2 errors'],
      ['npm test', '3 passed'],
    ], ['npm run lint', '0 errors']],
    ['all files are put back, and then a copy with as many other changes since', 'unchecked', [
      ["sed -i 's/1/2/' src/a.ts; npm test | tail -1", '1 failed'],
      ['cp src/a.ts /tmp/s/a.bak', ''],
      ['git checkout -- src/c.ts', ''],
      ["sed -i 's/1/2/' src/c.ts", ''],
      ['git checkout -- .; npm test | tail -1', '3 passed'],
      ['cp /tmp/s/a.bak src/a.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['all files are put back though no change was known, and then a copy', 'unchecked', [
      ['npm test', '1 failed'],
      ['cp src/b.ts /tmp/s/b.bak', ''],
      ['git checkout -- .', ''],
      ['npm test | tail -1', '3 passed'],
      ['cp /tmp/s/b.bak src/b.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['the file changed only after git put it back and the check failed', 'unchecked', [
      ['cp src/b.ts /tmp/s/b.bak', ''],
      ['git checkout -- src/b.ts', ''],
      ['npm test | tail -1', '1 failed'],
      ["sed -i 's/1/2/' src/b.ts; npm test | tail -1", '3 passed'],
      ['cp /tmp/s/b.bak src/b.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['a later run of the same command passed on other code', 'failed', [
      ["sed -i 's/1/2/' src/c.ts; git commit -qam x; npm test | tail -1; sed -i 's/2/3/' src/c.ts; npm test | tail -1", '1 failed\n3 passed'],
      ['git checkout -- src/c.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['the command prints its own exit code, and that of a check on a change that is gone', 'failed', [
      ["sed -i 's/1/2/' src/b.ts; npm test > o.txt; echo \"test=$?\"; git checkout -- src/b.ts; npm run lint > o.txt; echo \"lint=$?\"; git checkout -- src/a.ts", 'test=1\nlint=1'],
      ['npm test', '3 passed'],
    ], ['npm run lint', '0 errors']],
    ['it may come from code that was committed without that check', 'unchecked', [
      ["sed -i 's/1/2/' src/c.ts", ''],
      ['git commit -qam x', ''],
      ["sed -i 's/1/2/' src/a.ts", ''],
      ['npm run lint | tail -1', '2 errors'],
      ['git reset -q --hard', ''],
      ['npm test', '3 passed'],
    ], ['npm run lint', '0 errors']],
    ['it may come from such code, and one command does it all', 'unchecked', [
      ["sed -i 's/1/2/' src/c.ts; git commit -qam x; sed -i 's/1/2/' src/a.ts; npm run lint | tail -1; git checkout -- src/a.ts", '2 errors'],
      ['npm test', '3 passed'],
    ], ['npm run lint', '0 errors']],
    ['it may come from a new file that stays when the command puts its change back', 'unchecked', [
      ['echo 1 > src/p.ts', ''],
      ["sed -i 's/1/2/' src/b.ts; npm test | tail -1; git checkout -- src/b.ts", '1 failed'],
      ['npm run lint', '0 errors'],
    ]],
    ['it may come from an earlier change that stays when the command puts its own back from a copy', 'unchecked', [
      ['cp src/b.ts /tmp/s/b.bak', ''],
      ["sed -i 's/1/2/' src/a.ts", ''],
      ["sed -i 's/1/2/' src/b.ts; npm test; cp /tmp/s/b.bak src/b.ts", '1 failed'],
      ['npm run lint', '0 errors'],
    ]],
    ['it may come from a new file that stays when a later change is put back from a copy', 'unchecked', [
      ['echo 1 > src/p.ts', ''],
      ['cp src/b.ts /tmp/s/b.bak', ''],
      ["sed -i 's/1/2/' src/b.ts", ''],
      ['npm test | tail -1; cp /tmp/s/b.bak src/b.ts', '1 failed'],
      ['npm run lint', '0 errors'],
    ]],
    ['a copy of the code it failed on comes back after a stash', 'unchecked', [
      ["sed -i 's/1/2/' src/b.ts", ''],
      ['cp src/b.ts /tmp/s/b.bak', ''],
      ['npm test | tail -1; git stash -q; npm test', '1 failed\n3 passed'],
      ['cp /tmp/s/b.bak src/b.ts', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['one file is put back to the commit that it failed on, with the same other change', 'unchecked', [
      ["sed -i 's/1/2/' src/a.ts; git commit -qam x", ''],
      ["sed -i 's/1/2/' src/c.ts; npm test", '1 failed'],
      ["sed -i 's/2/3/' src/a.ts", ''],
      ['npm test; git checkout -- src/a.ts', '3 passed'],
      ['npm run lint', '0 errors'],
    ]],
    ['another check failed on the change that the command puts back', 'failed', [
      ['npm run lint | tail -1', '2 errors'],
      ["sed -i 's/1/2/' src/c.ts; npm run lint | tail -1", '0 errors'],
      ["sed -i 's/2/3/' src/c.ts; npm test | tail -1; npm run lint | tail -1; git checkout -- src/c.ts", '1 failed\n0 errors'],
    ], ['npm run lint', '0 errors']],
  ]
  const OUTSIDE: [string, string][] = [
    ['with one check', "cd /tmp/s/copy && sed -i 's/1/2/' src/a.ts && npm test 2>&1 | tail -1; git checkout -q -- ."],
    ['with another check before it', "cd /tmp/s/copy && cp /p/src/a.ts src/a.ts; npm run lint | tail -1; sed -i 's/1/2/' src/a.ts && npm test 2>&1 | tail -1; git checkout -q -- . && git status --short"],
  ]
  for (const [name, command] of OUTSIDE)
    test(`a change that is tried in a copy of the project and put back there fails nothing: ${name}`, async ($, on) => {
      expect(await after($, on, [['npm test', '3 passed'], [command, name === 'with one check' ? '1 failed' : '0 errors\n1 failed']])).not.toBe('failed')
    })
  const OWN: [string, string] = ['npm test', '3 passed']
  for (const [name, shown, commands, its = OWN] of MAY_BE_BACK) {
    test(`a failure is not forgotten when ${name}`, async ($, on) => {
      expect(await after($, on, commands)).toBe(shown)
    })
    test(`and it is settled by its own check: ${name}`, async ($, on) => {
      expect(await after($, on, [...commands, its])).toBe('done')
    })
  }
  const COMMITTED: [string, [string, string][]][] = [
    ['before the commit', [["sed -i 's/1/2/' src/c.ts; npm run lint | tail -1; git commit -qam x", '0 errors']]],
    ['after the commit', [["sed -i 's/1/2/' src/c.ts; git commit -qam x", ''], ['npm run lint', '0 errors']]],
    ['after an earlier try was put back', [
      ["sed -i 's/1/2/' src/c.ts; git commit -qam x", ''],
      ["sed -i 's/1/2/' src/b.ts; npm run lint | tail -1", '2 errors'],
      ['git checkout -- .', ''],
      ['npm run lint', '0 errors'],
    ]],
  ]
  for (const [when, commands] of COMMITTED)
    test(`a failure is over once its change is put back, if its check passed on the committed code ${when}`, async ($, on) => {
      const tried: [string, string][] = [["sed -i 's/1/2/' src/a.ts; npm run lint | tail -1", '2 errors'], ['git reset -q --hard', ''], ['npm test', '3 passed']]
      expect(await after($, on, [...commands, ...tried])).toBe('done')
    })
  test('a change tried and put back in one command, twice, leaves a step whose check had passed before', async ($, on) => {
    const tried = "sed -i 's/1/2/' src/b.ts; npm test | tail -1; git checkout -- src/b.ts"
    expect(await after($, on, [["sed -i 's/1/2/' src/a.ts; npm test | tail -1", '3 passed'], [tried, '1 failed'], [tried, '1 failed'], ['npm run lint', '0 errors']])).toBe('done')
  })
  const STASHED: [string, string, [string, string][]][] = [
    ['unchecked', 'on code that was committed without a check', [["sed -i 's/1/2/' src/a.ts; git commit -qam x", ''], ["sed -i 's/1/2/' src/a.ts; npm test | tail -1", '3 passed'], ['git stash -q', '']]],
    ['unchecked', 'with a new file left that no check saw alone', [["echo 1 > src/p.ts; sed -i 's/1/2/' src/a.ts; npm test | tail -1; git stash -q", '3 passed']]],
    ['unchecked', 'on a commit that failed, whatever else passes', [
      ["sed -i 's/1/2/' src/a.ts; npm test | tail -1; git commit -qam x", '1 failed'],
      ["sed -i 's/1/2/' src/a.ts; npm test | tail -1", '3 passed'],
      ['git stash -q', ''],
      ['npm run lint', '0 errors'],
    ]],
    ['done', 'on the code as the session found it', [["sed -i 's/1/2/' src/a.ts; npm test | tail -1; git stash -q", '3 passed']]],
  ]
  for (const [shown, where, commands] of STASHED)
    test(`a stash leaves the step ${shown} ${where}`, async ($, on) => {
      expect(await after($, on, commands)).toBe(shown)
    })
  const COMMIT: [string, string] = ["sed -i 's/1/2/' src/a.ts; git commit -qam x", '']
  const EDIT_C: [string, string] = ["sed -i 's/1/2/' src/c.ts", '']
  const EDIT_B: [string, string] = ["sed -i 's/1/2/' src/b.ts", '']
  const [FAILS_NOW, LINT]: [string, string][] = [['npm test | tail -1', '1 failed'], ['npm run lint', '0 errors']]
  const IN_STEPS: [string, [string, string][]][] = [
    ['one file at a time', [EDIT_B, FAILS_NOW!, EDIT_C, ['git checkout -- src/b.ts', ''], ['git checkout -- src/c.ts', '']]],
    ['a new file first', [['echo 1 > src/p.ts', ''], FAILS_NOW!, EDIT_C, ['rm src/p.ts', ''], ['git checkout -- src/c.ts', '']]],
    ['all at once', [EDIT_B, FAILS_NOW!, EDIT_C, ['git checkout -- .', '']]],
    ['one at a time, after both had failed', [EDIT_B, EDIT_C, FAILS_NOW!, ['git checkout -- src/b.ts', ''], ['git checkout -- src/c.ts', '']]],
    ['only a new file', [['echo 1 > src/p.ts', ''], FAILS_NOW!, ['rm src/p.ts', '']]],
  ]
  for (const [how, commands] of IN_STEPS) {
    test(`a failure may come from the commit when changes are put back: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, ...commands, LINT!])).toBe('unchecked')
    })
    test(`and its check settles it: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, ...commands, LINT!, ['npm test', '3 passed']])).toBe('done')
    })
    test(`but not when the commit had passed it: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, ['npm test', '3 passed'], ...commands, LINT!])).toBe('done')
    })
  }
  const NEW_P: [string, string] = ['echo 1 > src/p.ts', '']
  const [ON_STASH, PASSES_NOW]: [string, string][] = [['git stash -q; npm test | tail -1; git stash pop -q', '1 failed'], ['npm test', '3 passed']]
  const STASH_STEPS: [string, [string, string][]][] = [
    ['one command', [ON_STASH!]],
    ['every part apart', [['git stash -q', ''], FAILS_NOW!, ['git stash pop -q', '']]],
    ['the stash apart', [['git stash -q', ''], ['npm test | tail -1; git stash pop -q', '1 failed']]],
    ['the pop apart', [['git stash -q; npm test | tail -1', '1 failed'], ['git stash pop -q', '']]],
  ]
  for (const [what, left] of [['a new file', NEW_P], ['a commit', COMMIT]] as const) {
    for (const [how, commands] of STASH_STEPS) {
      test(`a failure without the changes may come from ${what}: ${how}`, async ($, on) => {
        expect(await after($, on, [left, EDIT_B, ...commands, LINT!])).toBe('unchecked')
      })
      test(`and its check settles it with ${what}: ${how}`, async ($, on) => {
        expect(await after($, on, [left, EDIT_B, ...commands, LINT!, PASSES_NOW!])).toBe('done')
      })
    }
    test(`but not when it had passed on ${what}`, async ($, on) => {
      expect(await after($, on, [left, PASSES_NOW!, EDIT_B, ON_STASH!, LINT!])).toBe('done')
    })
    test(`nor when it passes without the changes on ${what}`, async ($, on) => {
      expect(await after($, on, [left, EDIT_B, [ON_STASH![0], '3 passed'], LINT!])).toBe('done')
    })
    test(`also with ${what} and the change made in that command`, async ($, on) => {
      expect(await after($, on, [[`${left[0]}; ${EDIT_B[0]}; ${ON_STASH![0]}`, '1 failed'], LINT!])).toBe('unchecked')
    })
  }
  for (const [icon, left] of [['done', NEW_P], ['unchecked', COMMIT]] as const)
    test(`a stash with the new files leaves the step ${icon} after ${left[0]}`, async ($, on) => {
      expect(await after($, on, [left, EDIT_B, [ON_STASH![0].replace('-q', '-u -q'), '1 failed'], LINT!])).toBe(icon)
    })
  test('a failure without the changes, as the session found the code, asks for nothing', async ($, on) => {
    expect(await after($, on, [EDIT_B, ON_STASH!, LINT!])).toBe('done')
  })
  const EDIT_A: [string, string] = ["sed -i 's/1/2/' src/a.ts", '']
  const [STASH_ALL, POP_ALL]: [string, string][] = [['git stash -q', ''], ['git stash pop -q', '']]
  const MENDED: [string, string][] = [EDIT_C, FAILS_NOW!, EDIT_A, PASSES_NOW!]
  for (const [what, left] of [['a commit', COMMIT], ['a new file', NEW_P]] as const) {
    test(`a stash takes away what mended a failure that may come from ${what}`, async ($, on) => {
      expect(await after($, on, [left, ...MENDED, STASH_ALL!, LINT!])).toBe('unchecked')
    })
    test(`and its check settles that with ${what}`, async ($, on) => {
      expect(await after($, on, [left, ...MENDED, STASH_ALL!, LINT!, PASSES_NOW!])).toBe('done')
    })
    test(`but not when it had passed on ${what} before`, async ($, on) => {
      expect(await after($, on, [left, PASSES_NOW!, ...MENDED, STASH_ALL!, LINT!])).toBe('done')
    })
    test(`nor once the stash is back, with ${what}`, async ($, on) => {
      expect(await after($, on, [left, ...MENDED, STASH_ALL!, POP_ALL!, LINT!])).toBe('done')
    })
    test(`nor when it failed before ${what}`, async ($, on) => {
      expect(await after($, on, [EDIT_B, FAILS_NOW!, EDIT_B, PASSES_NOW!, left, EDIT_C, STASH_ALL!, LINT!])).toBe('done')
    })
  }
  test('a stash that leaves the code as the session found it asks for nothing', async ($, on) => {
    expect(await after($, on, [...MENDED, STASH_ALL!, LINT!])).toBe('done')
  })
  test('a stash with the new files is seen after another command too', async ($, on) => {
    expect(await after($, on, [NEW_P, EDIT_B, ['date; git stash -u -q; npm test | tail -1; git stash pop -q', '1 failed'], LINT!])).toBe('done')
  })
  const ON_EDIT = `git stash -q; ${EDIT_C[0]}; npm test | tail -1`
  const AFTER_STASH: [string, string, [string, string][]][] = [
    ['failed', 'another file is checked out', [[`${ON_EDIT}; git checkout -- src/a.ts`, '1 failed']]],
    ['failed', 'the file in the stash is checked out', [[`${ON_EDIT}; git checkout -- src/b.ts`, '1 failed']]],
    ['failed', 'nothing is checked out', [[ON_EDIT, '1 failed']]],
    ['failed', 'the same file was edited before it', [[`${EDIT_C[0]}; ${ON_EDIT}; git checkout -- src/a.ts`, '1 failed']]],
    ['failed', 'the checkout is apart', [[ON_EDIT, '1 failed'], ['git checkout -- src/a.ts', '']]],
    ['failed', 'the stash is apart', [STASH_ALL!, [`${EDIT_C[0]}; npm test | tail -1; git checkout -- src/a.ts`, '1 failed']]],
    ['done', 'the edit is checked out', [[`${ON_EDIT}; git checkout -- src/c.ts`, '1 failed']]],
    ['done', 'the stash is back', [[`${ON_EDIT}; git stash pop -q`, '1 failed']]],
  ]
  for (const [icon, how, commands] of AFTER_STASH) {
    test(`a failure on an edit after a stash leaves the step ${icon} when ${how}`, async ($, on) => {
      expect(await after($, on, [EDIT_B, ...commands, LINT!])).toBe(icon)
    })
    test(`and its check settles it when ${how}`, async ($, on) => {
      expect(await after($, on, [EDIT_B, ...commands, LINT!, PASSES_NOW!])).toBe('done')
    })
  }
  test('a failure on an edit after a stash may come from the commit once the edit is checked out', async ($, on) => {
    expect(await after($, on, [COMMIT, EDIT_B, [`${ON_EDIT}; git checkout -- src/c.ts`, '1 failed'], LINT!])).toBe('unchecked')
  })
  const [BACK_A, BACK_B, BACK_C, RM_P]: [string, string][] = [['git checkout -- src/a.ts', ''], ['git checkout -- src/b.ts', ''], ['git checkout -- src/c.ts', ''], ['rm src/p.ts', '']]
  const DOUBTED: [string, [string, string][], [string, string][]][] = [
    ['a new file is deleted', [COMMIT, NEW_P, FAILS_NOW!, RM_P!], [EDIT_A, PASSES_NOW!, BACK_A!]],
    ['another file is put back', [COMMIT, EDIT_C, FAILS_NOW!, BACK_C!], [EDIT_A, PASSES_NOW!, BACK_A!]],
    ['a stash is back', [EDIT_B, FAILS_NOW!, STASH_ALL!, PASSES_NOW!, BACK_B!, POP_ALL!], [STASH_ALL!, PASSES_NOW!, POP_ALL!]],
  ]
  for (const [how, doubted, away] of DOUBTED) {
    test(`a doubt comes back with its code after a pass on other code: ${how}`, async ($, on) => {
      expect(await after($, on, [...doubted, ...away, LINT!])).toBe('unchecked')
    })
    test(`and its check settles it: ${how}`, async ($, on) => {
      expect(await after($, on, [...doubted, ...away, LINT!, PASSES_NOW!])).toBe('done')
    })
    test(`but not once it was settled on that code: ${how}`, async ($, on) => {
      expect(await after($, on, [...doubted, PASSES_NOW!, ...away, LINT!])).toBe('done')
    })
  }
  for (const [how, [commit, ...doubted], away] of DOUBTED.slice(0, 2)) {
    test(`nor when the commit had passed before: ${how}`, async ($, on) => {
      expect(await after($, on, [commit!, PASSES_NOW!, ...doubted, ...away, LINT!])).toBe('done')
    })
    test(`nor on the code as the session found it: ${how}`, async ($, on) => {
      expect(await after($, on, [...doubted, ...away, LINT!])).toBe('done')
    })
  }
  const DOUBTED_C: [string, string][] = [COMMIT, EDIT_C, FAILS_NOW!, BACK_C!, EDIT_A, PASSES_NOW!, EDIT_B]
  test('a doubt comes back with its code also when another edit is left', async ($, on) => {
    expect(await after($, on, [...DOUBTED_C, BACK_A!, LINT!])).toBe('unchecked')
  })
  test('but not when the check passed with that edit', async ($, on) => {
    expect(await after($, on, [COMMIT, EDIT_C, FAILS_NOW!, BACK_C!, EDIT_B, PASSES_NOW!, EDIT_A, BACK_A!, LINT!])).toBe('done')
  })
  const SEEN_ON_COMMIT: [string, string][] = [EDIT_A, STASH_ALL!, FAILS_NOW!, POP_ALL!, PASSES_NOW!]
  for (const [how, away] of [['a stash', STASH_ALL!], ['a checkout', ['git checkout -- .', '']]] as [string, [string, string]][]) {
    test(`what failed on the commit in a stash is in doubt again after ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, ...SEEN_ON_COMMIT, away, LINT!])).toBe('unchecked')
    })
    test(`and its check settles it after ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, ...SEEN_ON_COMMIT, away, LINT!, PASSES_NOW!])).toBe('done')
    })
    test(`but not when it passed on the commit since, after ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, EDIT_A, STASH_ALL!, FAILS_NOW!, PASSES_NOW!, POP_ALL!, PASSES_NOW!, away, LINT!])).toBe('done')
    })
    test(`nor when it had passed on the commit before, after ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, PASSES_NOW!, ...SEEN_ON_COMMIT, away, LINT!])).toBe('done')
    })
    test(`nor on the code as the session found it, after ${how}`, async ($, on) => {
      expect(await after($, on, [...SEEN_ON_COMMIT, away, LINT!])).toBe('done')
    })
  }
  test('what failed on the commit in one command with the stash is in doubt again too', async ($, on) => {
    expect(await after($, on, [COMMIT, EDIT_A, ON_STASH!, PASSES_NOW!, STASH_ALL!, LINT!])).toBe('unchecked')
  })
  const APART: [string, string][] = [STASH_ALL!, FAILS_NOW!, POP_ALL!]
  const ONLY_WITH_EDIT: [string, [string, string][]][] = [
    ['a checkout of the file', [...APART, BACK_A!]],
    ['a checkout of all', [...APART, ['git checkout -- .', '']]],
    ['another stash', [...APART, STASH_ALL!]],
    ['a checkout, after stash, check and pop in one command', [ON_STASH!, BACK_A!]],
  ]
  for (const [how, commands] of ONLY_WITH_EDIT) {
    test(`a pass with an edit in place is none of the commit under it: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('unchecked')
    })
    test(`and its check settles that: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, EDIT_A, PASSES_NOW!, ...commands, LINT!, PASSES_NOW!])).toBe('done')
    })
    test(`but a pass from before the edit is: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, PASSES_NOW!, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('done')
    })
    test(`and the code as the session found it asks for nothing: ${how}`, async ($, on) => {
      expect(await after($, on, [EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('done')
    })
  }
  for (const [how, commands] of [['apart', APART], ['in one command', [ON_STASH!]]] as [string, [string, string][]][])
    test(`a failure on the commit in a stash asks for nothing where the edit that passed is back: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('done')
    })
  test('a pass on the commit in a stash settles a failure on it', async ($, on) => {
    expect(await after($, on, [COMMIT, EDIT_A, PASSES_NOW!, STASH_ALL!, FAILS_NOW!, PASSES_NOW!, POP_ALL!, BACK_A!, LINT!])).toBe('done')
  })
  const NEW_Q: [string, string] = ['echo 1 > src/q.ts', '']
  for (const [how, commands] of ONLY_WITH_EDIT) {
    test(`a pass with an edit in place is none of the new file alone: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('unchecked')
    })
    test(`and its check settles that for the new file: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, EDIT_A, PASSES_NOW!, ...commands, LINT!, PASSES_NOW!])).toBe('done')
    })
    test(`but a pass on the new file from before the edit is: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, PASSES_NOW!, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('done')
    })
    test(`and one from before the new file is not: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, PASSES_NOW!, NEW_P, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('unchecked')
    })
    test(`a new file that is deleted again asks for nothing: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, EDIT_A, PASSES_NOW!, ...commands, RM_P!, LINT!])).toBe('done')
    })
    test(`nor on a commit that had passed: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT, PASSES_NOW!, NEW_P, EDIT_A, PASSES_NOW!, ...commands, RM_P!, LINT!])).toBe('done')
    })
    test(`but another new file that is left does: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, NEW_Q, EDIT_A, PASSES_NOW!, ...commands, RM_P!, LINT!])).toBe('unchecked')
    })
  }
  for (const [how, commands] of [['apart', APART], ['in one command', [ON_STASH!]]] as [string, [string, string][]][])
    test(`a failure on the new file in a stash asks for nothing where the edit that passed is back: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('done')
    })
  test('a pass on the new file in a stash settles a failure on it', async ($, on) => {
    expect(await after($, on, [NEW_P, EDIT_A, PASSES_NOW!, STASH_ALL!, FAILS_NOW!, PASSES_NOW!, POP_ALL!, BACK_A!, LINT!])).toBe('done')
  })
  test('a pass from before a second new file is not one of both', async ($, on) => {
    expect(await after($, on, [NEW_P, PASSES_NOW!, NEW_Q, EDIT_A, PASSES_NOW!, ...APART, BACK_A!, LINT!])).toBe('unchecked')
  })
  for (const [how, commands] of [['before the edit is put back', [...APART, RM_P!, BACK_A!]], ['in the stash', [STASH_ALL!, FAILS_NOW!, RM_P!, POP_ALL!, BACK_A!]]] as [string, [string, string][]][])
    test(`a new file that is deleted asks for nothing: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('done')
    })
  const STASH_NEW: [string, string] = ['git stash -u -q', '']
  for (const [how, commands] of [
    ['apart', [STASH_NEW, FAILS_NOW!, POP_ALL!, BACK_A!]],
    ['in one command', [['git stash -u -q; npm test | tail -1; git stash pop -q', '1 failed'], BACK_A!]],
  ] as [string, [string, string][]][])
    test(`a stash that takes the new file says nothing of it: ${how}`, async ($, on) => {
      expect(await after($, on, [NEW_P, EDIT_A, PASSES_NOW!, ...commands, LINT!])).toBe('done')
    })
  const COMMIT_B: [string, string] = ["sed -i 's/1/2/' src/b.ts; git commit -qam x", '']
  for (const [how, away] of [['another stash', STASH_ALL!], ['a checkout', BACK_A!]] as [string, [string, string]][]) {
    const DELETED_LATER = [EDIT_A, PASSES_NOW!, ...APART, NEW_P, away, RM_P!, LINT!]
    test(`a pass with an edit in place is none of the commit once a later new file is deleted: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT_B, ...DELETED_LATER])).toBe('unchecked')
    })
    test(`and its check settles that after the new file: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT_B, ...DELETED_LATER, PASSES_NOW!])).toBe('done')
    })
    test(`but a pass on the commit before is one: ${how}`, async ($, on) => {
      expect(await after($, on, [COMMIT_B, PASSES_NOW!, ...DELETED_LATER])).toBe('done')
    })
  }
  /** The icon of the last of these steps. */
  const lastOf = async ($: any, on: On, ...steps: [string, string][][]) => {
    const answers: Record<string, { text: string }[]> = {}
    for (const [command, text] of steps.flat()) answers[command] = [...(answers[command] ?? []), { text }]
    const [made, did]: [string, object][][] = [
      steps.map((_, i) => ['TaskCreate', { subject: `Step ${i + 1}` }]),
      steps.flatMap((commands, i) => {
        const to = (status: string): [string, object] => ['TaskUpdate', { taskId: String(i + 1), status }]
        return [to('in_progress'), ...commands.map(([command]) => bash(command) as [string, object]), to('completed')]
      }),
    ]
    return (await played($, on, [...made!, ...did!], answers)).icons.at(-1)
  }
  const ON_NEW_P: [string, string][] = [NEW_P, STASH_ALL!, FAILS_NOW!, POP_ALL!]
  const ON_COMMIT_B: [string, string][] = [COMMIT_B, EDIT_A, STASH_ALL!, FAILS_NOW!, POP_ALL!, PASSES_NOW!, BACK_A!]
  const FAILED_BEFORE: [string, string][] = [EDIT_C, FAILS_NOW!]
  test('a failure from an earlier step does not hide one of this step', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [...ON_NEW_P, LINT!])).toBe('unchecked')
  })
  test('nor one that comes back with the commit', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [...ON_COMMIT_B, LINT!])).toBe('unchecked')
  })
  test('nor where the earlier one was put back', async ($, on) => {
    expect(await lastOf($, on, [...FAILED_BEFORE, ['git reset -q --hard', '']], [...ON_COMMIT_B, LINT!])).toBe('unchecked')
  })
  test('nor one from two steps before', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [EDIT_B, LINT!], [...ON_NEW_P, LINT!])).toBe('unchecked')
  })
  test('its check settles it, whatever failed before the step', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [...ON_NEW_P, LINT!, PASSES_NOW!])).toBe('done')
  })
  test('without a failure before the step it is not known', async ($, on) => {
    expect(await lastOf($, on, [EDIT_C, PASSES_NOW!], [...ON_NEW_P, LINT!])).toBe('unchecked')
  })
  test('what failed before the step does not hold back other work', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [EDIT_A, LINT!])).toBe('done')
  })
  test('nor work that is put back again', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [EDIT_A, BACK_A!, LINT!])).toBe('done')
  })
  test('nor a stash that is back again', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [EDIT_A, STASH_ALL!, LINT!, POP_ALL!, LINT!])).toBe('done')
  })
  test('a step that was not checked still shows that a check fails', async ($, on) => {
    expect(await lastOf($, on, FAILED_BEFORE, [EDIT_A])).toBe('failed')
  })
  test('a failure in the step itself still holds it back', async ($, on) => {
    expect(await lastOf($, on, [EDIT_C, FAILS_NOW!, ...ON_NEW_P, LINT!])).toBe('failed')
  })
  test('a comment after a check does not make it another check', async ($, on) => {
    const [, , commands] = MAY_BE_BACK[0]!
    expect(await after($, on, [...commands, ['npm test # 6', '3 passed']])).toBe('done')
  })
  test('a check that is only in a comment did not run', async ($, on) => {
    expect(await after($, on, [["sed -i 's/1/2/' src/a.ts; ls # later: a; npm test", 'a.ts']])).toBe('unchecked')
  })
  test('a commit has what was written before it', async ($, on) => {
    const commands: [string, string][] = [
      ["npm test; sed -i 's/1/2/' src/a.ts; git commit -qam x; npm test | tail -1", '3 passed\n1 failed'],
      ["sed -i 's/2/3/' src/b.ts", ''],
      ['git checkout -- .', ''],
    ]
    expect(await after($, on, commands)).toBe('failed')
  })
})
