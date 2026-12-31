import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { create } from "../lib/store/s3.mjs";
import { fakeS3, tempDir } from "./helpers.mjs";

const PATH = "PTGRXML/2024/ipg240102.zip";
const REL = "uspto/ptgrxml/2024/ipg240102.zip";
const BODY = Buffer.from("zip bytes, pretend ".repeat(1000));
const SECRET = "test-secret-key";
/** sha256 of `BODY` */
const BODY_SHA = "6ca7063b1901c25076484aa40cbc5e895c2fceb3688c26783896fa02b733d881";
/** The fake's ETag for `BODY`: its md5, quoted */
const BODY_ETAG = '"10046ac0062c0c25afc8951ffab0d54e"';

const s3 = await fakeS3();
after(() => s3.close());

const ENV = {
  PATENT_FETCH_S3_ENDPOINT: s3.endpoint,
  PATENT_FETCH_S3_ACCESS_KEY_ID: s3.accessKeyId,
  PATENT_FETCH_S3_SECRET_ACCESS_KEY: SECRET,
};

let n = 0;
const bucketName = () => `store-bucket-${(n += 1)}`;

/**
 * A store whose `sleep` records its waits and returns at once, and whose `progress` records events.
 *
 * @param {{ prefix?: string, env?: Record<string, string | undefined> }} [opts]
 */
const open = ({ prefix = "", env = ENV } = {}) => {
  const bucket = bucketName();
  /** @type {number[]} */
  const sleeps = [];
  /** @type {import("../lib/progress.mjs").ProgressEvent[]} */
  const events = [];
  const store = create({
    location: `s3://${bucket}${prefix}`,
    env,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    progress: (event) => events.push(event),
  });

  return { bucket, store, sleeps, events };
};

/** @returns {import("../lib/store/record.mjs").FileRecord} */
const record = () => ({
  v: 1,
  path: PATH,
  filesize: BODY.length,
  sha256: BODY_SHA,
  lastmodified: "2024-01-02 00:15:04",
  verifiedat: "2024-01-02T10:00:00.000Z",
  arrived: "api",
});

/** @returns {Promise<string>} */
const staged = async () => {
  const from = join(await tempDir(), "ipg240102.zip.part");
  await writeFile(from, BODY);

  return from;
};

describe("s3 create", () => {
  /**
   * @param {Record<string, string | undefined>} env
   * @param {string} message
   */
  const rejects = (env, message) =>
    assert.throws(() => create({ location: "s3://patents/raw", env }), {
      name: "UsageError",
      message,
    });

  test("kind and printable location", () => {
    const store = create({ location: "s3://patents/raw/", env: ENV });

    assert.equal(store.kind, "s3");
    assert.equal(store.location, "s3://patents/raw");
    assert.equal(create({ location: "s3://patents", env: ENV }).location, "s3://patents");
  });

  test("a missing endpoint or key names the variable", () => {
    rejects(
      { ...ENV, PATENT_FETCH_S3_ENDPOINT: undefined },
      "PATENT_FETCH_S3_ENDPOINT: not set; an s3 store needs it",
    );
    rejects(
      { ...ENV, PATENT_FETCH_S3_ACCESS_KEY_ID: "" },
      "PATENT_FETCH_S3_ACCESS_KEY_ID: not set; an s3 store needs it",
    );
    rejects(
      { ...ENV, PATENT_FETCH_S3_SECRET_ACCESS_KEY: undefined },
      "PATENT_FETCH_S3_SECRET_ACCESS_KEY: not set; an s3 store needs it",
    );
  });

  test("a bad endpoint is a usage error", () => {
    rejects(
      { ...ENV, PATENT_FETCH_S3_ENDPOINT: "nope" },
      "PATENT_FETCH_S3_ENDPOINT: not a valid URL",
    );
    rejects(
      { ...ENV, PATENT_FETCH_S3_ENDPOINT: "https://AKID:SECRET@x.example" },
      "PATENT_FETCH_S3_ENDPOINT: must have no userinfo, query, or fragment",
    );
  });

  test("a bad bucket name is rejected", () => {
    for (const location of ["s3://UPPER/raw", "s3://ab/raw", "s3://-bad-/raw", "s3:///raw"]) {
      assert.throws(() => create({ location, env: ENV }), {
        name: "UsageError",
        message: /^--store: invalid s3 location, .*isn't a valid bucket name/,
      });
    }
  });

  test("userinfo is rejected and never echoed", () => {
    assert.throws(() => create({ location: "s3://AKID:SECRET@patents/raw", env: ENV }), {
      name: "UsageError",
      message:
        "--store: invalid s3 location, it has userinfo; set the keys in the environment instead (expected s3://<bucket>[/<prefix>])",
    });
  });

  test("a query or fragment is rejected", () => {
    for (const location of ["s3://patents/raw?x=1", "s3://patents/raw#top", "s3://patents?"]) {
      assert.throws(() => create({ location, env: ENV }), {
        message: /^--store: invalid s3 location, it has a query or fragment/,
      });
    }
  });

  test("create does no I/O", () => {
    /** @type {string[]} */
    const calls = [];

    create({
      location: "s3://patents/raw",
      env: ENV,
      fetch: async (url) => {
        calls.push(String(url));
        return new Response();
      },
    });

    assert.deepEqual(calls, []);
  });
});

