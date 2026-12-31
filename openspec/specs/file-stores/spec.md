# file-stores Specification

## Purpose

Where downloaded files are kept, how each kept file is recorded and verified, and how a held,
adopted, or bad file is treated, so a file already held never spends ODP quota.

## Requirements

### Requirement: Store directory

A run's stores SHALL be each `--store <location>` in order; else `--store-dir <path>`, shorthand
for one `--store <path>`; else the comma-separated `PATENT_FETCH_STORES`, each entry trimmed; else
`PATENT_FETCH_STORE_DIR`. An empty `PATENT_FETCH_STORES` or `PATENT_FETCH_STORE_DIR` counts as
unset. A `download` run with no store SHALL exit 1 with an error that starts `--store:`, before
any request.

#### Scenario: No store directory

- **WHEN** the user runs `patent-fetch download --year 2024` with no `--store`, no `--store-dir`,
  no `PATENT_FETCH_STORES`, and no `PATENT_FETCH_STORE_DIR`
- **THEN** stderr has an error starting `--store:`, no request is made, and the exit code is 1

#### Scenario: Flag wins

- **WHEN** `PATENT_FETCH_STORE_DIR` is `./a` and the run passes `--store-dir ./b`
- **THEN** files are kept under `./b`

#### Scenario: Store flag

- **WHEN** the run passes `--store ./b`
- **THEN** files are kept under `./b`, as with `--store-dir ./b`

#### Scenario: Flags replace the environment list

- **WHEN** `PATENT_FETCH_STORES` is `./a,s3://bucket/raw` and the run passes `--store ./b`
- **THEN** the run's only store is the disk store at `./b`

#### Scenario: Stores from the environment

- **WHEN** `PATENT_FETCH_STORES` is `./a, s3://bucket/raw` and the run passes no store flag
- **THEN** the run's stores are the disk store at `./a`, then the S3 store `s3://bucket/raw`

### Requirement: Store flag errors

Passing both `--store` and `--store-dir`, or two stores of one kind, SHALL exit 1 with an error
starting `--store:`. An empty `--store` or `--store-dir` SHALL exit 1 with an error starting with
that flag, and an empty entry in `PATENT_FETCH_STORES` with an error starting `--store:`. Each is
checked before any request.

#### Scenario: Both flags

- **WHEN** the run passes `--store ./a --store-dir ./b`
- **THEN** stderr has an error starting `--store:`, no request is made, and the exit code is 1

#### Scenario: Empty store flag

- **WHEN** `PATENT_FETCH_STORE_DIR` is `./a` and the run passes `--store ""`
- **THEN** stderr has an error starting `--store:`, no request is made, nothing is kept under `./a`,
  and the exit code is 1

#### Scenario: Two stores of one kind

- **WHEN** the run passes `--store ./a --store ./b`
- **THEN** stderr has an error starting `--store:`, no request is made, and the exit code is 1

#### Scenario: Empty entry in the environment list

- **WHEN** `PATENT_FETCH_STORES` is `./a,,s3://bucket/raw`
- **THEN** stderr has an error starting `--store:`, no request is made, and the exit code is 1

### Requirement: Store locations

`--store` SHALL take a path or a `file:` URL, either naming a disk store, or an `s3:` URL naming an
S3 store. A path is any value with no URI scheme, where a scheme is two or more characters before
`:`. A scheme the tool doesn't know SHALL exit 1 with an error starting `--store:` that names the
scheme, before any request.

#### Scenario: File URL

- **WHEN** the run passes `--store file:///Volumes/pat/store`
- **THEN** files are kept under `/Volumes/pat/store`

#### Scenario: Unknown scheme

- **WHEN** the run passes `--store ftp://host/store`
- **THEN** stderr has an error starting `--store:` that names `ftp`, no request is made, and the
  exit code is 1

### Requirement: Disk layout

A file SHALL be kept at `<store-dir>/<source>/<product>/<year>/<file>`, where `<source>` is the
run's `--source` (default `uspto`) and `<year>/<file>` is the file's ODP listing path under its
product. Every path segment below `<store-dir>` SHALL be lowercase. The file's record SHALL be
`<file>.json` beside it.

#### Scenario: Grant file

