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

/** The command without its comments and what it only quotes: heredoc bodies, and separators inside quotes. */
const bare = (command: string): string =>
  command
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\2(?=\n|$)/g, '$3')
    // A "#" may stand in quotes inside `"$(…)"`: no comment then.
    .replace(/"(?:\\.|[^"\\])*"|\$'(?:\\.|[^'\\])*'|'[^']*'|(?<![^\s;&|()])#(?![^\n]*[)`][^\n]*")[^\n]*/g, text => (text.startsWith('#') ? '' : text.replace(/[;&|<>\n]/g, ' ')))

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

const COMMAND = /^(!\s+)?(\w+=\S*\s+)*(\[\s|\.{1,2}\/\S|[~a-z/][\w./~-]*\s+\S)/
/** What only prepares a check. */
const SETS_UP = /^((cd|export|set|echo|mkdir|sleep|true|touch|cp|mv|rm)\b[^|]*|\w+=\S*)$/

/** The checks in a command that a plan names: itself if it runs a known one, and each other command in it, such as `node -e "…"`. */
export const checksNamed = (command: string): string[] => [
  ...(isCheckCommand(command) ? [command] : []),
  ...bare(command)
    .split(/&&|[;\n]/)
    .map(part => part.trim())
    .filter(part => COMMAND.test(part) && !SETS_UP.test(part) && !isCheckCommand(part)),
]

/** The name of a check that is one only because a step names it: a script's, so it stands only for itself. */
const nameOf = (check: string): string => `named/${check.replace(/[\W_]/g, c => `_${c.charCodeAt(0)}_`)}_check_.sh`

/** The check that such a name in a command stands for. */
const namedIn = (part: string): string | undefined =>
  /\bnamed\/(\w+)_check_\.sh/.exec(part)?.[1]?.replace(/_(\d+)_/g, (_, code) => String.fromCharCode(Number(code)))

/** The command with such checks under their names, where it runs one as it is written in the plan. */
export const withNamed = (command: string, checks: string[]): string => {
  const own = checks.filter(check => !isCheckCommand(check)).sort((a, b) => b.length - a.length)
  const text = bare(command)
  const named = own.reduce((all, check) => {
    const words = check.split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
    const run = new RegExp(`((?:^|[;&|\\n({])\\s*(?:(?:env|time|timeout\\s+\\S+|\\w+=\\S*)\\s+)*)${words}(?=\\s*(?:$|[;&|\\n)]|\\d?>))`, 'g')
    return all.replace(run, (_, lead: string) => lead + nameOf(check))
  }, text)
  return named === text ? command : named
}

/** Whether a check looks at this file: it names the file, its folder or all files like it. "." is only a search's, as in `grep -r … .`. */
export const isAbout = (check: string, path: string): boolean =>
  (!isCheckCommand(check) && /\s\.\/?(?=\s|$)/.test(check)) ||
  (check.match(/[\w./*~-]+/g) ?? [])
    .map(word => word.replace(/^(\.{1,2}\/)+|\/$/g, ''))
    .some(word => {
      const [start = '', end] = [word.split('*')[0], word.split('*').at(-1)]
      if (word.includes('*')) return /[^*]/.test(word) && path.startsWith(start) && path.endsWith(end ?? '')
      return `/${path}`.endsWith(`/${word}`) || (word !== '' && path.startsWith(`${word}/`)) || (/^[/~]/.test(word) && word.endsWith(`/${path}`))
    })

const SCRIPT = /\.(sh|py|m?js|ts)$/

/** Checks of one kind stand in for each other, if one tool runs them; a script file stands only for itself. */
const kindOf = (runner: string): string =>
  SCRIPT.test(runner) ? runner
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

/** The title that `echo "== after"` prints. */
const titleOf = (part = ''): string | undefined => /^\s*echo\s+(?:-\S+\s+)*["']?([^"'$`\\]{3,})/.exec(part)?.[1]?.trim()

/** The lines around the one that is this title; null when there is none, or more than one. */
const splitAt = (output: string, title: string | undefined): [string, string] | null => {
  const lines = output.split('\n')
  const at = lines.flatMap((line, i) => (line.trim() === title ? i : []))
  return at.length === 1 ? [lines.slice(0, at[0]).join('\n'), lines.slice((at[0] ?? 0) + 1).join('\n')] : null
}

/** Commands that only look around or tidy up: how they end says nothing about a check. */
const LOOKS = /^(ls|e?grep|rg|cat|cmp|diff|find|git|kill|pkill|pgrep|rm|test|\[)\s/
const IS_PLAIN = /^((cd|cp|mv|mkdir|export|echo|printf|head|tail|sort|uniq|wc|cut|tr|awk|sleep|wait|true|set|sed\s+-n)\b|\w+=)/

/** The output without what is clearly another command's: the exit code of a `grep`, or a file shown under another title. */
const ownOutput = (command: string, output: string): string => {
  const parts = partsOf(command).map(part => part.trim())
  const isCheck = (part: string) => checkOf(part) !== null
  const labels = parts.map(part => /[\w-]+[=: ]+(?=\$\?)/.exec(part)?.[0])
  const text = [...new Set(labels)].reduce<string>((all, label) => {
    if (label === undefined) return all
    const by = labels.flatMap((other, i) => (other === label ? (parts[i - 2] ?? '') : []))
    const codes = new RegExp(`(?<![\\w-])${label}\\d+\\b`, 'g')
    if (all.match(codes)?.length !== by.length) return all
    let n = 0
    return all.replace(codes, code => (LOOKS.test(`${by[n++]} `) && !/\bpipefail\b/.test(command) ? '' : code))
  }, output)

  const [first, last] = [parts.findIndex(isCheck), parts.findLastIndex(isCheck)]
  const run = (part: string, i: number) => i % 2 === 0 && part !== ''
  const [before, after] = [parts.slice(0, first).filter(run), parts.slice(last + 1).filter((part, i) => run(part, i + 1))]
  // `grep … || echo "FAIL: …"` is a check of its own.
  const isOther = (part: string) => LOOKS.test(`${part} `) || (IS_PLAIN.test(part) && !/fail|error|not ok|✗|✕/i.test(part))
  if (![...before, ...after].every(isOther)) return text
  const from = splitAt(text, titleOf(before.filter(part => !/^(cd|export)\b|^\w+=/.test(part)).at(-1)))
  if (!from) return text
  return splitAt(from[1], after.map(titleOf).find(Boolean))?.[0] ?? from[1]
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
  const titled = splitAt(output, parts.slice(before, at).map(titleOf).findLast(Boolean))
  const results = (titled?.[1] ?? output)
    .split('\n')
    .flatMap(line => (looksFailed(line, command) ? 'failed' : looksPassed(line) ? 'passed' : []))
  return results.length >= (titled ? 1 : checks.length) && results.at(-1) === 'passed'
}

/** The words of a command, without its options. */
const wordsOf = (part: string): string[] =>
  unquoted(part)
    // Without a comment, where its output goes, and the bracket it stands in.
    .replace(/\s#[^]*$|\s[\d&]?(>{1,2}|<)&?\s*[^\s)]+/g, '')
    .replace(/\)+\s*$/, '')
    .trim()
    .split(/\s+/)
    .filter(word => !word.startsWith('-'))
    .map(word => word.replace(/^\.\/(?=.)/, ''))

/** A written file whose name is not plain to see. */
const UNNAMED = ''

/** The whole path of a file named in a folder; as it is written where that is not plain to see. */
const inFolder = (path: string, folder: string, root: string): string => {
  const home = /^\/(home|Users)\/[^/]+/.exec(root)?.[0]
  const named = home === undefined ? path : path.replace(/^~(?=\/|$)/, home)
  if (named === '' || /^[~$]/.test(named) || !(named.startsWith('/') || folder.startsWith('/'))) return named.replace(/(?<=.)\/$/, '')
  const names: string[] = []
  for (const name of (named.startsWith('/') ? named : `${folder}/${named}`).split('/')) {
    if (name === '..') names.pop()
    else if (name !== '' && name !== '.') names.push(name)
  }
  return `/${names.join('/')}`
}

/** The folder that each part of a command runs in; "$" where that is not plain to see. */
const foldersOf = (command: string, cwd: string, root: string): string[] => {
  let folder = cwd
  const outer: string[] = []
  return shellParts(command).map(part => {
    const code = part.replace(/"[^"]*"|'[^']*'/g, '')
    for (const _ of code.matchAll(/\(/g)) outer.push(folder)
    const here = folder
    const to = /^[\s({]*cd\s+([^\s)]+)/.exec(unquoted(part))?.[1]
    if (to !== undefined) folder = to === '-' || to.includes('$') ? '$' : inFolder(to, folder, root)
    // What a bracket holds does not move the shell.
    for (const _ of code.matchAll(/\)/g)) folder = outer.pop() ?? folder
    return here
  })
}

const STASH = 'stash(?!\\s+(pop|apply|list|show|drop))'
const STASH_NEW = `${STASH}.*\\s(-\\w*[ua]\\w*|--include-untracked|--all)`
const POP = 'stash\\s+(pop|apply)'
const isGit = (part: string, verbs: string): boolean => new RegExp(`^git\\s+(-C\\s+\\S+\\s+)?(${verbs})\\b`).test(part)
const isCopy = (part: string): boolean => /^(cp|mv)\s/.test(part)
const isDelete = (part: string): boolean => /^(git\s+)?rm\s(?!.*--cached\b)/.test(part)

/** The name of a copy kept for later. */
const BACKUP = /\b(bak|orig|good|keep|saved?|backup)\b/i

/** The command's parts with its scratch folders filled in, as its own lines name them, not a script in it. */
const shellParts = (command: string): string[] => partsOf(withTmp(bare(command)))

/** The command's parts, each without the bracket or keyword it stands behind. */
const stepsOf = (command: string): string[] =>
  shellParts(command).map(part => part.replace(/^[\s({]*((do|then|else)\s+)?/, ''))

/** Whether a path is one of the project's own files, and not something built or a copy kept elsewhere. */
const BUILT = /(^|\/)(target|dist|build|node_modules)(\/|$)/
const isOwnFile = (path: string): boolean => !isElsewhere(path) && !BUILT.test(path)

/** Whether the command changes files, checks them, and puts them back: its result is then about files that are gone. */
const isPutBack = (command: string, isCounted: (path: string) => boolean): boolean => {
  const parts = stepsOf(command)
  const isCheck = (part: string) => checkOf(part) !== null
  const before = parts.slice(0, parts.findIndex(isCheck))
  const after = parts.slice(parts.findLastIndex(isCheck) + 1)
  if (before.some(part => isGit(part, STASH)) && after.some(part => isGit(part, POP))) return true
  const isChanged = before.some(part => isGit(part, 'checkout(?!\\s+-\\w*b)|restore|revert|apply|show') || /^(cp|mv|patch|python3?|(sed|perl)\s+-\S*i)\b/.test(part))
  const copies = before.filter(isCopy).map(part => (wordsOf(part).at(-1) ?? '').replace(/\/$/, ''))
  return (
    isChanged &&
    after.some(
      part =>
        isGit(part, 'checkout|restore|apply\\s+(-R|--reverse)') ||
        (isCopy(part) &&
          isCounted(wordsOf(part).at(-1) ?? '') &&
          wordsOf(part)
            .slice(1, -1)
            .some(from => BACKUP.test(from) || copies.some(to => from === to || from.startsWith(`${to}/`)))),
    )
  )
}

/**
 * A file copied, or all files, "*", to or from the last commit ("HEAD") or "stash".
 * `isKept` is a copy for later, `isAll` one that takes the new files too; `gone` is what is no longer there after it. A file that `isDeleted` has no `from`.
 */
export type Move = { from: string; to: string; isKept?: boolean; isAll?: boolean; isDeleted?: boolean; gone?: string }

const movesOf = (part: string, folder: string, root: string): Move[] => {
  const whole = (path: string) => inFolder(path, folder, root)
  if (isGit(part, 'commit')) return [{ from: '*', to: 'HEAD', isKept: true }]
  if (isGit(part, STASH)) return [{ from: '*', to: 'stash', isKept: true, ...(isGit(part, STASH_NEW) && { isAll: true }), gone: 'stash' }]
  if (isGit(part, POP)) return [{ from: 'stash', to: 'stash' }]
  if (isGit(part, 'reset') && !/\s--hard\b/.test(part)) return []
  if (isGit(part, 'reset') && /^(reset|HEAD)$/.test(wordsOf(part).at(-1) ?? '')) return [{ from: 'HEAD', to: '*' }]
  // Any file may be another one after these; not where a new branch begins here.
  if (/\sswitch\s+(-c|--create)\s+\S+\s*$/.test(part)) return []
  if (isGit(part, 'switch|reset|merge(?!-)|pull|rebase|cherry-pick|revert')) return [{ from: UNNAMED, to: UNNAMED }]
  if (isGit(part, 'checkout|restore')) {
    // `-p` asks about each change, so it may put back none.
    if (/\s-\w*b\b|\s--staged\b|\s(-p|--patch)\b/.test(part)) return []
    // Without `--`, a name may be that of a branch or a commit.
    const [head = '', files] = unquoted(part).split(/\s--\s/)
    const words = files === undefined ? wordsOf(head).filter(word => !/^(git|checkout|restore|HEAD)$/.test(word)) : wordsOf(files)
    const isFromHead =
      !/\s(-s|--source)\b/.test(part) &&
      (files === undefined ? isGit(part, 'restore') || words.every(word => /(\.\w+|\/|^\.)$/.test(word)) : /^(checkout|restore|HEAD)$/.test(wordsOf(head).at(-1) ?? ''))
    return isFromHead ? words.map(word => ({ from: 'HEAD', to: word === '.' && (folder === root || !folder.startsWith('/')) ? '*' : whole(word) })) : [{ from: UNNAMED, to: UNNAMED }]
  }
  if (isDelete(part)) {
    const isOwn = (path: string) => path !== '*' && !path.startsWith('$') && !isElsewhere(path, root) && !BACKUP.test(path) && !BUILT.test(path)
    return wordsOf(part.replace(/^git\s+/, '')).slice(1).map(whole).filter(isOwn).map(to => ({ from: UNNAMED, to, isDeleted: true }))
  }
  if (!isCopy(part)) return []
  const files = wordsOf(part).slice(1)
  const target = files.pop() ?? ''
  const isFolder = files.length > 1 || /(^|\/)\.{0,2}$/.test(target)
  return files.map(from => {
    // `cp a.ts $S`: a name without an ending is a folder's. `cp -r src/. $S` copies what is in it.
    const isInside = !from.endsWith('/.') && (isFolder || (/\.\w+$/.test(from) && !/\.[\w-]+$/.test(target)))
    const to = isInside ? `${target.replace(/\/$/, '')}/${from.replace(/\/$/, '').split('/').pop()}` : target
    return {
      from: whole(from.replace(/\/\.$/, '')),
      to: whole(to),
      isKept: isElsewhere(whole(to), root) || BACKUP.test(to) || BUILT.test(to),
      gone: part.startsWith('mv') ? whole(from) : undefined,
    }
  })
}

export const isSame = (path: string, file: string): boolean =>
  path !== '' && (path === file || path.endsWith(`/${file}`) || file.endsWith(`/${path}`))

/** Whether what was written is this file, or was in this folder before; "*" is all files that git had. */
export const isFile = (written: string, file: string): boolean =>
  isSame(written.replace(/^(new|made|maybe):/, ''), file) ||
  (file === '*' ? !/^(stash$|(new|made):)/.test(written) : file.startsWith('/') && written.startsWith(`${file}/`))

/** What each part of a command copies, puts back or deletes. */
const movesBy = (command: string, root: string, cwd: string): Move[][] => {
  const parts = stepsOf(command)
  // Git in a scratch folder, or in one that is not plain to see, is about another project.
  const isThere = (folder = '') => folder.includes('$') || isElsewhere(`${folder}/`, root)
  const folders = foldersOf(command, cwd, root)
  return parts.map((part, i) => {
    const other = /^git\s+-C\s+(\S+)/.exec(unquoted(part))?.[1]
    const folder = other === undefined ? (folders[i] ?? '') : inFolder(other, folders[i] ?? '', root)
    if (part.startsWith('git') && isThere(folder)) return []
    // A file that is written again later is not gone.
    const isAgain = (path: string) => parts.slice(i + 1).some(later => later.split('>').slice(1).some(to => to.includes(path.split('/').pop() ?? '')))
    return movesOf(part, folder, root).filter(move => !move.isDeleted || !isAgain(move.to))
  })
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
  LOOKS.test(
    partsOf(command).filter(part => part.trim() !== '').at(-1)?.trim() ?? '',
  )

/** A type check or lint has something to say only when it fails: nothing, through `head` or `tail`, is a pass. */
const isSilentPass = (command: string, output: string): boolean =>
  /^\s*(\(.*no output\))?\s*$/i.test(output) &&
  /^[^|;\n]*\|\s*(head|tail|cat)\b[^|;&\n]*$/.test(command.trim()) &&
  !/>(?!&)/.test(command) &&
  checksIn(command).every(check => /^(types|lint|format)$/.test(kindOf(checkOf(check)?.runner ?? '')))

const isBuild = (check: string): boolean => /^cargo\s(?!.*\bfmt\b)/.test(check) && kindOf(checkOf(check)?.runner ?? '') !== 'test'

/** Cargo ends a build, a type check or a lint with "Finished" only when it succeeded: one for each. */
const isFinished = (command: string, output: string): boolean => {
  const checks = checksIn(command)
  return (
    checks.length > 0 &&
    checks.every(isBuild) &&
    (output.match(/^\s*Finished `/gm)?.length ?? 0) >= checks.length
  )
}

export type Verdict = 'passed' | 'failed' | 'unknown'

type Ran = { text?: string; isError?: true; result?: unknown }

const hasEnded = (ran: Ran): boolean =>
  // An error without an exit code is a refused or stopped call, not a failed check.
  !(ran.isError && !/^\s*Exit code \d/.test(plain(ran.text))) &&
  !/\bnothing (was checked|to compare against)\b/.test(ran.text ?? '') &&
  // Started in the background, or moved there when it took too long.
  (ran.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId === undefined

/** What a check's run shows. Unknown is never a pass: it did not run, has not ended, or its result is hidden. */
export const verdictOf = (command: string, ran: Ran, mayBeBack = true): Verdict => {
  const output = plain(ran.text)
  if (!hasEnded(ran)) return 'unknown'
  const isHidden = isExitHidden(command)
  if (ran.isError && !(isHidden && endsHarmlessly(command))) return 'failed'
  const exits = printedExits(command, output)
  const own = ownOutput(command, output)
  const isFailed = looksFailed(own, command) || exits.some(code => code !== null && code !== 0)
  // A failure can also come from a test's own file, spoiled on purpose; copying one elsewhere takes no pass away.
  if (mayBeBack && isPutBack(command, isFailed ? () => true : isOwnFile)) return 'unknown'
  const isMended = isFailed && isLastRunPassed(command, output)
  if (isFailed && !isMended) return 'failed'
  // That a dry run ended is not enough: it has to say that it passed.
  if (checksIn(command).some(run => /\bdry[-_]?run[\w-]*\.\w+/.test(run)) && !looksPassed(own)) return 'unknown'
  const isPassed =
    !isHidden ||
    isMended ||
    looksPassed(own) ||
    isSilentPass(command, output) ||
    isFinished(command, own) ||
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

export const isNotes = (path: string): boolean => /\.(md|log|txt)$/.test(path)

/** The files that a part of a command changes with `sed -i`. */
const sedFiles = (part: string): string[] => {
  if (!/\bsed\s+(-\w+\s+)*-i/.test(part)) return []
  const words = (part.match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? []).map(unquoted).filter(word => !word.startsWith('-'))
  // `sed`, its script, then the files.
  const files = words.slice(words.indexOf('sed') + 2, words.findIndex(word => word.startsWith('#')) >>> 0)
  return files.length === 0 ? [UNNAMED] : files
}

/** The command with its own variables for scratch folders filled in: `S=/tmp/x; echo 1 > $S/a`. */
const withTmp = (command: string): string =>
  [...command.matchAll(/(?:^|[\s;&(])(\w+)=["']?(\/tmp\/[^\s"';&]*)/g)].reduce(
    (text, [, name = '', path = '']) => text.replace(new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, 'g'), () => path),
    command,
  )

const isOutside = (path: string, root = ''): boolean =>
  /^\/dev\b/.test(path) || (/^\/tmp\b/.test(path) && (root === '' || !path.startsWith(`${root}/`)))

/** Whether a file is no code of the project: notes, or a file in a scratch folder. */
export const isElsewhere = (path: string, root = ''): boolean => isNotes(path) || isOutside(path, root)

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
const scriptFiles = ({ text, args = '', before = '' }: Script, root = '', cwd = '', isLeftOut = isElsewhere): string[] => {
  const targets = [...text.matchAll(PY_WRITES)].map(([, opened, written]) => (opened ?? written ?? '').trim())
  if (targets.length === 0) return []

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
  const paths = known.some(path => path === undefined) ? named() : known.flatMap(path => path ?? [])

  const folder = [...before.matchAll(/(?:^|[\s;&(])cd\s+["']?([^\s"';&|]+)/g)].at(-1)?.[1] ?? ''
  if (paths.length === 0) return [UNNAMED]
  const own = paths.filter(path => !isLeftOut(/^[/~$]/.test(path) ? path : `${folder}/${path}`, root))
  return own.map(path => inFolder(path, foldersOf(`${before}; `, cwd, root).at(-1) ?? '', root))
}

export const scriptWrites = (script: Script, root = ''): boolean => scriptFiles(script, root).length > 0

/** The files that each part of a command writes, as far as it names them; "new:" is before one that may be new. */
const writesBy = (command: string, root: string, cwd: string, isLeftOut = isElsewhere): string[][] => {
  const [parts, folders] = [shellParts(command), foldersOf(command, cwd, root)]
  const scripts = scriptsIn(withTmp(command)).map(script => ({
    at: Math.min(partsOf(script.before ?? '').length, parts.length) - 1,
    files: scriptFiles(script, root, cwd, isLeftOut),
  }))
  return parts.map((part, i) => {
    const whole = (path: string) => inFolder(path, folders[i] ?? '', root)
    const targets = [...part.matchAll(/(?:^|[^\d&>=-])(>{1,2})\s*["']?([^\s"'&;|>]+)/g)].filter(([, , target = '']) => !isLeftOut(target, root))
    return [
      ...(/\b(git\s+apply\b(?!\s+--(stat|numstat|summary|check)\b)|patch\s+-p)/.test(part) ? [UNNAMED] : []),
      ...sedFiles(part).filter(file => !isNotes(file) || !isLeftOut(file, root)).map(whole),
      ...targets.map(([, arrow, target = '']) => (arrow === '>' ? 'new:' : '') + whole(target)),
      ...scripts.filter(({ at }) => at === i).flatMap(({ files }) => files),
    ]
  })
}

/** The project files that a shell command writes. */
export const filesWritten = (command: string, root = '', cwd = root, isLeftOut = isElsewhere): string[] => writesBy(command, root, cwd, isLeftOut).flat()

/** The notes among the files that a shell command writes. */
export const notesWritten = (command: string, root = '', cwd = root): string[] =>
  filesWritten(command, root, cwd, isOutside).map(file => file.replace(/^new:/, '')).filter(isNotes)

/** Whether a shell command writes to project files. */
export const writesFiles = (command: string, root = ''): boolean => filesWritten(command, root).length > 0

/**
 * What a command does to the code, or shows about it: it writes files, copies or puts back one, or checks the code as it is then.
 * `undone` are checks on a change that is put back by now.
 */
export type Act =
  | { files: string[] }
  | Move
  // `failedOn`: it failed while the changes were in a stash, on the last commit alone or with the new files too.
  | { checked: string; verdict: Verdict; failedOn?: 'commit' | 'new files' }
  | { undone: string }

/** Checks of a command with no change between them, and what had been changed then that is not yet put back. */
type Group = { from: number; to: number; changed: Set<string>; isOnChange: boolean; goneAt?: number }

/** The text of a command's parts. */
const textOf = (parts: string[], from: number, to = parts.length - 1): string => parts.slice(from, to + 1).join('')

/** What the last checks of a command show, where that is plain to see; else unknown, as the output is that of all its checks. */
const lastVerdict = (command: string, { from }: Group, before: Group, ran: Ran): Verdict => {
  const [parts, output] = [partsOf(command), plain(ran.text)]
  const rest = textOf(parts, from)
  const [all, checks] = [checksIn(command), checksIn(rest)]
  const exits = printedExits(command, output).slice(-checks.length)
  if (exits.some(code => code !== null && code !== 0)) return 'failed'
  if (exits.every(code => code === 0)) return 'passed'
  // A script may say only in words that it failed.
  if (!isExitHidden(rest)) return ran.isError ? 'failed' : checks.some(check => SCRIPT.test(checkOf(check)?.runner ?? '')) ? 'unknown' : 'passed'
  const titled = splitAt(output, parts.slice(before.to + 1, from).map(titleOf).findLast(Boolean))
  if (titled) return verdictOf(rest, { ...ran, text: titled[1] })
  const lines = output.split('\n')
  const failedAt = lines.findLastIndex(line => looksFailed(line, command))
  if (failedAt < 0) return 'unknown'
  const after = lines.slice(failedAt + 1).join('\n')
  // Cargo stops at the first tests that fail, so what passed after them is of the next check.
  const isNextTest = all.length === 2 && all.every(check => /^cargo\s+test\b(?!.*--no-fail-fast)/.test(check)) && /^test result: ok/m.test(after)
  // A build of the changed code may have ended well too: then each has to say so.
  const builds = all.slice(all.findLastIndex(check => !isBuild(check)) + 1)
  return isNextTest || (builds.length >= checks.length && isFinished(builds.join('; '), after)) ? 'passed' : 'unknown'
}

/** Whether the first checks of a command, which then changes the code, are seen to pass. */
const isFirstPassed = (command: string, { from, to }: Group, next: Group, ran: Ran): boolean => {
  const [parts, output, all] = [partsOf(command), plain(ran.text), checksIn(command)]
  const first = textOf(parts, from, to)
  if (printedExits(command, output).slice(0, checksIn(first).length).every(code => code === 0)) return true
  const titled = splitAt(output, parts.slice(to + 1, next.from).map(titleOf).find(Boolean))
  if (titled) return verdictOf(first, { text: titled[0] }) === 'passed'
  const builds = checksIn(first).filter(isBuild)
  // Of several, one may have failed; and tests that only compiled have not passed.
  if (checksIn(first).length - builds.length > 1) return false
  const lines = output.split('\n')
  const before = lines.slice(0, Math.max(0, lines.findIndex(line => looksFailed(line, command))))
  // One that failed in both states says so as often as there are checks.
  const isEachFailed = lines.filter(line => /^test result: FAILED/.test(line)).length >= all.length
  const isBuilt = builds.length === checksIn(first).length && before.some(line => /^\s*Finished `/.test(line))
  return !isEachFailed && (isBuilt || before.some(line => looksPassed(line) && !/^ok\b/.test(line)))
}

/** Whether a part of a command runs whatever the checks before it show: it does not follow one with `&&`. */
const isSureToRun = (parts: string[], i: number): boolean => {
  for (let at = i - 1; at > 0 && !/^[;\n]$/.test(parts[at] ?? ''); at -= 2) {
    if (parts[at] === '||' || (parts[at] === '&&' && checkOf(parts[at - 1] ?? '') !== null)) return false
  }
  return true
}

/**
 * What a command does and shows, in its order. `run` is the command with the checks that a step names, and `made` are
 * the files that it made. Checks on a change that is put back later say nothing about the code as it is then.
 */
export const actsIn = (command: string, ran: Ran, run = command, root = '', cwd = root, made: string[] = []): Act[] => {
  const [parts, output] = [partsOf(run), plain(ran.text)]
  const last = parts.findLastIndex(part => checkOf(part) !== null)
  const verdict = last < 0 ? 'unknown' : verdictOf(run, ran)
  // A refused or stopped command did nothing that is known.
  if (ran.isError && !/^\s*Exit code \d/.test(output)) return last < 0 ? [] : [{ checked: run, verdict }]

  const writes = writesBy(command, root, cwd).map(files => files.map(file => (made.includes(file.replace(/^new:/, '')) ? file.replace(/^new:/, 'made:') : file)))
  const each: Act[][] = movesBy(command, root, cwd).map((moves, i) => [...(writes[i]?.length ? [{ files: writes[i] }] : []), ...moves])
  // A check that a step names is one part in `run`, whatever it is made of.
  const sizes = parts.map(part => partsOf(namedIn(part) ?? '').length)
  const acts = sizes.map((size, i) => {
    const from = sizes.slice(0, i).reduce((sum, other) => sum + other, 0)
    return each.slice(from, from + size).flat()
  })
  // Which command of several failed is not known without a check: it may be the copy.
  if (last < 0) return acts.flat().filter(act => !ran.isError || 'files' in act)

  // A function does what it does where it is called: what is written before that is written before its checks.
  const names = [...bare(command).matchAll(/(?:^|[;\n&{])\s*(?:function\s+)?(\w+)\s*\(\)\s*\{/g)].map(([, name = '']) => name)
  const called = parts.findLastIndex(part => names.some(name => new RegExp(`^\\s*${name}\\b(?!\\s*\\()`).test(part)))
  if (called > last) {
    const [done, after] = [acts.slice(0, called + 1).flat(), acts.slice(last + 1, called + 1).flat()]
    const isBefore = (act: Act) => 'files' in act || !after.includes(act)
    return [...done.filter(isBefore), { checked: run, verdict }, ...done.filter(act => !isBefore(act)), ...acts.slice(called + 1).flat()]
  }

  // After a failed check, a part may not run; one that copies something back may fail itself.
  const mayStop = isInBackground(command) || /\bpipefail\b|\bset\s+-\w*e/.test(command) || /(^|[;\n])\s*(if|while|until|case)\b/.test(bare(command))
  const isRefused = /^(cp|mv|rm|fatal): |^error: pathspec/m.test(output)
  const isSure = (i: number) => !isRefused && (verdict !== 'failed' || groups.length === 0 || (!mayStop && isSureToRun(parts, i)))
  const groups: Group[] = []
  const changed = new Set<string>()
  // The copies made here: of what, what had been changed then, and what since.
  const copies = new Map<string, { from: string; was: string[]; since: Set<string> }>()
  // The last change comes last, also when it is of a file changed before.
  const note = (file: string) => [changed, ...[...copies.values()].map(copy => copy.since)].forEach(each => (each.delete(file), each.add(file)))
  let isNew = true
  for (const [i, part] of parts.entries()) {
    if (checkOf(part)) {
      const group = groups.at(-1)
      // What runs at the same time has no order.
      if (group && (!isNew || isInBackground(command))) group.to = i
      else groups.push({ from: i, to: i, changed: new Set(changed), isOnChange: changed.size > 0 })
      isNew = false
    }
    for (const act of acts[i] ?? []) {
      if ('files' in act) act.files.forEach(note)
      if (!('to' in act)) {
        isNew = true
        continue
      }
      const { from, to, isKept, isDeleted, gone } = act
      const [copied, isOfThis] = [copies.get(from), (file: string) => isFile(file, to)]
      // A copy of the file as it still is changes nothing.
      if (!isKept && copied && isSame(copied.from, to) && ![...copied.since].some(isOfThis)) continue
      if (gone !== undefined) note(gone)
      isNew ||= !isKept || gone !== undefined
      if (isKept) {
        copies.set(to, { from, was: [...changed], since: new Set(gone === undefined ? [] : [gone]) })
        continue
      }
      const isBack =
        isDeleted ? made.includes(to)
        : copied ? (copied.from === '*' || isSame(copied.from, to)) && !copied.was.some(isOfThis)
        : from === 'HEAD' || from === 'stash' || BACKUP.test(from)
      if (!isBack) note(to)
      else if (!isSure(i)) {
        note(to)
        acts[i] = (acts[i] ?? []).map(other => (other === act ? { files: [to] } : other))
      } else {
        const back = [...changed].filter(isOfThis)
        // The code is then what the last check saw, if that is all that changed since, and it is known to be the same.
        const since = acts.slice(last + 1, i).flat().filter(other => !('to' in other && other.isKept))
        const isOnlyThis = since.length > 0 && since.every(other => 'files' in other && other.files.every(file => back.includes(file)))
        if (i > last && isOnlyThis && (isDeleted || copied) && !back.some(file => groups.at(-1)?.changed.has(file))) {
          for (let at = last + 1; at <= i; at++) acts[at] = (acts[at] ?? []).filter(other => 'to' in other && other.isKept)
        }
        for (const file of back) for (const each of [changed, ...(copied ? [copied.since] : []), ...groups.map(group => group.changed)]) each.delete(file)
        for (const group of groups) if (group.isOnChange && group.changed.size === 0) group.goneAt ??= i
      }
    }
  }
  // Where all that changed is known, so is whether that is what was put back; but not what git puts back in a copy of the project.
  const folders = foldersOf(command, cwd, root)
  // So is what a stash took, where it is not put back here and an edit made since is still there.
  const isStashKnown = (group: Group) => !stepsOf(command).some(part => isGit(part, POP)) && [...group.changed].at(-1) !== 'stash'
  const isKnown =
    !stepsOf(command).some((part, i) => isGit(part, 'checkout|restore|reset') && isOutside(folders[i] ?? '', root)) &&
    !parts.some(part => /^\s*(python3?|perl|patch|git\s+(apply|show|revert|checkout\s+-p))\b/.test(part)) &&
    groups.every(group => [...group.changed].every(file => /^((new|made):)?\//.test(file) || (file === 'stash' && isStashKnown(group))))
  const isGone = (group: Group) => group.goneAt !== undefined
  const [whole, codes] = [verdictOf(run, ran, false), printedExits(run, output)]
  // The last run may have mended what an earlier one shows.
  const hasFailure = whole !== 'unknown' && (whole === 'failed' || codes.some(code => code !== null && code !== 0) || output.split('\n').some(line => looksFailed(line, run)))
  const shown = verdict === 'unknown' && isKnown && !groups.some(isGone) ? whole : verdict
  // Each says what it does of the code at its time; only a pass, or a single run, is certain to be that of all.
  const shownBy = groups.flatMap((group, i): { at: number; act: Act }[] => {
    const [before, next, checked] = [groups[i - 1], groups[i + 1], textOf(parts, group.from, group.to)]
    const from = checksIn(textOf(parts, 0, group.from - 1)).length
    const own = codes.slice(from, from + checksIn(checked).length)
    const isSeenPassed = own.every(code => code === 0) || (!before && next !== undefined && isFirstPassed(run, group, next, ran))
    // It failed on code that is gone by now, but that may come back from a copy.
    if (isGone(group)) {
      const failed = { at: group.to, act: { checked, verdict: 'failed' as const } }
      const its = hasFailure && !isSeenPassed ? [failed, { at: group.goneAt ?? last, act: { undone: checked } }] : []
      return groups.length === 1 ? [{ at: last, act: { checked: run, verdict } }, ...its] : its
    }
    const isStashed = shown === 'unknown' && whole === 'failed' && [...group.changed].at(-1) === 'stash'
    const failedOn = stepsOf(command).some(part => isGit(part, STASH_NEW)) ? 'commit' : 'new files'
    if (groups.length === 1) return [{ at: last, act: { checked: run, verdict: shown, ...(isStashed && { failedOn }) } }]
    const isTold = isKnown && own.every(code => code !== null)
    if (shown === 'unknown' && isTold) return [{ at: group.to, act: { checked, verdict: own.some(code => code !== 0) ? 'failed' : 'passed' } }]
    if (shown === 'unknown') return next ? [] : [{ at: last, act: { checked: run, verdict: shown } }]
    if (shown === 'passed') {
      // What a later run of the same check mended had failed on the code of then.
      const isMended = next !== undefined && hasFailure && !isSeenPassed && checksIn(checked).every(check => checksIn(textOf(parts, next.from, last)).some(later => covers(later, check)))
      return [{ at: group.to, act: { checked, verdict: isMended ? 'failed' : shown } }]
    }
    if (isSeenPassed && next) return []
    const isPassed = before !== undefined && !next && (isLastRunPassed(run, output) || lastVerdict(run, group, before, ran) === 'passed')
    return [{ at: group.to, act: { checked, verdict: isPassed ? 'passed' : 'failed' } }]
  })
  if (shownBy.length === 0) shownBy.push({ at: last, act: { checked: run, verdict: 'unknown' } })
  const isFailed = shownBy.some(({ at, act }) => at === last && 'verdict' in act && act.verdict === 'failed')
  // What follows a failed check with `&&` did not run.
  const isCutOff = isFailed && parts[last + 1] === '&&'
  return acts.flatMap((changes, i) => (i > last && isCutOff ? [] : [...changes, ...shownBy.flatMap(({ at, act }) => (at === i ? [act] : []))]))
}

/** `cat x.log`, `head -4 x.log`, `tail -n +3`: how many lines, and of which file. */
const SHOWS = /^(cat|head|tail)(?:\s+-n?\s*(\+?\d+))?(?:\s+([^\s<>-][^\s<>]*))?$/

/** Which lines of a file such a part shows. */
const linesBy = ([, name, count = '10']: RegExpExecArray) => (lines: string[]): string[] =>
  name === 'cat' ? lines : name === 'head' ? lines.slice(0, Number(count)) : lines.slice(count.startsWith('+') ? Number(count) - 1 : -Number(count))

/** The logs that a command shows before it prints or writes anything else, each with what it shows of the log's text. */
export const logsShown = (command: string, root = '', cwd = root): { path: string; shownOf: (text: string) => string }[] => {
  const [folders, shown] = [foldersOf(command, cwd, root), [] as ReturnType<typeof logsShown>]
  const parts = stepsOf(command).map(part => unquoted(part).replace(/\s2>\s*(\/dev\/null|&1)/g, '').trim())
  for (let i = 0; i < parts.length; i += 2) {
    if (/^((cd|export|mkdir)\s[^>]*|\w+=[^\s>]*|)$/.test(parts[i] ?? '')) continue
    const path = inFolder(SHOWS.exec(parts[i] ?? '')?.[3] ?? '', folders[i] ?? '', root)
    if (!/^\/.*\.(log|txt|out|md)$/.test(path)) break
    const from = i
    while (parts[i + 1] === '|') i += 2
    const steps = parts.slice(from, i + 1).filter((_, at) => at % 2 === 0).map(part => SHOWS.exec(part))
    const known = steps.flatMap((step, at) => (step && (at === 0 || step[3] === undefined) ? [step] : []))
    if (known.length < steps.length) break
    shown.push({ path, shownOf: text => known.reduce<string[]>((lines, step) => linesBy(step)(lines), text.match(/[^\n]*\n|[^\n]+$/g) ?? []).join('') })
  }
  return shown
}

/** The output without the logs that it starts with. */
export const withoutLogs = (text: string, logs: string[]): string => {
  const start = /^\s*Exit code \d+\n/.exec(text)?.[0] ?? ''
  let rest = text.slice(start.length)
  for (const log of logs) {
    if (log === '' || !rest.startsWith(log)) break
    rest = rest.slice(log.length)
  }
  return start + rest
}
