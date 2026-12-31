# Tasks

## 1. Pacing in the policy

- [ ] 1.1 Add `Pacing` and `Policy.pacing` to `lib/ledger/policy.mjs`, and set `uspto` to
      `{ downloadGapMs: 5000, listingGapMs: 1000, concurrency: 1 }` with a comment citing ODP's
      rate-limits page. Verify in `test/ledger-policy.test.mjs` that `policyFor("uspto").pacing`
      has those values.
- [ ] 1.2 Replace `DOWNLOAD_GAP_MS` in `lib/actions/download.mjs` and `PAGE_GAP_MS` in `lib/odp.mjs`
      with the policy's values: `fetchListing` takes `gapMs`. Verify that the existing pacing tests
      in `test/download.test.mjs` and `test/odp.test.mjs` pass unchanged.
- [ ] 1.3 Let `download` take an optional `policy` for tests (design §6), never set by the CLI.
      Verify that `--source` help and errors still list only `uspto`.
- [ ] 1.4 `npm run check` passes.

## 2. Ledger with several attempts in flight

- [ ] 2.1 Serialize `append` and `reserve`'s read-decide step within the process (design §4). Test
      in `test/ledger.test.mjs` that two `reserve` calls and two `recordOutcome` calls started
      together leave four whole, valid lines with matching ids.
- [ ] 2.2 `npm run check` passes.

## 3. The download pool

- [ ] 3.1 Split the run loop: local steps stay in the walker, and the download leg goes to a pool
      bounded by `pacing.concurrency`, started at least `downloadGapMs` apart (design §2). Each
      download emits its own line. Share one listing promise per product. Verify that every
      existing `test/download.test.mjs` and signal test passes unchanged with `uspto`.
- [ ] 3.2 Drain on a stop (design §3): start no new files, let downloads in flight end, record
      them, then exit 2 with the first stop's message. Later stops print as warnings. Hook the
      graceful stop from `add-download-interrupts` into the same drain. Test the "Stop with another
      download in flight" scenario with an injected concurrency-2 policy.
- [ ] 3.3 Count in-flight `fileSize` in the space check (design §5). Test the "Room taken by a
      download in flight" scenario with a fake `statfs`.
- [ ] 3.4 Test the "Concurrency of three", "Gap with concurrency", and "Overlapping downloads finish
      out of order" scenarios with an injected policy and `fakeOdp` bodies released by the test.
      Also test that the ledger's "Two attempts at once" scenario holds in a real run.
- [ ] 3.5 Docs: in `docs/downloads.md`, change "Requests are serial, and downloads start at least
      5 s apart" to say limits come from the source, with USPTO's values and why (one call per key
      at a time). Say that lines come as files resolve, and that a stop lets downloads in flight
      finish. In the README, replace "one at a time" with "within the source's limits (for USPTO,
      one at a time)". Verify that `npm run check` passes.

## Workflow follow-up

- Parked until patent-fetch adds a second data source (none planned as of 2026-11-20). Build
  group 1 (pacing in the policy) with that source's change. Build the pool only if the source
  allows more than one download at a time.
- Archive after review: `/openspec-archive-change`.
