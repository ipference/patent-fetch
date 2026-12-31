// The index file: gzipped JSON lines, a header and then one line per zip, sorted by path.

import { posix } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

import { parseName } from "../catalog.mjs";
import { StopError } from "../errors.mjs";
import { isPrefix } from "./runs.mjs";

const pack = promisify(gzip);
const unpack = promisify(gunzip);

/** The format version this code reads and writes. */
const VERSION = 1;
const KEYS = ["zip", "sha256", "splitter", "docs", "runs"];
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * What the index says about one zip. Field order is the file's.
 *
 * @typedef {object} Entry
 * @property {string} zip its store path
 * @property {string} sha256 from its record
 * @property {string} splitter the `patent-splitter` version that read it
 * @property {number} docs how many patent documents it holds
 * @property {import("./runs.mjs").Runs} runs
 */

/** @typedef {Map<string, Entry>} Entries by store path */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** @param {unknown} value */
const isCount = (value) => Number.isSafeInteger(value) && Number(value) >= 0;

/**
 * @param {unknown} runs
 * @returns {boolean} whether it's prefixes to ascending runs that don't overlap
 */
const areRuns = (runs) =>
  isObject(runs) &&
  Object.entries(runs).every(([prefix, list]) => {
    if (!isPrefix(prefix) || !Array.isArray(list)) {
      return false;
    }

    let previous = 0;

    return list.every((/** @type {unknown} */ run) => {
      const [first, last, ...more] = Array.isArray(run) ? run : [run, run];
      const isRun =
        isCount(first) &&
        isCount(last) &&
        more.length === 0 &&
        first > previous &&
        (Array.isArray(run) ? last > first : true);
      previous = last;

      return isRun;
    });
  });

/**
 * @param {{ value: unknown, source: string }} opts
 * @returns {Entry | null} `value`, when it's a valid entry
 */
const entryOf = ({ value, source }) =>
  isObject(value) &&
  Object.keys(value).length === KEYS.length &&
  KEYS.every((key) => value[key] !== undefined) &&
  typeof value.zip === "string" &&
  value.zip.startsWith(`${source}/`) &&
  parseName(posix.basename(value.zip)) !== null &&
  typeof value.sha256 === "string" &&
  SHA256_RE.test(value.sha256) &&
  typeof value.splitter === "string" &&
  value.splitter !== "" &&
  isCount(value.docs) &&
  areRuns(value.runs)
    ? /** @type {Entry} */ (/** @type {unknown} */ (value))
    : null;

/**
 * @param {string} line
 * @returns {unknown} `undefined` when it isn't JSON
 */
const parseLine = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

/**
 * @param {{ bytes: Buffer, source: string, where: string }} opts `where` names the file in errors
 * @returns {Promise<Entries>}
 * @throws {StopError} when it isn't valid, or its version isn't known
 */
export const parseIndex = async ({ bytes, source, where }) => {
  /** @param {string} why */
  const damaged = (why) =>
    new StopError(
      `${where}: not a valid patent index (${why}); delete the file and run \`patent-fetch index\` to build it again`,
    );

  /** @type {string} */
  let text;
  try {
    text = (await unpack(bytes)).toString("utf8");
  } catch (err) {
    throw damaged(/** @type {Error} */ (err).message);
  }

  const [head = "", ...lines] = text.replace(/\n$/, "").split("\n");
  const header = parseLine(head);
  if (!isObject(header) || !Number.isSafeInteger(header.v) || Number(header.v) < 1) {
    throw damaged("line 1 isn't a header");
  }
  if (header.v !== VERSION) {
    throw new StopError(
      `${where}: index format ${header.v} is newer than this patent-fetch reads (${VERSION}); upgrade patent-fetch`,
    );
  }
  if (header.source !== source) {
    throw damaged(`line 1 isn't for ${source}`);
  }

  /** @type {Entries} */
  const entries = new Map();
  for (const [i, line] of lines.entries()) {
    const entry = entryOf({ value: parseLine(line), source });
    if (!entry || entries.has(entry.zip)) {
      throw damaged(`line ${i + 2} isn't a valid entry`);
    }

    entries.set(entry.zip, entry);
  }

  return entries;
};

/**
 * @param {{ source: string, entries: Iterable<Entry> }} opts entries in any order
 * @returns {Promise<Buffer>} the same bytes for the same entries
 */
export const formatIndex = ({ source, entries }) => {
  const lines = [...entries]
    .toSorted((a, b) => (a.zip < b.zip ? -1 : 1))
    .map(({ zip, sha256, splitter, docs, runs }) =>
      JSON.stringify({ zip, sha256, splitter, docs, runs }),
    );

  return pack(`${[JSON.stringify({ v: VERSION, source }), ...lines].join("\n")}\n`, { level: 9 });
};
