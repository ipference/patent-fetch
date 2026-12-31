# patent-index Specification

## Purpose

Keeps an index of which patent numbers each stored zip holds, and looks numbers up in it, so a
patent's zip can be found without opening any.

## Requirements

### Requirement: Index command

`patent-fetch index` SHALL bring the index of every store in the run up to date with the grant and
application zips that store holds. It SHALL read only zips the store's index lacks, oldest week
first, grants before applications. Stores are named as for `download`: `--store`, `--store-dir`,
and their environment variables. It SHALL make no ODP request, need no `USPTO_API_KEY`, and touch no
ledger.

#### Scenario: First build

- **WHEN** a store holds `ipg240102.zip` and `ipg240109.zip`, has no index, and the user runs
  `patent-fetch index --store ./s`
- **THEN** both are read, the index lists both, and the exit code is 0

#### Scenario: Catching up

- **WHEN** the index lists every zip but `ipg240109.zip` and the user runs `index`
- **THEN** only `ipg240109.zip` is read, and the other entries are unchanged

#### Scenario: Nothing new

- **WHEN** the index already lists every zip in the store
- **THEN** no zip is read, the index isn't written, and the exit code is 0

#### Scenario: No API key

- **WHEN** `USPTO_API_KEY` isn't set
- **THEN** `index` runs as usual and makes no ODP request

### Requirement: Zips the index covers

A file SHALL count as a zip to index when it sits in a grant or application product's year folder
and has a weekly file name, with or without a revision suffix. This SHALL include revisions the
built-in catalog doesn't know. Other files SHALL be ignored.

#### Scenario: Revision newer than the catalog

- **WHEN** the store holds `ipg261215_r1.zip`, which the catalog doesn't list
- **THEN** it's indexed

#### Scenario: Other files

- **WHEN** a year folder also holds `ipg240102.zip.json` and `notes.txt`
- **THEN** neither is indexed or reported

### Requirement: Index contents

The index SHALL be gzipped JSON lines: a header line with `v` (1) and `source`, then one line per
zip, sorted by path, with `zip` (its store path), `sha256` (from its record), `splitter` (the
version that read it), `docs` (how many patent documents it holds), and `runs`. `runs` maps a number
prefix (`D`, `PP`, `RE`, `H`, `T`, or empty) to ascending runs, each a single integer or a
`[first, last]` pair.

#### Scenario: Runs

- **WHEN** `ipg240102.zip` holds grants 11856757, 11856758, 11856759, 11856761, and D1010000
- **THEN** its `runs` is `{"":[[11856757,11856759],11856761],"D":[1010000]}` and its `docs` is 5

#### Scenario: Sequence listings

- **WHEN** a zip holds a patent and that patent's sequence listing as a separate document
- **THEN** the number is indexed once and `docs` counts one

#### Scenario: No patent documents

- **WHEN** a zip is read and holds no patent documents
- **THEN** it's indexed with `docs` 0, and a warning on stderr names it

### Requirement: Reading from another store

With several stores, a zip that more than one needs SHALL be read once. It SHALL be read from the
first store in the run, in order, whose record has the same sha256 as the store being indexed and
whose copy can be read. When another store's index already has an entry with that path and sha256
from the current splitter version, the entry SHALL be copied and no zip read.

#### Scenario: Building a bucket's index from disk

- **WHEN** a disk store and a bucket hold the same `ipg240102.zip`, neither index lists it, and the
  user runs `index --store ./s --store s3://patents/raw`
- **THEN** the zip is read once from disk, both indexes list it, and it isn't pulled from S3

#### Scenario: Another index has it

- **WHEN** the disk store's index lists `ipg240102.zip` and the bucket's doesn't, with the same
  sha256 in both records
- **THEN** the bucket's index gets the same entry and no zip is read

#### Scenario: One store's copy is damaged

- **WHEN** both stores' records have the same sha256 and the first store's copy is cut short or
  can't be read
- **THEN** the zip is read from the second, both indexes list it, and a warning on stderr names the
  store with the damaged copy

#### Scenario: Different bytes

