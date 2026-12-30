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
  /^((ba|z)?sh|python3?|node)?\s*[\w./~${}-]*(test|check|verify|gate)[\w-]*\.(sh|py|m?js|ts)\b/,
  // Only by the exact name: a variant, such as smoke-undo.sh, is often made for one try.
  /^((ba|z)?sh|python3?(\s+-[A-Za-z]+)*|node)?\s*([\w./~${}-]*\/)?(smoke|e2e|accept|acceptance)\.(sh|py|m?js|ts)\b/,
  // In a tests folder a plainer name will do, such as tests/gui/run.sh. One that is given a script only runs that.
  /^((ba|z)?sh|python3?(\s+-[A-Za-z]+)*|node)?\s*([\w./~${}-]*\/)?(tests?|e2e)\/([\w.-]+\/)*((run|smoke|e2e|scenarios?|acceptance|dry[-_]?run)(?![a-z])|[\w-]*(test|check))[\w-]*\.(sh|py|m?js|ts)\b(?!.*\s\S+\.(sh|py|m?js|ts)\b)/,
]

/** The command without what it only quotes: heredoc bodies, and separators inside quotes. */
const bare = (command: string): string =>
  command
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\2(?=\n|$)/g, '$3')
    .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, quoted => quoted.replace(/[;&|<>\n]/g, ' '))

