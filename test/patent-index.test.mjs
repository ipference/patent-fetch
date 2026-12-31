import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

import { formatIndex, parseIndex } from "../lib/patent-index/format.mjs";
import { readZip, splitterVersion } from "../lib/patent-index/read-zip.mjs";
import { holds, numberParts, toRuns } from "../lib/patent-index/runs.mjs";
import { tempDir } from "./helpers.mjs";
import { apsDoc, ipaDoc, ipgDoc, patentZip, sequenceDoc } from "./patent-zips.mjs";
import { zipBytes } from "./zips.mjs";

describe("toRuns", () => {
  test("collapses consecutive numbers by prefix", () => {
    const runs = toRuns(["11856757", "11856758", "11856759", "11856761", "D1010000"]);

    assert.equal(JSON.stringify(runs), '{"":[[11856757,11856759],11856761],"D":[1010000]}');
  });

  test("sorts numbers and drops repeats", () => {
    assert.deepEqual(toRuns(["12", "9", "10", "12", "10", "7"]), { "": [7, [9, 10], 12] });
  });

  test("no numbers is no runs", () => {
    assert.deepEqual(toRuns([]), {});
  });

  test("lists prefixes in one order", () => {
    const runs = toRuns(["T964006", "RE28671", "PP12345", "H2000", "D452599", "3930271"]);

    assert.equal(
      JSON.stringify(runs),
      '{"":[3930271],"D":[452599],"H":[2000],"PP":[12345],"RE":[28671],"T":[964006]}',
    );
  });

  test("anything but a canonical number is an error", () => {
    for (const number of ["", "D0452599", "X1", "0", "123456789012"]) {
      assert.throws(() => numberParts(number), /isn't a patent number/, number);
    }
  });
});

describe("holds", () => {
  const runs = toRuns(["10", "11", "12", "14", "D11"]);

  test("a number in a run, at its ends, or alone", () => {
    for (const value of [10, 11, 12, 14]) {
      assert.equal(holds({ runs, prefix: "", value }), true, String(value));
    }
    assert.equal(holds({ runs, prefix: "D", value: 11 }), true);
  });

  test("a number in a gap, past the ends, or with another prefix", () => {
    for (const value of [9, 13, 15]) {
      assert.equal(holds({ runs, prefix: "", value }), false, String(value));
    }
    assert.equal(holds({ runs, prefix: "D", value: 10 }), false);
    assert.equal(holds({ runs, prefix: "RE", value: 11 }), false);
  });
});

const pack = promisify(gzip);
const unpack = promisify(gunzip);

const SHA = "a".repeat(64);
const HEADER = '{"v":1,"source":"uspto"}';
const LINE_A = `{"zip":"uspto/ptgraps/1976/pftaps19760106_wk01.zip","sha256":"${SHA}","splitter":"0.0.5","docs":2,"runs":{"":[[3930271,3930272]]}}`;
const LINE_B = `{"zip":"uspto/ptgrxml/2024/ipg240102.zip","sha256":"${SHA}","splitter":"0.0.5","docs":1,"runs":{"D":[1010000]}}`;

/** @returns {import("../lib/patent-index/format.mjs").Entry[]} `LINE_B`'s, then `LINE_A`'s */
const entries = () => [
  {
    zip: "uspto/ptgrxml/2024/ipg240102.zip",
    sha256: SHA,
    splitter: "0.0.5",
    docs: 1,
    runs: { D: [1010000] },
  },
  {
    zip: "uspto/ptgraps/1976/pftaps19760106_wk01.zip",
    sha256: SHA,
    splitter: "0.0.5",
    docs: 2,
    runs: { "": [[3930271, 3930272]] },
  },
];

/** @param {Buffer} bytes */
const parse = (bytes) => parseIndex({ bytes, source: "uspto", where: "s/uspto/index.jsonl.gz" });

/** @param {string[]} lines */
const parseLines = async (...lines) => parse(await pack(`${lines.join("\n")}\n`));

describe("formatIndex", () => {
  test("a header, then a line per zip, sorted by path", async () => {
    const bytes = await formatIndex({ source: "uspto", entries: entries() });

    assert.equal((await unpack(bytes)).toString(), `${HEADER}\n${LINE_A}\n${LINE_B}\n`);
  });

  test("no entries is only a header", async () => {
    const bytes = await formatIndex({ source: "uspto", entries: [] });

    assert.equal((await unpack(bytes)).toString(), `${HEADER}\n`);
    assert.equal((await parse(bytes)).size, 0);
  });
});

describe("parseIndex", () => {
  test("round trips", async () => {
    const [b, a] = entries();
    const read = await parse(await formatIndex({ source: "uspto", entries: entries() }));

    assert.deepEqual([...read.values()], [a, b]);
    assert.deepEqual(read.get("uspto/ptgrxml/2024/ipg240102.zip"), b);
  });

  /**
   * @param {Promise<unknown>} reading
   * @param {string} why
   */
  const damaged = (reading, why) =>
    assert.rejects(reading, {
      name: "StopError",
      message: `s/uspto/index.jsonl.gz: not a valid patent index (${why}); delete the file and run \`patent-fetch index\` to build it again`,
    });

  test("bad gzip", async () => {
    await damaged(parse(Buffer.from("not gzip")), "incorrect header check");
    await damaged(parse(Buffer.alloc(0)), "unexpected end of file");
    await damaged(
      parse((await pack(`${HEADER}\n${LINE_A}\n`)).subarray(0, 40)),
      "unexpected end of file",
    );
  });

  test("a bad header", async () => {
    await damaged(parseLines("nope"), "line 1 isn't a header");
    await damaged(parseLines('{"v":"1","source":"uspto"}'), "line 1 isn't a header");
    await damaged(parseLines('{"v":1,"source":"epo"}'), "line 1 isn't for uspto");
  });

  test("a bad line names its number", async () => {
    await damaged(parseLines(HEADER, LINE_A, LINE_B.slice(0, -1)), "line 3 isn't a valid entry");
    await damaged(parseLines(HEADER, LINE_A, LINE_A), "line 3 isn't a valid entry");
    await damaged(parseLines(HEADER, ""), "line 2 isn't a valid entry");
  });

  test("an entry with a bad field", async () => {
    for (const [from, to] of /** @type {const} */ ([
      [SHA, "abc"],
      ['"docs":1', '"docs":-1'],
      ['"docs":1', '"docs":1,"extra":1'],
      ['"splitter":"0.0.5",', ""],
      ["ipg240102.zip", "notes.txt"],
      ["uspto/", "epo/"],
      ['"D"', '"X"'],
      ["[1010000]", "[2,1]"],
      ["[1010000]", "[[5,5]]"],
      ["[1010000]", "[[1,3],3]"],
      ["[1010000]", "[[1,2,3]]"],
      ["[1010000]", '["1"]'],
    ])) {
      assert.ok(LINE_B.includes(from), from);
      await damaged(parseLines(HEADER, LINE_B.replace(from, to)), "line 2 isn't a valid entry");
    }
  });

  test("a newer format says to upgrade", async () => {
    await assert.rejects(parseLines('{"v":2,"source":"uspto"}', "anything"), {
      name: "StopError",
      message:
        "s/uspto/index.jsonl.gz: index format 2 is newer than this patent-fetch reads (1); upgrade patent-fetch",
    });
  });
});

describe("readZip", () => {
  /**
   * @param {{ file: string, docs: string[], cut?: number }} opts `cut` drops that many bytes from
   *   the end
   * @returns {Promise<string>}
   */
  const zipFile = async ({ file, docs, cut = 0 }) => {
    const bytes = await patentZip({ file, docs });
    const path = join(await tempDir(), file);
    await writeFile(path, bytes.subarray(0, bytes.length - cut));

    return path;
  };

  test("an APS week", async () => {
    const path = await zipFile({
      file: "pftaps19760106_wk01.zip",
      docs: [apsDoc("039302717"), apsDoc("039302725"), apsDoc("D02384600")],
    });

    assert.deepEqual(await readZip({ path }), {
      docs: 3,
      runs: { "": [[3930271, 3930272]], D: [238460] },
    });
  });

  test("a grant week", async () => {
    const path = await zipFile({
      file: "ipg240102.zip",
      docs: ["D1010000", "11856757", "11856758", "11856759", "11856761"].map(ipgDoc),
    });

    assert.deepEqual(await readZip({ path }), {
      docs: 5,
      runs: { "": [[11856757, 11856759], 11856761], D: [1010000] },
    });
  });

  test("an application week", async () => {
    const path = await zipFile({
      file: "ipa240104.zip",
      docs: ["20240000001", "20240000002"].map(ipaDoc),
    });

    assert.deepEqual(await readZip({ path }), {
      docs: 2,
      runs: { "": [[20240000001, 20240000002]] },
    });
  });

  test("a sequence listing isn't counted", async () => {
    const path = await zipFile({
      file: "ipg240102.zip",
      docs: [ipgDoc("11856757"), sequenceDoc("11856757")],
    });

    assert.deepEqual(await readZip({ path }), { docs: 1, runs: { "": [11856757] } });
  });

  test("a document with no number is an error", async () => {
    const path = await zipFile({
      file: "ipg240102.zip",
      docs: [ipgDoc("11856757"), ipgDoc("11856758"), ipgDoc("")],
    });

    await assert.rejects(readZip({ path }), {
      name: "IdentityError",
      message: /^ipg240102\.xml: document 2 at offset \d+ has no id/,
    });
  });

  test("a truncated zip is an error", async () => {
    const path = await zipFile({ file: "ipg240102.zip", docs: [ipgDoc("11856757")], cut: 30 });

    await assert.rejects(readZip({ path }), { name: "ZipError" });
  });

  test("a document that takes many slow reads isn't a stall", async () => {
    // Stored, not deflated, so it takes one read per MiB.
    const data = ipgDoc("11856757").replace("</us-patent-grant>", `${"x".repeat(8 << 20)}\n$&`);
    const bytes = await zipBytes({ entries: [{ name: "ipg240102.xml", data }] });
    let reads = 0;

    const contents = await readZip({
      path: "ipg240102.zip",
      stallMs: 500,
      open: async () => ({
        size: bytes.length,
        read: async ({ start, end }) => {
          reads += 1;
          await delay(100);

          return bytes.subarray(start, end);
        },
      }),
    });

    assert.deepEqual(contents, { docs: 1, runs: { "": [11856757] } });
    assert.ok(reads > 8, `${reads} reads`);
  });

  test("a read that never answers is a stall", async () => {
    const reading = readZip({
      path: "ipg240102.zip",
      stallMs: 20,
      open: async () => ({ size: 1000, read: () => new Promise(() => {}) }),
    });

    await assert.rejects(reading, {
      name: "StallError",
      message: "reading the zip stalled, with no data read for 0.02s",
    });
  });

  test("an aborted signal ends it", async () => {
    const path = await zipFile({ file: "ipg240102.zip", docs: [ipgDoc("11856757")] });

    await assert.rejects(readZip({ path, signal: AbortSignal.abort() }), { name: "AbortError" });
  });
});

describe("splitterVersion", () => {
  test("is the installed package's", async () => {
    assert.equal(await splitterVersion(), "0.0.5");
  });
});