describe("s3 store put and probe", () => {
  test("the key has the prefix and the record is object metadata", async () => {
    const { bucket, store } = open({ prefix: "/raw" });

    await store.put({ rel: REL, from: await staged(), record: record() });

    const object = s3.objects.get(`${bucket}/raw/uspto/ptgrxml/2024/ipg240102.zip`);
    assert.deepEqual(object?.body, BODY);
    assert.deepEqual(object?.meta, {
      v: "1",
      path: "PTGRXML/2024/ipg240102.zip",
      filesize: "19000",
      sha256: BODY_SHA,
      lastmodified: "2024-01-02 00:15:04",
      verifiedat: "2024-01-02T10:00:00.000Z",
      arrived: "api",
    });
  });

  test("put sends If-None-Match, Content-Length, and an unsigned payload", async () => {
    const { bucket, store } = open();

    await store.put({ rel: REL, from: await staged(), record: record() });

    const sent = s3.requests.findLast((r) => r.method === "PUT" && r.key.startsWith(bucket));
    assert.equal(sent?.headers["if-none-match"], "*");
    assert.equal(sent?.headers["content-length"], "19000");
    assert.equal(sent?.headers["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");
    assert.equal(JSON.stringify(sent?.headers).includes(SECRET), false);
  });

  test("put reports bytes and the probe after sees the record under a prefix", async () => {
    const { store } = open({ prefix: "/raw" });
    /** @type {number[]} */
    const seen = [];

    await store.put({
      rel: REL,
      from: await staged(),
      record: record(),
      onBytes: (bytes) => seen.push(bytes),
    });

    assert.equal(seen.at(-1), 19000);
    assert.deepEqual(await store.probe({ source: "uspto", path: PATH }), {
      present: true,
      size: 19000,
      record: record(),
      recordError: null,
      structure: null,
      etag: BODY_ETAG,
    });
  });

  test("probe lowercases the listing path into the key", async () => {
    const { bucket, store } = open({ prefix: "/raw" });

    await store.probe({ source: "uspto", path: PATH });

    assert.equal(
      s3.requests.findLast((r) => r.key.startsWith(bucket))?.key,
      `${bucket}/raw/uspto/ptgrxml/2024/ipg240102.zip`,
    );
  });

  test("an object with no metadata has no record", async () => {
    const { bucket, store } = open();
    s3.objects.set(`${bucket}/${REL}`, { body: BODY, meta: {} });

    assert.deepEqual(await store.probe({ source: "uspto", path: PATH }), {
      present: true,
      size: 19000,
      record: null,
      recordError: "no record in object metadata",
      structure: null,
      etag: BODY_ETAG,
    });
  });

  test("a record for another path is a record error", async () => {
    const { bucket, store } = open();
    s3.objects.set(`${bucket}/${REL}`, {
      body: BODY,
      meta: { ...metaOf({ ...record(), path: "PTGRXML/2024/other.zip" }) },
    });

    const probe = await store.probe({ source: "uspto", path: PATH });

    assert.equal(probe.record, null);
    assert.equal(probe.recordError, "record is for PTGRXML/2024/other.zip");
  });

  test("metadata that isn't a decimal fails recordProblem", async () => {
    const { bucket, store } = open();
    s3.objects.set(`${bucket}/${REL}`, {
      body: BODY,
      meta: { ...metaOf(record()), filesize: "0x10" },
    });

    assert.equal(
      (await store.probe({ source: "uspto", path: PATH })).recordError,
      '"filesize" must be a non-negative integer',
    );

    s3.objects.set(`${bucket}/${REL}`, { body: BODY, meta: { ...metaOf(record()), v: "01" } });

    assert.equal(
      (await store.probe({ source: "uspto", path: PATH })).recordError,
      'unknown version "01"',
    );
  });

  test("a 500 or 403 on HEAD stops the run, naming the key and status but no secret", async () => {
    const { bucket, store } = open({ prefix: "/raw" });

    for (const status of [500, 403]) {
      s3.fail("HEAD", `${bucket}/raw/${REL}`, status);

      await assert.rejects(store.probe({ source: "uspto", path: PATH }), (err) => {
        const { name, message } = /** @type {Error} */ (err);
        assert.equal(name, "StopError");
        assert.equal(
          message,
          `s3://${bucket}/raw/${REL}: HEAD failed with HTTP ${status}; stopped the run`,
        );
        return true;
      });
    }
  });

  test("a wrong secret is refused without leaking it", async () => {
    const { store } = open({ env: { ...ENV, PATENT_FETCH_S3_SECRET_ACCESS_KEY: "wrong-secret" } });

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), (err) => {
      assert.match(
        /** @type {Error} */ (err).message,
        /listing the bucket was refused \(HTTP 403\); check the credentials/,
      );
      assert.equal(/** @type {Error} */ (err).message.includes("wrong-secret"), false);
      return true;
    });
  });

  test("put to an existing key is EEXIST and leaves the object", async () => {
    const { bucket, store } = open();
    s3.objects.set(`${bucket}/${REL}`, { body: Buffer.from("first"), meta: {} });

    await assert.rejects(store.put({ rel: REL, from: await staged(), record: record() }), {
      code: "EEXIST",
    });

    assert.equal(s3.objects.get(`${bucket}/${REL}`)?.body.toString(), "first");
  });

  test("a 500 on PUT stops the run", async () => {
    const { bucket, store } = open();
    s3.fail("PUT", `${bucket}/${REL}`, 500);

    await assert.rejects(store.put({ rel: REL, from: await staged(), record: record() }), {
      name: "StopError",
      message: `s3://${bucket}/${REL}: PUT failed with HTTP 500; stopped the run`,
    });
  });

  test("an upload whose HEAD disagrees is an error", async () => {
    const { bucket, store } = open();
    s3.fail("HEAD", `${bucket}/${REL}`, 404);

    await assert.rejects(store.put({ rel: REL, from: await staged(), record: record() }), {
      name: "StopError",
      message: `s3://${bucket}/${REL}: uploaded, but the object doesn't match what was sent; stopped the run`,
    });
  });

  test("an upload whose bytes don't match the record's sha256 stores nothing", async () => {
    const { bucket, store } = open();
    const from = await staged();

    await assert.rejects(
      store.put({ rel: REL, from, record: { ...record(), sha256: "b".repeat(64) } }),
      {
        name: "SourceMismatchError",
        message: `${from}: read sha256 ${BODY_SHA}, record says ${"b".repeat(64)}`,
      },
    );
    assert.equal(s3.objects.has(`${bucket}/${REL}`), false);
  });

  test("put rejects a record value S3 would trim, before any request", async () => {
    const { bucket, store } = open();

    await assert.rejects(
      store.put({
        rel: REL,
        from: await staged(),
        record: { ...record(), lastmodified: "2024-01-02 00:15:04 " },
      }),
      { message: "invalid file record: lastmodified can't be stored as S3 metadata" },
    );
    assert.equal(
      s3.requests.some((r) => r.key.startsWith(bucket)),
      false,
    );
  });

  test("a missing bucket stops the first probe, before it reads as a missing file", async () => {
    const { bucket, store } = open();
    s3.fail("GET", bucket, 404);

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), {
      name: "StopError",
      message: `s3://${bucket}: no such bucket (HTTP 404); stopped the run`,
    });
  });

  test("a bucket the credentials can't list stops the first probe", async () => {
    const { bucket, store } = open();
    s3.fail("GET", bucket, 403);

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), {
      name: "StopError",
      message: `s3://${bucket}: listing the bucket was refused (HTTP 403); check the credentials, and that they may list the bucket; stopped the run`,
    });
  });

  test("a failed bucket check is tried again by the next probe", async () => {
    const { bucket, store } = open();
    s3.fail("GET", bucket, 500);

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), { name: "StopError" });
    s3.heal("GET", bucket);

    assert.equal((await store.probe({ source: "uspto", path: PATH })).present, false);
  });

  test("the bucket is checked once per store", async () => {
    const { bucket, store } = open();

    await store.probe({ source: "uspto", path: PATH });
    await store.probe({ source: "uspto", path: PATH });

    assert.deepEqual(
      s3.requests.filter((r) => r.key.startsWith(bucket)).map((r) => `${r.method} ${r.key}`),
      [`GET ${bucket}`, `HEAD ${bucket}/${REL}`, `HEAD ${bucket}/${REL}`],
    );
  });

  test("put rejects an invalid record before any request", async () => {
    const { bucket, store } = open();

    await assert.rejects(
      store.put({ rel: REL, from: await staged(), record: { ...record(), sha256: "x" } }),
      { message: 'invalid file record: "sha256" must be 64 lowercase hex characters' },
    );

    assert.equal(
      s3.requests.some((r) => r.key.startsWith(bucket)),
      false,
    );
  });
});

