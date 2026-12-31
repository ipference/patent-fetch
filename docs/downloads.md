# Downloads

`patent-fetch download` fetches the files `patent-fetch list` prints for the same range into one or
more stores, on disk or in an S3 bucket, one at a time. It also covers [newer revisions](#revisions)
of them, in a store or in a listing it fetches. A file already held is checked, never fetched again. Run
`patent-fetch download --help` for every flag.

```sh
export USPTO_API_KEY=...
patent-fetch download --year 2024 --store ~/patents
patent-fetch download --year 2024 --store ~/patents --check   # report only: no downloads, no writes
```

## Revisions

ODP sometimes posts a revision (`_r1`, `_r2`) of a week's file, at times years later. `list` and
`download` know those in the built-in catalog. A run also processes newer revisions of the weeks in
range, after each type's files:

- **In a store:** any whose file or record is in any of the run's stores, beside its original. A run
  lists each store's folders in range to find them. They're checked, adopted, and copied like any
  other file, with no ODP request when held with a record.
- **In a listing:** any in a product's listing, when the run fetches it, which it does when a file in
  range isn't held with a record. Stderr names them. If a run ends without confirming one is in every
  store, rerun its week with `--find-revisions`, as the last warning says.

When every file is held, no listing is fetched, and a notice says later revisions weren't looked for,
whatever the range. `--find-revisions` fetches the listing of every product in range anyway. It needs
`USPTO_API_KEY`, and takes about 14 requests per product, which aren't downloads. To check old
weeks for late revisions without downloading:

```sh
patent-fetch download --year 2023 --store ~/patents --check --find-revisions
```

## Where files go

```
<store>/<source>/<product>/<year>/<file>        # all lowercase
<store>/uspto/ptgrxml/2024/ipg240102.zip
<store>/uspto/ptgrxml/2024/ipg240102.zip.json   # its record
<store>/.staging/ipg240102.zip.part             # while downloading
<store>/uspto/index.jsonl.gz                    # the patent index, if "patent-fetch index" ran
```

- `--store <location>` sets a store: a directory path, a `file:` URL such as
  `file:///Volumes/pat/store`, or `s3://<bucket>[/<prefix>]` (see [S3 stores](#s3-stores)).
  `--store-dir <path>` is shorthand for one `--store <path>` and can't be combined with `--store`.
  With neither flag, `PATENT_FETCH_STORES` (comma-separated) is used, else `PATENT_FETCH_STORE_DIR`.
  One store is required.
- `--staging-dir` sets where a download lands (default `PATENT_FETCH_STAGING_DIR`, else
  `<disk store>/.staging`). The `.part` file is checked there, then copied into the stores. A
  leftover `.part` is deleted before that file's next download, which starts from zero.
- `USPTO_API_KEY` is the API key. It's read from the environment or the `--env` file, sent only to
  the API host, and never sent to the signed download URL or printed. Only a file that needs a
  listing needs it: one no store holds, or one held with no record. Without it, such a file is
  `skipped` (`no-key`), the run goes on, and it exits 2. `--find-revisions` with no key is a usage
  error.
- `--env <path>` reads variables from a `.env` file. A non-empty process variable wins over the
  file. The file can't set `HOME` or `XDG_STATE_HOME`. Given twice, the last one wins.
- `--source` (default `uspto`) is the path's first folder and picks the ledger's rules.

Each file has a record, `<file>.json`, written after the file passes its checks:

```json
{
  "v": 1,
  "path": "PTGRXML/2024/ipg240102.zip",
  "filesize": 91833211,
  "sha256": "9f2c...e41a",
  "lastmodified": "2024-01-02 00:15:04",
  "verifiedat": "2026-11-02T09:16:41.503Z",
  "arrived": "api"
}
```

`path` keeps ODP's case and is what the manual link is built from. `filesize` and `lastmodified`
come from ODP's listing. `arrived` is `api` for a download and `manual` for a file found in place
(saved from the website, or copied in).

## What "done" means

A file is done when it has a record: it matched the listing's size and passed a full zip test (every
entry inflated, CRC and size compared). Each run re-checks a held file's size and zip structure
against its record with no request.

A run prints one JSON line per file on stdout, as each resolves, and progress and a summary on
stderr (see [Progress](#progress)):

```json
{
  "date": "2024-01-02",
  "product": "PTGRXML",
  "file": "ipg240102.zip",
  "path": "uspto/ptgrxml/2024/ipg240102.zip",
  "state": "downloaded",
  "at": "2026-11-17T21:48:40.123Z"
}
```

`reason` is added before `at` when there is one. `at` is the UTC time the file resolved.

| State        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `held`       | In the store with a record, and intact.                                    |
| `adopted`    | In the store with no record; checked against the listing and now recorded. |
| `downloaded` | Fetched, checked, and stored.                                              |
| `copied`     | Copied from another store, or a checked copy in staging; no download.      |
| `missing`    | Not in every store (`--check` only).                                       |
| `adoptable`  | In the store with no record, and would be adopted (`--check` only).        |
| `bad`        | Held, but failed a check. Left in place. See `reason` below.               |
| `refused`    | The ledger refused the download. See `reason` below.                       |
| `skipped`    | Not attempted: `no-space`, `unlisted`, or `no-key`.                        |

The run exits 0 only when every file is `held`, `adopted`, `downloaded`, or `copied` (only `held` with
`--check`). A `bad`, `refused`, or `skipped` file lets the run continue and exits 2 at the end. A
stop exits 2 at once, and later files get no line. Usage errors exit 1.

How it treats ODP:

- Requests are serial, and downloads start at least 5 s apart.
- A product's listing is fetched once per run, and only when one of its files has no record, or with
  `--find-revisions`. A listing is not a download attempt.
- Before reserving a download, it checks that staging (and the store, if on another filesystem) has
  the file's size plus 256 MiB free.
- Any download outcome other than success stops the run, since a bad body may be a block page.

The ledger is optional and off by default (`--ledger-dir` or `PATENT_FETCH_LEDGER_DIR`). With it
off, a run prints `ledger off; per-file download quota is not tracked`, and nothing limits how many
times a file is fetched. See [ledger.md](ledger.md).

## What you see, and what to do

| You see                                                                       | What to do                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refused`, `quota-cap` or `likely-capped`                                     | The file is at its yearly cap. Download it by hand and save it at its store path; the next run adopts it. See [Downloading a capped file by hand].                                                                                                                                                                                                                      |
| `refused`, `needs-allow-repeat` (stops the run)                               | An earlier attempt didn't end ok. Check `patent-fetch ledger status <product>/<file>`, then rerun with `--allow-repeat`.                                                                                                                                                                                                                                                |
| HTTP 429 on a download (`quota-429`) or a listing, or `key-blocked`           | The run stops. ODP blocks the key until the weekly reset, Sunday 00:00 UTC. Wait, or run `patent-fetch ledger unblock` only if you know it was a burst. A download's 429 may also mean the file is at its cap: see [Downloading a capped file by hand] and [HTTP 429].                                                                                                  |
| `download ended "html"`, `"rejected"`, or `"http-error"` (stops the run)      | Nothing is stored and the `.part` is deleted. The attempt counts, so with the ledger on the next try needs `--allow-repeat`. Don't loop it: an HTML page may be a block page.                                                                                                                                                                                           |
| `finishing <file>, then stopping`, then `stopped by SIGINT`                   | A graceful stop, from one Ctrl-C. The files it names finished and are stored. Rerun to continue. See [Stopping and resuming a run].                                                                                                                                                                                                                                     |
| `interrupted by SIGINT` or `SIGTERM` (a second Ctrl-C, or `kill`)             | The download was aborted, its `.part` deleted, and the run exits 2. With the ledger on, the attempt is recorded `aborted`, so the next try needs `--allow-repeat`.                                                                                                                                                                                                      |
| `download stalled`, `zip check stalled`, or `hashing stalled` (stops the run) | No data came, or the zip check or hash read none, for `--stall-timeout`, such as after the laptop slept or the network dropped. After a download, the `.part` is deleted, and with the ledger on the attempt is recorded `stalled`, so the next try needs `--allow-repeat`. A saved file being adopted is left in place: just rerun. See [Stopping and resuming a run]. |
| `bad`                                                                         | Left in place and never downloaded again automatically. Check `patent-fetch ledger status <product>/<file>` before deleting it, since a re-download spends quota. Reasons are below.                                                                                                                                                                                    |
| `skipped`, `no-space`                                                         | Free up room in staging (and in the store, if it's on another filesystem), then rerun.                                                                                                                                                                                                                                                                                  |
| `skipped`, `unlisted`                                                         | The catalog or your disk store has the file, but ODP's listing doesn't. Nothing to do in the tool.                                                                                                                                                                                                                                                                      |
| `skipped`, `no-key`                                                           | The file needs ODP and `USPTO_API_KEY` isn't set. Set it and rerun, or let a run that has it fetch the file.                                                                                                                                                                                                                                                            |
| `a file appeared at <path> during the download` (stops the run)               | Someone saved the file mid-run. It's kept and the download deleted. Rerun: it's adopted or flagged `bad` like any held file.                                                                                                                                                                                                                                            |
| `a copy appeared at <store> <path> during the run` (stops the run)            | Another machine uploaded the file first. Your copy is kept where the message says. Rerun: the next run checks the other copy.                                                                                                                                                                                                                                           |
| `copy to <store> failed` or `copy from <store> failed` (stops the run)        | A network error, HTTP error, or stall, after three tries. Your copy is kept where the message says, and no quota was spent. Rerun once the store is reachable.                                                                                                                                                                                                          |
| `not a regular file` or `can't read it` (stops the run)                       | Something other than a readable file sits at the store path. Fix it or move it aside, then rerun.                                                                                                                                                                                                                                                                       |

[Downloading a capped file by hand]: #downloading-a-capped-file-by-hand
[Stopping and resuming a run]: #stopping-and-resuming-a-run
[HTTP 429]: ledger.md#http-429

`bad` reasons:

| Reason       | Meaning                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `size`       | The file's size differs from its record (or, with no record, from the listing).                                                             |
| `sha256`     | A copy's bytes don't match its record's hash, found when it's pulled from S3 or uploaded. The copy is left in place.                        |
| `zip`        | The zip is truncated or damaged, or failed the full test.                                                                                   |
| `zip-method` | An entry uses a compression method the checker doesn't support (only stored and deflate).                                                   |
| `record`     | The record is unreadable, invalid, or for another file (its `path` differs), or an S3 object has no record in its metadata.                 |
| `changed`    | The listing's size or date differs from the record (checked only when the run fetched that listing). Decide by hand; nothing is downloaded. |

## S3 stores

An S3 store keeps each file as an object in a bucket, such as on Cloudflare R2, AWS S3, or Backblaze
B2. Its key is the disk store path under the location's prefix, so `s3://patents/raw` keeps
`ipg240102.zip` at `raw/uspto/ptgrxml/2024/ipg240102.zip` in the bucket `patents`. The record goes in
the object's metadata (`x-amz-meta-sha256` and so on), written in the same upload.

| Variable                            | Meaning                                                            |
| ----------------------------------- | ------------------------------------------------------------------ |
| `PATENT_FETCH_S3_ENDPOINT`          | Such as `https://<account-id>.r2.cloudflarestorage.com` for R2     |
| `PATENT_FETCH_S3_REGION`            | Signing region (default `auto`, right for R2)                      |
| `PATENT_FETCH_S3_ACCESS_KEY_ID`     | Access key id. Secret: keep it in the environment, never in a flag |
| `PATENT_FETCH_S3_SECRET_ACCESS_KEY` | Secret access key. Secret, as above                                |

The keys need to read, write, and list objects in the bucket. The first probe lists the bucket, so a
mistyped bucket stops the run before files read as missing; a refused listing stops it too. On R2,
an "Object Read & Write" token scoped to the bucket is enough.

A run can have one disk store and one S3 store, in the order given. For each file, it checks every
store first. A copy held in one fills the others, with no ODP request, and the file reports
`copied`. ODP is asked only when no store holds the file. Put the disk store first: it's read first,
and a download lands on disk before it's uploaded. A file is done only when every store holds it.

```sh
# Upload everything already on disk. No ODP downloads: one HEAD and one PUT per file.
patent-fetch download --store ~/patents --store s3://patents/raw
# Catch a disk store up from the bucket, grants and applications. With no USPTO_API_KEY, nothing
# goes to ODP: a file neither store holds is skipped (no-key), and the run exits 2.
patent-fetch download --type all --store ~/patents --store s3://patents/raw
# A small-disk runner with no disk store keeps one file at a time in staging.
patent-fetch download --year 2024 --store s3://patents/raw --staging-dir ~/pf-staging
```

- Each run lists each S3 folder in range once, such as `raw/uspto/ptgrxml/2024/`, to find stored
  [revisions](#revisions): one request per 1,000 keys, so about one per year folder. It sends one
  `HEAD` per file per S3 store, and a `PUT` and `HEAD` per upload. An upload never
  replaces an object (`If-None-Match: *`). If one appears mid-run, such as from another machine, the
  run stops and the next run checks it.
- An object uploaded outside the tool has no record and is flagged `bad` (`record`). Upload through
  the tool instead.
- A copy pulled from S3 lands in staging and gets the full checks (size, sha256, zip test) before it
  goes on disk. With the ledger on, a copy that fails is recorded with its ETag, and later runs flag
  it with no pull until the object is replaced. With it off, each run pulls it again.
- An upload hashes what it sends. A disk copy whose bytes no longer match its record is flagged
  `bad` (`sha256`), nothing is uploaded, and the run goes on.
- A run with no disk store needs `--staging-dir` or `PATENT_FETCH_STAGING_DIR`. A file that passed
  its checks is kept there as `<file>` and `<file>.json` until a store holds it, so a failed upload
  costs no second download. Keep the same staging directory across runs; the next run uploads it.
  It checks that copy against the listing, so it needs `USPTO_API_KEY`.

Every S3 request gets up to three tries, waiting 5s, then 30s (at most 35s added). It retries HTTP
5xx and 429, a dropped connection, and a stall (`--stall-timeout`), and prints a yellow line such as
`ipg240102.zip: s3://patents/raw: HTTP 500; retrying in 5s`. Any other status (403, 404, a
missing bucket), an existing object (412), a disk copy that doesn't match its record, and an abort
are never retried; a second Ctrl-C ends a wait at once. A retried upload that finds the object it
already stored (its response was lost) counts as uploaded. No ODP request or quota is involved.

## Progress

Progress goes to stderr, so stdout stays one JSON line per file. A run prints:

```
patent-fetch: 53 files in range, 2025-01-07 to 2025-12-30
patent-fetch: PTGRXML listing: fetching
patent-fetch: PTGRXML listing: 1312 files in 14 pages, 18s
patent-fetch: ipg250107.zip: downloading 1.21 GB
patent-fetch: ipg250107.zip: checking the zip
patent-fetch: ipg250107.zip: downloaded 1.21 GB in 1m28s, 13.8 MB/s
patent-fetch: 2 downloaded, 50 held in 4m12s
```

It also says when it waits on something other than its own pacing: a listing retry
(`PTGRXML listing: HTTP 503; retrying in 5s`), and a busy ledger lock with `--on-busy wait`, once.
Adopting a saved file prints `checking a saved file (1.21 GB)` first. The last line is the summary,
which ends with the run's total time.

While a download is in flight:

- **On a terminal**, one live line is rewritten in place: `ipg250107.zip 34% 412 MB/1.21 GB 13.7
  MB/s`. Warnings and results print on their own lines above it, and it's cleared before the
  summary. Speed is the average since the first byte.
- **Not on a terminal** (such as `2> run.log`), a line is printed every 30 s per download instead:
  `ipg250107.zip: 412 MB of 1.21 GB (34%), 13.7 MB/s`. A download that ends sooner prints none.

A download that goes quiet keeps updating. After 5 s with no data, `no data for 12s` replaces its
speed, on the live line and in the 30 s lines, until data resumes or `--stall-timeout` (60s by
default) stops the run.

Output is colored on a terminal: warnings and waits yellow, errors red, a finished download green,
the `state` on stdout by result, and the `patent-fetch:` prefix dim. It's plain in a pipe or file,
and off with `NO_COLOR` set. `FORCE_COLOR=1` turns it on for stderr anywhere, but stdout is colored
only on a terminal, so `> out.jsonl` or `| jq` always gets plain JSON lines.

`-q, --quiet` prints only warnings, errors, stop messages, and the summary, with no live line.
`-v, --verbose` adds each listing page, each pacing wait, and each lock poll. Both together are a
usage error.

`--timestamps` starts every stderr line with the UTC time to the second, such as:

```
2026-11-17T21:48:27Z patent-fetch: ipg180628.zip: downloading 139 MB
```

It covers progress lines, warnings, the summary, and a final stop or error line, but not the live
line on a terminal. It suits a run logged to a file (`2> run.log`), where it shows when a stall
began or how fast the run is going. Without it, stderr is unchanged. Each line on stdout always
ends with `at`, whatever the flag.

## Stopping and resuming a run

Press Ctrl-C once. That's the normal way to stop: the file in flight finishes and is stored, no new
file starts, and the run exits 2. It prints `finishing <file>, then stopping; Ctrl-C again aborts
them` at once, and `stopped by SIGINT after finishing <file>; run again to continue` at the end,
or `nothing left in range` when that was the last file. Either way it exits 2, so a loop stops.

| Stop                        | The file in flight                                                                      | Quota                                       | Next run                                                                                   |
| --------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| One Ctrl-C                  | Finishes, with its checks and record.                                                   | Nothing extra.                              | Rerun.                                                                                     |
| `kill -INT <pid>`           | The same as one Ctrl-C, from another shell.                                             | Nothing extra.                              | Rerun.                                                                                     |
| Two Ctrl-Cs, over 1 s apart | Aborted, and its `.part` deleted. Recorded `aborted` with the ledger on.                | Its attempt counts, with nothing to show.   | With the ledger on, `--allow-repeat` for that file.                                        |
| `kill <pid>` (SIGTERM)      | The same as two Ctrl-Cs.                                                                | Its attempt counts, with nothing to show.   | With the ledger on, `--allow-repeat` for that file.                                        |
| Three Ctrl-Cs               | The process ends at once. The `.part` stays until that file's next download deletes it. | Its attempt counts, and is left unresolved. | With the ledger on, `--allow-repeat` for that file. The lock is taken over with a warning. |

Ctrl-Cs less than 1 s apart count as one, since a wrapper (`op run`, for one) can deliver one keypress
twice. Use SIGTERM only when the run must end now, such as a shutdown.

If the laptop sleeps or the network drops mid-download, the connection usually goes quiet instead of
failing. After `--stall-timeout` (default `60s`, at most `24h`) with no data, the run gives up on that file: the
`.part` is deleted, the run exits 2, and with the ledger on the attempt is recorded `stalled`. The
attempt counts, so once the network is back, rerun with `--allow-repeat`. On a Mac the timer may
not count time asleep, so it can run out up to a minute after waking.

The full zip check that follows a download has the same limit on data read. A check that reads
nothing for `--stall-timeout` stops the run with `zip check stalled`, and is handled like a stalled
download: the `.part` is deleted, the attempt is recorded `stalled`, and the rerun needs
`--allow-repeat`. The file may be fine; its check was what got stuck. When adopting a saved file, a
stalled check, or a stalled hash of it for its record (`hashing stalled`), leaves the file in place
with no record, and a plain rerun checks it again. A read error during the check (such as EIO) isn't
taken as damage: the run stops with `unexpected error`, and the file is neither stored nor flagged
`bad`.

To keep a long run going, plug in, keep the lid open, and run one year at a time under
`caffeinate`. `-i` stops idle sleep, and `-s` stops system sleep, but only on AC power. `|| break`
ends the loop on any stop, including a Ctrl-C:

```sh
for year in 2021 2022 2023 2024; do
  caffeinate -is patent-fetch download --year "$year" || break
done
```

To resume, run the same command again. Held files are checked, not fetched, so it picks up at the
first file that isn't done. `patent-fetch ledger status <product>/<file>` shows what happened to a
file that stopped.

## Downloading a capped file by hand

A file at its yearly cap can still be downloaded from the ODP website, which doesn't spend the API
key's quota. The run then adopts it with no download.

1. Find its link. With the ledger on, the `refused` message gives it. With it off, a download's
   HTTP 429 stop gives it, and `patent-fetch list` prints it as `webUrl`. The website allows only
   a few tries per file.
2. Save it at its store path, the `path` in its output line under the store directory, such as
   `<store>/uspto/ptgrxml/2024/ipg240102.zip`. Keep the exact name, all lowercase. Don't write a
   `.json` record; the run does that. With only an S3 store, save it under any directory and run
   that file's date with that directory as a disk store before the S3 one, such as
   `--from 2024-01-02 --to 2024-01-02 --store ./tmp-s --store s3://patents/raw`; the file is
   adopted on disk, then uploaded.
3. Optionally, `download --check` reports it `adoptable`.
4. Run `download`. It fetches the product's listing, checks the size and the full zip test, writes a
   record with `arrived: "manual"`, and reports `adopted`. Nothing is added to the ledger.

Adopting needs a listing call, so after an HTTP 429 it waits until the key's block lifts (the stop
message gives the time). If the file is `bad` (a partial download, or the wrong file), replace it
before running `download` again. With the ledger off, a missing file would be fetched from the API.

## Getting to a full set

Run `patent-fetch download --check` over the range until it exits 0. It reports each file as `held`,
`adoptable`, `missing`, `bad`, or `skipped`, and sends no download and writes no record or staging
file. Then a plain `download` fetches the `missing` files and adopts the `adoptable` ones.