- **WHEN** the two stores' records for `ipg240102.zip` have different sha256 values
- **THEN** each store's entry comes from its own copy

### Requirement: Pulling a zip to read it

A zip in a store with no local files SHALL be pulled to the staging directory, checked against its
record's sha256, read, and deleted, one at a time. The directory SHALL be chosen as for `download`.
With no staging directory, a run that isn't `--check` SHALL exit 1 with an error starting
`--staging-dir:`, before any request.

#### Scenario: Runner with no disk store

- **WHEN** `index --store s3://patents/raw --staging-dir ./tmp` finds two new zips
- **THEN** each is pulled, read, and deleted before the next is pulled, and staging ends empty

#### Scenario: Pulled copy doesn't match

- **WHEN** a pulled zip's sha256 differs from its record's
- **THEN** the zip is reported `failed`, isn't indexed, and its staged copy is deleted

#### Scenario: Two runs share a staging directory

- **WHEN** two runs with the same staging directory pull the same zip at once
- **THEN** both index it, and staging ends empty

#### Scenario: Staging can't be used

- **WHEN** the staging directory can't be made or written
- **THEN** the run stops with one error naming it, no zip is reported `failed`, and the exit code is 2

#### Scenario: No staging directory

- **WHEN** the only store is a bucket and no staging directory is set
- **THEN** stderr has an error starting `--staging-dir:`, no request is made, and the exit code is 1

### Requirement: Zips that can't be indexed

No number SHALL be read from a zip until its sha256 matches its record's. A zip that has no valid
record, doesn't match it, is damaged with no good copy in another store, or holds a document whose
number can't be read SHALL be reported `failed` with the reason and left out of the index whole.
The run SHALL go on with the rest and exit 2. The next run SHALL try it again.

#### Scenario: Damaged zip

- **WHEN** `ipg240102.zip` is cut short and `ipg240109.zip` is good
- **THEN** the first is reported `failed`, the second is indexed, and the exit code is 2

#### Scenario: Disk copy doesn't match its record

- **WHEN** a disk store's `ipg240102.zip` can be read but its sha256 isn't its record's
- **THEN** it's reported `failed` with both values, and none of its numbers are in the index

#### Scenario: Zip that can't be opened

- **WHEN** a disk store's `ipg240102.zip` can't be opened, such as for its permissions
- **THEN** it's reported `failed`, the other zips are indexed, and the exit code is 2

#### Scenario: Unreadable number

- **WHEN** the third document of a zip has no readable number
- **THEN** the zip is reported `failed`, and none of its numbers are in the index

#### Scenario: No record

- **WHEN** a zip has no record beside it
- **THEN** it's reported `failed`, and the reason says to run `download` to check and record it

### Requirement: Saving progress

`index` SHALL save each index it changed after at most 50 zips, and when the run ends, including on
a stop after a store error. The first Ctrl-C SHALL finish the zip being read, save, and exit 2. A
second one, or SIGTERM, SHALL stop at once and MAY lose the zips read since the last save.

#### Scenario: Ctrl-C

- **WHEN** the user presses Ctrl-C while the tenth of 40 zips is being read
- **THEN** the index is saved with ten zips, the exit code is 2, and the next run starts at the
  eleventh

#### Scenario: Store error

- **WHEN** the bucket stops answering after ten zips were read from disk for both stores
- **THEN** the disk store's index is saved with those ten zips and the run exits 2

### Requirement: Runs at the same time

When an index changed since the run read it, a save SHALL keep the other run's entries and add its
own. After three tries that each find it changed again, the run SHALL stop with exit 2.

#### Scenario: Two runs

- **WHEN** two runs on one bucket each index a different zip and the second saves after the first
- **THEN** the index lists both zips

### Requirement: Removed zips

An entry whose zip the store no longer holds SHALL be removed from that store's index, with a
notice on stderr naming the zip.

#### Scenario: Zip deleted by hand

- **WHEN** the index lists `ipg240102.zip` and the user deleted it from the store
- **THEN** `index` removes its entry and stderr names it

### Requirement: Redoing entries

