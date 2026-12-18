# file-download Specification

## Purpose

The `download` command: which files a run covers, how it asks ODP for listings and downloads
within the API's limits, how a fetched file is checked, and how each file's result and the run's
exit code are reported.

## Requirements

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

### Requirement: Listing call failures

A listing call that fails with a network error or HTTP 5xx SHALL be retried once, at least 5 s
later. A second failure, or any other non-200 or non-JSON response, SHALL stop the run with exit 2.
An HTTP 429 SHALL stop it with no retry, as the ledger's rules require.

#### Scenario: One 503

- **WHEN** a listing call gets HTTP 503 and its retry, at least 5 s later, gets 200
- **THEN** the run continues

#### Scenario: Listing 429

- **WHEN** a listing call gets HTTP 429
- **THEN** no retry or other request is sent, and the run exits 2

### Requirement: No listing calls while blocked

When the ledger is on and the key is blocked, the run SHALL send no listing call. It SHALL stop
with exit 2 and the ledger's blocked message instead.

#### Scenario: Blocked key, unrecorded file

- **WHEN** the ledger shows the key blocked and a file in range has no record
- **THEN** no request is sent, stderr gives when the block lifts, and the run exits 2

### Requirement: Files missing from the listing

A file in range that isn't in its product's fetched listing SHALL be reported `skipped` with reason
`unlisted`, with no download, and the run SHALL go on and exit 2 at the end.

#### Scenario: Catalog file not listed

- **WHEN** a missing file in range isn't in its product's listing
- **THEN** it's reported `skipped` with reason `unlisted`, nothing is downloaded for it, and the run
  exits 2 at the end

### Requirement: Download requests

A download SHALL request the file's listing URI, which MUST be the API's file URI for the file's
expected path, with the key and redirects not followed. The expected path is the file's catalog
path, or for a found revision its original's folder plus its name. A redirect to another host SHALL be fetched without the key. A
redirect that stays on the API host SHALL stop the run with exit 2, sending nothing more.

#### Scenario: Signed redirect

- **WHEN** the API answers 302 with a `Location` on another host
- **THEN** that URL is fetched with no `x-api-key` header

#### Scenario: Redirect to the API host

- **WHEN** the API answers 302 with a `Location` on the API's own host
- **THEN** no further request is sent and the run exits 2

#### Scenario: Listing URI elsewhere

- **WHEN** a file's listing URI isn't under the API's file path, or names a path other than the
  file's expected path
- **THEN** no request is sent for it and the run exits 2

### Requirement: Pacing

Download requests SHALL start at least 5 s apart. Listing page requests SHALL start at least 1 s
apart. Requests SHALL be sent one at a time.

#### Scenario: Two downloads

- **WHEN** a run downloads two files
- **THEN** the second download request starts at least 5 s after the first

### Requirement: Free space before a download

Before reserving a download, the run SHALL check that the staging directory's filesystem, and the
store's if it's a different one, has at least the listing's `fileSize` plus 256 MiB free. If not,
the file SHALL be reported `skipped` with reason `no-space`, with nothing reserved or sent, and the
run SHALL go on and exit 2 at the end.

#### Scenario: Not enough room

- **WHEN** staging has 1 GiB free and the file's listed size is 2 GiB
- **THEN** it's reported `skipped` with reason `no-space`, the ledger gains no record, and nothing
  is sent

### Requirement: Checks on a fetched file

A fetched file SHALL be stored only if it isn't HTML (by `Content-Type` or body), starts with a zip
signature, matches the listing's `fileSize` in bytes (and `Content-Length`, when the response sends
one), and passes the full zip test. Otherwise its `.part` SHALL be deleted and the run SHALL stop with exit 2.
Only bad zip data SHALL fail the zip test: an error reading the `.part` SHALL stop the run as an
unexpected error, not reject the file.

#### Scenario: Passes

- **WHEN** the fetched bytes match both sizes and pass the zip test
- **THEN** the file is moved into the store, its record is written, it's reported `downloaded`, and
  with the ledger on the outcome is `ok`

#### Scenario: HTML page

- **WHEN** the signed URL returns `text/html`
- **THEN** nothing is stored, with the ledger on the outcome is `html`, and the run exits 2

