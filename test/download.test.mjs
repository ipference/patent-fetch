import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, test } from "node:test";

import { download, summarize } from "../lib/actions/download.mjs";
import { SourceMismatchError } from "../lib/errors.mjs";
import { hashFile } from "../lib/store/disk.mjs";
import { openStore } from "../lib/store/registry.mjs";
import { writeRecord } from "../lib/store/record.mjs";
import { checkFull } from "../lib/zip.mjs";
import {
  failingStream,
  fakeOdp,
  fakeS3,
  fakeSignals,
  fakeTime,
  jsonl,
  listingFile,
  listingPage,
  outcomeRec,
  put,
  reserveRec,
  stuckCheck,
  stuckStream,
  tempDir,
} from "./helpers.mjs";
import { zipBytes } from "./zips.mjs";

const KEY = "test-key-0123456789";
const NOW = "2026-11-15T12:00:00.000Z";
const MODIFIED = "2024-01-02 00:15:04";
const LISTING = "/api/v1/datasets/products/PTGRXML";
const FILES = "/api/v1/datasets/products/files/";
const ZIP = await zipBytes({ entries: [{ name: "a.xml", data: "<xml>".repeat(400), method: 8 }] });
const ZIP_SHA = createHash("sha256").update(ZIP).digest("hex");
const PLENTY = async () => ({ bavail: 2 ** 40, bsize: 1 });

const G0102 = "PTGRXML/2024/ipg240102.zip";
const G0109 = "PTGRXML/2024/ipg240109.zip";
/** One week: ipg240102.zip */
const WEEK = { from: "2024-01-02", to: "2024-01-02" };
/** Two weeks: ipg240102.zip, ipg240109.zip */
const TWO_WEEKS = { from: "2024-01-02", to: "2024-01-09" };
/** A revision of the first week that the catalog lacks. */
const R0102 = "PTGRXML/2024/ipg240102_r1.zip";
/** How a run that never fetched the PTGRXML listing ends. */
const NOTICE =
  "PTGRXML: revisions posted after the catalog snapshot (2026-11-08) weren't looked for; pass --find-revisions to fetch its listing";

/** The same, for a run with no API key. */
const NO_KEY_NOTICE =
  "PTGRXML: revisions posted after the catalog snapshot (2026-11-08) weren't looked for; set USPTO_API_KEY and pass --find-revisions to fetch its listing";

/** @param {string} path */
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/** @param {string} path a listing path */
const storeFile = (path) => `uspto/${path.toLowerCase()}`;

/**
 * Put a file in the store, with a record unless `record` is false.
 *
 * @param {{ storeDir: string, path: string, bytes?: Buffer, record?: boolean, lastmodified?: string }} opts
 */
const hold = async ({ storeDir, path, bytes = ZIP, record = true, lastmodified = MODIFIED }) => {
  const file = join(storeDir, storeFile(path));
  await put({ path: file, text: "" });
  await writeFile(file, bytes);
  if (record) {
    await writeRecord({
      path: `${file}.json`,
      record: {
        v: 1,
        path,
        filesize: bytes.length,
        sha256: ZIP_SHA,
        lastmodified,
        verifiedat: "2026-01-01T00:00:00.000Z",
        arrived: "manual",
      },
    });
  }
};

/** @param {Awaited<ReturnType<typeof fakeS3>>} s3 */
const s3Env = (s3) => ({
  PATENT_FETCH_S3_ENDPOINT: s3.endpoint,
  PATENT_FETCH_S3_ACCESS_KEY_ID: s3.accessKeyId,
  PATENT_FETCH_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
});

/**
 * Put a file with its record in a fake S3 store.
 *
 * @param {{ s3: Awaited<ReturnType<typeof fakeS3>>, at: string, path: string }} opts `at` is the
 *   store's `<bucket>/<prefix>`
 */
const holdS3 = ({ s3, at, path }) =>
  s3.objects.set(`${at}/${storeFile(path)}`, {
    body: ZIP,
    meta: {
      v: "1",
      path,
      filesize: String(ZIP.length),
      sha256: ZIP_SHA,
      lastmodified: MODIFIED,
      verifiedat: "2026-01-01T00:00:00.000Z",
      arrived: "manual",
    },
  });

/**
 * A ledger with host `a`'s file holding `records`.
 *
 * @param {object[]} [records]
 */
const ledger = async (records = []) => {
  const root = await tempDir();
  const file = join(root, "uspto", "default", "attempts.a.jsonl");
  await put({ path: file, text: jsonl(records) });
  return {
    root,
    /** @returns {Promise<Record<string, unknown>[]>} */
    records: async () =>
      (await readFile(file, "utf8"))
        .trimEnd()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
  };
};

/**
 * A fake ODP that lists `listed` and serves each one through a signed redirect.
 *
 * @param {{
 *   listed?: { path: string, lastModified?: string }[],
 *   listing?: import("./helpers.mjs").FakeResponse,
 *   api?: import("./helpers.mjs").FakeResponse,
 *   signed?: import("./helpers.mjs").FakeResponse,
 * }} opts
 */
const odpFor = ({ listed = [], listing, api, signed = { body: ZIP } }) =>
  fakeOdp(({ apiBase, signedBase }) => ({
    api: {
      [LISTING]: listing ?? {
        json: listingPage({
          product: "PTGRXML",
          files: listed.map(({ path, lastModified }) =>
            listingFile({ apiBase, path, fileSize: ZIP.length, lastModified }),
          ),
        }),
      },
      ...Object.fromEntries(
        listed.map(({ path }) => [
          `${FILES}${path}`,
          api ?? {
            status: 302,
            headers: { location: `${signedBase}/s/${path}?Expires=1&Signature=x` },
          },
        ]),
      ),
    },
    signed: Object.fromEntries(listed.map(({ path }) => [`/s/${path}`, signed])),
  }));

/**
 * Run `download` against a fake ODP and collect what it reports.
 *
 * @param {{
 *   t: import("node:test").TestContext,
 *   odp: Awaited<ReturnType<typeof fakeOdp>>,
 *   storeDir?: string,
 *   stores?: string[],
 *   stagingDir?: string,
 *   range?: { from: string, to: string },
 *   type?: "grant" | "application" | "all",
 *   today?: string,
 *   env?: Record<string, string>,
 *   check?: boolean,
 *   findRevisions?: boolean,
 *   ledgerDir?: string,
 *   allowRepeat?: boolean,
 *   stallTimeout?: string,
 *   statfs?: (path: string) => Promise<{ bavail: number, bsize: number }>,
 *   stat?: (path: string) => Promise<{ dev: number }>,
 *   open?: typeof import("../lib/store/registry.mjs").openStore,
 *   signals?: ReturnType<typeof fakeSignals>,
 *   checkZip?: typeof checkFull,
 *   hash?: typeof hashFile,
 * }} opts
 * @returns `events` holds every progress event, in order
 */
const run = async ({
  t,
  odp,
  storeDir,
  stores,
  stagingDir,
  range = WEEK,
  type,
  today = "2026-11-15",
  env = { USPTO_API_KEY: KEY },
  check,
  findRevisions,
  ledgerDir,
  allowRepeat,
  stallTimeout,
  statfs = PLENTY,
  stat,
  open,
  signals,
  checkZip,
  hash,
}) => {
  t.after(odp.close);
  /** @type {import("../lib/actions/download.mjs").FileResult[]} */
  const results = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {import("../lib/progress.mjs").ProgressEvent[]} */
  const events = [];
  const time = fakeTime();
  const outcome = await download({
    ...range,
    type,
    today,
    storeDir,
    stores,
    stagingDir,
    check,
    findRevisions,
    ledgerDir,
    host: ledgerDir ? "a" : undefined,
    allowRepeat,
    stallTimeout,
    env,
    onResult: (r) => results.push(r),
    warn: (m) => warnings.push(m),
    progress: (e) => events.push(e),
    apiBase: odp.apiBase,
    sleep: time.sleep,
    clock: time.now,
    now: () => NOW,
    statfs,
    stat,
    open,
    signals,
    checkZip,
    hash,
  }).catch((/** @type {Error} */ err) => ({ err }));

  return {
    outcome,
    results,
    states: results.map((r) =>
      r.reason ? `${r.file} ${r.state} ${r.reason}` : `${r.file} ${r.state}`,
    ),
    warnings,
    events,
    sleeps: time.sleeps,
    requests: odp.requests.map((r) => `${r.server} ${r.url.split("?")[0]}`),
  };
};

/** @type {typeof checkFull} A full zip test whose read fails with EIO. */
const FAILING = (opts) => checkFull({ ...opts, openStream: failingStream });

/** @type {typeof hashFile} A hash whose read never produces data. */
const STUCK_HASH = (opts) => hashFile({ ...opts, openStream: stuckStream });

/**
 * @param {string} storeDir
 * @param {string} path a listing path
 */
const recordOf = async (storeDir, path) =>
  JSON.parse(await readFile(join(storeDir, `${storeFile(path)}.json`), "utf8"));

