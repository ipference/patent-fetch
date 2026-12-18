import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { list } from "../lib/actions/list.mjs";

const SNAPSHOT_NOTICE = "revisions posted after the catalog snapshot (2026-11-08) aren't known";

/** @param {Omit<Parameters<typeof list>[0], "today">} opts */
const run = (opts) => list({ today: "2026-11-12", ...opts });

/** @param {Omit<Parameters<typeof list>[0], "today">} opts */
const files = (opts) => run(opts).rows.map((r) => r.file);

/** @param {Omit<Parameters<typeof list>[0], "today">} opts */
const dates = (opts) => run(opts).rows.map((r) => r.date);

describe("list: options", () => {
  test("type defaults to grant; application lists applications", () => {
    assert.deepEqual(new Set(run({ year: "2024" }).rows.map((r) => r.type)), new Set(["grant"]));
    assert.deepEqual(
      new Set(run({ year: "2024" }).rows.map((r) => r.product)),
      new Set(["PTGRXML"]),
    );
    const apps = run({ type: "application", year: "2024" }).rows;
    assert.deepEqual(new Set(apps.map((r) => r.product)), new Set(["APPXML"]));
  });

  test("all lists grants, then applications", () => {
    const rows = run({ type: "all", year: "2024" }).rows;
    const at = rows.findIndex((r) => r.type === "application");

    assert.equal(rows.length, 113);
    assert.equal(at, 55);
    assert.deepEqual(
      [rows[0], rows[at - 1], rows[at], rows.at(-1)].map((r) => [r?.date, r?.type, r?.file]),
      [
        ["2024-01-02", "grant", "ipg240102.zip"],
        ["2024-12-31", "grant", "ipg241231.zip"],
        ["2024-01-04", "application", "ipa240104.zip"],
        ["2024-12-26", "application", "ipa241226.zip"],
      ],
    );
  });

  test("country is case-insensitive and printed as US", () => {
    assert.deepEqual(
      new Set(run({ country: "us", year: "2024" }).rows.map((r) => r.country)),
      new Set(["US"]),
    );
  });

  test("usage errors", () => {
    for (const [opts, message] of /** @type {const} */ ([
      [
        { type: "design", year: "2024" },
        /^--type: must be grant, application, or all, got "design"$/,
      ],
      [{ country: "EP", year: "2024" }, /^--country: only US is supported/],
      [{ year: "2024", from: "2023" }, /^--year: /],
      [{ year: "2024", to: "2025" }, /^--year: /],
      [{ year: "2024-01" }, /^--year: invalid year/],
      [{ from: "2024-13" }, /^--from: invalid date/],
      [{ from: "2024", to: "2024-02-30" }, /^--to: invalid date/],
      [{ from: "2024", to: "2023" }, /^--from: 2024-01-01 is after --to \(2023-12-31\)/],
    ])) {
      assert.throws(() => run(opts), { name: "UsageError", message });
    }
  });
});

describe("list: ranges", () => {
  test("no range lists every week from the first to today", () => {
    const grants = run({}).rows;
    assert.equal(grants.at(0)?.file, "pftaps19760106_wk01.zip");
    assert.equal(grants.at(-1)?.date, "2026-11-10");
    const apps = run({ type: "application" }).rows;
    assert.equal(apps.at(0)?.file, "pa010315.zip");
    assert.equal(apps.at(-1)?.date, "2026-11-12");
  });

  test("--to alone starts at the first week", () => {
    assert.deepEqual(files({ to: "1976-01-13" }), [
      "pftaps19760106_wk01.zip",
      "pftaps19760113_wk02.zip",
    ]);
    assert.deepEqual(run({ type: "application", to: "2000" }), {
      rows: [],
      notices: ["no application files in range; applications start on 2001-03-15"],
    });
  });

  test("a year below 0100 lists nothing, not 19xx", () => {
    assert.deepEqual(run({ year: "0099" }), {
      rows: [],
      notices: ["no grant files in range; grants start on 1976-01-06"],
    });
  });

  test("a year covers its weeks", () => {
    const got = run({ year: "2024" })
      .rows.filter((r) => r.revision === null)
      .map((r) => r.date);
    assert.equal(got.at(0), "2024-01-02");
    assert.equal(got.at(-1), "2024-12-31");
    assert.equal(got.length, 53);
  });

  test("month bounds", () => {
    const got = dates({ from: "2024-03", to: "2024-06" });
    assert.equal(got.at(0), "2024-03-05");
    assert.equal(got.at(-1), "2024-06-25");
  });

  test("an open range ends today", () => {
    assert.deepEqual(dates({ from: "2026-11" }), ["2026-11-03", "2026-11-10"]);
  });

  test("a range starting after today is empty, with a notice", () => {
    for (const opts of [{ from: "2027" }, { year: "2027" }, { from: "2026-11-13", to: "2027" }]) {
      assert.deepEqual(run(opts), { rows: [], notices: ["range starts after today (2026-11-12)"] });
    }
  });

  test("a future year stops at today", () => {
    assert.equal(dates({ year: "2026" }).at(-1), "2026-11-10");
    assert.equal(dates({ from: "2026-11", to: "2027" }).at(-1), "2026-11-10");
  });

  test("a file dated today is listed", () => {
    assert.deepEqual(
      list({ type: "application", from: "2026-11-12", today: "2026-11-12" }).rows.map(
        (r) => r.file,
      ),
      ["ipa261112.zip"],
    );
  });

  test("a range between two weeks says so", () => {
    assert.deepEqual(run({ from: "2024-01-03", to: "2024-01-05" }), {
      rows: [],
      notices: ["no grant files from 2024-01-03 to 2024-01-05"],
    });
  });

  test("an empty range gives no rows and a notice with the first week", () => {
    assert.deepEqual(run({ type: "application", year: "2000" }), {
      rows: [],
      notices: ["no application files in range; applications start on 2001-03-15"],
    });
  });

  test("snapshot notice only past the snapshot", () => {
    assert.deepEqual(run({ year: "2026" }).notices, [SNAPSHOT_NOTICE]);
    assert.deepEqual(run({ year: "2024" }).notices, []);
    assert.deepEqual(run({ from: "2026-11-01", to: "2026-11-08" }).notices, []);
  });
});