#### Scenario: Short body

- **WHEN** the body has fewer bytes than the listing's `fileSize`
- **THEN** nothing is stored, with the ledger on the outcome is `rejected`, and the run exits 2

#### Scenario: Read error during the zip test

- **WHEN** reading the `.part` fails with an I/O error during its zip test
- **THEN** nothing is stored, the `.part` is gone, stderr starts `patent-fetch: unexpected error:`,
  with the ledger on the reservation has no outcome, and the run exits 1

### Requirement: HTTP errors on a download

A download answered with any status other than 200 on the final response (or a 3xx redirect
to the signed URL) SHALL stop the run with exit 2. With the ledger on, a 429 is recorded as
`quota-429` and any other status or a failed request as `http-error`.

#### Scenario: 500 on the signed URL

- **WHEN** the signed URL answers HTTP 500
- **THEN** nothing is stored, with the ledger on the outcome is `http-error`, and the run exits 2

### Requirement: Graceful stop on the first SIGINT

The first SIGINT during a download run SHALL let every download in flight finish, with its checks,
store move, and record, and SHALL start no new file. A listing call or pacing wait in progress
SHALL end at once. The run then exits 2, with or without the ledger, even when no file is left, so a
loop over ranges stops too. stderr SHALL say at once which files are finishing and that another
Ctrl-C aborts them.

#### Scenario: Ctrl-C mid-download

- **WHEN** SIGINT arrives once while `ipg240102.zip` is downloading, with `ipg240109.zip` next
- **THEN** `ipg240102.zip` gets its `downloaded` line, no request is sent for `ipg240109.zip`, and
  the exit code is 2

#### Scenario: Ctrl-C between downloads

- **WHEN** SIGINT arrives once during the pacing wait before a download
- **THEN** that download's request is never sent and the run exits 2 without waiting out the gap

#### Scenario: Ledger on

- **WHEN** SIGINT arrives once mid-download with the ledger on and the download then succeeds
- **THEN** the ledger records `ok` for it, the lock is released, and the exit code is 2

#### Scenario: Ctrl-C on the last file

- **WHEN** SIGINT arrives once while the last file in range is downloading
- **THEN** it gets its `downloaded` line, stderr says nothing is left in range, and the exit code
  is 2

### Requirement: Abort on a second SIGINT or on SIGTERM

A second SIGINT, or any SIGTERM, during a download run SHALL abort every download in flight, delete
their `.part` files, and exit 2, with or without the ledger. A SIGINT within 1 s of the previous one SHALL
count as the same one, since a wrapper process can deliver one keypress twice. A download whose zip test is
running SHALL end promptly on the abort, even when the test has stopped reading.

#### Scenario: Two Ctrl-Cs, ledger off

- **WHEN** SIGINT arrives mid-download with the ledger off, then again 2 s later
- **THEN** the `.part` is gone, no line is printed for that file, and the exit code is 2

#### Scenario: SIGTERM

- **WHEN** SIGTERM arrives mid-download
- **THEN** the download is aborted at once, its `.part` is gone, and the exit code is 2

#### Scenario: One keypress delivered twice

- **WHEN** two SIGINTs arrive 100 ms apart mid-download
- **THEN** the download finishes as for one SIGINT

#### Scenario: Abort during a stuck zip check

- **WHEN** a download's zip test has stopped reading, and SIGTERM arrives
- **THEN** the run ends within a second, the `.part` is gone, and the exit code is 2

### Requirement: Exit at once on the last signal

A signal after the abort stage SHALL end the process at once by that signal, without waiting for
any cleanup.

#### Scenario: Three Ctrl-Cs

- **WHEN** SIGINT arrives three times, each over 1 s apart, mid-download
- **THEN** the process ends by SIGINT before the abort finishes its cleanup

### Requirement: Stall timeout

A download SHALL be abandoned when no response or body data arrives for `--stall-timeout` (default
`60s`; takes `s`, `m`, or `h`, and must be more than 0 and at most `24h`) on either request. Its `.part` SHALL be
deleted and the run SHALL stop with exit 2, naming the file and the stall. With the ledger on, the
outcome is `stalled`.

