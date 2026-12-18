# file-listing Specification

## Purpose

Lists the weekly US full-text bulk files that cover a type and a date range, with a website URL
and a bare API URL for each, from a built-in catalog with no network calls.

## Requirements

### Requirement: Type and country

`list` SHALL take `--type grant|application|all`, defaulting to `grant`, and `--country`, defaulting
to `US`. `all` SHALL list every grant file in range, then every application file. `US` SHALL be the
only country accepted, in any case (`us` is `US`). Any other type or country is a usage error.

#### Scenario: Default type

- **WHEN** the user runs `patent-fetch list --year 2024`
- **THEN** only grant files are listed

#### Scenario: Applications

- **WHEN** the user runs `patent-fetch list --type application --year 2024`
- **THEN** only application files are listed

#### Scenario: Both types

- **WHEN** the user runs `patent-fetch list --type all --year 2024`
- **THEN** the 2024 grant files are listed, then the 2024 application files, each with its own
  `type`

#### Scenario: Country in lower case

- **WHEN** the user runs `patent-fetch list --country us --year 2024`
- **THEN** the files are listed with `country` `US`

#### Scenario: Unsupported country

- **WHEN** the user runs `patent-fetch list --country EP --year 2024`
- **THEN** stderr says only `US` is supported and the exit code is 1

### Requirement: Date range

`list` SHALL take either `--year YYYY`, or `--from` and `--to`, each optional. `--year Y` SHALL
mean `--from Y --to Y`. A missing `--from` SHALL mean the type's first week, and a missing `--to`
today. Combining `--year` with `--from` or `--to` is a usage error.

#### Scenario: Year

- **WHEN** the user runs `patent-fetch list --year 2024`
- **THEN** the files for weeks dated 2024-01-01 through 2024-12-31 are listed

#### Scenario: No range

- **GIVEN** today is 2026-11-12
- **WHEN** the user runs `patent-fetch list`
- **THEN** every grant file from 1976-01-06 through 2026-11-10 is listed

#### Scenario: Only an end

- **WHEN** the user runs `patent-fetch list --to 1976-01-13`
- **THEN** `pftaps19760106_wk01.zip` and `pftaps19760113_wk02.zip` are listed

#### Scenario: Year and from together

- **WHEN** the user runs `patent-fetch list --year 2024 --from 2023`
- **THEN** the exit code is 1

### Requirement: Date precision

`--from` and `--to` SHALL accept `YYYY`, `YYYY-MM`, or `YYYY-MM-DD`. `--from` SHALL mean the first
day of the period given and `--to` the last day. An invalid date, or a `--from` later than `--to`,
is a usage error.

#### Scenario: Month bounds

- **WHEN** the user runs `patent-fetch list --from 2024-03 --to 2024-06`
- **THEN** the files for weeks dated 2024-03-01 through 2024-06-30 are listed

#### Scenario: Invalid date

- **WHEN** the user runs `patent-fetch list --from 2024-13`
- **THEN** stderr names `--from` and the exit code is 1

#### Scenario: Reversed range

- **WHEN** the user runs `patent-fetch list --from 2024 --to 2023`
- **THEN** the exit code is 1

### Requirement: Range ends today

A range SHALL end no later than today's date in UTC. `--to` defaults to today, and a later `--to`
SHALL be clamped to today. A file dated today SHALL be listed, even though it may not be posted yet.
A range that starts after today SHALL print `[]` and a stderr notice, and exit 0.

#### Scenario: Open-ended range

- **GIVEN** today is 2026-11-12
- **WHEN** the user runs `patent-fetch list --from 2026-11`
- **THEN** grant files for 2026-11-03 and 2026-11-10 are listed and none later

#### Scenario: Starts after today

- **GIVEN** today is 2026-11-12
- **WHEN** the user runs `patent-fetch list --year 2027`
- **THEN** stdout is `[]`, stderr says the range starts after today, and the exit code is 0

#### Scenario: Future year

- **GIVEN** today is 2026-11-12
- **WHEN** the user runs `patent-fetch list --year 2026`
- **THEN** no file dated after 2026-11-12 is listed

### Requirement: Weekly files

`list` SHALL list one file for every issue week in the range: each Tuesday from 1976-01-06 for
grants, and each Thursday from 2001-03-15 for applications. A week's date is the date in its file
name.

#### Scenario: Grant weeks

- **WHEN** the user runs `patent-fetch list --from 2024-01-01 --to 2024-01-31`
- **THEN** exactly five grant files are listed, dated 2024-01-02, 01-09, 01-16, 01-23, and 01-30

### Requirement: Grant file names

A grant week through 2001-12-25 SHALL be `PTGRAPS` `pftaps{YYYYMMDD}_wk{NN}.zip`, where `NN` is
`ceil(dayOfYear / 7)` in two digits. From 2002-01-01 it SHALL be `PTGRXML`: `pg{YYMMDD}.zip`
through 2004-12-28, then `ipg{YYMMDD}.zip`. The dates in a name are the week's date.

