import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ListingQuotaError, download, fetchListing, uriProblem } from "../lib/odp.mjs";
import { fakeOdp, fakeTime, listingFile, listingPage, stuckCheck, tempDir } from "./helpers.mjs";
import { zipBytes } from "./zips.mjs";

const KEY = "test-key-0123456789";
const LISTING = "/api/v1/datasets/products/PTGRXML";
const FILE_PATH = "/api/v1/datasets/products/files/PTGRXML/2024/ipg240102.zip";
const SIGNED_PATH = "/files/PTGRXML/2024/ipg240102.zip";
const SIGNED_QUERY = "?Expires=1700000000&Signature=s3cr3t&Key-Pair-Id=k";
const ZIP = await zipBytes({
  entries: [{ name: "ipg240102.xml", data: "<xml>".repeat(500), method: 8 }],
});
const ZIP_SHA = createHash("sha256").update(ZIP).digest("hex");

/** @param {string} path */
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/** @param {string} url */
const query = (url) => Object.fromEntries(new URL(url, "http://x").searchParams);

describe("fake ODP", () => {
  test("a scripted 302 points at the signed server", async (t) => {
    const odp = await fakeOdp(({ signedBase }) => ({
      api: { [FILE_PATH]: { status: 302, headers: { location: `${signedBase}${SIGNED_PATH}` } } },
    }));
    t.after(odp.close);

    const res = await fetch(`${odp.apiBase}${FILE_PATH}`, { redirect: "manual" });

    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), `${odp.signedBase}${SIGNED_PATH}`);
    assert.notEqual(new URL(odp.apiBase).host, new URL(odp.signedBase).host);
    assert.deepEqual(
      odp.requests.map((r) => [r.server, r.url]),
      [["api", FILE_PATH]],
    );
  });
});