#### Scenario: Body stops mid-transfer

- **WHEN** the signed URL sends headers and part of the body, then nothing for longer than
  `--stall-timeout 1s`
- **THEN** nothing is stored, the `.part` is gone, stderr names the file and the stall, and the
  exit code is 2

#### Scenario: Slow but moving

- **WHEN** a body arrives with gaps between chunks always shorter than `--stall-timeout`
- **THEN** the download completes, however long it takes in all

#### Scenario: Bad value

- **WHEN** `--stall-timeout 0s`, `--stall-timeout 10`, or `--stall-timeout 25h` is passed
- **THEN** stderr starts `patent-fetch: --stall-timeout:`, nothing is requested, and the exit code
  is 1

### Requirement: Stalled checks

The full zip test, and the hash of a saved file being adopted, SHALL be held to `--stall-timeout`
on data read: one that reads nothing for that long SHALL stop the run with exit 2, naming the file
and what stalled.

#### Scenario: Zip check stalls after a download

- **WHEN** a download completes and its zip test then reads nothing for longer than
  `--stall-timeout 1s`
- **THEN** nothing is stored, the `.part` is gone, no line is printed for that file, stderr names
  the file and says its zip check stalled, and the exit code is 2

#### Scenario: Zip check of a saved file stalls

- **WHEN** a file in the store with no record matches the listing's size, and its zip test reads
  nothing for longer than `--stall-timeout 1s`
- **THEN** the file is left in place with no record, no line is printed for it, stderr names the
  file and says its zip check stalled, nothing is downloaded, and the exit code is 2

#### Scenario: Hash of a saved file stalls

- **WHEN** a file in the store with no record passes its zip test, and the hash for its record
  reads nothing for longer than `--stall-timeout 1s`
- **THEN** the file is left in place with no record, no line is printed for it, stderr names the
  file and says hashing stalled, and the exit code is 2

#### Scenario: Slow but moving check

- **WHEN** a zip test reads data with gaps always shorter than `--stall-timeout`
- **THEN** the check completes, however long it takes in all

### Requirement: Per-file results

Each file SHALL produce one JSON line on stdout when it's resolved, with `date`, `product`, `file`,
`path` (relative to the store directory), `state`, `reason` when there is one, and `at`, the UTC
time it resolved as `YYYY-MM-DDTHH:mm:ss.sssZ`. `state` is one of `held`, `adopted`, `downloaded`,
`copied`, `missing`, `adoptable`, `bad`, `refused`, or `skipped`. A one-line summary of counts by state, ending with the run's total time, SHALL go to stderr,
including when the run stops.

#### Scenario: A downloaded file

- **WHEN** `ipg240102.zip` is downloaded and stored at 2026-11-17 21:48:40.123 UTC
- **THEN** stdout gains
  `{"date":"2024-01-02","product":"PTGRXML","file":"ipg240102.zip","path":"uspto/ptgrxml/2024/ipg240102.zip","state":"downloaded","at":"2026-11-17T21:48:40.123Z"}`

#### Scenario: A copied file

- **WHEN** `ipg240102.zip` is held on disk and uploaded to the run's S3 store
- **THEN** its line has `state` `copied`

#### Scenario: A refused file

- **WHEN** the ledger refuses a file for `quota-cap`
- **THEN** its line has `state` `refused`, `reason` `quota-cap`, and an `at`

#### Scenario: Summary with time

- **WHEN** a run downloads 2 files and holds 50, taking 4 minutes 12 seconds
- **THEN** the last stderr line is `patent-fetch: 2 downloaded, 50 held in 4m12s`

### Requirement: Run exit code

A run SHALL exit 0 only when every file in range is `held`, `adopted`, `downloaded`, or `copied`.
A file that is `bad`, `refused`, or `skipped` SHALL let the run continue and make it exit 2 at the
end. A stop SHALL exit 2 at once, leaving later files without a line. A ledger refusal that stops
the run still gets its `refused` line; a failed download gets none, and its stop message names the
file. A downloaded file whose copy to a store fails still gets its `downloaded` line before the
stop.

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

### Requirement: Progress lines

