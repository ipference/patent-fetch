import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { indexZips } from "../lib/actions/index-zips.mjs";
import { formatIndex, parseIndex } from "../lib/patent-index/format.mjs";
import { readZip } from "../lib/patent-index/read-zip.mjs";
import { writeRecord } from "../lib/store/record.mjs";
import { openStore } from "../lib/store/registry.mjs";
import { fakeS3, fakeSignals, put, tempDir } from "./helpers.mjs";
import { apsDoc, ipaDoc, ipgDoc, patentZip, sequenceDoc } from "./patent-zips.mjs";
import { zipBytes } from "./zips.mjs";

/** @typedef {import("../lib/actions/index-zips.mjs").IndexResult} IndexResult */
/** @typedef {import("../lib/store/store.mjs").Store} Store */

const s3 = await fakeS3();
after(() => s3.close());

const ENV = {
  PATENT_FETCH_S3_ENDPOINT: s3.endpoint,
  PATENT_FETCH_S3_ACCESS_KEY_ID: s3.accessKeyId,
  PATENT_FETCH_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
};

let buckets = 0;
const newBucket = () => `index-bucket-${(buckets += 1)}`;

const INDEX = "uspto/index.jsonl.gz";
const JAN_2 = "uspto/ptgrxml/2024/ipg240102.zip";
const JAN_9 = "uspto/ptgrxml/2024/ipg240109.zip";
const JAN_16 = "uspto/ptgrxml/2024/ipg240116.zip";

/** Each test zip's documents, by listing path. */
const DOCS = {
  "PTGRAPS/1976/pftaps19760106_wk01.zip": [apsDoc("039302717")],
  "PTGRXML/2024/ipg240102.zip": ["11856757", "11856758", "D1010000"].map(ipgDoc),
  "PTGRXML/2024/ipg240109.zip": ["11864473", "11864474"].map(ipgDoc),
  "PTGRXML/2024/ipg240116.zip": ["11871686"].map(ipgDoc),
  "PTGRXML/2026/ipg261215_r1.zip": ["12700001"].map(ipgDoc),
  "APPXML/2024/ipa240104.zip": ["20240000001"].map(ipaDoc),
};
/** @typedef {keyof typeof DOCS} Path */

/** @type {Path[]} */
const TWO = ["PTGRXML/2024/ipg240102.zip", "PTGRXML/2024/ipg240109.zip"];
/** @type {Path[]} */
const THREE = [...TWO, "PTGRXML/2024/ipg240116.zip"];

/** @param {string} path */
const fileOf = (path) => path.split("/").at(-1) ?? "";

/** @param {string} name a staged copy's, whose id is different in every run */
const withoutId = (name) => name.replace(/\.[0-9a-f]{8}(?=\.index\.part$)/, ".ID");

/** @param {{ path: string, bytes: Buffer }} opts */
const recordOf = ({ path, bytes }) => ({
  v: /** @type {const} */ (1),
  path,
  filesize: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  lastmodified: "2024-01-02 00:15:04",
  verifiedat: "2024-01-02T10:00:00.000Z",
  arrived: /** @type {const} */ ("api"),
});

/**
 * Put a zip and its record on disk.
 *
 * @param {{ root: string, path: string, bytes: Buffer, record?: import("../lib/store/record.mjs").FileRecord | null }} opts
 */
const onDisk = async ({ root, path, bytes, record = recordOf({ path, bytes }) }) => {
  const file = join(root, "uspto", path.toLowerCase());
  await put({ path: file, text: "" });
  await writeFile(file, bytes);
  if (record) {
    await writeRecord({ path: `${file}.json`, record });
  }
};

/** @param {{ bucket: string, path: string, bytes: Buffer, record?: object }} opts */
const inBucket = ({ bucket, path, bytes, record = recordOf({ path, bytes }) }) => {
  const meta = Object.fromEntries(Object.entries(record).map(([k, v]) => [k, String(v)]));
  s3.objects.set(`${bucket}/uspto/${path.toLowerCase()}`, { body: bytes, meta });
};

/** @param {Path} path */
const zipOf = (path) => patentZip({ file: fileOf(path), docs: DOCS[path] });

/**
 * @param {Path[]} paths
 * @returns {Promise<string>} a new disk store holding them
 */
const diskWith = async (paths) => {
  const root = await tempDir();
  for (const path of paths) {
    await onDisk({ root, path, bytes: await zipOf(path) });
  }

  return root;
};

/**
 * @param {Path[]} paths
 * @returns {Promise<string>} a new bucket holding them
 */
const bucketWith = async (paths) => {
  const bucket = newBucket();
  for (const path of paths) {
    inBucket({ bucket, path, bytes: await zipOf(path) });
  }

  return bucket;
};

/**
 * Run `index`, recording its output, the zips it read, and any error.
 *
 * @param {Partial<Parameters<typeof indexZips>[0]>} opts
 */
