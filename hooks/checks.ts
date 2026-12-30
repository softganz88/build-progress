const RUNNERS = [
  // `npm ci` installs.
  /^(?!(npm|pnpm|bun)(\s+-\S+)*\s+ci\b)(npm|pnpm|yarn|bun)(\s+(-F|-C|-w|--filter|--dir|--prefix|--workspace)\s+\S+|\s+-\S+)*(\s+run)?(\s+-\S+)*\s+(t|test|tests|check|lint|build|typecheck|type-check|verify|e2e|ci)\b/,
  /^(?:(?:npx|bunx|pnpx|pnpm(?:\s+(?:exec|dlx))?|yarn)\s+)?(tsc|vue-tsc|vitest|jest|eslint|svelte-check|mocha|playwright\s+test|biome\s+(check|ci|lint)|prettier\s+.*--check)\b/,
  /^cargo\s+(\+\S+\s+)?(test|check|clippy|build|nextest|fmt\s+.*--check)\b/,
  /^((uv|poetry)\s+run\s+)?(python3?\s+-m\s+)?(pytest|mypy|unittest|pyright|tox|ruff\s+check)\b/,
  /^go\s+(test|build|vet)\b/,
  /^(deno|node|bun)\s+(--)?test\b/,
  /^(make|just|task|ninja)\s+(.*\s)?(test|check|lint|build|all|verify)\b/,
  /^(ctest|cmake\s+--build|(\.\/)?gradlew?\s+.*(test|check|build)|mvn\s+.*(test|verify|package)|dotnet\s+(test|build)|shellcheck)\b/,
  /^claude\s+plugin\s+(test|validate)\b/,
  /^((ba|z)?sh|python3?|node)?\s*[\w./-]*(test|check|verify|gate)[\w-]*\.(sh|py|m?js|ts)\b/,
]

/** The command without what it only quotes: heredoc bodies, and separators inside quotes. */
const bare = (command: string): string =>
  command
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\2(?=\n|$)/g, '$3')
    .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, quoted => quoted.replace(/[;&|<>\n]/g, ' '))

type Check = { run: string; runner: string }

const checkOf = (part: string): Check | null => {
  const run = part.trim().replace(/^((env|time|timeout\s+\S+|xvfb-run(\s+-\S+)*)\s+|\w+=\S*\s+)+/, '')
  const runner = RUNNERS.map(r => r.exec(run)?.[0]).find(Boolean)
  return runner === undefined ? null : { run: run.replace(/\s*\d?>.*$/, ''), runner }
}

/** The tests, builds, lints and type checks that a shell command runs. */
export const checksIn = (command: string): string[] =>
  bare(command).split(/&&|\|\||[;\n|]/).flatMap(part => checkOf(part)?.run ?? [])

export const isCheckCommand = (command: string): boolean => checksIn(command).length > 0

/** Checks of one kind stand in for each other; a script file stands only for itself. */
const kindOf = (runner: string): string =>
  /\.(sh|py|m?js|ts)$/.test(runner) ? runner
  : /^(npm|pnpm|yarn|bun|make|just|task|ninja)\s.*\b(verify|ci|all)$/.test(runner) ? 'all'
  : /lint|clippy|biome|ruff|prettier|fmt|shellcheck/.test(runner) ? 'lint'
  : /tsc|type-?check|mypy|pyright|vet\b|svelte-check|cargo\s.*check/.test(runner) ? 'types'
  : /test|jest|mocha|playwright|e2e|tox|\bt\b/.test(runner) ? 'test'
  : /build/.test(runner) ? 'build'
  : runner

/** What a check is pointed at: files, packages, names. None means all of it. */
const targetsOf = ({ run, runner }: Check): string[] =>
  run.slice(runner.length).split(/\s+/).filter(word => word !== '' && word !== 'run' && !word.startsWith('-'))

/** Whether `passed` shows that `failed` is mended: the same check, or one of its kind that covers it. */
export const covers = (passed: string, failed: string): boolean => {
  const [p, f] = [checkOf(passed), checkOf(failed)]
  if (passed === failed || !p || !f) return passed === failed
  const [kind, targets, wanted] = [kindOf(p.runner), targetsOf(p), targetsOf(f)]
  return (
    (kind === 'all' || kind === kindOf(f.runner)) &&
    (targets.length === 0 || (wanted.length > 0 && wanted.every(target => targets.includes(target))))
  )
}

