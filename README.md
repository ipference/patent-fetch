# Patent Fetch 📜

[![npm version](https://img.shields.io/npm/v/patent-fetch)](https://www.npmjs.com/package/patent-fetch)
[![CI](https://github.com/ipference/patent-fetch/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ipference/patent-fetch/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/patent-fetch)](https://github.com/ipference/patent-fetch/blob/main/LICENSE)

Bulk download of USPTO full-text patent files from the Open Data Portal (ODP).

## Install

Needs Node.js 20.15+, or 22.2 and later.

```sh
npm install --global patent-fetch
patent-fetch --help

# Or run it without installing
npx patent-fetch --help
```

## `list`

Lists the weekly US full-text bulk files for a type and date range, as a JSON array on stdout. It
makes no network calls and needs no API key.

```sh
patent-fetch list --year 2024                      # grants (the default type)
patent-fetch list --type application --from 2024-03 --to 2024-06
patent-fetch list --from 2026-10                   # --to defaults to today (UTC)
patent-fetch list --to 1980                        # --from defaults to the first week
patent-fetch list --from 2024-03 --to 2024-03 | jq -r '.[].file'
patent-fetch list --year 2024 | jq -r '.[] | [.date, .file, .apiUrl] | @csv'   # CSV
```

Dates take `YYYY`, `YYYY-MM`, or `YYYY-MM-DD`. With no range, `list` gives every file to date.
Grants run from 1976-01-06 (Tuesdays), applications from 2001-03-15 (Thursdays). Each file looks
like this:

```json
{
  "date": "2023-07-13",
  "type": "application",
  "country": "US",
  "product": "APPXML",
  "file": "ipa230713_r1.zip",
  "revision": "r1",
  "webUrl": "https://data.uspto.gov/ui/datasets/products/files/APPXML/2023/ipa230713_r1.zip",
  "apiUrl": "https://api.uspto.gov/api/v1/datasets/products/files/APPXML/2023/ipa230713_r1.zip"
}
```

- `webUrl` is the file on the ODP website, for a browser. It answers with JSON holding a
  short-lived signed download link (`{"Location": "https://data.uspto.gov/files/...?Expires=..."}`).
  It has its own limit: after 8 requests for a file it answers 429 and asks you to wait 7 days.
  Scripts get the site's HTML app instead, since the JSON needs a browser's AWS WAF token.
- `apiUrl` is the bare API download URL, which needs an API key. A request redirects to the same
  kind of signed link and counts as a download.
- A revised week lists the original, then each revision (`r1`, `r2`). Revisions come from a catalog
  snapshot, so a notice on stderr says when a range ends after it. `download` also picks up
  [newer ones](docs/downloads.md#revisions).

Run `patent-fetch list --help` for every flag.

## `download`

Downloads the files `list` prints for the same range into one or more stores, one at a time, then any
[newer revisions](docs/downloads.md#revisions) of them in a store or in an ODP listing it fetches.
Files already held are checked, not fetched. `--type all` covers grants, then applications. It
needs a store: `--store <location>` (a directory, a `file:` URL, or `s3://<bucket>[/<prefix>]`,
repeatable), `--store-dir <path>`, `PATENT_FETCH_STORES`, or `PATENT_FETCH_STORE_DIR`.
`USPTO_API_KEY` is needed only for a file in no store, or held with no record.

```sh
export USPTO_API_KEY=...
patent-fetch download --year 2024 --store ~/patents
patent-fetch download --year 2024 --store ~/patents --check   # report held, missing, bad; fetch nothing
```

Settings come from the environment. [.env.example](.env.example) lists every variable. Copy it to
`.env` and pass it with `--env` on `download`, `index`, `find`, or any `ledger` command. The file
isn't expanded (no `~` or `$VAR`), so use full paths. A variable already in the environment wins over the file, so a
secrets manager can supply the keys while `.env` holds the rest, as with 1Password's `op run`:

```sh
patent-fetch download --year 2024 --env .env
op run --env-file .env.op -- patent-fetch download --year 2024 --env .env
```

Press Ctrl-C once to stop: the file in flight finishes, and rerunning the same command picks up
where it left off. See [Stopping and resuming a run](docs/downloads.md#stopping-and-resuming-a-run).

[docs/downloads.md](docs/downloads.md) covers the store layout, file records, S3 stores such as
Cloudflare R2, output and exit codes, and what to do about each refusal, stop, and bad file.

## `index` and `find`

`index` records which patent numbers each stored grant and application zip holds, in one small file
per store. `find` looks numbers up in it, without opening a zip. Neither contacts ODP or needs an API
key.

```sh
patent-fetch index --store ~/patents               # reads only zips not indexed yet
patent-fetch find 11,856,757 --store ~/patents
patent-fetch find "US 11856757 B2" 2024/0000001 --store ~/patents | jq -r '.[].copies[0].zip'
```

[docs/index.md](docs/index.md) covers updating an index on a schedule, the order of copies, numbers
not found, and the file's format.

## The download ledger

ODP allows 20 downloads per bulk file per API key per year, and doesn't report how many you've used.
The optional ledger keeps that count and refuses a download once a file has 15 attempts in a year.
It's off by default; turn it on with `--ledger-dir <path>` or `PATENT_FETCH_LEDGER_DIR`.

```sh
export PATENT_FETCH_LEDGER_DIR=~/patent-ledger
patent-fetch ledger init      # once per machine: choose its host name
patent-fetch ledger status    # counts, blocks, and each host's last record
```

[docs/ledger.md](docs/ledger.md) covers the commands, refusals and file states, the record format,
`ledger status` output, and keeping a ledger in sync across machines.

## Development

See [docs/development.md](docs/development.md).