describe("download, ledger off", () => {
  test("every file held with a record: no requests at all", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: G0109 });

    const r = await run({ t, odp: await odpFor({}), storeDir, range: TWO_WEEKS });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.results, [
      {
        date: "2024-01-02",
        product: "PTGRXML",
        file: "ipg240102.zip",
        path: "uspto/ptgrxml/2024/ipg240102.zip",
        state: "held",
      },
      {
        date: "2024-01-09",
        product: "PTGRXML",
        file: "ipg240109.zip",
        path: "uspto/ptgrxml/2024/ipg240109.zip",
        state: "held",
      },
    ]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(r.warnings, ["ledger off; per-file download quota is not tracked", NOTICE]);
  });

  test("a missing file is downloaded, checked, moved, and recorded", async (t) => {
    const storeDir = await tempDir();

    const r = await run({ t, odp: await odpFor({ listed: [{ path: G0102 }] }), storeDir });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.results, [
      {
        date: "2024-01-02",
        product: "PTGRXML",
        file: "ipg240102.zip",
        path: "uspto/ptgrxml/2024/ipg240102.zip",
        state: "downloaded",
      },
    ]);
    assert.deepEqual(r.requests, [
      `api ${LISTING}`,
      `api ${LISTING}`,
      `api ${FILES}${G0102}`,
      `signed /s/${G0102}`,
    ]);
    assert.deepEqual(await readFile(join(storeDir, storeFile(G0102))), ZIP);
    assert.deepEqual(await recordOf(storeDir, G0102), {
      v: 1,
      path: "PTGRXML/2024/ipg240102.zip",
      filesize: ZIP.length,
      sha256: ZIP_SHA,
      lastmodified: MODIFIED,
      verifiedat: NOW,
      arrived: "api",
    });
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
  });

  test("two downloads start at least 5 s apart", async (t) => {
    const storeDir = await tempDir();
    const odp = await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] });

    const r = await run({ t, odp, storeDir, range: TWO_WEEKS });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded", "ipg240109.zip downloaded"]);
    // 1 s between the two listing pages, then 5 s between the downloads.
    assert.deepEqual(r.sleeps, [1000, 5000]);
  });

  test("a held file with no record is adopted, with no download", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({ t, odp: await odpFor({ listed: [{ path: G0102 }] }), storeDir });

    assert.deepEqual(r.states, ["ipg240102.zip adopted"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.deepEqual(await recordOf(storeDir, G0102), {
      v: 1,
      path: "PTGRXML/2024/ipg240102.zip",
      filesize: ZIP.length,
      sha256: ZIP_SHA,
      lastmodified: MODIFIED,
      verifiedat: NOW,
      arrived: "manual",
    });
  });

  test("a held file with no record that fails its zip test is bad, and left alone", async (t) => {
    const storeDir = await tempDir();
    const bad = Buffer.from(ZIP);
    bad.fill(0xff, 40, 60);
    await hold({ storeDir, path: G0102, bytes: bad, record: false });
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: {
          json: listingPage({
            product: "PTGRXML",
            files: [listingFile({ apiBase, path: G0102, fileSize: bad.length })],
          }),
        },
      },
    }));

    const r = await run({ t, odp, storeDir });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip bad zip"]);
    assert.equal(await exists(join(storeDir, `${storeFile(G0102)}.json`)), false);
    assert.deepEqual(await readFile(join(storeDir, storeFile(G0102))), bad);
  });

  test("a truncated held file is bad with reason size, and nothing is fetched", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const file = join(storeDir, storeFile(G0102));
    await writeFile(file, ZIP.subarray(0, 50));

    const r = await run({ t, odp: await odpFor({ listed: [{ path: G0102 }] }), storeDir });

    assert.deepEqual(r.states, ["ipg240102.zip bad size"]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(r.warnings.slice(1), [
      `ipg240102.zip: bad (size): 50 bytes, record says ${ZIP.length}; left in place`,
      NOTICE,
    ]);
    assert.equal((await stat(file)).size, 50);
  });

  test("an unreadable record is bad with reason record, and not rewritten", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await writeFile(join(storeDir, `${storeFile(G0102)}.json`), "{nope");

    const r = await run({ t, odp: await odpFor({}), storeDir });

    assert.deepEqual(r.states, ["ipg240102.zip bad record"]);
    assert.equal(await readFile(join(storeDir, `${storeFile(G0102)}.json`), "utf8"), "{nope");
  });

  test("a record copied from another file is bad with reason record, with no request", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: G0109 });
    const copied = await readFile(join(storeDir, `${storeFile(G0109)}.json`), "utf8");
    await writeFile(join(storeDir, `${storeFile(G0102)}.json`), copied);

    const r = await run({ t, odp: await odpFor({}), storeDir, check: true });

    assert.deepEqual(r.states, ["ipg240102.zip bad record"]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(r.warnings, [
      "ipg240102.zip: bad (record): record is for PTGRXML/2024/ipg240109.zip; left in place",
      NOTICE,
    ]);
  });

  test("a file not in the listing is skipped as unlisted, and the run goes on", async (t) => {
    const storeDir = await tempDir();
    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0109 }] }),
      storeDir,
      range: TWO_WEEKS,
    });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip skipped unlisted", "ipg240109.zip downloaded"]);
  });

  test("a held file whose listing changed is bad with reason changed", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0109 });
    const odp = await odpFor({
      listed: [{ path: G0102 }, { path: G0109, lastModified: "2025-06-01 00:00:00" }],
    });

    const r = await run({ t, odp, storeDir, range: TWO_WEEKS });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded", "ipg240109.zip bad changed"]);
    assert.deepEqual(
      r.requests.filter((q) => q.includes("ipg240109")),
      [],
    );
  });

  test("too little free space skips the file and sends nothing for it", async (t) => {
    const storeDir = await tempDir();
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: {
          json: listingPage({
            product: "PTGRXML",
            files: [listingFile({ apiBase, path: G0102, fileSize: 2 * 1024 ** 3 })],
          }),
        },
      },
    }));

    const r = await run({
      t,
      odp,
      storeDir,
      statfs: async () => ({ bavail: 1024 ** 3, bsize: 1 }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip skipped no-space"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.deepEqual(r.warnings.slice(1), [
      `ipg240102.zip: ${join(storeDir, ".staging")} has 1073741824 bytes free, needs 2415919104; skipped`,
    ]);
  });

  test("HTML on the signed leg stops the run and deletes the .part", async (t) => {
    const storeDir = await tempDir();
    const odp = await odpFor({
      listed: [{ path: G0102 }, { path: G0109 }],
      signed: { body: "<html>blocked</html>", headers: { "content-type": "text/html" } },
    });

    const r = await run({ t, odp, storeDir, range: TWO_WEEKS });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      'ipg240102.zip: download ended "html" (HTTP 200); stopped the run',
    );
    assert.deepEqual(r.results, []);
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), false);
    assert.equal(r.requests.filter((q) => q.includes("ipg240109")).length, 0);
  });

  test("a zip check that stalls after a download: nothing stored, .part gone, run stopped", async (t) => {
    const storeDir = await tempDir();
    const odp = await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] });

    const r = await run({
      t,
      odp,
      storeDir,
      range: TWO_WEEKS,
      stallTimeout: "1s",
      checkZip: stuckCheck,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: zip check stalled, with no data read for 1s; deleted the partial file and stopped the run; run again to try it again",
    );
    assert.deepEqual(r.results, []);
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), false);
    assert.equal(r.requests.filter((q) => q.includes("ipg240109")).length, 0);
  });

  test("a zip check of a saved file that stalls leaves it in place and stops the run", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      stallTimeout: "1s",
      checkZip: stuckCheck,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: zip check stalled, with no data read for 1s; left the file in place and stopped the run; run again to check it again",
    );
    assert.deepEqual(r.results, []);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), true);
    assert.equal(await exists(join(storeDir, `${storeFile(G0102)}.json`)), false);
  });

  test("hashing a saved file that stalls leaves it in place and stops the run", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      stallTimeout: "1s",
      hash: STUCK_HASH,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: hashing stalled, with no data read for 1s; left the file in place and stopped the run; run again to check it again",
    );
    assert.deepEqual(r.results, []);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), true);
    assert.equal(await exists(join(storeDir, `${storeFile(G0102)}.json`)), false);
  });

  test("a read error checking a saved file stops the run without flagging it bad", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      checkZip: FAILING,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.message, "EIO: i/o error, read");
    assert.deepEqual(r.results, []);
    assert.deepEqual(r.warnings, ["ledger off; per-file download quota is not tracked"]);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), true);
    assert.equal(await exists(join(storeDir, `${storeFile(G0102)}.json`)), false);
  });

  test("a body that stops mid-transfer stalls: nothing stored, .part gone, run stopped", async (t) => {
    const storeDir = await tempDir();
    const odp = await odpFor({
      listed: [{ path: G0102 }, { path: G0109 }],
      signed: { body: ZIP.subarray(0, 100), hang: true },
    });

    const r = await run({ t, odp, storeDir, range: TWO_WEEKS, stallTimeout: "1s" });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: download stalled, with no data from the signed URL for 1s after 100 bytes; deleted the partial file and stopped the run; run again to try it again",
    );
    assert.deepEqual(r.results, []);
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), false);
    assert.equal(r.requests.filter((q) => q.includes("ipg240109")).length, 0);
  });

  test("a Ctrl-C just before the first download sends nothing", async (t) => {
    const storeDir = await tempDir();
    const odp = await odpFor({ listed: [{ path: G0102 }] });
    const signals = fakeSignals();

    const r = await run({
      t,
      odp,
      storeDir,
      signals,
      statfs: async () => {
        signals.send("SIGINT");
        return PLENTY();
      },
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.message, "stopped by SIGINT; run again to continue");
    assert.deepEqual(r.results, []);
    assert.deepEqual(
      r.requests.filter((q) => q.includes(FILES)),
      [],
    );
  });

  test("a Ctrl-C during the last file lets it finish, and stops saying nothing is left", async (t) => {
    const storeDir = await tempDir();
    /** @type {(rest: Buffer) => void} */
    let release = () => {};
    const odp = await odpFor({
      listed: [{ path: G0102 }],
      signed: {
        body: ZIP.subarray(0, 100),
        release: new Promise((resolve) => {
          release = resolve;
        }),
      },
    });
    const signals = fakeSignals();
    const part = join(storeDir, ".staging", "ipg240102.zip.part");

    const pending = run({ t, odp, storeDir, signals });
    while (!(await exists(part))) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    signals.send("SIGINT");
    release(ZIP.subarray(100));
    const r = await pending;

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      "stopped by SIGINT after finishing ipg240102.zip; nothing left in range",
    );
    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
    assert.deepEqual(r.warnings, [
      "ledger off; per-file download quota is not tracked",
      "finishing ipg240102.zip, then stopping; Ctrl-C again aborts them",
    ]);
  });

  test("an abort after a checked download still stores the file, then stops", async (t) => {
    const storeDir = await tempDir();
    const signals = fakeSignals();
    /** @type {typeof checkFull} The real check, then SIGTERM before the file is stored. */
    const checkThenTerm = async ({ path }) => {
      const result = await checkFull({ path });
      signals.send("SIGTERM");
      return result;
    };

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      signals,
      checkZip: checkThenTerm,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.message, "interrupted by SIGTERM; stopped the run");
    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
    assert.deepEqual(await readFile(join(storeDir, storeFile(G0102))), ZIP);
    assert.equal((await recordOf(storeDir, G0102)).arrived, "api");
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
  });

  test("a file that appears in the store during the download is kept, and the run stops", async (t) => {
    const storeDir = await tempDir();
    const target = join(storeDir, storeFile(G0102));
    /** Runs after the probe and before the download, like a manual save mid-run. */
    const statfs = async () => {
      await put({ path: target, text: "saved by hand" });
      return PLENTY();
    };

    const r = await run({ t, odp: await odpFor({ listed: [{ path: G0102 }] }), storeDir, statfs });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      `ipg240102.zip: a file appeared at ${target} during the download; left it in place, deleted the download, and stopped the run. The next run checks that file, and adopts or flags it`,
    );
    assert.equal(await readFile(target, "utf8"), "saved by hand");
    assert.equal(await exists(`${target}.json`), false);
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
  });

  test("a found revision's file that appears during the download names --find-revisions", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const target = join(storeDir, storeFile(R0102));
    const statfs = async () => {
      await put({ path: target, text: "saved by hand" });
      return PLENTY();
    };

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      storeDir,
      statfs,
      findRevisions: true,
    });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      `ipg240102_r1.zip: a file appeared at ${target} during the download; left it in place, deleted the download, and stopped the run. The next run with --find-revisions checks that file, and adopts or flags it`,
    );
  });

  test("a directory at a store path stops the run before any request", async (t) => {
    const storeDir = await tempDir();
    const target = join(storeDir, storeFile(G0102));
    await put({ path: join(target, "x"), text: "" });

    const r = await run({ t, odp: await odpFor({ listed: [{ path: G0102 }] }), storeDir });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      `${target}: not a regular file; move it aside, then run again`,
    );
    assert.deepEqual(r.requests, []);
  });

  test("a download 429 stops with the website link, the store path, and the docs", async (t) => {
    const storeDir = await tempDir();
    const odp = await odpFor({ listed: [{ path: G0102 }], api: { status: 429 } });

    const r = await run({ t, odp, storeDir });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      `ipg240102.zip: download ended "quota-429" (HTTP 429); stopped the run. The key is blocked until 2026-11-22T00:00:00.000Z, and the file may be at its yearly cap: download it by hand at https://data.uspto.gov/ui/datasets/products/files/PTGRXML/2024/ipg240102.zip (the website allows a few tries per file); save it at ${join(storeDir, "uspto/ptgrxml/2024/ipg240102.zip")}, and a run after 2026-11-22T00:00:00.000Z adopts it with no download; see https://github.com/ipference/patent-fetch/blob/main/docs/downloads.md#downloading-a-capped-file-by-hand`,
    );
    assert.deepEqual(r.results, []);
  });

  test("a listing URI that doesn't match the expected path sends nothing", async (t) => {
    const storeDir = await tempDir();
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: {
          json: listingPage({
            product: "PTGRXML",
            files: [
              listingFile({ apiBase, path: "PTGRXML/2023/ipg240102.zip", fileSize: ZIP.length }),
            ],
          }),
        },
      },
    }));

    const r = await run({ t, odp, storeDir });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: its listing URI doesn't match the expected path PTGRXML/2024/ipg240102.zip; sent nothing",
    );
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
  });

  test("two products, one unrecorded: only that product's listing is fetched, once", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: "PTGRAPS/2001/pftaps20011225_wk52.zip" });
    await hold({ storeDir, path: "PTGRXML/2002/pg020101.zip", record: false });
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: {
          json: listingPage({
            product: "PTGRXML",
            files: [
              listingFile({ apiBase, path: "PTGRXML/2002/pg020101.zip", fileSize: ZIP.length }),
            ],
          }),
        },
      },
    }));

    const r = await run({ t, odp, storeDir, range: { from: "2001-12-25", to: "2002-01-01" } });

    assert.deepEqual(r.states, ["pftaps20011225_wk52.zip held", "pg020101.zip adopted"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
  });

  test("a store dir is required", async (t) => {
    const r = await run({ t, odp: await odpFor({}), env: { USPTO_API_KEY: KEY } });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      "--store: required (or --store-dir, or set PATENT_FETCH_STORES or PATENT_FETCH_STORE_DIR)",
    );
  });

  test("an empty PATENT_FETCH_STORE_DIR counts as unset", async (t) => {
    const env = { USPTO_API_KEY: KEY, PATENT_FETCH_STORE_DIR: "" };
    const r = await run({ t, odp: await odpFor({}), env });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      "--store: required (or --store-dir, or set PATENT_FETCH_STORES or PATENT_FETCH_STORE_DIR)",
    );
  });

  for (const { flags, message } of [
    { flags: { stores: [""] }, message: "--store: can't be empty" },
    { flags: { storeDir: "" }, message: "--store-dir: can't be empty" },
    { flags: { stagingDir: "" }, message: "--staging-dir: can't be empty" },
  ]) {
    test(`${message.split(":")[0]} with an empty value is a usage error, not a fallback`, async (t) => {
      const env = { USPTO_API_KEY: KEY, PATENT_FETCH_STORE_DIR: await tempDir() };
      const r = await run({ t, odp: await odpFor({}), env, ...flags });

      assert.ok("err" in r.outcome);
      assert.equal(r.outcome.err.name, "UsageError");
      assert.equal(r.outcome.err.message, message);
      assert.deepEqual(r.requests, []);
    });
  }

  test("a store on another filesystem with too little space skips the file", async (t) => {
    const storeDir = await tempDir();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      stat: async (path) => ({ dev: path === storeDir ? 2 : 1 }),
      statfs: async (path) => ({ bavail: path === storeDir ? 5 : 2 ** 40, bsize: 1 }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip skipped no-space"]);
    assert.deepEqual(r.warnings.slice(1), [
      `ipg240102.zip: ${storeDir} has 5 bytes free, needs ${268_435_456 + ZIP.length}; skipped`,
    ]);
    assert.deepEqual(
      r.requests.filter((q) => q.includes(FILES)),
      [],
    );
  });
});