/**
 * Failures a zero exit can hide (`pnpm test | tail`, `cargo test || true`).
 */
export const looksFailed = (output: string): boolean =>
  /\b[1-9]\d*\s+(tests?\s+)?(failed|failing|failures?|errors?)\b|^\s*(FAIL|FAILED)\b|^error(\[\w+\])?:|test result: FAILED|error TS\d+|ELIFECYCLE|npm ERR!|^not ok\b|^\W*fail [1-9]\d*\s*$|\bexit(ed)?( code| status)?[:= ]+[1-9]\d*\b/m.test(output)

/** How many tests a check's output says failed; 0 when it does not say. */
export const failedTests = (output: string): number => {
  const said =
    /\b(\d+)\s+(?:tests?\s+)?(?:failed|failing)\b/i.exec(output) ?? /^\W*fail\s+(\d+)\s*$/m.exec(output)
  return Number(said?.[1] ?? 0)
}

const looksPassed = (output: string): boolean =>
  /\b0\s+(tests?\s+)?(failed|failing|failures?|errors?)\b|\bfail(ed|ures)?:?\s+0\b|\b[1-9]\d*\s+(tests?\s+)?(passed|passing)\b|test result: ok|^ok\b|^OK\b|\bexit(ed)?( code| status)?[:= ]+0\b/m.test(output)

/** Whether something after the check hides its exit code (`| tail`, `; echo`, `|| true`, `&`). */
const isExitHidden = (command: string): boolean => {
  const shell = bare(command)
  if (/(?<![&>])&(?![&>\d])/.test(shell)) return true
  const parts = shell.split(/(&&|\|\||[;\n|])/)
  const first = parts.findIndex((part, i) => i % 2 === 0 && checkOf(part) !== null)
  return parts.some((by, i) => {
    const then = (parts[i + 1] ?? '').trim()
    if (i < first || i % 2 === 0 || by === '&&' || then === '') return false
    if (by === '||') return !/^(exit|return)\s+[1-9]|^false\b/.test(then)
    return by === '|' ? !/\bpipefail\b/.test(command) : !/\bset\s+-\w*e/.test(command)
  })
}

/** A type check or lint has something to say only when it fails: nothing, through `head` or `tail`, is a pass. */
const isSilentPass = (command: string, output: string): boolean =>
  /^\s*(\(.*no output\))?\s*$/i.test(output) &&
  /^[^|;\n]*\|\s*(head|tail|cat)\b[^|;&\n]*$/.test(command.trim()) &&
  !/>(?!&)/.test(command) &&
  checksIn(command).every(check => /^(types|lint)$/.test(kindOf(checkOf(check)?.runner ?? '')))

export type Verdict = 'passed' | 'failed' | 'unknown'

/** What a check's run shows. Unknown is never a pass: it did not run, has not ended, or its result is hidden. */
export const verdictOf = (command: string, ran: { text?: string; isError?: true; result?: unknown }): Verdict => {
  const output = ran.text ?? ''
  // An error without an exit code is a refused or stopped call, not a failed check.
  if (ran.isError) return /^\s*Exit code \d/.test(output) ? 'failed' : 'unknown'
  // Started in the background, or moved there when it took too long.
  if ((ran.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId !== undefined) return 'unknown'
  if (looksFailed(output)) return 'failed'
  return !isExitHidden(command) || looksPassed(output) || isSilentPass(command, output) ? 'passed' : 'unknown'
}

/** Whether a shell command writes to project files. */
export const writesFiles = (command: string): boolean =>
  /\bsed\s+(-\w+\s+)*-i|\b(git\s+apply|patch\s+-p)\b/.test(bare(command)) ||
  [...bare(command).matchAll(/(?:^|[^\d&>=-])>{1,2}\s*["']?([^\s"'&;|>]+)/g)].some(
    ([, target = '']) => !/^(\/dev|\/tmp|&)|\.(md|log|txt)$/.test(target),
  )
