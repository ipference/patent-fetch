# Design

## Context

See proposal.md for why. In `lib/actions/download.mjs`:

- `download` throws for a missing key before opening the ledger, unless `--check`. `listingFor`
  throws the same `UsageError` when a check run needs a listing.
- `storedRevisions` reads `store.names?.(dir)` for every store, and only disk has `names`. Its result
  is filtered to names whose store path was in the folder read.
- The run's type comes from `rows[0]?.type` in three places: `storedRevisions`' call, `saveAt`, and
  the closing "not confirmed" warning. `listingFor` takes its `newRevisions` range from the first and
  last rows.

The S3 store's only list request today is the bucket check (`max-keys=1`).

## Goals / Non-Goals

**Goals:**

- `download --type all` with a disk store and the bucket, and no key, does a full catch-up when the
  bucket is ahead.
- Nothing changes for a run that has the key.

**Non-Goals:**

- Using the S3 listing to skip per-file `HEAD`s. Records live in object metadata, which a list
  doesn't return.

## Decisions

### The key is checked where it's used

Drop the up-front check. Two places need the key: `listingFor`, and `fetchFromOdp`, which is reached
only after a listing. So the per-file check happens once, where the loop decides it needs the
listing (`unrecorded.length > 0 || !recorded`). With no key, it reports the file `skipped`
(`no-key`) and moves on, instead of calling `listingFor`. `listingFor` keeps its throw as a guard for
`--find-revisions`, which is checked up front: that flag still exits 1 with no key, since the user
asked for listings.

The first `no-key` skip warns once: `USPTO_API_KEY: not set; files no store holds were skipped`.

- **Keep exiting 1 up front, add `--no-odp`:** rejected. The key's absence already says "don't ask
  ODP", and a flag would be one more thing to remember on the Mac.
- **Stop the run at the first file that needs the key:** rejected. A catch-up should copy everything
  it can, then say what's left.

The ledger is still opened up front when it's on. It only writes on an attempt, and its lock files
are gitignored in the ledger repo, so a run that sends no download leaves the repo clean.

### S3 `names` with `ListObjectsV2`

`s3.mjs` implements `names(dir)`: `GET ?list-type=2&prefix=<prefix>/<dir>/&delimiter=/`, following
`NextContinuationToken`, through `send` and `withRetry`. It parses `<Key>` and
`<NextContinuationToken>` with regexes and decodes the five XML entities: about 20 lines, no XML
package. It strips the prefix to return bare file names, as disk's `readdir` does. 404 and 403
reuse the bucket check's messages, so they move into a shared helper.

`storedRevisions` already calls `names` on every store and needs no change beyond the type. S3 objects
have no `.json` siblings, so the `.json` stripping does nothing there. The `Store` doc comment drops
"without a request".

**Cost:** one request per folder in range per 1,000 keys. A year folder holds about 52 objects, so
`--type all` over every year is about 75 requests, on R2 Class A operations (a few cents per 10,000,
and within the free tier). No ODP request and no quota.

- **List each product's whole prefix instead of each year:** fewer requests for a full range, more
  bytes for a one-week range. Per folder matches disk and the existing code, so it was kept.

### `--type all`

`list()` accepts `all` and returns the grant rows, then the application rows (`catalogFiles` for each
type, concatenated). Each row already has its own `type`.

In `download`, the type follows each file, not the run:

- `storedRevisions` groups by product already. It takes each product's type from the catalog
  (export `TYPE_BY_PRODUCT` from `lib/catalog.mjs`).
- `listingFor`'s `newRevisions` uses the product's type and the range bounds.
- `saveAt` and the closing warning use the file's type. The closing warning prints one line per type,
  so `--type application` is suggested only for applications.
- Queue order is all grant rows, then grant revisions, then application rows, then their revisions,
  so "revisions after each type's files" holds. The queue iterates per type.

### Upstream cost

| Case                                              | Cost                                                            |
| ------------------------------------------------- | --------------------------------------------------------------- |
| File held in any store with a record              | None. Copied from a store when another lacks it                 |
| File in no store, or held with no record, key set | As today: the product's listing, then a capped download attempt |
| Same, no key                                      | None. `skipped` (`no-key`)                                      |
| S3 folder listing                                 | No ODP request. One S3 request per folder per 1,000 keys        |

## Risks / Trade-offs

- [A script that relied on exit 1 for a missing key now sees exit 2 after a partial run] → Exit 2
  already means "stopped for you to act", and stderr names the variable. Noted in the changeset.
- [A run on the Mac with the key set can download what Actions would have] → As today. ODP is asked
  only when no store holds the file, and the ledger counts it. Leave the key unset on the Mac to make
  it read only from the bucket.
- [S3 listing adds requests to every run with an S3 store, including Actions'] → About 2 per run
  for Actions' weekly range. `find-stored-revisions` deferred this for cost; it's small.
- [A stale store revision whose original's week is outside the range] → Ignored, as on disk today.

## Migration Plan

None. On the Mac: set `PATENT_FETCH_STORES=<disk store>,s3://ipa-patents-bulk/raw` and the S3
variables in an env file, and run `patent-fetch download --type all --env <file>`.
