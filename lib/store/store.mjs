// The store contract. The download run reads and writes a store only through a `Store`, and a
// store module is picked by its location's scheme (see `registry.mjs`).

/** The contract version every store module exports as `apiVersion`. */
export const STORE_API = 1;

/**
 * @param {string} where the index's printable location
 * @returns {Error} what `writeIndex` throws when the stored index isn't the one last read, with code
 *   `ECHANGED`
 */
export const indexChanged = (where) =>
  Object.assign(new Error(`${where}: changed since it was read`), { code: "ECHANGED" });

/**
 * Facts about one file in a store. Judging them is `judge.mjs`'s job.
 *
 * @typedef {object} Probe
 * @property {boolean} present the store holds a file at the path
 * @property {number | null} size bytes, when present
 * @property {import("./record.mjs").FileRecord | null} record
 * @property {string | null} recordError set when a record exists but is invalid
 * @property {import("../zip.mjs").ZipCheck | null} structure the zip structure check, or `null`
 *   when the store can't check it without reading the whole file
 * @property {string | null} [etag] an id that changes whenever the stored bytes do, such as an S3
 *   ETag, for a store that has one
 */

/**
 * One store, opened for a run. `rel` is a store path from `layout.mjs`.
 *
 * @typedef {object} Store
 * @property {string} kind such as `disk`; a run has one store per kind
 * @property {string} location printable, never a secret
 * @property {(opts: {
 *   source: string,
 *   path: string,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 * }) => Promise<Probe>} probe facts only, never writes. `path` is the listing path. `stallMs` is for
 *   a store that makes requests, and disk ignores it
 * @property {(opts: {
 *   rel: string,
 *   to: string,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 *   onBytes?: (bytes: number) => void,
 * }) => Promise<void>} get copy the file to the local path `to`, which must not exist, and delete a
 *   partial `to` on failure. `stallMs`: give up when no bytes move for that long, throwing a
 *   `StallError`. `onBytes` gets the total bytes moved so far. Disk may ignore both
 * @property {(opts: {
 *   rel: string,
 *   from: string,
 *   record: import("./record.mjs").FileRecord,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 *   onBytes?: (bytes: number) => void,
 * }) => Promise<void>} put copy the local file `from`, then its record, into the store. Leaves
 *   `from` in place, and never replaces a file: throws an error with code `EEXIST` instead. A store
 *   that hashes what it reads throws a `SourceMismatchError`, storing nothing, when `from` doesn't
 *   match `record.sha256`
 * @property {(opts: {
 *   source: string,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 * }) => Promise<{ bytes: Buffer, version: string } | null>} readIndex the source's patent index, or
 *   `null` when there's none. `version` is for `writeIndex`. Throws a `StopError` when it can't be
 *   read
 * @property {(opts: {
 *   source: string,
 *   bytes: Buffer,
 *   version: string | null,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 * }) => Promise<void>} writeIndex replace the source's patent index whole. `version` is what
 *   `readIndex` returned, or `null` for no index. Throws an error with code `ECHANGED` when the
 *   stored index is a different one. It takes a source, not a path, so nothing can replace a bulk
 *   file through it
 * @property {(rel: string) => string} [local] the file's local path, for a store that has one
 * @property {(opts: { rel: string, record: import("./record.mjs").FileRecord }) => Promise<void>} [adopt]
 *   record a file already in place
 * @property {(dir: string, opts?: { signal?: AbortSignal, stallMs?: number }) => Promise<string[]>} [names]
 *   the file names in one store folder, such as `uspto/ptgrxml/2024`: `[]` when there's no such
 *   folder, and a `StopError` when it can't be read. `signal` and `stallMs` are for a store that
 *   makes requests, and disk ignores them
 * @property {(opts: {
 *   size: number,
 *   stagingDir: string,
 * }) => Promise<import("./staging.mjs").SpaceCheck>} [prepare] make room ready for one file of
 *   `size`. The core has already checked `stagingDir`, so a store on the same filesystem may skip
 *   its own check
 */

/**
 * A store implementation. Built in, and chosen by scheme in `registry.mjs`.
 *
 * @typedef {object} StoreModule
 * @property {number} apiVersion `STORE_API`
 * @property {(opts: StoreOptions) => Store} create validate the location and config, with no I/O;
 *   throws a `UsageError` starting `--store:` for a bad one
 */

/**
 * What `create` gets. The registry maps each location scheme to a module, so a module doesn't list
 * its own. `statfs`, `stat`, `fetch`, and `now` are for tests, and a store with no local files ignores them.
 *
 * @typedef {object} StoreOptions
 * @property {string} location
 * @property {Record<string, string | undefined>} env
 * @property {import("./staging.mjs").Statfs} [statfs]
 * @property {import("./staging.mjs").Stat} [stat]
 * @property {typeof fetch} [fetch] for tests, and a store that makes no HTTP requests ignores it
 * @property {() => string} [now] the clock for request signing, as a timestamp. For tests
 * @property {(event: import("../progress.mjs").ProgressEvent) => void} [progress] where a store
 *   reports what it does, such as a retry. Disk ignores it
 * @property {(ms: number, signal?: AbortSignal) => Promise<unknown>} [sleep] waits `ms`, rejecting
 *   when `signal` aborts. For a store that retries, and for tests. Disk ignores it
 */
