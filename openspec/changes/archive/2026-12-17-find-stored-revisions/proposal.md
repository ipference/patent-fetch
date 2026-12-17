# Proposal

## Why

`download` sees a revision the catalog lacks only when the run fetches that product's listing. Once
every catalog file is held, no listing is fetched, so a revision an earlier run stored drops out of
sight: copying a disk store to a new S3 store leaves it behind and still exits 0. Several messages
also promise that a plain rerun will pick such a revision up.

## What Changes

- A run also covers revisions already on disk: any `<original>_rN.zip`, or its record, in the disk
  store for a week in range. They're checked, adopted, and copied like any other file.
- The "revisions weren't looked for" notice no longer depends on where the range ends. Late revisions
  are posted for old weeks too, so `--year 2023` gets it as well.
- For a revision found in a listing, the stop messages that say what the next run does name
  `--find-revisions`.
- The closing "not confirmed in every store" warning adds `--type application` when it applies, and
  drops its advice when `--find-revisions` was already given.
- The help and docs stop saying `download` covers only the files `list` prints.

A range with every file recorded, stored revisions included, still makes no ODP request and needs
no key.

Quota: nothing is downloaded that the rules don't already allow. A revision whose record is on disk
but whose zip is gone is fetched again unless another store holds it, as a catalog file is: one
reserved attempt under its own cap.

This narrows a limit set in `discover-revisions`, which left files only a store knows about to a
later `sync` command. Revisions of the catalog's weeks on disk are now covered; other files aren't.

## Out of scope

- Revisions held only in an S3 store. Finding them needs new list requests; the notice and
  `--find-revisions` cover them.
- Noticing that a stored revision is gone when both its zip and its record were deleted.
- Adding the flag to every "run again" hint. The closing warning covers those.
- `list`, its notice, and the built-in catalog.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-download`: which files a run covers, the revision notice, and the messages about revisions
  a run leaves unfinished.

## Impact

- Code: `lib/store/store.mjs` and `lib/store/disk.mjs` (list a folder's names),
  `lib/actions/download.mjs` (the queue and messages), `bin/patent-fetch.mjs` (help).
- Docs: `README.md`, `docs/downloads.md`.
- One more sentence in the branch's existing `patch` changeset. No new dependencies, and no change to
  the ledger or store formats.
