import { REVISIONS } from "./catalog-data.mjs";
import { addDays, dayOfYear, isDay, weekday } from "./dates.mjs";

/** @typedef {"grant" | "application"} PatentType */

/**
 * A run of weeks with one product and one file name rule.
 *
 * @typedef {object} Era
 * @property {string} product ODP product id
 * @property {string} first date of the first week
 * @property {string} [last] date of the last week; open-ended when missing
 * @property {(date: string) => string} name file name for a week
 */

/**
 * One bulk file in the catalog.
 *
 * @typedef {object} CatalogFile
 * @property {string} date `YYYY-MM-DD` week date, from the file name
 * @property {string} product
 * @property {string} file
 * @property {string | null} revision `r1`, `r2`, or `null` for an original
 * @property {string} path `{product}/{year}/{file}`
 */

/** @param {string} date */
const yymmdd = (date) => date.slice(2).replaceAll("-", "");

/** @param {string} date */
const apsWeek = (date) => String(Math.ceil(dayOfYear(date) / 7)).padStart(2, "0");

/** @type {Record<PatentType, [Era, ...Era[]]>} */
export const ERAS = {
  grant: [
    {
      product: "PTGRAPS",
      first: "1976-01-06",
      last: "2001-12-25",
      name: (date) => `pftaps${date.replaceAll("-", "")}_wk${apsWeek(date)}.zip`,
    },
    {
      product: "PTGRXML",
      first: "2002-01-01",
      last: "2004-12-28",
      name: (date) => `pg${yymmdd(date)}.zip`,
    },
    { product: "PTGRXML", first: "2005-01-04", name: (date) => `ipg${yymmdd(date)}.zip` },
  ],
  application: [
    {
      product: "APPXML",
      first: "2001-03-15",
      last: "2004-12-30",
      name: (date) => `pa${yymmdd(date)}.zip`,
    },
    { product: "APPXML", first: "2005-01-06", name: (date) => `ipa${yymmdd(date)}.zip` },
  ],
};

/**
 * Revision file names keyed by their original's file name, `r1` before `r2`. A loop, not
 * `Map.groupBy`, which Node 20 lacks.
 *
 * @type {Map<string, string[]>}
 */
const REVISIONS_BY_FILE = new Map();
for (const file of REVISIONS) {
  const original = file.replace(/_r\d+\.zip$/, ".zip");
  REVISIONS_BY_FILE.set(original, [...(REVISIONS_BY_FILE.get(original) ?? []), file]);
}

/**
 * Week dates from `first`, stepping 7 days, that fall in `from`..`to`.
 *
 * @param {{ first: string, from: string, to: string }} opts
 */
const weeks = ({ first, from, to }) => {
  const offset = (weekday(first) - weekday(from) + 7) % 7;
  const start = from <= first ? first : addDays({ date: from, days: offset });
  const dates = [];
  for (let date = start; date <= to; date = addDays({ date, days: 7 })) {
    dates.push(date);
  }

  return dates;
};

/**
 * Catalog files for a type whose week falls in `from`..`to`, by date, each original followed by its
 * known revisions.
 *
 * @param {{ type: PatentType, from: string, to: string }} opts
 * @returns {CatalogFile[]}
 */
export const catalogFiles = ({ type, from, to }) =>
  ERAS[type].flatMap(({ product, first, last, name }) =>
    weeks({ first, from, to: last && last < to ? last : to }).flatMap((date) => {
      const original = name(date);
      const folder = `${product}/${date.slice(0, 4)}`;

      return [original, ...(REVISIONS_BY_FILE.get(original) ?? [])].map((file) => ({
        date,
        product,
        file,
        revision: /_(r\d+)\.zip$/.exec(file)?.[1] ?? null,
        path: `${folder}/${file}`,
      }));
    }),
  );

/** @param {CatalogFile} file a revision */
const revisionNumber = (file) => Number(file.revision?.slice(1));

/**
 * Sort order for revisions: by date, then revision number.
 *
 * @param {CatalogFile} a
 * @param {CatalogFile} b
 * @returns {number}
 */
export const compareRevisions = (a, b) =>
  a.date.localeCompare(b.date) || revisionNumber(a) - revisionNumber(b);

/**
 * Revisions among `names`, a product's listed or stored file names, that the catalog lacks, for its
 * weeks in `from`..`to`: by date, then revision number. Each sits in its original's folder.
 *
 * @param {{
 *   type: PatentType,
 *   from: string,
 *   to: string,
 *   product: string,
 *   names: Iterable<string>,
 * }} opts
 * @returns {CatalogFile[]}
 */
export const newRevisions = ({ type, from, to, product, names }) => {
  const files = catalogFiles({ type, from, to }).filter((f) => f.product === product);
  const known = new Set(files.map((f) => f.file));
  const originals = new Map(files.filter((f) => f.revision === null).map((f) => [f.file, f]));

  return [...names]
    .flatMap((file) => {
      const m = /^(.*)_(r\d+)\.zip$/.exec(file);
      const original = m && originals.get(`${m[1]}.zip`);
      if (!original || !m[2] || known.has(file)) {
        return [];
      }

      const folder = original.path.slice(0, -original.file.length);

      return [{ ...original, file, revision: m[2], path: `${folder}${file}` }];
    })
    .sort(compareRevisions);
};

/** The week date in a catalog file name: `pftapsYYYYMMDD_wkNN` or `(i)pg`/`(i)pa` + `YYMMDD`. */
const NAME_DATE_RE =
  /^(?:pftaps(\d{4})(\d{2})(\d{2})_wk\d{2}|i?p[ga](\d{2})(\d{2})(\d{2}))(?:_r(\d+))?\.zip$/;

/**
 * Read a weekly file's name, whether or not the catalog has the file.
 *
 * @param {string} file
 * @returns {{ date: string, revision: number } | null} its week, and its revision number, 0 for an
 *   original. `null` when it isn't a weekly file's name
 */
export const parseName = (file) => {
  const m = NAME_DATE_RE.exec(file);
  const date = m?.[1] ? `${m[1]}-${m[2]}-${m[3]}` : m?.[4] ? `20${m[4]}-${m[5]}-${m[6]}` : null;

  return date && isDay(date) ? { date, revision: Number(m?.[7] ?? 0) } : null;
};

/** @type {Readonly<Record<string, PatentType>>} each ODP product's type */
export const TYPE_BY_PRODUCT = { PTGRAPS: "grant", PTGRXML: "grant", APPXML: "application" };

/**
 * Find a catalog file's listing path from its product and file name.
 *
 * @param {{ product: string, file: string }} opts
 * @returns {string | null} `{product}/{year}/{file}`, or `null` when the catalog doesn't have it
 */
export const catalogPath = ({ product, file }) => {
  const type = TYPE_BY_PRODUCT[product];
  const week = parseName(file);

  if (!type || !week) {
    return null;
  }

  const { date } = week;
  const match = catalogFiles({ type, from: date, to: date }).find(
    (f) => f.product === product && f.file === file,
  );

  return match?.path ?? null;
};
