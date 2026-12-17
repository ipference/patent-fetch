# Tasks

## 1. `--type all`

- [ ] 1.1 Accept `all` in `list()` (`lib/actions/list.mjs`), returning grant rows, then application
      rows, and update the `--type` usage error and `list --help`; verify tests in
      `test/list.test.mjs` for `--type all --year 2024` (literal first and last rows of each type)
      and the error text
- [ ] 1.2 Export `TYPE_BY_PRODUCT` from `lib/catalog.mjs`, and in `download.mjs` take the type from
      each file's product in `storedRevisions`, `listingFor`, `saveAt`, and the closing warning (one
      line per type), with the queue running each type's rows, then its revisions; verify tests in
      `test/download.test.mjs` that `--type all` orders grants, grant revisions, applications, then
      application revisions, and that an unconfirmed application revision's warning says
      `--type application` while a grant's doesn't
- [ ] 1.3 Update `download --help` for `--type all`; verify `test/cli.test.mjs` help assertions
- [ ] 1.4 `npm run check` passes

## 2. The key only where it's used

- [ ] 2.1 Drop the up-front key check in `download`, and report a file that needs a listing with no
      key `skipped` (`no-key`), warning once; verify tests in `test/download.test.mjs` for: no key
      with a file in no store (`skipped`, exit 2, no ODP request), no key with every file held across
      disk and S3 (`copied` and `held`, exit 0), no key with a hand-saved file (`skipped`, no record
      written), and `--check` with an unrecorded file and no key (`skipped`, exit 2)
- [ ] 2.2 Keep `--find-revisions` without a key at exit 1; verify the existing test still passes
- [ ] 2.3 Update tests that expected exit 1 for a missing key to the new behavior, each asserting
      literal stdout lines and the exit code
- [ ] 2.4 Update `download --help` ("Needs USPTO_API_KEY ...") and the key bullet in
      `docs/downloads.md`; verify the help test
- [ ] 2.5 `npm run check` passes

## 3. Listing S3 folders

- [ ] 3.1 Teach `fakeS3` in `test/helpers.mjs` to answer `ListObjectsV2` with `prefix`,
      `delimiter`, `max-keys`, and `continuation-token`, keeping the bucket check working; verify
      `test/s3-store.test.mjs` still passes
- [ ] 3.2 Implement `names(dir)` in `lib/store/s3.mjs`, sharing the 404 and 403 messages with the
      bucket check, and update the `names` doc comment in `lib/store/store.mjs`; verify tests in
      `test/s3-store.test.mjs` for an empty folder, a 1,500-key folder in two pages, keys under the
      prefix only, an XML-escaped key, a 403, a 404, and a 500 then 200 retry
- [ ] 3.3 Verify in `test/download.test.mjs` that a revision only S3 holds is pulled to disk and
      reported `copied` with no key and no ODP request, that the folder is listed once per run, and
      that `--check` reports it `missing` on disk
- [ ] 3.4 Update `docs/downloads.md` (Revisions: drop "a run doesn't list the bucket"; S3 stores: the
      list request per folder and the catch-up example with `--type all` and no key) and `README.md`;
      verify the commands shown match `download --help`
- [ ] 3.5 `npm run check` passes

## 4. Release note

- [ ] 4.1 Add a `patch` changeset with `npx changeset` covering `--type all`, revisions from S3, and
      the key needed only per file (noting exit 2, not 1, with no key); verify the file is in
      `.changeset/`
- [ ] 4.2 `npm run check` passes

## Workflow follow-up

- On the Mac, run `patent-fetch download --type all --env <file>` with no key against the bucket and
  confirm a second run reports every file `held`.
- Archive the change after review.
