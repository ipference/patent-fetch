// The index run: bring each store's patent index up to date with the zips it holds. It makes no ODP
// request and touches no ledger.

import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { ERAS, parseName } from "../catalog.mjs";
import { StopError, UsageError } from "../errors.mjs";
import { STALL_MS } from "../odp.mjs";
import { formatIndex } from "../patent-index/format.mjs";
import { indexLocation, loadIndex, storeCall } from "../patent-index/load.mjs";
import { readZip, splitterVersion } from "../patent-index/read-zip.mjs";
import { noProgress } from "../progress.mjs";
import { StallError } from "../stall.mjs";
import { stopMessage, withStop } from "../stop.mjs";
import { hashFile } from "../store/disk.mjs";
import { judge } from "../store/judge.mjs";
import { storePath } from "../store/layout.mjs";
import { openStore } from "../store/registry.mjs";
import { freeSpace, removePart, removeStale } from "../store/staging.mjs";
import { openStores, stagingDirFor, storeLocations } from "../store/stores.mjs";

/** @typedef {import("../store/store.mjs").Store} Store */
/** @typedef {import("../store/record.mjs").FileRecord} FileRecord */
/** @typedef {import("../patent-index/format.mjs").Entry} Entry */
/** @typedef {import("../patent-index/format.mjs").Entries} Entries */
/** @typedef {import("../stop.mjs").Stop} Stop */
/** @typedef {import("../catalog.mjs").PatentType} PatentType */

/** @typedef {"indexed" | "copied" | "failed" | "unindexed"} IndexState */

/**
 * What the run did about one zip in one store. Field order is the output order.
 *
 * @typedef {object} IndexResult
 * @property {string} zip its store path
 * @property {string} store the store's location
 * @property {IndexState} state
 * @property {number} [docs] patent documents, when `indexed` or `copied`
 * @property {string} [detail] why it `failed`
 */

/**
 * One store's side of the run.
 *
 * @typedef {object} Side
 * @property {Store} store
 * @property {Entries} entries its index as last read or saved
 * @property {Map<string, Entry | null>} changes entries not saved yet, by zip; `null` to remove one
 * @property {Map<string, Zip>} held the zips it holds, by store path
 * @property {Set<string>} acted the zips reported for it
 * @property {boolean} isBroken its last save failed, so the run doesn't try another
 */

/**
 * A zip in a store.
 *
 * @typedef {object} Zip
 * @property {string} zip its store path
 * @property {string} path its listing path
 * @property {string} file
 * @property {PatentType} type
 * @property {string} date its week
 * @property {number} revision 0 for an original
 */

/** @typedef {{ docs: number, runs: import("../patent-index/runs.mjs").Runs }} Contents */

const SOURCE = "uspto";

/** Each store's index is saved after this many of its zips. */
const SAVE_EVERY = 50;

/** Tries to save an index that other runs keep changing. */
const SAVE_TRIES = 3;

/** The order counts are printed in the summary. */
const SUMMARY = /** @type {const} */ ([
  "indexed",
  "copied",
  "already indexed",
  "unindexed",
  "failed",
]);

const TYPES = /** @type {const} */ (["grant", "application"]);

/** Ends a staged copy's name, `<file>.<run's id>.index.part`. `download` never uses it. */
const STAGED_SUFFIX = ".index.part";

/** A staged copy this old was left by a run that was killed, since a pull and read take minutes. */
const STALE_MS = 24 * 60 * 60 * 1000;

/**
 * @param {unknown} err
 * @returns {string | null} the code of the filesystem error that `err` is, or that caused it
 */
const fsCode = (err) => {
  const causes = [err, err instanceof Error ? err.cause : undefined];
  const found = causes.find((e) => e instanceof Error && "syscall" in e && "code" in e);

  return found ? String(/** @type {NodeJS.ErrnoException} */ (found).code) : null;
};

/**
 * @param {string} today
 * @returns {{ type: PatentType, folder: string }[]} each product's year folders, such as
 *   `PTGRXML/2024`, from its first week's year through its last's
 */