A download run, with or without `--check`, SHALL print progress lines to stderr, each starting
`patent-fetch: `: the number of files in range at the start, each listing fetch starting and
finishing with its file count, page count, and time, each download or copy between stores starting
with its size and finishing with its time and speed, the zip check after a download or pull, and
the check of a saved file before it's adopted. Stdout SHALL be unchanged.

#### Scenario: Listing fetch

- **WHEN** a run needs the `PTGRXML` listing and fetches it in 3 pages holding 260 files
- **THEN** stderr has `patent-fetch: PTGRXML listing: fetching` before the first page request, and
  a line starting `patent-fetch: PTGRXML listing: 260 files in 3 pages, ` after the last

#### Scenario: One download

- **WHEN** a run downloads `ipg240102.zip` with a listed size of 1,210,000,000 bytes
- **THEN** stderr has `patent-fetch: ipg240102.zip: downloading 1.21 GB` before the request, and a
  line starting `patent-fetch: ipg240102.zip: downloaded 1.21 GB in ` once the download passes its
  checks, before it's copied to any store

#### Scenario: One upload

- **WHEN** a run uploads `ipg240102.zip`, 1,210,000,000 bytes, from disk to `s3://patents/raw`
- **THEN** stderr has a line naming the file, `s3://patents/raw`, and `1.21 GB` before the upload,
  and one with its time and speed after it's verified

#### Scenario: Adopting a saved file

- **WHEN** a file is in the store with no record
- **THEN** stderr says it's checking that file before the check starts

#### Scenario: Stdout unchanged

- **WHEN** a run prints progress
- **THEN** stdout holds only the per-file JSON lines

### Requirement: Progress during waits

A run SHALL say on stderr when it waits on something other than its own pacing: a listing page
retry, with the failure and the wait; an S3 request retry, with the store, the file, the failure,
and the wait; and a busy ledger lock with `--on-busy wait`, once, with who holds it and the longest
wait.

#### Scenario: Listing retry

- **WHEN** a listing page gets HTTP 503
- **THEN** stderr has `patent-fetch: PTGRXML listing: HTTP 503; retrying in 5s` before the retry

#### Scenario: S3 retry

- **WHEN** an upload of `ipg240102.zip` to `s3://patents/raw` gets HTTP 500
- **THEN** stderr has
  `patent-fetch: ipg240102.zip: s3://patents/raw: HTTP 500; retrying in 5s` before the retry

#### Scenario: Busy lock

- **WHEN** another run holds the ledger lock and the run has `--on-busy wait --wait-max 30m`
- **THEN** stderr has one line naming the holder and `30m` before the first wait, and no more while
  it keeps waiting

### Requirement: Download progress over time

While a download or a copy between stores is in flight, the run SHALL report its bytes so far,
percent of the file's size, and speed. When stderr isn't a terminal, it SHALL print a line every
30 s per transfer in flight, whether or not data moved since the last, and none for a transfer that
ends sooner. After 5 s with no data, a line SHALL say how long it has had none in place of the
speed.

#### Scenario: Long download to a log file

- **WHEN** stderr is a file and a download takes 70 s
- **THEN** stderr gains two progress lines for it, at about 30 s and 60 s, each with bytes, percent,
  and speed

#### Scenario: Short download

- **WHEN** stderr is a file and a download takes 10 s
- **THEN** stderr has its start and finish lines and no progress line between them

#### Scenario: Data stops

- **WHEN** stderr is a file, `--stall-timeout` is `2m`, and a download's data stops 20 s in
- **THEN** stderr gains lines at about 30 s and 60 s saying `no data for 10s` and `no data for 40s`,
  with the same bytes and percent

### Requirement: Copy stalls

A copy between stores that moves no data for `--stall-timeout` SHALL stop the run, exit 2, leaving
every store's copy and any checked copy in place.

#### Scenario: Upload stalls

- **WHEN** `--stall-timeout` is `1m` and an upload sends no data for 1 minute
- **THEN** the run stops with exit 2, stderr names the file, and the file stays where it was

### Requirement: Live line on a terminal