describe("list: files and rows", () => {
  test("grant weeks in a month", () => {
    assert.deepEqual(dates({ from: "2024-01-01", to: "2024-01-31" }), [
      "2024-01-02",
      "2024-01-09",
      "2024-01-16",
      "2024-01-23",
      "2024-01-30",
    ]);
  });

  test("file names across eras", () => {
    assert.deepEqual(files({ from: "1996-12-31", to: "1996-12-31" }), ["pftaps19961231_wk53.zip"]);
    assert.deepEqual(files({ from: "2001-12-20", to: "2002-01-05" }), [
      "pftaps20011225_wk52.zip",
      "pg020101.zip",
    ]);
    assert.deepEqual(files({ from: "2004-12-28", to: "2005-01-04" }), [
      "pg041228.zip",
      "ipg050104.zip",
    ]);
    assert.deepEqual(files({ type: "application", from: "2004-12-29", to: "2005-01-07" }), [
      "pa041230.zip",
      "ipa050106.zip",
    ]);
  });

  test("revisions follow their original", () => {
    assert.deepEqual(
      run({ from: "2026-01-06", to: "2026-01-06" }).rows.map((r) => [r.file, r.revision]),
      [
        ["ipg260106.zip", null],
        ["ipg260106_r1.zip", "r1"],
        ["ipg260106_r2.zip", "r2"],
      ],
    );
  });

  test("a revision posted years later keeps its week and year", () => {
    const rows = run({ type: "application", from: "2023-07-13", to: "2023-07-13" }).rows;
    assert.deepEqual(
      rows.map((r) => r.apiUrl),
      [
        "https://api.uspto.gov/api/v1/datasets/products/files/APPXML/2023/ipa230713.zip",
        "https://api.uspto.gov/api/v1/datasets/products/files/APPXML/2023/ipa230713_r1.zip",
      ],
    );
  });

  test("a row has every field, in order", () => {
    assert.deepEqual(run({ from: "2024-01-02", to: "2024-01-02" }).rows, [
      {
        date: "2024-01-02",
        type: "grant",
        country: "US",
        product: "PTGRXML",
        file: "ipg240102.zip",
        revision: null,
        webUrl: "https://data.uspto.gov/ui/datasets/products/files/PTGRXML/2024/ipg240102.zip",
        apiUrl: "https://api.uspto.gov/api/v1/datasets/products/files/PTGRXML/2024/ipg240102.zip",
      },
    ]);
    const [row] = run({ year: "2024" }).rows;
    assert.deepEqual(Object.keys(row ?? {}), [
      "date",
      "type",
      "country",
      "product",
      "file",
      "revision",
      "webUrl",
      "apiUrl",
    ]);
  });

  test("rows are ordered by date, original before revisions", () => {
    assert.deepEqual(
      run({ from: "2026-01-01", to: "2026-01-31" }).rows.map((r) => [r.date, r.file, r.revision]),
      [
        ["2026-01-06", "ipg260106.zip", null],
        ["2026-01-06", "ipg260106_r1.zip", "r1"],
        ["2026-01-06", "ipg260106_r2.zip", "r2"],
        ["2026-01-13", "ipg260113.zip", null],
        ["2026-01-13", "ipg260113_r1.zip", "r1"],
        ["2026-01-20", "ipg260120.zip", null],
        ["2026-01-27", "ipg260127.zip", null],
      ],
    );
  });

  test("no URL has a query string", () => {
    for (const row of run({ year: "2025" }).rows) {
      assert.ok(!row.webUrl.includes("?") && !row.apiUrl.includes("?"));
    }
  });
});
