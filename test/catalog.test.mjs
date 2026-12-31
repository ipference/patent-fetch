import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { REVISIONS, SNAPSHOT_DATE } from "../lib/catalog-data.mjs";
import { catalogFiles, newRevisions, parseName } from "../lib/catalog.mjs";
import FIXTURE from "./fixtures/odp-listing.json" with { type: "json" };

/** @param {string} path */
const isRevision = (path) => /_r\d+\.zip$/.test(path);

for (const [type, products] of /** @type {const} */ ([
  ["grant", ["PTGRAPS", "PTGRXML"]],
  ["application", ["APPXML"]],
])) {
  test(`${type}: catalog paths equal the fixture's, originals and revisions`, () => {
    const files = catalogFiles({ type, from: "1976-01-01", to: FIXTURE.captureDate });
    for (const product of products) {
      const listed = (FIXTURE.products[product] ?? []).toSorted();
      const generated = files.filter((f) => f.product === product).map((f) => f.path);
      assert.deepEqual(
        generated.filter((p) => !isRevision(p)).toSorted(),
        listed.filter((p) => !isRevision(p)),
      );
      assert.deepEqual(generated.toSorted(), listed);
    }
  });
}

describe("catalog: snapshot", () => {
  test("fixture matches the snapshot it was captured on", () => {
    assert.equal(FIXTURE.captureDate, "2026-11-08");
    assert.equal(SNAPSHOT_DATE, "2026-11-08");
    assert.deepEqual(
      Object.entries(FIXTURE.products).map(([product, paths]) => [product, paths.length]),
      [
        ["PTGRAPS", 1356],
        ["PTGRXML", 1315],
        ["APPXML", 1385],
      ],
    );
  });

  test("REVISIONS equals the fixture's revision names", () => {
    const names = Object.values(FIXTURE.products)
      .flat()
      .filter(isRevision)
      .map((path) => path.split("/").at(-1))
      .sort();
    assert.equal(names.length, 64);
    assert.deepEqual([...REVISIONS].sort(), names);
  });
});

describe("catalog: weeks and file names", () => {
  test("PTGRAPS week numbers include wk53", () => {
    assert.deepEqual(
      catalogFiles({ type: "grant", from: "1996-12-31", to: "1996-12-31" }).map((f) => f.path),
      ["PTGRAPS/1996/pftaps19961231_wk53.zip"],
    );
  });

  test("a range across products lists both", () => {
    assert.deepEqual(
      catalogFiles({ type: "grant", from: "2001-12-20", to: "2002-01-05" }).map((f) => f.path),
      ["PTGRAPS/2001/pftaps20011225_wk52.zip", "PTGRXML/2002/pg020101.zip"],
    );
  });

  test("prefix changes", () => {
    assert.deepEqual(
      catalogFiles({ type: "grant", from: "2004-12-28", to: "2005-01-04" }).map((f) => f.file),
      ["pg041228.zip", "ipg050104.zip"],
    );
    assert.deepEqual(
      catalogFiles({ type: "application", from: "2004-12-29", to: "2005-01-07" }).map(
        (f) => f.file,
      ),
      ["pa041230.zip", "ipa050106.zip"],
    );
  });

  test("revisions follow their original, in order", () => {
    assert.deepEqual(catalogFiles({ type: "grant", from: "2026-01-06", to: "2026-01-06" }), [
      {
        date: "2026-01-06",
        product: "PTGRXML",
        file: "ipg260106.zip",
        revision: null,
        path: "PTGRXML/2026/ipg260106.zip",
      },
      {
        date: "2026-01-06",
        product: "PTGRXML",
        file: "ipg260106_r1.zip",
        revision: "r1",
        path: "PTGRXML/2026/ipg260106_r1.zip",
      },
      {
        date: "2026-01-06",
        product: "PTGRXML",
        file: "ipg260106_r2.zip",
        revision: "r2",
        path: "PTGRXML/2026/ipg260106_r2.zip",
      },
    ]);
  });

  test("a revision keeps its week's year", () => {
    assert.deepEqual(
      catalogFiles({ type: "application", from: "2023-07-13", to: "2023-07-13" }).map(
        (f) => f.path,
      ),
      ["APPXML/2023/ipa230713.zip", "APPXML/2023/ipa230713_r1.zip"],
    );
  });

  test("weeks in a month, and an empty range", () => {
    assert.deepEqual(
      catalogFiles({ type: "grant", from: "2024-01-01", to: "2024-01-31" }).map((f) => f.date),
      ["2024-01-02", "2024-01-09", "2024-01-16", "2024-01-23", "2024-01-30"],
    );
    assert.deepEqual(
      catalogFiles({ type: "application", from: "2000-01-01", to: "2000-12-31" }),
      [],
    );
  });
});

