import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { fakeOdp, listingFile, listingPage, put, tempDir } from "./helpers.mjs";
import { zipBytes } from "./zips.mjs";

const CHILD = join(import.meta.dirname, "fixtures", "download-child.mjs");
const PATH = "PTGRXML/2024/ipg240102.zip";
const NEXT = "PTGRXML/2024/ipg240109.zip";
const LEDGER_OFF = "ledger off; per-file download quota is not tracked\n";
const FINISHING = "finishing ipg240102.zip, then stopping; Ctrl-C again aborts them\n";

/** @param {string} path */
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * A fake ODP listing ipg240102.zip and ipg240109.zip. The first file's body is `first`.
 *
 * @param {{ zip: Buffer, first: import("./helpers.mjs").FakeResponse, next?: string }} opts `next`
 *   is the second file's path
 */
const twoFiles = ({ zip, first, next = NEXT }) =>
  fakeOdp(({ apiBase, signedBase }) => ({
    api: {
      "/api/v1/datasets/products/PTGRXML": {
        json: listingPage({
          product: "PTGRXML",
          files: [PATH, next].map((path) => listingFile({ apiBase, path, fileSize: zip.length })),
        }),
      },
      ...Object.fromEntries(
        [PATH, next].map((path) => [
          `/api/v1/datasets/products/files/${path}`,
          { status: 302, headers: { location: `${signedBase}/s/${path}` } },
        ]),
      ),
    },
    signed: { [`/s/${PATH}`]: first, [`/s/${next}`]: { body: zip } },
  }));

/**
 * Start a download run of both files, with the ledger off unless `ledgerDir` is given. `mode` is
 * the child's: `stuck` or `stuck-1s` for a zip test that never reads.
 *
 * @param {{ storeDir: string, apiBase: string, to?: string, ledgerDir?: string, mode?: string }} opts
 */
const startChild = ({ storeDir, apiBase, to = "2024-01-09", ledgerDir, mode }) => {
  const args = [CHILD, storeDir, apiBase, to, ledgerDir ?? "", ...(mode ? [mode] : [])];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => {
    out.stdout += d;
  });
  child.stderr.on("data", (d) => {
    out.stderr += d;
  });

  return { child, out, exited: once(child, "exit") };
};

/**
 * Wait until `check` passes. The listing waits 1 s between its two pages, so allow a few seconds.
 *
 * @param {() => boolean | Promise<boolean>} check
 */
const waitFor = async (check) => {
  for (let i = 0; i < 200 && !(await check()); i++) {
    await delay(25);
  }
  assert.equal(await check(), true);
};

/** @param {string} stdout */
const states = (stdout) =>
  stdout
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const { file, state } = JSON.parse(l);
      return [file, state];
    });

/**
 * @param {import("./helpers.mjs").FakeRequest[]} requests
 * @returns {string[]} the API file paths requested
 */
const fileRequests = (requests) =>
  requests
    .filter((r) => r.server === "api" && r.url.includes("/products/files/"))
    .map((r) => r.url.split("/products/files/")[1] ?? "");

/** @returns {Promise<{ zip: Buffer, storeDir: string, part: string }>} */
const setup = async () => {
  const zip = await zipBytes({ entries: [{ name: "a.xml", data: "<xml>".repeat(400) }] });
  const storeDir = await tempDir();

  return { zip, storeDir, part: join(storeDir, ".staging", "ipg240102.zip.part") };
};

/** A body that sends its first 100 bytes, then the rest when `release` is called. */
const held = (/** @type {Buffer} */ zip) => {
  /** @type {(rest: Buffer) => void} */
  let resolve = () => {};
  const release = new Promise((r) => {
    resolve = r;
  });

  return {
    response: { body: zip.subarray(0, 100), release },
    release: () => resolve(zip.subarray(100)),
  };
};