const run = async (opts) => {
  /** @type {IndexResult[]} */
  const results = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const reads = [];
  /** @type {string[]} */
  const summaries = [];
  const read = opts.read ?? readZip;
  /** @type {{ complete: boolean } | null} */
  let ended = null;
  /** @type {Error | null} */
  let error = null;
  try {
    ended = await indexZips({
      today: "2026-12-30",
      env: ENV,
      sleep: async () => {},
      splitter: "0.0.5",
      ...opts,
      onResult: (result) => results.push(result),
      warn: (message) => warnings.push(message),
      summary: (counts) => summaries.push(counts),
      read: (o) => {
        reads.push(withoutId(fileOf(o.path)));

        return read(o);
      },
    });
  } catch (err) {
    error = /** @type {Error} */ (err);
  }

  return {
    complete: ended?.complete ?? null,
    error,
    warnings,
    reads,
    summary: summaries.join(" / "),
    results,
    states: results.map((r) => [fileOf(r.zip), r.state]),
  };
};

/**
 * @param {Buffer} bytes
 * @returns {Promise<import("../lib/patent-index/format.mjs").Entry[]>}
 */
const entriesIn = async (bytes) => [
  ...(await parseIndex({ bytes, source: "uspto", where: "index" })).values(),
];

/** @param {string} root */
const diskIndex = async (root) => entriesIn(await readFile(join(root, INDEX)));

/** @param {string} bucket */
const bucketIndex = async (bucket) =>
  entriesIn(s3.objects.get(`${bucket}/${INDEX}`)?.body ?? Buffer.alloc(0));

/** @param {{ zip: string }[]} entries */
const zipsOf = (entries) => entries.map((e) => fileOf(e.zip));

/** @param {string} path */
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * @param {string} bucket
 * @param {string} method
 */
const requested = (bucket, method) =>
  s3.requests
    .filter((r) => r.method === method && r.key.startsWith(`${bucket}/`))
    .map((r) => fileOf(r.key));

/**
 * Rewrite a disk store's index with every entry changed.
 *
 * @param {{ root: string, change: (entry: import("../lib/patent-index/format.mjs").Entry) => object }} opts
 */
const rewrite = async ({ root, change }) => {
  const entries = (await diskIndex(root)).map((entry) => ({ ...entry, ...change(entry) }));
  await writeFile(join(root, INDEX), await formatIndex({ source: "uspto", entries }));
};

describe("index: one store", () => {
  test("a first build reads every zip", async () => {
    const root = await diskWith(TWO);

    const r = await run({ storeDir: root });

    assert.equal(r.error, null);
    assert.equal(r.complete, true);
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: root, state: "indexed", docs: 3 },
      { zip: JAN_9, store: root, state: "indexed", docs: 2 },
    ]);
    assert.equal(r.summary, "2 indexed");
    const [first, second] = await diskIndex(root);
    assert.deepEqual(first, {
      zip: JAN_2,
      sha256: recordOf({
        path: "PTGRXML/2024/ipg240102.zip",
        bytes: await zipOf("PTGRXML/2024/ipg240102.zip"),
      }).sha256,
      splitter: "0.0.5",
      docs: 3,
      runs: { "": [[11856757, 11856758]], D: [1010000] },
    });
    assert.deepEqual(second?.runs, { "": [[11864473, 11864474]] });
    assert.equal(await exists(join(root, ".staging")), false);
  });

  test("grants come before applications, each oldest first", async () => {
    const root = await diskWith([
      "APPXML/2024/ipa240104.zip",
      "PTGRXML/2024/ipg240109.zip",
      "PTGRXML/2024/ipg240102.zip",
      "PTGRAPS/1976/pftaps19760106_wk01.zip",
    ]);

    const { reads } = await run({ storeDir: root });

    assert.deepEqual(reads, [
      "pftaps19760106_wk01.zip",
      "ipg240102.zip",
      "ipg240109.zip",
      "ipa240104.zip",
    ]);
  });

  test("catching up reads only the new zip", async () => {
    const root = await diskWith(["PTGRXML/2024/ipg240102.zip"]);
    await run({ storeDir: root });
    const [before] = await diskIndex(root);
    const path = "PTGRXML/2024/ipg240109.zip";
    await onDisk({ root, path, bytes: await zipOf(path) });

    const r = await run({ storeDir: root });

    assert.deepEqual(r.reads, ["ipg240109.zip"]);
    assert.equal(r.summary, "1 indexed, 1 already indexed");
    const after = await diskIndex(root);
    assert.deepEqual(after[0], before);
    assert.deepEqual(zipsOf(after), ["ipg240102.zip", "ipg240109.zip"]);
  });

  test("nothing new opens no zip and writes nothing", async () => {
    const root = await diskWith(TWO);
    await run({ storeDir: root });
    let writes = 0;

    const r = await run({
      storeDir: root,
      open: async (opts) => {
        const store = await openStore(opts);

        return {
          ...store,
          writeIndex: async () => {
            writes += 1;
          },
        };
      },
    });

    assert.equal(r.complete, true);
    assert.deepEqual([r.reads, r.results, writes], [[], [], 0]);
    assert.equal(r.summary, "2 already indexed");
  });

  test("a revision the catalog lacks is indexed", async () => {
    const root = await diskWith(["PTGRXML/2026/ipg261215_r1.zip"]);

    assert.deepEqual((await run({ storeDir: root })).states, [["ipg261215_r1.zip", "indexed"]]);
  });

  test("other files are ignored", async () => {
    const root = await diskWith(["PTGRXML/2024/ipg240102.zip"]);
    await put({ path: join(root, "uspto/ptgrxml/2024/notes.txt"), text: "notes" });
    await put({ path: join(root, "uspto/ptgrxml/ipg240109.zip"), text: "not in a year folder" });

    const r = await run({ storeDir: root });

    assert.deepEqual(r.states, [["ipg240102.zip", "indexed"]]);
    assert.equal(r.complete, true);
  });

  test("an empty store gets no index", async () => {
    const root = await tempDir();

    const r = await run({ storeDir: root });

    assert.equal(r.complete, true);
    assert.equal(r.summary, "0 zips");
    assert.deepEqual(await readdir(root), []);
  });

  test("a removed zip's entry goes, with a notice", async () => {
    const root = await diskWith(TWO);
    await run({ storeDir: root });
    await rm(join(root, JAN_2));

    const r = await run({ storeDir: root });

    assert.equal(r.complete, true);
    assert.deepEqual(r.warnings, [`${JAN_2}: no longer in ${root}; removed it from the index`]);
    assert.deepEqual(zipsOf(await diskIndex(root)), ["ipg240109.zip"]);
  });

  test("saves after 50 zips", async () => {
    const root = await tempDir();
    const weeks = Array.from({ length: 51 }, (_, i) =>
      new Date(Date.UTC(2010, 0, 5 + 7 * i)).toISOString().slice(0, 10),
    );
    for (const [i, date] of weeks.entries()) {
      const file = `ipg${date.slice(2).replaceAll("-", "")}.zip`;
      const bytes = await patentZip({ file, docs: [ipgDoc(String(7640598 + i))] });
      await onDisk({ root, path: `PTGRXML/${date.slice(0, 4)}/${file}`, bytes });
    }
    /** @type {number[]} */
    const saved = [];

    const r = await run({
      storeDir: root,
      open: async (opts) => {
        const store = await openStore(opts);

        return {
          ...store,
          writeIndex: async (o) => {
            saved.push((await entriesIn(o.bytes)).length);
            await store.writeIndex(o);
          },
        };
      },
    });

    assert.equal(r.summary, "51 indexed");
    assert.deepEqual(saved, [50, 51]);
  });
});

