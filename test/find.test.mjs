import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { find } from "../lib/actions/find.mjs";
import { formatIndex } from "../lib/patent-index/format.mjs";
import { fakeS3, tempDir } from "./helpers.mjs";

/** @typedef {import("../lib/patent-index/runs.mjs").Runs} Runs */

const s3 = await fakeS3();
after(() => s3.close());

const ENV = {
  PATENT_FETCH_S3_ENDPOINT: s3.endpoint,
  PATENT_FETCH_S3_ACCESS_KEY_ID: s3.accessKeyId,
  PATENT_FETCH_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
};

const SHA = "a".repeat(64);
const OTHER_SHA = "b".repeat(64);
const MAY_9 = "uspto/ptgrxml/2023/ipg230509.zip";
const MAY_9_R1 = "uspto/ptgrxml/2023/ipg230509_r1.zip";
const JAN_2 = "uspto/ptgrxml/2024/ipg240102.zip";

/**
 * @param {Record<string, Runs>} zips each zip's runs
 * @param {string} [sha256]
 */
const indexBytes = (zips, sha256 = SHA) =>
  formatIndex({
    source: "uspto",
    entries: Object.entries(zips).map(([zip, runs]) => ({
      zip,
      sha256,
      splitter: "0.0.5",
      docs: 1,
      runs,
    })),
  });

/**
 * @param {Record<string, Runs>} zips
 * @returns {Promise<string>} a disk store holding only their index
 */
const diskWith = async (zips) => {
  const root = await tempDir();
  await mkdir(join(root, "uspto"));
  await writeFile(join(root, "uspto/index.jsonl.gz"), await indexBytes(zips));

  return root;
};

let buckets = 0;
/**
 * @param {Record<string, Runs>} zips
 * @param {string} [sha256]
 */
const bucketWith = async (zips, sha256) => {
  const bucket = `find-bucket-${(buckets += 1)}`;
  const body = await indexBytes(zips, sha256);
  s3.objects.set(`${bucket}/uspto/index.jsonl.gz`, { body, meta: {} });

  return `s3://${bucket}`;
};

/** @param {{ numbers: string[], stores: string[] }} opts */
const run = async ({ numbers, stores }) => {
  /** @type {string[]} */
  const warnings = [];
  const { results, complete } = await find({
    numbers,
    stores,
    env: ENV,
    warn: (message) => warnings.push(message),
  });

  return { results, complete, warnings, first: results[0] };
};

/** @param {{ copies: { zip: string }[] } | undefined} result */
const zipsOf = (result) => result?.copies.map((c) => c.zip);

describe("find: copies", () => {
  test("one copy", async () => {
    const root = await diskWith({ [JAN_2]: { "": [[11856757, 11856759]] } });

    const r = await run({ numbers: ["11,856,757"], stores: [root] });

    assert.deepEqual(r, {
      results: [r.first],
      complete: true,
      warnings: [],
      first: {
        input: "11,856,757",
        number: "11856757",
        type: "grant",
        status: "found",
        copies: [{ zip: JAN_2, date: "2024-01-02", revision: null, sha256: SHA, stores: [root] }],
        absentFrom: [],
      },
    });
  });

  test("a revised week lists the highest revision first", async () => {
    const root = await diskWith({
      [MAY_9]: { "": [11641973] },
      [MAY_9_R1]: { "": [11641973] },
    });

    const { first } = await run({ numbers: ["11641973"], stores: [root] });

    assert.deepEqual(
      first?.copies.map((c) => [c.zip, c.revision]),
      [
        [MAY_9_R1, "r1"],
        [MAY_9, null],
      ],
    );
  });

  test("a grant printed again in a later week lists the earliest first", async () => {
    const early = "uspto/ptgraps/1987/pftaps19871027_wk43.zip";
    const late = "uspto/ptgraps/1987/pftaps19871110_wk45.zip";
    const root = await diskWith({ [late]: { "": [4703433] }, [early]: { "": [4703433] } });

    const { first } = await run({ numbers: ["4703433"], stores: [root] });

    assert.deepEqual(zipsOf(first), [early, late]);
    assert.deepEqual(first?.absentFrom, []);
  });

  test("the same zip in two stores is one copy", async () => {
    const zips = { [JAN_2]: /** @type {Runs} */ ({ "": [11856757] }) };
    const root = await diskWith(zips);
    const bucket = await bucketWith(zips);

    const { first } = await run({ numbers: ["11856757"], stores: [bucket, root] });

    assert.deepEqual(
      first?.copies.map((c) => c.stores),
      [[bucket, root]],
    );
  });

  test("the same zip with different bytes is two copies", async () => {
    const zips = { [JAN_2]: /** @type {Runs} */ ({ "": [11856757] }) };
    const root = await diskWith(zips);
    const bucket = await bucketWith(zips, OTHER_SHA);

    const { first } = await run({ numbers: ["11856757"], stores: [root, bucket] });

    assert.deepEqual(
      first?.copies.map((c) => [c.sha256, c.stores]),
      [
        [SHA, [root]],
        [OTHER_SHA, [bucket]],
      ],
    );
  });

  test("a grant and a publication with the same digits don't mix", async () => {
    const root = await diskWith({
      [JAN_2]: { "": [11856757], D: [452599] },
      "uspto/appxml/2024/ipa240104.zip": { "": [20240000001] },
    });

    const { results } = await run({ numbers: ["2024/0000001", "452599"], stores: [root] });

    assert.deepEqual(zipsOf(results[0]), ["uspto/appxml/2024/ipa240104.zip"]);
    assert.equal(results[0]?.type, "application");
    assert.deepEqual(zipsOf(results[1]), []);
  });
});

