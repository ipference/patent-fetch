# Design

## Context

See proposal.md for why. In `lib/actions/download.mjs`, `queue()` yields the catalog's rows, then
`found`, which only `listingFor` fills. `newRevisions` in `lib/catalog.mjs` turns a product's file
names into catalog rows, and doesn't care where the names came from. A `Store` can probe one path but
can't list what it holds.

## Goals / Non-Goals

**Goals:**

- A revision on disk is as visible to a run as a catalog file.
- A fully recorded range still works offline, with no key.

**Non-Goals:**

- A general store listing or `sync`.

## Decisions

### Read the disk store's folders, with an optional store method

Add an optional `names(dir)` to `Store`: the file names in one store folder, `[]` when the folder
doesn't exist, and a `StopError` when it can't be read. Only disk has it. Before any request, the run
reads each folder its rows use (about one per product and year), strips `.json` from record names,
and passes the names to `newRevisions`. It keeps a row only if its own store path is in the folder
that was read, so a file in the wrong year isn't mistaken for a missing one.

- **Probe `_r1`, `_r2`, ... for every week:** rejected. It's thousands of extra probes, and a gap in
  the numbers hides the rest.
- **Keep an index of found revisions:** rejected. It's new state that can drift from the store.
- **List S3 too:** deferred. `ListObjectsV2` per folder would work, but adds requests to every run
  for a case `--find-revisions` already covers.

Zips with no record count too, so a capped revision saved by hand is adopted by a plain run, as
the docs already say.

### One queue, no duplicates

Stored revisions go into `found` first. `listingFor` adds only names not already seen, then sorts
what's still waiting by week and revision number. If adopting a stored revision is what triggers the
listing, newly found ones are sorted among those still waiting, and may follow a later one already
processed.

The "revisions newer than the catalog" line names only what the listing added.

### Only listing-found revisions get `--find-revisions` advice

A later plain run sees a stored revision on its own. So `isFound`, `unfinished`, and their hints
apply only to revisions that came from a listing. For those, the flag is always correct advice, even
once the file is on disk.

The three messages that state what the next run does get the flag. Hints such as `run again to
continue` don't: `discover-revisions` chose one closing warning over changing each of them.

### Base the notice on today's date

The snapshot's age decides whether unknown revisions can exist, not the range. In practice every
fully held run now prints one line per product. The exit code doesn't change.

### Upstream cost

| Case                                        | Cost                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| Stored revision with a record               | None                                                                       |
| Stored revision with no record              | The product's listing, about 14 pages, once per run. Not a download        |
| Record on disk, zip gone, in another store  | None. It's copied                                                          |
| Record on disk, zip gone, in no other store | The listing, then one download attempt, reserved and capped under its name |

## Risks / Trade-offs

- [Deleting a revision's zip but not its record makes the next run download it] → Same as a catalog
  file. The ledger's cap applies, and `--check` reports it `missing` first.
- [A stray `_rN.zip` that ODP doesn't list is `skipped` (`unlisted`) and exits 2] → Same as a catalog
  file, and better than ignoring a file nobody can account for.
- [A keyless `--check` now exits 1 when a stored revision has no record] → Same as an unrecorded
  catalog file: it can't be judged without the listing.
- [The notice becomes routine] → It's one line, and true.