/** A quoted word without spaces is the same word without its quotes: `sh "/a/check.sh"`. */
const unquoted = (text: string): string => text.replace(/(["'])([^\s"']+)\1/g, '$2')

type Check = { run: string; runner: string }

const checkOf = (part: string): Check | null => {
  const run = unquoted(part).trim().replace(/^((env|time|timeout\s+\S+|xvfb-run(\s+-\S+)*)\s+|\w+=\S*\s+)+/, '')
  const runner = RUNNERS.map(r => r.exec(run)?.[0]).find(Boolean)
  return runner === undefined ? null : { run: run.replace(/\s*\d?>.*$/, ''), runner }
}

/** The tests, builds, lints and type checks that a shell command runs. */
export const checksIn = (command: string): string[] =>
  bare(command).split(/&&|\|\||[;\n|]/).flatMap(part => checkOf(part)?.run ?? [])

export const isCheckCommand = (command: string): boolean => checksIn(command).length > 0

/** Checks of one kind stand in for each other, if one tool runs them; a script file stands only for itself. */
const kindOf = (runner: string): string =>
  /\.(sh|py|m?js|ts)$/.test(runner) ? runner
  : /^(npm|pnpm|yarn|bun|make|just|task|ninja)\s.*\b(verify|ci|all)$/.test(runner) ? 'all'
  : /\bfmt\b|prettier/.test(runner) ? 'format'
  : /lint|clippy|biome|ruff|shellcheck/.test(runner) ? 'lint'
  : /tsc|type-?check|mypy|pyright|vet\b|svelte-check|cargo\s.*check/.test(runner) ? 'types'
  : /test|jest|mocha|playwright|e2e|tox|\bt\b/.test(runner) ? 'test'
  : /build/.test(runner) ? 'build'
  : runner

/** Whose checks these are: `npm test` says nothing about `cargo test`. Undefined for make and the like, which run any. */
const toolOf = (runner: string): string | undefined => {
  const [word = ''] = runner.split(/\s/)
  return (
    /^(make|just|task|ninja)$/.test(word) ? undefined
    : /^(cargo|go|deno|shellcheck|claude|ctest|cmake|mvn|dotnet)$|gradlew?$/.test(word) ? word
    : /^(uv|poetry|python3?|pytest|mypy|unittest|pyright|tox|ruff)$/.test(word) ? 'python'
    : 'node'
  )
}

/** What a check is pointed at: files, packages, names. None means all of it. */
const targetsOf = ({ run, runner }: Check): string[] =>
  run
    .slice(runner.length)
    // Lint levels, such as `-D warnings`.
    .replace(/\s-[DWAF]\s+\S+/g, '')
    .split(/\s+/)
    .filter(word => word !== '' && word !== 'run' && !word.startsWith('-'))

const DEPTH: Record<string, number> = { types: 1, lint: 1, build: 2, test: 3 }

/** With cargo and go, all of the tests also build, and a build also checks the types: it shows that those are mended. */
const compiles = (p: Check, f: Check): boolean => {
  const tool = /^(cargo|go)\s(?!.*\bfmt\b)/.exec(p.runner)?.[1]
  const [passed, failed] = [kindOf(p.runner), kindOf(f.runner)]
  return (
    tool !== undefined &&
    f.runner.startsWith(`${tool} `) &&
    /^(build|types)$/.test(failed) &&
    (DEPTH[passed] ?? 0) >= (DEPTH[failed] ?? 0) &&
    !/\s(--(lib|bins?|tests?|examples?|doc|package|exclude|no-run)|-p)\b/.test(p.run)
  )
}

/** `cache::tests::a_name` is a part of `cache`, `test_a.Window` of `test_a`, and `tests/a.py` of `tests`. */
const isPartOf = (target: string, all: string): boolean =>
  target === all || (target.startsWith(all) && (/(::|\/)$/.test(all) || /^(::|[./])/.test(target.slice(all.length))))

/** The format checks that a command mends by writing the files: `cargo fmt` does so for `cargo fmt --check`. */
export const formatsIn = (command: string): string[] =>
  bare(command).split(/&&|\|\||[;\n|]/).flatMap(part => {
    const run = unquoted(part).trim()
    if (/^cargo\s+(\+\S+\s+)?fmt\b(?!.*--check)/.test(run)) return run.replace(/\bfmt\b/, 'fmt --check')
    return /\bprettier\s.*--write\b/.test(run) ? run.replace('--write', '--check') : []
  })

/** Whether `passed` shows that `failed` is mended: the same check, or one of its kind that covers it. */
export const covers = (passed: string, failed: string): boolean => {
  const [p, f] = [checkOf(passed), checkOf(failed)]
  if (passed === failed || !p || !f) return passed === failed
  const [kind, tool, targets, wanted] = [kindOf(p.runner), toolOf(p.runner), targetsOf(p), targetsOf(f)]
  const isAlike = kind === kindOf(f.runner) && (tool === undefined || tool === toolOf(f.runner))
  return (
    (kind === 'all' || isAlike || compiles(p, f)) &&
    (targets.length === 0 || (wanted.length > 0 && wanted.every(target => targets.some(all => isPartOf(target, all)))))
  )
}

/** Fewer passed than there are, or a count in capitals: "13/20 passed", "11 of 13 parts passed", "40 PASS, 1 FAIL". */
const FAILED_PART = /\b(\d+) ?(?:\/|of) ?(?!\1\b)\d+ (?:(?:\w+ )?passed|PASS)\b|\b\d+ PASS\W+[1-9]\d* FAIL\b|\bPASS[ =]\d+\W+FAIL[ =][1-9]|^[1-9]\d* FAILED$/m

/** A count after its word: "failures=2", "passed 460 failed 3". */
const FAILED_LABEL = /\b(?:failed|failures?)[=:][ \t]*([1-9]\d*)|\bpass(?:ed)?[ \t]+\d+\W+fail(?:ed|ures)?[ \t]+([1-9]\d*)/

/** "exit=1", "exit code 1", "exited 1", and "gui exit 1" on a line of its own. */
const FAILED_EXIT = /^(?!then|else|do)[\w-]+ exit [1-9]\d*$|\bexit(ed)?( code| status)?[:=][:= ]*[1-9]\d*\b(?!;[ \t]*\})|\b(exited|exit(ed)? (code|status)) +[1-9]\d*\b/m

/** A plain "exit 1" is as often a line of a script, or a test's name: it counts when the command prints one itself. */
const isExitPrinted = (command: string): boolean => /\bexit +(\$|\{|%)/.test(command)
const PLAIN_EXIT = /(?<!(\|\||&&|[;{(]|\b(then|else|do))[ \t]*)\bexit +[1-9]\d*\b(?!;)/

/**
 * Failures a zero exit can hide (`pnpm test | tail`, `cargo test || true`).
 */
export const looksFailed = (output: string, command = ''): boolean =>
  FAILED_LABEL.test(output) ||
  FAILED_PART.test(output) ||
  FAILED_EXIT.test(output) ||
  (isExitPrinted(command) && PLAIN_EXIT.test(output)) ||
  /(?<!=|\bpass(ed)?[ \t]+)\b[1-9]\d*[ \t]+((tests?|checks?)[ \t]+)?(failed|failing|failures?|errors?)\b(?![ \t]*\[\])|^\s*(FAIL|FAILED)\b|^error(\[\w+\])?:|test result: FAILED|error TS\d+|ELIFECYCLE|npm ERR!|^not ok\b|^\w+: FAIL\b|^[A-Z]+ FAIL(?! 0\b)( [\w-]+)?( \(.*\))?$|^\W*fail [1-9]\d*\s*$|^\s*[1-9]\d* fail$|^\(fail\)/m.test(output)

/** Output without its colour codes, which would stick to the numbers. */
const plain = (text = ''): string => text.replace(/\x1b\[[\d;]*m/g, '')

/** How many tests a check's output says failed; 0 when it does not say. */
export const failedTests = (text: string): number => {
  const output = plain(text)
  const said =
    FAILED_LABEL.exec(output) ?? /\b(\d+)\s+(?:tests?\s+)?(?:failed|failing)\b/i.exec(output) ?? /^\W*fail\s+(\d+)\s*$/m.exec(output)
  return Number(said?.[1] ?? said?.[2] ?? 0)
}

const looksPassed = (output: string): boolean =>
  /\b([1-9]\d*) ?(?:\/|of) ?\1 (?:(?:\w+ )?passed|PASS)\b|\b[1-9]\d* (?:PASS\W+0 FAIL|pass\s+0 fail)\b/.test(output) ||
  /^(?:[\w-]+: )?all (?:tests|checks) passed\b/im.test(output) ||
  /\b0\s+(tests?\s+)?(failed|failing|failures?|errors?)\b|\bfail(ed|ures)?:?\s+0\b|\b[1-9]\d*\s+(tests?\s+)?(passed|passing)\b|test result: ok|^ok\b|^OK\b|^\w+: PASS\b|^\w+ PASS$|^[A-Z]+ PASS [\w-]+$/m.test(output)

/** The command's parts, with the separators between them. */
const partsOf = (command: string): string[] => bare(command).split(/(&&|\|\||[;\n|])/)

/** The exit codes a command prints for its checks itself (`npm test > log; echo "test=$?"`); null for one it does not. */
const printedExits = (command: string, output: string): (number | null)[] => {
  const parts = partsOf(command)
  const echoes = parts.map(part => /([\w-]+)([=: ]+)\$\?/.exec(part))
  return parts.flatMap((part, i) => {
    if (i % 2 === 1 || checkOf(part) === null) return []
    // After a pipe, `$?` is not the check's.
    const echo = /^[;\n]$/.test(parts[i + 1] ?? '') ? echoes[i + 2] : null
    if (!echo) return null
    const said = [...output.matchAll(new RegExp(`(?<![\\w-])${echo[1]}${echo[2]}(\\d+)\\b`, 'g'))].map(([, code]) => Number(code))
    // One label for several commands: the codes come in their order.
    const alike = echoes.flatMap((other, at) => (other?.[0] === echo[0] ? at : []))
    return (said.length === alike.length ? said[alike.indexOf(i + 2)] : (said.find(code => code !== 0) ?? said[0])) ?? null
  })
}

/** Whether the command ends by running its only check again, or more of it, and shows that this last run passed. */
const isLastRunPassed = (command: string, output: string): boolean => {
  const checks = checksIn(command)
  const last = checks.at(-1)
  const isAgain = (check: string) => checkOf(check)?.runner === checkOf(last ?? '')?.runner && covers(last ?? '', check)
  if (checks.length < 2 || !checks.every(isAgain) || isInBackground(command)) return false
  const exits = printedExits(command, output)
  // None of these failed: then the failure in the text is that of something else.
  if (exits.every(code => code === 0)) return false
  const code = exits.at(-1)
  if (typeof code === 'number') return code === 0
  // A title printed between the last two says where the last one's output begins.
  const parts = partsOf(command)
  const [before = 0, at = 0] = parts.flatMap((part, i) => (i % 2 === 0 && checkOf(part) ? i : [])).slice(-2)
  const titles = parts.slice(before, at).flatMap(part => /^\s*echo\s+["']?([^"'$`\\]{3,})/.exec(part)?.[1]?.trim() ?? [])
  const from = Math.max(-1, ...titles.map(title => output.lastIndexOf(title)))
  const results = output
    .slice(Math.max(0, from))
    .split('\n')
    .flatMap(line => (looksFailed(line, command) ? 'failed' : looksPassed(line) ? 'passed' : []))
  return results.length >= (from < 0 ? checks.length : 1) && results.at(-1) === 'passed'
}

/** The words of a command, without its options. */
const wordsOf = (part: string): string[] => unquoted(part).trim().split(/\s+/).filter(word => !word.startsWith('-'))

/** Whether a path is one of the project's own files, and not something built or a copy kept elsewhere. */
const isOwnFile = (path: string): boolean => !isElsewhere(path) && !/(^|\/)(target|dist|build|node_modules)\//.test(path)

/** Whether the command changes files, checks them, and puts them back: its result is then about files that are gone. */
const isPutBack = (command: string, isCounted: (path: string) => boolean): boolean => {
  const parts = partsOf(withTmp(command)).map(part => part.replace(/^[\s({]*((do|then|else)\s+)?/, ''))
  const isCheck = (part: string) => checkOf(part) !== null
  const before = parts.slice(0, parts.findIndex(isCheck))
  const after = parts.slice(parts.findLastIndex(isCheck) + 1)
  const git = (part: string, verbs: string) => new RegExp(`^git\\s+(-C\\s+\\S+\\s+)?(${verbs})\\b`).test(part)
  if (before.some(part => git(part, 'stash(?!\\s+(pop|apply|list|show|drop))')) && after.some(part => git(part, 'stash\\s+(pop|apply)')))
    return true
  const isChanged = before.some(part => git(part, 'checkout(?!\\s+-\\w*b)|restore|revert|apply|show') || /^(cp|mv|patch|python3?|(sed|perl)\s+-\S*i)\b/.test(part))
  const copies = before.filter(part => /^(cp|mv)\s/.test(part)).map(part => (wordsOf(part).at(-1) ?? '').replace(/\/$/, ''))
  return (
    isChanged &&
    after.some(
      part =>
        git(part, 'checkout|restore|apply\\s+(-R|--reverse)') ||
        (/^(cp|mv)\s/.test(part) &&
          isCounted(wordsOf(part).at(-1) ?? '') &&
          wordsOf(part)
            .slice(1, -1)
            .some(from => /\b(bak|orig|good|keep|saved?|backup)\b/i.test(from) || copies.some(to => from === to || from.startsWith(`${to}/`)))),
    )
  )
}

const isInBackground = (command: string): boolean => /(?<![&>])&(?![&>\d])/.test(bare(command))

/** Whether something after the check hides its exit code (`| tail`, `; echo`, `|| true`, `&`). */
const isExitHidden = (command: string): boolean => {
  if (isInBackground(command)) return true
  const parts = partsOf(command)
  const first = parts.findIndex((part, i) => i % 2 === 0 && checkOf(part) !== null)
  return parts.some((by, i) => {
    const then = (parts[i + 1] ?? '').trim()
    if (i < first || i % 2 === 0 || by === '&&' || then === '') return false
    if (by === '||') return !/^(exit|return)\s+[1-9]|^false\b/.test(then)
    return by === '|' ? !/\bpipefail\b/.test(command) : !/\bset\s+-\w*e/.test(command)
  })
}

/** Whether an error at the end is more likely that of a command which only looks around or tidies up. */
const endsHarmlessly = (command: string): boolean =>
  /^(ls|e?grep|rg|cat|cmp|diff|find|git|kill|pkill|pgrep|rm|test|\[)\s/.test(
    partsOf(command).filter(part => part.trim() !== '').at(-1)?.trim() ?? '',
  )

/** A type check or lint has something to say only when it fails: nothing, through `head` or `tail`, is a pass. */
const isSilentPass = (command: string, output: string): boolean =>
  /^\s*(\(.*no output\))?\s*$/i.test(output) &&
  /^[^|;\n]*\|\s*(head|tail|cat)\b[^|;&\n]*$/.test(command.trim()) &&
  !/>(?!&)/.test(command) &&
  checksIn(command).every(check => /^(types|lint|format)$/.test(kindOf(checkOf(check)?.runner ?? '')))

/** Cargo ends a build, a type check or a lint with "Finished" only when it succeeded: one for each. */
const isFinished = (command: string, output: string): boolean => {
  const checks = checksIn(command)
  return (
    checks.length > 0 &&
    checks.every(check => /^cargo\s(?!.*\bfmt\b)/.test(check) && kindOf(checkOf(check)?.runner ?? '') !== 'test') &&
    (output.match(/^\s*Finished `/gm)?.length ?? 0) >= checks.length
  )
}

export type Verdict = 'passed' | 'failed' | 'unknown'

/** What a check's run shows. Unknown is never a pass: it did not run, has not ended, or its result is hidden. */
export const verdictOf = (command: string, ran: { text?: string; isError?: true; result?: unknown }): Verdict => {
  const output = plain(ran.text)
  // An error without an exit code is a refused or stopped call, not a failed check.
  if (ran.isError && !/^\s*Exit code \d/.test(output)) return 'unknown'
  if (/\bnothing (was checked|to compare against)\b/.test(output)) return 'unknown'
  // Started in the background, or moved there when it took too long.
  if ((ran.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId !== undefined) return 'unknown'
  const isHidden = isExitHidden(command)
  if (ran.isError && !(isHidden && endsHarmlessly(command))) return 'failed'
  const exits = printedExits(command, output)
  const isFailed = looksFailed(output, command) || exits.some(code => code !== null && code !== 0)
  // A failure can also come from a test's own file, spoiled on purpose; copying one elsewhere takes no pass away.
  if (isPutBack(command, isFailed ? () => true : isOwnFile)) return 'unknown'
  const isMended = isFailed && isLastRunPassed(command, output)
  if (isFailed && !isMended) return 'failed'
  // That a dry run ended is not enough: it has to say that it passed.
  if (checksIn(command).some(run => /\bdry[-_]?run[\w-]*\.\w+/.test(run)) && !looksPassed(output)) return 'unknown'
  const isPassed =
    !isHidden ||
    isMended ||
    looksPassed(output) ||
    isSilentPass(command, output) ||
    isFinished(command, output) ||
    (exits.length > 0 && exits.every(code => code === 0))
  return isPassed ? 'passed' : 'unknown'
}

/** What a finished background command shows, from its exit code (null: it was stopped) and output. */
export const verdictOfEnded = (command: string, code: number | null, output: string): Verdict =>
  code === null ? 'unknown'
  : code === 0 ? verdictOf(command, { text: output })
  : verdictOf(command, { text: `Exit code ${code}\n${output}`, isError: true })

/** Which background command a task notification says has ended, and how; null when it is about none. */
export const endOf = (text: string): { id: string; file: string; code: number | null } | null => {
  const [id, file] = ['task-id', 'output-file'].map(tag => new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(text)?.[1])
  const code = /<summary>.*\bexit code (\d+)\)?<\/summary>/s.exec(text)?.[1]
  return id && file ? { id, file, code: code === undefined ? null : Number(code) } : null
}

const isNotes = (path: string): boolean => /\.(md|log|txt)$/.test(path)

/** Whether a part of a command is a `sed -i` on more than notes. */
const isSedEdit = (part: string): boolean => {
  if (!/\bsed\s+(-\w+\s+)*-i/.test(part)) return false
  const words = (part.match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? []).map(unquoted).filter(word => !word.startsWith('-'))
  // `sed`, its script, then the files.
  const files = words.slice(2)
  return files.length === 0 || !files.every(isNotes)
}

/** The command with its own variables for scratch folders filled in: `S=/tmp/x; echo 1 > $S/a`. */
const withTmp = (command: string): string =>
  [...command.matchAll(/(?:^|[\s;&(])(\w+)=["']?(\/tmp\/[^\s"';&]*)/g)].reduce(
    (text, [, name = '', path = '']) => text.replace(new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, 'g'), () => path),
    command,
  )

/** Whether a file is no code of the project: notes, or a file in a scratch folder. */
export const isElsewhere = (path: string, root = ''): boolean =>
  isNotes(path) || /^\/dev\b/.test(path) || (/^\/tmp\b/.test(path) && (root === '' || !path.startsWith(`${root}/`)))

type Script = { text: string; args?: string; before?: string }

/** The Python scripts written out in a command: fed to Python, saved as a .py file, or given with -c. */
const scriptsIn = (command: string): Script[] => [
  ...[...command.matchAll(/([^\n]*)<<-?[ \t]*(['"]?)(\w+)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3(?=\n|$)/g)].flatMap(
    ([, start = '', , , end = '', text = ''], i, all) =>
      /\bpython[\d.]*\b|\.py\b/.test(start + end)
        ? { text, args: start.replace(/.*\bpython[\d.]*/, ''), before: command.slice(0, all[i]?.index) + start }
        : [],
  ),
  ...[...command.matchAll(/\bpython[\d.]*[ \t]+(?:-\w+[ \t]+)*?-\w*c[ \t]*("(?:\\.|[^"\\])*"|'[^']*')([^\n|;&]*)/g)].map(
    ({ index, 1: quoted = '', 2: args = '' }) => ({
      text: quoted.slice(1, -1).replace(/\\(["\\$`])/g, '$1'),
      args,
      before: command.slice(0, index),
    }),
  ),
]

/** What a script opens for writing, writes, copies or renames; the file is in the first or second group, where it is known. */
const PY_WRITES =
  /\bopen\(((?:[^()\n]|\([^()\n]*\))*?),\s*(?:mode\s*=\s*)?['"][rbt]*[wax+][bt+]*['"]|([\w.]+|\([^()\n]*\)|\bPath\([^()\n]*\))\.(?:write_(?:text|bytes)\(|open\(\s*['"][rbt]*[wax+][bt+]*['"])|\b(?:shutil\.(?:copy\w*|move)|os\.(?:rename|replace))\(/g

/**
 * Whether a Python script writes to project files. Where the file it writes is not plain to see,
 * it may be any path that the script or its arguments name; with none, it counts as the project's.
 */
export const scriptWrites = ({ text, args = '', before = '' }: Script, root = ''): boolean => {
  const targets = [...text.matchAll(PY_WRITES)].map(([, opened, written]) => (opened ?? written ?? '').trim())
  if (targets.length === 0) return false

  const literalOf = (value: string) => /^(?:(?:pathlib\.)?Path\()?[rf]?(['"])([^'"\n]*)\1\)?$/.exec(value.trim())?.[2]
  const valuesOf = (target: string): (string | undefined)[] => {
    if (!/^\w+$/.test(target)) return [literalOf(target)]
    // A name counts only when it is given nothing but plain paths.
    if (new RegExp(`\\b(for|def|lambda|as)\\b[^\\n:]*\\b${target}\\b|\\b${target}\\s*,[^\\n=]*=[^=]`).test(text)) return [undefined]
    const given = [...text.matchAll(new RegExp(`(?<![\\w.])${target}\\s*=(?!=)\\s*([^\\n;]*)`, 'g'))]
    return given.length === 0 ? [undefined] : given.map(([, value = '']) => literalOf(value))
  }
  const known = targets.flatMap(valuesOf)
  const isPath = (word: string) => /\/|\.\w{1,5}$/.test(word) && !/[<>()=;,|]/.test(word)
  const named = () => [
    // One that is joined to something before it is only the end of a path.
    ...[...text.matchAll(/(?<![\w'"]|\+\s*)[rbfu]{0,2}(['"])([^'"\s\\{][^'"\s\\]*)\1/g)].map(([, , word = '']) => word).filter(isPath),
    ...args.replace(/["']/g, '').split(/\s+/).filter(word => isPath(word) || word.includes('$')),
  ]
  const paths = known.every(path => path !== undefined) ? known : named()

  const folder = [...before.matchAll(/(?:^|[\s;&(])cd\s+["']?([^\s"';&|]+)/g)].at(-1)?.[1] ?? ''
  return paths.length === 0 || !paths.every(path => isElsewhere(/^[/~$]/.test(path) ? path : `${folder}/${path}`, root))
}

/** Whether a shell command writes to project files. */
export const writesFiles = (command: string, root = ''): boolean =>
  /\b(git\s+apply|patch\s+-p)\b/.test(bare(command)) ||
  bare(command).split(/&&|\|\||[;\n|]/).some(isSedEdit) ||
  [...withTmp(bare(command)).matchAll(/(?:^|[^\d&>=-])>{1,2}\s*["']?([^\s"'&;|>]+)/g)].some(
    ([, target = '']) => !isElsewhere(target, root),
  ) ||
  scriptsIn(withTmp(command)).some(script => scriptWrites(script, root))
