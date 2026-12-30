import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Board, Mode } from '../types'
import {
  checkedBy,
  currentOf,
  EMPTY,
  isLogShown,
  rowsOf,
  settle,
  stepsOf,
  tasksAfter,
  withActs,
  withDoing,
  withEnded,
  withFile,
  withMended,
  withNotes,
  withOpen,
  withRunning,
  withTasks,
  withWrites,
} from './board'
import type { Row, Shown } from './board'
import { actsIn, endOf, failedTests, filesWritten, formatsIn, isCheckCommand, isNotes, logsShown, notesWritten, scriptWrites, verdictOfEnded, withNamed, withoutLogs } from './checks'
import { bigNumber, cellTrack, icon, track } from './draw'
import { parseProgress } from './parse'
import { isOpenedBy } from './readers'
import { sampleBoard } from './sample'

const PANE = 'build-progress'
const FILES = ['WORK.md', 'docs/PROGRESS.md']
const NARROW = 34
// More steps than this do not all show at once.
const LONG = 12

const board = atom({ plugin: 'build-progress', key: 'board' } as const, EMPTY, { shape: 'board-3' })
const mode = atom({ plugin: 'build-progress', key: 'mode' } as const, { kind: 'live' }, { shape: 'mode-1' })
const clock = atom({ plugin: 'build-progress', key: 'now' } as const, 0)
const opened = atom({ plugin: 'build-progress', key: 'opened' } as const, [])

const GLYPH: Record<Shown, string> = { done: '✓', current: '◉', failed: '✕', unchecked: '○', todo: '○', blocked: '!' }
// Theme keys, so that light and dark both hold. The terminal's planMode is its teal.
const CELL: Record<Shown, string> = {
  done: 'planMode',
  current: 'planMode',
  failed: 'error',
  unchecked: 'planMode',
  todo: 'inactive',
  blocked: 'error',
}
// Tints over whatever ground the theme has.
const TINT = { current: 'rgba(134, 219, 198, 0.1)', failed: 'rgba(255, 138, 128, 0.12)' }
const CLEAR = 'rgba(0, 0, 0, 0)'

const two = (n: number) => String(n).padStart(2, '0')