- **WHEN** `PTGRXML/2024/ipg240102.zip` is stored with `--store-dir ./s`
- **THEN** it's at `./s/uspto/ptgrxml/2024/ipg240102.zip` and its record at
  `./s/uspto/ptgrxml/2024/ipg240102.zip.json`

### Requirement: File records

A record SHALL be a JSON object with lowercase keys: `v` (`1`), `path` (the listing path, original
case), `filesize` (the listing's `fileSize`), `sha256`, `lastmodified` (the listing's
`fileLastModifiedDateTime`), `verifiedat` (UTC time), and `arrived` (`api` or `manual`). It SHALL be
written only after the file passed the listing size check and the full zip test.

#### Scenario: Record after a download

- **WHEN** a downloaded file passes its checks and is moved into the store
- **THEN** its record has `arrived: "api"`, the listing's `filesize` and `lastmodified`, and the
  sha256 of the stored bytes

#### Scenario: Original case kept

- **WHEN** `PTGRXML/2024/ipg240102.zip` is recorded
- **THEN** the record's `path` is `PTGRXML/2024/ipg240102.zip`

### Requirement: S3 locations

An `s3:` location SHALL be `s3://<bucket>[/<prefix>]` with a valid S3 bucket name and no userinfo,
query, or fragment, else exit 1 with an error starting `--store:` that never includes the
userinfo.

#### Scenario: Credentials in the location

- **WHEN** the run passes `--store s3://AKID:SECRET@patents/raw`
- **THEN** stderr has an error starting `--store:` that contains neither `AKID` nor `SECRET`, no
  request is made, and the exit code is 1

### Requirement: Staging

A download SHALL be written to `<file>.part` in the staging directory and moved into the store only
after it passes every check. A `.part` left by an earlier run SHALL be deleted before that file's
next download, which starts from zero.

#### Scenario: Default staging

- **WHEN** a run downloads a file with `--store-dir ./s` and no `--staging-dir`
- **THEN** the bytes land in `./s/.staging/` until checked, and only then appear at the store path

#### Scenario: Leftover part file

- **WHEN** staging holds `ipg240102.zip.part` from a crashed run and the file is downloaded again
- **THEN** the old `.part` is deleted and the download starts from the first byte

### Requirement: Staging directory

The staging directory SHALL be `--staging-dir`, else `PATENT_FETCH_STAGING_DIR`, else
`<store-dir>/.staging` for the run's disk store. An empty `--staging-dir` SHALL exit 1 with an
error starting `--staging-dir:`, before any request, and an empty `PATENT_FETCH_STAGING_DIR` counts
as unset.

#### Scenario: Staging from the environment

- **WHEN** `PATENT_FETCH_STAGING_DIR` is `./t` and a run downloads a file with `--store-dir ./s`
- **THEN** the bytes land in `./t/` until checked

#### Scenario: Empty staging flag

- **WHEN** the run passes `--store-dir ./s --staging-dir ""`
- **THEN** stderr has an error starting `--staging-dir:`, no request is made, and the exit code is 1

### Requirement: No replace on store

The move SHALL NOT replace a file already at the store path: if one appeared during the download,
the run SHALL leave it in place, delete the `.part`, write no record, and stop, exit 2.

#### Scenario: File saved during the download

- **WHEN** the user saves `ipg240102.zip` at its store path while a run is downloading it
- **THEN** the saved file is kept, the download is deleted, and the run stops; the next run checks
  the saved file and adopts or flags it

#### Scenario: Store path isn't a file

- **WHEN** a directory sits at a file's store path, or the path can't be read for a reason other
  than not existing
- **THEN** the run stops, exit 2, naming the path, before any request for that file

### Requirement: Held file with a record

A file at its store path with a record SHALL count as verified when its size equals the record's
`filesize` and its zip structure (central directory) is intact. No listing call SHALL be made for
it unless the run already fetched that product's listing.

#### Scenario: Held and intact

- **WHEN** the store holds a file whose size matches its record and whose central directory is
  intact
- **THEN** it's reported `held`, and no ODP request is made for it

### Requirement: Adopting a held file without a record

A file at its store path with no record SHALL be checked against the listing's `fileSize` and the
full zip test. If it passes, a record with `arrived: "manual"` SHALL be written, with no ODP
download and nothing appended to the ledger.