describe("fetchListing", () => {
  /**
   * @param {string} apiBase
   * @param {...string} names
   */
  const files = (apiBase, ...names) =>
    names.map((name) => listingFile({ apiBase, path: `PTGRXML/2024/${name}`, fileSize: 10 }));

  test("pages until an empty page, 1 s apart, and takes the union", async (t) => {
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: [
          { json: listingPage({ product: "PTGRXML", files: files(apiBase, "a.zip", "b.zip") }) },
          { json: listingPage({ product: "PTGRXML", files: files(apiBase, "b.zip", "c.zip") }) },
          { json: listingPage({ product: "PTGRXML", files: [] }) },
        ],
      },
    }));
    t.after(odp.close);
    const time = fakeTime();

    const listing = await fetchListing({
      product: "PTGRXML",
      apiBase: odp.apiBase,
      key: KEY,
      ...time,
    });

    assert.deepEqual([...listing.keys()], ["a.zip", "b.zip", "c.zip"]);
    assert.deepEqual(listing.get("c.zip"), {
      fileName: "c.zip",
      uri: `${odp.apiBase}/api/v1/datasets/products/files/PTGRXML/2024/c.zip`,
      fileSize: 10,
      lastModified: "2024-01-02 00:15:04",
    });
    assert.deepEqual(time.sleeps, [1000, 1000]);
    assert.deepEqual(
      odp.requests.map((r) => query(r.url)),
      [
        { offset: "0", limit: "100", includeFiles: "true" },
        { offset: "100", limit: "100", includeFiles: "true" },
        { offset: "200", limit: "100", includeFiles: "true" },
      ],
    );
    assert.equal(odp.requests[0]?.headers["x-api-key"], KEY);
  });

  test("reports each page, each wait, and the totals, with exact times", async (t) => {
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: [
          { json: listingPage({ product: "PTGRXML", files: files(apiBase, "a.zip", "b.zip") }) },
          { json: listingPage({ product: "PTGRXML", files: files(apiBase, "c.zip") }) },
          { json: listingPage({ product: "PTGRXML", files: files(apiBase, "d.zip") }) },
          { json: listingPage({ product: "PTGRXML", files: [] }) },
        ],
      },
    }));
    t.after(odp.close);
    /** @type {unknown[]} */
    const events = [];

    await fetchListing({
      product: "PTGRXML",
      apiBase: odp.apiBase,
      key: KEY,
      progress: (e) => events.push(e),
      ...fakeTime(),
    });

    assert.deepEqual(events, [
      { type: "listing-start", product: "PTGRXML" },
      { type: "listing-page", product: "PTGRXML", offset: 0, files: 2 },
      { type: "gap", call: "listing", ms: 1000 },
      { type: "listing-page", product: "PTGRXML", offset: 100, files: 1 },
      { type: "gap", call: "listing", ms: 1000 },
      { type: "listing-page", product: "PTGRXML", offset: 200, files: 1 },
      { type: "gap", call: "listing", ms: 1000 },
      { type: "listing-done", product: "PTGRXML", files: 4, pages: 3, ms: 3000 },
    ]);
  });

  test("reports a retry after a 503, with the failure and the wait", async (t) => {
    const odp = await fakeOdp(() => ({
      api: {
        [LISTING]: [{ status: 503 }, { json: listingPage({ product: "PTGRXML", files: [] }) }],
      },
    }));
    t.after(odp.close);
    /** @type {unknown[]} */
    const events = [];

    await fetchListing({
      product: "PTGRXML",
      apiBase: odp.apiBase,
      key: KEY,
      progress: (e) => events.push(e),
      ...fakeTime(),
    });

    assert.deepEqual(events, [
      { type: "listing-start", product: "PTGRXML" },
      { type: "listing-retry", product: "PTGRXML", failure: "HTTP 503", waitMs: 5000 },
      { type: "listing-done", product: "PTGRXML", files: 0, pages: 0, ms: 5000 },
    ]);
  });

  test("stops paging at a page with no new names", async (t) => {
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: { json: listingPage({ product: "PTGRXML", files: files(apiBase, "a.zip") }) },
      },
    }));
    t.after(odp.close);

    const listing = await fetchListing({
      product: "PTGRXML",
      apiBase: odp.apiBase,
      key: KEY,
      ...fakeTime(),
    });

    assert.deepEqual([...listing.keys()], ["a.zip"]);
    assert.equal(odp.requests.length, 2);
  });

  test("retries a 503 once, 5 s later", async (t) => {
    const odp = await fakeOdp(() => ({
      api: {
        [LISTING]: [{ status: 503 }, { json: listingPage({ product: "PTGRXML", files: [] }) }],
      },
    }));
    t.after(odp.close);
    const time = fakeTime();

    const listing = await fetchListing({
      product: "PTGRXML",
      apiBase: odp.apiBase,
      key: KEY,
      ...time,
    });

    assert.equal(listing.size, 0);
    assert.deepEqual(time.sleeps, [5000]);
    assert.equal(odp.requests.length, 2);
  });

  test("retries a dropped connection once", async (t) => {
    const odp = await fakeOdp(() => ({
      api: {
        [LISTING]: [{ destroy: true }, { json: listingPage({ product: "PTGRXML", files: [] }) }],
      },
    }));
    t.after(odp.close);
    const time = fakeTime();

    await fetchListing({ product: "PTGRXML", apiBase: odp.apiBase, key: KEY, ...time });

    assert.deepEqual(time.sleeps, [5000]);
  });

  /**
   * @param {{
   *   t: import("node:test").TestContext,
   *   reply: (apiBase: string) => import("./helpers.mjs").FakeResponse,
   * }} opts
   */
  const listingFails = async ({ t, reply }) => {
    const odp = await fakeOdp(({ apiBase }) => ({ api: { [LISTING]: reply(apiBase) } }));
    t.after(odp.close);
    const time = fakeTime();
    const err = await fetchListing({
      product: "PTGRXML",
      apiBase: odp.apiBase,
      key: KEY,
      ...time,
    }).catch((e) => e);

    return { err, requests: odp.requests.length, sleeps: time.sleeps };
  };

  test("stops after a second 503", async (t) => {
    const { err, requests, sleeps } = await listingFails({ t, reply: () => ({ status: 503 }) });

    assert.equal(err.name, "StopError");
    assert.equal(err.message, "PTGRXML listing: HTTP 503, twice; stopped the run");
    assert.equal(requests, 2);
    assert.deepEqual(sleeps, [5000]);
  });

  test("throws on a 429 with no retry", async (t) => {
    const { err, requests, sleeps } = await listingFails({ t, reply: () => ({ status: 429 }) });

    assert.ok(err instanceof ListingQuotaError);
    assert.equal(err.message, "PTGRXML listing: HTTP 429; stopped the run with no retry");
    assert.deepEqual(err.detail, { status: 429, offset: 0 });
    assert.equal(requests, 1);
    assert.deepEqual(sleeps, []);
  });

  test("stops on a body that isn't JSON", async (t) => {
    const { err, requests } = await listingFails({
      t,
      reply: () => ({ body: "<html>maintenance</html>" }),
    });

    assert.equal(err.message, "PTGRXML listing: the response isn't JSON; stopped the run");
    assert.equal(requests, 1);
  });

  test("stops on another status", async (t) => {
    const { err } = await listingFails({ t, reply: () => ({ status: 403 }) });

    assert.equal(err.message, "PTGRXML listing: HTTP 403; stopped the run");
  });

  test("stops on an unsafe fileSize", async (t) => {
    const { err } = await listingFails({
      t,
      reply: (apiBase) => ({
        json: listingPage({
          product: "PTGRXML",
          files: [listingFile({ apiBase, path: "PTGRXML/2024/a.zip", fileSize: 2 ** 53 })],
        }),
      }),
    });

    assert.equal(err.message, "PTGRXML listing: a.zip has a bad fileSize");
  });

  test("reads a fileSize string of digits", async (t) => {
    const odp = await fakeOdp(({ apiBase }) => ({
      api: {
        [LISTING]: {
          json: listingPage({
            product: "PTGRXML",
            files: [listingFile({ apiBase, path: "PTGRXML/2024/a.zip", fileSize: "1234" })],
          }),
        },
      },
    }));
    t.after(odp.close);

    const listing = await fetchListing({
      product: "PTGRXML",
      apiBase: odp.apiBase,
      key: KEY,
      ...fakeTime(),
    });

    assert.equal(listing.get("a.zip")?.fileSize, 1234);
  });

  test("stops on a missing fileLastModifiedDateTime", async (t) => {
    const { err } = await listingFails({
      t,
      reply: (apiBase) => ({
        json: listingPage({
          product: "PTGRXML",
          files: [
            {
              ...listingFile({ apiBase, path: "PTGRXML/2024/a.zip", fileSize: 1 }),
              fileLastModifiedDateTime: null,
            },
          ],
        }),
      }),
    });

    assert.equal(err.message, "PTGRXML listing: a.zip has no fileLastModifiedDateTime");
  });
});

