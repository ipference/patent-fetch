# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: Revisions stored on disk`
- TO: `### Requirement: Revisions held in a store`

## MODIFIED Requirements

### Requirement: Files a run covers

`patent-fetch download` SHALL take `list`'s range flags (`--type`, `--country`, `--year`, `--from`,
`--to`) with the same defaults and usage errors, and SHALL process the same files `list` prints for
them, in the same order, one at a time. Any revisions found in a store or in a listing SHALL come
after each type's files. `--type all` SHALL cover grants, then applications, in one run with one
summary and one exit code.

#### Scenario: One year of grants

- **WHEN** the user runs `patent-fetch download --year 2024 --store-dir ./s` and neither the store nor
  any listing it fetches has a revision the catalog lacks
- **THEN** the run covers exactly the files `patent-fetch list --year 2024` prints, in that order

#### Scenario: Bad range

- **WHEN** the user runs `patent-fetch download --year 24 --store-dir ./s`
- **THEN** stderr has an error starting `--year:`, nothing is requested, and the exit code is 1

#### Scenario: Both types

- **WHEN** the user runs `patent-fetch download --type all --year 2024 --store-dir ./s`
- **THEN** the run covers the 2024 grant files, then the 2024 application files, and stderr ends
  with one summary

### Requirement: API key

The API key SHALL come only from `USPTO_API_KEY`, and SHALL be needed only for a file that needs a
listing or a download. Without it, such a file SHALL be reported `skipped` with reason `no-key`, and
the run SHALL go on and exit 2 at the end, naming the variable once on stderr. The key SHALL be sent
only to the API host, never to a redirect's signed URL, and SHALL never appear in output.

#### Scenario: No key

- **WHEN** `patent-fetch download --year 2024 --store-dir ./s` runs without `USPTO_API_KEY`, and
  `ipg240109.zip` is in no store
- **THEN** it's reported `skipped` with reason `no-key`, no ODP request is made, stderr names
  `USPTO_API_KEY` once, and the exit code is 2

#### Scenario: No key, every file in a store

- **WHEN** a run with `--store ./s --store s3://patents/raw` has no `USPTO_API_KEY`, and every file in
  range is held with a record on disk or in S3
- **THEN** files only S3 holds are reported `copied`, the rest `held`, no ODP request is made, and the
  exit code is 0

#### Scenario: No key, a file saved by hand

- **WHEN** a run without `USPTO_API_KEY` reaches a file held on disk with no record
- **THEN** it's reported `skipped` with reason `no-key`, it's left in place with no record, and the
  run goes on

### Requirement: Check mode

`download --check` SHALL send no download, copy nothing between stores, and write no records or
staging files. It SHALL fetch listings as a download run does, needing `USPTO_API_KEY` only then; a
listing 429 still writes the ledger's `block`. Files are reported `held`, `adoptable`, `missing`,
`bad`, or `skipped`, and `held` means held in every store of the run. It SHALL exit 0 only when
every file is `held`.

#### Scenario: Complete set

- **WHEN** every file in range is held with a record
- **THEN** each is reported `held`, no ODP request is made, no API key is needed, and the exit code
  is 0

#### Scenario: Gaps

- **WHEN** one file is missing and one held file has no record but passes its checks
- **THEN** they're reported `missing` and `adoptable`, nothing is written or downloaded, and the
  exit code is 2

#### Scenario: Key needed for a listing

- **WHEN** a file in range has no record and `USPTO_API_KEY` isn't set
- **THEN** it's reported `skipped` with reason `no-key`, stderr names `USPTO_API_KEY`, no ODP request
  is made, and the exit code is 2

### Requirement: Revisions held in a store

A run SHALL also process each revision the catalog lacks, named `<original>_r<N>.zip` for a catalog
week in range, whose file or record is in its original's folder in any of the run's stores. It SHALL
find them before any ODP request, with or without `--check`, and give them the same checks, copies,
ledger rules, and result lines as any file in range. Other files in a store SHALL be ignored.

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

- **GIVEN** every catalog file in range is on disk and in S3 with records, and only S3 holds
  `ipg261124_r1.zip`, which the catalog lacks
- **WHEN** the user runs `patent-fetch download --store ./s --store s3://patents/raw` without
  `USPTO_API_KEY`
- **THEN** the revision is pulled to disk and reported `copied`, no ODP request is made, and the exit
  code is 0
