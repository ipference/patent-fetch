# Development

## Setup

```sh
nvm use
npm install
```

`npm run check` runs lint, types, format, spec validation, and tests, and must pass before work is
done.
[AGENTS.md](../AGENTS.md) has the full command list and the code rules, for humans and agents alike.

## Specs with OpenSpec

Behavior is specified with [OpenSpec](https://github.com/Fission-AI/OpenSpec), pinned as a
devDependency. Run it as `npx openspec`; it isn't installed globally. Its skills are
generated into `.agents/skills/`, linked from `.claude/skills/`, and committed, so a fresh clone
needs no setup.

- `openspec/specs/`: what the CLI does today, one folder per capability.
- `openspec/changes/`: proposed changes, each with a proposal, a design, spec deltas, and tasks.
  Archiving a change merges its deltas into `specs/`.

The loop, in Claude Code:

1. `/openspec-explore`: optional, to think a change through before writing anything.
2. `/openspec-propose <idea>`: drafts the change. Review and edit it before going on.
3. `/openspec-apply-change`: implements the tasks.
4. `/openspec-archive-change`: after `npm run check` passes, merges the specs and archives the
   change.

Without Claude, the CLI does the same bookkeeping: `npx openspec list`, `show`, `status`, and
`validate`.

**Upgrading:** bump `@fission-ai/openspec`, run `npx openspec update`, and review the diff in
`.agents/` and `.claude/`. New skills or changed workflows may mean this file needs updating too.

**Telemetry:** OpenSpec sends anonymous usage stats unless `OPENSPEC_TELEMETRY=0` is set.
`npm run check:spec` and Claude sessions in this repo (via `.claude/settings.json`) set it. For your
own shell, export it, or run `npx openspec config set telemetry.enabled false` once.

## Stores

`download` reads and writes a store only through the contract in
[lib/store/store.mjs](../lib/store/store.mjs). A `Store` has `probe` (facts only, never writes),
`get`, and `put` (copies its input, then the record, and throws `EEXIST` rather than replace a
file). `readIndex` and `writeIndex` handle the [patent index](index.md), the only file a store
replaces: `writeIndex` throws `ECHANGED` when the index isn't the one last read. They take a source,
not a path, so nothing can replace a bulk file through them. Each method takes a `signal` and must
stop when it aborts. The optional `local`, `adopt`, and
`prepare` are for stores with files on local disk. The core checks for those abilities, never for
a store kind.

The core owns staging: a download is checked in staging, handed to `put`, and then deleted.
[lib/store/judge.mjs](../lib/store/judge.mjs) decides from any store's `Probe`, and
[lib/store/disk.mjs](../lib/store/disk.mjs) is the disk store.

[lib/store/registry.mjs](../lib/store/registry.mjs) picks a store by the scheme of its `--store`
location. A location with no scheme (two or more characters before `:`) is a disk path. To add a
store:

1. Add `lib/store/<name>.mjs` exporting `apiVersion = STORE_API` and `create({ location, env })`.
   `create` does no I/O and throws a `UsageError` starting `--store:` for bad config. Secrets come
   from `env`, never the location.
2. Map its scheme to a lazy `import()` in the registry.
3. Run the contract suite in [test/store-contract.test.mjs](../test/store-contract.test.mjs)
   against it, and add its variables to [.env.example](../.env.example).

## Refreshing the catalog

`list` builds file names from rules, plus a list of revision files (`_r1`, `_r2`) taken from an ODP
listing snapshot. `download` finds newer ones in any listing it fetches, so refreshing matters only to
`list` and to runs that fetch no listing. To refresh, capture fresh listings and rebuild:

1. Save the listings for `PTGRAPS`, `PTGRXML`, and `APPXML` as `<dir>/<product>.json`, each
   `{ fetchedAt, files }`. This needs an API key and uses the metadata quota, not downloads.
2. `node scripts/build-listing-fixture.mjs <dir>` rewrites `test/fixtures/odp-listing.json` and
   `lib/catalog-data.mjs`, with no network calls.
3. `npm test` checks that the naming rules still match every listed file.

## Releasing

Releases use [Changesets](https://github.com/changesets/changesets) and
[release.yml](../.github/workflows/release.yml), which publishes to npm with trusted publishing (no tokens).

1. In any PR that changes what ships, add a changeset with `npx changeset` (needs the Node version in
   [.nvmrc](../.nvmrc)).
2. Merging to `main` opens or updates the "Version Packages" PR.
3. Merging that PR publishes. If its CI is waiting, click "Approve and run" first.

For a canary of the unreleased changesets on `main`, run Actions → Release → Run workflow, then
install with `npm i patent-fetch@canary`.

## Local notes

`tmp-AGENTS.md` (gitignored, usually a symlink) adds local context for agents. It's optional, and
the repo has to stand on its own without it.
