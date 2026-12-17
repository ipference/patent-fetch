# Proposal

## Why

`download` knows only the revisions (`_r1`, `_r2`) in the built-in catalog, taken from ODP's listing
on 2026-11-08. A scheduled run picks up each new weekly file but never a revision posted since, and
doesn't say which it missed. ODP posted 14 revisions in the first 10 months of 2026, one of them for
a week in 2023. The run usually has the answer in hand already: it fetches the product's live
listing whenever a file is missing.

## What Changes

- When a run fetches a product's listing, it also processes any revision in it that the catalog
  lacks, for the weeks in range. A found revision is checked, copied, or downloaded like any other
  file, after the catalog's files.
- A new flag, `--find-revisions`, fetches the listing of every product in range even when every file
  is held. It's how to check old weeks for late revisions. It works with `--check`.
- Stderr names the revisions found. The "revisions aren't known" notice appears on `download` only
  for products whose listing the run didn't fetch.

A run with every file held and no flag still makes no ODP request and needs no key.

Quota: a found revision is a new file with its own yearly count. It's one reserved attempt, under the
same cap and `--allow-repeat` rules. Listing calls aren't downloads.

## Out of scope

- `list`. It stays offline, with its catalog and its notice.
- Other unknown files in a listing. Only `_rN` revisions of the catalog's weeks are picked up.
- Refreshing the built-in catalog, or saving found revisions locally between runs.
- A file replaced under the same name. It's still flagged `changed` and left alone.
- Copying files that only a store knows about. That's for a later `sync` command.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-download`: which files a run covers, when it fetches listings, and the revision notice.

## Impact

- Code: `lib/catalog.mjs` (match listed names to revisions), `lib/actions/list.mjs` (the snapshot
  notice, separate from the rest), `lib/actions/download.mjs` (the run loop), `lib/progress.mjs` (one
  event), `bin/patent-fetch.mjs` (the flag and help).
- Docs: `README.md`, `docs/downloads.md`, `docs/development.md`.
- A `patch` changeset. No new dependencies, and no change to the ledger or store formats.