describe("download", () => {
  test("uriProblem wants the API file URI for the catalog path", () => {
    const apiBase = "https://api.uspto.gov";
    const path = "PTGRXML/2024/ipg240102.zip";

    assert.equal(uriProblem({ uri: `${apiBase}${FILE_PATH}`, path }), null);
    assert.equal(
      uriProblem({ uri: "https://evil.example/api/v1/datasets/products/files/x.zip", path }),
      "its listing URI isn't under https://api.uspto.gov/api/v1/datasets/products/files/",
    );
    assert.equal(
      uriProblem({
        uri: `${apiBase}/api/v1/datasets/products/files/PTGRXML/2023/ipg240102.zip`,
        path,
      }),
      "its listing URI doesn't match the expected path PTGRXML/2024/ipg240102.zip",
    );
  });

  /**
   * Run one download against a fake ODP.
   *
   * @param {{
   *   t: import("node:test").TestContext,
   *   api?: (signedBase: string) => import("./helpers.mjs").FakeResponse,
   *   signed?: import("./helpers.mjs").FakeResponse,
   *   fileSize?: number,
   *   signal?: AbortSignal,
   *   stallMs?: number,
   *   check?: typeof import("../lib/zip.mjs").checkFull,
   * }} opts
   */
  const fetchOne = async ({
    t,
    api = (signedBase) => ({
      status: 302,
      headers: { location: `${signedBase}${SIGNED_PATH}${SIGNED_QUERY}` },
    }),
    signed = { body: ZIP, headers: { "content-type": "application/zip" } },
    fileSize = ZIP.length,
    signal,
    stallMs,
    check,
  }) => {
    /** @type {import("../lib/progress.mjs").ProgressEvent[]} */
    const events = [];
    const odp = await fakeOdp(({ signedBase }) => ({
      api: { [FILE_PATH]: api(signedBase) },
      signed: { [SIGNED_PATH]: signed },
    }));
    t.after(odp.close);
    const partPath = join(await tempDir(), ".staging", "ipg240102.zip.part");
    const outcome = await download({
      uri: `${odp.apiBase}${FILE_PATH}`,
      apiBase: odp.apiBase,
      key: KEY,
      partPath,
      fileSize,
      signal,
      stallMs,
      file: "ipg240102.zip",
      progress: (e) => events.push(e),
      check,
    });

    const text = JSON.stringify(outcome.detail);
    assert.equal(text.includes(KEY), false);
    assert.equal(text.includes("?"), false);
    assert.equal(text.includes("Signature"), false);
    for (const r of odp.requests.filter((r) => r.server === "signed")) {
      assert.equal(r.headers["x-api-key"], undefined);
      assert.equal(r.headers.range, undefined);
    }

    return { odp, outcome, partPath, kept: await exists(partPath), events };
  };

  test("ok, through the signed URL with no key", async (t) => {
    const { odp, outcome, partPath, kept } = await fetchOne({ t });

    assert.deepEqual(outcome, {
      result: "ok",
      detail: {
        apiStatus: 302,
        url: `${odp.signedBase}${SIGNED_PATH}`,
        expires: "1700000000",
        status: 200,
        bytes: ZIP.length,
        contentLength: ZIP.length,
        fileSize: ZIP.length,
      },
      sha256: ZIP_SHA,
    });
    assert.equal(kept, true);
    assert.deepEqual(await readFile(partPath), ZIP);
    assert.equal(odp.requests[0]?.headers["x-api-key"], KEY);
    assert.deepEqual(
      odp.requests.map((r) => [r.server, r.url]),
      [
        ["api", FILE_PATH],
        ["signed", `${SIGNED_PATH}${SIGNED_QUERY}`],
      ],
    );
  });

  test("ok with no Content-Length, on fileSize alone", async (t) => {
    const { outcome } = await fetchOne({ t, signed: { body: ZIP, chunked: true } });

    assert.equal(outcome.result, "ok");
    assert.equal(outcome.detail.contentLength, null);
  });

  test("deletes a leftover .part and starts from zero", async (t) => {
    const odp = await fakeOdp(({ signedBase }) => ({
      api: { [FILE_PATH]: { status: 302, headers: { location: `${signedBase}${SIGNED_PATH}` } } },
      signed: { [SIGNED_PATH]: { body: ZIP } },
    }));
    t.after(odp.close);
    const partPath = join(await tempDir(), "ipg240102.zip.part");
    await writeFile(partPath, "stale bytes from a crashed run");

    const outcome = await download({
      uri: `${odp.apiBase}${FILE_PATH}`,
      apiBase: odp.apiBase,
      key: KEY,
      partPath,
      fileSize: ZIP.length,
    });

    assert.equal(outcome.result, "ok");
    assert.deepEqual(await readFile(partPath), ZIP);
  });

  test("HTML by content type", async (t) => {
    const { outcome, kept } = await fetchOne({
      t,
      signed: {
        body: "<html>blocked</html>",
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    });

    assert.equal(outcome.result, "html");
    assert.equal(outcome.detail.contentType, "text/html; charset=utf-8");
    assert.equal(kept, false);
  });

  test("HTML by body", async (t) => {
    const { outcome, kept } = await fetchOne({
      t,
      signed: { body: "<!DOCTYPE html>", headers: { "content-type": "application/octet-stream" } },
    });

    assert.equal(outcome.result, "html");
    assert.equal(kept, false);
  });

  test("a short body is rejected", async (t) => {
    const { outcome, kept } = await fetchOne({ t, fileSize: ZIP.length + 1 });

    assert.equal(outcome.result, "rejected");
    assert.equal(outcome.detail.reason, "bytes differ from fileSize");
    assert.equal(kept, false);
  });

  test("no zip signature is rejected", async (t) => {
    const { outcome } = await fetchOne({ t, signed: { body: "GIF89a....." }, fileSize: 11 });

    assert.equal(outcome.result, "rejected");
    assert.equal(outcome.detail.reason, "no zip signature");
  });

  test("a failed zip test is rejected", async (t) => {
    const bad = await zipBytes({ entries: [{ name: "a.xml", data: "x", crc: 1 }] });
    const { outcome, kept } = await fetchOne({ t, signed: { body: bad }, fileSize: bad.length });

    assert.equal(outcome.result, "rejected");
    assert.equal(outcome.detail.reason, "zip");
    assert.equal(outcome.detail.zip, "bad CRC in a.xml");
    assert.equal(kept, false);
  });

  test("429 on the API leg is quota-429", async (t) => {
    const { odp, outcome } = await fetchOne({ t, api: () => ({ status: 429 }) });

    assert.deepEqual(outcome, { result: "quota-429", detail: { apiStatus: 429, status: 429 } });
    assert.equal(odp.requests.length, 1);
  });

  test("429 on the signed leg is quota-429", async (t) => {
    const { outcome } = await fetchOne({ t, signed: { status: 429 } });

    assert.equal(outcome.result, "quota-429");
    assert.equal(outcome.detail.status, 429);
  });

  test("500 on the signed leg is http-error", async (t) => {
    const { outcome, kept } = await fetchOne({ t, signed: { status: 500 } });

    assert.equal(outcome.result, "http-error");
    assert.equal(outcome.detail.status, 500);
    assert.equal(kept, false);
  });

  test("a failed download still reports its end", async (t) => {
    const { events } = await fetchOne({ t, signed: { status: 500 } });

    assert.deepEqual(events.at(-1), { type: "download-end", file: "ipg240102.zip" });
    assert.equal(
      events.some((e) => e.type === "download-check"),
      false,
    );
  });

  test("a dropped connection is http-error", async (t) => {
    const { outcome } = await fetchOne({ t, api: () => ({ destroy: true }) });

    assert.equal(outcome.result, "http-error");
    assert.equal(outcome.detail.leg, "api");
  });

  test("a redirect to the API host sends nothing more", async (t) => {
    const odp = await fakeOdp(({ apiBase }) => ({
      api: { [FILE_PATH]: { status: 302, headers: { location: `${apiBase}/elsewhere?x=1` } } },
    }));
    t.after(odp.close);

    const outcome = await download({
      uri: `${odp.apiBase}${FILE_PATH}`,
      apiBase: odp.apiBase,
      key: KEY,
      partPath: join(await tempDir(), "x.part"),
      fileSize: 1,
    });

    assert.deepEqual(outcome, {
      result: "http-error",
      detail: {
        apiStatus: 302,
        url: `${odp.apiBase}/elsewhere`,
        reason: "the redirect stays on the API host",
      },
    });
    assert.equal(odp.requests.length, 1);
  });

  test("a URI outside the API file path sends nothing, and still reports its end", async (t) => {
    const odp = await fakeOdp(() => ({}));
    t.after(odp.close);
    /** @type {import("../lib/progress.mjs").ProgressEvent[]} */
    const events = [];

    await assert.rejects(
      download({
        uri: `${odp.signedBase}${FILE_PATH}`,
        apiBase: odp.apiBase,
        key: KEY,
        partPath: join(await tempDir(), "x.part"),
        fileSize: 1,
        file: "x.zip",
        progress: (e) => events.push(e),
      }),
      { name: "StopError" },
    );
    assert.equal(odp.requests.length, 0);
    assert.deepEqual(events, [{ type: "download-end", file: "x.zip" }]);
  });

  test("a stall on the API leg is stalled, and deletes the .part", async (t) => {
    const { outcome, kept } = await fetchOne({
      t,
      api: () => ({ body: ZIP.subarray(0, 100), hang: true }),
      stallMs: 200,
    });

    assert.deepEqual(outcome, {
      result: "stalled",
      detail: { apiStatus: 200, status: 200, leg: "api", bytes: 100, stallMs: 200 },
    });
    assert.equal(kept, false);
  });

  test("a stall mid-body on the signed URL is stalled, and deletes the .part", async (t) => {
    const { odp, outcome, kept } = await fetchOne({
      t,
      signed: { body: ZIP.subarray(0, 100), hang: true },
      stallMs: 200,
    });

    assert.deepEqual(outcome, {
      result: "stalled",
      detail: {
        apiStatus: 302,
        url: `${odp.signedBase}${SIGNED_PATH}`,
        expires: "1700000000",
        status: 200,
        leg: "signed",
        bytes: 100,
        stallMs: 200,
      },
    });
    assert.equal(kept, false);
  });

  test("a zip check that reads nothing is stalled at the check, and deletes the .part", async (t) => {
    const { odp, outcome, kept } = await fetchOne({
      t,
      stallMs: 200,
      check: stuckCheck,
    });

    assert.deepEqual(outcome, {
      result: "stalled",
      detail: {
        apiStatus: 302,
        url: `${odp.signedBase}${SIGNED_PATH}`,
        expires: "1700000000",
        status: 200,
        bytes: ZIP.length,
        contentLength: ZIP.length,
        fileSize: ZIP.length,
        stage: "check",
        stallMs: 200,
      },
    });
    assert.equal(kept, false);
  });

  test("a body with gaps shorter than the stall timeout completes", async (t) => {
    const { outcome, kept } = await fetchOne({ t, signed: { body: ZIP, drip: 120 }, stallMs: 200 });

    assert.equal(outcome.result, "ok");
    assert.equal(kept, true);
  });

  test("an abort mid-body deletes the .part and rejects", async (t) => {
    const odp = await fakeOdp(({ signedBase }) => ({
      api: { [FILE_PATH]: { status: 302, headers: { location: `${signedBase}${SIGNED_PATH}` } } },
      signed: { [SIGNED_PATH]: { body: ZIP.subarray(0, 100), hang: true } },
    }));
    t.after(odp.close);
    const partPath = join(await tempDir(), "x.part");
    const controller = new AbortController();
    const pending = download({
      uri: `${odp.apiBase}${FILE_PATH}`,
      apiBase: odp.apiBase,
      key: KEY,
      partPath,
      fileSize: ZIP.length,
      signal: controller.signal,
    });

    while (!(await exists(partPath))) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    controller.abort();

    await assert.rejects(pending);
    assert.equal(await exists(partPath), false);
  });

  test("an abort during the zip test deletes the .part and rejects", async (t) => {
    const data = Buffer.alloc(128 * 1024 * 1024);
    const zip = await zipBytes({ entries: [{ name: "big.xml", data, method: 8 }] });
    const odp = await fakeOdp(({ signedBase }) => ({
      api: { [FILE_PATH]: { status: 302, headers: { location: `${signedBase}${SIGNED_PATH}` } } },
      signed: { [SIGNED_PATH]: { body: zip } },
    }));
    t.after(odp.close);
    const partPath = join(await tempDir(), "x.part");
    const controller = new AbortController();
    const pending = download({
      uri: `${odp.apiBase}${FILE_PATH}`,
      apiBase: odp.apiBase,
      key: KEY,
      partPath,
      fileSize: zip.length,
      signal: controller.signal,
    });

    const size = () =>
      stat(partPath).then(
        (s) => s.size,
        () => 0,
      );
    while ((await size()) < zip.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Let the body finish, so the abort lands in the zip test, which takes longer than this.
    await delay(30);
    controller.abort();

    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(await exists(partPath), false);
  });
});