describe("download, ledger on", () => {
  /** @param {number} n */
  const okAttempts = (n) =>
    Array.from({ length: n }, (_, i) => [
      reserveRec({ id: `r.${i}`, at: "2026-06-01T00:00:00.000Z" }),
      outcomeRec({ id: `r.${i}`, at: "2026-06-01T00:00:01.000Z" }),
    ]).flat();

  test("a download is reserved, sent, and recorded ok", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      ledgerDir: l.root,
    });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
    assert.deepEqual(r.warnings, []);
    const records = await l.records();
    assert.deepEqual(
      records.map((x) => [x.type, x.file ?? x.result]),
      [
        ["reserve", "PTGRXML/ipg240102.zip"],
        ["outcome", "ok"],
      ],
    );
    assert.equal(records[0]?.path, G0102);
  });

  test("quota-cap is refused, and the run goes on", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger(okAttempts(15));
    const odp = await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] });

    const r = await run({ t, odp, storeDir, ledgerDir: l.root, range: TWO_WEEKS });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip refused quota-cap", "ipg240109.zip downloaded"]);
    assert.equal(r.requests.filter((q) => q.includes("ipg240102")).length, 0);
    assert.deepEqual(r.warnings, [
      `PTGRXML/ipg240102.zip: refused; 15 attempts counted since 2025-11-15T12:00:00.000Z reach the cap of 15; download it by hand at https://data.uspto.gov/ui/datasets/products/files/PTGRXML/2024/ipg240102.zip (the website allows a few tries per file); save it at ${join(storeDir, "uspto/ptgrxml/2024/ipg240102.zip")}, and the next run adopts it with no download; see https://github.com/ipference/patent-fetch/blob/main/docs/downloads.md#downloading-a-capped-file-by-hand`,
    ]);
  });

  test("needs-allow-repeat stops the run with a refused line", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger([
      reserveRec({ id: "r.1", at: "2026-06-01T00:00:00.000Z" }),
      outcomeRec({ id: "r.1", at: "2026-06-01T00:00:01.000Z", result: "html" }),
    ]);
    const odp = await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] });

    const r = await run({ t, odp, storeDir, ledgerDir: l.root, range: TWO_WEEKS });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.match(
      r.outcome.err.message,
      /^PTGRXML\/ipg240102\.zip: refused; an earlier attempt at 2026-06-01T00:00:00\.000Z ended "html"/,
    );
    assert.deepEqual(r.states, ["ipg240102.zip refused needs-allow-repeat"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
  });

  test("--allow-repeat sends past an earlier failure", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger([
      reserveRec({ id: "r.1", at: "2026-06-01T00:00:00.000Z" }),
      outcomeRec({ id: "r.1", at: "2026-06-01T00:00:01.000Z", result: "html" }),
    ]);

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      ledgerDir: l.root,
      allowRepeat: true,
    });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
  });

  test("a download 429 is recorded quota-429 and stops the run", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();
    const odp = await odpFor({ listed: [{ path: G0102 }, { path: G0109 }], api: { status: 429 } });

    const r = await run({ t, odp, storeDir, ledgerDir: l.root, range: TWO_WEEKS });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      `ipg240102.zip: download ended "quota-429" (HTTP 429); stopped the run. The key is blocked until 2026-11-22T00:00:00.000Z, and the file may be at its yearly cap: download it by hand at https://data.uspto.gov/ui/datasets/products/files/PTGRXML/2024/ipg240102.zip (the website allows a few tries per file); save it at ${join(storeDir, "uspto/ptgrxml/2024/ipg240102.zip")}, and a run after 2026-11-22T00:00:00.000Z adopts it with no download; see https://github.com/ipference/patent-fetch/blob/main/docs/downloads.md#downloading-a-capped-file-by-hand`,
    );
    assert.deepEqual(
      (await l.records()).map((x) => x.result ?? x.type),
      ["reserve", "quota-429"],
    );
    assert.equal(r.requests.filter((q) => q.includes("ipg240109")).length, 0);
  });

  test("a stall is recorded stalled and stops the run, naming --allow-repeat", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();
    const odp = await odpFor({
      listed: [{ path: G0102 }, { path: G0109 }],
      signed: { body: ZIP.subarray(0, 100), hang: true },
    });

    const r = await run({
      t,
      odp,
      storeDir,
      ledgerDir: l.root,
      range: TWO_WEEKS,
      stallTimeout: "1s",
    });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: download stalled, with no data from the signed URL for 1s after 100 bytes; deleted the partial file and stopped the run; the attempt counts, so pass --allow-repeat to try it again",
    );
    const records = await l.records();
    assert.deepEqual(
      records.map((x) => x.result ?? x.type),
      ["reserve", "stalled"],
    );
    assert.deepEqual(records[1]?.detail, {
      apiStatus: 302,
      url: `${odp.signedBase}/s/${G0102}`,
      expires: "1",
      status: 200,
      leg: "signed",
      bytes: 100,
      stallMs: 1000,
    });
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    assert.equal(r.requests.filter((q) => q.includes("ipg240109")).length, 0);
  });

  test("a stalled zip check is recorded stalled at the check, and the next run needs --allow-repeat", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();
    const odp = await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] });

    const r = await run({
      t,
      odp,
      storeDir,
      ledgerDir: l.root,
      range: TWO_WEEKS,
      stallTimeout: "1s",
      checkZip: stuckCheck,
    });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: zip check stalled, with no data read for 1s; deleted the partial file and stopped the run; the attempt counts, so pass --allow-repeat to try it again",
    );
    const records = await l.records();
    assert.deepEqual(
      records.map((x) => x.result ?? x.type),
      ["reserve", "stalled"],
    );
    assert.deepEqual(records[1]?.detail, {
      apiStatus: 302,
      url: `${odp.signedBase}/s/${G0102}`,
      expires: "1",
      status: 200,
      bytes: ZIP.length,
      contentLength: ZIP.length,
      fileSize: ZIP.length,
      stage: "check",
      stallMs: 1000,
    });
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);

    const next = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] }),
      storeDir,
      ledgerDir: l.root,
      range: TWO_WEEKS,
    });

    assert.ok("err" in next.outcome);
    assert.deepEqual(next.states, ["ipg240102.zip refused needs-allow-repeat"]);
    assert.equal(next.requests.filter((q) => q.startsWith("signed")).length, 0);
  });

  test("a read error in the zip check isn't rejected: the reservation keeps no outcome", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      ledgerDir: l.root,
      checkZip: FAILING,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.message, "EIO: i/o error, read");
    assert.deepEqual(r.results, []);
    assert.deepEqual(
      (await l.records()).map((x) => x.result ?? x.type),
      ["reserve"],
    );
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), false);
  });

  test("a listing 429 appends a block and stops with no retry", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();

    const r = await run({
      t,
      odp: await odpFor({ listing: { status: 429 } }),
      storeDir,
      ledgerDir: l.root,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.message, "PTGRXML listing: HTTP 429; stopped the run with no retry");
    assert.deepEqual(
      r.requests.filter((q) => q.includes(FILES)),
      [],
    );
    const [block] = await l.records();
    assert.equal(block?.type, "block");
    assert.equal(block?.call, "listing");
    assert.deepEqual(block?.detail, { product: "PTGRXML", status: 429, offset: 0 });
  });

  test("a blocked key sends no request", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger([
      { v: 1, type: "block", id: "r.b1", at: "2026-11-15T06:00:00.000Z", call: "listing" },
    ]);

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      ledgerDir: l.root,
    });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      "the API key is blocked by an HTTP 429 at 2026-11-15T06:00:00.000Z until 2026-11-22T00:00:00.000Z (or run `patent-fetch ledger unblock`); sent no listing call",
    );
    assert.deepEqual(r.requests, []);
  });

  test("a no-space skip appends nothing to the ledger", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      ledgerDir: l.root,
      statfs: async () => ({ bavail: 0, bsize: 1 }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip skipped no-space"]);
    assert.deepEqual(await l.records(), []);
  });
});

