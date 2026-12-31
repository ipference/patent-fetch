import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseNumber } from "../lib/patent-index/numbers.mjs";

describe("parseNumber", () => {
  /**
   * @param {Record<string, string>} forms input to number
   * @param {"grant" | "application"} type
   */
  const reads = (forms, type) => {
    for (const [input, number] of Object.entries(forms)) {
      const parsed = parseNumber(input);
      assert.deepEqual([parsed.number, parsed.type], [number, type], input);
    }
  };

  test("utility grants", () => {
    reads(
      {
        "11,641,973": "11641973",
        "US 11641973 B2": "11641973",
        "US-11641973-B2": "11641973",
        us11641973b2: "11641973",
        " 11641973 ": "11641973",
        "04703433": "4703433",
        "00011641973": "11641973",
        1: "1",
      },
      "grant",
    );
  });

  test("grants with a prefix", () => {
    reads(
      {
        D0452599: "D452599",
        "USD452,599S1": "D452599",
        "Re. 28,671": "RE28671",
        USRE28671E: "RE28671",
        USPP12345P2: "PP12345",
        H0002000: "H2000",
        T964006: "T964006",
        "T964,006 I4": "T964006",
      },
      "grant",
    );
  });

  test("application publications", () => {
    reads(
      {
        "2001/0011382": "20010011382",
        "2001/11382": "20010011382",
        "US 2001/0011382 A1": "20010011382",
        US20010011382A1: "20010011382",
        "US-2001-0011382-A1": "20010011382",
        US2001011382A1: "20010011382",
        2001011382: "20010011382",
      },
      "application",
    );
  });

  test("the kind code is kept apart", () => {
    assert.equal(parseNumber("US11641973B1").kind, "B1");
    assert.equal(parseNumber("RE28671E").kind, "E");
    assert.equal(parseNumber("2001/0011382A1").kind, "A1");
    assert.equal(parseNumber("11641973").kind, null);
  });

  test("an application serial number says what to use instead", () => {
    for (const input of [
      "14/123,456",
      "14/123456",
      "US 14/123,456",
      "8/123,456",
      "14 / 123,456",
      "14/123.456",
      "US-14/123,456",
      "u.s. 14/123 456",
    ]) {
      assert.throws(() => parseNumber(input), {
        name: "UsageError",
        message: `find: ${JSON.stringify(input)} is an application serial number, which the bulk files aren't numbered by; use the grant or publication number`,
      });
    }
  });

  test("anything else is refused, naming the input", () => {
    for (const input of [
      "",
      "abc",
      "EP1234567B1",
      "D0",
      "0",
      "123456789",
      "123456789012",
      "D1234567890",
      "19990011382",
      "20010000000",
      "1999/0011382",
      "2001/00113822",
      "11641973B22",
      "US",
    ]) {
      assert.throws(
        () => parseNumber(input),
        {
          name: "UsageError",
          message: `find: ${JSON.stringify(input)} isn't a US grant or application publication number`,
        },
        input,
      );
    }
  });
});
