# Spec Delta

## ADDED Requirements

### Requirement: Revisions stored on disk

A run with a disk store SHALL also process each revision the catalog lacks, named
`<original>_r<N>.zip` for a catalog week in range, whose file or record is in its original's folder
there. It SHALL find them before any request, with or without `--check`, and give them the same
checks, copies, ledger rules, and result lines as any file in range. Other files in the store SHALL be
ignored.

#### Scenario: Copying a disk store to a new S3 store

- **GIVEN** every catalog file in range and `ipg240102_r1.zip` are on disk with records, and the
  catalog lacks that revision
- **WHEN** the user runs `patent-fetch download --year 2024 --store ./s --store s3://patents/raw`
- **THEN** every file, the revision included, is reported `copied`, no ODP request is made, and the
  exit code is 0

#### Scenario: Stored revision, offline check

- **WHEN** every file in range and a stored revision are held with records, and `--check` runs without
  `USPTO_API_KEY`
- **THEN** the revision is reported `held`, no request is made, and the exit code is 0

#### Scenario: Damaged stored revision

- **WHEN** a stored revision's size differs from its record
- **THEN** it's reported `bad` with reason `size`, and the exit code is 2

#### Scenario: Revision saved by hand

- **GIVEN** every catalog file is held, and a listed revision was saved at its store path with no record
- **WHEN** the user runs `download` without `--find-revisions`
- **THEN** the run fetches that product's listing and reports the revision `adopted`, with no download

#### Scenario: Record with no file

- **WHEN** a stored revision's record is on disk, its zip is gone, and `--check` runs
- **THEN** it's reported `missing`, and the exit code is 2

#### Scenario: Stored revision outside the range

- **WHEN** the disk store has a revision for a week outside the range
- **THEN** it gets no result line

#### Scenario: Revision only in S3

- **WHEN** only the S3 store holds a revision and the run fetches no listing
- **THEN** it gets no result line, and the run ends with the notice that later revisions weren't looked
  for

### Requirement: Next-run messages for a found revision

When a run stops on a revision it found only in a listing, a message saying the next run will copy
or check a file SHALL say `The next run with --find-revisions`.

#### Scenario: Failed upload of a found revision

- **WHEN** `ipg240102_r1.zip`, found in a listing, is downloaded and its S3 upload fails
- **THEN** the error ends `The next run with --find-revisions copies it with no download`

#### Scenario: Failed upload of a catalog file

- **WHEN** the S3 upload of `ipg240102.zip` fails
- **THEN** the error ends `The next run copies it with no download`

## MODIFIED Requirements

### Requirement: Files a run covers

`patent-fetch download` SHALL take `list`'s range flags (`--type`, `--country`, `--year`, `--from`,
`--to`) with the same defaults and usage errors, and SHALL process the same files `list` prints for
them, in the same order, one at a time. Any revisions found on disk or in a listing SHALL come after
them.

#### Scenario: One year of grants

- **WHEN** the user runs `patent-fetch download --year 2024 --store-dir ./s` and neither the store nor
  any listing it fetches has a revision the catalog lacks
- **THEN** the run covers exactly the files `patent-fetch list --year 2024` prints, in that order

#### Scenario: Bad range

- **WHEN** the user runs `patent-fetch download --year 24 --store-dir ./s`
- **THEN** stderr has an error starting `--year:`, nothing is requested, and the exit code is 1

### Requirement: Revisions found in a listing

When a run fetches a product's listing, it SHALL also process each revision in it, named
`<original>_r<N>.zip` for a catalog week of that product in range, that the catalog lacks. Each
revision SHALL be processed once, even when it's also on disk. Those waiting SHALL follow the
catalog's files, ordered by week, then revision number, and get the same checks, copies, ledger
rules, pacing, and result lines. Other listed files the catalog lacks SHALL be ignored.

#### Scenario: New revision of an earlier week

- **GIVEN** `ipg261124.zip` is held, `ipg261201.zip` is missing, and the listing has both and
  `ipg261124_r1.zip`, which the catalog lacks