const yearFolders = (today) => {
  /** @type {Map<string, PatentType>} */
  const folders = new Map();
  for (const type of TYPES) {
    for (const { product, first, last = today } of ERAS[type]) {
      for (let year = Number(first.slice(0, 4)); year <= Number(last.slice(0, 4)); year += 1) {
        folders.set(`${product}/${year}`, type);
      }
    }
  }

  return [...folders].map(([folder, type]) => ({ type, folder }));
};

/**
 * Run order: grants, then applications, each by week and then revision.
 *
 * @param {Zip} a
 * @param {Zip} b
 */
const compareZips = (a, b) =>
  TYPES.indexOf(a.type) - TYPES.indexOf(b.type) ||
  a.date.localeCompare(b.date) ||
  a.revision - b.revision ||
  a.zip.localeCompare(b.zip);

/**
 * @param {{ store: Store, today: string, signal?: AbortSignal }} opts
 * @returns {Promise<Map<string, Zip>>} the weekly zips the store holds, by store path
 */
const heldZips = async ({ store, today, signal }) => {
  /** @type {Map<string, Zip>} */
  const held = new Map();
  for (const { type, folder } of yearFolders(today)) {
    const dir = storePath({ source: SOURCE, path: folder });
    const names = await storeCall({
      store,
      what: `listing ${store.location} ${dir}`,
      fn: async () => {
        if (!store.names) {
          throw new Error(`${store.kind} store: can't list its folders`);
        }

        return store.names(dir, { signal, stallMs: STALL_MS });
      },
    });
    for (const file of names) {
      const week = parseName(file);
      if (week) {
        const zip = `${dir}/${file}`;
        held.set(zip, { zip, path: `${folder}/${file}`, file, type, ...week });
      }
    }
  }

  return held;
};

/**
 * @param {{ side: Side, zip: string }} opts
 * @returns {Entry | undefined} the store's entry for a zip, saved or not
 */
const entryOf = ({ side, zip }) => side.changes.get(zip) ?? side.entries.get(zip);

/**
 * Save a store's changes: read its index again, apply them, and write it if that changed anything.
 * When another run changes the index in between, start over, so both runs' entries are kept.
 *
 * @param {{ side: Side, warn: (message: string) => void, signal?: AbortSignal }} opts
 * @returns {Promise<void>}
 * @throws {StopError} when it can't be saved
 */
const save = async ({ side, warn, signal }) => {
  const { store, changes } = side;
  const where = indexLocation({ store, source: SOURCE });

  for (let tries = 1; changes.size > 0; tries += 1) {
    const found = await loadIndex({ store, source: SOURCE, signal, stallMs: STALL_MS });
    /** @type {Entries} */
    const entries = found?.entries ?? new Map();
    let isChanged = false;
    for (const [zip, entry] of changes) {
      if (entry === null) {
        isChanged = entries.delete(zip) || isChanged;
      } else if (!isDeepStrictEqual(entries.get(zip), entry)) {
        entries.set(zip, entry);
        isChanged = true;
      }
    }

    try {
      if (isChanged) {
        const bytes = await formatIndex({ source: SOURCE, entries: entries.values() });
        await storeCall({
          store,
          what: `writing ${where}`,
          fn: () =>
            store.writeIndex({
              source: SOURCE,
              bytes,
              version: found?.version ?? null,
              signal,
              stallMs: STALL_MS,
            }),
        });
      }
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ECHANGED") {
        throw err;
      }
      if (tries === SAVE_TRIES) {
        throw new StopError(
          `${where}: another run changed it during each of ${SAVE_TRIES} tries to save; stopped the run; run again when no other run is using it`,
        );
      }
      continue;
    }

    for (const [zip, entry] of changes) {
      if (entry === null) {
        warn(`${zip}: no longer in ${store.location}; removed it from the index`);
      }
    }
    side.entries = entries;
    changes.clear();
  }
};

/**
 * Check a zip against its record before it's read. The splitter doesn't check CRCs, so damage can
 * otherwise go unnoticed, or give wrong numbers.
 *
 * @param {{ path: string, record: FileRecord, signal?: AbortSignal, what: string }} opts `what`
 *   starts the error
 * @returns {Promise<void>}
 * @throws {Error} when the sha256 differs
 */
