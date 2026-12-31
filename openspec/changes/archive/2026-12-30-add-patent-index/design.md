# Design

## Context

See proposal.md for why, and the specs for behavior. What shapes the approach:

- The store contract (`lib/store/store.mjs`) has no way to read or write anything but a bulk file:
  `get` and `put` take a store path and a `FileRecord`, and `put` never replaces. `names(dir)` lists
  one folder.
- S3 records are object metadata, so a zip's sha256 costs a `HEAD` (`probe`).
- `patent-splitter`'s `split({ source })` streams documents from a `Source` (`size` and ranged
  `read`), and `fileSource(path)` makes one from a local file. A 150 MB zip takes about 1.5 s. It
  throws on a document with no readable number, and doesn't check the zip's CRC-32.
- Each weekly zip holds one compressed stream, so reaching a document means reading up to it.

## Goals / Non-Goals

**Goals:**

- A weekly update on a runner with no disk store reads only the new zips.
- A lookup is one read per store, small enough to need no cache.
- A crash, a conflict, or a second run costs repeated work at worst, never a wrong index.

**Non-Goals:**

- Offsets, kind codes, or document hashes in the index. See "Runs, not documents".
- Range reads from S3. Indexing reads the whole zip anyway.

## Decisions

### Runs, not documents

One line per zip, holding runs of consecutive numbers by prefix. Measured on patent-splitter's id
files for 4,068 zips and 19.1M documents: 83,266 runs, 2.2 MB raw, 0.7 MB gzipped, parsed in about
10 ms.

- **One line per document:** about 209 MB gzipped with offsets, so it would need splitting into
  shards. Offsets wouldn't speed up extraction, since a zip's stream can't be entered midway.
- **SQLite:** `node:sqlite` isn't on every Node line in `engines`, and a remote file would still be
  read whole.
- **Kind codes in the run keys:** `B1` and `B2` alternate, so runs would break up. Numbers are
  nearly unique without them: `US11694774` (`B1` and `B9`) is the known exception among grants, and
  its two copies are listed by week.

`runs` uses the prefixes of the splitter's canonical `number`. Publication numbers have 11 digits
and share the empty prefix with utility grants, which have 8 at most, so they can't collide.

### The splitter as a dependency

`patent-splitter@^0.0.5`, imported with `await import()` inside the indexing code, so `download`,
`list`, and `find` never load it. For a `0.0.x` version, `^` allows only that exact version, so
every splitter update is a deliberate change here. The entry's `splitter` field is read from the
installed package's `package.json` (its `exports` allows it) with `import.meta.resolve` and
`readFile`.

It ships no `.d.ts`, and strict `tsc` rejects the import by default (TS7016). Setting
`"maxNodeModuleJsDepth": 4` in `tsconfig.json` makes `tsc` read its JSDoc types. Tried with this
repo's `tsc`: 4 works, 1 doesn't, and 3 fails now and then, depending on load order.

- **Copying the number parsing:** five formats plus known faults in the source files, kept in step by
  hand. Rejected.
- **An optional peer dependency:** saves 60 KB and makes `npx patent-fetch index` fail. Rejected.

### Two new store methods, for the index only

`Store` gains:

- `readIndex({ source, signal, stallMs })` → `{ bytes, version } | null`
- `writeIndex({ source, bytes, version, signal, stallMs })`, where `version` is what `readIndex`
  returned, or `null` for no index. It throws an error with code `ECHANGED` when the stored index is
  a different one.

They take a source, not a path, and get the path from a new `indexPath` in `layout.mjs`. So no caller
can replace a bulk file through them.

- **S3:** `version` is the `ETag` header exactly as the `GET` returned it, double quotes included,
  since `If-Match` needs them. The `PUT` sends `If-Match: <etag>`, or `If-None-Match: *` when there's
  no index yet, plus `x-amz-checksum-sha256`. A 412 (R2's answer, documented) or a 409 (which AWS S3
  can give to racing writes) becomes `ECHANGED`. R2 documents the check as atomic with the commit, so
  two racing writers can't both succeed against one `ETag`.
  The index is always a single-part upload, so its `ETag` is a hash of the body. An index changed and
  then changed back looks unchanged, which is harmless here: the bytes are the ones the run merged
  into, so it needs no version number or UUID in the file. The content type is
  `application/gzip` with no `Content-Encoding`, since `fetch` would decompress the body.
- **Disk:** `version` is the sha256 of the bytes. A write goes to a temp name beside the index, reads
  the index again, compares, and renames.

### Save by merging

