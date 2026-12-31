// Turns the usual ways to write a US patent number into the one the index uses.

import { UsageError } from "../errors.mjs";

/** An application serial number, such as `14/123,456`: a series code, then six digits. */
const SERIAL_RE = /^(?:US)?\s*\d{1,2}\/\d{3},?\d{3}$/i;
/** `2001/0011382`, once cleaned. */
const SLASH_RE = /^(\d{4})\/(\d{1,7})([A-Z]\d?)?$/;
/** Digits with an optional prefix and kind code, once cleaned, with no leading zeros. */
const NUMBER_RE = /^(D|PP|RE|H|T)?0*([1-9]\d*)([A-Z]\d?)?$/;

/** Applications have been published since this year. */
const FIRST_PUBLICATION_YEAR = 2001;

/**
 * @typedef {object} PatentNumber
 * @property {string} number as USPTO writes it, with no padding
 * @property {import("../catalog.mjs").PatentType} type
 * @property {string | null} kind the input's kind code, which nothing checks
 */

/**
 * @param {{ year: string, serial: string, kind: string | undefined }} opts
 * @returns {PatentNumber | null} `null` when it can't be a publication number
 */
const publication = ({ year, serial, kind }) =>
  Number(year) >= FIRST_PUBLICATION_YEAR && Number(serial) > 0
    ? { number: `${year}${serial.padStart(7, "0")}`, type: "application", kind: kind ?? null }
    : null;

/**
 * @param {string} text the input, cleaned
 * @returns {PatentNumber | null}
 */
const parse = (text) => {
  const [, slashYear, slashSerial, slashKind] = SLASH_RE.exec(text) ?? [];
  if (slashYear && slashSerial) {
    return publication({ year: slashYear, serial: slashSerial, kind: slashKind });
  }

  const [, prefix = "", digits = "", kind] = NUMBER_RE.exec(text) ?? [];
  // A grant has 8 digits at most, so 10 or 11 are a publication's year and number.
  if (!prefix && (digits.length === 10 || digits.length === 11)) {
    return publication({ year: digits.slice(0, 4), serial: digits.slice(4), kind });
  }

  return digits.length >= 1 && digits.length <= 8
    ? { number: `${prefix}${digits}`, type: "grant", kind: kind ?? null }
    : null;
};

/**
 * Read a number as a person writes it. Case, spaces, commas, periods, hyphens, a leading `US`, and
 * leading zeros don't matter.
 *
 * @param {string} input
 * @returns {PatentNumber}
 * @throws {UsageError} when it isn't a US grant or publication number
 */
export const parseNumber = (input) => {
  if (SERIAL_RE.test(input.trim())) {
    throw new UsageError(
      `find: ${JSON.stringify(input)} is an application serial number, which the bulk files aren't numbered by; use the grant or publication number`,
    );
  }

  const parsed = parse(
    input
      .toUpperCase()
      .replace(/[\s,.-]/g, "")
      .replace(/^US/, ""),
  );
  if (!parsed) {
    throw new UsageError(
      `find: ${JSON.stringify(input)} isn't a US grant or application publication number`,
    );
  }

  return parsed;
};