const checkHash = async ({ path, record, signal, what }) => {
  const sha256 = await hashFile({ path, signal, stallMs: STALL_MS });
  if (sha256 !== record.sha256) {
    throw new Error(`${what} ${sha256}, record says ${record.sha256}`);
  }
};

/**
 * Index every weekly zip each store holds and its index lacks, one at a time.
 *
 * With `check`, no zip is read and nothing is written.
 *
 * @param {{
 *   stores?: string[],
 *   storeDir?: string,
 *   stagingDir?: string,
 *   check?: boolean,
 *   redo?: boolean,
 *   today: string,
 *   env: Record<string, string | undefined>,
 *   onResult: (result: IndexResult) => void,
 *   summary?: (counts: string) => void,
 *   warn: (message: string) => void,
 *   progress?: (event: import("../progress.mjs").ProgressEvent) => void,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>,
 *   statfs?: import("../store/staging.mjs").Statfs,
 *   open?: typeof openStore,
 *   signals?: import("../stop.mjs").SignalSource,
 *   read?: typeof readZip,
 *   splitter?: string,
 * }} opts `stores` is each `--store`, `storeDir` is `--store-dir`, and so on for the other flags.
 *   `summary` gets the counts once the stores are listed, however the run ends. `sleep`, `statfs`,
 *   `open`, `signals`, `read` (reads a zip), and `splitter` (its version) are for tests
 * @returns {Promise<{ complete: boolean }>} `complete` when every zip held is indexed
 * @throws {UsageError} for a bad flag or a missing store
 * @throws {StopError} when the run stops
 */
