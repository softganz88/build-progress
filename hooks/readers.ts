import type { EngineInterface } from 'claude-code'
import { checksIn } from './checks'

const CODE = /\.([cm]?[jt]sx?|py|rs|go|rb|sh|bats|java|kt|swift|cs|php)$/
/** Rust keeps tests, and docs that are tests, beside the code. */
const TESTS = /\.rs$|(^|\/)(tests?|__tests__|specs?|e2e)\/|[._-](test|spec)\.\w+$|(^|\/)test_[^/]*$/
const LEFT_OUT = /^(\..*|node_modules|target|dist|build|out|vendor|venv|coverage|__pycache__)$/
/** A call that opens a file or makes its path, an import, or a name given to the path. */
const READS = /(read|open|load|include|import|require|resolve|join|concat|url|path|fetch)\w*!?\s*\(|\b(import|from)\s|=\s*['"`][\w./-]*$/i
/** A call that writes it, or a shell's `cp a "$T/x.md"` and `> "$T/x.md"`. */
const WRITES = /(write|copy|touch|create|save)\w*!?\s*\(|(^|[\s;&|])(cp|mv|tee|touch)\s|>\s*\S*$/i

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether code opens a file by its name. One of a folder that it also writes that name to is its own sample. */
export const opens = (text: string, path: string, isShell = false): boolean => {
  const name = new RegExp(`^(.*?)(?<![\\w.-])${escaped(path.split('/').pop() ?? '')}(?![\\w-]|\\.\\w)(.*)$`)
  const named = text.split('\n').flatMap(line => {
    // What is only said in a comment; `#[test]` and `#![doc = …]` are Rust.
    const found = /^\s*(\/\/|\*|\/\*|--|#(?!!?\[))/.test(line) ? null : name.exec(line)
    if (!found) return []
    const [, before = '', after = ''] = found
    const isWritten = WRITES.test(before) || /^['"`)\s]*\.write/.test(after)
    return [{ isWritten, isRead: isShell || READS.test(before) || /\.(read|open)/.test(after), folder: /([\w$.{}]+)[^\w${}]*$/.exec(before)?.[1] }]
  })
  const own = named.filter(({ isWritten }) => isWritten).map(({ folder }) => folder)
  return named.some(({ isRead, isWritten, folder }) => isRead && !isWritten && !own.includes(folder))
}

/** The files that a shell text, such as a check, runs. */
const filesIn = (text: string): string[] => text.match(/[\w./-]+\.(sh|bats|py|[cm]?[jt]s)\b/g) ?? []

const isTesting = (text: string): boolean =>
  /\b(tests?|e2e|spec|vitest|jest|mocha|playwright|pytest|unittest|tox|nextest|ctest|verify)\b/.test(text) || checksIn(text).some(check => /^(make|just|task|ninja)\b/.test(check))

/** Whether these checks open one of the files by its name: in a test of the project, or in a script that they run. */
export async function isOpenedBy($: EngineInterface, checks: string[], paths: string[], root: string): Promise<boolean> {
  if (checks.length === 0 || paths.length === 0) return false
  const read = (path: string) => $.fs.read(path.startsWith('/') ? path : `${root}/${path}`).catch(() => '')
  const isOpened = (file: string, text: string) => paths.some(path => opens(text, path, /\.(sh|bats)$/.test(file)))

  let scripts: Record<string, string> = {}
  try {
    scripts = (JSON.parse(await read('package.json')) as { scripts?: Record<string, string> }).scripts ?? {}
  } catch {
    // No package.json, or none that can be read.
  }
  // What the checks run, and what that runs in turn.
  const [texts, seen] = [[...checks], new Set<string>()]
  for (const text of texts) {
    const names = Object.keys(scripts).filter(name => new RegExp(`\\b(npm|pnpm|yarn|bun)\\b[^;&|\\n]*\\s${escaped(name)}(?![\\w:-])`).test(text))
    texts.push(...names.filter(name => !seen.has(name)).map(name => scripts[name] ?? ''))
    for (const name of names) seen.add(name)
    for (const file of filesIn(text)) {
      if (seen.has(file) || seen.size > 40) continue
      seen.add(file)
      const code = await read(file)
      if (isOpened(file, code)) return true
      if (file.endsWith('.sh')) texts.push(code)
    }
  }
  if (!texts.some(isTesting)) return false
  // Tests that are shell scripts run only where something runs them all.
  const isShellRun = texts.some(text => /\*\.(sh|bats)\b|\bbats\s/.test(text))
  const isTest = (path: string) => CODE.test(path) && TESTS.test(path) && (isShellRun || !/\.(sh|bats)$/.test(path))

  let folders = ['']
  for (let depth = 0; depth < 10 && folders.length > 0; depth++) {
    const inside = await Promise.all(
      folders.map(async folder => {
        const entries = await $.fs.list(`${root}/${folder}`).catch(() => [])
        return entries.filter(entry => !LEFT_OUT.test(entry.name)).map(({ name, kind, size }) => ({ path: folder + name, kind, size }))
      }),
    )
    const files = inside.flat().filter(({ path, kind, size }) => kind === 'file' && size < 1_000_000 && isTest(path))
    const found = await Promise.all(files.map(async ({ path }) => isOpened(path, await read(path))))
    if (found.includes(true)) return true
    folders = inside.flat().flatMap(({ path, kind }) => (kind === 'dir' ? `${path}/` : []))
  }
  return false
}