#### Scenario: File saved from the website

- **WHEN** the user saves a file from its `webUrl` at its store path, and a run reaches it
- **THEN** the run fetches the listing, checks the file, writes its record with
  `arrived: "manual"`, reports it `adopted`, and makes no download for it

### Requirement: Bad copies are flagged, never replaced

A held file that fails its check, or whose record is unreadable or names a different `path` than
the file's listing path, SHALL be left in place with its record. The run SHALL make no download
for it, name the file and the reason on stderr, go on to other files, and exit 2 at the end. An
error reading the file during its check SHALL NOT flag it: the run SHALL stop as an unexpected
error, leaving the file in place and writing no record.

#### Scenario: Truncated held file

- **WHEN** the store holds a file smaller than its record's `filesize`
- **THEN** it's reported `bad` with reason `size`, nothing is downloaded or deleted, and the run
  exits 2 at the end

#### Scenario: Unreadable record

- **WHEN** a held file's `.json` record isn't valid JSON
- **THEN** it's reported `bad` with reason `record`, and nothing is downloaded or rewritten

#### Scenario: Record copied from another file

- **WHEN** `ipg240102.zip`'s `.json` record says `path: "PTGRXML/2024/ipg240109.zip"`
- **THEN** it's reported `bad` with reason `record`, and no listing or download request is made

#### Scenario: Read error while checking a saved file

- **WHEN** a file in the store with no record matches the listing's size, and reading it fails
  with an I/O error during its zip test
- **THEN** it isn't reported `bad`, no record is written, the file stays in place, stderr starts
  `patent-fetch: unexpected error:`, and the run exits 1

### Requirement: Changed upstream

When a run has a product's listing, a held file whose record's `filesize` or `lastmodified`
differs from the listing SHALL be flagged `bad` with reason `changed`, and SHALL NOT be downloaded.

#### Scenario: Listing size changed

- **WHEN** a run fetched the listing and a held file's record says 100 bytes but the listing says 120
- **THEN** it's reported `bad` with reason `changed`, nothing is downloaded, and the run exits 2 at
  the end

### Requirement: Missing file with an orphan record

A record with no file beside it SHALL NOT count as held. The file SHALL be treated as missing, and
its record replaced when the file is next stored.

#### Scenario: File deleted, record left

- **WHEN** a record exists at its path but its file doesn't
- **THEN** the file is reported `missing` by `--check`, and a download run fetches it

### Requirement: S3 store

`--store s3://<bucket>[/<prefix>]` SHALL name an S3-compatible store, such as Cloudflare R2, at the
endpoint in `PATENT_FETCH_S3_ENDPOINT`, signing for `PATENT_FETCH_S3_REGION` (default `auto`). With
no S3 store in the run, the tool SHALL make no cloud requests.

#### Scenario: Default is disk only

- **WHEN** the user downloads a file with only a disk store
- **THEN** the file is kept on disk and no cloud request is made

#### Scenario: Disk and S3

- **WHEN** the user downloads a file with `--store ./s --store s3://patents/raw`
- **THEN** the file is kept on disk and in the bucket `patents`

### Requirement: S3 key

An S3 object's key SHALL be the file's disk store path, under the location's prefix when it has
one.

#### Scenario: Key with a prefix

- **WHEN** `PTGRXML/2024/ipg240102.zip` is uploaded to `s3://patents/raw`
- **THEN** its key is `raw/uspto/ptgrxml/2024/ipg240102.zip` in the bucket `patents`

### Requirement: S3 credentials

The S3 store's access keys SHALL come from `PATENT_FETCH_S3_ACCESS_KEY_ID` and
`PATENT_FETCH_S3_SECRET_ACCESS_KEY` only, and SHALL never appear in flags, logs, or error output.
With an S3 store in the run and any of these or `PATENT_FETCH_S3_ENDPOINT` unset, the run SHALL stop
before any request, exit 1.

#### Scenario: Missing credentials

- **WHEN** the run has an S3 store and `PATENT_FETCH_S3_SECRET_ACCESS_KEY` isn't set
- **THEN** no request is made, stderr names `PATENT_FETCH_S3_SECRET_ACCESS_KEY`, and the exit code
  is 1

### Requirement: Read order across stores

