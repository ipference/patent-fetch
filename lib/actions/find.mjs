// Look patent numbers up in each store's index. Opens no zip.

import { posix } from "node:path";

import { parseName } from "../catalog.mjs";
import { StopError } from "../errors.mjs";
import { STALL_MS } from "../odp.mjs";
import { loadIndex } from "../patent-index/load.mjs";
import { parseNumber } from "../patent-index/numbers.mjs";
import { holds, numberParts, runBounds } from "../patent-index/runs.mjs";
import { noProgress } from "../progress.mjs";
import { openStores, storeLocations } from "../store/stores.mjs";

/** @typedef {import("../patent-index/runs.mjs").NumberParts} NumberParts */
/** @typedef {import("../patent-index/numbers.mjs").PatentNumber} PatentNumber */

/**
 * One zip that holds a number. Field order is the output order.
 *
 * @typedef {object} Copy
 * @property {string} zip its store path
 * @property {string} date its week
 * @property {string | null} revision `r1`, `r2`, or `null` for an original
 * @property {string} sha256
 * @property {string[]} stores the location of each store that holds it, in the run's order
 */

/**
 * One number's result. Field order is the output order.
 *
 * @typedef {object} Found
 * @property {string} input
 * @property {string} number as USPTO writes it, with no padding
 * @property {import("../catalog.mjs").PatentType} type
 * @property {"found" | "gap" | "outside"} status
 * @property {Copy[]} copies best first
 * @property {string[]} absentFrom newer zips of a copy's week that lack the number
 */

/**
 * A zip as indexed: the same path and bytes in one or more stores.
 *
 * @typedef {object} Indexed
 * @property {string} zip
 * @property {string} original the store path of the week's original
 * @property {string} date
 * @property {number} revision 0 for an original
 * @property {string} sha256
 * @property {string[]} stores
 * @property {import("../patent-index/runs.mjs").Runs[]} runs each store's
 */

const SOURCE = "uspto";

/** Publication numbers are the year, then this many digits. */
const PUBLICATION_SERIAL = 10_000_000;

/** Grant numbers are all below this, and publication numbers above it. */
const FIRST_PUBLICATION = 1_000_000_000;

/**
 * By week, earliest first, then by revision, highest first.
 *
 * @param {Indexed} a
 * @param {Indexed} b
 */
const compareIndexed = (a, b) =>
  a.date.localeCompare(b.date) || a.original.localeCompare(b.original) || b.revision - a.revision;

/**
 * @param {{ location: string, entries: import("../patent-index/format.mjs").Entries }[]} indexes in
 *   the run's order
 * @returns {Indexed[]} in the order copies are listed
 */
const mergeIndexes = (indexes) => {
  /** @type {Map<string, Indexed>} */
  const merged = new Map();
  for (const { location, entries } of indexes) {
    for (const { zip, sha256, runs } of entries.values()) {
      const key = `${zip} ${sha256}`;
      const known = merged.get(key);
      const week = parseName(posix.basename(zip));
      if (known) {
        known.stores.push(location);
        known.runs.push(runs);
      } else if (week) {
        const original = zip.replace(/_r\d+\.zip$/, ".zip");
        merged.set(key, { zip, original, ...week, sha256, stores: [location], runs: [runs] });
      }
    }
  }

  return [...merged.values()].toSorted(compareIndexed);
};

/**
 * @param {{ indexed: Indexed[], type: PatentNumber["type"] } & NumberParts} opts
 * @returns {"gap" | "outside"} `gap` when indexed numbers of the same kind are on both sides: the
 *   same prefix, and for a publication the same year
 */
const missingStatus = ({ indexed, type, prefix, value }) => {
  const year = Math.floor(value / PUBLICATION_SERIAL);
  const [min, max] =
    type === "application"
      ? [year * PUBLICATION_SERIAL, (year + 1) * PUBLICATION_SERIAL - 1]
      : [1, FIRST_PUBLICATION - 1];
  let isBelow = false;
  let isAbove = false;
  for (const { runs } of indexed) {
    for (const run of runs.flatMap((r) => r[prefix] ?? [])) {
      const [first, last] = runBounds(run);
      if (first >= min && last <= max) {
        isBelow ||= last < value;
        isAbove ||= first > value;
      }
    }
  }

  return isBelow && isAbove ? "gap" : "outside";
};

