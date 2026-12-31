// Staging: a download is written to `<file>.part` in its own directory, checked there, and only
// then moved into the store. Downloads are serial, so one file is staged at a time.

import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

/** Room kept free beyond a file's size, for its record and other writers on a shared disk. */
export const SPACE_MARGIN = 256 * 1024 * 1024;

/**
 * @typedef {{ ok: true } | { ok: false, dir: string, free: number, need: number }} SpaceCheck
 *   `dir` is the first directory short of room
 */

/**
 * @param {{ stagingDir: string, file: string }} opts `file` is the store path's file name
 * @returns {string}
 */
export const partPath = ({ stagingDir, file }) => join(stagingDir, `${file}.part`);

/**
 * Delete a `.part` left by an earlier run, or by a failed download in this one.
 *
 * @param {string} path
 * @returns {Promise<void>}
 */
export const removePart = (path) => rm(path, { force: true });

/**
 * Delete the files a killed run left behind: those in `dir` whose names end in `suffix`, last
 * written more than `olderThanMs` ago. Younger ones may be another run's.
 *
 * @param {{ dir: string, suffix: string, olderThanMs: number }} opts
 * @returns {Promise<void>}
 */
export const removeStale = async ({ dir, suffix, olderThanMs }) => {
  for (const name of await readdir(dir)) {
    if (!name.endsWith(suffix)) {
      continue;
    }

    const path = join(dir, name);
    // Another run can delete its own file at any time.
    const info = await stat(path).catch(() => null);
    if (info && Date.now() - info.mtimeMs > olderThanMs) {
      await removePart(path);
    }
  }
};

/** @param {unknown} err */
const codeOf = (err) => /** @type {NodeJS.ErrnoException} */ (err).code;

/**
 * Give `from` the name `to` without replacing a file already there. A hard link fails atomically
 * with `EEXIST`. Where the filesystem has no hard links, it checks and then renames, so a file
 * created between the two is still replaced.
 *
 * @param {{ from: string, to: string }} opts
 */
const placeNew = async ({ from, to }) => {
  try {
    await link(from, to);
  } catch (err) {
    if (codeOf(err) !== "EPERM" && codeOf(err) !== "ENOTSUP") {
      throw err;
    }

    const taken = await stat(to).then(
      () => true,
      (statErr) => (codeOf(statErr) === "ENOENT" ? false : Promise.reject(statErr)),
    );
    if (taken) {
      throw Object.assign(new Error(`EEXIST: ${to} already exists`), { code: "EEXIST" });
    }

    await rename(from, to);
    return;
  }

  await rm(from, { force: true });
};

/**
 * Copy `from` to the new file `to`, which must not exist. `signal` can end it, and a partial `to`
 * is deleted.
 *
 * @param {{ from: string, to: string, signal?: AbortSignal }} opts
 * @returns {Promise<void>}
 * @throws {Error} with code `EEXIST` when `to` exists, or the abort reason when `signal` aborts
 */
export const copyNew = async ({ from, to, signal }) => {
  const opts = signal ? { signal } : {};
  try {
    await pipeline(createReadStream(from), createWriteStream(to, { flags: "wx" }), opts);
  } catch (err) {
    if (codeOf(err) !== "EEXIST") {
      await rm(to, { force: true });
    }

    // Before Node 20.19 and 22.8, pipeline's AbortError leaves the abort reason off.
    if (signal?.aborted && err instanceof Error && err.name === "AbortError" && !err.cause) {
      err.cause = signal.reason;
    }

    throw err;
  }
};

/**
 * Copy a checked file into the store, never replacing a file already at `to`, and leave `from` in
 * place. It's a hard link where it can be. Otherwise it's copied to a temp name beside the target
 * first, so the store never holds half a file, and `signal` can end the copy.
 *
 * @param {{
 *   from: string,
 *   to: string,
 *   signal?: AbortSignal,
 *   link?: (from: string, to: string) => Promise<void>,
 * }} opts `link` is for tests
 * @returns {Promise<void>}
 * @throws {Error} with code `EEXIST` when `to` exists, or the abort reason when `signal` aborts
 */
export const copyIntoStore = async ({ from, to, signal, link: linkOf = link }) => {
  signal?.throwIfAborted();
  await mkdir(dirname(to), { recursive: true });
  try {
    await linkOf(from, to);
    return;
  } catch (err) {
    if (!["EXDEV", "EPERM", "ENOTSUP"].includes(codeOf(err) ?? "")) {
      throw err;
    }
  }

  const temp = join(dirname(to), `.${basename(to)}.${randomBytes(4).toString("hex")}.tmp`);
  await copyNew({ from, to: temp, signal });
  try {
    await placeNew({ from: temp, to });
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
};

/** @typedef {(path: string) => Promise<{ bavail: number | bigint, bsize: number | bigint }>} Statfs */
/** @typedef {(path: string) => Promise<{ dev: number | bigint }>} Stat */

/**
 * @param {{ dirs: [string, string], stat?: Stat }} opts `stat` is for tests
 * @returns {Promise<boolean>} whether both directories, which must exist, are on one filesystem
 */
export const sameFilesystem = async ({ dirs, stat: statOf = stat }) => {
  const [a, b] = await Promise.all(dirs.map((dir) => statOf(dir)));

  return a?.dev === b?.dev;
};

/**
 * Check that `dir`, which must exist, has `size` plus `SPACE_MARGIN` bytes free.
 *
 * @param {{ dir: string, size: number, statfs?: Statfs }} opts `statfs` is for tests
 * @returns {Promise<SpaceCheck>}
 */
export const freeSpace = async ({ dir, size, statfs: statfsOf = statfs }) => {
  const need = size + SPACE_MARGIN;
  const { bavail, bsize } = await statfsOf(dir);
  const free = Number(bavail) * Number(bsize);

  return free < need ? { ok: false, dir, free, need } : { ok: true };
};