export const indexZips = async ({
  stores,
  storeDir,
  stagingDir: stagingDirFlag,
  check = false,
  redo = false,
  today,
  env,
  onResult,
  summary = () => {},
  warn,
  progress = noProgress,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
  statfs,
  open = openStore,
  signals,
  read = readZip,
  splitter,
}) => {
  if (check && redo) {
    throw new UsageError("--check: can't be used with --redo");
  }

  const opened = await openStores({
    locations: storeLocations({ stores, storeDir, env }),
    env,
    open,
    statfs,
    progress,
    sleep,
  });
  // A check run pulls nothing, so it needs no staging directory.
  const stagingDir = stagingDirFor({ stagingDir: stagingDirFlag, stores: opened, env });
  if (!check && !stagingDir) {
    throw new UsageError(
      "--staging-dir: required with no disk store (or set PATENT_FETCH_STAGING_DIR)",
    );
  }

  const version = splitter ?? (await splitterVersion());
  const runId = randomBytes(4).toString("hex");
  let isStagingSwept = false;
  /** @type {Side[]} */
  const sides = [];
  /** @type {IndexState[]} */
  const states = [];

  /** @param {{ side: Side, zip: string, state: IndexState, docs?: number, detail?: string }} opts */
  const emit = ({ side, zip, state, docs, detail }) => {
    side.acted.add(zip);
    states.push(state);
    onResult({
      zip,
      store: side.store.location,
      state,
      ...(docs !== undefined && { docs }),
      ...(detail !== undefined && { detail }),
    });
  };

  /**
   * Pull a zip into staging, check it against its record, read it, and delete it.
   *
   * @param {{ side: Side, item: Zip, record: FileRecord, signal?: AbortSignal }} opts
   * @returns {Promise<Contents>}
   * @throws {StopError} when staging can't be used, which no other zip would fare better with
   * @throws {Error} for a zip that can't be indexed
   */
  const readPulled = async ({ side, item, record, signal }) => {
    const dir = stagingDir ?? "";
    // Another run may share the directory, so each run's names are its own.
    const staged = join(dir, `${item.file}.${runId}${STAGED_SUFFIX}`);
    try {
      await mkdir(dir, { recursive: true });
      if (!isStagingSwept) {
        isStagingSwept = true;
        await removeStale({ dir, suffix: STAGED_SUFFIX, olderThanMs: STALE_MS });
      }

      return await pullAndRead({ side, item, record, dir, staged, signal });
    } catch (err) {
      const code = signal?.aborted ? null : fsCode(err);
      if (code !== null) {
        throw new StopError(`staging ${dir}: can't use it (${code}); stopped the run`, {
          cause: err,
        });
      }

      throw err;
    }
  };

  /**
   * @param {{
   *   side: Side,
   *   item: Zip,
   *   record: FileRecord,
   *   dir: string,
   *   staged: string,
   *   signal?: AbortSignal,
   * }} opts `staged` is where in `dir`, the staging directory, the copy goes
   * @returns {Promise<Contents>}
   */
  const pullAndRead = async ({ side, item, record, dir, staged, signal }) => {
    const { store } = side;
    const { file, zip } = item;
    const size = record.filesize;

    const space = await freeSpace({ dir, size, statfs });
    if (!space.ok) {
      throw new Error(`staging ${dir} has ${space.free} bytes free, needs ${space.need}`);
    }

    try {
      progress({ type: "copy-start", file, size, from: store.location, to: dir });
      try {
        await storeCall({
          store,
          what: `${file}: copy from ${store.location}`,
          fn: () =>
            store.get({
              rel: zip,
              to: staged,
              signal,
              stallMs: STALL_MS,
              onBytes: (bytes) => progress({ type: "copy-bytes", file, bytes, size }),
            }),
        });
      } catch (err) {
        progress({ type: "copy-end", file });
        throw err;
      }
      progress({ type: "copy-done", file, bytes: size, to: dir });

      progress({ type: "copy-check", file });
      await checkHash({ path: staged, record, signal, what: "copied sha256" });

      return await read({ path: staged, signal, stallMs: STALL_MS });
    } finally {
      await removePart(staged);
    }
  };

  /**
   * @param {{ side: Side, item: Zip, record: FileRecord, signal?: AbortSignal }} opts
   * @returns {Promise<Contents | { problem: string }>} `problem` for a zip that can't be indexed
   * @throws {StopError} when the store fails or a read stalls
   */
  const contentsOf = async ({ side, item, record, signal }) => {
    try {
      const path = side.store.local?.(item.zip);

      if (path === undefined) {
        return await readPulled({ side, item, record, signal });
      }

      await checkHash({ path, record, signal, what: "sha256" });

      return await read({ path, signal, stallMs: STALL_MS });
    } catch (err) {
      if (signal?.aborted || err instanceof StopError) {
        throw err;
      }
      if (err instanceof StallError) {
        throw new StopError(`${item.file}: ${err.message}; stopped the run`);
      }

      return { problem: /** @type {Error} */ (err).message };
    }
  };

  /**
   * Index one zip in each store that needs it, reading each different copy once.
   *
   * @param {{ item: Zip, needing: Side[], stop?: Stop }} opts
   */
  const indexZip = async ({ item, needing, stop }) => {
    const { zip, file, path } = item;
    /**
     * Each store's record for the zip, with any `damage` the probe saw in its copy, or the `problem`
     * that leaves it with no usable record.
     *
     * @type {Map<Side, { record: FileRecord, damage: string | null } | { problem: string }>}
     */
    const probed = new Map();
    /** @param {{ side: Side, signal?: AbortSignal }} opts */
    const recordFor = async ({ side, signal }) => {
      const known = probed.get(side);
      if (known) {
        return known;
      }

      const { store } = side;
      /** @type {import("../store/store.mjs").Probe} */
      let probe;
      try {
        probe = await storeCall({
          store,
          what: `${file}: checking ${store.location}`,
          fn: () => store.probe({ source: SOURCE, path, signal, stallMs: STALL_MS }),
        });
      } catch (err) {
        // A remote store's failure is about the store. A disk's is about this one file.
        if (!store.local || signal?.aborted) {
          throw err;
        }

        const code = fsCode(err);
        const unread = {
          problem: code ? `can't read it (${code})` : /** @type {Error} */ (err).message,
        };
        probed.set(side, unread);

        return unread;
      }
      const { present, record, recordError } = probe;
      const judgment = record && judge({ probe });
      const result = !present
        ? { problem: "the store no longer holds it" }
        : !record
          ? {
              problem: `no valid record (${recordError ?? "none beside it"}); run \`patent-fetch download\` to check and record it`,
            }
          : {
              record,
              damage:
                judgment?.state === "bad" ? `bad (${judgment.reason}): ${judgment.detail}` : null,
            };
      probed.set(side, result);

      return result;
    };

    // A first Ctrl-C can still end these. After them, the zip is finished for every store.
    for (const side of needing) {
      await recordFor({ side, signal: stop?.stopping });
    }
    stop?.stopping.throwIfAborted();

    const signal = stop?.abort;
    /**
     * What this zip's reads gave, by sha256.
     *
     * @type {Map<string, Contents | { problem: string }>}
     */
    const reads = new Map();
    /** @param {{ location: string, problem: string, instead: string }} opts */
    const warnDamaged = ({ location, problem, instead }) =>
      warn(`${zip}: the copy in ${location} can't be read (${problem}); ${instead}`);
    /**
     * Read the first copy with these bytes that can be read, in the run's order, so a disk store
     * saves a pull and one store's damaged copy doesn't hide another's good one.
     *
     * @param {{ sha256: string, signal?: AbortSignal }} opts
     * @returns {Promise<Contents | { problem: string }>} `problem` when no copy can be read
     */
    const readFirst = async ({ sha256, signal }) => {
      /** @type {{ location: string, problem: string }[]} */
      const unread = [];
      for (const from of sides.filter((s) => s.held.has(zip))) {
        const found = await recordFor({ side: from, signal });
        if ("problem" in found || found.record.sha256 !== sha256) {
          continue;
        }

        const { location } = from.store;
        const contents =
          found.damage === null
            ? await contentsOf({ side: from, item, record: found.record, signal })
            : { problem: found.damage };
        if ("problem" in contents) {
          unread.push({ location, problem: contents.problem });
          continue;
        }

        for (const { location: bad, problem } of unread) {
          warnDamaged({ location: bad, problem, instead: `read the one in ${location} instead` });
        }
        if (contents.docs === 0) {
          warn(
            `${zip}: holds no patent documents, which no weekly file should; indexed it anyway, so check the copy in ${location}`,
          );
        }

        return contents;
      }

      return {
        problem: unread
          .map(({ location, problem }) => (sides.length > 1 ? `${location}: ${problem}` : problem))
          .join("; "),
      };
    };
    /** @param {Side} side */
    const indexIn = async (side) => {
      const own = await recordFor({ side, signal });
      if ("problem" in own) {
        emit({ side, zip, state: "failed", detail: own.problem });
        return;
      }

      const { location } = side.store;
      const { sha256 } = own.record;
      const isCurrent = (/** @type {Side} */ s) => {
        const entry = entryOf({ side: s, zip });

        return entry?.sha256 === sha256 && entry.splitter === version;
      };
      if (isCurrent(side)) {
        if (own.damage !== null) {
          warnDamaged({ location, problem: own.damage, instead: "kept its entry" });
        }
        return;
      }

      let contents = reads.get(sha256);
      const other = contents ? undefined : sides.find((s) => s !== side && isCurrent(s));
      const theirs = other && entryOf({ side: other, zip });
      if (theirs) {
        if (own.damage !== null) {
          const instead = `copied the entry from ${other.store.location}'s index`;
          warnDamaged({ location, problem: own.damage, instead });
        }
        side.changes.set(zip, theirs);
        emit({ side, zip, state: "copied", docs: theirs.docs });
        return;
      }

      contents ??= await readFirst({ sha256, signal });
      reads.set(sha256, contents);
      if ("problem" in contents) {
        emit({ side, zip, state: "failed", detail: contents.problem });
        return;
      }

      const { docs, runs } = contents;
      side.changes.set(zip, { zip, sha256, splitter: version, docs, runs });
      emit({ side, zip, state: "indexed", docs });
    };
    const fn = async () => {
      for (const side of needing) {
        await indexIn(side);
      }
    };

    const before = states.length;
    await (stop ? stop.track({ name: file, fn }) : fn());
    if (states.length > before) {
      stop?.stored(file);
    }
  };

  /** @param {{ stop?: Stop }} opts `stop` unless `check` */
  const readStores = async ({ stop }) => {
    for (const store of opened) {
      const signal = stop?.stopping;
      // The index first: a zip another run adds in between is then only new, never taken as removed.
      const found = await loadIndex({ store, source: SOURCE, signal, stallMs: STALL_MS });
      /** @type {Side} */
      const side = {
        store,
        entries: found?.entries ?? new Map(),
        changes: new Map(),
        held: await heldZips({ store, today, signal }),
        acted: new Set(),
        isBroken: false,
      };
      sides.push(side);

      const gone = [...side.entries.keys()].filter((zip) => !side.held.has(zip));
      if (!check) {
        for (const zip of gone) {
          side.changes.set(zip, null);
        }
      }

      const old = [...side.entries.values()].filter(
        (entry) => side.held.has(entry.zip) && entry.splitter !== version,
      ).length;
      if (old > 0 && !redo) {
        warn(
          `${store.location}: ${old} ${old === 1 ? "zip was" : "zips were"} read by a different patent-splitter than this one (${version}); pass --redo to read ${old === 1 ? "it" : "them"} again`,
        );
      }

      const missing = [...side.held.keys()].filter((zip) => !side.entries.has(zip)).length;
      progress({
        type: "index-start",
        location: store.location,
        zips: side.held.size,
        missing,
      });
    }
  };

  /** @param {{ stop?: Stop }} opts */
  const work = async ({ stop }) => {
    const items = new Map(sides.flatMap(({ held }) => [...held]));
    for (const item of [...items.values()].toSorted(compareZips)) {
      const { zip } = item;
      const needing = sides.filter(
        (side) => side.held.has(zip) && (redo || !entryOf({ side, zip })),
      );
      if (needing.length === 0) {
        continue;
      }
      if (check) {
        for (const side of needing) {
          emit({ side, zip, state: "unindexed" });
        }
        continue;
      }

      stop?.stopping.throwIfAborted();
      await indexZip({ item, needing, stop });

      for (const side of sides) {
        if (side.changes.size >= SAVE_EVERY) {
          try {
            await save({ side, warn, signal: stop?.abort });
          } catch (err) {
            side.isBroken = true;
            throw err;
          }
        }
      }
    }
  };

  /**
   * Save what's left, in every store that still can, however the run ended.
   *
   * @param {{ stop: Stop, hasFailed: boolean }} opts `hasFailed` when the run is already ending
   *   with an error, so a failure here is only a warning
   */
  const saveAll = async ({ stop, hasFailed }) => {
    /** @type {unknown} */
    let first = null;
    for (const side of sides) {
      if (side.isBroken) {
        continue;
      }

      try {
        await save({ side, warn, signal: stop.abort });
      } catch (err) {
        if (stop.abort.aborted) {
          throw err;
        }
        if (hasFailed || first) {
          warn(
            `${side.store.location}: couldn't save its index: ${/** @type {Error} */ (err).message}`,
          );
        } else {
          first = err;
        }
      }
    }

    if (first) {
      throw first;
    }
  };

  const summarize = () => {
    const already = sides.reduce(
      (sum, side) =>
        sum +
        [...side.held.keys()].filter((zip) => !side.acted.has(zip) && entryOf({ side, zip }))
          .length,
      0,
    );
    const parts = SUMMARY.flatMap((name) => {
      const n = name === "already indexed" ? already : states.filter((s) => s === name).length;

      return n > 0 ? [`${n} ${name}`] : [];
    });
    summary(parts.length > 0 ? parts.join(", ") : "0 zips");
  };

  try {
    if (check) {
      await readStores({});
      await work({});
    } else {
      await withStop({
        warn,
        source: signals,
        fn: async (stop) => {
          await readStores({ stop });
          try {
            await work({ stop });
          } catch (err) {
            if (!stop.abort.aborted) {
              await saveAll({ stop, hasFailed: true });
            }

            throw err;
          }
          await saveAll({ stop, hasFailed: false });

          // A Ctrl-C during the last zip still exits 2, as it does for `download`.
          if (stop.stopping.aborted) {
            throw new StopError(stopMessage({ stop, left: false, done: "no zips left to read" }));
          }
        },
      });
    }
  } finally {
    if (sides.length === opened.length) {
      summarize();
    }
  }

  return { complete: states.every((state) => state === "indexed" || state === "copied") };
};