/**
 * @param {{ indexed: Indexed[], number: string }} opts `indexed` in the order copies are listed
 * @returns {{ copies: Copy[], absentFrom: string[] }}
 */
const lookUp = ({ indexed, number }) => {
  const parts = numberParts(number);
  const holding = new Set(
    indexed.filter(({ runs }) => runs.some((r) => holds({ runs: r, ...parts }))),
  );

  /** @type {Map<string, number>} each copy's week, to its newest revision that holds the number */
  const newest = new Map();
  for (const { original, revision } of holding) {
    newest.set(original, Math.max(revision, newest.get(original) ?? 0));
  }

  const absent = indexed.filter((i) => {
    const holder = newest.get(i.original);

    return holder !== undefined && i.revision > holder;
  });

  return {
    copies: [...holding].map(({ zip, date, revision, sha256, stores }) => ({
      zip,
      date,
      revision: revision === 0 ? null : `r${revision}`,
      sha256,
      stores,
    })),
    absentFrom: [...new Set(absent.map(({ zip }) => zip))],
  };
};

/** What each status can mean, for stderr. */
const MEANING = {
  gap: "it's in a gap between indexed numbers, so it may be withdrawn, never issued, or in a zip that isn't indexed",
  outside: "it's outside the numbers indexed so far",
};

/**
 * Find which zips hold each number.
 *
 * @param {{
 *   numbers: string[],
 *   stores?: string[],
 *   storeDir?: string,
 *   env: Record<string, string | undefined>,
 *   warn: (message: string) => void,
 *   progress?: (event: import("../progress.mjs").ProgressEvent) => void,
 *   open?: typeof import("../store/registry.mjs").openStore,
 * }} opts `numbers` are as the user wrote them. `stores` is each `--store`, and `storeDir` is
 *   `--store-dir`. `open` is for tests
 * @returns {Promise<{ results: Found[], complete: boolean }>} one result per number, in order, and
 *   whether every one was found
 * @throws {import("../errors.mjs").UsageError} for a number it can't read, before any store is read
 * @throws {StopError} when an index can't be read, or no store has one
 */
export const find = async ({
  numbers,
  stores,
  storeDir,
  env,
  warn,
  progress = noProgress,
  open,
}) => {
  const wanted = numbers.map((input) => ({ input, ...parseNumber(input) }));
  const opened = await openStores({
    locations: storeLocations({ stores, storeDir, env }),
    env,
    open,
    progress,
  });

  const indexes = [];
  const without = [];
  for (const store of opened) {
    const found = await loadIndex({ store, source: SOURCE, stallMs: STALL_MS });
    if (found) {
      indexes.push({ location: store.location, entries: found.entries });
    } else {
      without.push(store.location);
    }
  }
  if (indexes.length === 0) {
    throw new StopError(
      `no patent index in ${without.join(" or ")}; run \`patent-fetch index\` to build one (a store with no weekly zips doesn't get one)`,
    );
  }
  for (const location of without) {
    warn(`${location}: no patent index, so it wasn't searched; run \`patent-fetch index\``);
  }

  const indexed = mergeIndexes(indexes);
  const results = wanted.map(({ input, number, type, kind }) => {
    const { copies, absentFrom } = lookUp({ indexed, number });
    /** @type {Found["status"]} */
    const status =
      copies.length > 0 ? "found" : missingStatus({ indexed, type, ...numberParts(number) });

    if (kind) {
      warn(`${input}: the kind code ${kind} wasn't checked; the index doesn't hold them`);
    }
    if (status !== "found") {
      warn(
        `${input}: not found; ${MEANING[status]}; \`patent-fetch index --check\` shows zips not yet indexed`,
      );
    }

    return { input, number, type, status, copies, absentFrom };
  });

  return { results, complete: results.every(({ status }) => status === "found") };
};
