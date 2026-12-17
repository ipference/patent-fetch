import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import { create, hashFile, probe } from "../lib/store/disk.mjs";
import { recordPath, storePath } from "../lib/store/layout.mjs";
import { readRecord, recordProblem, writeRecord } from "../lib/store/record.mjs";
import { put, stuckStream, tempDir } from "./helpers.mjs";
import { zipBytes } from "./zips.mjs";

const SHA = "a".repeat(64);

/** @returns {import("../lib/store/record.mjs").FileRecord} */
const record = () => ({
  v: 1,
  path: "PTGRXML/2024/ipg240102.zip",
  filesize: 1234,
  sha256: SHA,
  lastmodified: "2024-01-02 00:15:04",
  verifiedat: "2024-01-02T10:00:00.000Z",
  arrived: "api",
});

describe("layout", () => {
  test("lowercases a grant path", () => {
    const path = storePath({ source: "uspto", path: "PTGRXML/2024/ipg240102.zip" });

    assert.equal(path, "uspto/ptgrxml/2024/ipg240102.zip");
    assert.equal(recordPath(path), "uspto/ptgrxml/2024/ipg240102.zip.json");
  });

  test("handles an APS path", () => {
    const path = storePath({ source: "uspto", path: "PTGRAPS/1976/pftaps19760106_wk01.zip" });

    assert.equal(path, "uspto/ptgraps/1976/pftaps19760106_wk01.zip");
  });

  test("handles an _r1 revision", () => {
    const path = storePath({ source: "uspto", path: "APPXML/2019/ipa190801_r1.zip" });

    assert.equal(path, "uspto/appxml/2019/ipa190801_r1.zip");
  });

  test("lowercases the source", () => {
    const path = storePath({ source: "MySrc", path: "PTGRXML/2024/ipg240102.zip" });

    assert.equal(path, "mysrc/ptgrxml/2024/ipg240102.zip");
  });
});

describe("record", () => {
  test("round trips, with keys in order", async () => {
    const path = join(await tempDir(), "a", "b", "x.zip.json");

    await writeRecord({ path, record: record() });

    assert.deepEqual(await readRecord({ path }), { record: record(), error: null });
    assert.equal(
      await readFile(path, "utf8"),
      `{
  "v": 1,
  "path": "PTGRXML/2024/ipg240102.zip",
  "filesize": 1234,
  "sha256": "${SHA}",
  "lastmodified": "2024-01-02 00:15:04",
  "verifiedat": "2024-01-02T10:00:00.000Z",
  "arrived": "api"
}
`,
    );
    assert.deepEqual(await readdir(join(path, "..")), ["x.zip.json"]);
  });

  test("a missing file is no record and no error", async () => {
    const path = join(await tempDir(), "none.json");

    assert.deepEqual(await readRecord({ path }), { record: null, error: null });
  });

  test("rejects a missing field", () => {
    const { sha256: _, ...rest } = record();

    assert.equal(recordProblem(rest), 'missing "sha256"');
  });

  test("rejects a non-integer filesize", () => {
    assert.equal(
      recordProblem({ ...record(), filesize: 1.5 }),
      '"filesize" must be a non-negative integer',
    );
    assert.equal(
      recordProblem({ ...record(), filesize: -1 }),
      '"filesize" must be a non-negative integer',
    );
  });

  test("rejects a bad arrived", () => {
    assert.equal(
      recordProblem({ ...record(), arrived: "ftp" }),
      '"arrived" must be "api" or "manual"',
    );
  });

  test("rejects an unknown key, a bad sha256, and a bad time", () => {
    assert.equal(recordProblem({ ...record(), x: 1 }), 'unknown key "x"');
    assert.equal(
      recordProblem({ ...record(), sha256: "ABC" }),
      '"sha256" must be 64 lowercase hex characters',
    );
    assert.equal(
      recordProblem({ ...record(), verifiedat: "2024-01-02" }),
      '"verifiedat" must be a UTC YYYY-MM-DDTHH:mm:ss.sssZ time',
    );
    assert.equal(recordProblem([]), "not a JSON object");
  });

  test("rejects invalid JSON on read", async () => {
    const path = join(await tempDir(), "x.json");

    await writeFile(path, "{nope");

    assert.deepEqual(await readRecord({ path }), { record: null, error: "invalid JSON" });
  });

  test("reports a problem on read", async () => {
    const path = join(await tempDir(), "x.json");

    await writeFile(path, JSON.stringify({ ...record(), arrived: "x" }));

    assert.deepEqual(await readRecord({ path }), {
      record: null,
      error: '"arrived" must be "api" or "manual"',
    });
  });

  test("refuses to write an invalid record", async () => {
    const path = join(await tempDir(), "x.json");

    await assert.rejects(
      writeRecord({
        path,
        record: { ...record(), arrived: /** @type {"api"} */ (/** @type {unknown} */ ("x")) },
      }),
      /invalid file record: "arrived" must be "api" or "manual"/,
    );
  });
});