The run keeps its changes per store as a map from zip to entry (or removal). A save is: read the
index, apply the changes, write. On `ECHANGED` it starts again, three times at most. Entries are
independent, one per zip, so merging needs no conflict rules.

This also covers a `PUT` that landed but whose answer was lost: the retry gets a 412, the next read
already holds the entries, and there's nothing left to write.

Saves happen every 50 zips and at the end, including after a `StopError` or the first Ctrl-C. A full
build saves about 80 times, one read and one write each.

- **Failing on a conflict:** the workflow's `concurrency` group makes one rare, but it would throw
  away good work. Rejected.

### Finding the zips to read

For each store: `names()` on each product's year folders, from the product's first year in `ERAS`
through its last (or this year). A new `parseName` in `catalog.mjs`, built from the existing
`NAME_DATE_RE`, gives a name's week and revision. `find` uses it to order copies, so weeks and
revisions aren't stored in the index.

Only names missing from the index are probed, for their sha256. `--redo` probes every zip. Those not
in need of a read cost a `HEAD`, or on disk a small read.

For each zip, oldest week first:

1. Probe it in each store that needs it.
2. Copy the entry when another store's index has it with the same sha256 and splitter version.
3. Otherwise read the first store's copy with the same sha256, going on to the next store's when it
   can't be read. Use `local(rel)` when the store has one, else `get` it into staging as
   `<file>.<run id>.index.part`, a name no other run or `download` uses, and hash it against the
   record. Staging must have room, by the existing `freeSpace`. Copies a killed run left there are
   deleted once they're a day old.
4. Build runs from the documents with `part: "patent"`: collect, sort, collapse.

Every copy, local or pulled, is hashed before it's read, because the splitter doesn't check CRCs. Of
200 one-bit changes to a small zip, it missed 107, and 2 of those gave wrong numbers. `download`
trusts a `held` file with less, but a wrong entry here would be copied to other stores. Hashing adds
about 5% to a build.

An error from the splitter, a hash mismatch, or a disk store's error on that file fails the zip. A
remote store's failure, or a staging directory that can't be used, ends the run.

### Numbers

`lib/patent-index/numbers.mjs` turns input into `{ number, type, kind }` or a `UsageError`. It checks
for a serial number (`NN/NNN,NNN`) before anything else, then a publication number, then a grant.
The 10-digit form (`2001011382`) can't be a grant, which has 8 digits at most.

It's our own code, not the splitter's `grantNumber`, which takes only clean source fields and would
make `find` load the splitter.

### Command and file names

`lib/actions/index-zips.mjs` avoids `index.mjs`, which reads as a module's entry point. Both commands
use the source `uspto`, with no `--source` flag, since it's the only one.

### Upstream cost

| Case                  | ODP quota | S3 requests                                                   |
| --------------------- | --------- | ------------------------------------------------------------- |
| `index`, nothing new  | None      | About 77 lists and 1 read                                     |
| `index`, each new zip | None      | 1 `HEAD`, and 1 `GET` unless a local store has the same bytes |
| `index`, each save    | None      | 1 `GET` and 1 conditional `PUT`                               |
| `index --redo`        | None      | 1 `HEAD` per zip, and 1 `GET` per zip read again              |
| `find`                | None      | 1 `GET`                                                       |

## Risks / Trade-offs

- [A splitter bug hides documents, as 0.0.4 did with 4,444] → Each entry records the version, and
  `index --redo` reads old ones again. It isn't automatic: on a runner, a splitter update would pull
  about 300 GB. Run it where there's a disk store, with both stores named, so the bucket's index is
  redone from local files.
- [Two runs on one disk store save in the same instant, and one's entries are lost] → The next run
  finds those zips missing and reads them again. A lock would leave stale files to clean up.
- [An S3-compatible service without `If-Match` on `PUT`] → It refuses the write, and the run stops
  with exit 2 rather than overwrite. R2, the target, documents `If-Match` and `If-None-Match: *` on
  `PutObject`. A service that ignores the header instead would overwrite, and the next run would add
  the lost entries back.
- [A hand-replaced zip leaves a stale entry] → Stores never replace files themselves, and `--redo`
  compares every sha256.
- [`gap` can be read as "withdrawn"] → The notice gives all three reasons.
- [`maxNodeModuleJsDepth` type-checks the splitter's JS with our settings] → It passes today, and
  its repo uses the same strict settings.

## Migration Plan

Nothing existing changes, and deleting the index file undoes it.

1. Release, then build both indexes on the machine with the disk store: `patent-fetch index` with
   both stores named. Estimated at about an hour, from disk.
2. Add a `patent-fetch index` step after the scheduled download, with the bucket as the only store.
