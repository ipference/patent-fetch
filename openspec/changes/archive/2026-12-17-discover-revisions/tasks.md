# Tasks

Each group leaves `npm run check` green. Tests use the fake ODP and S3 servers, never live calls.

## 1. Match listed names to revisions

- [x] 1.1 In `lib/catalog.mjs`, add a function that takes a type, a range, a product, and listed file
      names, and returns `CatalogFile` rows for revisions the catalog lacks, by date and then
      revision number (`r10` after `r2`). Verify in `catalog.test.mjs` with literal rows for: a new
      `r1`; a new `r2` of a week whose `r1` is known; an APS name; names outside the range, for
      another product, and with other suffixes; and no new rows from `odp-listing.json`. Run
      `npm run check`

## 2. Process found revisions

- [x] 2.1 In `lib/actions/download.mjs`, when `listingFor` fetches a listing, queue its new revisions,
      and process the queue after the catalog rows, with each row's own path instead of
      `catalogPath`. Verify with download tests for "New revision of an earlier week", "Revision
      already held", "Revision held in one store", "Revision outside the range", "Check mode", and
      "Other new file", asserting result lines and request counts
- [x] 2.2 Cover the rules a revision inherits: with the ledger on, its reservation has the right
      `file` and `path`; its download starts at least 5 s after the one before; a Ctrl-C on the last
      catalog file with a revision queued starts no new download, and stderr says to run again, not
      `nothing left in range`. Verify with download and signal tests
- [x] 2.3 Add a progress event for revisions found, printed as in the "Revision found" scenario at
      every level but quiet. Verify the literal line for one and for two revisions, then run
      `npm run check`

## 3. The flag and the notice

- [x] 3.1 Add `--find-revisions` to `bin/patent-fetch.mjs` and its help, and fetch every product in
      range before the first file when it's set. Verify with tests for the three "Find revisions
      flag" scenarios, an empty range, and a range over both `PTGRAPS` and `PTGRXML`
- [x] 3.2 Have `list` return its snapshot notice apart from its other notices. `patent-fetch list`
      prints it as before; `download` prints its own at the end, per "Revision messages". Verify that
      the `list` tests pass unchanged, and with tests for "No listing fetched" and "Listing fetched"
- [x] 3.3 Document it: the flag and the rule in `docs/downloads.md`, including checking old weeks with
      `--check --find-revisions`; the revisions bullet in `README.md`; and in `docs/development.md`,
      that refreshing the catalog now matters only to `list` and to runs that fetch no listing. Add a
      `patch` changeset. Run `npm run check`
- [x] 3.4 Warn at the end of any run that leaves a found revision unfinished, and note it in
      `docs/downloads.md`. Verify with tests for a failed upload, a Ctrl-C, `--check`, and none left
- [x] 3.5 Keep the listing gap from one product to the next, and name `--type` in an application's
      manual-save rerun command. Verify with download tests

## Workflow follow-up

- Archive with `/opsx:archive discover-revisions` once the tasks are done.