When stderr is a terminal, download progress SHALL be one line rewritten in place, updated at most
4 times a second, instead of the 30 s lines. Any other line, on stdout or stderr, SHALL clear it
first and redraw it after, so no output is printed into it. It SHALL be cleared when no download is
in flight and before the summary. It SHALL keep updating with no data, showing how long a download
has had none after 5 s.

#### Scenario: Warning during a download

- **WHEN** a warning is printed while the live line is showing
- **THEN** the warning is on its own line, and the live line is redrawn below it

#### Scenario: Ctrl-C

- **WHEN** SIGINT arrives while the live line is showing
- **THEN** the "finishing" message is on its own line, not appended to the live line

#### Scenario: No data on a terminal

- **WHEN** stderr is a terminal and a download gets no data for 12 s
- **THEN** its part of the live line shows `no data for 12s` in place of a speed

### Requirement: Quiet and verbose

`download` SHALL take `-q, --quiet` and `-v, --verbose`. `--quiet` SHALL print only warnings, errors,
stop messages, and the summary, with no live line. `--verbose` SHALL add each listing page, each
pacing wait, and each lock poll. Passing both SHALL be a usage error starting `--quiet:`.

#### Scenario: Quiet run

- **WHEN** the user runs `patent-fetch download --year 2024 --quiet` and every file is held
- **THEN** stderr holds only the summary line

#### Scenario: Verbose listing

- **WHEN** a `--verbose` run fetches a listing in 3 pages
- **THEN** stderr has a line for each page, with its offset and file count

#### Scenario: Both flags

- **WHEN** the user runs `patent-fetch download --year 2024 --quiet --verbose`
- **THEN** stderr has an error starting `--quiet:`, nothing is requested, and the exit code is 1

### Requirement: Timestamps on stderr

`download` SHALL take `--timestamps`. With it, every line the run prints to stderr SHALL start with
the UTC time to the second, as `YYYY-MM-DDTHH:mm:ssZ`, and a space, before `patent-fetch: `. That
includes progress lines, warnings, the summary, and a final stop or error line. The live line on a
terminal SHALL NOT be stamped. Without the flag, stderr SHALL be unchanged.

#### Scenario: Download start in a log

- **WHEN** a run with `--timestamps` starts downloading `ipg180628.zip` (139 MB) at
  2026-11-17 21:48:27.9 UTC
- **THEN** stderr has `2026-11-17T21:48:27Z patent-fetch: ipg180628.zip: downloading 139 MB`

#### Scenario: Summary

- **WHEN** a run with `--timestamps` holds 50 files, taking 2 seconds, and ends at
  2026-11-17 21:50:00 UTC
- **THEN** the last stderr line is `2026-11-17T21:50:00Z patent-fetch: 50 held in 2s`

#### Scenario: Stop line

- **WHEN** a run with `--timestamps` stops on a stalled download
- **THEN** its last stderr line starts with a timestamp, then `patent-fetch: `, and the exit code is 2

#### Scenario: Live line

- **WHEN** a run with `--timestamps` has stderr on a terminal and a download is in flight
- **THEN** the live line has no timestamp, and the lines printed above it do

#### Scenario: Without the flag

- **WHEN** a run has no `--timestamps`
- **THEN** every stderr line starts with `patent-fetch: `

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
  `ipa240215_r1.zip`
- **THEN** stderr has
  `patent-fetch: ipa240215_r1.zip: not confirmed in every store; to check, pass --type application --find-revisions with a range that includes 2024-02-15`

#### Scenario: Flag already given

- **WHEN** a run with `--find-revisions` ends without confirming `ipg261124_r1.zip`
- **THEN** stderr has `patent-fetch: ipg261124_r1.zip: not confirmed in every store`

### Requirement: Next-run messages for a found revision

When a run stops on a revision it found only in a listing, a message saying the next run will copy
or check a file SHALL say `The next run with --find-revisions`.

#### Scenario: Failed upload of a found revision

- **WHEN** `ipg240102_r1.zip`, found in a listing, is downloaded and its S3 upload fails
- **THEN** the error ends `The next run with --find-revisions copies it with no download`

#### Scenario: Failed upload of a catalog file

- **WHEN** the S3 upload of `ipg240102.zip` fails
- **THEN** the error ends `The next run copies it with no download`
