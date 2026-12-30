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
const nameOf = (check: string): string => `named/${check.replace(/\W/g, c => `_${c.charCodeAt(0)}_`)}_check_.sh`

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
const POP = 'stash\\s+(pop|apply)'
const isGit = (part: string, verbs: string): boolean => new RegExp(`^git\\s+(-C\\s+\\S+\\s+)?(${verbs})\\b`).test(part)
const isCopy = (part: string): boolean => /^(cp|mv)\s/.test(part)

/** The name of a copy kept for later. */
const BACKUP = /\b(bak|orig|good|keep|saved?|backup)\b/i

/** The command's parts with its scratch folders filled in, as its own lines name them, not a script in it. */
const shellParts = (command: string): string[] => partsOf(withTmp(bare(command)))

/** The command's parts, each without the bracket or keyword it stands behind. */
const stepsOf = (command: string): string[] =>
  shellParts(command).map(part => part.replace(/^[\s({]*((do|then|else)\s+)?/, ''))

/** Whether a path is one of the project's own files, and not something built or a copy kept elsewhere. */
const isOwnFile = (path: string): boolean => !isElsewhere(path) && !/(^|\/)(target|dist|build|node_modules)\//.test(path)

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
 * `isKept` is a copy for later; `gone` is what is no longer there after it.
 */
export type Move = { from: string; to: string; isKept?: boolean; gone?: string }

const movesOf = (part: string, folder: string, root: string): Move[] => {
  const whole = (path: string) => inFolder(path, folder, root)
  if (isGit(part, 'commit')) return [{ from: '*', to: 'HEAD', isKept: true }]
  if (isGit(part, STASH)) return [{ from: '*', to: 'stash', isKept: true, gone: 'stash' }]
  if (isGit(part, POP)) return [{ from: 'stash', to: 'stash' }]
  if (isGit(part, 'reset') && !/\s--hard\b/.test(part)) return []
  if (isGit(part, 'reset') && /^(reset|HEAD)$/.test(wordsOf(part).at(-1) ?? '')) return [{ from: 'HEAD', to: '*' }]
  // Any file may be another one after these.
  if (isGit(part, 'switch|reset|merge|pull|rebase|cherry-pick|revert')) return [{ from: UNNAMED, to: UNNAMED }]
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
  if (!isCopy(part)) return []
  const files = wordsOf(part).slice(1)
  const target = files.pop() ?? ''
  const isFolder = files.length > 1 || /(^|\/)\.{0,2}$/.test(target)
  return files.map(from => {
    // `cp a.ts $S`: a name without an ending is a folder's. `cp -r src/. $S` copies what is in it.
    const isInside = !from.endsWith('/.') && (isFolder || (/\.\w+$/.test(from) && !/\.\w+$/.test(target)))
    const to = isInside ? `${target.replace(/\/$/, '')}/${from.replace(/\/$/, '').split('/').pop()}` : target
    return {
      from: whole(from.replace(/\/\.$/, '')),
      to: whole(to),
      isKept: isElsewhere(whole(to), root) || BACKUP.test(to),
      gone: part.startsWith('mv') ? whole(from) : undefined,
    }
  })
}

/** The copies that a command makes before its last check, and after it. */
export const movesIn = (command: string, root = '', cwd = root, isFailed = false): { before: Move[]; after: Move[] } => {
  const parts = stepsOf(command)
  const last = parts.findLastIndex(part => checkOf(part) !== null)
  // Git in a scratch folder, or in one that is not plain to see, is about another project.
  const isThere = (folder = '') => folder.includes('$') || isElsewhere(`${folder}/`, root)
  const folders = foldersOf(command, cwd, root)
  const moves = parts.map((part, i) => {
    const other = /^git\s+-C\s+(\S+)/.exec(unquoted(part))?.[1]
    const folder = other === undefined ? (folders[i] ?? '') : inFolder(other, folders[i] ?? '', root)
    return part.startsWith('git') && isThere(folder) ? [] : movesOf(part, folder, root)
  })
  const [before, after] = [moves.slice(0, Math.max(0, last)).flat(), moves.slice(last + 1).flat()]
  // Without a check, a commit has what the command wrote; a copy is mostly made before a change.
  if (last < 0) return { before: after.filter(move => move.to !== 'HEAD'), after: after.filter(move => move.to === 'HEAD') }
  // What follows a failed check with `&&` did not run.
  return { before, after: isFailed && parts[last + 1] === '&&' ? [] : after }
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
  const own = ownOutput(command, output)
  const isFailed = looksFailed(own, command) || exits.some(code => code !== null && code !== 0)
  // A failure can also come from a test's own file, spoiled on purpose; copying one elsewhere takes no pass away.
  if (isPutBack(command, isFailed ? () => true : isOwnFile)) return 'unknown'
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

const isNotes = (path: string): boolean => /\.(md|log|txt)$/.test(path)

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

/** The project files that a shell command writes, as far as it names them; "new:" is before one that may be new. */
export const filesWritten = (command: string, root = '', cwd = root, isLeftOut = isElsewhere): string[] => {
  const folders = foldersOf(command, cwd, root)
  return [
    ...(/\b(git\s+apply|patch\s+-p)\b/.test(bare(command)) ? [UNNAMED] : []),
    ...shellParts(command).flatMap((part, i) => {
      const whole = (path: string) => inFolder(path, folders[i] ?? '', root)
      const targets = [...part.matchAll(/(?:^|[^\d&>=-])(>{1,2})\s*["']?([^\s"'&;|>]+)/g)].filter(([, , target = '']) => !isLeftOut(target, root))
      return [...sedFiles(part).filter(file => !isNotes(file) || !isLeftOut(file, root)).map(whole), ...targets.map(([, arrow, target = '']) => (arrow === '>' ? 'new:' : '') + whole(target))]
    }),
    ...scriptsIn(withTmp(command)).flatMap(script => scriptFiles(script, root, cwd, isLeftOut)),
  ]
}

/** The notes among the files that a shell command writes. */
export const notesWritten = (command: string, root = '', cwd = root): string[] =>
  filesWritten(command, root, cwd, isOutside).map(file => file.replace(/^new:/, '')).filter(isNotes)

/** Whether a shell command writes to project files. */
export const writesFiles = (command: string, root = ''): boolean => filesWritten(command, root).length > 0