describe("find: absentFrom", () => {
  test("names a newer revision that dropped the number", async () => {
    const week = "uspto/ptgrxml/2025/ipg251230";
    const root = await diskWith({
      [`${week}.zip`]: { "": [12507827] },
      [`${week}_r1.zip`]: { "": [12507827] },
      [`${week}_r2.zip`]: { "": [12507828] },
      "uspto/appxml/2025/ipa251230_r3.zip": { "": [20250000001] },
    });

    const { first } = await run({ numbers: ["12507827"], stores: [root] });

    assert.equal(first?.status, "found");
    assert.deepEqual(zipsOf(first), [`${week}_r1.zip`, `${week}.zip`]);
    assert.deepEqual(first?.absentFrom, [`${week}_r2.zip`]);
  });

  test("is empty when a later revision restored it", async () => {
    const week = "uspto/appxml/2023/ipa230727";
    const root = await diskWith({
      [`${week}.zip`]: { "": [20230232737] },
      [`${week}_r1.zip`]: { "": [20230232738] },
      [`${week}_r2.zip`]: { "": [20230232737] },
    });

    const { first } = await run({ numbers: ["20230232737"], stores: [root] });

    assert.deepEqual(zipsOf(first), [`${week}_r2.zip`, `${week}.zip`]);
    assert.deepEqual(first?.absentFrom, []);
  });
});

describe("find: not found", () => {
  const zips = {
    [JAN_2]: /** @type {Runs} */ ({ "": [[11856757, 11856759], 11856761], D: [1010000] }),
    "uspto/appxml/2023/ipa231228.zip": /** @type {Runs} */ ({ "": [20230400001] }),
    "uspto/appxml/2024/ipa240104.zip": /** @type {Runs} */ ({ "": [20240000005, 20240000009] }),
  };

  test("a gap between indexed numbers", async () => {
    const r = await run({ numbers: ["11856760", "11856757"], stores: [await diskWith(zips)] });

    assert.equal(r.complete, false);
    assert.deepEqual(
      r.results.map((x) => x.status),
      ["gap", "found"],
    );
    assert.deepEqual(r.first?.copies, []);
    assert.deepEqual(r.warnings, [
      "11856760: not found; it's in a gap between indexed numbers, so it may be withdrawn, never issued, or in a zip that isn't indexed; `patent-fetch index --check` shows zips not yet indexed",
    ]);
  });

  test("outside the indexed numbers", async () => {
    const r = await run({ numbers: ["3000000"], stores: [await diskWith(zips)] });

    assert.equal(r.first?.status, "outside");
    assert.deepEqual(r.warnings, [
      "3000000: not found; it's outside the numbers indexed so far; `patent-fetch index --check` shows zips not yet indexed",
    ]);
  });

  test("past the last grant is outside, though publications are higher", async () => {
    const r = await run({ numbers: ["11856762", "D1010001"], stores: [await diskWith(zips)] });

    assert.deepEqual(
      r.results.map((x) => x.status),
      ["outside", "outside"],
    );
  });

  test("a publication's year bounds its gap", async () => {
    const r = await run({
      numbers: ["2024/0000007", "2024/0000001", "2023/0400002"],
      stores: [await diskWith(zips)],
    });

    assert.deepEqual(
      r.results.map((x) => x.status),
      ["gap", "outside", "outside"],
    );
  });
});

describe("find: input and stores", () => {
  test("a kind code gets a notice", async () => {
    const root = await diskWith({ [MAY_9]: { "": [11641973] } });

    const r = await run({ numbers: ["US11641973B1"], stores: [root] });

    assert.equal(r.complete, true);
    assert.deepEqual(r.warnings, [
      "US11641973B1: the kind code B1 wasn't checked; the index doesn't hold them",
    ]);
  });

  test("one refused number stops the command before any store is read", async () => {
    const bucket = await bucketWith({ [MAY_9]: { "": [11641973] } });
    const before = s3.requests.length;

    await assert.rejects(run({ numbers: ["11641973", "abc"], stores: [bucket] }), {
      name: "UsageError",
      message: 'find: "abc" isn\'t a US grant or application publication number',
    });
    assert.equal(s3.requests.length, before);
  });

  test("a store with no index is named, and the others are used", async () => {
    const root = await tempDir();
    const bucket = await bucketWith({ [MAY_9]: { "": [11641973] } });

    const r = await run({ numbers: ["11641973"], stores: [root, bucket] });

    assert.deepEqual(r.first?.copies[0]?.stores, [bucket]);
    assert.deepEqual(r.warnings, [
      `${root}: no patent index, so it wasn't searched; run \`patent-fetch index\``,
    ]);
  });

  test("no index in any store stops the run", async () => {
    const root = await tempDir();

    await assert.rejects(run({ numbers: ["11641973"], stores: [root] }), {
      name: "StopError",
      message: `no patent index in ${root}; run \`patent-fetch index\` to build one (a store with no weekly zips doesn't get one)`,
    });
  });

  test("it makes one request per bucket", async () => {
    const bucket = await bucketWith({ [MAY_9]: { "": [11641973] } });
    const before = s3.requests.length;

    await run({ numbers: ["11641973", "4703433"], stores: [bucket] });

    assert.deepEqual(
      s3.requests.slice(before).map((r) => r.method),
      ["GET"],
    );
  });
});
