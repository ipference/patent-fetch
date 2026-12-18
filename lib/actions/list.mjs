import { SNAPSHOT_DATE } from "../catalog-data.mjs";
import { ERAS, catalogFiles } from "../catalog.mjs";
import { parseBound } from "../dates.mjs";
import { UsageError } from "../errors.mjs";
import { apiUrl, webUrl } from "../urls.mjs";

/** @typedef {import("../catalog.mjs").PatentType} PatentType */

/**
 * One listed file. Field order is the output order.
 *
 * @typedef {object} ListRow
 * @property {string} date `YYYY-MM-DD`
 * @property {PatentType} type
 * @property {string} country
 * @property {string} product
 * @property {string} file
 * @property {string | null} revision
 * @property {string} webUrl
 * @property {string} apiUrl
 */

/**
 * @param {string} type
 * @returns {type is PatentType}
 */
const isPatentType = (type) => Object.hasOwn(ERAS, type);

/**
 * Resolve `--year`, or `--from` and `--to`, to inclusive `YYYY-MM-DD` bounds. A missing `--from`
 * is `first`, the type's first week, and a missing `--to` is `today`.
 *
 * @param {{ year?: string, from?: string, to?: string, first: string, today: string }} opts
 * @returns {{ start: string, end: string }}
 */
const parseRange = ({ year, from, to, first, today }) => {
  if (year !== undefined) {
    if (from !== undefined || to !== undefined) {
      throw new UsageError("--year: use --year or --from/--to, not both");
    }
    if (!/^\d{4}$/.test(year)) {
      throw new UsageError(`--year: invalid year "${year}" (use YYYY)`);
    }

    return {
      start: parseBound({ value: year, flag: "--year", bound: "from" }),
      end: parseBound({ value: year, flag: "--year", bound: "to" }),
    };
  }

  const start =
    from === undefined ? first : parseBound({ value: from, flag: "--from", bound: "from" });
  const end = to === undefined ? today : parseBound({ value: to, flag: "--to", bound: "to" });
  if (from !== undefined && to !== undefined && start > end) {
    throw new UsageError(`--from: ${start} is after --to (${end})`);
  }

  return { start, end };
};

/** @typedef {{ rows: ListRow[], notices: string[], snapshotNotice?: string }} Listed */

/**
 * @param {{ type: PatentType, year?: string, from?: string, to?: string, today: string }} opts
 * @returns {Listed}
 */
const listType = ({ type, year, from, to, today }) => {
  const first = ERAS[type][0].first;
  const { start, end } = parseRange({ year, from, to, first, today });
  if (start > today) {
    return { rows: [], notices: [`range starts after today (${today})`] };
  }

  const last = end < today ? end : today;
  const rows = catalogFiles({ type, from: start, to: last }).map((f) => ({
    date: f.date,
    type,
    country: "US",
    product: f.product,
    file: f.file,
    revision: f.revision,
    webUrl: webUrl(f.path),
    apiUrl: apiUrl(f.path),
  }));

  const snapshotNotice =
    last > SNAPSHOT_DATE
      ? `revisions posted after the catalog snapshot (${SNAPSHOT_DATE}) aren't known`
      : undefined;
  const notices = snapshotNotice ? [snapshotNotice] : [];
  if (rows.length === 0) {
    notices.push(
      last < first
        ? `no ${type} files in range; ${type}s start on ${first}`
        : `no ${type} files from ${start} to ${last}`,
    );
  }

  return { rows, notices, ...(snapshotNotice && { snapshotNotice }) };
};

/**
 * List the weekly bulk files for a type and date range, from the built-in catalog. Makes no
 * network calls. Type `all` lists grants, then applications.
 *
 * @param {{
 *   type?: string,
 *   country?: string,
 *   year?: string,
 *   from?: string,
 *   to?: string,
 *   today: string,
 * }} opts `today` is the UTC date the range is clamped to
 * @returns {Listed} notices are for the user, not the results; `snapshotNotice` is the one of them
 *   about the catalog's snapshot, so a caller can leave it out
 * @throws {UsageError} for a bad type, country, or range
 */
export const list = ({ type = "grant", country = "US", year, from, to, today }) => {
  if (type !== "all" && !isPatentType(type)) {
    throw new UsageError(`--type: must be grant, application, or all, got "${type}"`);
  }
  if (country.toUpperCase() !== "US") {
    throw new UsageError(`--country: only US is supported, got "${country}"`);
  }

  if (type !== "all") {
    return listType({ type, year, from, to, today });
  }

  const parts = [
    listType({ type: "grant", year, from, to, today }),
    listType({ type: "application", year, from, to, today }),
  ];
  const snapshotNotice = parts.find((p) => p.snapshotNotice)?.snapshotNotice;

  return {
    rows: parts.flatMap((p) => p.rows),
    notices: [...new Set(parts.flatMap((p) => p.notices))],
    ...(snapshotNotice && { snapshotNotice }),
  };
};