An entry read by a different splitter version SHALL be kept, and `index` SHALL print a notice with
how many there are. `index --redo` SHALL read those zips again, along with any whose sha256 differs
from its record. An entry SHALL stay until its new one is saved.

#### Scenario: Newer splitter

- **WHEN** 4,000 entries were read by splitter 0.0.5, the tool has 0.0.6, and the user runs `index`
- **THEN** no old zip is read again, stderr gives the count and names `--redo`, and the exit code
  is 0

#### Scenario: Redo

- **WHEN** the user then runs `index --redo`, stops it halfway, and runs it again
- **THEN** the second run reads only the zips still at 0.0.5

#### Scenario: Zip replaced by hand

- **WHEN** the user replaced a stored zip and its record, and runs `index --redo`
- **THEN** that zip is read again and its entry has the new sha256

### Requirement: Checking the index

`index --check` SHALL report each zip a store's index lacks, read no zip, and write nothing. It
SHALL exit 0 when every zip is indexed, and 2 otherwise. It SHALL NOT be used with `--redo`.

#### Scenario: Behind

- **WHEN** the store holds two zips its index lacks and the user runs `index --check`
- **THEN** stdout has two `unindexed` lines, nothing is written, and the exit code is 2

#### Scenario: With --redo

- **WHEN** the user runs `index --check --redo`
- **THEN** stderr has an error starting `--check:` and the exit code is 1

### Requirement: Index output

`index` SHALL print one JSON line on stdout per zip and store it acted on, with `zip`, `store`,
`state`, `at`, and `docs` or `detail`. `state` SHALL be `indexed`, `copied` (from another store's
index), `failed`, or `unindexed` (`--check`). Zips already indexed SHALL only be counted, in a
summary on stderr. `--timestamps` SHALL work as for `download`.

#### Scenario: One new zip

- **WHEN** one of 4,000 zips is new
- **THEN** stdout has one line with `"state":"indexed"`, and the stderr summary counts 1 indexed and
  3,999 already indexed

### Requirement: Unreadable index

An index that isn't valid, or whose `v` this version doesn't know, SHALL stop `index` and `find`
with exit 2 and an error naming the file and saying what to do. It SHALL NOT be replaced.

#### Scenario: Damaged index

- **WHEN** the index file isn't valid gzip
- **THEN** the run exits 2, stderr says to delete the file and run `index`, and the file is unchanged

#### Scenario: Newer format

- **WHEN** the header's `v` is 2
- **THEN** the run exits 2, stderr says to upgrade patent-fetch, and the file is unchanged

### Requirement: Finding numbers

`patent-fetch find <number>...` SHALL look each number up in the index of every store in the run and
print one JSON array on stdout, with one object per number in the order given: `input`, `number`
(as USPTO writes it, with no padding), `type` (`grant` or `application`), `status`, `copies`, and
`absentFrom`. It SHALL open no zip, and exit 0 only when every number is found, else 2.

#### Scenario: One copy

- **WHEN** only `ipg240102.zip` holds 11856757 and the user runs `find 11,856,757`
- **THEN** the array has one object with `"number":"11856757"`, `"type":"grant"`,
  `"status":"found"`, and one copy, and the exit code is 0

#### Scenario: One found, one not

- **WHEN** the user looks up two numbers and only the first is indexed
- **THEN** both objects are printed, in order, and the exit code is 2

#### Scenario: No number given

- **WHEN** the user runs `find` with no number
- **THEN** stderr has a usage error and the exit code is 1

### Requirement: Accepted number forms

`find` SHALL ignore case, spaces, commas, periods, hyphens, a leading `US`, leading zeros, and a
trailing kind code. It SHALL accept application publication numbers as 11 digits, as 10 digits (the
year, then 6 digits), or as `year/number`. When the input had a kind code, a notice on stderr SHALL
say it wasn't checked.

#### Scenario: Grants

- **WHEN** the user looks up `11,641,973`, `US 11641973 B2`, or `US-11641973-B2`
- **THEN** each is looked up as `11641973`

#### Scenario: Prefixed grants

