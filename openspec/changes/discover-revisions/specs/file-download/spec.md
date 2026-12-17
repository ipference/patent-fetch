# Spec Delta

## ADDED Requirements

### Requirement: Revisions found in a listing

When a run fetches a product's listing, it SHALL also process each revision in it, named
`<original>_r<N>.zip` for a catalog week of that product in range, that the catalog lacks. They SHALL
follow the catalog's files, ordered by week, then revision number, and get the same checks, copies,
ledger rules, pacing, and result lines. Other listed files the catalog lacks SHALL be ignored.

#### Scenario: New revision of an earlier week

- **GIVEN** `ipg261124.zip` is held, `ipg261201.zip` is missing, and the listing has both and
  `ipg261124_r1.zip`, which the catalog lacks
- **WHEN** the user runs `patent-fetch download --from 2026-11-24 --to 2026-12-01 --store-dir ./s`
- **THEN** the result lines are `ipg261124.zip` `held`, `ipg261201.zip` `downloaded`, then
  `ipg261124_r1.zip` `downloaded`, with `date` `2026-11-24`

#### Scenario: Revision already held

- **WHEN** a found revision is held in every store with a record
- **THEN** it's reported `held` and no download is sent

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

### Requirement: Find revisions flag

`download --find-revisions` SHALL fetch the listing of every product in range before processing any
file, even when every file is held with a record. It SHALL work with `--check`, and need
`USPTO_API_KEY` either way. An empty range SHALL fetch nothing.

#### Scenario: Complete range with a late revision

- **GIVEN** every catalog file for 2023 is held and the listing has a 2023 revision the catalog lacks
- **WHEN** the user runs `patent-fetch download --year 2023 --find-revisions --store-dir ./s`
- **THEN** every catalog file is reported `held` and the revision is reported `downloaded`

#### Scenario: Held file replaced upstream

- **WHEN** `--find-revisions` is given and a held file's listed size or date differs from its record
- **THEN** it's reported `bad` with reason `changed`, and nothing is downloaded for it

#### Scenario: No key

- **WHEN** `--check --find-revisions` runs without `USPTO_API_KEY`
- **THEN** stderr names `USPTO_API_KEY`, nothing is requested, and the exit code is 1

### Requirement: Revision messages

When a listing adds revisions to a run, stderr SHALL name them, except with `--quiet`. `download`
SHALL NOT print `list`'s catalog snapshot notice. Instead, when a range ends after the snapshot date,
a run that gets through its files SHALL end with a notice for each product in range whose listing it
didn't fetch, saying later revisions weren't looked for and naming `--find-revisions`.

#### Scenario: Revision found

- **WHEN** the `PTGRXML` listing adds `ipg261124_r1.zip` to a run
- **THEN** stderr has
  `patent-fetch: PTGRXML listing: 1 revision newer than the catalog: ipg261124_r1.zip`

#### Scenario: No listing fetched

- **WHEN** every file in a range ending after the snapshot date is held and no flag is given
- **THEN** stderr has a notice naming the product, the snapshot date, and `--find-revisions`, and the
  exit code is 0

#### Scenario: Listing fetched

- **WHEN** a run fetches the listing of every product in range
- **THEN** stderr has no notice about unknown revisions

### Requirement: Unfinished revision warning

However a run ends, if a revision it found isn't in every store, stderr SHALL name each such revision
once and say to pass `--find-revisions` on the next run.

#### Scenario: Revision left unfinished

- **WHEN** a run stops, or ends, with found revision `ipg261124_r1.zip` not in every store
- **THEN** stderr has
  `patent-fetch: ipg261124_r1.zip: not finished; pass --find-revisions on your next run, or it may miss it`

## MODIFIED Requirements

### Requirement: Files a run covers

`patent-fetch download` SHALL take `list`'s range flags (`--type`, `--country`, `--year`, `--from`,
`--to`) with the same defaults and usage errors, and SHALL process the same files `list` prints for
them, in the same order, one at a time. Any revisions found in a listing SHALL come after them.

#### Scenario: One year of grants

- **WHEN** the user runs `patent-fetch download --year 2024 --store-dir ./s` and no listing it fetches
  has a revision the catalog lacks
- **THEN** the run covers exactly the files `patent-fetch list --year 2024` prints, in that order

#### Scenario: Bad range

- **WHEN** the user runs `patent-fetch download --year 24 --store-dir ./s`
- **THEN** stderr has an error starting `--year:`, nothing is requested, and the exit code is 1

### Requirement: Listing calls only when needed

A run SHALL fetch a product's ODP listing only when a file in range from that product isn't held
with a record, or with `--find-revisions`, and at most once per product per run, reading every page
until a page is empty or adds no new file names. A listing call SHALL NOT be a download attempt.

#### Scenario: Every file recorded

- **WHEN** every file in range is held with a record and `--find-revisions` isn't given
- **THEN** the run makes no ODP request at all

#### Scenario: One unrecorded file

- **WHEN** two products are in range and only one has a file with no record
- **THEN** the run fetches only that product's listing, once

#### Scenario: Every file recorded, finding revisions

- **WHEN** every file in range is held with a record and `--find-revisions` is given
- **THEN** the run fetches each product's listing once