describe("probe", () => {
  const path = "PTGRXML/2024/ipg240102.zip";
  const file = (/** @type {string} */ root) => join(root, "uspto/ptgrxml/2024/ipg240102.zip");

  test("missing", async () => {
    const root = await tempDir();

    assert.deepEqual(await probe({ root, source: "uspto", path }), {
      present: false,
      size: null,
      record: null,
      recordError: null,
      structure: null,
    });
  });

  test("present with a record", async () => {
    const root = await tempDir();
    const bytes = await zipBytes({ entries: [{ name: "a.txt", data: "hello" }] });

    await mkdir(join(file(root), ".."), { recursive: true });
    await writeFile(file(root), bytes);
    await writeRecord({ path: `${file(root)}.json`, record: record() });

    assert.deepEqual(await probe({ root, source: "uspto", path }), {
      present: true,
      size: bytes.length,
      record: record(),
      recordError: null,
      structure: { ok: true },
    });
  });

  test("present without a record", async () => {
    const root = await tempDir();

    await put({ path: file(root), text: "<html>" });

    assert.deepEqual(await probe({ root, source: "uspto", path }), {
      present: true,
      size: 6,
      record: null,
      recordError: null,
      structure: { ok: false, reason: "zip", detail: "no end of central directory record" },
    });
  });

  test("orphan record", async () => {
    const root = await tempDir();

    await writeRecord({ path: `${file(root)}.json`, record: record() });

    assert.deepEqual(await probe({ root, source: "uspto", path }), {
      present: false,
      size: null,
      record: null,
      recordError: null,
      structure: null,
    });
  });

  test("invalid record", async () => {
    const root = await tempDir();

    await put({ path: file(root), text: "<html>" });
    await put({ path: `${file(root)}.json`, text: "{nope" });

    const result = await probe({ root, source: "uspto", path });

    assert.equal(result.record, null);
    assert.equal(result.recordError, "invalid JSON");
  });

  test("a record for another path is a record error", async () => {
    const root = await tempDir();
    const bytes = await zipBytes({ entries: [{ name: "a.txt", data: "hello" }] });

    await mkdir(join(file(root), ".."), { recursive: true });
    await writeFile(file(root), bytes);
    await writeRecord({
      path: `${file(root)}.json`,
      record: { ...record(), path: "PTGRXML/2024/ipg240109.zip" },
    });

    assert.deepEqual(await probe({ root, source: "uspto", path }), {
      present: true,
      size: bytes.length,
      record: null,
      recordError: "record is for PTGRXML/2024/ipg240109.zip",
      structure: { ok: true },
    });
  });

  test("a directory at the store path stops", async () => {
    const root = await tempDir();
    await put({ path: join(file(root), "x"), text: "" });

    await assert.rejects(probe({ root, source: "uspto", path }), {
      name: "StopError",
      message: `${file(root)}: not a regular file; move it aside, then run again`,
    });
  });

  test("a store path that can't be read stops, rather than counting as missing", async () => {
    const root = await tempDir();
    await put({ path: join(root, "uspto", "ptgrxml"), text: "a file where a directory goes" });

    await assert.rejects(probe({ root, source: "uspto", path }), {
      name: "StopError",
      message: `${file(root)}: can't read it (ENOTDIR); stopped the run`,
    });
  });

  test("unreadable record", async (t) => {
    const root = await tempDir();
    const recordFile = `${file(root)}.json`;

    await put({ path: file(root), text: "<html>" });
    await put({ path: recordFile, text: "{}" });
    await chmod(recordFile, 0o000);
    t.after(() => chmod(recordFile, 0o600));

    const result = await probe({ root, source: "uspto", path });

    assert.equal(result.record, null);
    assert.equal(
      result.recordError,
      process.getuid?.() === 0 ? 'missing "v"' : "unreadable: EACCES",
    );
  });
});

describe("names", () => {
  const DIR = "uspto/ptgrxml/2024";

  test("lists a folder's files and records", async () => {
    const root = await tempDir();
    await put({ path: join(root, DIR, "ipg240102_r1.zip"), text: "" });
    await put({ path: join(root, DIR, "ipg240102_r1.zip.json"), text: "" });
    await put({ path: join(root, "uspto/ptgrxml/2023/ipg230103.zip"), text: "" });

    const names = await create({ location: root }).names?.(DIR);

    assert.deepEqual(names?.toSorted(), ["ipg240102_r1.zip", "ipg240102_r1.zip.json"]);
  });

  test("a missing folder has none", async () => {
    const root = await tempDir();

    assert.deepEqual(await create({ location: root }).names?.(DIR), []);
  });

  test("a path that can't be read stops", async () => {
    const root = await tempDir();
    await put({ path: join(root, "uspto", "ptgrxml"), text: "a file where a directory goes" });

    await assert.rejects(async () => create({ location: root }).names?.(DIR), {
      name: "StopError",
      message: `${join(root, DIR)}: can't read it (ENOTDIR); stopped the run`,
    });
  });
});

describe("hashFile", () => {
  const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  test("hashes the whole file as lowercase hex sha256", async () => {
    const path = join(await tempDir(), "a.txt");
    await writeFile(path, "hello");

    assert.equal(await hashFile({ path }), HELLO_SHA);
    assert.equal(await hashFile({ path, stallMs: 1000 }), HELLO_SHA);
  });

  test("a read that never produces data rejects as a stall", async () => {
    const started = performance.now();

    await assert.rejects(hashFile({ path: "unused", stallMs: 50, openStream: stuckStream }), {
      name: "StallError",
      message: "hashing stalled, with no data read for 0.05s",
    });
    assert.ok(performance.now() - started < 1000);
  });

  test("an abort ends a read that never produces data", async () => {
    const controller = new AbortController();

    const hash = hashFile({ path: "unused", signal: controller.signal, openStream: stuckStream });
    setTimeout(() => controller.abort(), 20);

    await assert.rejects(hash, { name: "AbortError" });
  });
});