describe("index: a zip with no patent documents", () => {
  const path = "PTGRXML/2024/ipg240102.zip";
  const warning = (/** @type {string} */ root) =>
    `uspto/ptgrxml/2024/ipg240102.zip: holds no patent documents, which no weekly file should; indexed it anyway, so check the copy in ${root}`;

  test("it's indexed, with one warning however many stores hold it", async () => {
    const root = await tempDir();
    const bucket = newBucket();
    const bytes = await patentZip({ file: fileOf(path), docs: [] });
    await onDisk({ root, path, bytes });
    inBucket({ bucket, path, bytes });

    const r = await run({ stores: [root, `s3://${bucket}`] });

    assert.equal(r.error, null);
    assert.equal(r.complete, true);
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: root, state: "indexed", docs: 0 },
      { zip: JAN_2, store: `s3://${bucket}`, state: "indexed", docs: 0 },
    ]);
    assert.deepEqual(r.warnings, [warning(root)]);
    assert.deepEqual((await diskIndex(root))[0]?.runs, {});
  });

  test("a zip of only sequence listings counts as having none", async () => {
    const root = await tempDir();
    const bytes = await patentZip({ file: fileOf(path), docs: [sequenceDoc("11856757")] });
    await onDisk({ root, path, bytes });

    const r = await run({ storeDir: root });

    assert.deepEqual(r.states, [["ipg240102.zip", "indexed"]]);
    assert.deepEqual(r.warnings, [warning(root)]);
  });
});

