# Proposal

## Why

One command should bring a disk store up to date, pulling from the S3 store what it holds and asking
ODP only for the rest. `download` with both stores nearly does this, with three gaps. It won't start
without `USPTO_API_KEY` even when S3 holds every file. It misses revisions only S3 holds (GitHub
Actions finds them with `--find-revisions`) unless it fetches an ODP listing. And grants and
applications take two runs.

## What Changes

- `USPTO_API_KEY` is needed only by a file that needs ODP: one no store holds, or one held with no
  record. With no key, such a file is reported `skipped` (`no-key`), the run goes on, and it exits 2.
  A run that finds every file in a store needs no key, and **no longer exits 1 up front without
  one**.
- A run lists each S3 store's folders for the range, as it already reads the disk store's, so a
  revision either store holds is covered. The "revision only in S3" case stops needing
  `--find-revisions`.
- `--type all` covers grants, then applications, in one run, for `download` and `list`.

With `PATENT_FETCH_STORES` set to the disk store, then the bucket, catching up is
`patent-fetch download --type all --env <file>`. It needs no key while the bucket is ahead, and
touches the ledger only when it sends a download.

Quota: unchanged. No new ODP request; a file still goes to ODP only when no store holds it. The new
S3 list requests cost no quota.

## Out of scope

- A separate `sync` command, and copying without the catalog's weeks.
- Making a store read-only. A run with both stores still uploads what only disk holds.
- Skipping the per-file S3 `HEAD` when the listing already shows the object.
- A stored manifest of a store's contents.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-download`: which files a run covers (stored revisions in any store, `--type all`), and when
  the API key is needed.
- `file-listing`: `--type all`.
- `file-stores`: listing an S3 store's folders.

## Impact

- Code: `lib/store/s3.mjs` (`names` with `ListObjectsV2`), `lib/actions/download.mjs` (key check per
  file, stored revisions from every store, per-type messages, `all`), `lib/actions/list.mjs` and
  `lib/catalog.mjs` (`all`), `bin/patent-fetch.mjs` (help).
- Tests: the fake S3 in `test/helpers.mjs` answers `ListObjectsV2`.
- Docs: `README.md`, `docs/downloads.md`.
- A `patch` changeset. Running with no key no longer exits 1 at the start, which a script could
  notice, but it still exits nonzero when a file needed the key. No new dependencies, and no change
  to the ledger or store formats.
