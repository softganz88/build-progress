import type { Claim, Step } from '../types'
import { checksNamed, isCheckCommand } from './checks'

const SKIPPED = /out of scope|backlog|deferred|later|known issues|non-goals/i
const STEP_COLUMN = /^(slice|milestone|feature|step|task|work|work item|item|phase|stage)$/i
const STATUS_COLUMN = /^(status|state)$/i

const plain = (text: string) =>
  text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*`]|__/g, '')
    .replace(/\s+/g, ' ')
    .trim()

// "f01-app-shell — App opens on…" reads better without its slug.
const titled = (text: string) =>
  plain(text).replace(/^[a-z]+\d+[\w-]*\s+[—–:]\s+(?=\S)/, '')

/** The checks named in backticks. One that is not known as a check counts where a command is expected: first, or after another. */
const commandsIn = (text: string): string[] => {
  let [isExpected, end] = [true, 0]
  return [...text.matchAll(/`([^`]+)`/g)].flatMap(m => {
    const [quoted, command = ''] = m
    isExpected &&= /^[\s,;&+]*((and|then|run)\b[\s,]*)*$/i.test(text.slice(end, m.index))
    end = m.index + quoted.length
    return isExpected ? checksNamed(command) : isCheckCommand(command) ? command : []
  })
}

/** A step up to the end of its check, and the "blocked: reason" behind that; what a command quotes is not looked at. */
const BLOCKED_LATE = /^((?:`[^`]*`|[^`])*?\bchecks?:(?:`[^`]*`|[^`])*?)(?:\)[\s—–;,.:(-]*(?=blocked\b)|\s+[—–-]+\s*(?=blocked:))(.*)$/i

type Read = { claim: Claim; isProven?: boolean }

export const readStatus = (raw: string): Read => {
  const text = plain(raw).toLowerCase()
  if (/^(✗|✕|❌|⛔|🔴)|\b(blocked|stuck|failed)\b/u.test(text)) return { claim: 'blocked' }
  if (/\b(partial\w*|not (started|done|passing|complete)|unverified|failing)\b/.test(text)) return { claim: 'todo' }
  if (/\b(in[ -]progress|current|wip|doing|active|building|started|now)\b|^(🟡|▶|▸|🔄)/u.test(text)) return { claim: 'current' }
  if (/\b(pass|passed|passing|verified)\b/.test(text)) return { claim: 'done', isProven: true }
  if (/\b(done|complete|completed|shipped|merged|finished)\b|^(✓|✔|✅|x$)/u.test(text)) return { claim: 'done' }
  return { claim: 'todo' }
}

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim())

type Columns = { step: number; status: number; phase: number; check: number; verified: number; note: number }

const columnsOf = (header: string[]): Columns | null => {
  const at = (pattern: RegExp, not = -1) =>
    header.findIndex((cell, i) => i !== not && pattern.test(plain(cell)))
  const status = at(STATUS_COLUMN)
  let step = at(STEP_COLUMN)
  let phase = at(/^(phase|stage)$/i)
  if (step === phase) {
    const other = at(STEP_COLUMN, phase)
    if (other >= 0) step = other
    else phase = -1
  }
  if (step < 0 || status < 0) return null
  return { step, status, phase, check: at(/check|gate/i), verified: at(/verified/i), note: at(/^(note|notes|reason|blocker)$/i) }
}

/** The steps a progress file lists, in the file's own order. */
export const parseProgress = (text: string): { isLog: boolean; steps: Step[] } => {
  const steps: Step[] = []
  const log: Step[] = []
  const counts = new Map<string, number>()
  let phase = ''
  let isFenced = false
  let columns: Columns | null = null
  let previous = ''

  const add = (list: Step[], step: Omit<Step, 'id'>) => {
    if (step.title === '') return
    const base = `${step.phase}/${step.title}`
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    list.push({ ...step, id: seen === 0 ? base : `${base}#${seen}` })
  }

  for (const line of text.split(/\r?\n/)) {
    const before = previous
    previous = line
    if (/^\s*(```|~~~)/.test(line)) {
      isFenced = !isFenced
      continue
    }
    if (isFenced) continue

    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line)
    if (heading) {
      columns = null
      phase = heading[1] === '#' ? '' : plain(heading[2] ?? '')
      continue
    }
    if (SKIPPED.test(phase)) continue

    if (/^\s*\|/.test(line)) {
      if (/^\s*\|?[\s:|-]+$/.test(line)) {
        columns = columnsOf(cells(before))
        continue
      }
      if (!columns) continue
      const row = cells(line)
      const cell = (i: number) => (i < 0 ? '' : (row[i] ?? ''))
      const status = readStatus(cell(columns.status))
      const verified = plain(cell(columns.verified)).toLowerCase()
      const isYes = /^(yes|pass|✓|✅|n\/a|-|—)/.test(verified)
      add(steps, {
        title: titled(cell(columns.step)),
        phase: plain(cell(columns.phase)) || phase,
        claim: status.claim,
        isProven: status.isProven || (status.claim === 'done' && isYes) || undefined,
        isUnproven: (verified !== '' && !isYes) || undefined,
        checks: commandsIn(cell(columns.check).replaceAll('\\|', '|')),
        note: status.claim === 'blocked' ? plain(cell(columns.note)) || undefined : undefined,
      })
      continue
    }
    columns = null

    // Nested boxes are details of their step, not steps.
    const box = /^ ?(?:[-*+]|\d+[.)])\s+\[(.)\]\s+(.+)$/.exec(line)
    if (box) {
      const late = BLOCKED_LATE.exec(box[2] ?? '')
      const body = late?.[1] ?? box[2] ?? ''
      const check = /[—–(;,.\s]*\bchecks?:\s*(.+?)\)?\s*$/i.exec(body)
      const rest = check ? body.slice(0, check.index) : body
      const blocked = /[—–(;,.:\s-]*\bblocked\b[\s:—–(-]*(.*?)\)?\s*$/i.exec(late?.[2] ?? rest)
      const mark = (box[1] ?? ' ').toLowerCase()
      const claim: Claim =
        mark === 'x' || mark === '✓' ? 'done'
        : mark === '!' || blocked ? 'blocked'
        : /[~/>*.]/.test(mark) ? 'current'
        : 'todo'
      const lead = blocked && !late && claim === 'blocked' ? rest.slice(0, blocked.index) : rest
      const reason = blocked && claim === 'blocked' ? plain(blocked[1] ?? '') : ''
      add(steps, {
        title: titled(lead) || reason,
        phase,
        claim,
        checks: check ? commandsIn(check[1] ?? '') : [],
        note: titled(lead) && reason ? reason : undefined,
      })
      continue
    }

    // "p4/01-import | 3fa9c1d | LOW | 1 | PASS": a log of passed gates.
    const gate = /^(p(\d+)|release)\/?([\w.-]*)\s*\|.*\|\s*(PASS|FAIL|BLOCKED)\s*$/.exec(line)
    if (gate) {
      add(log, {
        title: (gate[3] ?? '').replace(/^\d+-/, '').replace(/-/g, ' ').trim() || (gate[1] ?? ''),
        phase: gate[2] ? `Phase ${gate[2]}` : 'Release',
        claim: gate[4] === 'PASS' ? 'done' : 'blocked',
        isProven: gate[4] === 'PASS' || undefined,
        checks: [],
      })
    }
  }

  return steps.length > 0 ? { isLog: false, steps } : { isLog: true, steps: log }
}