describe("s3 store get", () => {
  test("a missing object stops the run and leaves nothing at to", async () => {
    const { store } = open();
    const dir = await tempDir();

    await assert.rejects(store.get({ rel: REL, to: join(dir, "got.zip") }), {
      name: "StopError",
    });

    assert.deepEqual(await readdir(dir), []);
  });

  test("get refuses an existing file and leaves it alone", async () => {
    const { bucket, store } = open();
    s3.objects.set(`${bucket}/${REL}`, { body: BODY, meta: {} });
    const dir = await tempDir();
    await writeFile(join(dir, "got.zip"), "mine");

    await assert.rejects(store.get({ rel: REL, to: join(dir, "got.zip") }), { code: "EEXIST" });

    assert.equal(await readFile(join(dir, "got.zip"), "utf8"), "mine");
  });

  test("get reports total bytes", async () => {
    const { bucket, store } = open();
    s3.objects.set(`${bucket}/${REL}`, { body: BODY, meta: {} });
    /** @type {number[]} */
    const seen = [];

    await store.get({
      rel: REL,
      to: join(await tempDir(), "got.zip"),
      onBytes: (b) => seen.push(b),
    });

    assert.equal(seen.at(-1), 19000);
  });
});

describe("s3 store names", () => {
  const DIR = "uspto/ptgrxml/2024";

  /**
   * @param {string} bucket
   * @param {string[]} keys
   */
  const seed = (bucket, keys) => {
    for (const key of keys) {
      s3.objects.set(`${bucket}/${key}`, { body: BODY, meta: {} });
    }
  };

  /** @param {string} bucket */
  const listings = (bucket) =>
    s3.requests.filter((r) => r.method === "GET" && r.key === bucket).map((r) => r.query);

  test("an empty folder has no names", async () => {
    const { bucket, store } = open({ prefix: "/raw" });

    assert.deepEqual(await store.names?.(DIR), []);
    assert.deepEqual(listings(bucket), [
      "delimiter=%2F&list-type=2&prefix=raw%2Fuspto%2Fptgrxml%2F2024%2F",
    ]);
  });

  test("a folder of 1,500 keys is listed in two pages", async () => {
    const { bucket, store } = open({ prefix: "/raw" });
    const names = Array.from({ length: 1500 }, (_, i) => `f${String(i).padStart(4, "0")}.zip`);
    seed(
      bucket,
      names.map((name) => `raw/${DIR}/${name}`),
    );

    const got = await store.names?.(DIR);

    assert.equal(got?.length, 1500);
    assert.equal(got?.[0], "f0000.zip");
    assert.equal(got?.[1499], "f1499.zip");
    assert.deepEqual(listings(bucket), [
      "delimiter=%2F&list-type=2&prefix=raw%2Fuspto%2Fptgrxml%2F2024%2F",
      "continuation-token=1000&delimiter=%2F&list-type=2&prefix=raw%2Fuspto%2Fptgrxml%2F2024%2F",
    ]);
  });

  test("only keys directly under the folder are named", async () => {
    const { bucket, store } = open({ prefix: "/raw" });
    seed(bucket, [
      `raw/${DIR}/ipg240102.zip`,
      `raw/${DIR}/ipg240102_r1.zip`,
      `raw/${DIR}/sub/ipg240109.zip`,
      "raw/uspto/ptgrxml/20240/ipg240116.zip",
      "raw/uspto/ptgrxml/2025/ipg250107.zip",
      `${DIR}/ipg240123.zip`,
    ]);

    assert.deepEqual(await store.names?.(DIR), ["ipg240102.zip", "ipg240102_r1.zip"]);
  });

  test("an XML-escaped key is decoded", async () => {
    const { bucket, store } = open();
    seed(bucket, [`${DIR}/a&b<c>"d'.zip`]);

    assert.deepEqual(await store.names?.(DIR), [`a&b<c>"d'.zip`]);
  });

  test("a refused listing stops the run", async () => {
    const { bucket, store } = open();
    s3.fail("GET", bucket, 403);

    await assert.rejects(store.names?.(DIR) ?? Promise.resolve(), {
      name: "StopError",
      message: `s3://${bucket}: listing the bucket was refused (HTTP 403); check the credentials, and that they may list the bucket; stopped the run`,
    });
  });

  test("a missing bucket stops the run", async () => {
    const { bucket, store } = open();
    s3.fail("GET", bucket, 404);

    await assert.rejects(store.names?.(DIR) ?? Promise.resolve(), {
      name: "StopError",
      message: `s3://${bucket}: no such bucket (HTTP 404); stopped the run`,
    });
  });

  test("a listing that keeps failing names the folder", async () => {
    const { bucket, store, sleeps } = open({ prefix: "/raw" });
    s3.fail("GET", bucket, 500);

    await assert.rejects(store.names?.(DIR) ?? Promise.resolve(), {
      name: "StopError",
      message: `s3://${bucket}/raw/uspto/ptgrxml/2024/: listing failed with HTTP 500; stopped the run`,
    });
    assert.deepEqual(sleeps, [5000, 30000]);
  });

  test("a page that arrives slowly but steadily isn't a stall", async () => {
    const xml = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>raw/${DIR}/ipg240102.zip</Key></Contents></ListBucketResult>`;
    const pieces = [xml.slice(0, 40), xml.slice(40, 80), xml.slice(80, 120), xml.slice(120)];
    const store = create({
      location: "s3://slow-bucket/raw",
      env: ENV,
      sleep: async () => {},
      // Four pieces 40 ms apart: 120 ms in all, past the 80 ms stall limit, with no gap that long.
      fetch: async () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              const piece = pieces.shift();
              if (piece === undefined) {
                controller.close();
                return;
              }

              await new Promise((resolve) => setTimeout(resolve, 40));
              controller.enqueue(new TextEncoder().encode(piece));
            },
          }),
        ),
    });

    assert.deepEqual(await store.names?.(DIR, { stallMs: 80 }), ["ipg240102.zip"]);
  });

  test("an HTTP 500 is retried after 5s", async () => {
    const { bucket, store, sleeps, events } = open({ prefix: "/raw" });
    seed(bucket, [`raw/${DIR}/ipg240102.zip`]);
    s3.fail("GET", bucket, 500, 1);

    assert.deepEqual(await store.names?.(DIR), ["ipg240102.zip"]);
    assert.equal(listings(bucket).length, 2);
    assert.deepEqual(sleeps, [5000]);
    assert.deepEqual(events, [
      {
        type: "store-retry",
        location: `s3://${bucket}/raw`,
        file: "raw/uspto/ptgrxml/2024/",
        failure: "HTTP 500",
        waitMs: 5000,
      },
    ]);
  });
});

