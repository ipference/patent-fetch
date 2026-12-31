import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { create } from "../lib/store/disk.mjs";
import { create as createS3 } from "../lib/store/s3.mjs";
import { fakeS3, tempDir } from "./helpers.mjs";
import { zipBytes } from "./zips.mjs";

/** @typedef {import("../lib/store/store.mjs").Store} Store */

const PATH = "PTGRXML/2024/ipg240102.zip";
const REL = "uspto/ptgrxml/2024/ipg240102.zip";
const ZIP = await zipBytes({ entries: [{ name: "a.txt", data: "hello" }] });

/** @returns {import("../lib/store/record.mjs").FileRecord} */
const record = () => ({
  v: 1,
  path: PATH,
  filesize: ZIP.length,
  sha256: createHash("sha256").update(ZIP).digest("hex"),
  lastmodified: "2024-01-02 00:15:04",
  verifiedat: "2024-01-02T10:00:00.000Z",
  arrived: "api",
});

/** @returns {Promise<string>} a local file holding `ZIP` */
const staged = async () => {
  const from = join(await tempDir(), "ipg240102.zip.part");
  await writeFile(from, ZIP);

  return from;
};

/**
 * What every store must do. A store with no zip structure check reports `structure: null`.
 *
 * @param {{ name: string, open: () => Promise<Store>, structure: boolean }} opts
 */
const contract = ({ name, open, structure }) => {
  describe(`store contract: ${name}`, () => {
    test("probe after put sees the file and its record", async () => {
      const store = await open();

      await store.put({ rel: REL, from: await staged(), record: record() });

      // An ETag is optional, and the S3 store's own tests check it.
      const { etag: _etag, ...probe } = await store.probe({ source: "uspto", path: PATH });
      assert.deepEqual(probe, {
        present: true,
        size: ZIP.length,
        record: record(),
        recordError: null,
        structure: structure ? { ok: true } : null,
      });
    });

    test("put leaves from in place", async () => {
      const store = await open();
      const from = await staged();

      await store.put({ rel: REL, from, record: record() });

      assert.deepEqual(await readFile(from), ZIP);
    });

    test("put never replaces a file", async () => {
      const store = await open();
      await store.put({ rel: REL, from: await staged(), record: record() });
      const other = join(await tempDir(), "other.part");
      await writeFile(other, "other bytes");

      const sha256 = createHash("sha256").update("other bytes").digest("hex");

      await assert.rejects(store.put({ rel: REL, from: other, record: { ...record(), sha256 } }), {
        code: "EEXIST",
      });

      const to = join(await tempDir(), "got.zip");
      await store.get({ rel: REL, to });
      assert.deepEqual(await readFile(to), ZIP);
      assert.deepEqual((await store.probe({ source: "uspto", path: PATH })).record, record());
    });

    test("get copies the file", async () => {
      const store = await open();
      await store.put({ rel: REL, from: await staged(), record: record() });
      const to = join(await tempDir(), "a", "got.zip");

      await store.get({ rel: REL, to });

      assert.deepEqual(await readFile(to), ZIP);
      assert.equal((await store.probe({ source: "uspto", path: PATH })).present, true);
    });

    test("an index is written, read back, and replaced", async () => {
      const store = await open();
      assert.equal(await store.readIndex({ source: "uspto" }), null);

      await store.writeIndex({ source: "uspto", bytes: Buffer.from("one"), version: null });
      const first = await store.readIndex({ source: "uspto" });
      assert.deepEqual(first?.bytes, Buffer.from("one"));

      await store.writeIndex({
        source: "uspto",
        bytes: Buffer.from("two"),
        version: first?.version ?? null,
      });
      assert.deepEqual((await store.readIndex({ source: "uspto" }))?.bytes, Buffer.from("two"));
    });

    test("an index write with a stale version is refused", async () => {
      const store = await open();
      await store.writeIndex({ source: "uspto", bytes: Buffer.from("one"), version: null });
      const stale = (await store.readIndex({ source: "uspto" }))?.version ?? null;
      await store.writeIndex({ source: "uspto", bytes: Buffer.from("two"), version: stale });

      for (const version of [stale, null]) {
        await assert.rejects(
          store.writeIndex({ source: "uspto", bytes: Buffer.from("three"), version }),
          { code: "ECHANGED" },
        );
      }

      assert.deepEqual((await store.readIndex({ source: "uspto" }))?.bytes, Buffer.from("two"));
    });

    test("an index write that expects one is refused when there's none", async () => {
      const store = await open();

      await assert.rejects(
        store.writeIndex({ source: "uspto", bytes: Buffer.from("one"), version: '"gone"' }),
        { code: "ECHANGED" },
      );
      assert.equal(await store.readIndex({ source: "uspto" }), null);
    });

    test("probe of a missing file", async () => {
      const store = await open();

      assert.deepEqual(await store.probe({ source: "uspto", path: PATH }), {
        present: false,
        size: null,
        record: null,
        recordError: null,
        structure: null,
      });
    });
  });
};

