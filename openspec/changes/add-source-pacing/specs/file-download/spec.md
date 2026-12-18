# Spec Delta

## MODIFIED Requirements

### Requirement: Files a run covers

`patent-fetch download` SHALL take `list`'s range flags (`--type`, `--country`, `--year`, `--from`,
`--to`) with the same defaults and usage errors, and SHALL process the same files `list` prints for
them. Files SHALL start in that order, with no more in flight at once than the source's
concurrency. For `uspto` that is one at a time. Any revisions found in a store or in a listing SHALL
come after each type's files. `--type all` SHALL cover grants, then applications, in one run with
one summary and one exit code.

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

#### Scenario: Concurrency of three

- **WHEN** a source allows three downloads at once and a run has five files to download
- **THEN** the files start in `list` order, and no more than three are in flight at any time

### Requirement: Pacing

Download requests SHALL start at least the source's download gap apart, and listing page requests
at least its listing gap apart. No more downloads SHALL be in flight than the source's concurrency,
and a file SHALL never have two attempts in flight. For `uspto`, the gaps are 5 s and 1 s, and
every request is sent one at a time.

#### Scenario: Two downloads

- **WHEN** a `uspto` run downloads two files
- **THEN** the second download request starts at least 5 s after the first, and after the first
  has finished

#### Scenario: Gap with concurrency

- **WHEN** a source allows three downloads at once with a 1 s gap, and a run downloads three files
- **THEN** each download request starts at least 1 s after the one before, without waiting for it
  to finish

### Requirement: Free space before a download

Before reserving a download, the run SHALL check that the staging directory's filesystem, and the
store's if it's a different one, has at least the listing's `fileSize` plus 256 MiB free, plus the
listed sizes of downloads still in flight. If not, the file SHALL be reported `skipped` with reason
`no-space`, with nothing reserved or sent, and the run SHALL go on and exit 2 at the end.

#### Scenario: Not enough room

- **WHEN** staging has 1 GiB free and the file's listed size is 2 GiB
- **THEN** it's reported `skipped` with reason `no-space`, the ledger gains no record, and nothing
  is sent

#### Scenario: Room taken by a download in flight

- **WHEN** staging has 3 GiB free, a 2 GiB download is in flight, and the next file is 1 GiB
- **THEN** the next file is reported `skipped` with reason `no-space`, and nothing is sent for it

### Requirement: Per-file results

Each file SHALL produce one JSON line on stdout when it's resolved, with `date`, `product`, `file`,
`path` (relative to the store directory), `state`, and `reason` when there is one. `state` is one of
`held`, `adopted`, `downloaded`, `copied`, `missing`, `adoptable`, `bad`, `refused`, or `skipped`. Lines come
in the order files resolve, which can differ from `list` order when downloads overlap. A one-line
summary of counts by state, ending with the run's total time, SHALL go to stderr, including when
the run stops.

#### Scenario: A downloaded file

- **WHEN** `ipg240102.zip` is downloaded
- **THEN** stdout gains
  `{"date":"2024-01-02","product":"PTGRXML","file":"ipg240102.zip","path":"uspto/ptgrxml/2024/ipg240102.zip","state":"downloaded"}`

#### Scenario: A copied file

- **WHEN** `ipg240102.zip` is held on disk and uploaded to the run's S3 store
- **THEN** its line has `state` `copied`

#### Scenario: A refused file

- **WHEN** the ledger refuses a file for `quota-cap`
- **THEN** its line has `state` `refused` and `reason` `quota-cap`

#### Scenario: Summary with time

- **WHEN** a run downloads 2 files and holds 50, taking 4 minutes 12 seconds
- **THEN** the last stderr line is `patent-fetch: 2 downloaded, 50 held in 4m12s`

#### Scenario: Overlapping downloads finish out of order

- **WHEN** two downloads overlap and the second file finishes first
- **THEN** the second file's line comes before the first's

### Requirement: Run exit code

A run SHALL exit 0 only when every file in range is `held`, `adopted`, `downloaded`, or `copied`. A file that
is `bad`, `refused`, or `skipped` SHALL let the run continue and make it exit 2 at the end. A stop
SHALL start no new file, let downloads in flight finish, and then exit 2, leaving files not started
without a line. A ledger refusal that stops the run still gets its `refused` line; a failed download
gets none, and its stop message names the file. A downloaded file whose copy to a store fails still
gets its `downloaded` line before the stop.

#### Scenario: All done

- **WHEN** every file in range ends `held`, `adopted`, `downloaded`, or `copied`
- **THEN** the exit code is 0

#### Scenario: One bad file

- **WHEN** one file is `bad` and the rest are `held`
- **THEN** every file gets a line and the exit code is 2

#### Scenario: Upload fails after a download

- **WHEN** `ipg240102.zip` is downloaded and stored on disk, and its upload to the S3 store fails
- **THEN** stdout has its `downloaded` line, stderr names the file and the S3 store, and the exit
  code is 2

#### Scenario: Stop with another download in flight

- **WHEN** one download fails with HTTP 500 while another is in flight
- **THEN** the other finishes and gets its line, no new file starts, and the exit code is 2