describe("index: zips that can't be indexed", () => {
  const path = "PTGRXML/2024/ipg240102.zip";

  test("a damaged zip is reported and the rest go on", async () => {
    const root = await diskWith(["PTGRXML/2024/ipg240109.zip"]);
    const bytes = (await zipOf(path)).subarray(0, 200);
    await onDisk({ root, path, bytes });

    const r = await run({ storeDir: root });

    assert.equal(r.complete, false);
    assert.deepEqual(r.states, [
      ["ipg240102.zip", "failed"],
      ["ipg240109.zip", "indexed"],
    ]);
    assert.match(r.results[0]?.detail ?? "", /^bad \(zip\): /);
    assert.equal(r.summary, "1 indexed, 1 failed");
    assert.deepEqual(zipsOf(await diskIndex(root)), ["ipg240109.zip"]);
  });

  test("a disk copy that reads fine but doesn't match its record fails", async () => {
    const [good, bad] = await Promise.all(
      ["11856757", "11856767"].map((number) =>
        zipBytes({ entries: [{ name: "ipg240102.xml", data: ipgDoc(number) }] }),
      ),
    );
    assert.ok(good && bad);
    const record = recordOf({ path, bytes: good });
    const root = await tempDir();
    await onDisk({ root, path, bytes: bad, record });

    const r = await run({ storeDir: root });

    assert.equal(r.complete, false);
    assert.equal(
      r.results[0]?.detail,
      `sha256 ${recordOf({ path, bytes: bad }).sha256}, record says ${record.sha256}`,
    );
    assert.deepEqual(r.reads, []);
    assert.equal(await exists(join(root, INDEX)), false);
  });

  test("an unreadable number leaves the whole zip out, and the next run tries it again", async () => {
    const root = await tempDir();
    const docs = ["11856757", "11856758", ""].map(ipgDoc);
    await onDisk({ root, path, bytes: await patentZip({ file: fileOf(path), docs }) });

    const r = await run({ storeDir: root });

    assert.equal(r.complete, false);
    assert.match(r.results[0]?.detail ?? "", /document 2 at offset \d+ has no id/);
    assert.equal(await exists(join(root, INDEX)), false);
    assert.deepEqual((await run({ storeDir: root })).reads, ["ipg240102.zip"]);
  });

  test(
    "a zip that can't be opened is reported and the rest go on",
    { skip: process.getuid?.() === 0 },
    async () => {
      const root = await diskWith(TWO);
      await chmod(join(root, JAN_2), 0);

      const r = await run({ storeDir: root });

      assert.equal(r.error, null);
      assert.equal(r.complete, false);
      assert.deepEqual(r.results, [
        { zip: JAN_2, store: root, state: "failed", detail: "can't read it (EACCES)" },
        { zip: JAN_9, store: root, state: "indexed", docs: 2 },
      ]);
    },
  );

  test("so is one that isn't a file", async () => {
    const root = await diskWith(["PTGRXML/2024/ipg240109.zip"]);
    await mkdir(join(root, JAN_2));

    const r = await run({ storeDir: root });

    assert.equal(r.error, null);
    assert.deepEqual(r.states, [
      ["ipg240102.zip", "failed"],
      ["ipg240109.zip", "indexed"],
    ]);
    assert.match(r.results[0]?.detail ?? "", /not a regular file; move it aside, then run again$/);
  });

  test("a zip with no record, or a bad one, says to run download", async () => {
    const root = await tempDir();
    const bytes = await zipOf(path);
    await onDisk({ root, path, bytes, record: null });

    assert.deepEqual((await run({ storeDir: root })).results, [
      {
        zip: JAN_2,
        store: root,
        state: "failed",
        detail:
          "no valid record (none beside it); run `patent-fetch download` to check and record it",
      },
    ]);

    await writeFile(join(root, `${JAN_2}.json`), "{");
    assert.equal(
      (await run({ storeDir: root })).results[0]?.detail,
      "no valid record (invalid JSON); run `patent-fetch download` to check and record it",
    );
  });
});

describe("index: a damaged copy in one of several stores", () => {
  const path = "PTGRXML/2024/ipg240102.zip";

  /** @returns {Promise<{ good: Buffer, bad: Buffer }>} the same size, and `bad` can't be inflated */
  const copies = async () => {
    const good = await zipOf(path);
    const bad = Buffer.from(good);
    bad.fill(0xff, 60, 90);

    return { good, bad };
  };

  test("the other store's copy is read, with a warning", async () => {
    const { good, bad } = await copies();
    const root = await tempDir();
    const bucket = newBucket();
    await onDisk({ root, path, bytes: bad, record: recordOf({ path, bytes: good }) });
    inBucket({ bucket, path, bytes: good });

    const r = await run({ stores: [root, `s3://${bucket}`] });

    assert.equal(r.error, null);
    assert.equal(r.complete, true);
    assert.deepEqual(r.reads, ["ipg240102.zip.ID.index.part"]);
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: root, state: "indexed", docs: 3 },
      { zip: JAN_2, store: `s3://${bucket}`, state: "indexed", docs: 3 },
    ]);
    assert.deepEqual(r.warnings, [
      `${JAN_2}: the copy in ${root} can't be read (sha256 ${recordOf({ path, bytes: bad }).sha256}, record says ${recordOf({ path, bytes: good }).sha256}); read the one in s3://${bucket} instead`,
    ]);
  });

  test("so is it when the damage shows before the zip is read", async () => {
    const { good } = await copies();
    const root = await tempDir();
    const bucket = newBucket();
    const record = recordOf({ path, bytes: good });
    await onDisk({ root, path, bytes: good.subarray(0, 200), record });
    inBucket({ bucket, path, bytes: good });
    const stores = [root, `s3://${bucket}`];
    const damage = `the copy in ${root} can't be read (bad (size): 200 bytes, record says ${good.length})`;

    const r = await run({ stores });

    assert.equal(r.complete, true);
    assert.deepEqual(r.reads, ["ipg240102.zip.ID.index.part"]);
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: root, state: "indexed", docs: 3 },
      { zip: JAN_2, store: `s3://${bucket}`, state: "indexed", docs: 3 },
    ]);
    assert.deepEqual(r.warnings, [`${JAN_2}: ${damage}; read the one in s3://${bucket} instead`]);

    const redone = await run({ stores, redo: true });

    assert.deepEqual(redone.results, []);
    assert.deepEqual(redone.warnings, [`${JAN_2}: ${damage}; kept its entry`]);

    await rm(join(root, INDEX));
    const copied = await run({ stores });

    assert.deepEqual(copied.results, [{ zip: JAN_2, store: root, state: "copied", docs: 3 }]);
    assert.deepEqual(copied.warnings, [
      `${JAN_2}: ${damage}; copied the entry from s3://${bucket}'s index`,
    ]);
  });

  test("a good copy later in the order works for a bucket too", async () => {
    const { good, bad } = await copies();
    const root = await tempDir();
    const bucket = newBucket();
    await onDisk({ root, path, bytes: good });
    inBucket({ bucket, path, bytes: bad, record: recordOf({ path, bytes: good }) });

    const r = await run({ stores: [`s3://${bucket}`, root] });

    assert.equal(r.complete, true);
    assert.deepEqual(r.reads, ["ipg240102.zip"]);
    assert.equal(r.warnings.length, 1);
  });

  test("with no good copy it fails for both, naming both", async () => {
    const { good, bad } = await copies();
    const root = await tempDir();
    const bucket = newBucket();
    const record = recordOf({ path, bytes: good });
    await onDisk({ root, path, bytes: bad, record });
    inBucket({ bucket, path, bytes: bad, record });

    const r = await run({ stores: [root, `s3://${bucket}`] });

    assert.equal(r.complete, false);
    const mismatch = `sha256 ${recordOf({ path, bytes: bad }).sha256}, record says ${record.sha256}`;
    const detail = `${root}: ${mismatch}; s3://${bucket}: copied ${mismatch}`;
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: root, state: "failed", detail },
      { zip: JAN_2, store: `s3://${bucket}`, state: "failed", detail },
    ]);
    assert.deepEqual(r.reads, []);
    assert.deepEqual(r.warnings, []);
  });
});