describe("s3 store retries", () => {
  /**
   * @param {string} bucket
   * @param {string} method
   * @returns {number} how many requests of `method` the bucket got
   */
  const count = (bucket, method) =>
    s3.requests.filter((r) => r.method === method && r.key.startsWith(bucket)).length;

  test("one HTTP 500 on a probe is retried after 5s", async () => {
    const { bucket, store, sleeps, events } = open();
    s3.fail("HEAD", `${bucket}/${REL}`, 500, 1);

    const probe = await store.probe({ source: "uspto", path: PATH });

    assert.equal(probe.present, false);
    assert.equal(count(bucket, "HEAD"), 2);
    assert.deepEqual(sleeps, [5000]);
    assert.deepEqual(events, [
      {
        type: "store-retry",
        location: `s3://${bucket}`,
        file: "ipg240102.zip",
        failure: "HTTP 500",
        waitMs: 5000,
      },
    ]);
  });

  test("HTTP 429 on the bucket check is retried", async () => {
    const { bucket, store, sleeps, events } = open({ prefix: "/raw" });
    s3.fail("GET", bucket, 429, 1);

    await store.probe({ source: "uspto", path: PATH });

    assert.equal(count(bucket, "GET"), 2);
    assert.deepEqual(sleeps, [5000]);
    assert.deepEqual(events, [
      {
        type: "store-retry",
        location: `s3://${bucket}/raw`,
        file: "ipg240102.zip",
        failure: "HTTP 429",
        waitMs: 5000,
      },
    ]);
  });

  test("an upload whose connection drops is sent again in full", async () => {
    const { bucket, store, sleeps, events } = open();
    s3.drop("PUT", `${bucket}/${REL}`);

    await store.put({ rel: REL, from: await staged(), record: record() });

    assert.equal(count(bucket, "PUT"), 2);
    assert.deepEqual(s3.objects.get(`${bucket}/${REL}`)?.body, BODY);
    assert.deepEqual(sleeps, [5000]);
    assert.deepEqual(events, [
      {
        type: "store-retry",
        location: `s3://${bucket}`,
        file: "ipg240102.zip",
        failure: "UND_ERR_SOCKET",
        waitMs: 5000,
      },
    ]);
  });

  test("a get cut off partway deletes the partial file and succeeds on the retry", async () => {
    const { bucket, store, sleeps, events } = open();
    s3.objects.set(`${bucket}/${REL}`, { body: BODY, meta: {} });
    s3.drop("GET", `${bucket}/${REL}`);
    const dir = await tempDir();

    await store.get({ rel: REL, to: join(dir, "got.zip") });

    assert.equal(count(bucket, "GET"), 2);
    assert.deepEqual(await readdir(dir), ["got.zip"]);
    assert.deepEqual(await readFile(join(dir, "got.zip")), BODY);
    assert.deepEqual(sleeps, [5000]);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "store-retry");
  });

  test("three HTTP 503s stop the run with the last error", async () => {
    const { bucket, store, sleeps, events } = open();
    s3.fail("HEAD", `${bucket}/${REL}`, 503);

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), {
      name: "StopError",
      message: `s3://${bucket}/${REL}: HEAD failed with HTTP 503; stopped the run`,
    });

    assert.equal(count(bucket, "HEAD"), 3);
    assert.deepEqual(sleeps, [5000, 30000]);
    assert.deepEqual(
      events.map((e) => (e.type === "store-retry" ? [e.failure, e.waitMs] : null)),
      [
        ["HTTP 503", 5000],
        ["HTTP 503", 30000],
      ],
    );
  });

  test("a stall is retried", async () => {
    const { bucket, store, sleeps, events } = open();
    s3.stall("HEAD", `${bucket}/${REL}`);

    await assert.rejects(store.probe({ source: "uspto", path: PATH, stallMs: 100 }), {
      name: "StallError",
    });

    assert.equal(count(bucket, "HEAD"), 3);
    assert.deepEqual(sleeps, [5000, 30000]);
    assert.equal(
      events[0]?.type === "store-retry" && events[0].failure,
      "s3 head stalled, with no data read for 0.1s",
    );
  });

  test("a 403 on HEAD is not retried", async () => {
    const { bucket, store, sleeps, events } = open();
    s3.fail("HEAD", `${bucket}/${REL}`, 403);

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), { name: "StopError" });

    assert.equal(count(bucket, "HEAD"), 1);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(events, []);
  });

  test("a status past 5xx is not retried", async () => {
    const { bucket, store, sleeps } = open();
    s3.fail("HEAD", `${bucket}/${REL}`, 600);

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), {
      name: "StopError",
      message: `s3://${bucket}/${REL}: HEAD failed with HTTP 600; stopped the run`,
    });

    assert.equal(count(bucket, "HEAD"), 1);
    assert.deepEqual(sleeps, []);
  });

  test("a missing bucket is not retried", async () => {
    const { bucket, store, sleeps } = open();
    s3.fail("GET", bucket, 404);

    await assert.rejects(store.probe({ source: "uspto", path: PATH }), { name: "StopError" });

    assert.equal(count(bucket, "GET"), 1);
    assert.deepEqual(sleeps, []);
  });

  test("a 412 on upload is not retried", async () => {
    const { bucket, store, sleeps } = open();
    s3.objects.set(`${bucket}/${REL}`, { body: Buffer.from("first"), meta: {} });

    await assert.rejects(store.put({ rel: REL, from: await staged(), record: record() }), {
      code: "EEXIST",
    });

    assert.equal(count(bucket, "PUT"), 1);
    assert.deepEqual(sleeps, []);
  });

  test("a source that doesn't match its record is not retried", async () => {
    const bucket = bucketName();
    /** @type {number[]} */
    const sleeps = [];
    let fetches = 0;
    // The body ends short, so the server may never see the request; count what the client sent.
    const store = create({
      location: `s3://${bucket}`,
      env: ENV,
      fetch: (url, init) => {
        fetches += 1;

        return fetch(url, init);
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await assert.rejects(
      store.put({
        rel: REL,
        from: await staged(),
        record: { ...record(), sha256: "b".repeat(64) },
      }),
      { name: "SourceMismatchError" },
    );

    assert.equal(fetches, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(s3.objects.has(`${bucket}/${REL}`), false);
  });

  test("a source that fails to read is not retried, and keeps its own error", async () => {
    const { store, sleeps, events } = open();

    // A directory stats fine, then fails the read.
    await assert.rejects(store.put({ rel: REL, from: await tempDir(), record: record() }), {
      code: "EISDIR",
    });

    assert.deepEqual(sleeps, []);
    assert.deepEqual(events, []);
  });

  test("an abort during the wait ends the request without another attempt", async () => {
    const bucket = bucketName();
    const controller = new AbortController();
    /** @type {number[]} */
    const sleeps = [];
    const store = create({
      location: `s3://${bucket}`,
      env: ENV,
      sleep: async (ms, signal) => {
        sleeps.push(ms);
        controller.abort();
        signal?.throwIfAborted();
      },
    });
    s3.fail("HEAD", `${bucket}/${REL}`, 500);

    await assert.rejects(store.probe({ source: "uspto", path: PATH, signal: controller.signal }), {
      name: "AbortError",
    });

    assert.equal(count(bucket, "HEAD"), 1);
    assert.deepEqual(sleeps, [5000]);
  });
});

describe("s3 store retried upload", () => {
  test("a stored upload whose response was lost counts as uploaded", async () => {
    const { bucket, store, sleeps, events } = open();
    s3.lose(`${bucket}/${REL}`);

    await store.put({ rel: REL, from: await staged(), record: record() });

    assert.equal(
      s3.requests.filter((r) => r.method === "PUT" && r.key.startsWith(bucket)).length,
      2,
    );
    assert.deepEqual(s3.objects.get(`${bucket}/${REL}`)?.body, BODY);
    assert.deepEqual(sleeps, [5000]);
    assert.deepEqual(events, [
      {
        type: "store-retry",
        location: `s3://${bucket}`,
        file: "ipg240102.zip",
        failure: "UND_ERR_SOCKET",
        waitMs: 5000,
      },
    ]);
  });

  test("a different object found by a retry is EEXIST and left alone", async () => {
    const bucket = bucketName();
    const theirs = { body: Buffer.from("another runner's bytes"), meta: {} };
    const store = create({
      location: `s3://${bucket}`,
      env: ENV,
      // Another runner's upload lands while this one waits.
      sleep: async () => {
        s3.objects.set(`${bucket}/${REL}`, theirs);
      },
    });
    s3.drop("PUT", `${bucket}/${REL}`);

    await assert.rejects(store.put({ rel: REL, from: await staged(), record: record() }), {
      code: "EEXIST",
      message: `s3://${bucket}/${REL}: already exists`,
    });

    assert.equal(s3.objects.get(`${bucket}/${REL}`), theirs);
  });
});

describe("s3 store stalls", () => {
  test("a stalled GET body throws StallError and deletes the partial file", async () => {
    const { bucket, store } = open();
    s3.objects.set(`${bucket}/${REL}`, { body: BODY, meta: {} });
    s3.stall("GET", `${bucket}/${REL}`);
    const dir = await tempDir();

    await assert.rejects(store.get({ rel: REL, to: join(dir, "got.zip"), stallMs: 200 }), {
      name: "StallError",
      message: "s3 download stalled, with no data read for 0.2s",
    });

    assert.deepEqual(await readdir(dir), []);
  });

  test("a PUT that never answers throws StallError", async () => {
    const { bucket, store } = open();
    s3.stall("PUT", `${bucket}/${REL}`);

    await assert.rejects(
      store.put({ rel: REL, from: await staged(), record: record(), stallMs: 200 }),
      { name: "StallError", message: "s3 upload stalled, with no data read for 0.2s" },
    );
  });

  test("a HEAD that never answers throws StallError", async () => {
    const { bucket, store } = open();
    s3.stall("HEAD", `${bucket}/${REL}`);

    await assert.rejects(store.probe({ source: "uspto", path: PATH, stallMs: 200 }), {
      name: "StallError",
    });
  });

  test("an abort signal stops a get", async () => {
    const { store } = open();

    await assert.rejects(
      store.get({ rel: REL, to: join(await tempDir(), "got.zip"), signal: AbortSignal.abort() }),
      { name: "AbortError" },
    );
  });
});

/**
 * @param {import("../lib/store/record.mjs").FileRecord} rec
 * @returns {Record<string, string>}
 */
function metaOf(rec) {
  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, String(v)]));
}

