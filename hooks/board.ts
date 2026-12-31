import type { Board, Claim, Mark, Save, Step } from '../types'
import { checksIn, covers, isAbout, isFile, isNotes, isSame, withNamed } from './checks'
import type { Act, Move, Verdict } from './checks'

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
  if (step.checks.length === 0 && board.doubt?.some(({ at }) => at >= began)) return false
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

/** The checks that the current step has: those it names, or that passed since its last file change. None if it needs one anyway. */
export const checkedBy = (board: Board): string[] => {
  const step = currentOf(board)
  const passes = board.passes.filter(p => p.at > ((step ? board.marks[step.id]?.openAt : board.looseAt) ?? 0))
  return passes.length > 0 && step && step.checks.length > 0 ? step.checks : passes.map(p => p.command)
}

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
  const doubt = board.doubt?.filter(({ command }) => !checks.some(check => covers(check, command)))
  return { ...board, failing, doubt, ...(failing.length === 0 && { failedAt: 0, failures: 0, failedTests: 0 }) }
}

/** These checks may fail again: only they can tell. `failed` is what was seen to fail, and when. */
const withDoubt = (board: Board, checks: string[], now: number, failed = board.failed ?? []): Board => {
  const step = currentOf(board)
  const began = step ? beganAt(board, step) : 0
  // A failure from before the current step does not hold it back: it masks one that was seen in the step itself.
  const isMasked = (check: string) => board.failedAt < began && failed.some(({ command, at }) => at >= began && covers(command, check))
  const doubtful = checks.flatMap(command => (!board.failing.includes(command) ? { command, at: now } : isMasked(command) ? { command, at: now, isMasked: true } : []))
  return doubtful.length === 0 ? board : { ...board, doubt: [...(board.doubt ?? []).filter(({ command }) => !checks.includes(command)), ...doubtful].slice(-20) }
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
    failed: [...(board.failed ?? []), ...checksIn(command).map(check => ({ command: check, at: now }))].slice(-40),
    failing: [...new Set([...board.failing, ...checksIn(command)])],
    failedAt: now,
    failures: isSameStep ? board.failures + 1 : 1,
    failedTests,
  }
}

/** The save with only the edits that `isKept` picks. */
const withEdits = (save: Save, isKept: (edit: string, i: number) => boolean): Save => ({
  ...save,
  edits: save.edits.filter(isKept),
  times: save.times?.filter((_, i) => isKept(save.edits[i] ?? '', i)),
})

const withSaves = (board: Board, change: (save: Save) => Save): Board => {
  const saves = Object.entries(board.saves ?? {}).map(([to, save]) => [to, change(save)] as const)
  // So many changes are not undone one by one any more.
  return { ...board, saves: Object.fromEntries(saves.filter(([, save]) => save.edits.length < 100).slice(-20)) }
}

/** Files were written: the code is no longer as it was in the copies. */
export const withWrites = (board: Board, files: string[], now: number): Board =>
  files.length === 0 ? board : withSaves({ ...board, changedAt: now }, save => {
    const then = save.edits.length > 0 ? save : { ...save, failing: board.failing, failedAt: board.failedAt, doubt: board.doubt }
    // When an older edit was made may not be known: then it counts as made now.
    const times = save.times ?? save.edits.map(() => now)
    return { ...then, edits: [...save.edits, ...files], times: [...times, ...files.map(() => now)] }
  })

/**
 * Which of these checks still fail when the changes made since `then` are undone and `rest` are left: not one that had
 * passed with just those. Undefined where that is not plain to see.
 */
