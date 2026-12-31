// Dates are `YYYY-MM-DD` strings for UTC calendar days, so the local time zone never shifts them.

import { UsageError } from "./errors.mjs";

const DAY_MS = 86_400_000;
const BOUND_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

/** @param {number} ms */
const toDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * `Date.UTC`, minus its quirk of reading years 0-99 as 1900-1999.
 *
 * @param {{ year: number, month: number, day: number }} opts `month` is 1-12; `day` 0 is the last
 *   day of the month before
 */
const utcMs = ({ year, month, day }) => new Date(0).setUTCFullYear(year, month - 1, day);

/** @param {{ year: number, month: number }} opts `month` is 1-12 */
const daysInMonth = ({ year, month }) =>
  new Date(utcMs({ year, month: month + 1, day: 0 })).getUTCDate();

/**
 * Parse `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` as the first (`from`) or last (`to`) day it covers.
 *
 * @param {{ value: string, flag: string, bound: "from" | "to" }} opts
 * @returns {string} `YYYY-MM-DD`
 * @throws {UsageError} naming `flag` when `value` isn't a valid date
 */
export const parseBound = ({ value, flag, bound }) => {
  const match = BOUND_RE.exec(value);
  const year = Number(match?.[1]);
  const month = match?.[2] ? Number(match[2]) : bound === "from" ? 1 : 12;
  const lastDay = daysInMonth({ year, month });
  const day = match?.[3] ? Number(match[3]) : bound === "from" ? 1 : lastDay;

  if (!match || month < 1 || month > 12 || day < 1 || day > lastDay) {
    throw new UsageError(`${flag}: invalid date "${value}" (use YYYY, YYYY-MM, or YYYY-MM-DD)`);
  }

  return toDate(utcMs({ year, month, day }));
};

/**
 * @param {{ date: string, days: number }} opts
 * @returns {string} `YYYY-MM-DD`
 */
export const addDays = ({ date, days }) => toDate(Date.parse(date) + days * DAY_MS);

/**
 * @param {string} date `YYYY-MM-DD`
 * @returns {number} 0 (Sunday) to 6 (Saturday)
 */
export const weekday = (date) => new Date(date).getUTCDay();

/**
 * @param {string} date `YYYY-MM-DD`
 * @returns {number} 1 to 366
 */
export const dayOfYear = (date) =>
  (Date.parse(date) - utcMs({ year: Number(date.slice(0, 4)), month: 1, day: 1 })) / DAY_MS + 1;

/**
 * @param {string} text in the form `YYYY-MM-DD`
 * @returns {boolean} whether it's a real calendar day
 */
export const isDay = (text) => {
  const ms = Date.parse(text);

  return !Number.isNaN(ms) && toDate(ms) === text;
};

/** @returns {string} today's UTC date, `YYYY-MM-DD` */
export const todayUtc = () => toDate(Date.now());

// Timestamps are UTC `YYYY-MM-DDTHH:mm:ss.sssZ` strings, as `Date.prototype.toISOString` returns,
// so a plain string comparison is chronological.

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DURATION_RE = /^(\d+)(s|m|h)$/;
const DURATION_MS = { s: 1000, m: 60_000, h: 3_600_000 };

/** @param {number} ms */
const toTimestamp = (ms) => new Date(ms).toISOString();

/**
 * @param {unknown} value
 * @returns {value is string} true for a real UTC `YYYY-MM-DDTHH:mm:ss.sssZ` time
 */
export const isTimestamp = (value) =>
  typeof value === "string" &&
  TIMESTAMP_RE.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  toTimestamp(Date.parse(value)) === value;

/** @returns {string} the current time as a timestamp */
export const nowUtc = () => toTimestamp(Date.now());

/**
 * @param {{ from: string, to: string }} opts timestamps
 * @returns {number} milliseconds from `from` to `to`
 */
export const elapsedMs = ({ from, to }) => Date.parse(to) - Date.parse(from);

/**
 * @param {{ from: string, to: string }} opts timestamps
 * @returns {number} whole days from `from` to `to`
 */
export const elapsedDays = ({ from, to }) => Math.floor(elapsedMs({ from, to }) / DAY_MS);

/**
 * Start of the count window: the earlier of 365 days before `now` and Jan 1 00:00 UTC of `now`'s
 * year. It covers both a rolling-year and a calendar-year reading of a yearly limit.
 *
 * @param {string} now timestamp
 * @returns {string} timestamp
 */
export const yearWindowStart = (now) => {
  const rolling = toTimestamp(Date.parse(now) - 365 * DAY_MS);
  const calendar = toTimestamp(utcMs({ year: Number(now.slice(0, 4)), month: 1, day: 1 }));

  return rolling < calendar ? rolling : calendar;
};

/**
 * @param {string} at timestamp
 * @returns {string} the first Sunday 00:00 UTC strictly after `at`, as a timestamp
 */
export const nextResetAfter = (at) => {
  const day = at.slice(0, 10);

  return `${addDays({ date: day, days: 7 - weekday(day) })}T00:00:00.000Z`;
};

/**
 * @param {string} at timestamp
 * @returns {string} `YYYY-MM-DD` of the Sunday that starts `at`'s reset week
 */
export const resetWeek = (at) => {
  const day = at.slice(0, 10);

  return addDays({ date: day, days: -weekday(day) });
};

/**
 * @param {string} at timestamp
 * @returns {string} `YYYYMMDDTHHmmssZ`, for ids that sort by time
 */
export const compactTimestamp = (at) => `${at.slice(0, 19).replaceAll(/[-:]/g, "")}Z`;

/**
 * @param {string} at timestamp
 * @returns {string} `YYYY-MM-DDTHH:mm:ssZ`, the time to the second, for log lines
 */
export const secondTimestamp = (at) => `${at.slice(0, 19)}Z`;

/**
 * Parse a duration such as `90s`, `30m`, or `2h`.
 *
 * @param {{ value: string, flag: string }} opts
 * @returns {number} milliseconds
 * @throws {UsageError} naming `flag` when `value` isn't a duration
 */
export const parseDuration = ({ value, flag }) => {
  const match = DURATION_RE.exec(value);
  const unit = /** @type {keyof typeof DURATION_MS | undefined} */ (match?.[2]);

  if (!match || !unit) {
    throw new UsageError(`${flag}: invalid duration "${value}" (use a number and s, m, or h)`);
  }

  return Number(match[1]) * DURATION_MS[unit];
};