- **WHEN** the user looks up `D0452599`, `Re. 28,671`, `USPP12345P2`, and `H0002000`
- **THEN** they're looked up as `D452599`, `RE28671`, `PP12345`, and `H2000`

#### Scenario: Application publications

- **WHEN** the user looks up `2001/0011382`, `US20010011382A1`, or `US2001011382A1`
- **THEN** each is looked up as `20010011382` with type `application`

#### Scenario: Kind code

- **WHEN** the user looks up `US11641973B1` and the document's kind is `B2`
- **THEN** it's found, and stderr says the kind code wasn't checked

### Requirement: Refused numbers

An input that isn't a US grant or publication number SHALL exit 1 with an error naming the input,
before any store is read, with nothing on stdout. An application serial number SHALL get its own
message, saying to use the grant or publication number.

#### Scenario: Serial number

- **WHEN** the user looks up `14/123,456`
- **THEN** stderr says it's an application serial number and to use the grant or publication number

#### Scenario: Another country

- **WHEN** the user looks up `EP1234567B1`
- **THEN** stderr names the input and the exit code is 1

#### Scenario: One bad number among good ones

- **WHEN** the user looks up `11641973` and `abc`
- **THEN** nothing is looked up, stdout is empty, and the exit code is 1

### Requirement: Order of copies

Each copy SHALL have `zip`, `date` (its week), `revision` (`r1`, or `null`), `sha256`, and `stores`
(the location of each store that holds it). Copies SHALL be ordered by week, earliest first, then by
revision within the week, highest first. The same zip with the same sha256 in two stores SHALL be
one copy.

#### Scenario: Revised week

- **WHEN** `ipg230509.zip` and `ipg230509_r1.zip` both hold 11641973
- **THEN** `copies` lists `ipg230509_r1.zip`, then `ipg230509.zip`

#### Scenario: Reprinted in a later week

- **WHEN** `pftaps19871027_wk43.zip` and `pftaps19871110_wk45.zip` both hold 4703433
- **THEN** `copies` lists the 1987-10-27 zip first

#### Scenario: Held in two stores

- **WHEN** the disk store and the bucket hold the same `ipg240102.zip`
- **THEN** there is one copy, and its `stores` names both, in the run's order

### Requirement: Numbers a revision dropped

`absentFrom` SHALL list the indexed zips that restate a copy's week, are newer than every copy from
that week, and lack the number. It SHALL be empty when there are none.

#### Scenario: Dropped from the revision

- **WHEN** `ipg251230.zip` and `ipg251230_r1.zip` hold a number and `ipg251230_r2.zip` doesn't
- **THEN** the number is found, and `absentFrom` is `["uspto/ptgrxml/2025/ipg251230_r2.zip"]`

#### Scenario: Restored by a later revision

- **WHEN** `ipa230727.zip` and `ipa230727_r2.zip` hold a number and `ipa230727_r1.zip` doesn't
- **THEN** `absentFrom` is empty

### Requirement: Numbers not found

A number in no index SHALL have empty `copies`, and `status` `gap` when indexed numbers of the same
kind lie on both sides of it, else `outside`. The same kind means the same prefix, and for an
application publication also the same year. Stderr SHALL say what the status can mean, and that
`index --check` shows zips not yet indexed.

#### Scenario: Gap

- **WHEN** 11856759 and 11856761 are indexed and the user looks up 11856760
- **THEN** its `status` is `gap`, and stderr says it may be withdrawn, never issued, or in a zip
  that isn't indexed

#### Scenario: Outside

- **WHEN** the user looks up 3000000, issued before the first bulk file
- **THEN** its `status` is `outside`, and stderr says so

### Requirement: Stores with no index

`find` SHALL warn on stderr for each store that has no index and use the others. When no store has
one, it SHALL exit 2 with an error saying to run `patent-fetch index`.

#### Scenario: One of two

- **WHEN** the bucket has an index and the disk store doesn't
- **THEN** numbers are looked up in the bucket's index, and stderr names the disk store

#### Scenario: None

- **WHEN** no store in the run has an index
- **THEN** stdout is empty, stderr says to run `patent-fetch index`, and the exit code is 2
