// The disk store: files and their JSON records under a local directory.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { StopError, UsageError } from "../errors.mjs";
import { openFile, watched } from "../stall.mjs";
import { checkStructure } from "../zip.mjs";
import { indexPath, recordPath, storePath } from "./layout.mjs";
import { readRecord, writeRecord } from "./record.mjs";
import { copyIntoStore, copyNew, freeSpace, sameFilesystem } from "./staging.mjs";
import { STORE_API, indexChanged } from "./store.mjs";

/** @typedef {import("./store.mjs").Probe} Probe */
/** @typedef {import("./store.mjs").Store} Store */

/**
 * Look at a file and its record. Never writes.
 *
 * @param {{ root: string, source: string, path: string, signal?: AbortSignal }} opts `root` is the
 *   store dir, `path` the listing path, and `signal` ends the zip structure check
 * @returns {Promise<Probe>}
 * @throws {StopError} when the store path can't be read or isn't a regular file, so a run never
 *   spends quota on a file it can't store
 * @throws {Error} the abort reason when `signal` aborts
 */
export const probe = async ({ root, source, path, signal }) => {
  const file = join(root, storePath({ source, path }));
  const info = await stat(file).catch((/** @type {NodeJS.ErrnoException} */ err) => {
    if (err.code === "ENOENT") {
      return null;
    }

    throw new StopError(`${file}: can't read it (${err.code ?? err.message}); stopped the run`, {
      cause: err,
    });
  });

  if (!info) {
    return { present: false, size: null, record: null, recordError: null, structure: null };
  }
  if (!info.isFile()) {
    throw new StopError(`${file}: not a regular file; move it aside, then run again`);
  }

  const read = await readRecord({ path: join(root, recordPath(storePath({ source, path }))) });
  const structure = await checkStructure({ path: file, signal });

  // A copied or misplaced sidecar describes some other file, so it's broken here.
  if (read.record && read.record.path !== path) {
    const recordError = `record is for ${read.record.path}`;

    return { present: true, size: info.size, record: null, recordError, structure };
  }

  return {
    present: true,
    size: info.size,
    record: read.record,
    recordError: read.error,
    structure,
  };
};

/**
 * Hash a whole file. Like the zip check, `signal` can end it, and with `stallMs` it gives up when
 * it reads nothing for that long, settling at once either way (see `watched`).
 *
 * @param {{
 *   path: string,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 *   openStream?: import("../stall.mjs").OpenStream,
 * }} opts `openStream` is for tests
 * @returns {Promise<string>} the file's sha256, as lowercase hex
 * @throws {import("../stall.mjs").StallError} when `stallMs` passes with nothing read
 */
export const hashFile = ({ path, signal, stallMs, openStream = openFile }) =>
  watched({
    signal,
    stallMs,
    what: "hashing",
    work: async ({ touch, track }) => {
      const hash = createHash("sha256");
      const source = openStream({ path });
      track(source);
      for await (const chunk of source) {
        touch();
        hash.update(chunk);
      }

      return hash.digest("hex");
    },
  });

/**
 * @param {string} path
 * @returns {Promise<{ bytes: Buffer, version: string } | null>} the index file and its sha256, or
 *   `null` when there's none
 * @throws {StopError} when it can't be read
 */
const readIndex = async (path) => {
  try {
    const bytes = await readFile(path);

    return { bytes, version: createHash("sha256").update(bytes).digest("hex") };
  } catch (err) {
    const { code, message } = /** @type {NodeJS.ErrnoException} */ (err);
    if (code === "ENOENT") {
      return null;
    }

    throw new StopError(`${path}: can't read it (${code ?? message}); stopped the run`);
  }
};

/**
 * Write the index to a temp name, then rename it into place if the index there is still `version`.
 * A write by another process between that check and the rename is lost.
 *
 * @param {{ path: string, bytes: Buffer, version: string | null }} opts
 * @throws {Error} with code `ECHANGED` when the index isn't `version`
 * @throws {StopError} when it can't be written
 */
const writeIndex = async ({ path, bytes, version }) => {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;

  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temp, bytes);
    if (((await readIndex(path))?.version ?? null) !== version) {
      throw indexChanged(path);
    }

    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    const { code, message } = /** @type {NodeJS.ErrnoException} */ (err);
    if (err instanceof StopError || code === "ECHANGED") {
      throw err;
    }

    throw new StopError(`${path}: can't write it (${code ?? message}); stopped the run`);
  }
};

export const apiVersion = STORE_API;

/**
 * @param {string} location a path, or a `file:` URL
 * @returns {string} the store directory
 * @throws {UsageError} for a `file:` URL that isn't a local path
 */
const rootOf = (location) => {
  if (!/^file:/i.test(location)) {
    return location;
  }

  try {
    return fileURLToPath(location);
  } catch (err) {
    throw new UsageError(
      `--store: invalid file URL ${location} (${/** @type {Error} */ (err).message})`,
    );
  }
};

/**
 * Open a disk store. Directories are made on the first write, not here.
 *
 * @param {Omit<import("./store.mjs").StoreOptions, "env"> & { env?: Record<string, string | undefined> }} opts
 * @returns {Store}
 * @throws {UsageError} for a bad `file:` URL
 */
export const create = ({ location, statfs, stat: statOf }) => {
  const root = rootOf(location);
  /** @param {string} rel */
  const local = (rel) => join(root, rel);

  return {
    kind: "disk",
    location: root,
    probe: ({ source, path, signal }) => probe({ root, source, path, signal }),
    get: async ({ rel, to, signal }) => {
      signal?.throwIfAborted();
      await mkdir(dirname(to), { recursive: true });
      await copyNew({ from: local(rel), to, signal });
    },
    // No abort between the file and its record: a file left with no record would be adopted later
    // as a manual save.
    put: async ({ rel, from, record, signal }) => {
      await copyIntoStore({ from, to: local(rel), signal });
      await writeRecord({ path: local(recordPath(rel)), record });
    },
    readIndex: async ({ source, signal }) => {
      signal?.throwIfAborted();

      return readIndex(local(indexPath({ source })));
    },
    writeIndex: async ({ source, bytes, version, signal }) => {
      signal?.throwIfAborted();
      await writeIndex({ path: local(indexPath({ source })), bytes, version });
    },
    local,
    adopt: ({ rel, record }) => writeRecord({ path: local(recordPath(rel)), record }),
    names: (dir) =>
      readdir(local(dir)).catch((/** @type {NodeJS.ErrnoException} */ err) => {
        if (err.code === "ENOENT") {
          return [];
        }

        throw new StopError(
          `${local(dir)}: can't read it (${err.code ?? err.message}); stopped the run`,
        );
      }),
    prepare: async ({ size, stagingDir }) => {
      await mkdir(root, { recursive: true });
      if (await sameFilesystem({ dirs: [stagingDir, root], stat: statOf })) {
        return { ok: true };
      }

      return freeSpace({ dir: root, size, statfs });
    },
  };
};
