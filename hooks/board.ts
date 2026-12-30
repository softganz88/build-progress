import type { Board, Claim, Mark, Save, Step } from '../types'
import { checksIn, covers, isAbout, withNamed } from './checks'
import type { Move, Verdict } from './checks'

export const EMPTY: Board = {
  tasks: [],
  file: null,
  stamp: '',
  marks: {},
  looseAt: 0,
  passes: [],
  // Until there is a commit, what git puts back is the code as the session found it.
  saves: { HEAD: { from: '*', failing: [], failedAt: 0, edits: [] } },
  failing: [],
  failedAt: 0,
  failures: 0,
  failedTests: 0,
}

export type Shown = 'done' | 'current' | 'failed' | 'unchecked' | 'todo' | 'blocked'
export type Row = Step & { shown: Shown; mark: Mark }

/** The file's plan wins; a bare log of past gates gives way to Claude's list. */
export const stepsOf = (board: Board): Step[] => {
  const file = board.file
  if (file && file.steps.length > 0 && (!file.isLog || board.tasks.length === 0)) return file.steps
  return board.tasks
}

/** A log of passed gates names no total. */
export const isLogShown = (board: Board): boolean =>
  board.file?.isLog === true && stepsOf(board) === board.file.steps

const same = (a: string, b: string) => a.includes(b) || b.includes(a)

/** When a step began. One never marked as started began, at the earliest, with the last one before it that was. */
const beganAt = (board: Board, step: Step): number => {
  const steps = stepsOf(board)
  const before = steps.slice(0, steps.indexOf(step)).map(s => board.marks[s.id]?.startedAt ?? 0)
  return board.marks[step.id]?.startedAt ?? Math.max(0, ...before)
}

/** Done needs a check that passed after the step's last file change, and none that failed since it began. */
const isChecked = (board: Board, step: Step, mark: Mark): boolean => {
  if (step.isProven) return true
  if (step.isUnproven) return false
  const began = beganAt(board, step)
  if (board.failedAt > 0 && board.failedAt >= began) return false
  const since = Math.max(mark.openAt ?? 0, board.looseAt >= began ? board.looseAt : 0)
  if (step.checks.length > 0) {
    return step.checks.every(check => board.passes.some(p => p.at > since && same(p.command, checksIn(withNamed(check, [check])).join('; '))))
  }
  return since === 0 || board.passes.some(p => p.at > since)
}

export const currentOf = (board: Board): Step | undefined => {
  const steps = stepsOf(board)
  const named = steps.find(step => step.claim === 'current')
  if (named || steps !== board.file?.steps) return named
  // Checkboxes and tables rarely name the current step: it is the next open one.
  return steps.find(step => step.claim === 'todo')
}

/** Starts the current step's clock and stamps steps whose check has passed. */
export const settle = (board: Board, now: number, isWorking: boolean): Board => {
  const marks = { ...board.marks }
  const current = currentOf(board)
  for (const step of stepsOf(board)) {
    const mark = marks[step.id] ?? {}
    if (step.claim === 'done') {
      const claimedAt = mark.claimedAt ?? now
      if (mark.doneAt === undefined)
        marks[step.id] = { ...mark, claimedAt, doneAt: isChecked(board, step, mark) ? claimedAt : undefined }
    } else if (mark.doneAt !== undefined) {
      marks[step.id] = { startedAt: step === current ? now : undefined }
    } else if (mark.claimedAt !== undefined) {
      marks[step.id] = { ...mark, claimedAt: undefined }
    } else if (isWorking && (step === current || step.claim === 'current') && mark.startedAt === undefined) {
      marks[step.id] = { ...mark, startedAt: now }
    }
  }
  return { ...board, marks }
}

/** Takes in a file's steps. What it already calls done at first sight is history. */
export const withFile = (board: Board, file: Board['file'], now: number): Board => {
  const isFirst = file !== null && board.file?.path !== file.path
  const marks = { ...board.marks }
  if (isFirst) {
    for (const step of file.steps) {
      if (step.claim === 'done' && !step.isUnproven) marks[step.id] ??= { doneAt: now }
    }
  }
  return settle({ ...board, file, marks }, now, false)
}

/** Files changed, or a check's result is not known: the current step now needs one that passes. */
export const withOpen = (board: Board, now: number): Board => {
  const step = currentOf(board)
  if (step) return { ...board, marks: { ...board.marks, [step.id]: { ...board.marks[step.id], openAt: now } } }
  return stepsOf(board).some(s => s.claim === 'todo') ? { ...board, looseAt: now } : board
}

/** Notes changed: that needs no check, unless the current step names one that looks at them. */
export const withNotes = (board: Board, paths: string[], now: number): Board =>
  currentOf(board)?.checks.some(check => paths.some(path => isAbout(check, path))) ? withOpen(board, now) : board