Before any ODP request for a file, the tool SHALL look for it in each of the run's stores, in order.
ODP SHALL be asked only when no store holds the file.

#### Scenario: In the S3 store only

- **WHEN** the disk store lacks the file and the S3 store holds a verified copy
- **THEN** the file is pulled from S3 to disk and no ODP request is made

### Requirement: Fill missing stores

A copy held in one store SHALL be copied to each of the run's stores that lacks it, with no ODP
request, and the file reported `copied`. When the file came from ODP, stores with a local path
SHALL get it before any other. `--check` SHALL copy nothing, and SHALL report a file held in some
stores but not all as `missing`.

#### Scenario: Disk has it, S3 doesn't

- **WHEN** the disk store holds a verified copy and the S3 store lacks the file
- **THEN** the file is uploaded from disk, it's reported `copied`, and no ODP request is made

#### Scenario: Check with a gap in one store

- **WHEN** a `--check` run's disk store holds a verified copy and its S3 store lacks the file
- **THEN** it's reported `missing` and nothing is uploaded

### Requirement: Bad in any store

When any store's copy of a file is bad, the run SHALL flag it, make no ODP request for it, copy it
to no other store, go on to other files, and exit 2 at the end.

#### Scenario: Bad on disk, missing in S3

- **WHEN** the disk store's copy is truncated and the S3 store lacks the file
- **THEN** it's reported `bad`, nothing is uploaded or downloaded, and the run exits 2 at the end

### Requirement: Pulled files are checked

A file copied from the S3 store SHALL land in staging and pass the size check, a sha256 match with
its object record, and the full zip test before any other store gets it. A pulled file that fails
SHALL be deleted from staging, and the object SHALL be reported `bad` and left in place.

#### Scenario: Corrupt object

- **WHEN** an object's bytes don't match its record's `sha256`
- **THEN** nothing is written to disk, the object stays, it's reported `bad`, and no ODP request is
  made

### Requirement: Bad objects are remembered

With the ledger on, a run SHALL record an object that failed its pull checks with its ETag, and a
later run SHALL report it `bad` with that reason, without pulling it, while its ETag is unchanged.
With the ledger off, the warning SHALL say the next run pulls it again.

#### Scenario: Corrupt object, next run

- **WHEN** the ledger is on, the last run found an object bad, and its ETag hasn't changed
- **THEN** it's reported `bad` with the same reason, and no `get` or ODP request is made for it

#### Scenario: Corrupt object replaced

- **WHEN** the ledger recorded an object bad, and the object at that key now has another ETag
- **THEN** the run treats it as any other object

### Requirement: Source checked on upload

An upload SHALL hash the bytes it sends and compare them with the record's `sha256`. When they
differ, no object SHALL be stored, the source copy SHALL be reported `bad` with reason `sha256` and
left in place, and the run SHALL go on to other files.

#### Scenario: Disk copy rotted

- **WHEN** the disk store's copy of `ipg240102.zip` has its record's size but not its `sha256`, and
  the S3 store lacks the file
- **THEN** no object is stored, it's reported `bad` with reason `sha256` naming the disk store, and
  the run goes on to the next file

### Requirement: Bucket check

The first probe of an S3 store in a run SHALL list at most one key in the bucket, so a mistyped
bucket stops the run before any file reads as missing. A 404 SHALL stop the run naming the bucket.
A 403 SHALL stop the run saying the credentials need permission to list the bucket.

#### Scenario: No list permission

- **WHEN** the S3 credentials can read and write objects but not list the bucket
- **THEN** the run stops with exit 2 before any file is handled, and stderr says the credentials
  need list permission on the bucket

### Requirement: S3 folder listing

To find stored revisions, a run SHALL list each S3 store folder its range uses, such as
`<prefix>/uspto/ptgrxml/2024/`, once per run, with one `ListObjectsV2` request per 1,000 keys. A 404
or 403 SHALL stop the run as the bucket check does, exit 2. A `--check` run SHALL list too.

#### Scenario: One year of grants

- **WHEN** a run with `--store ./s --store s3://patents/raw --year 2024` starts
- **THEN** it lists `raw/uspto/ptgrxml/2024/` in the bucket `patents` once, before any ODP request

#### Scenario: Folder over 1,000 keys