describe("download with a store that has no local path", () => {
  /** @type {import("../lib/store/store.mjs").Store} */
  const remote = {
    kind: "remote",
    location: "remote://bucket",
    readIndex: async () => null,
    writeIndex: async () => {},
    probe: async () => ({
      present: false,
      size: null,
      record: null,
      recordError: null,
      structure: null,
    }),
    get: async () => {},
    put: async () => {},
  };
  const open = async () => remote;

  test("a download run needs --staging-dir, checked before the ledger opens", async (t) => {
    // An empty ledger dir has no host file, so opening it first would stop the run instead.
    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: ["remote://bucket"],
      ledgerDir: await tempDir(),
      open,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "UsageError");
    assert.equal(
      r.outcome.err.message,
      "--staging-dir: required with no disk store (or set PATENT_FETCH_STAGING_DIR)",
    );
    assert.deepEqual(r.requests, []);
  });

  test("a check run needs no staging directory", async (t) => {
    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: ["remote://bucket"],
      check: true,
      open,
    });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip missing"]);
  });
});

describe("download with no API key", () => {
  const SKIPPED =
    "USPTO_API_KEY: not set; files that need an ODP listing (in no store, or held with no record) were skipped";
  const LEDGER_OFF = "ledger off; per-file download quota is not tracked";

  test("a file no store holds is skipped, warned about once, with no request", async (t) => {
    const storeDir = await tempDir();

    const r = await run({ t, odp: await odpFor({}), storeDir, range: TWO_WEEKS, env: {} });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip skipped no-key", "ipg240109.zip skipped no-key"]);
    assert.deepEqual(r.warnings, [LEDGER_OFF, SKIPPED, NO_KEY_NOTICE]);
    assert.deepEqual(r.requests, []);
  });

  test("every file held on disk or in S3: copied or held, with no request", async (t) => {
    const s3 = await fakeS3();
    t.after(s3.close);
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    holdS3({ s3, at: "patents/raw", path: G0102 });
    holdS3({ s3, at: "patents/raw", path: G0109 });

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "s3://patents/raw"],
      range: TWO_WEEKS,
      env: s3Env(s3),
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240109.zip copied"]);
    assert.deepEqual(r.warnings, [LEDGER_OFF, NO_KEY_NOTICE]);
    assert.deepEqual(r.requests, []);
    assert.equal((await recordOf(storeDir, G0109)).path, G0109);
  });

  test("a file saved by hand is skipped and left with no record", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({ t, odp: await odpFor({}), storeDir, env: {} });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip skipped no-key"]);
    assert.deepEqual(r.warnings, [LEDGER_OFF, SKIPPED, NO_KEY_NOTICE]);
    assert.deepEqual(r.requests, []);
    assert.equal(await exists(join(storeDir, storeFile(G0102))), true);
    assert.equal(await exists(join(storeDir, `${storeFile(G0102)}.json`)), false);
  });
});

describe("download --check", () => {
  /**
   * Every file under `dir` with its bytes, for byte-for-byte comparisons.
   *
   * @param {string} dir
   */
  const snapshot = async (dir) => {
    const files = await readdir(dir, { recursive: true, withFileTypes: true });
    const entries = await Promise.all(
      files
        .filter((f) => f.isFile())
        .map(async (f) => {
          const path = join(f.parentPath, f.name);
          return [relative(dir, path), (await readFile(path)).toString("base64")];
        }),
    );
    return Object.fromEntries(entries.toSorted());
  };

  test("a complete set: held, no requests, no key needed", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: G0109 });

    const r = await run({
      t,
      odp: await odpFor({}),
      storeDir,
      range: TWO_WEEKS,
      check: true,
      env: {},
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240109.zip held"]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(r.warnings, [NO_KEY_NOTICE]);
  });

  test("gaps: missing and adoptable, with the tree unchanged", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0109, record: false });
    const before = await snapshot(storeDir);

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] }),
      storeDir,
      range: TWO_WEEKS,
      check: true,
    });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip missing", "ipg240109.zip adoptable"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.deepEqual(await snapshot(storeDir), before);
  });

  test("an orphan record is missing", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await rm(join(storeDir, storeFile(G0102)));

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      check: true,
    });

    assert.deepEqual(r.states, ["ipg240102.zip missing"]);
  });

  test("an unrecorded file with no API key is skipped, with no request", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({ t, odp: await odpFor({}), storeDir, check: true, env: {} });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip skipped no-key"]);
    assert.deepEqual(r.warnings, [
      "USPTO_API_KEY: not set; files that need an ODP listing (in no store, or held with no record) were skipped",
      NO_KEY_NOTICE,
    ]);
    assert.deepEqual(r.requests, []);
  });

  test("a listing 429 still appends a block, under a brief lock", async (t) => {
    const storeDir = await tempDir();
    const root = await tempDir();
    const file = join(root, "uspto", "default", "attempts.a.jsonl");
    await put({ path: file, text: "" });

    const r = await run({
      t,
      odp: await odpFor({ listing: { status: 429 } }),
      storeDir,
      check: true,
      ledgerDir: root,
    });

    assert.ok("err" in r.outcome);
    assert.deepEqual(
      (await readFile(file, "utf8"))
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l).type),
      ["block"],
    );
    assert.deepEqual(await readdir(join(root, "uspto", "default")), ["attempts.a.jsonl"]);
  });
});

describe("download progress events", () => {
  /** The listing events for one page holding one file, fetched with a fake clock. */
  const LISTING_EVENTS = [
    { type: "listing-start", product: "PTGRXML" },
    { type: "listing-page", product: "PTGRXML", offset: 0, files: 1 },
    { type: "gap", call: "listing", ms: 1000 },
    { type: "listing-done", product: "PTGRXML", files: 1, pages: 1, ms: 1000 },
  ];

  /** @param {import("../lib/progress.mjs").ProgressEvent[]} events */
  const withoutBytes = (events) => events.filter((e) => e.type !== "download-bytes");

  test("one download: the listing, then start, bytes, check, and done", async (t) => {
    const storeDir = await tempDir();

    const r = await run({ t, odp: await odpFor({ listed: [{ path: G0102 }] }), storeDir });

    assert.deepEqual(withoutBytes(r.events), [
      { type: "run-start", files: 1, from: "2024-01-02", to: "2024-01-02" },
      ...LISTING_EVENTS,
      { type: "download-start", file: "ipg240102.zip", size: ZIP.length },
      { type: "download-check", file: "ipg240102.zip" },
      { type: "download-end", file: "ipg240102.zip" },
      { type: "download-done", file: "ipg240102.zip", bytes: ZIP.length },
    ]);
    const bytes = r.events.filter((e) => e.type === "download-bytes");
    assert.ok(bytes.length > 0);
    assert.deepEqual(bytes.at(-1), {
      type: "download-bytes",
      file: "ipg240102.zip",
      bytes: ZIP.length,
      size: ZIP.length,
    });
  });

  test("two downloads: a pacing wait comes between them", async (t) => {
    const storeDir = await tempDir();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] }),
      storeDir,
      range: TWO_WEEKS,
    });

    const gaps = r.events.filter((e) => e.type === "gap" && e.call === "download");
    assert.deepEqual(gaps, [{ type: "gap", call: "download", ms: 5000 }]);
  });

  test("an adopted file reports the check before it", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({ t, odp: await odpFor({ listed: [{ path: G0102 }] }), storeDir });

    assert.deepEqual(r.events, [
      { type: "run-start", files: 1, from: "2024-01-02", to: "2024-01-02" },
      ...LISTING_EVENTS,
      { type: "adopt-check", file: "ipg240102.zip", size: ZIP.length },
    ]);
  });

  test("--check reports the listing and the saved-file check, and nothing downloaded", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      check: true,
    });

    assert.deepEqual(r.events, [
      { type: "run-start", files: 1, from: "2024-01-02", to: "2024-01-02" },
      ...LISTING_EVENTS,
      { type: "adopt-check", file: "ipg240102.zip", size: ZIP.length },
    ]);
  });

  test("a range with no files reports none", async (t) => {
    const storeDir = await tempDir();

    const r = await run({
      t,
      odp: await odpFor({}),
      storeDir,
      range: { from: "2024-01-03", to: "2024-01-08" },
    });

    assert.deepEqual(r.events, [{ type: "run-start", files: 0, from: undefined, to: undefined }]);
  });
});

describe("summarize", () => {
  test("counts states in a fixed order", () => {
    assert.equal(
      summarize(["held", "copied", "downloaded", "held", "bad", "downloaded", "held"]),
      "2 downloaded, 1 copied, 3 held, 1 bad",
    );
    assert.equal(summarize([]), "0 files");
  });
});

