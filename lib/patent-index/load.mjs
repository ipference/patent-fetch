// Reads a store's patent index, for `index` and `find`.

import { StopError, describeError } from "../errors.mjs";
import { indexPath } from "../store/layout.mjs";
import { parseIndex } from "./format.mjs";

/** @typedef {import("../store/store.mjs").Store} Store */

/**
 * @param {{ store: Store, source: string }} opts
 * @returns {string} where the store's index is, for messages
 */
export const indexLocation = ({ store, source }) => {
  const rel = indexPath({ source });

  return store.local?.(rel) ?? `${store.location}/${rel}`;
};

/**
 * Call a store, turning a remote one's network failure or stall into a stop. A `StopError`, an
 * abort, a changed index, and a disk error are thrown as they are.
 *
 * @template T
 * @param {{ store: Store, what: string, fn: () => Promise<T> }} opts `what` starts the message, such
 *   as `listing s3://patents`
 * @returns {Promise<T>}
 * @throws {StopError}
 */
export const storeCall = async ({ store, what, fn }) => {
  try {
    return await fn();
  } catch (err) {
    const { name, code } = /** @type {NodeJS.ErrnoException} */ (err);
    if (store.local || err instanceof StopError || name === "AbortError" || code === "ECHANGED") {
      throw err;
    }

    throw new StopError(`${what} failed (${describeError(err)}); stopped the run`, { cause: err });
  }
};

/**
 * @param {{ store: Store, source: string, signal?: AbortSignal, stallMs: number }} opts
 * @returns {Promise<{ entries: import("./format.mjs").Entries, version: string } | null>} `null`
 *   when the store has no index. `version` is for the store's `writeIndex`
 * @throws {StopError} when it can't be read, or isn't valid
 */
export const loadIndex = async ({ store, source, signal, stallMs }) => {
  const where = indexLocation({ store, source });
  const read = await storeCall({
    store,
    what: `reading ${where}`,
    fn: () => store.readIndex({ source, signal, stallMs }),
  });

  return (
    read && {
      entries: await parseIndex({ bytes: read.bytes, source, where }),
      version: read.version,
    }
  );
};