describe("download: graceful stop on the first SIGINT", () => {
  test("Ctrl-C mid-download finishes the file, sends nothing for the next, and exits 2", async (t) => {
    const { zip, storeDir, part } = await setup();
    const body = held(zip);
    const odp = await twoFiles({ zip, first: body.response });
    t.after(odp.close);
    const { child, out, exited } = startChild({ storeDir, apiBase: odp.apiBase });
    await waitFor(() => exists(part));

    child.kill("SIGINT");
    await waitFor(() => out.stderr.includes(FINISHING));
    body.release();
    const [code] = await exited;

    assert.equal(code, 2);
    assert.equal(
      out.stderr,
      `${LEDGER_OFF}${FINISHING}stopped by SIGINT after finishing ipg240102.zip; run again to continue\n`,
    );
    assert.deepEqual(states(out.stdout), [["ipg240102.zip", "downloaded"]]);
    assert.deepEqual(fileRequests(odp.requests), [PATH]);
    assert.equal(await exists(join(storeDir, "uspto", "ptgrxml", "2024", "ipg240102.zip")), true);
  });

  test("with the ledger on, the finished file records ok, the lock is released, and it exits 2", async (t) => {
    const { zip, storeDir, part } = await setup();
    const ledgerDir = await tempDir();
    const attempts = join(ledgerDir, "uspto", "default", "attempts.a.jsonl");
    await put({ path: attempts, text: "" });
    const body = held(zip);
    const odp = await twoFiles({ zip, first: body.response });
    t.after(odp.close);
    const { child, out, exited } = startChild({ storeDir, apiBase: odp.apiBase, ledgerDir });
    await waitFor(() => exists(part));

    child.kill("SIGINT");
    await waitFor(() => out.stderr.includes(FINISHING));
    body.release();
    const [code] = await exited;

    assert.equal(code, 2);
    assert.equal(
      out.stderr,
      `${FINISHING}stopped by SIGINT after finishing ipg240102.zip; run again to continue\n`,
    );
    const records = (await readFile(attempts, "utf8"))
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      records.map((r) => [r.type, r.result]),
      [
        ["reserve", undefined],
        ["outcome", "ok"],
      ],
    );
    assert.deepEqual(await readdir(join(ledgerDir, "uspto", "default")), ["attempts.a.jsonl"]);
    assert.deepEqual(fileRequests(odp.requests), [PATH]);
  });

  test("Ctrl-C during the pacing wait sends nothing more and doesn't wait out the gap", async (t) => {
    const { zip, storeDir } = await setup();
    const odp = await twoFiles({ zip, first: { body: zip } });
    t.after(odp.close);
    const { child, out, exited } = startChild({ storeDir, apiBase: odp.apiBase });
    await waitFor(() => out.stdout.includes('"downloaded"'));

    const signaled = performance.now();
    child.kill("SIGINT");
    const [code] = await exited;

    assert.equal(code, 2);
    assert.ok(performance.now() - signaled < 3000, "exited before the 5 s gap ran out");
    assert.equal(out.stderr, `${LEDGER_OFF}stopped by SIGINT; run again to continue\n`);
    assert.deepEqual(fileRequests(odp.requests), [PATH]);
  });

  test("Ctrl-C on the last catalog file leaves a found revision for the next run", async (t) => {
    const { zip, storeDir, part } = await setup();
    const body = held(zip);
    const odp = await twoFiles({
      zip,
      first: body.response,
      next: "PTGRXML/2024/ipg240102_r1.zip",
    });
    t.after(odp.close);
    const { child, out, exited } = startChild({ storeDir, apiBase: odp.apiBase, to: "2024-01-02" });
    await waitFor(() => exists(part));

    child.kill("SIGINT");
    await waitFor(() => out.stderr.includes(FINISHING));
    body.release();
    const [code] = await exited;

    assert.equal(code, 2);
    assert.equal(
      out.stderr,
      [
        `${LEDGER_OFF}${FINISHING}`,
        "ipg240102_r1.zip: not confirmed in every store; to check, pass --find-revisions with a range that includes 2024-01-02\n",
        "stopped by SIGINT after finishing ipg240102.zip; run again to continue\n",
      ].join(""),
    );
    assert.deepEqual(fileRequests(odp.requests), [PATH]);
  });

  test("one keypress delivered twice finishes as for one SIGINT", async (t) => {
    const { zip, storeDir, part } = await setup();
    const body = held(zip);
    const odp = await twoFiles({ zip, first: body.response });
    t.after(odp.close);
    const { child, out, exited } = startChild({ storeDir, apiBase: odp.apiBase });
    await waitFor(() => exists(part));

    child.kill("SIGINT");
    await delay(100);
    child.kill("SIGINT");
    await delay(100);
    body.release();
    const [code] = await exited;

    assert.equal(code, 2);
    assert.equal(
      out.stderr,
      `${LEDGER_OFF}${FINISHING}stopped by SIGINT after finishing ipg240102.zip; run again to continue\n`,
    );
    assert.deepEqual(states(out.stdout), [["ipg240102.zip", "downloaded"]]);
  });
});