describe("s3 patent index", () => {
  const ONE = Buffer.from("index one");
  /** The fake's ETag for `ONE`: its md5, quoted */
  const ONE_ETAG = '"b0fea5745f314798d8530c977decb951"';
  const KEY = "raw/uspto/index.jsonl.gz";

  /** A store under the prefix `raw` whose index is `ONE`. */
  const withIndex = () => {
    const opened = open({ prefix: "/raw" });
    s3.objects.set(`${opened.bucket}/${KEY}`, { body: ONE, meta: {} });

    return opened;
  };

  /** @param {{ method: string, bucket: string }} opts */
  const sent = ({ method, bucket }) =>
    s3.requests.filter((r) => r.method === method && r.key === `${bucket}/${KEY}`);

  test("the first write goes under the prefix, only if there's none", async () => {
    const { bucket, store } = open({ prefix: "/raw" });

    await store.writeIndex({ source: "uspto", bytes: ONE, version: null });

    assert.deepEqual(s3.objects.get(`${bucket}/${KEY}`), { body: ONE, meta: {} });
    const [put] = sent({ method: "PUT", bucket });
    assert.equal(put?.headers["if-none-match"], "*");
    assert.equal(put?.headers["if-match"], undefined);
    assert.equal(put?.headers["content-type"], "application/gzip");
    assert.equal(put?.headers["content-encoding"], undefined);
  });

  test("a replacement sends the ETag back exactly as returned", async () => {
    const { bucket, store } = withIndex();
    const read = await store.readIndex({ source: "uspto" });
    assert.deepEqual(read, { bytes: ONE, version: ONE_ETAG });

    await store.writeIndex({ source: "uspto", bytes: Buffer.from("two"), version: ONE_ETAG });

    const [put] = sent({ method: "PUT", bucket });
    assert.equal(put?.headers["if-match"], ONE_ETAG);
    assert.equal(put?.headers["if-none-match"], undefined);
    assert.deepEqual(s3.objects.get(`${bucket}/${KEY}`)?.body, Buffer.from("two"));
  });

  test("of two writes at once against one ETag, one is refused", async () => {
    const { bucket, store } = withIndex();
    const write = (/** @type {string} */ text) =>
      store.writeIndex({ source: "uspto", bytes: Buffer.from(text), version: ONE_ETAG });

    const settled = await Promise.allSettled([write("left"), write("right")]);

    assert.deepEqual(settled.map((r) => r.status).toSorted(), ["fulfilled", "rejected"]);
    const lost = settled.find((r) => r.status === "rejected");
    assert.equal(lost?.reason.code, "ECHANGED");
    const winner = settled[0]?.status === "fulfilled" ? "left" : "right";
    assert.equal(s3.objects.get(`${bucket}/${KEY}`)?.body.toString(), winner);
  });

  test("412, 409, and 404 for a missing match are ECHANGED, with no retry", async () => {
    for (const status of [412, 409, 404]) {
      const { bucket, store, sleeps } = withIndex();
      s3.fail("PUT", `${bucket}/${KEY}`, status);

      await assert.rejects(store.writeIndex({ source: "uspto", bytes: ONE, version: ONE_ETAG }), {
        code: "ECHANGED",
        message: `s3://${bucket}/${KEY}: changed since it was read`,
      });
      assert.deepEqual(sleeps, []);
    }
  });

  test("a 500 is tried again", async () => {
    const { bucket, store, sleeps } = withIndex();
    s3.fail("GET", `${bucket}/${KEY}`, 500, 1);
    s3.fail("PUT", `${bucket}/${KEY}`, 500, 1);

    const read = await store.readIndex({ source: "uspto" });
    await store.writeIndex({
      source: "uspto",
      bytes: Buffer.from("two"),
      version: read?.version ?? null,
    });

    assert.deepEqual(sleeps, [5000, 5000]);
    assert.equal(s3.objects.get(`${bucket}/${KEY}`)?.body.toString(), "two");
  });

  test("a service that refuses the condition stops the run", async () => {
    const { bucket, store } = withIndex();
    s3.fail("PUT", `${bucket}/${KEY}`, 400);

    await assert.rejects(store.writeIndex({ source: "uspto", bytes: ONE, version: ONE_ETAG }), {
      name: "StopError",
      message: `s3://${bucket}/${KEY}: PUT failed with HTTP 400; stopped the run`,
    });
  });

  test("a missing bucket isn't read as a missing index", async () => {
    const store = create({
      location: "s3://no-such-bucket",
      env: ENV,
      fetch: async () => new Response("<Code>NoSuchBucket</Code>", { status: 404 }),
    });

    await assert.rejects(store.readIndex({ source: "uspto" }), {
      name: "StopError",
      message: "s3://no-such-bucket: no such bucket (HTTP 404); stopped the run",
    });
  });
});