describe("index: several stores", () => {
  const path = "PTGRXML/2024/ipg240102.zip";

  test("a zip on disk is read once and not pulled", async () => {
    const root = await diskWith([path]);
    const bucket = await bucketWith([path]);

    const r = await run({ stores: [root, `s3://${bucket}`] });

    assert.deepEqual(r.reads, ["ipg240102.zip"]);
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: root, state: "indexed", docs: 3 },
      { zip: JAN_2, store: `s3://${bucket}`, state: "indexed", docs: 3 },
    ]);
    assert.deepEqual(
      requested(bucket, "GET").filter((f) => f.endsWith(".zip")),
      [],
    );
    assert.deepEqual(await bucketIndex(bucket), await diskIndex(root));
  });

  test("an entry in another store's index is copied", async () => {
    const root = await diskWith([path]);
    const bucket = await bucketWith([path]);
    await run({ storeDir: root });

    const r = await run({ stores: [`s3://${bucket}`, root] });

    assert.equal(r.complete, true);
    assert.deepEqual(r.reads, []);
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: `s3://${bucket}`, state: "copied", docs: 3 },
    ]);
    assert.equal(r.summary, "1 copied, 1 already indexed");
    assert.deepEqual(await bucketIndex(bucket), await diskIndex(root));
  });

  test("another store's entry from an old splitter isn't copied, but its zip is read", async () => {
    const root = await diskWith([path]);
    const bucket = await bucketWith([path]);
    await run({ storeDir: root, splitter: "0.0.4" });

    const r = await run({ stores: [root, `s3://${bucket}`] });

    assert.deepEqual(r.states, [["ipg240102.zip", "indexed"]]);
    assert.deepEqual(
      requested(bucket, "GET").filter((f) => f.endsWith(".zip")),
      [],
    );
    assert.equal((await bucketIndex(bucket))[0]?.splitter, "0.0.5");
    assert.equal((await diskIndex(root))[0]?.splitter, "0.0.4");
  });

  test("different bytes are read separately", async () => {
    const root = await diskWith([path]);
    const bucket = newBucket();
    inBucket({
      bucket,
      path,
      bytes: await patentZip({ file: fileOf(path), docs: [ipgDoc("11856757")] }),
    });

    const r = await run({ stores: [root, `s3://${bucket}`] });

    assert.deepEqual(r.reads, ["ipg240102.zip", "ipg240102.zip.ID.index.part"]);
    assert.equal((await diskIndex(root))[0]?.docs, 3);
    assert.equal((await bucketIndex(bucket))[0]?.docs, 1);
  });
});

