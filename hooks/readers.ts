import type { EngineInterface } from 'claude-code'
import { checksIn } from './checks'

const CODE = /\.([cm]?[jt]sx?|py|rs|go|rb|sh|bats|java|kt|swift|cs|php)$/
/** Rust keeps tests, and docs that are tests, beside the code. */
const TESTS = /\.rs$|(^|\/)(tests?|__tests__|specs?|e2e)\/|[._-](test|spec)\.\w+$|(^|\/)test_[^/]*$/
const LEFT_OUT = /^(\..*|node_modules|target|dist|build|out|vendor|venv|coverage|__pycache__)$/
/** A call that opens a file or makes its path, an import, or a name given to the path, in Rust also to a list of them. */
const READS = /(read|open|load|include|import|require|resolve|join|concat|url|path|fetch)\w*!?\s*\(|\b(import|from)\s|=\s*['"`][\w./-]*$|\b(const|static)\s+\w+\s*:.*=.*['"`][\w./-]*$/i
/** A call that writes it, or a shell's `cp a "$T/x.md"` and `> "$T/x.md"`. */
const WRITES = /(write|copy|touch|create|save)\w*!?\s*\(|(^|[\s;&|])(cp|mv|tee|touch)\s|>\s*\S*$/i

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A string that is a path as a whole. */
const isPath = (before: string, after: string): boolean => /(['"`])[\w./-]*$/.test(before) && /^['"`]/.test(after)

/**
 * Whether code opens a file by its name. One of a folder that it also writes that name to is its own sample.
 * In code that a test imports, `isImported`, its path is enough: the test may be what opens it.
 */
export const opens = (text: string, path: string, isShell = false, isImported = false): boolean => {
  const name = new RegExp(`^(.*?)(?<![\\w.-])${escaped(path.split('/').pop() ?? '')}(?![\\w-]|\\.\\w)(.*)$`)
  const named = text.split('\n').flatMap(line => {
    // What is only said in a comment; `#[test]` and `#![doc = …]` are Rust.
    const found = /^\s*(\/\/|\*|\/\*|--|#(?!!?\[))/.test(line) ? null : name.exec(line)
    if (!found) return []
    const [, before = '', after = ''] = found
    const isWritten = WRITES.test(before) || /^['"`)\s]*\.write/.test(after)
    return [{ isWritten, isRead: isShell || (isImported && isPath(before, after)) || READS.test(before) || /\.(read|open)/.test(after), folder: /([\w$.{}]+)[^\w${}]*$/.exec(before)?.[1] }]
  })
  const own = named.filter(({ isWritten }) => isWritten).map(({ folder }) => folder)
  return named.some(({ isRead, isWritten, folder }) => isRead && !isWritten && !own.includes(folder))
}

/** The name that code is imported by: without its ending, and that of its folder for an index. */
const importName = (path: string): string => path.replace(CODE, '').replace(/(^|\/)(index|__init__)$/, '')

/** What code imports from its own project, by those names; after "*" where only the end of the path is told. */
const importsOf = (text: string, path: string): string[] => {
  const folder = path.split('/').slice(0, -1)
  const inside = (up: number, name: string) => [...folder.slice(0, Math.max(0, folder.length - up)), name].filter(Boolean).join('/')
  if (/\.(py|java|kt)$/.test(path)) {
    return [...text.matchAll(/^\s*(?:from|import)\s+(?:static\s+)?(\.*)([\w.]*)(?:\s+import\s+\(?([\w\s,]*))?/gm)].flatMap(([, dots = '', name = '', parts = '']) => {
      const from = name.replace(/\./g, '/')
      const whole = dots === '' ? `*${from}` : inside(dots.length - 1, from)
      return [whole, ...parts.split(/[\s,]+/).filter(Boolean).map(part => `${whole}/${part}`)]
    })
  }
  return [...text.matchAll(/['"`]((?:\.{1,2}|@|~|#|\$\w+)(?:\/[\w.-]+)*)\/?['"`]/g)].map(([, name = '']) => {
    const parts = name.split('/')
    const own = parts.filter(part => !/^\.{1,2}$/.test(part)).join('/')
    return importName(/^\./.test(name) ? inside(parts.filter(part => part === '..').length, own) : `*${parts.slice(1).join('/')}`)
  })
}

/** The files that a shell text, such as a check, runs. */
const filesIn = (text: string): string[] => text.match(/[\w./-]+\.(sh|bats|py|[cm]?[jt]s)\b/g) ?? []

const isTesting = (text: string): boolean =>
  /\b(tests?|e2e|spec|vitest|jest|mocha|playwright|pytest|unittest|tox|nextest|ctest|verify)\b/.test(text) || checksIn(text).some(check => /^(make|just|task|ninja)\b/.test(check))

/** Whether these checks open one of the files by its name: in a test of the project, or in a script that they run. */
export async function isOpenedBy($: EngineInterface, checks: string[], paths: string[], root: string): Promise<boolean> {
  if (checks.length === 0 || paths.length === 0) return false
  const read = (path: string) => $.fs.read(path.startsWith('/') ? path : `${root}/${path}`).catch(() => '')
  const isOpened = (file: string, text: string, isImported = false) => paths.some(path => opens(text, path, /\.(sh|bats)$/.test(file), isImported))

  let scripts: Record<string, string> = {}
  try {
    scripts = (JSON.parse(await read('package.json')) as { scripts?: Record<string, string> }).scripts ?? {}
  } catch {
    // No package.json, or none that can be read.
  }
  // What the checks run, and what that runs in turn.
  const [texts, seen, code] = [[...checks], new Set<string>(), new Map<string, string>()]
  for (const text of texts) {
    const names = Object.keys(scripts).filter(name => new RegExp(`\\b(npm|pnpm|yarn|bun)\\b[^;&|\\n]*\\s${escaped(name)}(?![\\w:-])`).test(text))
    texts.push(...names.filter(name => !seen.has(name)).map(name => scripts[name] ?? ''))
    for (const name of names) seen.add(name)
    for (const file of filesIn(text)) {
      if (seen.has(file) || seen.size > 40) continue
      seen.add(file)
      const script = await read(file)
      if (isOpened(file, script)) return true
      if (file.endsWith('.sh')) texts.push(script)
      else code.set(file.replace(`${root}/`, '').replace(/^\.\//, ''), script)
    }
  }
  const hasTests = texts.some(isTesting)
  if (!hasTests && ![...code].some(([path, text]) => importsOf(text, path).length > 0)) return false
  // Tests that are shell scripts run only where something runs them all.
  const isShellRun = texts.some(text => /\*\.(sh|bats)\b|\bbats\s/.test(text))
  const isTest = (path: string) => hasTests && TESTS.test(path) && (isShellRun || !/\.(sh|bats)$/.test(path))

  const all: string[] = []
  let folders = ['']
  for (let depth = 0; depth < 10 && folders.length > 0; depth++) {
    const inside = await Promise.all(
      folders.map(async folder => {
        const entries = await $.fs.list(`${root}/${folder}`).catch(() => [])
        return entries.filter(entry => !LEFT_OUT.test(entry.name)).map(({ name, kind, size }) => ({ path: folder + name, kind, size }))
      }),
    )
    all.push(...inside.flat().flatMap(({ path, kind, size }) => (kind === 'file' && size < 1_000_000 && CODE.test(path) ? path : [])))
    folders = inside.flat().flatMap(({ path, kind }) => (kind === 'dir' ? `${path}/` : []))
  }

  const imported = new Set<string>()
  /** Reads these files; whether one of them opens the notes. */
  const isOneOpened = async (files: string[], isImported: boolean): Promise<boolean> => {
    const found = await Promise.all(
      files.map(async path => {
        const text = code.get(path) ?? (await read(path))
        code.set(path, text)
        if (isImported) imported.add(path)
        return isOpened(path, text, isImported)
      }),
    )
    return found.includes(true)
  }
  let files = all.filter(isTest)
  if (await isOneOpened(files, false)) return true

  // A test may have the name of the notes from code that it imports, or call code that opens them.
  const byEnd = new Map<string, string[]>()
  for (const path of all) {
    const end = importName(path).split('/').pop() ?? ''
    byEnd.set(end, [...(byEnd.get(end) ?? []), path])
  }
  const importedBy = (path: string): string[] => {
    // The files of a Go package see each other.
    const beside = path.endsWith('_test.go') ? all.filter(file => file.endsWith('.go') && file.split('/').slice(0, -1).join('/') === path.split('/').slice(0, -1).join('/')) : []
    const named = importsOf(code.get(path) ?? '', path).flatMap(name =>
      (byEnd.get(name.replace('*', '').split('/').pop() ?? '') ?? []).filter(file =>
        name.startsWith('*') ? `/${importName(file)}`.endsWith(`/${name.slice(1)}`) : importName(file) === name,
      ),
    )
    return [...beside, ...named]
  }
  files = [...code.keys()]
  while (files.length > 0) {
    files = [...new Set(files.flatMap(importedBy))].filter(path => !imported.has(path))
    if (await isOneOpened(files, true)) return true
  }
  return false
}