- **WHEN** a folder in range holds 1,500 keys
- **THEN** it's listed in two requests, and a revision in either page is covered

#### Scenario: No list permission

- **WHEN** the S3 credentials can read objects but not list the bucket
- **THEN** the run stops with exit 2 before any file is handled, and stderr says the credentials
  need list permission on the bucket

### Requirement: S3 records

An S3 object SHALL carry the disk record's fields as object metadata, written in the same upload as
its body, and only for a file that passed the download checks or held-file verification. A file
pulled to disk SHALL get a record with the object's fields and a new `verifiedat`.

#### Scenario: Metadata matches the sidecar

- **WHEN** a held file with a sidecar is uploaded
- **THEN** the object's metadata holds the sidecar's `v`, `path`, `filesize`, `sha256`,
  `lastmodified`, `verifiedat`, and `arrived`

### Requirement: S3 verification

An S3 copy SHALL count as held only when its object size equals its record's `filesize`, checked
without reading the body. With the product's listing, the record's `filesize` and `lastmodified`
SHALL also match it, or the copy is `bad` with reason `changed`. An object with a bad record is
`bad`.

#### Scenario: Size mismatch

- **WHEN** the S3 store holds an object whose size disagrees with its record
- **THEN** no ODP request is made for it, it's reported `bad`, and the run exits 2 at the end

### Requirement: S3 object without a record

An object at a file's key with no record in its metadata SHALL be reported `bad` with reason
`record`. The S3 store SHALL NOT adopt it, and the run SHALL NOT replace it.

#### Scenario: Object uploaded by hand

- **WHEN** someone uploaded `ipg240102.zip` to its key with no metadata
- **THEN** it's reported `bad` with reason `record`, and nothing is uploaded or downloaded for it

### Requirement: No overwrite in S3

An upload of a bulk file SHALL NOT replace an existing object. If an object appears at the key
between the probe and the upload, the run SHALL leave it, keep the file where it was, and stop,
exit 2. The next run probes that object.

#### Scenario: Another runner uploaded first

- **WHEN** another machine uploads `ipg240102.zip` while this run is downloading it
- **THEN** this run's upload is refused, the file stays in staging or on disk, and the run stops
  with exit 2

### Requirement: Retrying S3 requests

An S3 request that fails with HTTP 5xx, HTTP 429, a network error, or a stall SHALL be retried, up
to 3 attempts in all, waiting 5 s before the second and 30 s before the third. A transfer SHALL
start again from zero. Any other HTTP status, an abort, and a source file that doesn't match its
record SHALL NOT be retried. A request that fails on its last attempt SHALL stop the run, exit 2,
as before.

#### Scenario: One HTTP 500 on a probe

- **WHEN** the S3 store answers HTTP 500 to a file's `HEAD`, then 200
- **THEN** the file is judged from the second answer and the run goes on

#### Scenario: Upload connection drops

- **WHEN** an upload's connection drops partway and the next attempt succeeds
- **THEN** the file is uploaded in full, reported done, and no ODP request is made

#### Scenario: Three failures

- **WHEN** the S3 store answers HTTP 503 to all three attempts at a request
- **THEN** the run stops with exit 2, stderr names the store and the status, and no ODP download is
  made for the file

#### Scenario: Not retried

- **WHEN** the S3 store answers HTTP 403
- **THEN** the run stops at once with exit 2, with no retry

### Requirement: Retried upload finds its own object

When a retried upload is refused because the key exists, the store SHALL compare the object with
what it sent. An object whose size and record match SHALL count as uploaded. Any other object SHALL
be treated as another runner's, as in "No overwrite in S3".

#### Scenario: Response lost after the object was stored

- **WHEN** an upload is stored but its response is lost, and the retry is refused with HTTP 412
- **THEN** the object matches what was sent, the file counts as uploaded, and the run goes on

### Requirement: Done in every store

A file SHALL count as done only when it's held in every store of the run. A failed upload SHALL
leave the file where it is and stop the run, exit 2, and the next run SHALL upload it with no ODP
download. A file downloaded from ODP SHALL still get its `downloaded` line before the stop.

#### Scenario: Upload fails

- **WHEN** a file is downloaded and verified but its upload fails
- **THEN** stdout has its `downloaded` line, the run stops with exit 2, and the file stays on disk
  or in staging