describe("index: pulling from a bucket", () => {
  test("each zip is pulled, read, and deleted before the next", async () => {
    const bucket = await bucketWith(TWO);
    const stagingDir = join(await tempDir(), "tmp");
    /** @type {string[][]} */
    const staged = [];

    const r = await run({
      stores: [`s3://${bucket}`],
      stagingDir,
      read: async (opts) => {
        staged.push((await readdir(stagingDir)).map(withoutId));

        return readZip(opts);
      },
    });

    assert.equal(r.complete, true);
    assert.deepEqual(staged, [["ipg240102.zip.ID.index.part"], ["ipg240109.zip.ID.index.part"]]);
    assert.deepEqual(await readdir(stagingDir), []);
    assert.deepEqual(zipsOf(await bucketIndex(bucket)), ["ipg240102.zip", "ipg240109.zip"]);
  });

  test("a copy that doesn't match its record fails, and staging ends empty", async () => {
    const bucket = newBucket();
    const path = "PTGRXML/2024/ipg240102.zip";
    const bytes = await zipOf(path);
    const record = { ...recordOf({ path, bytes }), sha256: "0".repeat(64) };
    inBucket({ bucket, path, bytes, record });
    const stagingDir = await tempDir();

    const r = await run({ stores: [`s3://${bucket}`], stagingDir });

    assert.equal(r.complete, false);
    assert.equal(
      r.results[0]?.detail,
      `copied sha256 ${recordOf({ path, bytes }).sha256}, record says ${"0".repeat(64)}`,
    );
    assert.deepEqual(r.reads, []);
    assert.deepEqual(await readdir(stagingDir), []);
    assert.equal(s3.objects.has(`${bucket}/${INDEX}`), false);
  });

  test("a killed run's leftover is deleted once it's a day old", async () => {
    const bucket = await bucketWith(["PTGRXML/2024/ipg240102.zip"]);
    const stagingDir = await tempDir();
    const old = join(stagingDir, "ipg240109.zip.00000001.index.part");
    const recent = "ipg240109.zip.00000002.index.part";
    const downloads = join(stagingDir, "ipg240109.zip.part");
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const path of [old, downloads]) {
      await writeFile(path, "half");
      await utimes(path, dayAgo, dayAgo);
    }
    await writeFile(join(stagingDir, recent), "half");

    const r = await run({ stores: [`s3://${bucket}`], stagingDir });

    assert.equal(r.complete, true);
    assert.deepEqual((await readdir(stagingDir)).toSorted(), [recent, "ipg240109.zip.part"]);
  });

  test("two runs can share a staging directory", async () => {
    const bucket = await bucketWith(TWO);
    const stagingDir = await tempDir();
    const go = () => run({ stores: [`s3://${bucket}`], stagingDir });

    const runs = await Promise.all([go(), go()]);

    assert.deepEqual(
      runs.map((r) => [r.error, r.complete]),
      [
        [null, true],
        [null, true],
      ],
    );
    assert.deepEqual(zipsOf(await bucketIndex(bucket)), ["ipg240102.zip", "ipg240109.zip"]);
    assert.deepEqual(await readdir(stagingDir), []);
  });

  test("a staging directory that can't be made stops the run, naming it", async () => {
    const bucket = await bucketWith(TWO);
    const stagingDir = join(await tempDir(), "file");
    await writeFile(stagingDir, "");

    const r = await run({ stores: [`s3://${bucket}`], stagingDir });

    assert.equal(r.error?.name, "StopError");
    assert.equal(r.error?.message, `staging ${stagingDir}: can't use it (EEXIST); stopped the run`);
    assert.deepEqual(r.results, []);
  });

  test("so does one that can't be written", { skip: process.getuid?.() === 0 }, async () => {
    const bucket = await bucketWith(TWO);
    const stagingDir = await tempDir();
    await chmod(stagingDir, 0o500);

    const r = await run({ stores: [`s3://${bucket}`], stagingDir });

    assert.equal(r.error?.name, "StopError");
    assert.equal(r.error?.message, `staging ${stagingDir}: can't use it (EACCES); stopped the run`);
    assert.deepEqual(r.results, []);
  });

  test("a staging disk with no room fails the zip, with no pull", async () => {
    const bucket = await bucketWith(["PTGRXML/2024/ipg240102.zip"]);

    const r = await run({
      stores: [`s3://${bucket}`],
      stagingDir: await tempDir(),
      statfs: async () => ({ bavail: 5, bsize: 1 }),
    });

    assert.match(r.results[0]?.detail ?? "", /^staging .* has 5 bytes free, needs \d+$/);
    assert.deepEqual(
      requested(bucket, "GET").filter((f) => f.endsWith(".zip")),
      [],
    );
  });

  test("no staging directory is a usage error, before any request", async () => {
    const bucket = newBucket();
    const before = s3.requests.length;

    const { error } = await run({ stores: [`s3://${bucket}`] });

    assert.equal(error?.name, "UsageError");
    assert.match(error?.message ?? "", /^--staging-dir: required with no disk store/);
    assert.equal(s3.requests.length, before);
  });
});