#### Scenario: APS grant week

- **WHEN** the user runs `patent-fetch list --from 1996-12-31 --to 1996-12-31`
- **THEN** one file is listed: `PTGRAPS` `pftaps19961231_wk53.zip`

#### Scenario: Range across products

- **WHEN** the user runs `patent-fetch list --from 2001-12-20 --to 2002-01-05`
- **THEN** `pftaps20011225_wk52.zip` (`PTGRAPS`) and `pg020101.zip` (`PTGRXML`) are listed

#### Scenario: Grant prefix change

- **WHEN** the user runs `patent-fetch list --from 2004-12-28 --to 2005-01-04`
- **THEN** `pg041228.zip` and `ipg050104.zip` are listed

### Requirement: Application file names

An application week SHALL be `APPXML` `pa{YYMMDD}.zip` through 2004-12-30, then
`ipa{YYMMDD}.zip`. The date in a name is the week's date.

#### Scenario: Application prefix change

- **WHEN** the user runs `patent-fetch list --type application --from 2004-12-29 --to 2005-01-07`
- **THEN** `pa041230.zip` and `ipa050106.zip` are listed

### Requirement: Revisions

`list` SHALL list each known revision of a week (`_r1`, `_r2`) right after that week's original,
with `revision` set to `r1` or `r2`. A revision SHALL be included when its week is in range,
whenever it was posted. Originals SHALL have no revision.

#### Scenario: Revised week

- **WHEN** the user runs `patent-fetch list --from 2026-01-06 --to 2026-01-06`
- **THEN** `ipg260106.zip`, `ipg260106_r1.zip` (`r1`), and `ipg260106_r2.zip` (`r2`) are listed, in
  that order

#### Scenario: Revision posted years later

- **WHEN** the user runs `patent-fetch list --type application --from 2023-07-13 --to 2023-07-13`
- **THEN** `ipa230713_r1.zip` is listed, though it was posted in 2026

### Requirement: Catalog snapshot notice

The known revisions SHALL be those ODP listed on the catalog's snapshot date, 2026-11-08. When a
range ends after the snapshot date, `list` SHALL print a notice to stderr that later revisions
aren't known.

#### Scenario: Range past the snapshot

- **WHEN** the user runs `patent-fetch list --year 2026`
- **THEN** stderr has a notice naming the snapshot date, and stdout has only the results

#### Scenario: Range before the snapshot

- **WHEN** the user runs `patent-fetch list --year 2024`
- **THEN** no snapshot notice is printed

### Requirement: Download URLs

Each file SHALL have a path `{product}/{year}/{file}`, where `year` is the four-digit year of the
date in the file name. `webUrl` SHALL be `https://data.uspto.gov/ui/datasets/products/files/{path}`
and `apiUrl` SHALL be `https://api.uspto.gov/api/v1/datasets/products/files/{path}`.

#### Scenario: Modern grant

- **WHEN** `ipg240102.zip` is listed
- **THEN** its `apiUrl` is `https://api.uspto.gov/api/v1/datasets/products/files/PTGRXML/2024/ipg240102.zip`

#### Scenario: Revision keeps its week's year

- **WHEN** `ipa230713_r1.zip` is listed
- **THEN** its path is `APPXML/2023/ipa230713_r1.zip`

### Requirement: No key or network

`list` SHALL make no network requests and SHALL NOT read an API key. A URL it prints SHALL NOT
contain a key or a query string.

#### Scenario: No key set

- **WHEN** the user runs `patent-fetch list --year 2024` with no API key in the environment
- **THEN** it lists the files and exits 0

### Requirement: Fields

Each listed file SHALL have the fields `date` (`YYYY-MM-DD`), `type`, `country`, `product`, `file`,
`revision`, `webUrl`, and `apiUrl`. Files SHALL be ordered by date, then original before `r1`
before `r2`.

#### Scenario: Ordered output

- **WHEN** the user runs `patent-fetch list --from 2026-01-01 --to 2026-01-31`
- **THEN** dates never decrease from one file to the next

### Requirement: JSON output

`list` SHALL print one JSON array of file objects to stdout. An original's `revision` SHALL be
`null`.

#### Scenario: JSON array

- **WHEN** the user runs `patent-fetch list --year 2024`
- **THEN** stdout parses as a JSON array whose objects have exactly the listed fields

### Requirement: Empty range

A valid range with no files SHALL print `[]` and a stderr notice, and exit 0. When the range ends
before the type's first week, the notice SHALL give that week.

#### Scenario: Before applications begin

- **WHEN** the user runs `patent-fetch list --type application --year 2000`
- **THEN** stdout is `[]`, stderr says applications start on 2001-03-15, and the exit code is 0

#### Scenario: Between two weeks

- **WHEN** the user runs `patent-fetch list --from 2024-01-03 --to 2024-01-05`
- **THEN** stdout is `[]`, stderr says there are no grant files in that range, and the exit code is
  0
