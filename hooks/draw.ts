import type { Shown } from './board'

// Drawn as images, which hold no theme key: they follow light and dark by themselves.
const STYLE =
  '<style>:root{--ok:#5f9f8f;--now:#86dbc6;--bad:#ff8a80;--open:#737a77;--track:#363939;--hi:#f1f3f2}' +
  '@media (prefers-color-scheme:light){:root{--ok:#3d8572;--now:#0d7a63;--bad:#c4372c;--open:#7d8582;--track:#d8dcda;--hi:#1a1c1b}}' +
  'svg:not([font-family]){font-family:system-ui,sans-serif}</style>'

const line = (color: string, width: number) =>
  `stroke="var(--${color})" stroke-width="${width}" fill="none" stroke-linecap="round" stroke-linejoin="round"`
const NOW = `<circle cx="10" cy="10" r="6.5" ${line('now', 1.6)}/><circle cx="10" cy="10" r="3" fill="var(--now)"/>`

const ICON: Record<Shown, string> = {
  done: `<path d="M5 10.5l3.4 3.4L15 7" ${line('ok', 1.8)}/>`,
  current: NOW,
  unchecked: `<circle cx="10" cy="10" r="6" ${line('ok', 1.8)}/>`,
  todo: `<circle cx="10" cy="10" r="6" ${line('open', 1.5)}/>`,
  failed: `<path d="M6 6l8 8M14 6l-8 8" ${line('bad', 1.8)}/>`,
  blocked: `<circle cx="10" cy="10" r="6.5" ${line('bad', 1.6)}/><path d="M10 6.8v3.8M10 13v.1" ${line('bad', 1.7)}/>`,
}
const FILL: Record<Shown, string> = {
  done: 'ok',
  current: 'now',
  unchecked: 'now',
  todo: 'track',
  failed: 'bad',
  blocked: 'bad',
}

export const icon = (shown: Shown): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">${STYLE}${ICON[shown]}</svg>`

/** One segment per step, with a wider gap between phases. */
export const track = (phases: Shown[][]): string => {
  const width = 360
  const count = phases.flat().length
  const inner = count - phases.length
  const outer = phases.length - 1
  // The gaps shrink on a long list, so that they never take over half the bar.
  const scale = Math.min(1, width / 2 / Math.max(1, inner * 3 + outer * 10))
  const size = (width - (inner * 3 + outer * 10) * scale) / count
  let x = 0
  let bars = ''
  for (const phase of phases) {
    phase.forEach((shown, i) => {
      bars += `<rect x="${x.toFixed(2)}" width="${size.toFixed(2)}" height="8" rx="${Math.min(2, size / 3).toFixed(2)}" fill="var(--${FILL[shown]})"/>`
      x += size + (i < phase.length - 1 ? 3 : 10) * scale
    })
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 8" preserveAspectRatio="none">${STYLE}${bars}</svg>`
}

/** The count, larger than any Text size. */
export const bigNumber = (n: number): { source: string; width: number } => {
  const width = String(n).length * 23
  return {
    width,
    source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="36" viewBox="0 0 ${width} 36">${STYLE}<text x="0" y="30.5" font-size="40" font-weight="500" letter-spacing="-0.8" fill="var(--hi)" style="font-variant-numeric:tabular-nums">${n}</text></svg>`,
  }
}

/** The same bar in terminal cells: runs of one colour. */
export const cellTrack = (phases: Shown[][], cells: number): { text: string; shown: Shown | null }[] => {
  const steps = phases.flat()
  const gaps = steps.length - 1 + (phases.length - 1)
  const size = Math.floor((cells - gaps) / steps.length)
  if (size < 1) {
    // More steps than cells: one unbroken bar, each cell the step it falls on.
    return Array.from({ length: cells }, (_, i) => ({
      text: '━',
      shown: steps[Math.floor((i * steps.length) / cells)] ?? 'todo',
    }))
  }
  // The first segments take the cells left over, so that the bar fills the row.
  let spare = cells - gaps - size * steps.length
  return phases.flatMap((phase, p) =>
    phase.flatMap((shown, i) => [
      { text: p + i === 0 ? '' : i === 0 ? '  ' : ' ', shown: null },
      { text: '━'.repeat(size + (spare-- > 0 ? 1 : 0)), shown },
    ]),
  )
}