describe("index: runs at the same time", () => {
  /**
   * An `open` whose bucket store runs `before` ahead of each index write.
   *
   * @param {(store: Store) => Promise<void>} before
   * @returns {typeof openStore}
   */
  const racing = (before) => async (opts) => {
    const store = await openStore(opts);

    return {
      ...store,
      writeIndex: async (o) => {
        await before(store);
        await store.writeIndex(o);
      },
    };
  };

  /** @param {{ zip: string, docs?: number }} opts */
  const other = ({ zip, docs = 1 }) => ({
    zip,
    sha256: "b".repeat(64),
    splitter: "0.0.5",
    docs,
    runs: { "": [docs] },
  });

  test("another run's entry is kept", async () => {
    const bucket = await bucketWith(["PTGRXML/2024/ipg240102.zip"]);
    let raced = false;

    const r = await run({
      stores: [`s3://${bucket}`],
      stagingDir: await tempDir(),
      open: racing(async (store) => {
        if (!raced) {
          raced = true;
          const bytes = await formatIndex({ source: "uspto", entries: [other({ zip: JAN_9 })] });
          await store.writeIndex({ source: "uspto", bytes, version: null });
        }
      }),
    });

    assert.equal(r.complete, true);
    assert.deepEqual(zipsOf(await bucketIndex(bucket)), ["ipg240102.zip", "ipg240109.zip"]);
    assert.deepEqual(r.reads, ["ipg240102.zip.ID.index.part"]);
  });

  test("a write whose answer was lost isn't written twice", async () => {
    const bucket = await bucketWith(["PTGRXML/2024/ipg240102.zip"]);
    s3.lose(`${bucket}/${INDEX}`);

    const r = await run({ stores: [`s3://${bucket}`], stagingDir: await tempDir() });

    assert.equal(r.complete, true);
    assert.deepEqual(zipsOf(await bucketIndex(bucket)), ["ipg240102.zip"]);
    // The lost one, and its retry, which is refused. The next read finds the entry already there.
    assert.deepEqual(requested(bucket, "PUT"), ["index.jsonl.gz", "index.jsonl.gz"]);
  });

  test("three conflicts stop the run", async () => {
    const bucket = await bucketWith(["PTGRXML/2024/ipg240102.zip"]);
    let docs = 0;

    const r = await run({
      stores: [`s3://${bucket}`],
      stagingDir: await tempDir(),
      open: racing(async (store) => {
        docs += 1;
        const entries = [other({ zip: JAN_9, docs })];
        const bytes = await formatIndex({ source: "uspto", entries });
        const version = (await store.readIndex({ source: "uspto" }))?.version ?? null;
        await store.writeIndex({ source: "uspto", bytes, version });
      }),
    });

    assert.equal(docs, 3);
    assert.equal(r.error?.name, "StopError");
    assert.equal(
      r.error?.message,
      `s3://${bucket}/${INDEX}: another run changed it during each of 3 tries to save; stopped the run; run again when no other run is using it`,
    );
    assert.deepEqual(zipsOf(await bucketIndex(bucket)), ["ipg240109.zip"]);
  });
});

describe("index: --check", () => {
  test("reports each zip not indexed, and writes nothing", async () => {
    const root = await diskWith(TWO);

    const r = await run({ storeDir: root, check: true });

    assert.equal(r.complete, false);
    assert.deepEqual(r.results, [
      { zip: JAN_2, store: root, state: "unindexed" },
      { zip: JAN_9, store: root, state: "unindexed" },
    ]);
    assert.equal(r.summary, "2 unindexed");
    assert.deepEqual(r.reads, []);
    assert.equal(await exists(join(root, INDEX)), false);
  });

  test("an index that lists every zip is complete", async () => {
    const root = await diskWith(TWO);
    await run({ storeDir: root });

    const r = await run({ storeDir: root, check: true });

    assert.equal(r.complete, true);
    assert.deepEqual(r.results, []);
  });

  test("leaves a removed zip's entry alone", async () => {
    const root = await diskWith(TWO);
    await run({ storeDir: root });
    await rm(join(root, JAN_2));

    assert.equal((await run({ storeDir: root, check: true })).complete, true);
    assert.deepEqual(zipsOf(await diskIndex(root)), ["ipg240102.zip", "ipg240109.zip"]);
  });

  test("a bucket needs no staging directory", async () => {
    const bucket = await bucketWith(["PTGRXML/2024/ipg240102.zip"]);

    const r = await run({ stores: [`s3://${bucket}`], check: true });

    assert.deepEqual(r.states, [["ipg240102.zip", "unindexed"]]);
    assert.deepEqual(requested(bucket, "PUT"), []);
  });

  test("with --redo is a usage error", async () => {
    const { error } = await run({ storeDir: await tempDir(), check: true, redo: true });

    assert.equal(error?.name, "UsageError");
    assert.equal(error?.message, "--check: can't be used with --redo");
  });
});

describe("index: --redo", () => {
  test("without it, entries from another splitter are kept and counted", async () => {
    const root = await diskWith(TWO);
    await run({ storeDir: root });

    const r = await run({ storeDir: root, splitter: "0.0.6" });

    assert.equal(r.complete, true);
    assert.deepEqual(r.reads, []);
    assert.deepEqual(r.warnings, [
      `${root}: 2 zips were read by a different patent-splitter than this one (0.0.6); pass --redo to read them again`,
    ]);
    assert.deepEqual(
      (await diskIndex(root)).map((e) => e.splitter),
      ["0.0.5", "0.0.5"],
    );
  });

  test("a redo stopped partway goes on with the rest", async () => {
    const root = await diskWith(THREE);
    await run({ storeDir: root });
    const signals = fakeSignals();
    const stopped = await run({
      storeDir: root,
      splitter: "0.0.6",
      redo: true,
      signals,
      read: async (opts) => {
        signals.send("SIGINT");

        return readZip(opts);
      },
    });
    assert.deepEqual(stopped.reads, ["ipg240102.zip"]);
    assert.deepEqual(
      (await diskIndex(root)).map((e) => e.splitter),
      ["0.0.6", "0.0.5", "0.0.5"],
    );

    const r = await run({ storeDir: root, splitter: "0.0.6", redo: true });

    assert.equal(r.complete, true);
    assert.deepEqual(r.reads, ["ipg240109.zip", "ipg240116.zip"]);
    assert.equal(r.summary, "2 indexed, 1 already indexed");
  });

  test("a zip whose record's sha256 changed is read again", async () => {
    const root = await diskWith(TWO);
    await run({ storeDir: root });
    const path = "PTGRXML/2024/ipg240102.zip";
    const bytes = await patentZip({ file: fileOf(path), docs: [ipgDoc("11856757")] });
    await onDisk({ root, path, bytes });

    assert.deepEqual((await run({ storeDir: root })).reads, []);
    const r = await run({ storeDir: root, redo: true });

    assert.deepEqual(r.reads, ["ipg240102.zip"]);
    const [entry] = await diskIndex(root);
    assert.equal(entry?.sha256, recordOf({ path, bytes }).sha256);
    assert.equal(entry?.docs, 1);
  });

  test("an entry stays when its zip can't be read again", async () => {
    const root = await diskWith(["PTGRXML/2024/ipg240102.zip"]);
    await run({ storeDir: root });
    await rewrite({ root, change: () => ({ splitter: "0.0.4" }) });

    const r = await run({
      storeDir: root,
      redo: true,
      read: async () => {
        throw new Error("damaged");
      },
    });

    assert.equal(r.complete, false);
    assert.equal((await diskIndex(root))[0]?.splitter, "0.0.4");
  });
});

