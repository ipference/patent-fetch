# Tasks

## 1. Dependency

- [x] 1.1 Add `patent-splitter@^0.0.5` to `dependencies`, set `"maxNodeModuleJsDepth": 4` in
      `tsconfig.json`, and update the "no runtime deps" line in `openspec/config.yaml`; verify
      `npm run check:types` passes, and that a scratch import of `split` has typed documents (assigning
      `doc.number` to a number fails)
- [x] 1.2 `npm run check` passes

## 2. The index in a store

- [x] 2.1 Add `indexPath({ source })` to `lib/store/layout.mjs`, and `readIndex` and `writeIndex` to
      the `Store` typedef in `lib/store/store.mjs`, with the `ECHANGED` code; verify
      `npm run check:types`
- [x] 2.2 Implement both in `lib/store/disk.mjs` (temp file, compare, rename); verify tests in
      `test/store.test.mjs` for the path, a missing index, and that a failed write leaves the old
      index and no temp file
- [x] 2.3 Teach `fakeS3` in `test/helpers.mjs` `If-Match` (412 when the quoted `ETag` differs or the
      key is gone); verify `test/s3-store.test.mjs` still passes
- [x] 2.4 Implement both in `lib/store/s3.mjs` with `send` and `withRetry`; verify tests in
      `test/s3-store.test.mjs` for the key under a prefix, `If-Match` (the `ETag` as returned,
      quotes included) and `If-None-Match: *` headers, two writes against one `ETag` with one
      refused, 412 and 409 as `ECHANGED`, a 500 then 200 retry, and no `Content-Encoding`
- [x] 2.5 Cover both stores in `test/store-contract.test.mjs`: write, read back, replace, and refuse
      a stale version; verify it passes for disk and S3
- [x] 2.6 Update "Stores" in `docs/development.md` for the two methods; verify it matches the typedef
- [x] 2.7 `npm run check` passes

## 3. The index itself

- [x] 3.1 Add `parseName` to `lib/catalog.mjs` (week and revision number from a file name) and use it
      in `catalogPath`; verify tests in `test/catalog.test.mjs` for all five name forms, `_r2`, and a
      name that isn't a weekly file
- [x] 3.2 Add `lib/patent-index/runs.mjs` (numbers to runs, and lookup in runs); verify tests in
      `test/patent-index.test.mjs` with the spec's example, repeats, unsorted input, and an empty list
- [x] 3.3 Add `lib/patent-index/format.mjs` (parse, validate, and write the gzipped JSON lines);
      verify tests for literal lines, order by path, a round trip, bad gzip, a bad line, and `v` 2,
      each with its `StopError` text
- [x] 3.4 Add `lib/patent-index/read-zip.mjs` (local zip to an entry, importing the splitter lazily,
      with its version); verify tests on small APS, `ipg`, and `ipa` zips made with `test/zips.mjs`
      for literal runs and `docs`, a sequence listing, a document with no number, and a truncated zip
- [x] 3.5 `npm run check` passes

## 4. `index`

- [x] 4.1 Add `lib/actions/index-zips.mjs`: list each store's folders, read only missing zips, and
      merge and save every 50 and at the end; verify tests in `test/index-zips.test.mjs` for a first
      build, catching up, nothing new (no write), a revision the catalog lacks, ignored files, a
      removed zip, a failed zip among good ones, no record, and saves at 50 zips
- [x] 4.2 Add several stores and pulling: the source by sha256, copied entries, staging, the hash
      check, and cleanup; verify tests with `fakeS3` that a zip on disk isn't pulled, differing bytes
      are read separately, a mismatched pull fails, staging ends empty, and no staging directory
      exits 1 with no request
- [x] 4.3 Merge and retry on `ECHANGED`; verify tests for another run's entry kept, a lost `PUT`
      answer, and a stop after three conflicts
- [x] 4.4 Add `--check` and `--redo`; verify tests for `unindexed` lines and exit 2, no writes, the
      old-splitter notice, a redo resumed halfway, a changed sha256, and the two flags together
- [x] 4.5 Handle signals with `withStop`, and save after a `StopError`; verify tests with
      `fakeSignals` for one Ctrl-C (saved, exit 2), a second (stops at once), and a bucket that fails
      partway while the disk index is saved
- [x] 4.6 Add the `index` command to `bin/patent-fetch.mjs` with help, `--env`, `--timestamps`, JSON
      lines, and the summary; verify `test/cli.test.mjs` for help, literal output, and exit codes with
      no `USPTO_API_KEY`
- [x] 4.7 Write `docs/index.md` (building, updating, `--check`, `--redo`, the format, and a scheduled
      job after `download`), and list `index` under commands that take `--env` in `.env.example`;
      verify the commands match `index --help`
- [x] 4.8 `npm run check` passes

## 5. `find`

- [x] 5.1 Add `lib/patent-index/numbers.mjs`; verify tests in `test/patent-numbers.test.mjs` for every
      form in the spec, plus `T964006`, a slash form needing padding (`2001/11382`), a 9-digit number,
      a serial number, `EP1234567B1`, `D0`, and an empty string
- [x] 5.2 Add `lib/actions/find.mjs`: read each store's index, merge copies, order them, and work out
      `absentFrom` and `status`; verify tests in `test/find.test.mjs` for the revised week, the 1987
      reprint, two stores, a dropped number, one restored by `_r2`, a gap, a gap across publication
      years (`outside`), one store with no index, and none
- [x] 5.3 Add the `find` command to `bin/patent-fetch.mjs` with a repeatable `<number>` positional
      (extend `checkPositionals`), help, and `--env`; verify `test/cli.test.mjs` for literal JSON, the
      kind code notice, exit 0, 1, and 2, no number, and a refused number with empty stdout
- [x] 5.4 Document `find` in `docs/index.md` and add short `index` and `find` sections to
      `README.md`; verify the examples run against a small store as written
- [x] 5.5 `npm run check` passes

## 6. Release and real data

- [x] 6.1 Add a `patch` changeset with `npx changeset` for `index`, `find`, and the new dependency;
      verify the file is in `.changeset/`
- [x] 6.2 Index a scratch disk store of about 10 real zips copied from a local store, covering every
      format and a revised week (`ipg230509`, `ipg230509_r1`); verify `find 11641973` lists `_r1`
      first, and every entry's `docs` matches patent-splitter's count for that zip
- [x] 6.3 `npm run check` passes

## Workflow follow-up

- Ryan builds both real indexes from the machine with the disk store.
- Add the `index` step to the ledger repo's scheduled workflow after a release.
- Archive the change after review.