describe("download across stores", () => {
  /** @type {import("../lib/store/record.mjs").FileRecord} */
  const RECORD = {
    v: 1,
    path: G0102,
    filesize: ZIP.length,
    sha256: ZIP_SHA,
    lastmodified: MODIFIED,
    verifiedat: "2026-01-01T00:00:00.000Z",
    arrived: "api",
  };
  const REL = storeFile(G0102);

  /**
   * An in-memory store with no local path, as S3 is, that logs its writes.
   *
   * @param {{
   *   objects?: Map<string, {
   *     bytes: Buffer,
   *     record: import("../lib/store/record.mjs").FileRecord | null,
   *     etag?: string,
   *   }>,
   *   putError?: Error,
   * }} [opts] an object's `etag` is reported by `probe`
   */
  const memory = ({ objects = new Map(), putError } = {}) => {
    /** @type {string[]} */
    const log = [];
    /** @type {import("../lib/store/store.mjs").Store} */
    const store = {
      kind: "mem",
      location: "mem://b",
      readIndex: async () => null,
      writeIndex: async () => {},
      probe: async ({ source, path }) => {
        const object = objects.get(`${source}/${path.toLowerCase()}`);
        if (!object) {
          return { present: false, size: null, record: null, recordError: null, structure: null };
        }

        return {
          present: true,
          size: object.bytes.length,
          record: object.record,
          recordError: object.record ? null : "no record in object metadata",
          structure: null,
          ...(object.etag && { etag: object.etag }),
        };
      },
      get: async ({ rel, to }) => {
        log.push(`get ${rel}`);
        await writeFile(to, objects.get(rel)?.bytes ?? Buffer.alloc(0), { flag: "wx" });
      },
      put: async ({ rel, from, record }) => {
        log.push(`put ${rel}`);
        if (putError) {
          throw putError;
        }
        if (objects.has(rel)) {
          throw Object.assign(new Error("HTTP 412"), { code: "EEXIST" });
        }

        const bytes = await readFile(from);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (sha256 !== record.sha256) {
          throw new SourceMismatchError({ from, sha256, expected: record.sha256 });
        }
        objects.set(rel, { bytes, record });
      },
    };

    return { store, objects, log };
  };

  /**
   * Open `mem://b` as `mem`, and anything else as a disk store whose puts are logged to `log`.
   *
   * @param {{ mem: ReturnType<typeof memory> }} opts
   * @returns {typeof openStore}
   */
  const opener =
    ({ mem }) =>
    async (opts) => {
      if (opts.location === "mem://b") {
        return mem.store;
      }

      const disk = await openStore(opts);
      return {
        ...disk,
        put: async (o) => {
          mem.log.push(`put disk ${o.rel}`);
          await disk.put(o);
        },
      };
    };

  test("a found revision held only in the other store is copied, with no download", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const mem = memory({
      objects: new Map([
        [REL, { bytes: ZIP, record: RECORD }],
        [storeFile(R0102), { bytes: ZIP, record: { ...RECORD, path: R0102 } }],
      ]),
    });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
      findRevisions: true,
    });

    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip copied"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.deepEqual(await readFile(join(storeDir, storeFile(R0102))), ZIP);
  });

  test("disk has it, the other store doesn't: copied up with no ODP request", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip copied"]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(mem.objects.get(REL), {
      bytes: ZIP,
      record: { ...RECORD, verifiedat: "2026-01-01T00:00:00.000Z", arrived: "manual" },
    });
    assert.deepEqual(
      r.events.filter((e) => e.type.startsWith("copy-") && e.type !== "copy-bytes"),
      [
        {
          type: "copy-start",
          file: "ipg240102.zip",
          size: ZIP.length,
          from: storeDir,
          to: "mem://b",
        },
        { type: "copy-done", file: "ipg240102.zip", bytes: ZIP.length, to: "mem://b" },
      ],
    );
  });

  test("only the other store has it: pulled, checked, and stored on disk", async (t) => {
    const storeDir = await tempDir();
    const mem = memory({ objects: new Map([[REL, { bytes: ZIP, record: RECORD }]]) });

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip copied"]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(await readFile(join(storeDir, REL)), ZIP);
    assert.deepEqual(await recordOf(storeDir, G0102), { ...RECORD, verifiedat: NOW });
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
  });

  test("a pulled copy whose sha256 doesn't match is bad, left in place, and not stored", async (t) => {
    const storeDir = await tempDir();
    const record = { ...RECORD, sha256: "0".repeat(64) };
    const mem = memory({ objects: new Map([[REL, { bytes: ZIP, record }]]) });

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip bad sha256"]);
    assert.deepEqual(r.requests, []);
    assert.equal(mem.objects.get(REL)?.record, record);
    assert.equal(await exists(join(storeDir, REL)), false);
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
  });

  test("a bad pull is recorded in the ledger, and not pulled again while its ETag holds", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();
    const bad = { bytes: ZIP, record: { ...RECORD, sha256: "0".repeat(64) }, etag: '"e1"' };
    const mem = memory({ objects: new Map([[REL, bad]]) });
    const again = { t, stores: [storeDir, "mem://b"], open: opener({ mem }), ledgerDir: l.root };

    const first = await run({ ...again, odp: await odpFor({}) });
    const second = await run({ ...again, odp: await odpFor({}) });
    const check = await run({ ...again, odp: await odpFor({}), check: true });

    assert.deepEqual(first.states, ["ipg240102.zip bad sha256"]);
    assert.deepEqual(second.states, ["ipg240102.zip bad sha256"]);
    assert.deepEqual(check.states, ["ipg240102.zip bad sha256"]);
    assert.deepEqual(mem.log, [`get ${REL}`]);
    const detail = `copied sha256 ${ZIP_SHA}, record says ${"0".repeat(64)}`;
    assert.deepEqual(
      (await l.records()).map(({ id: _id, ...r }) => r),
      [
        {
          v: 1,
          type: "bad",
          at: NOW,
          location: "mem://b",
          path: REL,
          etag: '"e1"',
          reason: "sha256",
          detail,
        },
      ],
    );
    assert.deepEqual(second.warnings, [
      `ipg240102.zip: bad (sha256) in mem://b: ${detail} (found at ${NOW}, and the object hasn't changed); left in place`,
      NOTICE,
    ]);
    assert.deepEqual(second.requests, []);
  });

  test("a recorded bad copy is checked again once its ETag changes", async (t) => {
    const storeDir = await tempDir();
    const l = await ledger();
    const objects = new Map([
      [REL, { bytes: ZIP, record: { ...RECORD, sha256: "0".repeat(64) }, etag: '"e1"' }],
    ]);
    const mem = memory({ objects });
    const again = { t, stores: [storeDir, "mem://b"], open: opener({ mem }), ledgerDir: l.root };

    await run({ ...again, odp: await odpFor({}) });
    objects.set(REL, { bytes: ZIP, record: RECORD, etag: '"e2"' });
    const r = await run({ ...again, odp: await odpFor({}) });

    assert.deepEqual(r.states, ["ipg240102.zip copied"]);
    assert.deepEqual(mem.log, [`get ${REL}`, `get ${REL}`, `put disk ${REL}`]);
    assert.deepEqual(await readFile(join(storeDir, REL)), ZIP);
  });

  test("with no ledger, a bad pull warns that the next run pulls it again", async (t) => {
    const storeDir = await tempDir();
    const record = { ...RECORD, sha256: "0".repeat(64) };
    const mem = memory({ objects: new Map([[REL, { bytes: ZIP, record, etag: '"e1"' }]]) });

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.deepEqual(r.warnings, [
      "ledger off; per-file download quota is not tracked",
      `ipg240102.zip: bad (sha256) in mem://b: copied sha256 ${ZIP_SHA}, record says ${"0".repeat(64)}; left in place`,
      "ipg240102.zip: with no ledger, the next run pulls the copy in mem://b again",
      NOTICE,
    ]);
  });

  test("a disk copy whose bytes no longer match its record is flagged on upload, and the run goes on", async (t) => {
    const storeDir = await tempDir();
    const rotted = Buffer.from(ZIP);
    rotted[50] = (rotted[50] ?? 0) ^ 0xff;
    await hold({ storeDir, path: G0102, bytes: rotted });
    await hold({ storeDir, path: G0109 });
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
      range: TWO_WEEKS,
    });

    const sha256 = createHash("sha256").update(rotted).digest("hex");
    assert.deepEqual(r.states, ["ipg240102.zip bad sha256", "ipg240109.zip copied"]);
    assert.deepEqual(r.warnings, [
      "ledger off; per-file download quota is not tracked",
      `ipg240102.zip: bad (sha256) in ${storeDir}: ${join(storeDir, REL)}: read sha256 ${sha256}, record says ${ZIP_SHA}; left in place`,
      NOTICE,
    ]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual([...mem.objects.keys()], [storeFile(G0109)]);
    assert.deepEqual(await readFile(join(storeDir, REL)), rotted);
  });

  test("bad on disk and missing elsewhere: flagged, nothing copied or downloaded", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await writeFile(join(storeDir, REL), ZIP.subarray(0, 10));
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip bad size"]);
    assert.deepEqual(r.warnings, [
      "ledger off; per-file download quota is not tracked",
      `ipg240102.zip: bad (size) in ${storeDir}: 10 bytes, record says ${ZIP.length}; left in place`,
      NOTICE,
    ]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(mem.log, []);
  });

  test("an object with no record is bad, and nothing is uploaded or downloaded", async (t) => {
    const storeDir = await tempDir();
    const mem = memory({ objects: new Map([[REL, { bytes: ZIP, record: null }]]) });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip bad record"]);
    assert.deepEqual(r.requests, []);
    assert.equal(await exists(join(storeDir, REL)), false);
  });

  test("a saved file is adopted on disk, then uploaded, with no download", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip adopted"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.deepEqual(mem.objects.get(REL)?.record, {
      ...RECORD,
      verifiedat: NOW,
      arrived: "manual",
    });
  });

  test("a download goes to disk first, whatever the store order", async (t) => {
    const storeDir = await tempDir();
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: ["mem://b", storeDir],
      open: opener({ mem }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
    assert.deepEqual(mem.log, [`put disk ${REL}`, `put ${REL}`]);
    assert.deepEqual(await readFile(join(storeDir, REL)), ZIP);
    assert.deepEqual(mem.objects.get(REL)?.record, { ...RECORD, verifiedat: NOW });
  });

  test("an object that appears during the run stops it, keeping the file on disk", async (t) => {
    const storeDir = await tempDir();
    const mem = memory({ putError: Object.assign(new Error("HTTP 412"), { code: "EEXIST" }) });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      `ipg240102.zip: a copy appeared at mem://b ${REL} during the run; left it in place, kept the file at ${join(storeDir, REL)}, and stopped the run. The next run checks that copy`,
    );
    assert.deepEqual(await readFile(join(storeDir, REL)), ZIP);
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
  });

  test("a found revision's object that appears during the run names --find-revisions", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const mem = memory({
      objects: new Map([[REL, { bytes: ZIP, record: RECORD }]]),
      putError: Object.assign(new Error("HTTP 412"), { code: "EEXIST" }),
    });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
      findRevisions: true,
    });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      `ipg240102_r1.zip: a copy appeared at mem://b ${storeFile(R0102)} during the run; left it in place, kept the file at ${join(storeDir, storeFile(R0102))}, and stopped the run. The next run with --find-revisions checks that copy`,
    );
  });

  test("a failed upload stops the run, and the next run uploads with no download", async (t) => {
    const storeDir = await tempDir();
    const objects = new Map();
    const failing = memory({ objects, putError: new Error("HTTP 500") });

    const first = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem: failing }),
    });
    const second = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: [storeDir, "mem://b"],
      open: opener({ mem: memory({ objects }) }),
    });

    assert.ok("err" in first.outcome);
    assert.equal(
      first.outcome.err.message,
      `ipg240102.zip: copy to mem://b failed (HTTP 500); kept the file at ${join(storeDir, REL)} and stopped the run. The next run copies it with no download`,
    );
    assert.deepEqual(first.states, ["ipg240102.zip downloaded"]);
    assert.deepEqual(
      first.events.filter((e) => e.type === "download-done"),
      [{ type: "download-done", file: "ipg240102.zip", bytes: ZIP.length }],
    );
    assert.deepEqual(second.states, ["ipg240102.zip copied"]);
    assert.deepEqual(second.requests, []);
  });

  test("a staging-only run uploads each file and leaves staging empty", async (t) => {
    const stagingDir = await tempDir();
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: G0109 }] }),
      stores: ["mem://b"],
      stagingDir,
      open: opener({ mem }),
      range: TWO_WEEKS,
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip downloaded", "ipg240109.zip downloaded"]);
    assert.deepEqual([...mem.objects.keys()], [REL, storeFile(G0109)]);
    assert.deepEqual(await readdir(stagingDir), []);
  });

  test("a failed upload keeps a checked copy, which the next run uploads with no download", async (t) => {
    const stagingDir = await tempDir();
    const objects = new Map();

    const first = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: ["mem://b"],
      stagingDir,
      open: opener({ mem: memory({ objects, putError: new Error("HTTP 500") }) }),
    });
    const kept = (await readdir(stagingDir)).toSorted();
    const second = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: ["mem://b"],
      stagingDir,
      open: opener({ mem: memory({ objects }) }),
    });

    assert.ok("err" in first.outcome);
    assert.equal(
      first.outcome.err.message,
      `ipg240102.zip: copy to mem://b failed (HTTP 500); kept the file at ${join(stagingDir, "ipg240102.zip")} and stopped the run. The next run copies it with no download, with USPTO_API_KEY set to check it`,
    );
    assert.deepEqual(kept, ["ipg240102.zip", "ipg240102.zip.json"]);
    assert.deepEqual(second.states, ["ipg240102.zip copied"]);
    assert.deepEqual(second.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.deepEqual(objects.get(REL), { bytes: ZIP, record: { ...RECORD, verifiedat: NOW } });
    assert.deepEqual(await readdir(stagingDir), []);
  });

  test("a checked copy is deleted once every store holds the file", async (t) => {
    const stagingDir = await tempDir();
    await writeFile(join(stagingDir, "ipg240102.zip"), ZIP);
    await writeRecord({ path: join(stagingDir, "ipg240102.zip.json"), record: RECORD });
    const mem = memory({ objects: new Map([[REL, { bytes: ZIP, record: RECORD }]]) });

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: ["mem://b"],
      stagingDir,
      open: opener({ mem }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip held"]);
    assert.deepEqual(await readdir(stagingDir), []);
  });

  test("a corrupt checked copy is deleted with a warning, and the file downloaded", async (t) => {
    const stagingDir = await tempDir();
    await writeFile(join(stagingDir, "ipg240102.zip"), ZIP);
    await writeRecord({
      path: join(stagingDir, "ipg240102.zip.json"),
      record: { ...RECORD, sha256: "0".repeat(64) },
    });
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      stores: ["mem://b"],
      stagingDir,
      open: opener({ mem }),
    });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
    assert.deepEqual(r.warnings.slice(1), [
      `ipg240102.zip: the checked copy at ${join(stagingDir, "ipg240102.zip")} can't be used (sha256 ${ZIP_SHA}, record says ${"0".repeat(64)}); deleted it`,
    ]);
    assert.deepEqual(mem.objects.get(REL)?.record, { ...RECORD, verifiedat: NOW });
    assert.deepEqual(await readdir(stagingDir), []);
  });

  test("with no disk store, a capped file's message says to save it into one and rerun its date", async (t) => {
    const stagingDir = await tempDir();
    const odp = await odpFor({ listed: [{ path: G0102 }], api: { status: 429 } });

    const r = await run({
      t,
      odp,
      stores: ["mem://b"],
      stagingDir,
      open: opener({ mem: memory() }),
    });

    assert.ok("err" in r.outcome);
    assert.equal(
      r.outcome.err.message,
      `ipg240102.zip: download ended "quota-429" (HTTP 429); stopped the run. The key is blocked until 2026-11-22T00:00:00.000Z, and the file may be at its yearly cap: download it by hand at https://data.uspto.gov/ui/datasets/products/files/PTGRXML/2024/ipg240102.zip (the website allows a few tries per file); save it at <dir>/${REL} in a disk store <dir>, and a run after 2026-11-22T00:00:00.000Z with --from 2024-01-02 --to 2024-01-02 --store <dir> --store mem://b adopts it on disk and copies it with no download; see https://github.com/ipference/patent-fetch/blob/main/docs/downloads.md#downloading-a-capped-file-by-hand`,
    );
  });

  test("an application's rerun command names the type", async (t) => {
    const stagingDir = await tempDir();
    const path = "APPXML/2024/ipa240104.zip";
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        "/api/v1/datasets/products/APPXML": {
          json: listingPage({
            product: "APPXML",
            files: [listingFile({ apiBase, path, fileSize: ZIP.length })],
          }),
        },
        [`${FILES}${path}`]: { status: 429 },
      },
    }));

    const r = await run({
      t,
      odp,
      type: "application",
      range: { from: "2024-01-04", to: "2024-01-04" },
      stores: ["mem://b"],
      stagingDir,
      open: opener({ mem: memory() }),
    });

    assert.ok("err" in r.outcome);
    assert.match(
      r.outcome.err.message,
      / with --type application --from 2024-01-04 --to 2024-01-04 --store <dir> --store mem:\/\/b /,
    );
  });

  test("--check reports a file missing from one store as missing, and copies nothing", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const mem = memory();

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "mem://b"],
      open: opener({ mem }),
      check: true,
      env: {},
    });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip missing"]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(mem.log, []);
  });
});