describe("index: stopping", () => {
  test("one Ctrl-C finishes the zip, saves, and stops", async () => {
    const root = await diskWith(THREE);
    const signals = fakeSignals();

    const r = await run({
      storeDir: root,
      signals,
      read: async (opts) => {
        if (opts.path.endsWith("ipg240109.zip")) {
          signals.send("SIGINT");
        }

        return readZip(opts);
      },
    });

    assert.equal(r.error?.name, "StopError");
    assert.equal(
      r.error?.message,
      "stopped by SIGINT after finishing ipg240109.zip; run again to continue",
    );
    assert.deepEqual(r.warnings, [
      "finishing ipg240109.zip, then stopping; Ctrl-C again aborts them",
    ]);
    assert.deepEqual(zipsOf(await diskIndex(root)), ["ipg240102.zip", "ipg240109.zip"]);
    assert.deepEqual((await run({ storeDir: root })).reads, ["ipg240116.zip"]);
  });

  test("one Ctrl-C finishes the zip for every store", async () => {
    const root = await diskWith(TWO);
    const bucket = await bucketWith(TWO);
    const signals = fakeSignals();

    await run({
      stores: [root, `s3://${bucket}`],
      signals,
      read: async (opts) => {
        signals.send("SIGINT");

        return readZip(opts);
      },
    });

    assert.deepEqual(zipsOf(await diskIndex(root)), ["ipg240102.zip"]);
    assert.deepEqual(zipsOf(await bucketIndex(bucket)), ["ipg240102.zip"]);
  });

  test("a Ctrl-C during the last zip still stops with exit 2", async () => {
    const root = await diskWith(["PTGRXML/2024/ipg240102.zip"]);
    const signals = fakeSignals();

    const r = await run({
      storeDir: root,
      signals,
      read: async (opts) => {
        signals.send("SIGINT");

        return readZip(opts);
      },
    });

    assert.equal(
      r.error?.message,
      "stopped by SIGINT after finishing ipg240102.zip; no zips left to read",
    );
    assert.deepEqual(zipsOf(await diskIndex(root)), ["ipg240102.zip"]);
  });

  test("SIGTERM stops at once, and deletes the staged copy", async () => {
    const bucket = await bucketWith(["PTGRXML/2024/ipg240102.zip"]);
    const stagingDir = await tempDir();
    const signals = fakeSignals();

    const r = await run({
      stores: [`s3://${bucket}`],
      stagingDir,
      signals,
      read: async ({ signal }) => {
        signals.send("SIGTERM");
        signal?.throwIfAborted();
        throw new Error("not reached");
      },
    });

    assert.equal(r.error?.message, "interrupted by SIGTERM; stopped the run");
    assert.deepEqual(r.results, []);
    assert.deepEqual(await readdir(stagingDir), []);
    assert.equal(s3.objects.has(`${bucket}/${INDEX}`), false);
  });

  test("a bucket that fails partway stops the run, with the disk index saved", async () => {
    const root = await diskWith(THREE);
    const bucket = await bucketWith(THREE);
    s3.fail("HEAD", `${bucket}/${JAN_16}`, 500);
    s3.fail("PUT", `${bucket}/${INDEX}`, 500);

    const r = await run({ stores: [root, `s3://${bucket}`] });

    assert.equal(r.error?.name, "StopError");
    assert.equal(
      r.error?.message,
      `s3://${bucket}/${JAN_16}: HEAD failed with HTTP 500; stopped the run`,
    );
    assert.deepEqual(r.warnings, [
      `s3://${bucket}: couldn't save its index: s3://${bucket}/${INDEX}: PUT failed with HTTP 500; stopped the run`,
    ]);
    assert.deepEqual(zipsOf(await diskIndex(root)), ["ipg240102.zip", "ipg240109.zip"]);
    assert.equal(r.summary, "4 indexed");
  });

  test("a damaged index stops the run and isn't replaced", async () => {
    const root = await diskWith(["PTGRXML/2024/ipg240102.zip"]);
    await writeFile(join(root, INDEX), "not gzip");

    const r = await run({ storeDir: root });

    assert.equal(r.error?.name, "StopError");
    assert.match(r.error?.message ?? "", /delete the file and run `patent-fetch index`/);
    assert.deepEqual(r.reads, []);
    assert.equal(await readFile(join(root, INDEX), "utf8"), "not gzip");
  });
});