/** Takes in Claude's new list. A step that was reworded keeps its clock and what it still has to prove. */
export const withTasks = (board: Board, tasks: Step[]): Board => {
  const [was, is] = [new Set(board.tasks.map(s => s.id)), new Set(tasks.map(s => s.id))]
  const gone = board.tasks.filter(s => !is.has(s.id) && board.marks[s.id]?.doneAt === undefined)
  const added = tasks.filter(s => !was.has(s.id))
  const isSameList = tasks.some(s => was.has(s.id))
  const marks = { ...board.marks }
  let looseAt = board.looseAt
  gone.forEach((step, i) => {
    const [mark, to] = [marks[step.id], added[i]]
    if (mark && to && isSameList && to.claim !== 'todo') marks[to.id] = mark
    else looseAt = Math.max(looseAt, mark?.openAt ?? 0)
  })
  return { ...board, tasks, marks, looseAt }
}

/** What Claude is doing on the current step, in its own words. */
export const withDoing = (board: Board, doing: string): Board => {
  const step = currentOf(board)
  if (!step) return board
  return { ...board, marks: { ...board.marks, [step.id]: { ...board.marks[step.id], doing } } }
}

/** The failures that these checks cover are mended. */
export const withMended = (board: Board, checks: string[]): Board => {
  const failing = board.failing.filter(failed => !checks.some(check => covers(check, failed)))
  return { ...board, failing, ...(failing.length === 0 && { failedAt: 0, failures: 0, failedTests: 0 }) }
}

export const withPass = (board: Board, command: string, now: number): Board => {
  return {
    // One that ran in the background may have started before the last failure: then it mends nothing.
    ...withMended(board, now < board.failedAt ? [] : checksIn(command)),
    passes: [...board.passes, { command: checksIn(command).join('; '), at: now }].slice(-40),
  }
}

export const withFailure = (board: Board, command: string, failedTests: number, now: number): Board => {
  const step = currentOf(board)
  const isSameStep = board.failedAt > 0 && board.failedAt >= ((step && board.marks[step.id]?.startedAt) ?? 0)
  return {
    ...board,
    failing: [...new Set([...board.failing, ...checksIn(command)])],
    failedAt: now,
    failures: isSameStep ? board.failures + 1 : 1,
    failedTests,
  }
}

const isSame = (path: string, file: string): boolean =>
  path !== '' && (path === file || path.endsWith(`/${file}`) || file.endsWith(`/${path}`))

/** Whether what was written is this file, or was in this folder before; "*" is all files that git had. */
const isFile = (written: string, file: string): boolean =>
  isSame(written.replace(/^new:/, ''), file) ||
  (file === '*' ? !/^(stash$|new:)/.test(written) : file.startsWith('/') && written.startsWith(`${file}/`))

const withSaves = (board: Board, change: (save: Save) => Save): Board => {
  const saves = Object.entries(board.saves ?? {}).map(([to, save]) => [to, change(save)] as const)
  // So many changes are not undone one by one any more.
  return { ...board, saves: Object.fromEntries(saves.filter(([, save]) => save.edits.length < 100).slice(-20)) }
}

/** Files were written: the code is no longer as it was in the copies. */
export const withWrites = (board: Board, files: string[]): Board =>
  files.length === 0 ? board : withSaves(board, save => {
    const then = save.edits.length > 0 ? save : { ...save, failing: board.failing, failedAt: board.failedAt }
    return { ...then, edits: [...save.edits, ...files] }
  })

/**
 * Files were copied or put back. Once every change since a copy is undone, what fails is again
 * what failed then; the step stays open, as no check has seen the code since.
 */
export const withMoves = (board: Board, moves: Move[], now: number): Board =>
  moves.reduce((b, { from, to, isKept, gone }) => {
    const save = b.saves?.[from]
    const countOf = (edits: string[]) => edits.filter(edit => isFile(edit, to)).length
    const count = save && (save.from === '*' || isSame(save.from, to)) ? countOf(save.edits) : 0
    if (save && count > 0) {
      // A copy with the same changes to this file since is of the same file.
      const undone = withSaves(withWrites(b, [to]), each => {
        const edits = each.edits.slice(0, -1)
        return countOf(edits) === count ? { ...each, edits: edits.filter(edit => !isFile(edit, to)) } : each
      })
      const isUndone = undone.saves?.[from]?.edits.length === 0
      const { failing, failedAt } = isUndone ? save : b
      return withOpen({ ...undone, failing, failedAt, ...(failedAt === 0 && { failures: 0, failedTests: 0 }) }, now)
    }
    if (!isKept) return withWrites(b, [to])
    const { [to]: _, ...saves } = b.saves ?? {}
    const kept = { ...b, saves: { ...saves, [to]: { from, failing: b.failing, failedAt: b.failedAt, edits: [] } } }
    return gone === undefined ? kept : withWrites(kept, [gone])
  }, board)

export const withRunning = (board: Board, id: string, command: string, at: number): Board => ({
  ...board,
  running: { ...board.running, [id]: { command, at } },
})