contract({
  name: "disk",
  open: async () => create({ location: await tempDir() }),
  structure: true,
});

const s3 = await fakeS3();
after(() => s3.close());
let buckets = 0;

contract({
  name: "s3",
  open: async () => {
    buckets += 1;
    const bucket = `bucket-${buckets}`;

    return createS3({
      location: `s3://${bucket}`,
      env: {
        PATENT_FETCH_S3_ENDPOINT: s3.endpoint,
        PATENT_FETCH_S3_ACCESS_KEY_ID: s3.accessKeyId,
        PATENT_FETCH_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
      },
    });
  },
  structure: false,
});

describe("disk store", () => {
  test("a file: URL names its directory", async () => {
    const root = await tempDir();

    const store = create({ location: `file://${root}` });

    assert.equal(store.kind, "disk");
    assert.equal(store.location, root);
    assert.equal(store.local?.(REL), join(root, REL));
  });

  test("a file: URL with a host is a usage error", () => {
    assert.throws(() => create({ location: "file://host/store" }), {
      name: "UsageError",
      message: /^--store: invalid file URL file:\/\/host\/store /,
    });
  });

  test("adopt records a file already in place", async () => {
    const root = await tempDir();
    const store = create({ location: root });
    await store.put({ rel: REL, from: await staged(), record: record() });

    await store.adopt?.({ rel: REL, record: { ...record(), arrived: "manual" } });

    assert.equal(JSON.parse(await readFile(join(root, `${REL}.json`), "utf8")).arrived, "manual");
  });

  test("probe stops on an aborted signal", async () => {
    const store = create({ location: await tempDir() });
    await store.put({ rel: REL, from: await staged(), record: record() });

    await assert.rejects(
      store.probe({ source: "uspto", path: PATH, signal: AbortSignal.abort(new Error("stopped")) }),
      { message: "stopped" },
    );
  });

  test("get stops on an aborted signal and leaves nothing at to", async () => {
    const store = create({ location: await tempDir() });
    await store.put({ rel: REL, from: await staged(), record: record() });
    const dir = await tempDir();

    await assert.rejects(
      store.get({ rel: REL, to: join(dir, "got.zip"), signal: AbortSignal.abort() }),
      { name: "AbortError" },
    );

    assert.deepEqual(await readdir(dir), []);
  });

  test("put stops on an aborted signal and stores nothing", async () => {
    const root = await tempDir();
    const store = create({ location: root });

    await assert.rejects(
      store.put({ rel: REL, from: await staged(), record: record(), signal: AbortSignal.abort() }),
      { name: "AbortError" },
    );

    assert.deepEqual(await readdir(root), []);
  });

  test("prepare makes the directory and skips the check on staging's filesystem", async () => {
    const root = join(await tempDir(), "store");
    /** @type {string[]} */
    const calls = [];
    const store = create({
      location: root,
      statfs: async (path) => {
        calls.push(path);
        return { bavail: 0, bsize: 1 };
      },
    });

    assert.deepEqual(await store.prepare?.({ size: 10, stagingDir: await tempDir() }), {
      ok: true,
    });
    assert.deepEqual(calls, []);
  });

  test("prepare checks its own filesystem when staging is elsewhere", async () => {
    const root = await tempDir();
    const store = create({
      location: root,
      stat: async (path) => ({ dev: path === root ? 2 : 1 }),
      statfs: async () => ({ bavail: 5, bsize: 1 }),
    });

    assert.deepEqual(await store.prepare?.({ size: 10, stagingDir: "/staging" }), {
      ok: false,
      dir: root,
      free: 5,
      need: 268_435_466,
    });
  });
});
