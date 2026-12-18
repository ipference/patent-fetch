// The download run: for each file in range, probe the store, judge it, and adopt, download, or
// flag it. Every quota-spending step is check, then reserve, then send, and any surprise stops.

import { mkdir, rename, rm, stat as statFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { SNAPSHOT_DATE } from "../catalog-data.mjs";
import { TYPE_BY_PRODUCT, catalogPath, compareRevisions, newRevisions } from "../catalog.mjs";
import { nowUtc, parseDuration } from "../dates.mjs";
import { SourceMismatchError, StopError, UsageError } from "../errors.mjs";
import { badCopies, badKey, blockState, openLedger, recordBad, recordBlock } from "../ledger.mjs";
import { ledgerNotices, ledgerSetting } from "../ledger/enabled.mjs";
import { resolveHost } from "../ledger/host.mjs";
import { describeLink, manualLink } from "../ledger/link.mjs";
import { acquireLock, parseOnBusy } from "../ledger/lock.mjs";
import { policyFor } from "../ledger/policy.mjs";
import { withRun } from "../ledger/run.mjs";
import { noProgress } from "../progress.mjs";
import { StallError } from "../stall.mjs";
import {
  ListingQuotaError,
  ODP_API_BASE,
  STALL_MS,
  download as fetchFile,
  fetchListing,
  uriProblem,
  PAGE_GAP_MS,
} from "../odp.mjs";
import { hashFile } from "../store/disk.mjs";
import { judge, needsListing } from "../store/judge.mjs";
import { recordPath, storePath } from "../store/layout.mjs";
import { readRecord, writeRecord } from "../store/record.mjs";
import { openStore } from "../store/registry.mjs";
import { openStores, stagingDirFor, storeLocations } from "../store/stores.mjs";
import { freeSpace, partPath, removePart } from "../store/staging.mjs";
import { stopMessage, withStop } from "../stop.mjs";
import { MANUAL_DOWNLOAD_DOCS_URL } from "../urls.mjs";
import { checkFull } from "../zip.mjs";
import { list } from "./list.mjs";

/** @typedef {import("../ledger.mjs").Ledger} Ledger */
/** @typedef {import("../ledger/run.mjs").Attempt} Attempt */
/** @typedef {import("../odp.mjs").ListingEntry} ListingEntry */
/** @typedef {import("../odp.mjs").Downloaded} Downloaded */
/** @typedef {import("../stop.mjs").Stop} Stop */
/** @typedef {import("../progress.mjs").ProgressEvent} ProgressEvent */
/** @typedef {import("../store/store.mjs").Store} Store */
/** @typedef {import("../store/store.mjs").Probe} Probe */
/** @typedef {import("../store/record.mjs").FileRecord} FileRecord */
/** @typedef {import("../store/judge.mjs").BadReason} BadReason */
/** @typedef {import("../catalog.mjs").PatentType} PatentType */
/** @typedef {import("../catalog.mjs").CatalogFile} CatalogFile */

/**
 * @typedef {"held" | "adopted" | "downloaded" | "copied" | "missing" | "adoptable" | "bad" | "refused" | "skipped"} FileState
 */

/**
 * One file's result. Field order is the output order.
 *
 * @typedef {object} FileResult
 * @property {string} date
 * @property {string} product
 * @property {string} file
 * @property {string} path the store path, relative to the store
 * @property {FileState} state
 * @property {string} [reason]
 */

/** The environment variable that holds the API key. */
export const KEY_ENV = "USPTO_API_KEY";

/** Refusals that mean the file is at its yearly cap, so the way forward is a manual download. */
const CAPPED = new Set(["quota-cap", "likely-capped"]);

/**
 * The longest `--stall-timeout`. Node fires a timer longer than about 24.8 days after 1 ms, so a
 * bound is needed; a day is far past any useful value.
 */
const MAX_STALL_MS = 24 * 3_600_000;

/** Download requests start at least this far apart. */
export const DOWNLOAD_GAP_MS = 5000;

/** The order states are counted in the summary. */
const STATES = /** @type {const} */ ([
  "downloaded",
  "copied",
  "adopted",
  "held",
  "adoptable",
  "missing",
  "bad",
  "refused",
  "skipped",
]);

const DONE = new Set(["held", "adopted", "downloaded", "copied"]);

/**
 * @param {FileState[]} states
 * @returns {string} counts by state, such as `2 downloaded, 50 held, 1 bad`
 */
export const summarize = (states) => {
  const parts = STATES.flatMap((state) => {
    const n = states.filter((s) => s === state).length;
    return n > 0 ? [`${n} ${state}`] : [];
  });

  return parts.length > 0 ? parts.join(", ") : "0 files";
};

/**
 * @param {Downloaded} outcome
 * @returns {string}
 */
const describeOutcome = ({ result, detail }) => {
  const why =
    detail.reason ?? (detail.status === undefined ? detail.error : `HTTP ${detail.status}`);

  return why === undefined ? `"${result}"` : `"${result}" (${why})`;
};

/**
 * @param {{ file: string, detail: Record<string, unknown>, ledgerOn: boolean }} opts a `stalled`
 *   outcome's `detail`
 * @returns {string} the message that stops the run
 */
const describeStall = ({ file, detail, ledgerOn }) => {
  const from = detail.leg === "signed" ? "the signed URL" : "the API";
  const next = ledgerOn
    ? "the attempt counts, so pass --allow-repeat to try it again"
    : "run again to try it again";

  if (detail.stage === "check") {
    const stall = new StallError({ what: "zip check", stallMs: Number(detail.stallMs) });

    return `${file}: ${stall.message}; deleted the partial file and stopped the run; ${next}`;
  }

  return `${file}: download stalled, with no data from ${from} for ${Number(detail.stallMs) / 1000}s after ${detail.bytes} bytes; deleted the partial file and stopped the run; ${next}`;
};

/**
 * Read a saved file for adoption, stopping the run on a stall and leaving the file in place.
 *
 * @template T
 * @param {{ file: string, read: () => Promise<T> }} opts
 * @returns {Promise<T>}
 * @throws {StopError} when the read stalls
 */
const adoptRead = async ({ file, read }) => {
  try {
    return await read();
  } catch (err) {
    if (err instanceof StallError) {
      throw new StopError(
        `${file}: ${err.message}; left the file in place and stopped the run; run again to check it again`,
      );
    }

    throw err;
  }
};

/**
 * Check a copy pulled into staging against its record: size, then sha256, then the full zip test,
 * each read only once the last passed. A failed read deletes the copy, and a stalled one stops the
 * run.
 *
 * @param {{
 *   file: string,
 *   path: string,
 *   record: FileRecord,
 *   size: () => Promise<number>,
 *   sha256: () => Promise<string>,
 *   zip: () => Promise<import("../zip.mjs").ZipCheck>,
 * }} opts `path` is the staged copy
 * @returns {Promise<{ reason: BadReason, detail: string } | null>} what's wrong, or null
 * @throws {StopError} when a read stalls
 */
const pulledProblem = async ({ file, path, record, size, sha256, zip }) => {
  try {
    const bytes = await size();
    if (bytes !== record.filesize) {
      return { reason: "size", detail: `copied ${bytes} bytes, record says ${record.filesize}` };
    }

    const hash = await sha256();
    if (hash !== record.sha256) {
      return { reason: "sha256", detail: `copied sha256 ${hash}, record says ${record.sha256}` };
    }

    const check = await zip();
    return check.ok ? null : { reason: check.reason, detail: check.detail };
  } catch (err) {
    await removePart(path);
    if (err instanceof StallError) {
      throw new StopError(`${file}: ${err.message}; deleted the copy and stopped the run`);
    }

    throw err;
  }
};

/**
 * @param {unknown} err
 * @returns {string} its message, without a store's own "stopped the run", for wrapping
 */
const causeOf = (err) => /** @type {Error} */ (err).message.replace(/; stopped the run$/, "");

/**
 * Delete a checked copy in staging and its record.
 *
 * @param {string} path
 */
const removeChecked = async (path) => {
  await rm(path, { force: true });
  await rm(recordPath(path), { force: true });
};

/**
 * Check a checked copy left in staging by an earlier run against its record and the listing. The
 * hash is read only once everything else matches. A stalled hash leaves the copy and stops the run.
 *
 * @param {{
 *   file: string,
 *   at: string,
 *   path: string,
 *   entry: ListingEntry,
 *   sha256: () => Promise<string>,
 * }} opts `at` is the copy, and `path` the file's listing path
 * @returns {Promise<{ record: FileRecord } | { problem: string } | null>} null when there's no copy
 * @throws {StopError} when the hash stalls
 */
const checkedCopy = async ({ file, at, path, entry, sha256 }) => {
  const info = await statFile(at).catch((/** @type {NodeJS.ErrnoException} */ err) =>
    err.code === "ENOENT" ? null : Promise.reject(err),
  );
  const { record, error } = await readRecord({ path: recordPath(at) });

  if (!info && !record && !error) {
    return null;
  }
  if (!info) {
    return { problem: "a record with no file" };
  }
  if (!record) {
    return { problem: error ? `record ${error}` : "no record" };
  }
  if (record.path !== path) {
    return { problem: `record is for ${record.path}` };
  }
  if (record.filesize !== entry.fileSize || record.lastmodified !== entry.lastModified) {
    return { problem: "the listing changed since it was downloaded" };
  }
  if (info.size !== record.filesize) {
    return { problem: `${info.size} bytes, record says ${record.filesize}` };
  }

  try {
    const hash = await sha256();
    if (hash !== record.sha256) {
      return { problem: `sha256 ${hash}, record says ${record.sha256}` };
    }
  } catch (err) {
    if (err instanceof StallError) {
      throw new StopError(`${file}: ${err.message}; left the checked copy and stopped the run`);
    }

    throw err;
  }

  return { record };
};

/**
 * @param {string} product a catalog product
 * @returns {PatentType}
 */
const typeOf = (product) => {
  const type = TYPE_BY_PRODUCT[product];
  if (!type) {
    throw new Error(`${product} isn't a catalog product`);
  }

  return type;
};

/**
 * List one store folder, when the store can. A remote store's failure stops the run.
 *
 * @param {{ store: Store, dir: string, signal?: AbortSignal, stallMs: number }} opts
 * @returns {Promise<string[] | undefined>}
 * @throws {StopError}
 */
const listFolder = async ({ store, dir, signal, stallMs }) => {
  try {
    return await store.names?.(dir, { signal, stallMs });
  } catch (err) {
    if (
      store.local ||
      err instanceof StopError ||
      /** @type {Error} */ (err).name === "AbortError"
    ) {
      throw err;
    }

    throw new StopError(
      `listing ${store.location} ${dir} failed (${/** @type {Error} */ (err).message}); stopped the run`,
    );
  }
};

/**
 * Each product's first and last week among `files`.
 *
 * @param {{ date: string, product: string }[]} files
 * @returns {Map<string, { from: string, to: string }>}
 */
const productRanges = (files) => {
  /** @type {Map<string, { from: string, to: string }>} */
  const ranges = new Map();
  for (const { date, product } of files) {
    const range = ranges.get(product);
    ranges.set(product, {
      from: range && range.from < date ? range.from : date,
      to: range && range.to > date ? range.to : date,
    });
  }

  return ranges;
};

/**
 * Revisions the catalog lacks whose file or record is in a store that can list its folders, for the
 * weeks of `files`. One in another folder than its original's is left out.
 *
 * @param {{
 *   stores: Store[],
 *   source: string,
 *   files: { date: string, product: string, path: string }[],
 *   signal?: AbortSignal,
 *   stallMs: number,
 * }} opts `files` are the catalog's files in range
 * @returns {Promise<CatalogFile[]>} by date, then revision number
 * @throws {StopError} when a folder can't be read
 */
const storedRevisions = async ({ stores, source, files, signal, stallMs }) => {
  /** @type {Map<string, Set<string>>} each product's store folders */
  const folders = new Map();
  for (const { product, path } of files) {
    const dirs = folders.get(product) ?? new Set();
    folders.set(product, dirs.add(posix.dirname(storePath({ source, path }))));
  }

  const ranges = productRanges(files);
  const revisions = [];
  for (const [product, dirs] of folders) {
    /** Store paths held as a file, a record, or both. */
    const held = new Set();
    for (const store of stores) {
      for (const dir of dirs) {
        for (const name of (await listFolder({ store, dir, signal, stallMs })) ?? []) {
          // Only a store with local files keeps records beside them as `.json`.
          held.add(`${dir}/${store.local ? name.replace(/\.json$/, "") : name}`);
        }
      }
    }

    const names = new Set([...held].map((path) => posix.basename(path)));
    const { from, to } = ranges.get(product) ?? { from: "", to: "" };
    revisions.push(
      ...newRevisions({ type: typeOf(product), from, to, product, names }).filter(({ path }) =>
        held.has(storePath({ source, path })),
      ),
    );
  }

  return revisions.sort(compareRevisions);
};

/**
 * Download, adopt, or check every file in range, in catalog order, one at a time. Revisions the
 * catalog lacks, in a store or in a fetched listing, come after each type's files.
 *
 * With `check`, nothing is downloaded and no record or staging file is written. Listings are
 * still fetched, and a listing's 429 still appends a `block` when the ledger is on.
 *
 * @param {{
 *   type?: string,
 *   country?: string,
 *   year?: string,
 *   from?: string,
 *   to?: string,
 *   today: string,
 *   stores?: string[],
 *   storeDir?: string,
 *   stagingDir?: string,
 *   source?: string,
 *   check?: boolean,
 *   findRevisions?: boolean,
 *   stallTimeout?: string,
 *   ledgerDir?: string,
 *   noLedger?: boolean,
 *   keyLabel?: string,
 *   host?: string,
 *   allowRepeat?: boolean,
 *   onBusy?: string,
 *   waitMax?: string,
 *   env: Record<string, string | undefined>,
 *   onResult: (result: FileResult) => void,
 *   warn: (message: string) => void,
 *   progress?: (event: ProgressEvent) => void,
 *   apiBase?: string,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>,
 *   clock?: () => number,
 *   now?: () => string,
 *   statfs?: import("../store/staging.mjs").Statfs,
 *   stat?: import("../store/staging.mjs").Stat,
 *   open?: typeof openStore,
 *   signals?: import("../stop.mjs").SignalSource,
 *   checkZip?: typeof checkFull,
 *   hash?: typeof hashFile,
 * }} opts `stores` is each `--store`, `storeDir` is `--store-dir`, and so on for the other flags.
 *   `progress` gets typed events about the run. `apiBase`, `sleep`, `clock` (milliseconds), `now`
 *   (timestamps), `statfs` and `stat` (free space and filesystems, for staging and the store),
 *   `open` (opens the store), `signals`, `checkZip` (the full zip test), and `hash` (an adopted file's sha256) are for tests
 * @returns {Promise<{ complete: boolean }>} `complete` when every file is done: `held`,
 *   `adopted`, `downloaded`, or `copied`, or only `held` with `check`
 * @throws {UsageError} for a bad flag, a missing store, or `findRevisions` with no API key
 * @throws {StopError} when the run stops
 */
export const download = async ({
  type,
  country,
  year,
  from,
  to,
  today,
  stores,
  storeDir,
  stagingDir: stagingDirFlag,
  source = "uspto",
  check = false,
  findRevisions = false,
  stallTimeout,
  ledgerDir,
  noLedger,
  keyLabel = "default",
  host,
  allowRepeat = false,
  onBusy = "stop",
  waitMax = "30m",
  env,
  onResult,
  warn,
  progress = noProgress,
  apiBase = ODP_API_BASE,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
  clock = () => performance.now(),
  now = nowUtc,
  statfs,
  stat,
  open = openStore,
  signals,
  checkZip = checkFull,
  hash = hashFile,
}) => {
  const opened = await openStores({
    locations: storeLocations({ stores, storeDir, env }),
    env,
    open,
    statfs,
    stat,
    progress,
    sleep,
  });
  // A check run stages nothing, so it needs no staging directory.
  const stagingDir = stagingDirFor({ stagingDir: stagingDirFlag, stores: opened, env });
  if (!check && !stagingDir) {
    throw new UsageError(
      "--staging-dir: required with no disk store (or set PATENT_FETCH_STAGING_DIR)",
    );
  }

  const stallMs =
    stallTimeout === undefined
      ? STALL_MS
      : parseDuration({ value: stallTimeout, flag: "--stall-timeout" });
  if (stallMs <= 0) {
    throw new UsageError("--stall-timeout: must be more than 0");
  }
  if (stallMs > MAX_STALL_MS) {
    throw new UsageError("--stall-timeout: must be 24h or less");
  }

  // The source is a path segment in the store, so it must be a known one even with the ledger off.
  const policy = policyFor(source);
  const { rows, notices, snapshotNotice } = list({ type, country, year, from, to, today });
  // Only a file that needs ODP needs the key; that file is skipped without it.
  const key = env[KEY_ENV];
  if (findRevisions && !key) {
    throw new UsageError(`${KEY_ENV}: not set; --find-revisions needs the API key`);
  }

  const setting = ledgerSetting({ ledgerDir, noLedger, env });
  const busyMode = parseOnBusy(onBusy);
  const waitMaxMs = parseDuration({ value: waitMax, flag: "--wait-max" });
  const ledger = setting.on
    ? await openLedger({
        ledgerDir: setting.dir,
        source,
        keyLabel,
        host: await resolveHost({ host, env }),
        now,
        warn,
        env,
      })
    : null;

  // Remote copies an earlier run found bad, so this run flags them without pulling them again.
  /** @type {Map<string, import("../ledger/records.mjs").BadRecord>} */
  const knownBad = ledger ? await badCopies({ ledger }) : new Map();

  // This run says at its end which listings it didn't look in, so `list`'s notice is left out.
  const listNotices = notices.filter((notice) => notice !== snapshotNotice);
  for (const notice of [...listNotices, ...(check ? [] : ledgerNotices(setting))]) {
    warn(notice);
  }
  const dates = rows.map((r) => r.date).sort();
  progress({ type: "run-start", files: rows.length, from: dates[0], to: dates.at(-1) });

  /** @type {Map<string, Map<string, ListingEntry>>} */
  const listings = new Map();
  const files = rows.map(({ date, product, file, type }) => {
    const path = catalogPath({ product, file });
    if (!path) {
      throw new Error(`${product}/${file} isn't in the catalog`);
    }

    return { date, product, file, path, type };
  });
  const ranges = productRanges(files);
  /** The run's types, in order. */
  const types = [...new Set(files.map((f) => f.type))];
  /**
   * Revisions the catalog lacks, still to process, by type: those in a store, then any a listing
   * adds. `isFound` marks one known only from a listing, which a later run that fetches none can't
   * see.
   *
   * @type {Map<PatentType, (CatalogFile & { type: PatentType, isFound: boolean })[]>}
   */
  const waiting = new Map();
  /** Names of every revision that was ever in `waiting`, so each is processed once. */
  const seen = new Set();
  /**
   * Add revisions not seen before, keeping those waiting in order.
   *
   * @param {{ revisions: CatalogFile[], isFound: boolean }} opts
   * @returns {CatalogFile[]} the ones added
   */
  const enqueue = ({ revisions, isFound }) => {
    const added = revisions.filter((f) => !seen.has(f.file));
    for (const f of added) {
      const type = typeOf(f.product);
      const list = waiting.get(type) ?? [];
      seen.add(f.file);
      waiting.set(type, list);
      list.push({ ...f, type, isFound });
      list.sort(compareRevisions);
    }

    return added;
  };
  /**
   * Revisions found only in a listing and not yet seen in every store, by name, with their week
   * and type.
   *
   * @type {Map<string, { date: string, type: PatentType }>}
   */
  const unfinished = new Map();
  /** @type {FileState[]} */
  const states = [];
  /** @type {number | null} */
  let lastStart = null;
  let warnedNoKey = false;

  /**
   * Record a listing's 429 as a `block`. A check run holds no lock, so it takes it just for this.
   *
   * @param {{ ledger: Ledger, err: ListingQuotaError, product: string }} opts
   */
  const recordListingBlock = async ({ ledger, err, product }) => {
    const detail = { product, ...err.detail };
    if (!check) {
      await recordBlock({ ledger, call: "listing", detail });
      return;
    }

    /** @type {() => Promise<void>} */
    let release;
    try {
      release = await acquireLock({
        dir: ledger.dir,
        host: ledger.host,
        runId: ledger.runId,
        warn,
        onBusy: busyMode,
        waitMaxMs,
        now: ledger.now,
        sleep,
        progress,
      });
    } catch (lockErr) {
      warn(`couldn't record the HTTP 429 as a block: ${/** @type {Error} */ (lockErr).message}`);
      return;
    }

    try {
      await recordBlock({ ledger, call: "listing", detail });
    } finally {
      await release();
    }
  };

  /**
   * When the last listing ended. `fetchListing` paces its own pages, not one product after another.
   *
   * @type {number | null}
   */
  let listingEnd = null;

  /**
   * @param {{ product: string, signal?: AbortSignal }} opts
   * @returns {Promise<Map<string, ListingEntry>>}
   */
  const listingFor = async ({ product, signal }) => {
    const cached = listings.get(product);
    if (cached) {
      return cached;
    }
    if (!key) {
      throw new UsageError(`${KEY_ENV}: not set; the ${product} listing needs the API key`);
    }

    if (ledger) {
      const block = await blockState({ ledger });
      if (block.blocked) {
        throw new StopError(
          `the API key is blocked by an HTTP 429 at ${block.at} until ${block.lifts} (or run \`patent-fetch ledger unblock\`); sent no listing call`,
        );
      }
    }

    if (listingEnd !== null) {
      const wait = listingEnd + PAGE_GAP_MS - clock();
      if (wait > 0) {
        progress({ type: "gap", call: "listing", ms: wait });
        await sleep(wait, signal);
      }
    }

    try {
      const listing = await fetchListing({
        product,
        apiBase,
        key,
        sleep: (ms) => sleep(ms, signal),
        now: clock,
        signal,
        progress,
      });
      listingEnd = clock();
      listings.set(product, listing);

      const range = ranges.get(product);
      if (range) {
        const revisions = newRevisions({
          type: typeOf(product),
          ...range,
          product,
          names: listing.keys(),
        });
        const added = enqueue({ revisions, isFound: true });
        if (added.length > 0) {
          for (const f of added) {
            unfinished.set(f.file, { date: f.date, type: typeOf(f.product) });
          }
          progress({ type: "revisions-found", product, files: added.map((f) => f.file) });
        }
      }

      return listing;
    } catch (err) {
      if (ledger && err instanceof ListingQuotaError) {
        await recordListingBlock({ ledger, err, product });
      }

      throw err;
    }
  };

  /** For each type, its catalog files, then its waiting revisions, which may grow while this runs. */
  function* queue() {
    for (const type of types) {
      for (const f of files) {
        if (f.type === type) {
          yield { ...f, isFound: false };
        }
      }
      for (let next = waiting.get(type)?.shift(); next; next = waiting.get(type)?.shift()) {
        yield next;
      }
    }
  }

  /**
   * @param {{ stop?: Stop, attempt?: Attempt }} opts `stop` unless `check`, and `attempt` when
   *   the ledger is on
   */
  const run = async ({ stop, attempt }) => {
    /**
     * Download one file from ODP into staging, through the ledger when it's on.
     *
     * @param {{
     *   entry: ListingEntry | undefined,
     *   file: string,
     *   product: string,
     *   path: string,
     *   name: string,
     *   saveAt: (when: string) => string,
     *   makeRoom: (opts: { size: number }) => Promise<boolean>,
     *   emit: (state: FileState, reason?: string) => void,
     * }} opts `entry` is set whenever no store holds the file
     * @returns {Promise<{ part: string, record: FileRecord } | null>} null when the file was skipped
     *   or refused, already reported
     */
    const fetchFromOdp = async ({ entry, file, product, path, name, saveAt, makeRoom, emit }) => {
      if (!entry) {
        throw new Error(`${file}: no listing entry; a file no store holds is looked up first`);
      }

      const problem = uriProblem({ uri: entry.uri, apiBase, path });
      if (problem) {
        throw new StopError(`${file}: ${problem}; sent nothing`);
      }
      if (!(await makeRoom({ size: entry.fileSize }))) {
        return null;
      }

      if (lastStart !== null) {
        const wait = lastStart + DOWNLOAD_GAP_MS - clock();
        if (wait > 0) {
          progress({ type: "gap", call: "download", ms: wait });
          await sleep(wait, stop?.stopping);
        }
      }
      // Last chance to honor a first Ctrl-C before this file's download starts.
      stop?.stopping.throwIfAborted();
      lastStart = clock();

      // Only a file whose listing was fetched gets here, and the run checked staging up front.
      const apiKey = key ?? "";
      const part = partPath({ stagingDir: stagingDir ?? "", file: name });
      /** @type {Downloaded | null} */
      let got = null;
      /** @type {import("../ledger/run.mjs").Send} */
      const send = async ({ signal }) => {
        progress({ type: "download-start", file, size: entry.fileSize });
        const fetched = () =>
          fetchFile({
            uri: entry.uri,
            apiBase,
            key: apiKey,
            partPath: part,
            fileSize: entry.fileSize,
            signal,
            stallMs,
            file,
            progress,
            check: checkZip,
          });
        got = stop ? await stop.track({ name: file, fn: fetched }) : await fetched();
        return { result: got.result, detail: got.detail };
      };

      if (attempt) {
        const reservation = await attempt({ file: `${product}/${file}`, path, allowRepeat, send });
        if (reservation.action !== "send") {
          emit("refused", reservation.reason);
          if (reservation.action === "stop") {
            throw new StopError(reservation.message);
          }

          warn(
            CAPPED.has(reservation.reason)
              ? `${reservation.message}${saveAt("the next run")}; see ${MANUAL_DOWNLOAD_DOCS_URL}`
              : reservation.message,
          );
          return null;
        }
      } else {
        await send({ signal: stop?.abort ?? new AbortController().signal });
      }

      const outcome = /** @type {Downloaded | null} */ (got);
      if (outcome?.result === "stalled") {
        throw new StopError(describeStall({ file, detail: outcome.detail, ledgerOn: !!attempt }));
      }
      if (!outcome || outcome.result !== "ok" || !outcome.sha256) {
        const how = outcome ? describeOutcome(outcome) : "with no result";
        if (outcome?.result !== "quota-429") {
          throw new StopError(`${file}: download ended ${how}; stopped the run`);
        }

        const lifts = policy.resetAfter(now());
        const link = describeLink(manualLink({ file: `${product}/${file}`, path }));
        throw new StopError(
          `${file}: download ended ${how}; stopped the run. The key is blocked until ${lifts}, and the file may be at its yearly cap: ${link}${saveAt(`a run after ${lifts}`)}; see ${MANUAL_DOWNLOAD_DOCS_URL}`,
        );
      }

      return {
        part,
        record: {
          v: 1,
          path,
          filesize: entry.fileSize,
          sha256: outcome.sha256,
          lastmodified: entry.lastModified,
          verifiedat: now(),
          arrived: "api",
        },
      };
    };

    enqueue({
      revisions: await storedRevisions({
        stores: opened,
        source,
        files,
        signal: stop?.stopping,
        stallMs,
      }),
      isFound: false,
    });

    const products = new Set(rows.map((r) => r.product));
    if (findRevisions) {
      for (const product of products) {
        await listingFor({ product, signal: stop?.stopping });
      }
    }

    for (const { date, product, file, path, type: fileType, isFound } of queue()) {
      stop?.stopping.throwIfAborted();

      const rel = storePath({ source, path });
      const name = rel.split("/").at(-1) ?? file;
      // Where a person can save the file by hand for the next run to adopt.
      const diskLocal = opened.find((s) => s.local)?.local?.(rel);
      const stores = opened.map((s) => `--store ${s.location}`).join(" ");
      /**
       * How to save a capped file by hand so a later run adopts it.
       *
       * @param {string} when such as `the next run`
       */
      const saveAt = (when) => {
        // A later run sees a found revision only if it fetches the listing.
        const flag = isFound ? " --find-revisions" : "";
        const kind = fileType === "application" ? " --type application" : "";

        return diskLocal
          ? `; save it at ${diskLocal}, and ${when}${flag && ` with${flag}`} adopts it with no download`
          : `; save it at <dir>/${rel} in a disk store <dir>, and ${when} with${kind} --from ${date} --to ${date}${flag} --store <dir> ${stores} adopts it on disk and copies it with no download`;
      };
      // Only a run that fetches the listing sees a found revision again.
      const nextRun = isFound ? "The next run with --find-revisions" : "The next run";
      /** @param {Store} s */
      const where = (s) => s.local?.(rel) ?? `${s.location} ${rel}`;
      /**
       * @param {FileState} state
       * @param {string} [reason]
       */
      const emit = (state, reason) => {
        states.push(state);
        onResult({ date, product, file, path: rel, state, ...(reason && { reason }) });
      };
      /** @param {{ store: Store, reason: string, detail: string }[]} bads at least one */
      const flag = (bads) => {
        for (const { store, reason, detail } of bads) {
          const at = opened.length > 1 ? ` in ${store.location}` : "";
          warn(`${file}: bad (${reason})${at}: ${detail}; left in place`);
        }
        emit("bad", bads[0]?.reason);
      };
      /**
       * Remember a remote copy that failed its pull checks, so later runs flag it with no pull.
       *
       * @param {{ store: Store, etag?: string | null, reason: string, detail: string }} opts
       */
      const rememberBad = async ({ store, etag, reason, detail }) => {
        if (!ledger) {
          warn(`${file}: with no ledger, the next run pulls the copy in ${store.location} again`);
          return;
        }
        if (!etag) {
          warn(`${file}: ${store.location} gave no ETag, so the next run pulls its copy again`);
          return;
        }

        const location = store.location;
        const record = await recordBad({ ledger, location, path: rel, etag, reason, detail });
        knownBad.set(badKey(record), record);
      };

      // The stores are probed together; a failure is reported in store order.
      const settled = await Promise.allSettled(
        opened.map((s) => s.probe({ source, path, signal: stop?.stopping, stallMs })),
      );
      /** @type {Probe[]} */
      const probes = [];
      for (const [i, result] of settled.entries()) {
        if (result.status === "fulfilled") {
          probes.push(result.value);
          continue;
        }

        const err = result.reason;
        const s = opened[i];
        // A disk error is unexpected; a remote store's network failure or stall stops the run.
        if (
          !s ||
          s.local ||
          err instanceof StopError ||
          /** @type {Error} */ (err).name === "AbortError"
        ) {
          throw err;
        }

        throw new StopError(
          `${file}: checking ${s.location} failed (${/** @type {Error} */ (err).message}); stopped the run`,
        );
      }

      // A remote copy an earlier run pulled and found bad, while its ETag is unchanged.
      const remembered = opened.flatMap((store, i) => {
        const etag = probes[i]?.etag;
        const known = etag && knownBad.get(badKey({ location: store.location, path: rel, etag }));
        return known
          ? [
              {
                store,
                reason: known.reason,
                detail: `${known.detail} (found at ${known.at}, and the object hasn't changed)`,
              },
            ]
          : [];
      });
      if (remembered.length > 0) {
        flag(remembered);
        continue;
      }

      /**
       * Judge every copy with a record, or a broken one, against the listing when the run has it.
       *
       * @param {ListingEntry | undefined} listing
       */
      const badRecorded = (listing) => {
        const listed = listing && {
          fileSize: listing.fileSize,
          lastModified: listing.lastModified,
        };

        return opened.flatMap((store, i) => {
          const probe = probes[i];
          if (!probe || needsListing(probe)) {
            return [];
          }

          const judgment = judge({ probe, listing: listed });
          return judgment.state === "bad" ? [{ store, ...judgment }] : [];
        });
      };

      let entry = listings.get(product)?.get(file);
      const bads = badRecorded(entry);
      if (bads.length > 0) {
        flag(bads);
        continue;
      }

      // The listing is needed to adopt a copy with no record, or to fetch a file no store holds.
      const unrecorded = opened.flatMap((store, i) => {
        const probe = probes[i];
        return probe?.present && needsListing(probe) ? [{ store, probe, i }] : [];
      });
      const recorded = probes.some((p) => !needsListing(p));
      if (unrecorded.length > 0 || !recorded) {
        if (!key) {
          if (!warnedNoKey) {
            warnedNoKey = true;
            warn(
              `${KEY_ENV}: not set; files that need an ODP listing (in no store, or held with no record) were skipped`,
            );
          }
          emit("skipped", "no-key");
          continue;
        }

        entry = (await listingFor({ product, signal: stop?.stopping })).get(file);
        if (!entry) {
          warn(`${file}: not in the ${product} listing; skipped`);
          emit("skipped", "unlisted");
          continue;
        }

        const changed = badRecorded(entry);
        if (changed.length > 0) {
          flag(changed);
          continue;
        }
      }

      /** Each store's record, once it holds the file. */
      const records = probes.map((p) => p.record);
      let adopted = false;
      let adoptable = false;
      let badCopy = false;
      for (const { store, probe, i } of unrecorded) {
        const local = store.local?.(rel);
        // Only a store that can check a file on local disk reports one held with no record.
        if (!entry || !local || !store.adopt) {
          throw new Error(
            `${store.kind} store: ${rel} is held with no record, and can't be adopted`,
          );
        }

        /** @type {Awaited<ReturnType<typeof checkFull>> | undefined} */
        let zip;
        if (probe.size === entry.fileSize) {
          progress({ type: "adopt-check", file, size: probe.size });
          zip = await adoptRead({
            file,
            read: () => checkZip({ path: local, signal: stop?.stopping, stallMs }),
          });
        }
        const listed = { fileSize: entry.fileSize, lastModified: entry.lastModified };
        const judgment = judge({ probe, listing: listed, check: zip });
        if (judgment.state === "bad") {
          flag([{ store, ...judgment }]);
          badCopy = true;
          break;
        }
        if (check) {
          adoptable = true;
          continue;
        }

        const sha256 = await adoptRead({
          file,
          read: () => hash({ path: local, signal: stop?.stopping, stallMs }),
        });
        /** @type {FileRecord} */
        const record = {
          v: 1,
          path,
          filesize: entry.fileSize,
          sha256,
          lastmodified: entry.lastModified,
          verifiedat: now(),
          arrived: "manual",
        };
        await store.adopt({ rel, record });
        records[i] = record;
        adopted = true;
      }
      if (badCopy) {
        continue;
      }

      const missing = opened.filter((_, i) => !probes[i]?.present);
      if (check) {
        const state = adoptable ? "adoptable" : missing.length > 0 ? "missing" : "held";
        if (state === "held") {
          unfinished.delete(file);
        }
        emit(state);
        continue;
      }
      if (missing.length === 0) {
        // Every store holds the file, so a checked copy left by an earlier run has done its job.
        if (stagingDir) {
          await removeChecked(join(stagingDir, name));
        }
        unfinished.delete(file);
        emit(adopted ? "adopted" : "held");
        continue;
      }

      // The source: a held copy on local disk, else any held copy, else ODP.
      const holders = opened.flatMap((store, i) => {
        const record = records[i];
        return probes[i]?.present && record ? [{ store, record, etag: probes[i]?.etag }] : [];
      });
      const holder = holders.find((h) => h.store.local) ?? holders[0];

      /**
       * Copy to or from a store with no local path, reporting bytes, watched for stalls, and ended
       * only by a second Ctrl-C.
       *
       * @param {{
       *   from: string,
       *   to: string,
       *   size: number,
       *   fn: (opts: { signal?: AbortSignal, stallMs: number, onBytes: (bytes: number) => void }) => Promise<void>,
       * }} opts
       */
      const transfer = async ({ from, to, size, fn }) => {
        progress({ type: "copy-start", file, size, from, to });
        const go = () =>
          fn({
            signal: stop?.abort,
            stallMs,
            onBytes: (bytes) => progress({ type: "copy-bytes", file, bytes, size }),
          });
        try {
          await (stop ? stop.track({ name: file, fn: go }) : go());
        } catch (err) {
          progress({ type: "copy-end", file });
          throw err;
        }
        progress({ type: "copy-done", file, bytes: size, to });
      };

      /**
       * Make room in staging, unless the file is already there, and in each missing store that
       * keeps local files.
       *
       * @param {{ size: number, staged?: boolean }} opts `staged` when the file is already in
       *   staging
       * @returns {Promise<boolean>} false after skipping the file for space
       */
      const makeRoom = async ({ size, staged = false }) => {
        if (!stagingDir) {
          throw new Error("no staging directory; a download run checks for one up front");
        }

        await mkdir(stagingDir, { recursive: true });
        let space = staged
          ? /** @type {import("../store/staging.mjs").SpaceCheck} */ ({ ok: true })
          : await freeSpace({ dir: stagingDir, size, statfs });
        for (const store of missing) {
          if (!space.ok) {
            break;
          }
          if (store.prepare) {
            space = await store.prepare({ size, stagingDir });
          }
        }
        if (!space.ok) {
          warn(`${file}: ${space.dir} has ${space.free} bytes free, needs ${space.need}; skipped`);
          emit("skipped", "no-space");
          return false;
        }

        return true;
      };

      const checked = join(stagingDir ?? "", name);
      const dropChecked = () => removeChecked(checked);
      /**
       * Keep a staged file that passed its checks as the checked copy, so a failed copy to a store
       * never costs another download.
       *
       * @param {{ staged: string, record: FileRecord }} opts
       * @returns {Promise<string>} the checked copy
       */
      const keepChecked = async ({ staged, record }) => {
        await rename(staged, checked);
        await writeRecord({ path: recordPath(checked), record });
        return checked;
      };

      /**
       * Where the file comes from: a held copy on local disk, else a held copy pulled into
       * staging, else a checked copy left in staging, else ODP.
       *
       * @returns {Promise<{
       *   from: string,
       *   record: FileRecord,
       *   staged: boolean,
       *   downloaded: boolean,
       * } | null>} `staged` when `from` is the checked copy; null when the file was reported
       */
      const sourceFor = async () => {
        if (holder?.store.local) {
          return {
            from: holder.store.local(rel),
            record: holder.record,
            staged: false,
            downloaded: false,
          };
        }

        if (holder) {
          if (!(await makeRoom({ size: holder.record.filesize }))) {
            return null;
          }

          const staged = partPath({ stagingDir: stagingDir ?? "", file: name });
          await removePart(staged);
          try {
            await transfer({
              from: holder.store.location,
              to: stagingDir ?? "",
              size: holder.record.filesize,
              fn: (o) => holder.store.get({ rel, to: staged, ...o }),
            });
          } catch (err) {
            await removePart(staged);
            if (/** @type {Error} */ (err).name === "AbortError") {
              throw err;
            }

            throw new StopError(
              `${file}: copy from ${holder.store.location} failed (${causeOf(err)}); stopped the run; run again to try it again`,
            );
          }

          progress({ type: "copy-check", file });
          const problem = await pulledProblem({
            file,
            path: staged,
            record: holder.record,
            size: async () => (await statFile(staged)).size,
            // A first Ctrl-C lets the pull finish, so its checks run to the end too.
            sha256: () => hash({ path: staged, signal: stop?.abort, stallMs }),
            zip: () => checkZip({ path: staged, signal: stop?.abort, stallMs }),
          });
          if (problem) {
            await removePart(staged);
            flag([{ store: holder.store, ...problem }]);
            await rememberBad({ store: holder.store, etag: holder.etag, ...problem });
            return null;
          }

          const record = { ...holder.record, verifiedat: now() };
          return {
            from: await keepChecked({ staged, record }),
            record,
            staged: true,
            downloaded: false,
          };
        }

        const found =
          stagingDir && entry
            ? await checkedCopy({
                file,
                at: checked,
                path,
                entry,
                sha256: () => {
                  progress({ type: "copy-check", file });
                  return hash({ path: checked, signal: stop?.stopping, stallMs });
                },
              })
            : null;
        if (found) {
          if ("record" in found) {
            if (!(await makeRoom({ size: found.record.filesize, staged: true }))) {
              return null;
            }

            return { from: checked, record: found.record, staged: true, downloaded: false };
          }

          await dropChecked();
          warn(
            `${file}: the checked copy at ${checked} can't be used (${found.problem}); deleted it`,
          );
        }

        const fetched = await fetchFromOdp({
          entry,
          file,
          product,
          path,
          name,
          saveAt,
          makeRoom,
          emit,
        });
        if (!fetched) {
          return null;
        }

        progress({ type: "download-done", file, bytes: fetched.record.filesize });
        return {
          from: await keepChecked({ staged: fetched.part, record: fetched.record }),
          record: fetched.record,
          staged: true,
          downloaded: true,
        };
      };

      const src = await sourceFor();
      if (!src) {
        continue;
      }
      const { from, record, staged: part, downloaded } = src;

      // Stores with a local path first, so a paid download is on disk before any upload.
      const order = [...missing.filter((s) => s.local), ...missing.filter((s) => !s.local)];
      /** @type {Store[]} */
      const stored = [];
      let sourceBad = false;
      for (const store of order) {
        try {
          if (store.local) {
            // No signal: an abort between the file and its record would leave a file to adopt.
            await store.put({ rel, from, record });
          } else {
            await transfer({
              from: holder?.store.location ?? (downloaded ? "ODP" : "staging"),
              to: store.location,
              size: record.filesize,
              fn: (o) => store.put({ rel, from, record, ...o }),
            });
          }
        } catch (err) {
          const error = /** @type {NodeJS.ErrnoException} */ (err);
          const [first] = stored;
          if (first && part) {
            await dropChecked();
          }

          // A held copy whose bytes no longer match its record is bad, like any other.
          if (err instanceof SourceMismatchError && holder && !part) {
            flag([{ store: holder.store, reason: "sha256", detail: err.message }]);
            sourceBad = true;
            break;
          }

          // A paid download still kept somewhere gets its line before the stop.
          if (downloaded && !(error.code === "EEXIST" && !first && store.local)) {
            emit("downloaded");
          }
          if (error.name === "AbortError") {
            throw err;
          }
          if (err instanceof SourceMismatchError) {
            await dropChecked();
            throw new StopError(
              `${file}: the checked copy in staging changed after its checks (${err.message}); deleted it and stopped the run`,
            );
          }

          // A paid download nothing holds yet, where a file appeared on disk: the next run checks
          // that file, so the download goes.
          if (error.code === "EEXIST" && downloaded && !first && store.local) {
            await dropChecked();
            throw new StopError(
              `${file}: a file appeared at ${where(store)} during the download; left it in place, deleted the download, and stopped the run. ${nextRun} checks that file, and adopts or flags it`,
            );
          }

          const kept = first ? where(first) : from;
          if (error.code === "EEXIST") {
            throw new StopError(
              `${file}: a copy appeared at ${where(store)} during the run; left it in place, kept the file at ${kept}, and stopped the run. ${nextRun} checks that copy`,
            );
          }

          // Kept only in staging: the next run checks it against the listing, which needs the key.
          const needsKey = !first && !holder ? `, with ${KEY_ENV} set to check it` : "";
          throw new StopError(
            `${file}: copy to ${store.location} failed (${causeOf(err)}); kept the file at ${kept} and stopped the run. ${nextRun} copies it with no download${needsKey}`,
          );
        }
        stored.push(store);
      }
      if (sourceBad) {
        continue;
      }

      // Staging is the core's: the stores copied the file, so the staged one goes.
      if (part) {
        await dropChecked();
      }
      unfinished.delete(file);
      emit(downloaded ? "downloaded" : adopted ? "adopted" : "copied");
      stop?.stored(file);
    }

    // Late revisions are posted for old weeks too, so the range doesn't matter.
    if (today > SNAPSHOT_DATE) {
      for (const product of products) {
        if (!listings.has(product)) {
          warn(
            `${product}: revisions posted after the catalog snapshot (${SNAPSHOT_DATE}) weren't looked for; ${key ? "" : `set ${KEY_ENV} and `}pass --find-revisions to fetch its listing`,
          );
        }
      }
    }
  };

  try {
    if (check) {
      await run({});
    } else {
      await withStop({
        warn,
        source: signals,
        fn: async (stop) => {
          await (ledger
            ? withRun({
                ledger,
                stop,
                onBusy: busyMode,
                waitMaxMs,
                sleep,
                progress,
                fn: ({ attempt }) => run({ stop, attempt }),
              })
            : run({ stop }));

          // A Ctrl-C during the last file still exits 2, so a `|| break` loop over ranges stops.
          if (stop.stopping.aborted) {
            throw new StopError(stopMessage({ stop, left: false }));
          }
        },
      });
    }
  } finally {
    // However the run ended: a plain rerun may make no listing call, so say so once.
    for (const type of types) {
      const left = [...unfinished].filter(([, u]) => u.type === type);
      if (left.length === 0) {
        continue;
      }

      const weeks = [...new Set(left.map(([, u]) => u.date))];
      const kind = type === "application" ? "--type application " : "";
      const advice = findRevisions
        ? ""
        : `; to check, pass ${kind}--find-revisions with a range that includes ${weeks.join(", ")}`;

      warn(`${left.map(([file]) => file).join(", ")}: not confirmed in every store${advice}`);
    }
  }

  const done = check ? new Set(["held"]) : DONE;
  return { complete: states.every((s) => done.has(s)) };
};