describe("download with an S3 store that fails once", () => {
  test("an upload refused once with HTTP 500 is retried and the file ends copied", async (t) => {
    const s3 = await fakeS3();
    t.after(s3.close);
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    s3.fail("PUT", `raw/${storeFile(G0102)}`, 500, 1);

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "s3://raw"],
      env: {
        USPTO_API_KEY: KEY,
        PATENT_FETCH_S3_ENDPOINT: s3.endpoint,
        PATENT_FETCH_S3_ACCESS_KEY_ID: s3.accessKeyId,
        PATENT_FETCH_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
      },
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip copied"]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual(r.sleeps, [5000]);
    assert.deepEqual(
      r.events.filter((e) => e.type === "store-retry"),
      [
        {
          type: "store-retry",
          location: "s3://raw",
          file: "ipg240102.zip",
          failure: "HTTP 500",
          waitMs: 5000,
        },
      ],
    );
    assert.deepEqual(s3.objects.get(`raw/${storeFile(G0102)}`)?.body, ZIP);
  });
});

describe("download with a remote store that fails", () => {
  test("a probe that fails stops the run, exit 2, naming the store", async (t) => {
    const storeDir = await tempDir();
    /** @type {typeof openStore} */
    const open = async (opts) =>
      opts.location === "mem://b"
        ? {
            kind: "mem",
            location: "mem://b",
            readIndex: async () => null,
            writeIndex: async () => {},
            probe: async () => {
              throw new TypeError("fetch failed");
            },
            get: async () => {},
            put: async () => {},
          }
        : openStore(opts);

    const r = await run({ t, odp: await odpFor({}), stores: [storeDir, "mem://b"], open });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      "ipg240102.zip: checking mem://b failed (fetch failed); stopped the run",
    );
    assert.deepEqual(r.requests, []);
  });
});