describe("download: abort on a second SIGINT or on SIGTERM", () => {
  test("two SIGINTs mid-download with the ledger off delete the .part and exit 2", async (t) => {
    const { zip, storeDir, part } = await setup();
    const odp = await twoFiles({ zip, first: { body: zip.subarray(0, 100), hang: true } });
    t.after(odp.close);
    const { child, out, exited } = startChild({ storeDir, apiBase: odp.apiBase });
    await waitFor(() => exists(part));

    child.kill("SIGINT");
    await delay(1100);
    child.kill("SIGINT");
    const [code] = await exited;

    assert.equal(code, 2);
    assert.equal(out.stderr, `${LEDGER_OFF}${FINISHING}interrupted by SIGINT; stopped the run\n`);
    assert.equal(out.stdout, "");
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    assert.equal(await exists(join(storeDir, "uspto", "ptgrxml", "2024", "ipg240102.zip")), false);
  });

  test("SIGTERM mid-download aborts at once, deletes the .part, and exits 2", async (t) => {
    const { zip, storeDir, part } = await setup();
    const odp = await twoFiles({ zip, first: { body: zip.subarray(0, 100), hang: true } });
    t.after(odp.close);
    const { child, out, exited } = startChild({ storeDir, apiBase: odp.apiBase });
    await waitFor(() => exists(part));

    child.kill("SIGTERM");
    const [code] = await exited;

    assert.equal(code, 2);
    assert.equal(out.stderr, `${LEDGER_OFF}interrupted by SIGTERM; stopped the run\n`);
    assert.equal(out.stdout, "");
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
  });
});

describe("download: a stuck zip check", () => {
  test("SIGTERM during a check that never reads ends the run within a second", async (t) => {
    const { zip, storeDir } = await setup();
    const odp = await twoFiles({ zip, first: { body: zip } });
    t.after(odp.close);
    const ledgerDir = await tempDir();
    const attempts = join(ledgerDir, "uspto", "default", "attempts.a.jsonl");
    await put({ path: attempts, text: "" });
    const { child, out, exited } = startChild({
      storeDir,
      apiBase: odp.apiBase,
      ledgerDir,
      mode: "stuck",
    });
    await waitFor(() => out.stderr.includes("checking (test)"));

    const started = performance.now();
    child.kill("SIGTERM");
    const [code] = await exited;

    assert.ok(performance.now() - started < 1000);
    assert.equal(code, 2);
    assert.equal(
      out.stderr,
      "checking (test)\ninterrupted by SIGTERM; recorded PTGRXML/ipg240102.zip as aborted\n",
    );
    assert.equal(out.stdout, "");
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    const records = (await readFile(attempts, "utf8"))
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      records.map((r) => [r.type, r.result]),
      [
        ["reserve", undefined],
        ["outcome", "aborted"],
      ],
    );
  });

  test("a check that never reads stops the run by itself after --stall-timeout", async (t) => {
    const { zip, storeDir } = await setup();
    const odp = await twoFiles({ zip, first: { body: zip } });
    t.after(odp.close);
    const { out, exited } = startChild({ storeDir, apiBase: odp.apiBase, mode: "stuck-1s" });

    const [code] = await exited;

    assert.equal(code, 2);
    assert.equal(
      out.stderr,
      `${LEDGER_OFF}checking (test)\nipg240102.zip: zip check stalled, with no data read for 1s; deleted the partial file and stopped the run; run again to try it again\n`,
    );
    assert.equal(out.stdout, "");
    assert.deepEqual(await readdir(join(storeDir, ".staging")), []);
    assert.deepEqual(fileRequests(odp.requests), [PATH]);
  });
});
