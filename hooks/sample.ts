import type { Board, Claim, Step } from '../types'
import { EMPTY } from './board'

const PLAN: [phase: string, title: string, seconds: number][] = [
  ['Foundations', 'Scaffold the app and window', 192],
  ['Foundations', 'Database and migrations', 342],
  ['Foundations', 'Design tokens and fonts', 126],
  ['Core', 'Import bookmarks from a file', 504],
  ['Core', 'Virtualised list', 378],
  ['Core', 'Full-text search', 468],
  ['Core', 'Tags and bulk edit', 546],
  ['Polish', 'Keyboard navigation', 400],
  ['Polish', 'Dead-link checker', 315],
  ['Polish', 'Empty and error states', 245],
  ['Release', 'Sign the package', 130],
  ['Release', 'Install and smoke test', 194],
]
const CURRENT = 7
const SIGNING = 10
/** How long each of the three states stays, in seconds. */
export const HOLD = 12

/** A made-up build that plays its three states in turn: building, a failed check, finished. */
export const sampleBoard = (since: number, now: number): Board => {
  const elapsed = Math.max(0, (now - since) / 1000)
  const scene = Math.floor(elapsed / HOLD) % 3
  const inScene = Math.floor(elapsed % HOLD)
  const isFinished = scene === 2
  const isFailing = scene === 1
  const tasks: Step[] = PLAN.map(([phase, title], i) => {
    const isBlocked = scene === 0 && i === SIGNING
    const claim: Claim = isFinished || i < CURRENT ? 'done' : i === CURRENT ? 'current' : isBlocked ? 'blocked' : 'todo'
    const note =
      isBlocked ? 'Needs your signing key'
      : isFailing && i === CURRENT ? '2 tests failed. Fixing, attempt 2 of 3'
      : undefined
    return { id: title, title, phase, claim, checks: [], note }
  })
  const marks: Board['marks'] = {}
  PLAN.forEach(([, title, seconds], i) => {
    if (isFinished || i < CURRENT) marks[title] = { startedAt: 0, doneAt: seconds * 1000 }
  })
  if (!isFinished) {
    const startedAt = now - ((isFailing ? 271 : 112) + inScene) * 1000
    marks[PLAN[CURRENT]![1]] = { startedAt, doing: 'Writing the arrow-key handler' }
  }
  return { ...EMPTY, tasks, marks, failedAt: isFailing ? now : 0, passes: [{ command: 'pnpm test', at: since }] }
}