export const span = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  return h > 0 ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`
}

const spentOn = ({ mark }: Row): number | null =>
  mark.startedAt === undefined || mark.doneAt === undefined ? null : mark.doneAt - mark.startedAt

/** The time all of the rows took; empty unless every one was timed. */
const totalOf = (rows: Row[]): string => {
  const times = rows.map(spentOn)
  return times.every(time => time !== null) ? span(times.reduce<number>((sum, time) => sum + (time ?? 0), 0)) : ''
}

const isRunning = (row: Row) => row.shown === 'current' || row.shown === 'failed' || row.shown === 'unchecked'

const timeOf = (row: Row, now: number): string => {
  if (row.shown === 'done') return totalOf([row])
  return isRunning(row) && row.mark.startedAt !== undefined ? span((row.mark.claimedAt ?? now) - row.mark.startedAt) : ''
}

const noteOf = (row: Row, b: Board): string | undefined => {
  if (row.shown === 'blocked') return row.note ?? 'Blocked'
  if (row.shown === 'unchecked') return 'Done, but no passing check seen'
  if (row.shown === 'current') return row.mark.doing
  if (row.shown !== 'failed') return undefined
  if (row.note !== undefined) return row.note
  const what = b.failedTests > 0 ? `${b.failedTests} ${b.failedTests === 1 ? 'test' : 'tests'} failed` : 'Check failed'
  return row.claim === 'done' ? what : `${what}. Fixing, attempt ${b.failures}`
}

const needsYou = (n: number) => `${n} ${n === 1 ? 'needs' : 'need'} you`

/** What a tool call is doing, for the line under the current step. */
const doingOf = (tool: string, args: Record<string, unknown>): string => {
  if (tool === 'Bash') return typeof args.description === 'string' ? args.description.trim() : ''
  const name = String(args.file_path ?? args.notebook_path ?? '').split('/').at(-1) ?? ''
  if (name === '') return ''
  if (tool === 'Write') return `Writing ${name}`
  return /^(Edit|MultiEdit|NotebookEdit)$/.test(tool) ? `Editing ${name}` : ''
}

/**
 * Every change to the board goes through here: it is kept with the conversation, so that a resume
 * brings it back, and a new current step is brought into view.
 */
async function change($: EngineInterface, to: (b: Board) => Board): Promise<void> {
  let [before, after]: (string | undefined)[] = []
  await update(
    $,
    board,
    b => {
      const next = to(b)
      ;[before, after] = [currentOf(b)?.id, currentOf(next)?.id]
      return next
    },
    { lasts: 'transcript' },
  )
  if (after !== undefined && after !== before) await reveal($, after)
}

/** Off the terminal only buttons can be scrolled to; there the current step is near the top (see `steps`). */
const reveal = ($: EngineInterface, id: string) =>
  $.ui
    .scroll({ to: { key: `step:${id}` }, in: PANE, block: 'center' })
    .then(({ deny }) => (deny === undefined ? undefined : $.ui.scroll({ to: 'start', in: PANE })))
    .catch(() => undefined)

/** Reads the first progress file that holds steps. */
async function readFiles($: EngineInterface): Promise<void> {
  const root = await $.session.root()
  const stats = await Promise.all(FILES.map(path => $.fs.stat(`${root}/${path}`).catch(() => null)))
  const stamp = root + stats.map(s => (s ? `${s.mtimeMs}:${s.size}` : '-')).join()
  if (stamp === (await read($, board)).stamp) return
  let file: Board['file'] = null
  for (const [i, path] of FILES.entries()) {
    if (stats[i]?.kind !== 'file') continue
    const text = await $.fs.read(`${root}/${path}`).catch(() => null)
    // Caught mid-write or unreadable: keep what is shown and look again.
    if (text === null) return
    const parsed = parseProgress(text)
    if (parsed.steps.length > 0 && (file === null || (file.isLog && !parsed.isLog))) file = { path, ...parsed }
  }
  const now = await $.clock.now()
  await change($, b => ({ ...withFile(b, file, now), stamp }))
}

function show($: EngineInterface) {
  return $.ui.open({ id: PANE, title: 'Build progress', columns: 46, rows: 1 })
}

async function setMode($: EngineInterface, kind: Mode['kind']): Promise<void> {
  const now = await $.clock.now()
  await update($, clock, () => now)
  await update($, mode, (): Mode => (kind === 'live' ? { kind } : { kind, since: now }))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'progress',
      description: 'Show the build progress panel ("/progress sample" plays sample data)',
    })
    // The first time ever, open on the sample so the panel shows what it does.
    if (!(await $.store.get('isIntroduced'))) {
      await $.store.set('isIntroduced', true)
      await setMode($, 'sample')
    }
    await readFiles($).catch(() => undefined)

    let ticks = 0
    $.clock.every(1000, async () => {
      ticks += 1
      const [{ kind }, b] = [await read($, mode), await read($, board)]
      if (kind === 'live' && ticks % 2 === 0) await readFiles($).catch(() => undefined)
      const isTiming =
        kind === 'sample' ||
        rowsOf(b).some(row => row.mark.startedAt !== undefined && row.mark.claimedAt === undefined && isRunning(row))
      if (!isTiming) return
      const now = await $.clock.now()
      await update($, clock, () => now)
    })
    void show($).then(async () => {
      const current = currentOf(await read($, board))
      if (current) await reveal($, current.id)
    })

    return next(e)
  })

  on('command.run', { command: 'progress' }, async ($, e) => {
    const isSample = e.args.trim() === 'sample'
    await setMode($, isSample ? 'sample' : 'live')
    await show($)

    return { text: isSample ? 'Build progress: sample data.' : 'Build progress: live.' }
  })

  on('tool.call', async ($, e, next) => {
    const args = e as unknown as Record<string, unknown>
    // The plan as it is now, not when it was last looked at: a step marked done a moment ago has ended.
    await readFiles($).catch(() => undefined)
    const doing = args.agentId === undefined ? doingOf(e.tool, args) : ''
    if (doing !== '') {
      // The step's clock starts with its first command, not once that has ended.
      const startedAt = await $.clock.now()
      await change($, b => settle(withDoing(b, doing), startedAt, true))
    }
    // Where the command starts: it may move the shell itself.
    const [cwd, root] = [await $.session.cwd(), await $.session.root()]
    const command = e.tool === 'Bash' && typeof args.command === 'string' ? args.command : ''
    // A file that is not there yet is a new one for certain: deleting it puts the code back.
    const targets = filesWritten(command, root, cwd).flatMap(file => /^new:(\/.*)/.exec(file)?.[1] ?? [])
    const isThere = await Promise.all(targets.map(file => $.fs.exists(file).catch(() => true)))
    const made = targets.filter((_, i) => !isThere[i])
    const named = withNamed(command, stepsOf(await read($, board)).flatMap(step => step.checks))
    // What an old log says is not the result of the check after it.
    const logs = await Promise.all(
      (isCheckCommand(named) ? logsShown(command, root, cwd) : []).map(async ({ path, shownOf }) => shownOf(await $.fs.read(path).catch(() => ''))),
    )
    const ran = await next(e)
    if (ran.deny !== undefined) return ran

    const isError = ran.isError === true
    const path = String(args.file_path ?? args.notebook_path ?? '')
    const isFileTool = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(e.tool)
    const isFileEdit =
      isFileTool &&
      (path.startsWith('/tmp/') && !path.startsWith(`${root}/`)
        ? // A script saved there may be one that changes the project.
          path.endsWith('.py') && scriptWrites({ text: String(args.content ?? args.new_string ?? '') }, root)
        : !/\.md$/i.test(path))
    // A command that ended with an error did run, and may have written files first.
    const hasRun = !isError || (!isFileTool && /^\s*Exit code \d/.test(ran.text ?? ''))
    const notes = (!hasRun ? [] : isFileTool ? [path] : notesWritten(command, root, cwd))
      .map(file => (file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file))
      // Marking a step done changes the progress file itself.
      .filter(file => !FILES.includes(file))
    // A test may open notes that its command does not name.
    const isOpened = await isOpenedBy($, checkedBy(await read($, board)), notes.filter(isNotes), root).catch(() => false)
    const now = await $.clock.now()

    await change($, before => {
      let b = before
      const run = withNamed(command, stepsOf(b).flatMap(step => step.checks))
      if (hasRun && isFileEdit) {
        const isNew = (ran.result as { type?: string } | undefined)?.type === 'create'
        b = withWrites(withOpen(b, now), [isNew ? `made:${path}` : path], now)
      }
      b = isOpened ? withOpen(b, now) : withNotes(b, notes, now)
      const formats = isError ? [] : formatsIn(command)
      if (formats.length > 0) b = withMended(b, formats)
      const output = withoutLogs(ran.text ?? '', logs)
      if (command !== '') b = withActs(b, actsIn(command, { ...ran, text: output }, run, root, cwd, made), failedTests(output), now)
      const id = isCheckCommand(run) ? (ran.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId : undefined
      if (id !== undefined) b = withRunning(b, id, run, now + 1)
      const isMain = args.agentId === undefined
      const tasks = isMain && !isError ? tasksAfter(b.tasks, e.tool, args, ran.result) : null
      if (tasks) b = withTasks(b, tasks)
      return settle(b, now, true)
    })
    await update($, clock, () => now)

    return ran
  })

  // The result of a check in the background comes later, as a notification.
  on('prompt.submit', async ($, e, next) => {
    const end = e.origin.kind === 'task-notification' ? endOf(e.text) : null
    const check = end ? (await read($, board)).running?.[end.id] : undefined
    if (end && check) {
      const output = await $.fs.read(end.file).catch(() => '')
      const [verdict, now] = [verdictOfEnded(check.command, end.code, output), await $.clock.now()]
      await change($, b => settle(withEnded(b, end.id, verdict, failedTests(output)), now, false))
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    // The terminal has no Svg: it draws characters.
    const Svg = e.surface === 'terminal' ? null : $.ui.resolve(e).Svg
    const [playing, now, open] = [await read($, mode), await read($, clock), await read($, opened)]
    const isSample = playing.kind === 'sample'
    const b = playing.kind === 'sample' ? sampleBoard(playing.since, now) : await read($, board)
    const rows = rowsOf(b)
    const done = rows.filter(row => row.shown === 'done').length
    const blocked = rows.filter(row => row.shown === 'blocked').length
    const isFinished = rows.length > 0 && done === rows.length
    const isBroken = isFinished && b.failedAt > 0
    const isLog = !isSample && isLogShown(b)
    const { bodyColumns, placement } = e.props

    const mark = (shown: Shown) =>
      Svg ? (
        <Box flexShrink={0}>
          <Svg source={icon(shown)} alt={shown} width={20} height={20} />
        </Box>
      ) : (
        <Box width={2} flexShrink={0}>
          <Text color={CELL[shown]}>{GLYPH[shown]}</Text>
        </Box>
      )

    if (bodyColumns < NARROW || placement === 'inline' || placement === 'widget') {
      const find = (...kinds: Shown[]) => rows.find(row => kinds.includes(row.shown))
      const row = find('current', 'failed') ?? find('unchecked') ?? find('blocked') ?? find('todo')
      const shown = row?.shown ?? (isBroken ? 'failed' : isFinished ? 'done' : 'todo')
      const time = row ? timeOf(row, now) : totalOf(rows)
      const alert = shown === 'failed' ? 'Check failed' : blocked > 0 ? needsYou(blocked) : ''
      return (
        <Box paddingX={Svg ? 1.75 : 1} paddingY={Svg ? 1 : 0} gap={Svg ? 1.25 : 1} alignItems="center">
          {mark(shown)}
          <Box flexShrink={1} minWidth={0}>
            <Text color="text" wrap="truncate-end" maxLines={1}>
              {row ? row.title : isFinished ? 'Build finished' : 'No steps yet'}
            </Text>
          </Box>
          {time !== '' && rows.length > 0 && (
            <Box flexShrink={0}>
              <Text color="text" tabular>
                {time}
              </Text>
            </Box>
          )}
          <Box flexGrow={1} />
          {alert !== '' && (
            <Box flexShrink={0}>
              <Text color="error">{alert}</Text>
            </Box>
          )}
          {rows.length > 0 && (
            <Box flexShrink={0}>
              <Text color="inactive" tabular>
                {isLog ? `${done} passed` : `${done}/${rows.length}`}
              </Text>
            </Box>
          )}
        </Box>
      )
    }

    if (rows.length === 0) {
      return (
        <Box flexDirection="column" paddingX={Svg ? 3 : 1} paddingY={Svg ? 2.4 : 1}>
          <Text color="text">No steps yet</Text>
          <Text color="inactive">
            They appear when Claude makes a task list, or when the project has a WORK.md or docs/PROGRESS.md.
          </Text>
        </Box>
      )
    }

    const phases: { key: string; name: string; rows: Row[] }[] = []
    for (const row of rows) {
      const last = phases.at(-1)
      if (last && last.name === row.phase) last.rows.push(row)
      else phases.push({ key: `${phases.length}:${row.phase}`, name: row.phase, rows: [row] })
    }
    const hasHeadings = phases.length > 1 || phases[0]?.name !== ''
    const kinds = phases.map(phase => phase.rows.map(row => row.shown))
    // Every row is inset by the same amount, so the highlight can reach past the text.
    const inset = Svg ? 1.5 : 1
    const gap = Svg ? 1.25 : 1

    const line = (row: Row) => {
      const { shown } = row
      const isLit = shown === 'current' || shown === 'failed'
      const note = noteOf(row, b)
      const time = timeOf(row, now)
      const color = shown === 'blocked' ? 'error' : shown === 'done' ? 'inactive' : 'text'
      const body = [
        mark(shown),
        <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
          <Text
            color={color}
            size={isLit ? 'heading' : 'body'}
            weight={!isLit && shown !== 'blocked' ? 'regular' : Svg ? 'medium' : 'semibold'}
            wrap={isLit ? 'wrap' : 'truncate-end'}
            maxLines={isLit ? 3 : 1}
          >
            {row.title}
          </Text>
          {note !== undefined && (
            <Text color={shown === 'blocked' ? 'text' : 'inactive'} size="footnote" maxLines={2}>
              {note}
            </Text>
          )}
        </Box>,
        time !== '' && (
          <Box flexShrink={0}>
            <Text
              color={shown === 'failed' ? 'error' : shown === 'current' ? (Svg ? 'text' : CELL.current) : 'inactive'}
              size={isLit ? 'heading' : 'body'}
              tabular
            >
              {time}
            </Text>
          </Box>
        ),
      ]
      if (!Svg) {
        // One ground for both: the theme's reds turn purple in 256 colours.
        return (
          <Box key={`step:${row.id}`} paddingX={inset} gap={gap} backgroundColor={isLit ? 'userMessageBackground' : undefined}>
            {body}
          </Box>
        )
      }
      return isLit ? (
        <Box
          // Its clear border is 1px wide: a little less padding keeps the columns aligned.
          paddingX={inset - 0.12}
          paddingY={1.1}
          marginTop={0.4}
          marginBottom={0.6}
          gap={gap}
          alignItems="flex-start"
          borderStyle="single"
          borderColor={CLEAR}
          backgroundColor={TINT[shown]}
        >
          {body}
        </Box>
      ) : (
        <Box paddingX={inset} paddingY={0.7} gap={gap} alignItems="flex-start">
          {body}
        </Box>
      )
    }

    const summary = (phase: { key: string; name: string; rows: Row[] }) => {
      const count = `${phase.rows.length} ${phase.rows.length === 1 ? 'step' : 'steps'}`
      const row = (
        <Box paddingX={inset} paddingY={Svg ? 1 : 0} gap={gap} width="100%">
          {mark('done')}
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            <Text color="inactive" wrap="truncate-end" maxLines={1}>
              {`${phase.name || 'Steps'}, ${count}`}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text color="inactive" tabular>
              {totalOf(phase.rows)}
            </Text>
          </Box>
        </Box>
      )
      if (!Svg) return row
      const isOpen = open.includes(phase.key)
      return (
        <Box flexDirection="column">
          <Button
            key={`phase:${phase.key}`}
            plain
            label={`${phase.name || 'Steps'}, ${count}, ${isOpen ? 'hide' : 'show'} steps`}
            onPress={() =>
              update($, opened, keys => (keys.includes(phase.key) ? keys.filter(k => k !== phase.key) : [...keys, phase.key]))
            }
          >
            {row}
          </Button>
          {isOpen && phase.rows.map(line)}
        </Box>
      )
    }

    /**
     * A phase's steps. Only the terminal scrolls to a row under a header that stays put, so elsewhere
     * a long plan folds its finished steps, all but the last two of a run, to keep the current one in view.
     */
    const steps = (list: Row[]) => {
      if (!Svg || rows.length <= LONG) return list.map(line)
      const drawn = []
      for (let i = 0; i < list.length; ) {
        const next = list.findIndex((row, at) => at >= i && row.shown !== 'done')
        const end = next < 0 ? list.length : next
        const folded = list.slice(i, Math.max(i, end - 2))
        if (folded.length > 1) drawn.push(summary({ key: `from:${folded[0]!.id}`, name: 'Earlier', rows: folded }))
        const to = next < 0 ? end : end + 1
        drawn.push(...list.slice(folded.length > 1 ? end - 2 : i, to).map(line))
        i = to
      }
      return drawn
    }

    const heading = (words: string, time = '') => (
      <Box paddingX={inset} marginTop={Svg ? 1.2 : 1} paddingY={Svg ? 0.6 : 0} gap={gap} justifyContent="space-between">
        <Text color="inactive" wrap="truncate-end" maxLines={1}>
          {words}
        </Text>
        {time !== '' && (
          <Text color="text" tabular>
            {time}
          </Text>
        )}
      </Box>
    )

    const ofAll = isLog ? 'passed' : `of ${rows.length} steps`
    const right =
      blocked > 0 ? needsYou(blocked)
      : isLog ? ''
      : isBroken ? 'Check failed'
      : !isFinished ? `${rows.length - done} left`
      : b.passes.length > 0 || rows.every(row => row.isProven) ? 'All checks passed'
      : 'All steps done'
    const total = isFinished && !isLog ? totalOf(rows) : ''
    const big = bigNumber(done)

    return (
      <Box flexDirection="column" paddingX={Svg ? 1.5 : 1} paddingTop={Svg ? 2.4 : 1} paddingBottom={Svg ? 1.6 : 1}>
        <Box paddingX={inset} gap={1} alignItems="flex-end">
          {Svg ? (
            <Svg source={big.source} alt={String(done)} width={big.width} height={36} />
          ) : (
            <Text color="text" weight="semibold">
              {done}
            </Text>
          )}
          <Box flexGrow={1}>
            <Text color="inactive">{ofAll}</Text>
          </Box>
          {right !== '' && <Text color={blocked > 0 || isBroken ? 'error' : 'inactive'}>{right}</Text>}
        </Box>
        {isLog ? (
          <Box height={1} />
        ) : Svg ? (
          <Box flexDirection="column" paddingX={inset} marginTop={1.6} marginBottom={2}>
            <Svg source={track(kinds)} alt={`${done} of ${rows.length} steps done`} height={8} />
          </Box>
        ) : (
          <Box paddingX={inset} marginBottom={1}>
            <Text>
              {cellTrack(kinds, Math.max(1, bodyColumns - 4)).map(({ text, shown }) =>
                shown ? (
                  <Text color={shown === 'todo' ? 'promptBorder' : shown === 'current' ? 'text' : CELL[shown]}>{text}</Text>
                ) : (
                  text
                ),
              )}
            </Text>
          </Box>
        )}
        {/* In a long plan the steps scroll and the count and bar stay put. */}
        <Box flexDirection="column" overflowY="scroll">
          {phases.map(phase =>
            hasHeadings && phase.rows.every(row => row.shown === 'done') ? (
              summary(phase)
            ) : (
              <Box flexDirection="column">
                {hasHeadings && heading(phase.name || 'Steps')}
                {steps(phase.rows)}
              </Box>
            ),
          )}
          {total !== '' && heading('Total build time', total)}
        </Box>
        {isSample && (
          <Box paddingX={inset} marginTop={1} justifyContent="space-between" alignItems="center">
            <Text color="inactive" size="footnote">
              Sample data
            </Text>
            <Button key="live" label="Switch to live" onPress={() => setMode($, 'live')} />
          </Box>
        )}
      </Box>
    )
  })
}
