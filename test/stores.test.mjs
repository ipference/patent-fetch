import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { openStores, stagingDirFor, storeLocations } from "../lib/store/stores.mjs";

/**
 * A store with no I/O, for list tests.
 *
 * @param {{ kind: string, location: string, local?: boolean }} opts
 * @returns {import("../lib/store/store.mjs").Store}
 */
const fakeStore = ({ kind, location, local = false }) => ({
  kind,
  location,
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
  ...(local && { local: (/** @type {string} */ rel) => `${location}/${rel}` }),
});

/** @type {typeof import("../lib/store/registry.mjs").openStore} */
const open = async ({ location }) =>
  location.startsWith("s3:")
    ? fakeStore({ kind: "s3", location })
    : fakeStore({ kind: "disk", location, local: true });

describe("storeLocations", () => {
  test("--store flags, in order, win over the environment", () => {
    const env = { PATENT_FETCH_STORES: "./c", PATENT_FETCH_STORE_DIR: "./d" };

    assert.deepEqual(storeLocations({ stores: ["./a", "s3://b/raw"], env }), ["./a", "s3://b/raw"]);
  });

  test("--store-dir is one store and wins over the environment", () => {
    const env = { PATENT_FETCH_STORES: "./c", PATENT_FETCH_STORE_DIR: "./d" };

    assert.deepEqual(storeLocations({ storeDir: "./b", env }), ["./b"]);
  });

  test("PATENT_FETCH_STORES is split on commas and trimmed, and wins over the store dir", () => {
    const env = { PATENT_FETCH_STORES: "./a, s3://bucket/raw", PATENT_FETCH_STORE_DIR: "./d" };

    assert.deepEqual(storeLocations({ env }), ["./a", "s3://bucket/raw"]);
  });

  test("an empty PATENT_FETCH_STORES counts as unset", () => {
    const env = { PATENT_FETCH_STORES: "", PATENT_FETCH_STORE_DIR: "./d" };

    assert.deepEqual(storeLocations({ env }), ["./d"]);
  });

  for (const { name, opts, message } of [
    {
      name: "both flags",
      opts: { stores: ["./a"], storeDir: "./b", env: {} },
      message: "--store: can't be used with --store-dir",
    },
    {
      name: "an empty --store",
      opts: { stores: ["./a", ""], env: {} },
      message: "--store: can't be empty",
    },
    {
      name: "an empty --store-dir",
      opts: { storeDir: "", env: {} },
      message: "--store-dir: can't be empty",
    },
    {
      name: "an empty entry in PATENT_FETCH_STORES",
      opts: { env: { PATENT_FETCH_STORES: "./a,,s3://bucket/raw" } },
      message: "--store: PATENT_FETCH_STORES has an empty entry",
    },
    {
      name: "no store at all",
      opts: { env: {} },
      message:
        "--store: required (or --store-dir, or set PATENT_FETCH_STORES or PATENT_FETCH_STORE_DIR)",
    },
  ]) {
    test(`${name} is a usage error`, () => {
      assert.throws(() => storeLocations(opts), { name: "UsageError", message });
    });
  }
});

describe("openStores", () => {
  test("opens each location in order", async () => {
    const stores = await openStores({ locations: ["./a", "s3://b/raw"], env: {}, open });

    assert.deepEqual(
      stores.map((s) => `${s.kind} ${s.location}`),
      ["disk ./a", "s3 s3://b/raw"],
    );
  });

  test("two stores of one kind is a usage error naming both", async () => {
    await assert.rejects(openStores({ locations: ["./a", "./b"], env: {}, open }), {
      name: "UsageError",
      message: "--store: one disk store per run; got ./a and ./b",
    });
  });
});

describe("openStores: progress and sleep", () => {
  test("each store's create receives them", async () => {
    /** @type {Array<Pick<import("../lib/store/store.mjs").StoreOptions, "progress" | "sleep">>} */
    const seen = [];
    /** @type {typeof import("../lib/store/registry.mjs").openStore} */
    const spy = async (opts) => {
      seen.push({ progress: opts.progress, sleep: opts.sleep });

      return open(opts);
    };
    const progress = () => {};
    const sleep = async () => {};

    await openStores({ locations: ["./a", "s3://b/raw"], env: {}, open: spy, progress, sleep });

    assert.deepEqual(seen, [
      { progress, sleep },
      { progress, sleep },
    ]);
    assert.equal(seen[0]?.progress, progress);
    assert.equal(seen[1]?.sleep, sleep);
  });
});

describe("stagingDirFor", () => {
  const disk = fakeStore({ kind: "disk", location: "/s", local: true });
  const s3 = fakeStore({ kind: "s3", location: "s3://b/raw" });

  test("the flag wins", () => {
    const env = { PATENT_FETCH_STAGING_DIR: "/t" };

    assert.equal(stagingDirFor({ stagingDir: "/f", stores: [disk], env }), "/f");
  });

  test("then PATENT_FETCH_STAGING_DIR", () => {
    const env = { PATENT_FETCH_STAGING_DIR: "/t" };

    assert.equal(stagingDirFor({ stores: [disk], env }), "/t");
  });

  test("then the disk store's .staging, wherever it is in the list", () => {
    const env = { PATENT_FETCH_STAGING_DIR: "" };

    assert.equal(stagingDirFor({ stores: [s3, disk], env }), "/s/.staging");
  });

  test("none with no disk store", () => {
    assert.equal(stagingDirFor({ stores: [s3], env: {} }), undefined);
  });

  test("an empty flag is a usage error", () => {
    assert.throws(() => stagingDirFor({ stagingDir: "", stores: [disk], env: {} }), {
      name: "UsageError",
      message: "--staging-dir: can't be empty",
    });
  });
});
