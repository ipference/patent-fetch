# Proposal: Pacing and concurrency per source

> **Parked (2026-11-20).** For when patent-fetch adds a second data source. None is planned, and
> USPTO alone doesn't need it. Leave it unbuilt until then.

## Why

USPTO's rules are strict: one API call per key at a time, and patent-fetch adds a 5 s gap between
downloads. Those rules are hardcoded in the run loop and `lib/odp.mjs`. Other sources will have
other limits, some allowing parallel downloads and some with rate caps of their own. A new source
should state its limits once, in its policy, and the runner should follow them.

## What Changes

- Each source's policy states its pacing: the least gap between download starts, the least gap
  between listing page requests, and the most downloads in flight at once.
- `uspto` keeps today's values: 5 s, 1 s, and 1 at a time. **USPTO runs don't change.**
- The download runner can have up to that many downloads in flight, each started at least the gap
  after the one before, and never two attempts for the same file.
- Per-file lines come out as each file resolves, which is catalog order only when one download is
  in flight at a time.
- A stop starts no new files and lets downloads in flight finish, as a graceful stop does.
- The free-space check counts the listed sizes of downloads still in flight.
- Docs say the limits are per source and give USPTO's.

Quota: concurrency changes when requests go, not how many. Each download is still one reserved
attempt, and the cap and `--allow-repeat` rules are unchanged.

## Out of scope

- Any new source. This change adds the place a source's limits live, with `uspto` as the only
  user. Each future source brings its own limits, with sources, in its own change.
- A `--concurrency` flag. A source's limit is its upper bound. A flag to go lower can come later.
- Rate limits in other shapes, such as N per minute with bursts. A gap between starts covers the
  limits known so far (for example, 60 a minute is a 1 s gap).
- Several runners on one host. The ledger lock still allows one.

## Depends on

`add-download-interrupts`, whose stop requirements already cover every download in flight.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-download`: "Files a run covers", "Pacing", "Free space before a download", and "Run exit
  code" follow the run's source. New requirements cover the order of result lines and stopping with
  downloads in flight.
- `download-ledger`: a run may hold several attempts in flight, for different files, with whole
  records and no interleaved lines.

## Impact

- Code: `lib/ledger/policy.mjs` and `lib/ledger/policy/uspto.mjs` (pacing fields),
  `lib/actions/download.mjs` (a bounded pool in place of the serial loop), `lib/odp.mjs` (listing
  gap from the policy), `lib/ledger.mjs` (appends serialized within the process),
  `lib/store/staging.mjs` (space held by downloads in flight).
- Docs: `docs/downloads.md`, `README.md`.
- No new dependencies.