### Requirement: Staging-only runs

A download run with no disk store SHALL need `--staging-dir` or `PATENT_FETCH_STAGING_DIR`, else
exit 1 with an error starting `--staging-dir:`; a `--check` run needs neither. It SHALL stage one
file at a time, upload it, verify the upload, and then delete the staged copy. A failed upload SHALL
keep it as a checked copy.

#### Scenario: Small-disk runner

- **WHEN** a run with only an S3 store downloads two files
- **THEN** each is uploaded and verified, and staging is empty at the end

#### Scenario: Check with only an S3 store

- **WHEN** a `--check` run's only store is `s3://patents/raw` and no staging directory is set
- **THEN** the run checks the bucket and makes no error about staging

#### Scenario: No staging directory

- **WHEN** the run's only store is `s3://patents/raw` and no staging directory is set
- **THEN** stderr has an error starting `--staging-dir:`, no request is made, and the exit code is 1

### Requirement: Manual saves with no disk store

When a file is capped and the run has no disk store, the message SHALL say to save the file into a
disk store and rerun that file's date with that store before the S3 store. That run SHALL adopt the
file on disk and upload it, with no ODP request.

#### Scenario: New machine, one capped file

- **WHEN** the user saves `ipg240102.zip` at `./tmp-s/uspto/ptgrxml/2024/ipg240102.zip` and runs
  `download --from 2024-01-02 --to 2024-01-02 --store ./tmp-s --store s3://patents/raw`
- **THEN** the file is reported `adopted`, it's uploaded with `arrived: "manual"`, and no ODP
  download is made

### Requirement: Checked copy in staging

A file that passed its download or pull checks SHALL be kept in staging as `<file>`, with its record
beside it as `<file>.json`, until any store in the run holds it. Before any ODP download of a file
no store holds, a download run SHALL fill the run's stores from that checked copy, with no ODP
download.
`--check` SHALL NOT read staging.

#### Scenario: Upload failed last run

- **WHEN** the last staging-only run downloaded `ipg240102.zip` and its upload failed, and this run
  uses the same staging directory
- **THEN** the checked copy is uploaded, it's reported `copied`, staging no longer holds it, and no
  ODP download is made

### Requirement: Checked copy verification

A checked copy SHALL be used only when its size and sha256 match its record, its record names the
file's listing path, and its `lastmodified` matches the listing. A copy that fails SHALL be deleted
with its record and a warning naming the file, and the file treated as missing.

#### Scenario: Corrupt checked copy

- **WHEN** the checked copy's bytes don't match its record's `sha256`
- **THEN** stderr names the file, the copy and its record are deleted, and the file is downloaded as
  a missing one

### Requirement: Index file

A store's patent index SHALL be kept at `<source>/index.jsonl.gz` in the store, beside the product
folders: under the store directory on disk, and under the prefix in S3. It SHALL have no record. A
`download` run SHALL NOT read, write, or report it.

#### Scenario: On disk

- **WHEN** `index` runs with `--store ./s`
- **THEN** the index is at `./s/uspto/index.jsonl.gz`

#### Scenario: In S3

- **WHEN** `index` runs with `--store s3://patents/raw`
- **THEN** the index is the object `raw/uspto/index.jsonl.gz` in the bucket `patents`

#### Scenario: Download run

- **WHEN** a store with an index is used by `download --check`
- **THEN** no output line names the index

### Requirement: Replacing the index

The index SHALL be the only file a store replaces. It SHALL be replaced whole, so a reader sees the
old index or the new one, never part of one. In S3 the write SHALL be conditional on the object
being the one last read, or on there being none. On disk the file SHALL be read again just before
it's replaced.

#### Scenario: Changed in S3 since it was read

- **WHEN** another run replaced the index object after this run read it
- **THEN** this run's write is refused, and the other run's index is still in place

#### Scenario: Two writes at once in S3

- **WHEN** two runs read the same index object and both write at the same moment
- **THEN** exactly one write succeeds and the other is refused

#### Scenario: Two first writes in S3

- **WHEN** a bucket has no index and two runs both write one
- **THEN** exactly one write succeeds and the other is refused

#### Scenario: Killed while writing on disk

- **WHEN** the process is killed while saving the index
- **THEN** the store still has the earlier index, complete