- **WHEN** the user runs `patent-fetch download --from 2026-11-24 --to 2026-12-01 --store-dir ./s`
- **THEN** the result lines are `ipg261124.zip` `held`, `ipg261201.zip` `downloaded`, then
  `ipg261124_r1.zip` `downloaded`, with `date` `2026-11-24`

#### Scenario: Revision already held

- **WHEN** a found revision is held in every store with a record
- **THEN** it's reported `held` once and no download is sent

#### Scenario: Stored and listed revisions together

- **WHEN** `ipg240102_r2.zip` is on disk with a record, and the listing fetched for a missing catalog
  file has `ipg240102_r1.zip` and `ipg240102_r2.zip`
- **THEN** the revisions' result lines are `ipg240102_r1.zip` `downloaded`, then `ipg240102_r2.zip`
  `held`

#### Scenario: Revision held in one store

- **WHEN** a found revision is held in the S3 store but not on disk
- **THEN** it's reported `copied`, with no download

#### Scenario: Revision outside the range

- **WHEN** the listing has a revision the catalog lacks for a week outside the range
- **THEN** it gets no result line and isn't downloaded

#### Scenario: Check mode

- **WHEN** a `--check` run finds a revision that no store holds
- **THEN** it's reported `missing`, nothing is downloaded, and the exit code is 2

#### Scenario: Other new file

- **WHEN** the listing has `ipg261124-errata.zip`
- **THEN** it's ignored

### Requirement: Revision messages

When a listing adds revisions to a run, stderr SHALL name them, except with `--quiet`. `download`
SHALL NOT print `list`'s catalog snapshot notice. Instead, when today is after the snapshot date, a
run that gets through its files SHALL end with a notice for each product in range whose listing it
didn't fetch, saying later revisions weren't looked for and naming `--find-revisions`.

#### Scenario: Revision found

- **WHEN** the `PTGRXML` listing adds `ipg261124_r1.zip` to a run
- **THEN** stderr has
  `patent-fetch: PTGRXML listing: 1 revision newer than the catalog: ipg261124_r1.zip`

#### Scenario: No listing fetched

- **WHEN** every file in range is held, no flag is given, and today is after the snapshot date
- **THEN** stderr has a notice naming the product, the snapshot date, and `--find-revisions`, and the
  exit code is 0

#### Scenario: Range that ended before the snapshot

- **WHEN** every 2023 file is held and `patent-fetch download --year 2023 --store-dir ./s` runs after
  the snapshot date
- **THEN** stderr has the same notice, and the exit code is 0

#### Scenario: Listing fetched

- **WHEN** a run fetches the listing of every product in range
- **THEN** stderr has no notice about unknown revisions

### Requirement: Unfinished revision warning

However a run ends, if it hasn't confirmed that a revision it found only in a listing is in every
store, stderr SHALL name each such revision once. Unless the run had `--find-revisions`, it SHALL say
to pass that flag with a range that includes the revision's week, and `--type application` for an
application.

#### Scenario: Revision left unfinished

- **WHEN** a run without `--find-revisions` stops, or ends, without confirming `ipg261124_r1.zip`,
  found for week 2026-11-24
- **THEN** stderr has
  `patent-fetch: ipg261124_r1.zip: not confirmed in every store; to check, pass --find-revisions with a range that includes 2026-11-24`

#### Scenario: Application revision left unfinished

- **WHEN** a `--type application` run without `--find-revisions` ends without confirming
  `ipa240104_r1.zip`
- **THEN** stderr has
  `patent-fetch: ipa240104_r1.zip: not confirmed in every store; to check, pass --type application --find-revisions with a range that includes 2024-01-04`

#### Scenario: Flag already given

- **WHEN** a run with `--find-revisions` ends without confirming `ipg261124_r1.zip`
- **THEN** stderr has `patent-fetch: ipg261124_r1.zip: not confirmed in every store`