describe("download: revisions found in a listing", () => {
  const LISTED = [{ path: G0102 }, { path: G0109 }, { path: R0102 }];

  test("a new revision of an earlier week comes after the catalog's files", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });

    const r = await run({
      t,
      odp: await odpFor({ listed: LISTED }),
      storeDir,
      range: TWO_WEEKS,
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, [
      "ipg240102.zip held",
      "ipg240109.zip downloaded",
      "ipg240102_r1.zip downloaded",
    ]);
    assert.equal(r.warnings.filter((w) => w.includes("not confirmed")).length, 0);
    assert.deepEqual(r.results.at(-1), {
      date: "2024-01-02",
      product: "PTGRXML",
      file: "ipg240102_r1.zip",
      path: "uspto/ptgrxml/2024/ipg240102_r1.zip",
      state: "downloaded",
    });
    assert.deepEqual(r.requests, [
      `api ${LISTING}`,
      `api ${LISTING}`,
      `api ${FILES}${G0109}`,
      `signed /s/${G0109}`,
      `api ${FILES}${R0102}`,
      `signed /s/${R0102}`,
    ]);
    // 1 s between the listing pages, then at least 5 s between the downloads.
    assert.deepEqual(r.sleeps, [1000, 5000]);
    assert.deepEqual(
      r.events.filter((e) => e.type === "revisions-found"),
      [{ type: "revisions-found", product: "PTGRXML", files: ["ipg240102_r1.zip"] }],
    );
    assert.equal((await recordOf(storeDir, R0102)).path, R0102);
  });

  test("a revision already held is not downloaded", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: R0102 });

    const r = await run({
      t,
      odp: await odpFor({ listed: LISTED }),
      storeDir,
      range: TWO_WEEKS,
    });

    assert.deepEqual(r.states, [
      "ipg240102.zip held",
      "ipg240109.zip downloaded",
      "ipg240102_r1.zip held",
    ]);
    assert.equal(r.requests.filter((q) => q.includes("_r1")).length, 0);
  });

  test("a revision outside the range gets no result", async (t) => {
    const storeDir = await tempDir();
    const listed = [{ path: G0102 }, { path: "PTGRXML/2024/ipg240109_r1.zip" }];

    const r = await run({ t, odp: await odpFor({ listed }), storeDir });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
    assert.equal(r.requests.filter((q) => q.includes("_r1")).length, 0);
  });

  test("--check reports an unheld revision missing, with no download", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });

    const r = await run({
      t,
      odp: await odpFor({ listed: LISTED }),
      storeDir,
      range: TWO_WEEKS,
      check: true,
    });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, [
      "ipg240102.zip held",
      "ipg240109.zip missing",
      "ipg240102_r1.zip missing",
    ]);
    assert.equal(
      r.warnings.at(-1),
      "ipg240102_r1.zip: not confirmed in every store; to check, pass --find-revisions with a range that includes 2024-01-02",
    );
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
  });

  test("a revision whose upload fails is named for the next run", async (t) => {
    const s3 = await fakeS3();
    t.after(s3.close);
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    s3.fail("PUT", `raw/${storeFile(R0102)}`, 403, 10);

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      stores: [storeDir, "s3://raw"],
      findRevisions: true,
      env: {
        USPTO_API_KEY: KEY,
        PATENT_FETCH_S3_ENDPOINT: s3.endpoint,
        PATENT_FETCH_S3_ACCESS_KEY_ID: s3.accessKeyId,
        PATENT_FETCH_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
      },
    });

    assert.ok("err" in r.outcome);
    assert.deepEqual(r.states, ["ipg240102.zip copied", "ipg240102_r1.zip downloaded"]);
    assert.ok(
      r.outcome.err.message.endsWith(
        `kept the file at ${join(storeDir, storeFile(R0102))} and stopped the run. The next run with --find-revisions copies it with no download`,
      ),
    );
    // The run had --find-revisions, so there's no advice to pass it.
    assert.equal(r.warnings.at(-1), "ipg240102_r1.zip: not confirmed in every store");
  });

  test("an unconfirmed application revision's advice names the type", async (t) => {
    const storeDir = await tempDir();
    const path = "APPXML/2024/ipa240215.zip";
    await hold({ storeDir, path, record: false });
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        "/api/v1/datasets/products/APPXML": {
          json: listingPage({
            product: "APPXML",
            files: [path, "APPXML/2024/ipa240215_r1.zip"].map((p) =>
              listingFile({ apiBase, path: p, fileSize: ZIP.length }),
            ),
          }),
        },
      },
    }));

    const r = await run({
      t,
      odp,
      storeDir,
      type: "application",
      range: { from: "2024-02-15", to: "2024-02-15" },
      check: true,
    });

    assert.deepEqual(r.states, ["ipa240215.zip adoptable", "ipa240215_r1.zip missing"]);
    assert.equal(
      r.warnings.at(-1),
      "ipa240215_r1.zip: not confirmed in every store; to check, pass --type application --find-revisions with a range that includes 2024-02-15",
    );
  });

  test("another new file is ignored", async (t) => {
    const storeDir = await tempDir();
    const listed = [{ path: G0102 }, { path: "PTGRXML/2024/ipg240102-errata.zip" }];

    const r = await run({ t, odp: await odpFor({ listed }), storeDir });

    assert.deepEqual(r.states, ["ipg240102.zip downloaded"]);
    assert.equal(r.requests.filter((q) => q.includes("errata")).length, 0);
  });

  test("with the ledger on, a revision is reserved under its own name and path", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const l = await ledger();

    await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      storeDir,
      ledgerDir: l.root,
      findRevisions: true,
    });

    assert.deepEqual(
      (await l.records()).map((x) => [x.type, x.file ?? x.result, x.path]),
      [
        ["reserve", "PTGRXML/ipg240102_r1.zip", R0102],
        ["outcome", "ok", undefined],
      ],
    );
  });

  test("a capped revision's manual download needs --find-revisions to be adopted", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    const l = await ledger(
      Array.from({ length: 15 }, (_, i) => [
        reserveRec({
          id: `r.${i}`,
          at: "2026-06-01T00:00:00.000Z",
          file: "PTGRXML/ipg240102_r1.zip",
          path: R0102,
        }),
        outcomeRec({ id: `r.${i}`, at: "2026-06-01T00:00:01.000Z" }),
      ]).flat(),
    );

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      storeDir,
      ledgerDir: l.root,
      findRevisions: true,
    });

    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip refused quota-cap"]);
    assert.ok(r.warnings[0]?.includes("and the next run with --find-revisions adopts it"));
  });
});

describe("download --type all", () => {
  const A0104 = "APPXML/2024/ipa240104.zip";
  /** In the catalog. */
  const A0104R1 = "APPXML/2024/ipa240104_r1.zip";
  /** Not in the catalog. */
  const A0104R2 = "APPXML/2024/ipa240104_r2.zip";
  /** Grants' week 2024-01-02, applications' 2024-01-04. */
  const RANGE = { from: "2024-01-02", to: "2024-01-04" };

  test("each type's files come before its revisions, grants first", async (t) => {
    const storeDir = await tempDir();
    for (const path of [G0102, R0102, A0104, A0104R1, A0104R2]) {
      await hold({ storeDir, path });
    }

    const r = await run({ t, odp: await odpFor({}), storeDir, type: "all", range: RANGE });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, [
      "ipg240102.zip held",
      "ipg240102_r1.zip held",
      "ipa240104.zip held",
      "ipa240104_r1.zip held",
      "ipa240104_r2.zip held",
    ]);
    assert.deepEqual(r.requests, []);
  });

  test("an unconfirmed revision's advice names --type application only for applications", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, record: false });
    await hold({ storeDir, path: A0104, record: false });
    const odp = await fakeOdp(({ apiBase }) => ({
      api: Object.fromEntries(
        /** @type {const} */ ([
          ["PTGRXML", [G0102, R0102]],
          ["APPXML", [A0104, A0104R1, A0104R2]],
        ]).map(([product, paths]) => [
          `/api/v1/datasets/products/${product}`,
          {
            json: listingPage({
              product,
              files: paths.map((path) => listingFile({ apiBase, path, fileSize: ZIP.length })),
            }),
          },
        ]),
      ),
    }));

    const r = await run({ t, odp, storeDir, type: "all", range: RANGE, check: true });

    assert.deepEqual(r.states, [
      "ipg240102.zip adoptable",
      "ipg240102_r1.zip missing",
      "ipa240104.zip adoptable",
      "ipa240104_r1.zip missing",
      "ipa240104_r2.zip missing",
    ]);
    assert.deepEqual(r.warnings.slice(-2), [
      "ipg240102_r1.zip: not confirmed in every store; to check, pass --find-revisions with a range that includes 2024-01-02",
      "ipa240104_r2.zip: not confirmed in every store; to check, pass --type application --find-revisions with a range that includes 2024-01-04",
    ]);
  });
});

describe("download: revisions stored on disk", () => {
  const R2 = "PTGRXML/2024/ipg240102_r2.zip";

  test("copied to a new S3 store with the catalog's files, with no ODP request", async (t) => {
    const s3 = await fakeS3();
    t.after(s3.close);
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: G0109 });
    await hold({ storeDir, path: R0102 });

    const r = await run({
      t,
      odp: await odpFor({}),
      stores: [storeDir, "s3://patents/raw"],
      range: TWO_WEEKS,
      env: { USPTO_API_KEY: KEY, ...s3Env(s3) },
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, [
      "ipg240102.zip copied",
      "ipg240109.zip copied",
      "ipg240102_r1.zip copied",
    ]);
    assert.deepEqual(r.requests, []);
    assert.deepEqual([...s3.objects.keys()].toSorted(), [
      "patents/raw/uspto/ptgrxml/2024/ipg240102.zip",
      "patents/raw/uspto/ptgrxml/2024/ipg240102_r1.zip",
      "patents/raw/uspto/ptgrxml/2024/ipg240109.zip",
    ]);
  });

  test("--check with no API key reports it held, with no request", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: R0102 });

    const r = await run({ t, odp: await odpFor({}), storeDir, check: true, env: {} });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.results.at(-1), {
      date: "2024-01-02",
      product: "PTGRXML",
      file: "ipg240102_r1.zip",
      path: "uspto/ptgrxml/2024/ipg240102_r1.zip",
      state: "held",
    });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip held"]);
    assert.deepEqual(r.requests, []);
  });

  test("a damaged one is bad with reason size", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: R0102 });
    await writeFile(join(storeDir, storeFile(R0102)), ZIP.subarray(0, 50));

    const r = await run({ t, odp: await odpFor({}), storeDir });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip bad size"]);
    assert.deepEqual(r.requests, []);
  });

  test("one saved by hand is adopted by a plain run, with no download", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: R0102, record: false });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      storeDir,
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip adopted"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.equal((await recordOf(storeDir, R0102)).arrived, "manual");
    // The listing found nothing the disk hadn't already shown.
    assert.deepEqual(
      r.events.filter((e) => e.type === "revisions-found"),
      [],
    );
  });

  test("--check reports a record with no file missing", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: R0102 });
    await rm(join(storeDir, storeFile(R0102)));

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
      storeDir,
      check: true,
    });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip missing"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
    assert.equal(r.warnings.filter((w) => w.includes("not confirmed")).length, 0);
  });

  test("one for a week outside the range gets no result", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: "PTGRXML/2024/ipg240109_r1.zip" });

    const r = await run({ t, odp: await odpFor({}), storeDir });

    assert.deepEqual(r.states, ["ipg240102.zip held"]);
    assert.deepEqual(r.requests, []);
  });

  test("one in the wrong year's folder, and other files, are ignored", async (t) => {
    const storeDir = await tempDir();
    const g2023 = "PTGRXML/2023/ipg231226.zip";
    await hold({ storeDir, path: g2023 });
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: "PTGRXML/2023/ipg240102_r1.zip" });
    await hold({ storeDir, path: "PTGRXML/2024/ipg240102-errata.zip" });
    await put({ path: join(storeDir, "uspto/ptgrxml/2024/notes.txt"), text: "x" });

    const r = await run({
      t,
      odp: await odpFor({}),
      storeDir,
      range: { from: "2023-12-26", to: "2024-01-02" },
    });

    assert.deepEqual(r.states, ["ipg231226.zip held", "ipg240102.zip held"]);
    assert.deepEqual(r.requests, []);
  });

  test("a store folder that can't be read stops the run before any request", async (t) => {
    const storeDir = await tempDir();
    await put({ path: join(storeDir, "uspto", "ptgrxml"), text: "a file where a directory goes" });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      findRevisions: true,
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      `${join(storeDir, "uspto/ptgrxml/2024")}: can't read it (ENOTDIR); stopped the run`,
    );
    assert.deepEqual(r.requests, []);
  });

  test("one that's also listed is processed once, in order with the listed ones", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: R2 });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }, { path: R2 }] }),
      storeDir,
    });

    assert.deepEqual(r.states, [
      "ipg240102.zip downloaded",
      "ipg240102_r1.zip downloaded",
      "ipg240102_r2.zip held",
    ]);
    assert.deepEqual(
      r.events.filter((e) => e.type === "revisions-found"),
      [{ type: "revisions-found", product: "PTGRXML", files: ["ipg240102_r1.zip"] }],
    );
  });

  test("adopting one can find others, sorted among those still waiting", async (t) => {
    const storeDir = await tempDir();
    const late = "PTGRXML/2024/ipg240109_r1.zip";
    const later = "PTGRXML/2024/ipg240109_r2.zip";
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: G0109 });
    await hold({ storeDir, path: R2, record: false });
    await hold({ storeDir, path: late });

    const r = await run({
      t,
      odp: await odpFor({
        listed: [G0102, G0109, later, late, R2, R0102].map((path) => ({ path })),
      }),
      storeDir,
      range: TWO_WEEKS,
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, [
      "ipg240102.zip held",
      "ipg240109.zip held",
      "ipg240102_r2.zip adopted",
      "ipg240102_r1.zip downloaded",
      "ipg240109_r1.zip held",
      "ipg240109_r2.zip downloaded",
    ]);
  });

  describe("with the ledger on, a record with no zip", () => {
    test("is reserved once, under the revision's own name", async (t) => {
      const storeDir = await tempDir();
      await hold({ storeDir, path: G0102 });
      await hold({ storeDir, path: R0102 });
      await rm(join(storeDir, storeFile(R0102)));
      const l = await ledger();

      const r = await run({
        t,
        odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
        storeDir,
        ledgerDir: l.root,
      });

      assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip downloaded"]);
      assert.deepEqual(
        (await l.records()).map((x) => [x.type, x.file ?? x.result, x.path]),
        [
          ["reserve", "PTGRXML/ipg240102_r1.zip", R0102],
          ["outcome", "ok", undefined],
        ],
      );
    });

    test("is refused at the cap, with no download", async (t) => {
      const storeDir = await tempDir();
      await hold({ storeDir, path: G0102 });
      await hold({ storeDir, path: R0102 });
      await rm(join(storeDir, storeFile(R0102)));
      const l = await ledger(
        Array.from({ length: 15 }, (_, i) => [
          reserveRec({
            id: `r.${i}`,
            at: "2026-06-01T00:00:00.000Z",
            file: "PTGRXML/ipg240102_r1.zip",
            path: R0102,
          }),
          outcomeRec({ id: `r.${i}`, at: "2026-06-01T00:00:01.000Z" }),
        ]).flat(),
      );

      const r = await run({
        t,
        odp: await odpFor({ listed: [{ path: G0102 }, { path: R0102 }] }),
        storeDir,
        ledgerDir: l.root,
      });

      assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip refused quota-cap"]);
      assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
      assert.deepEqual(
        (await l.records()).slice(30).map((x) => [x.type, x.file ?? x.result, x.sent]),
        [
          ["reserve", "PTGRXML/ipg240102_r1.zip", undefined],
          ["outcome", "quota-cap", false],
        ],
      );
      assert.ok(r.warnings[0]?.includes("and the next run adopts it with no download"));
    });
  });
});