describe("newRevisions", () => {
  const grants = /** @type {const} */ ({
    type: "grant",
    from: "2024-01-02",
    to: "2024-01-09",
    product: "PTGRXML",
  });

  test("a new r1", () => {
    assert.deepEqual(newRevisions({ ...grants, names: ["ipg240102.zip", "ipg240102_r1.zip"] }), [
      {
        date: "2024-01-02",
        product: "PTGRXML",
        file: "ipg240102_r1.zip",
        revision: "r1",
        path: "PTGRXML/2024/ipg240102_r1.zip",
      },
    ]);
  });

  test("by date, then revision number", () => {
    const names = ["ipg240109_r1.zip", "ipg240102_r10.zip", "ipg240102_r2.zip"];

    assert.deepEqual(
      newRevisions({ ...grants, names }).map((f) => f.file),
      ["ipg240102_r2.zip", "ipg240102_r10.zip", "ipg240109_r1.zip"],
    );
  });

  test("a new r2 of a week whose r1 is known", () => {
    const names = ["ipa230713.zip", "ipa230713_r1.zip", "ipa230713_r2.zip"];

    assert.deepEqual(
      newRevisions({
        type: "application",
        from: "2023-07-13",
        to: "2023-07-13",
        product: "APPXML",
        names,
      }),
      [
        {
          date: "2023-07-13",
          product: "APPXML",
          file: "ipa230713_r2.zip",
          revision: "r2",
          path: "APPXML/2023/ipa230713_r2.zip",
        },
      ],
    );
  });

  test("an APS name", () => {
    assert.deepEqual(
      newRevisions({
        type: "grant",
        from: "1976-01-06",
        to: "1976-01-06",
        product: "PTGRAPS",
        names: ["pftaps19760106_wk01_r1.zip"],
      }),
      [
        {
          date: "1976-01-06",
          product: "PTGRAPS",
          file: "pftaps19760106_wk01_r1.zip",
          revision: "r1",
          path: "PTGRAPS/1976/pftaps19760106_wk01_r1.zip",
        },
      ],
    );
  });

  test("ignores other ranges, products, and suffixes", () => {
    const names = [
      "ipg240116_r1.zip",
      "ipa240104_r1.zip",
      "ipg240102-errata.zip",
      "ipg240102_r1.tar",
      "ipg240102_v2.zip",
    ];

    assert.deepEqual(newRevisions({ ...grants, names }), []);
    assert.deepEqual(
      newRevisions({ ...grants, product: "PTGRAPS", names: ["ipg240102_r1.zip"] }),
      [],
    );
  });

  test("finds none in the listing the catalog was built from", () => {
    for (const [type, product] of /** @type {const} */ ([
      ["grant", "PTGRAPS"],
      ["grant", "PTGRXML"],
      ["application", "APPXML"],
    ])) {
      const names = (FIXTURE.products[product] ?? []).map((path) => path.split("/").at(-1) ?? "");

      assert.ok(names.length > 0);
      assert.deepEqual(
        newRevisions({ type, from: "1976-01-01", to: FIXTURE.captureDate, product, names }),
        [],
      );
    }
  });
});

describe("parseName", () => {
  test("each form gives its week", () => {
    assert.deepEqual(
      [
        "pftaps19760106_wk01.zip",
        "pg020101.zip",
        "ipg240102.zip",
        "pa010315.zip",
        "ipa230713.zip",
      ].map(parseName),
      [
        { date: "1976-01-06", revision: 0 },
        { date: "2002-01-01", revision: 0 },
        { date: "2024-01-02", revision: 0 },
        { date: "2001-03-15", revision: 0 },
        { date: "2023-07-13", revision: 0 },
      ],
    );
  });

  test("a revision's number, in the catalog or not", () => {
    assert.deepEqual(parseName("ipa230727_r2.zip"), { date: "2023-07-27", revision: 2 });
    assert.deepEqual(parseName("ipg261215_r10.zip"), { date: "2026-12-15", revision: 10 });
    assert.deepEqual(parseName("pftaps19871027_wk43_r1.zip"), { date: "1987-10-27", revision: 1 });
  });

  test("anything else is null", () => {
    for (const name of [
      "ipg240102.zip.json",
      "ipg240102.zip.part",
      "notes.txt",
      "ipg240102-errata.zip",
      "ipg241399.zip",
      "ipg230230.zip",
    ]) {
      assert.equal(parseName(name), null, name);
    }
  });
});