const failingWith = (board: Board, checks: string[], rest: Save, then: number): string[] | undefined => {
  const last = Math.max(...(rest.times ?? [Infinity]))
  // A file whose path is not known may be the one that was put back.
  if (last >= then || !rest.edits.every(edit => /^((new|made|maybe):)?\//.test(edit))) return undefined
  return checks.filter(failing => {
    const passedAt = board.passes.findLast(p => p.at < then && !p.isPast && p.command.split('; ').some(check => covers(check, failing)))?.at ?? 0
    const isLater = (failed: { command: string; at: number }) =>
      failed.at > passedAt && failed.at < then && (covers(failing, failed.command) || covers(failed.command, failing))
    return passedAt <= last || (board.failed ?? []).some(isLater)
  })
}

/** Which of these checks were not seen to pass on the code that was changed at `changedAt`, before `then`: that code may be why they failed. */
const notPassedOn = (board: Board, changedAt: number | undefined, checks: string[], then = Infinity): string[] =>
  changedAt === undefined
    ? []
    : checks.filter(check => !board.passes.some(p => !p.isPast && p.at > changedAt && p.at < then && p.command.split('; ').some(passed => covers(passed, check))))

/** When the last commit was made, or the last of the new files that `isLeft` picks; undefined for the code as the session found it. */
const newestAt = ({ changedAt = 0, edits, times = [] }: Save, isLeft: (at: number) => boolean): number | undefined =>
  Math.max(changedAt, ...times.filter((at, i) => /^(new|made):/.test(edits[i] ?? '') && isLeft(at))) || undefined

/** The checks that failed after the last commit or a new file, which a stash leaves, and passed since only with the edits that it takes. */
const mendedInStash = (board: Board): string[] => {
  const { changedAt = 0, edits = [], times = [] } = board.saves?.HEAD ?? {}
  const isNew = (_: number, i: number) => /^(new|made):/.test(edits[i] ?? '')
  const takenAt = Math.min(...times.filter((at, i) => !isNew(at, i)))
  return (board.failed ?? []).flatMap(({ command, at }) => {
    const madeAt = Math.max(...[changedAt, ...times.filter(isNew)].filter(made => made < at))
    return madeAt > 0 && takenAt < Infinity ? notPassedOn(board, madeAt, [command], takenAt) : []
  })
}

/** Whether a doubt is still one once a new file is deleted: not if it came from that file, or its check had passed on just what is left. */
const isLeftIn = (board: Board, save: Save, left: Save) => ({ command, at }: { command: string; at: number }): boolean =>
  at <= (save.times?.[0] ?? Infinity) || notPassedOn(board, newestAt(left, made => made < at), [command], save.times?.find((time, i) => !left.times?.includes(time) || !/^(new|made):/.test(save.edits[i] ?? ''))).length > 0

/**
 * Files were copied, put back or deleted. Once every change since a copy is undone, what fails is again
 * what failed then; the step stays open, as no check has seen the code since.
 */
export const withMoves = (board: Board, moves: Move[], now: number): Board =>
  moves.reduce((b, { from, to, isKept, isAll, isDeleted, gone }) => {
    const save = b.saves?.[isDeleted ? 'HEAD' : from]
    const changesOf = ({ edits, times }: Save) => edits.flatMap((edit, i) => (isFile(edit, to) ? (times?.[i] ?? 0) : []))
    const isOf = save && (isDeleted ? save.edits.find(edit => isFile(edit, to)) === `made:${to}` : save.from === '*' || isSame(save.from, to))
    const changes = save && isOf ? changesOf(save) : []
    if (save && changes.length > 0) {
      // A copy with the same changes to this file since is of the same file.
      const undone = withSaves(withWrites(b, [to], now), each => {
        const before = withEdits(each, (_, i) => i < each.edits.length - 1)
        if (String(changesOf(before)) !== String(changes)) return each
        const left = withEdits(before, edit => !isFile(edit, to))
        return isDeleted ? { ...left, doubt: left.doubt?.filter(isLeftIn(b, before, left)) } : left
      })
      const rest = undone.saves?.[isDeleted ? 'HEAD' : from]
      const then = save.times?.[save.edits.findIndex(edit => isFile(edit, to))] ?? now
      const isUndone = rest?.edits.length === 0
      const still = isUndone || !rest ? undefined : failingWith(b, b.failing, rest, then)
      const failing = isUndone ? save.failing : (still ?? b.failing)
      const failedAt = isUndone ? save.failedAt : failing.length === 0 ? 0 : b.failedAt
      const back = {
        ...undone,
        failing,
        failedAt,
        // The code is as old as the last of the changes that are left.
        ...(rest?.times && { changedAt: isUndone ? save.changedAt : Math.max(...rest.times) }),
        // What passed since then did so on code that is gone; so did what failed, where the code is as it was.
        passes: b.passes.map(pass => (pass.at < then ? pass : { ...pass, isPast: true })),
        ...((isUndone || still) && { failed: b.failed?.filter(failed => failed.at < then) }),
        ...(failedAt === 0 && { failures: 0, failedTests: 0 }),
        // What was in doubt only because of the new file is not any more; another edit that is left may be why, but not one in a stash.
        ...(isDeleted && rest && [undefined, 'stash'].includes(rest.edits.findLast(edit => !/^(new|made):/.test(edit))) && { doubt: b.doubt?.filter(({ command }) => !save.doubt?.some(doubt => doubt.command === command && !rest.doubt?.includes(doubt))) }),
      }
      // A file put back at first may not have changed: what failed before it surely did, failed on this code.
      const sureAt = save.times?.[save.edits.findIndex(edit => !edit.startsWith('maybe:'))] ?? now
      const failed = sureAt > then ? (b.failed ?? []).filter(({ at }) => at >= then).map(({ command }) => command) : []
      // What failed on just the changes that are left did so on the code of now.
      const failedOn = (b.failed ?? []).filter(({ at }) => at < then && at > Math.max(...(rest?.times ?? []))).map(({ command }) => command)
      const doubtful = isUndone && rest ? failingWith(b, failed, rest, sureAt) : rest && failingWith(b, [...new Set([...save.failing, ...failedOn])], rest, then)
      const failedSince = (b.failed ?? []).filter(({ at }) => at >= then).map(({ command }) => command)
      // Code may be committed or copied without a check.
      const dropped = b.failing.filter(check => !failing.includes(check))
      const unseen = isUndone ? notPassedOn(b, save.changedAt, [...failedSince, ...dropped], then) : []
      // What was in doubt on this code is so again: a pass since was on other code.
      const doubted = ((rest ?? save).doubt ?? []).map(({ command }) => command)
      const again = isUndone ? doubted : notPassedOn(back, back.changedAt, doubted)
      const known = withDoubt(back, [...new Set([...(doubtful ?? save.failing), ...unseen, ...again])], now, [...(b.failed ?? []), ...(save.doubt ?? [])])
      // Without a new file, such as a test made for one try, the code may be no other than a check passed on before.
      const isSeen = back.changedAt === undefined || back.passes.some(p => !p.isPast && p.at > (back.changedAt ?? 0))
      // A stash that is back brings the code that its checks had passed on.
      const seen = from === 'stash' && isUndone ? { ...known, doubt: known.doubt?.filter(({ command }) => back.changedAt === undefined || notPassedOn(back, back.changedAt, [command]).length > 0) } : known
      return isDeleted && isSeen ? seen : withOpen(seen, now)
    }
    if (!isKept) {
      const written = withWrites(isNotes(to) || /(^|\/)docs\/.*\.(png|jpe?g|gif|webp)$/.test(to) ? b : withOpen(b, now), [save && isOf ? `maybe:${to}` : to], now)
      // Put back though no change is known, the file is as in this copy now, but it may differ from the others.
      const isAny = save?.edits.some(edit => /^((maybe:)?\*?|stash)$/.test(edit))
      return save && isOf ? withDoubt({ ...written, saves: { ...written.saves, [from]: save } }, isAny ? save.failing : [], now) : written
    }
    const { [to]: _, ...saves } = b.saves ?? {}
    const kept = { ...b, saves: { ...saves, [to]: { from, failing: b.failing, failedAt: b.failedAt, changedAt: b.changedAt, edits: [], times: [], ...(isAll && { isAll }) } } }
    const without = gone === undefined ? kept : withWrites(kept, [gone], now)
    const head = b.saves?.HEAD
    // A stash leaves the last commit and the new files: other code than was checked, unless it is as the session found it.
    const isOther = to === 'stash' && head && (head.changedAt !== undefined || head.edits.some(edit => /^(new|made):/.test(edit)))
    return isOther ? withOpen(withDoubt(without, [...new Set([...head.failing, ...mendedInStash(b), ...(head.doubt ?? []).map(({ command }) => command)])], now), now) : without
  }, board)

/** While the changes are in a stash, what a check shows is about the last commit: that is kept with it. */
const withHeadDoubt = (board: Board, checks: string[], isFailed: boolean, now: number): Board => {
  const head = board.saves?.HEAD
  if (!head || head.edits.findLast(edit => !/^(new|made):/.test(edit)) !== 'stash') return board
  const others = (head.doubt ?? []).filter(({ command }) => !checks.some(check => covers(check, command)))
  // A pass with an edit in place says nothing of the commit alone: one before the first edit does, or one in the stash.
  const [editedAt, stashedAt] = [head.edits.findIndex(edit => !/^(new|made):/.test(edit)), head.edits.lastIndexOf('stash')].map(i => head.times?.[i])
  // The new files that the stash leaves are in that code too.
  const madeAt = newestAt(head, at => !board.saves?.stash?.isAll || at > (stashedAt ?? 0))
  const failed = notPassedOn(board, stashedAt && Math.max(stashedAt, madeAt ?? 0), notPassedOn(board, madeAt, checks, editedAt))
  const doubt = isFailed ? [...(head.doubt ?? []), ...failed.map(command => ({ command, at: now }))] : others
  return { ...board, saves: { ...board.saves, HEAD: { ...head, doubt: doubt.slice(-20) } } }
}

/** What a command did and showed, in its order. */
export const withActs = (board: Board, acts: Act[], failedTests: number, now: number): Board => {
  // The board as it was before each failure here, and when that was: a failure is taken back once its change is undone.
  const priors = new Map<string, { board: Board; at: number }>()
  // What had failed on the code that was put back last.
  let restored: string[] = []
  return acts.reduce((before, act, i) => {
    const at = now + (i + 1) / 1000
    const isShown = 'checked' in act && (act.verdict !== 'unknown' || act.failedOn !== undefined)
    const b = isShown ? withHeadDoubt(before, checksIn(act.checked), act.verdict !== 'passed', at) : before
    if ('files' in act) return withWrites(withOpen(b, at), act.files, at)
    if ('to' in act) {
      const moved = withMoves(b, [act], at)
      const save = moved.saves?.[act.isDeleted ? 'HEAD' : act.from]
      if (!act.isKept) restored = save?.edits.length === 0 ? save.failing : []
      return moved
    }
    if ('undone' in act) {
      const prior = priors.get(act.undone)
      const isStill = (check: string) =>
        !checksIn(act.undone).includes(check) || restored.includes(check) || prior?.board.failing.includes(check) || b.failed?.some(failed => failed.command === check && failed.at > (prior?.at ?? 0))
      const failing = b.failing.filter(isStill)
      if (!prior || failing.length === b.failing.length) return b
      const { failedAt, failures } = prior.board
      const back = { ...b, failing, ...(failing.length === 0 ? { failedAt: 0, failures: 0, failedTests: 0 } : failing.every(check => prior.board.failing.includes(check)) && { failedAt, failures }) }
      // What the command found may be why they failed.
      return withDoubt(back, notPassedOn(board, board.changedAt, b.failing.filter(check => !failing.includes(check))), at)
    }
    if (act.verdict === 'failed') priors.set(act.checked, { board: b, at })
    if (act.failedOn) {
      const head = b.saves?.HEAD
      const left = act.failedOn === 'commit' ? [] : (head?.times ?? []).filter((_, i) => /^(new|made):/.test(head?.edits[i] ?? ''))
      const changedAt = Math.max(head?.changedAt ?? 0, ...left)
      // The commit or the new files may be why it failed, and they are still there.
      return withDoubt(withOpen(b, at), notPassedOn(b, changedAt || undefined, checksIn(act.checked)), at)
    }
    return (
      act.verdict === 'passed' ? withPass(b, act.checked, at)
      : act.verdict === 'failed' ? withFailure(b, act.checked, failedTests, at)
      : withOpen(b, at)
    )
  }, board)
}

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
  // What a masked doubt alone holds back is not known to fail: the failure that is listed is from before it.
  const unmasked = { ...board, doubt: board.doubt?.filter(({ isMasked }) => !isMasked) }
  return stepsOf(board).map(step => {
    const mark = board.marks[step.id] ?? {}
    const shown: Shown =
      step.claim === 'done' ? (mark.doneAt !== undefined ? 'done' : board.failedAt > 0 && !isChecked(unmasked, step, mark) ? 'failed' : 'unchecked')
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
