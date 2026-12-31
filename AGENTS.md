# AGENTS.md

Notes for AI agents (and humans) working in this repo.

## Write short, in US English

Applies to this file, the README, and chat replies: start with the point, and **tighten what you
edit instead of appending to it**. Use US English everywhere: code, specs, docs, and replies.

## Local notes (optional)

If `tmp-AGENTS.md` exists in the repo root (gitignored, often a symlink), read it and follow it as
extra local context. If it's missing, carry on without it.

## Choosing a model

- **Opus:** planning, specs and design, anything touching quota, the ledger, or upstream request
  handling, and reviews.
- **Sonnet:** well-specified implementation tasks, mechanical refactors, lint and type fixes, docs
  edits.

When unsure, plan with Opus and hand the tasks to Sonnet.

## What this is

`patent-fetch` is a bulk patent download CLI ([bin/patent-fetch.mjs](bin/patent-fetch.mjs)) built on
[lib/](lib/). The CLI is the product. [lib/index.mjs](lib/index.mjs) exports a few helpers for
programmatic use: public but undocumented and untyped, so don't build `.d.ts` output or `types`
exports.

## Specs

Behavior changes go through OpenSpec: propose in `openspec/changes/`, implement, then archive into
`openspec/specs/`. Workflow and setup are in [docs/development.md](docs/development.md).

- Run the CLI as `npx openspec`. It's a pinned devDependency, not on `PATH`, even where a skill
  says plain `openspec`.
- `.agents/skills/openspec*` are generated, and `.claude/skills/` links to them. Don't hand-edit
  them; regenerate with `npx openspec update`.

## Code style

- **Modern ESM JavaScript** (`.mjs`), developed on the Node version in [.nvmrc](.nvmrc). `lib/` and
  `bin/` run on every version in `package.json` `engines`, and CI tests each line: feature-detect
  newer built-ins, or write the few lines instead. Use built-ins first:
  `fetch`, `node:fs/promises`, `node:stream/promises`, `node:util` `parseArgs`, `AbortSignal.timeout`,
  `node:test`, top-level `await`, and so on. Import built-ins with the `node:` prefix.
- **Async only.** No `*Sync` APIs (`readFileSync`, `existsSync`, `execSync`, ...), even in the CLI or
  in tests. Use `fs/promises` and streams.
- **Pure JS, JSDoc-typed, strictly checked.** No `.ts` source. Annotate exported functions with
  `@param`/`@returns`, and share shapes with `@typedef` (`import('./x.mjs').Foo` across files).
  `tsc` (TypeScript 7, the native Go compiler a.k.a. tsgo) runs with `checkJs` + `strict` and emits
  nothing. Fix type errors properly instead of using
  `any`, `@ts-ignore`, or `@ts-expect-error`. If one is truly needed, add a comment saying why.
  Type every export; let inference cover internals. Add a prose line only when the name doesn't say
  enough. `noUncheckedIndexedAccess` is on, so guard indexed reads.
- **One object argument.** Functions take a single destructured object (`list({ type, from, to })`),
  not positional args. A function with one obvious argument may take it bare (`apiUrl(path)`).
- **Arrow functions** (`export const f = () => ...`). Use `function` only where an arrow can't work
  (generators, `this`).
- **Imports:** `node:` built-ins, a blank line, then local files.
- **Tests assert literal expected values**, not values rebuilt from the code under test. Tests may
  import JSON fixtures (`with { type: "json" }`); `lib` doesn't, for now.
- **Tests go in `describe` suites**, one per function or behavior, with no top-level `test()` calls.
- **`UsageError` messages start with the flag** they're about (`--from: invalid date`). Shared
  helpers such as `parseBound` take the flag name from the caller; an action may name its own
  options' flags.
- **Paths next to a module:** `join(import.meta.dirname, "...")`. Not `new URL(...).pathname`,
  which keeps `%20`-style escapes. `import.meta.resolve` is for module specifiers, not files.
- **Entry points** (`bin/`, `scripts/`) run behind `if (process.argv[1] !== undefined && (await realpath(process.argv[1])) ===
  import.meta.filename)`. Resolving `argv[1]` matches npm's bin symlinks; `import.meta.main` needs
  Node 22.18. They run
  `main(...).then(...).catch(...)`, setting `process.exitCode`, not calling `process.exit()`.
  `no-console` is a lint error; entry points disable it per file, with a reason.
- **CLI errors are one stderr line** starting `patent-fetch: `; unexpected ones add
  `unexpected error: `.
- **Dates are `YYYY-MM-DD` strings** (UTC calendar days). Convert to `Date` or ms only inside
  `lib/dates.mjs`.

## Dependencies

Keep them minimal. A built-in or ~20 lines of our own code is better than a package. When a package
really earns its place, choose a mature, widely used one with few transitive deps, and say why in
the change. Dev tooling follows the same rule.

## Commands

```
npm run check        # lint + check:types + format + check:spec + test (run before calling work done)
npm run check:types  # tsc / tsgo (JSDoc type check, no emit)
npm run check:spec   # openspec validate --all --strict
npm run lint         # oxlint
npm run format       # oxfmt --check
npm test             # node --test test/
npm run check:fix    # lint + format autofix
```

Tests live in `test/*.test.mjs` and use `node:test` with `node:assert/strict`.

## Git

Don't commit or stage. The user reviews and commits. A PR that changes what ships (`bin/`,
`lib/`, or `package.json` fields users get, such as `dependencies`, `engines`, or `exports`) adds a
changeset (`npx changeset`). Dev-only tooling doesn't.

Before 1.0, use `patch` for fixes and compatible features and `minor` for breaking changes. Never
`major`: it releases 1.0.0.

## Tuning these instructions

This file should improve as we go. When the user corrects a pattern, or you notice a mistake that
keeps coming back that a rule here would have prevented, propose a short edit to this file
(tightening an existing rule beats adding a new one). If this section grows large, move it into a
tuning skill.
