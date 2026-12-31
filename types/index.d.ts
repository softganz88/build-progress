/** What the source says about a step, before any check is considered. */
export type Claim = 'todo' | 'current' | 'done' | 'blocked'

export type Step = {
  id: string
  title: string
  phase: string
  claim: Claim
  /** The source itself records a passed check ("PASS", "verified: yes"). */
  isProven?: boolean
  /** The source itself says the check is still open ("verified: no"). */
  isUnproven?: boolean
  /** Check commands the step names. */
  checks: string[]
  note?: string
}

/** What this session saw happen to a step. Times are epoch milliseconds. */
export type Mark = {
  startedAt?: number
  /** Its last file change, or check without a known result: it is done only with a check passed after this. */
  openAt?: number
  /** When its source called it done: its clock stops there, whether or not its check has passed. */
  claimedAt?: number
  doneAt?: number
  doing?: string
}

/** A copy of a file, or of all files, kept by a command: what was failing then, when its code was last changed, and what was written since, with when. */
export type Save = { from: string; failing: string[]; failedAt: number; doubt?: Board['doubt']; changedAt?: number; edits: string[]; times?: number[]; isAll?: boolean }

export type Board = {
  tasks: Step[]
  file: { path: string; isLog: boolean; steps: Step[] } | null
  /** The files' times and sizes when last read; a match spares a re-read. */
  stamp: string
  marks: Record<string, Mark>
  /** As a step's `openAt`, for work done while no step was in progress. */
  looseAt: number
  /** The last checks that passed; `isPast` for one on code that has been put back since. */
  passes: { command: string; at: number; isPast?: boolean }[]
  /** Checks still running in the background, by task id, with when they started. */
  running?: Record<string, { command: string; at: number }>
  /** When the code of now was last changed; undefined while it is as the session found it. */
  changedAt?: number
  /** The last commit ("HEAD"), the stash, and copies of files, by path. */
  saves?: Record<string, Save>
  /** The last checks that failed, with when. */
  failed?: { command: string; at: number }[]
  /** The checks that failed and have not passed since. */
  failing: string[]
  /** Checks that may fail again, as code they failed on may be back: a step needs these to pass, with when that was. `isMasked` where one from before the step is listed too. */
  doubt?: { command: string; at: number; isMasked?: boolean }[]
  /** When the last check failed; 0 once none is failing. */
  failedAt: number
  /** Failed checks in a row on the current step. */
  failures: number
  failedTests: number
}

export type Mode = { kind: 'live' } | { kind: 'sample'; since: number }

declare module 'claude-code' {
  interface PluginState {
    'build-progress': {
      board: Shaped<Board>
      mode: Shaped<Mode>
      now: number
      /** Finished phases the person has opened. */
      opened: string[]
    }
  }
}
