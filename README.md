# build-progress

A mod for Claude Code that keeps a build progress panel beside the chat. It updates live from Claude's task list, or from a `WORK.md` or `docs/PROGRESS.md` in the project if there is one.

- Steps in build order: done (✓), current (highlighted, with its time), remaining (○) and blocked (red, with the reason).
- Phase headings, a progress bar and a count such as "7 of 12 steps".
- A step that changed files shows ✓ only after a check (tests, build, lint or types) passes. A failed check never shows ✓.
- In light and dark mode, and as a single line when the panel is narrow.

## Install

At the prompt of a terminal session:

```
/plugin install build-progress --marketplace softganz88/build-progress
```

Answer `y` to add the marketplace, then choose a scope.

From a shell:

```
claude plugin install build-progress --marketplace softganz88/build-progress
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `softganz88/build-progress`, then Add plugin.

## Use

The first time, the panel plays sample data. Press "Switch to live" in the panel, or type `/progress`. `/progress sample` plays the sample again.

If the panel stays empty in a terminal session, Claude may have no task tools there. This is the default with Opus 5.6 in Claude Code 2.1.358. Turn them on when you start Claude:

```
CLAUDE_CODE_ENABLE_TODO_TOOLS=1 claude
```

A progress file works without them.

A progress file can be a checklist:

```markdown
## Core
- [x] Import from a file
- [~] Full-text search (check: `npm test`)
- [ ] Sign the package — blocked: needs the signing key
```

`[~]` marks the current step. A step that names a check is done only once that check passes. Tables with a step column and a status column work too.

Built and tested with Claude Code 2.1.358 on Linux.

## Tests

```
claude plugin test .
```
