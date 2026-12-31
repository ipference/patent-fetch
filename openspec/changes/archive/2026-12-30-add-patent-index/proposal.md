# Proposal

## Why

A store holds thousands of weekly zips, and nothing says which one holds a given patent. Finding it
means guessing the week from the number, then opening zips, and a revised week has more than one
copy. An index kept in the store answers that with one small read, on any machine that can reach the
store.

Patents are numbered in issue order, so each zip holds a few nearly unbroken runs of numbers. Storing
runs instead of numbers keeps the index small: over 4,068 zips and 19.1M documents (measured
2026-12), it's 83,000 runs, about 0.7 MB gzipped.

## What Changes

- **`patent-fetch index`** creates or updates the index in each store of the run.
  - It lists the store's grant and application zips and reads only those the index lacks, so a rerun
    catches up. A run that finds nothing new opens no zip and writes nothing.
  - It needs only the store. A runner with no disk store pulls one zip at a time into staging, and
    deletes it once read.
  - With several stores, each zip is read from the first store that holds the same bytes, by the
    record's sha256. The first build for a bucket can so read from a local disk store.
  - It saves as it goes, so a stopped run keeps its progress.
  - A zip that can't be indexed is reported and left out, never partly indexed. The rest go on, and
    the run exits 2.
  - `--check` reports the zips that aren't indexed and changes nothing.
  - `--redo` reads again the zips an older `patent-splitter` read, or whose stored bytes changed. It
    isn't automatic, since from a bucket it can mean pulling everything.
  - An entry whose zip is gone from the store is removed, with a notice.
- **`patent-fetch find <number>...`** prints a JSON array on stdout with every zip that holds each
  number, and which of the run's stores hold it. It reads each store's index and opens no zip.
- **The index is one file per source in the store.** For each zip it records the store path, the
  sha256, the `patent-splitter` version that read it, and its runs of numbers. The version is there
  because a splitter fix can change which documents a zip is known to hold.
- **Stores can replace the index, and only the index.** In S3, the write succeeds only if
  the index hasn't changed since it was read. If it has, the run merges its entries in and tries
  again. Zips and their records are
  still never replaced.

### Numbers

- `find` accepts the usual ways to write a number: `11,641,973`, `US 11641973 B2`, `D0452599`,
  `Re. 28,671`, `2001/0011382`, `US20010011382A1`, and the 10-digit `US2001011382`.
- An application serial number (`14/123,456`) is refused with a message saying which number to use
  instead, since the bulk files aren't numbered that way.
- Reissues, designs, plants, statutory invention registrations, and defensive publications are found
  by their own numbers.
- The index holds no kind codes, so `find` ignores one in the input and says so on stderr.

### More than one copy

`find` lists every copy, best first:

- **A revised week:** the highest revision that holds the number, then the older ones. A number that
  a revision dropped is still found in the older zip, and the output names the newer zip that lacks
  it.
- **Different weeks:** the earliest week first. These are rare: 21 grants from 1987 are reprinted in
  a later week, where the first copy is the good one, and a corrected grant (`B9`) shares its
  number with the original, where both are wanted.

### Not found

A number in no indexed zip is reported as one of these, and the command exits 2:

- in a gap between indexed numbers, so it may have been withdrawn or never issued
- outside the numbers indexed so far

When the store holds zips that aren't indexed, `find` can't tell from the index alone, so the message
points to `index --check`.

Quota: none. Neither command contacts ODP, needs `USPTO_API_KEY`, or touches the ledger.

## Out of scope

- Getting the document itself. `find --extract` is a likely next change and needs nothing more in the
  index: each zip holds its documents in one compressed stream, so a stored offset wouldn't save
  reading up to it.
- Searching by anything but number, such as title, assignee, or text.
- Linking a reissue to its original patent, or an application to its grant. Both need the
  documents' contents parsed.
- Saying whether two copies differ, or confirming a kind code.
- A withdrawn-patent list.
- Indexing as part of `download`. A scheduled job runs `index` after it.

## Capabilities

### New Capabilities

- `patent-index`: building, updating, and checking the index, its format, and looking up numbers:
  accepted forms, the order of copies, and numbers not found.

### Modified Capabilities

- `file-stores`: where the index sits in a store, replacing it only when it's unchanged, and
  limiting "No overwrite in S3" to bulk files.
- `cli`: `index` and `find` take `--env`.

## Impact

- **First runtime dependency: `patent-splitter`.** It reads each USPTO format's document numbers,
  including known faults in the source files, which is far more than 20 lines to copy. It has the same
  maintainer, no dependencies of its own, a 60 KB install, and a Node range that covers ours. It's
  loaded only by `index`. The "no runtime deps" line in `openspec/config.yaml` changes to match.
- **Code:** new `lib/actions/index-zips.mjs`, `lib/actions/find.mjs`, and `lib/patent-index/`. The
  store contract, `lib/store/disk.mjs`, and `lib/store/s3.mjs` gain reading and replacing the index.
  `bin/patent-fetch.mjs` gains both commands.
- **S3 requests per `index` run:** one list per product and year folder, one read of the index, a
  check and a read per new zip, and a read and a conditional write per save. `find` is one read.
- **Time:** reading a local zip takes 0.2 to 1.5 seconds, so a full first build from disk is
  estimated at about an hour, and a weekly update is mostly the download from the store.
- **Docs:** `README.md` and a new `docs/index.md`, with an example scheduled job.
- A `patch` changeset. Existing commands and stored files don't change.
