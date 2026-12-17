# Tasks

Each group leaves `npm run check` green. Tests use the fake ODP and S3 servers, never live calls.

## 1. Cover revisions on disk

- [ ] 1.1 Add the optional `names` method to the `Store` typedef in `lib/store/store.mjs` and implement
      it in `lib/store/disk.mjs`. Verify with disk store tests for a folder with files, a missing
      folder (`[]`), and an unreadable path (`StopError`)
- [ ] 1.2 In `lib/actions/download.mjs`, read the folders of the rows in range before any request and
      queue the stored revisions, from zips and records, through `newRevisions`. Verify with download
      tests for every "Revisions stored on disk" scenario, plus a revision in the wrong year's folder
      and an unrelated file, asserting result lines and request counts
- [ ] 1.3 Have `listingFor` skip revisions already seen and sort those still waiting. Verify with tests
      for "Revision already held" and "Stored and listed revisions together", and one where adopting a
      stored revision triggers the listing that finds another
- [ ] 1.4 With the ledger on, verify with a test that a record with no zip makes one reservation under
      the revision's own name, and is `refused` at the cap with no download
- [ ] 1.5 Document it in the Revisions section of `docs/downloads.md`, including that revisions held
      only in S3 need `--find-revisions`. Check that "Downloading a capped file by hand" is now right
      for revisions as written. Add a sentence to `.changeset/find-revisions.md`. Run `npm run check`

## 2. Correct the messages

- [ ] 2.1 Print the closing notice when `today` is after `SNAPSHOT_DATE`, whatever the range. Verify
      with tests for "Range that ended before the snapshot" and "Listing fetched", and with `today` on
      the snapshot date (no notice). Update the sentence about it in `docs/downloads.md`
- [ ] 2.2 For a revision found only in a listing, say `The next run with --find-revisions` in the
      failed-copy message and both "appeared" messages. Verify the literal text of all three, and that
      a catalog file's are unchanged
- [ ] 2.3 In the closing warning, add `--type application` for applications, and drop the advice when
      `--find-revisions` was given. Verify with the three "Unfinished revision warning" scenarios, and
      update the failed-upload test, which passes the flag
- [ ] 2.4 Say that `download` also covers newer revisions, on disk or in a listing it fetches, in the
      help in `bin/patent-fetch.mjs`, the `download` section of `README.md`, and the first paragraph of
      `docs/downloads.md`. Verify by reading `--help`, then run `npm run check`

## Workflow follow-up

- Archive with `/opsx:archive find-stored-revisions` once the tasks are done.