describe("download: revisions held only in S3", () => {
  /** The disk store and S3 hold the week's file, and only S3 holds its revision. */
  const setup = async (/** @type {import("node:test").TestContext} */ t) => {
    const s3 = await fakeS3();
    t.after(s3.close);
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    holdS3({ s3, at: "patents/raw", path: G0102 });
    holdS3({ s3, at: "patents/raw", path: R0102 });

    return { s3, storeDir, stores: [storeDir, "s3://patents/raw"], env: s3Env(s3) };
  };

  /** @param {Awaited<ReturnType<typeof fakeS3>>} s3 */
  const listings = (s3) =>
    s3.requests.filter((q) => q.method === "GET" && q.key === "patents").map((q) => q.query);

  test("pulled to disk and copied, with no key and no ODP request, listing the folder once", async (t) => {
    const { s3, storeDir, stores, env } = await setup(t);

    const r = await run({ t, odp: await odpFor({}), stores, env });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip copied"]);
    assert.deepEqual(r.requests, []);
    assert.equal((await recordOf(storeDir, R0102)).path, R0102);
    assert.deepEqual(listings(s3), [
      "delimiter=%2F&list-type=2&prefix=raw%2Fuspto%2Fptgrxml%2F2024%2F",
      "list-type=2&max-keys=1",
    ]);
  });

  test("--check reports it missing on disk", async (t) => {
    const { storeDir, stores, env } = await setup(t);

    const r = await run({ t, odp: await odpFor({}), stores, env, check: true });

    assert.deepEqual(r.outcome, { complete: false });
    assert.deepEqual(r.states, ["ipg240102.zip held", "ipg240102_r1.zip missing"]);
    assert.deepEqual(r.requests, []);
    assert.equal(await exists(join(storeDir, storeFile(R0102))), false);
  });

  test("an S3 key ending .json is another file, not a record", async (t) => {
    const { s3, stores, env } = await setup(t);
    s3.objects.delete(`patents/raw/${storeFile(R0102)}`);
    s3.objects.set(`patents/raw/${storeFile(R0102)}.json`, { body: Buffer.from("{}"), meta: {} });

    const r = await run({ t, odp: await odpFor({}), stores, env });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, ["ipg240102.zip held"]);
    assert.deepEqual(r.requests, []);
  });

  test("a refused listing stops the run before any file", async (t) => {
    const { s3, stores, env } = await setup(t);
    s3.fail("GET", "patents", 403);

    const r = await run({ t, odp: await odpFor({}), stores, env });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "StopError");
    assert.equal(
      r.outcome.err.message,
      "s3://patents: listing the bucket was refused (HTTP 403); check the credentials, and that they may list the bucket; stopped the run",
    );
    assert.deepEqual(r.states, []);
  });
});

describe("download --find-revisions", () => {
  test("a complete range with a late revision downloads it", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });
    await hold({ storeDir, path: G0109 });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }, { path: G0109 }, { path: R0102 }] }),
      storeDir,
      range: TWO_WEEKS,
      findRevisions: true,
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.states, [
      "ipg240102.zip held",
      "ipg240109.zip held",
      "ipg240102_r1.zip downloaded",
    ]);
  });

  test("a held file replaced upstream is bad, with no download", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102, lastmodified: "2023-01-01 00:00:00" });

    const r = await run({
      t,
      odp: await odpFor({ listed: [{ path: G0102 }] }),
      storeDir,
      findRevisions: true,
    });

    assert.deepEqual(r.states, ["ipg240102.zip bad changed"]);
    assert.deepEqual(r.requests, [`api ${LISTING}`, `api ${LISTING}`]);
  });

  test("with no API key, it's a usage error, with nothing requested", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });

    const r = await run({
      t,
      odp: await odpFor({}),
      storeDir,
      check: true,
      findRevisions: true,
      env: {},
    });

    assert.ok("err" in r.outcome);
    assert.equal(r.outcome.err.name, "UsageError");
    assert.equal(
      r.outcome.err.message,
      "USPTO_API_KEY: not set; --find-revisions needs the API key",
    );
    assert.deepEqual(r.requests, []);
  });

  test("an empty range fetches nothing", async (t) => {
    const storeDir = await tempDir();

    const r = await run({
      t,
      odp: await odpFor({}),
      storeDir,
      range: { from: "2024-01-03", to: "2024-01-08" },
      findRevisions: true,
    });

    assert.deepEqual(r.requests, []);
  });

  test("each product's listing is fetched once, and its revisions come last", async (t) => {
    const aps = "PTGRAPS/2001/pftaps20011225_wk52.zip";
    const apsRevision = "PTGRAPS/2001/pftaps20011225_wk52_r1.zip";
    const xml = "PTGRXML/2002/pg020101.zip";
    const storeDir = await tempDir();
    await hold({ storeDir, path: aps });
    await hold({ storeDir, path: xml });
    const odp = await fakeOdp(({ apiBase, signedBase }) => {
      /** @type {(opts: { product: string, paths: string[] }) => import("./helpers.mjs").FakeResponse} */
      const listing = ({ product, paths }) => ({
        json: listingPage({
          product,
          files: paths.map((path) => listingFile({ apiBase, path, fileSize: ZIP.length })),
        }),
      });

      return {
        api: {
          "/api/v1/datasets/products/PTGRAPS": listing({
            product: "PTGRAPS",
            paths: [aps, apsRevision],
          }),
          [LISTING]: listing({ product: "PTGRXML", paths: [xml] }),
          [`${FILES}${apsRevision}`]: {
            status: 302,
            headers: { location: `${signedBase}/s/${apsRevision}` },
          },
        },
        signed: { [`/s/${apsRevision}`]: { body: ZIP } },
      };
    });

    const r = await run({
      t,
      odp,
      storeDir,
      range: { from: "2001-12-25", to: "2002-01-01" },
      findRevisions: true,
    });

    assert.deepEqual(r.states, [
      "pftaps20011225_wk52.zip held",
      "pg020101.zip held",
      "pftaps20011225_wk52_r1.zip downloaded",
    ]);
    assert.deepEqual(r.requests.slice(0, 4), [
      "api /api/v1/datasets/products/PTGRAPS",
      "api /api/v1/datasets/products/PTGRAPS",
      `api ${LISTING}`,
      `api ${LISTING}`,
    ]);
    // 1 s between each listing request, including from one product to the next.
    assert.deepEqual(r.sleeps, [1000, 1000, 1000]);
  });
});

describe("download: the notice about unknown revisions", () => {
  const NEW = "PTGRXML/2026/ipg261110.zip";
  const range = { from: "2026-11-10", to: "2026-11-10" };

  test("no listing fetched: it names the product and the flag", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: NEW });

    const r = await run({ t, odp: await odpFor({}), storeDir, range });

    assert.deepEqual(r.outcome, { complete: true });
    assert.deepEqual(r.warnings, ["ledger off; per-file download quota is not tracked", NOTICE]);
  });

  test("a range that ended before the snapshot gets it too", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: "PTGRXML/2023/ipg230103.zip" });

    const r = await run({
      t,
      odp: await odpFor({}),
      storeDir,
      range: { from: "2023-01-03", to: "2023-01-03" },
    });

    assert.deepEqual(r.outcome, { complete: true });
    assert.equal(r.warnings.at(-1), NOTICE);
  });

  test("on the snapshot date, no notice", async (t) => {
    const storeDir = await tempDir();
    await hold({ storeDir, path: G0102 });

    const r = await run({ t, odp: await odpFor({}), storeDir, today: "2026-11-08" });

    assert.deepEqual(r.states, ["ipg240102.zip held"]);
    assert.deepEqual(r.warnings, ["ledger off; per-file download quota is not tracked"]);
  });

  test("listing fetched: no notice", async (t) => {
    const storeDir = await tempDir();

    const r = await run({ t, odp: await odpFor({ listed: [{ path: NEW }] }), storeDir, range });

    assert.deepEqual(r.states, ["ipg261110.zip downloaded"]);
    assert.deepEqual(r.warnings, ["ledger off; per-file download quota is not tracked"]);
  });
});