/** A check in the background has ended. It says something about the files as they were when it started. */
export const withEnded = (board: Board, id: string, verdict: Verdict, failedTests: number): Board => {
  const { [id]: check, ...running } = board.running ?? {}
  if (!check) return board
  const next = { ...board, running }
  return (
    verdict === 'passed' ? withPass(next, check.command, check.at)
    : verdict === 'failed' ? withFailure(next, check.command, failedTests, check.at)
    : next
  )
}

export const rowsOf = (board: Board): Row[] => {
  const current = currentOf(board)
  return stepsOf(board).map(step => {
    const mark = board.marks[step.id] ?? {}
    const shown: Shown =
      step.claim === 'done' ? (mark.doneAt !== undefined ? 'done' : board.failedAt > 0 ? 'failed' : 'unchecked')
      : step.claim === 'blocked' ? 'blocked'
      : step === current ? (board.failedAt > (mark.startedAt ?? Infinity) ? 'failed' : 'current')
      : step.claim === 'current' ? 'current'
      : 'todo'
    return { ...step, mark, shown }
  })
}

const task = (raw: string, claim: Claim, phase = ''): Omit<Step, 'id'> => {
  const blocked = /^blocked\b[\s:—–-]*(.*)$|^(.+?)[\s—–-]*\(blocked\b[\s:—–-]*(.*?)\)$/i.exec(raw.trim())
  if (!blocked || claim === 'done') return { title: raw.trim(), phase, claim, checks: [] }
  return {
    title: (blocked[1] ?? blocked[2] ?? raw).trim() || raw.trim(),
    phase,
    claim: 'blocked',
    checks: [],
    note: blocked[3] || undefined,
  }
}

const CLAIMS: Record<string, Claim> = { pending: 'todo', in_progress: 'current', completed: 'done' }
const claimOf = (status: unknown): Claim => CLAIMS[String(status)] ?? 'todo'

const listed = (items: readonly { content?: unknown; status?: unknown }[]): Step[] => {
  const seen = new Map<string, number>()
  return items.map(item => {
    const step = task(String(item.content ?? ''), claimOf(item.status))
    const n = seen.get(step.title) ?? 0
    seen.set(step.title, n + 1)
    return { ...step, id: n === 0 ? step.title : `${step.title}#${n}` }
  })
}

type Args = Record<string, unknown>

/** The task list after one of Claude's task tools ran; null if it is no such tool. */
export const tasksAfter = (tasks: Step[], tool: string, args: Args, result: unknown): Step[] | null => {
  const claim = (match: (step: Step, i: number) => boolean, to: Claim) =>
    tasks.map((step, i) => (match(step, i) ? { ...step, claim: to } : step))

  if (tool === 'TodoWrite') return Array.isArray(args.todos) ? listed(args.todos) : tasks
  if (tool.endsWith('__wrap_up')) {
    // Stopped to wait for the person: nothing more is done.
    if (args.blocked === true) return tasks
    // Claude often ends without starting the last step. With a question open, that step may be real work left.
    const isAsking = typeof args.ask === 'string' && args.ask.trim() !== ''
    return claim(step => step.claim === 'current' || (step.claim === 'todo' && !isAsking), 'done')
  }
  if (tool.endsWith('__update_plan')) {
    if (Array.isArray(args.items)) return listed(args.items)
    if (args.advance === true) {
      const at = tasks.findIndex(step => step.claim === 'current')
      const next = tasks.findIndex((step, i) => i > at && step.claim === 'todo')
      return tasks.map((step, i) =>
        i === at ? { ...step, claim: 'done' } : i === next ? { ...step, claim: 'current' } : step,
      )
    }
    const done = Array.isArray(args.done) ? args.done.map(Number) : []
    return tasks.map((step, i) =>
      done.includes(i + 1) ? { ...step, claim: 'done' }
      : args.start === i + 1 ? { ...step, claim: 'current' }
      : step,
    )
  }
  if (tool === 'TaskCreate') {
    const id = (result as { task?: { id?: string } } | undefined)?.task?.id
    if (id === undefined) return tasks
    const phase = String((args.metadata as Args | undefined)?.phase ?? '')
    // A finished list is history: the next task starts a new one.
    const kept = tasks.every(step => step.claim === 'done') ? [] : tasks
    return [...kept, { ...task(String(args.subject ?? ''), 'todo', phase), id: `task:${id}` }]
  }
  if (tool === 'TaskUpdate') {
    if ((result as { success?: boolean } | undefined)?.success === false) return tasks
    const id = `task:${String(args.taskId)}`
    if (args.status === 'deleted') return tasks.filter(step => step.id !== id)
    return tasks.map(step => {
      if (step.id !== id) return step
      const claimed = args.status === undefined ? step.claim : claimOf(args.status)
      const title = typeof args.subject === 'string' ? args.subject : step.title
      return { ...step, ...task(title, claimed, step.phase) }
    })
  }
  return null
}
