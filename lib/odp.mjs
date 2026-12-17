// The ODP API client: product listings and two-leg file downloads. The key goes only to the API
// host. Nothing here retries a download, and no detail it returns holds the key or a query string.

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import { StopError, describeError } from "./errors.mjs";
import { noProgress } from "./progress.mjs";
import { StallError, stallWatch } from "./stall.mjs";
import { removePart } from "./store/staging.mjs";
import { checkFull } from "./zip.mjs";

/** @typedef {import("./ledger/records.mjs").SentResult} SentResult */
/** @typedef {import("./stall.mjs").StallWatch} StallWatch */
/** @typedef {import("./progress.mjs").ProgressEvent} ProgressEvent */

/** The real ODP API. Tests pass their own `apiBase`. */
export const ODP_API_BASE = "https://api.uspto.gov";

const FILES_PATH = "/api/v1/datasets/products/files/";
const PRODUCTS_PATH = "/api/v1/datasets/products/";
const USER_AGENT = "patent-fetch";
const PAGE_LIMIT = 100;
export const PAGE_GAP_MS = 1000;
const RETRY_MS = 5000;
const LISTING_TIMEOUT_MS = 120_000;
/** A download with no response or body data for this long is abandoned as `stalled`. */
export const STALL_MS = 60_000;
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * One file in a product listing.
 *
 * @typedef {object} ListingEntry
 * @property {string} fileName
 * @property {string} uri `fileDownloadURI`
 * @property {number} fileSize
 * @property {string} lastModified `fileLastModifiedDateTime`, verbatim
 */

/**
 * @typedef {object} Downloaded
 * @property {SentResult} result
 * @property {Record<string, unknown>} detail non-secret facts: no key, no query strings
 * @property {string} [sha256] when `result` is `ok`
 */

/** An HTTP 429 on a listing call. The caller records the block and stops the run. */
export class ListingQuotaError extends StopError {
  name = "ListingQuotaError";

  /** @param {{ product: string, detail: Record<string, unknown> }} opts */
  constructor({ product, detail }) {
    super(`${product} listing: HTTP 429; stopped the run with no retry`);
    this.detail = detail;
  }
}

/** @type {(ms: number) => Promise<unknown>} */
const defaultSleep = (ms) => delay(ms);

/** @returns {number} */
const defaultNow = () => performance.now();

/**
 * @param {{ apiBase: string, path: string }} opts `path` is `{product}/{year}/{file}`
 * @returns {string} the API download URI for a listing path
 */
export const fileUri = ({ apiBase, path }) => `${apiBase}${FILES_PATH}${path}`;

/**
 * @param {string} url
 * @returns {string} the URL with no query string or fragment
 */
const bare = (url) => {
  const u = new URL(url);

  return `${u.origin}${u.pathname}`;
};

/**
 * @param {unknown} value
 * @returns {number | null} a safe integer from a number or a string of digits
 */
const parseSize = (value) => {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;

  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>} `value` if it's an object, else an empty one
 */
const obj = (value) =>
  typeof value === "object" && value !== null ? /** @type {Record<string, unknown>} */ (value) : {};

/**
 * @param {unknown} page a parsed listing page
 * @returns {unknown} its `bulkDataProductBag[0].productFileBag.fileDataBag`, or `[]` when absent
 */
const fileBag = (page) => {
  const products = obj(page).bulkDataProductBag;
  const product = Array.isArray(products) ? products[0] : undefined;

  return obj(obj(product).productFileBag).fileDataBag ?? [];
};

/**
 * @param {{ product: string, raw: unknown }} opts
 * @returns {ListingEntry}
 * @throws {StopError} when a field is missing or `fileSize` isn't a safe integer
 */
const parseEntry = ({ product, raw }) => {
  const f = obj(raw);
  const fileName = f.fileName;
  const fileSize = parseSize(f.fileSize);
  const lastModified = f.fileLastModifiedDateTime;
  const uri = f.fileDownloadURI;

  if (typeof fileName !== "string" || fileName === "") {
    throw new StopError(`${product} listing: an entry has no fileName`);
  }
  if (fileSize === null) {
    throw new StopError(`${product} listing: ${fileName} has a bad fileSize`);
  }
  if (typeof lastModified !== "string" || lastModified === "") {
    throw new StopError(`${product} listing: ${fileName} has no fileLastModifiedDateTime`);
  }
  if (typeof uri !== "string" || uri === "") {
    throw new StopError(`${product} listing: ${fileName} has no fileDownloadURI`);
  }

  return { fileName, uri, fileSize, lastModified };
};

/**
 * One listing page request, retried once at least 5 s later on a network error or 5xx.
 *
 * @param {{
 *   product: string,
 *   url: string,
 *   key: string,
 *   sleep: (ms: number) => Promise<unknown>,
 *   signal?: AbortSignal,
 *   progress: (event: ProgressEvent) => void,
 * }} opts
 * @returns {Promise<unknown>} the parsed JSON
 * @throws {ListingQuotaError} on HTTP 429
 * @throws {StopError} on a second failure, another status, or a body that isn't JSON
 */
const listingPage = async ({ product, url, key, sleep, signal, progress }) => {
  const offset = new URL(url).searchParams.get("offset");
  /** @type {string} */
  let failure = "";

  for (let tries = 0; tries < 2; tries++) {
    if (tries > 0) {
      progress({ type: "listing-retry", product, failure, waitMs: RETRY_MS });
      await sleep(RETRY_MS);
    }

    /** @type {Response} */
    let res;
    try {
      const timeout = AbortSignal.timeout(LISTING_TIMEOUT_MS);
      res = await fetch(url, {
        headers: { "x-api-key": key, "user-agent": USER_AGENT, accept: "application/json" },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }

      failure = describeError(err);
      continue;
    }

    if (res.status === 429) {
      await res.body?.cancel();
      throw new ListingQuotaError({ product, detail: { status: 429, offset: Number(offset) } });
    }
    if (res.status >= 500) {
      await res.body?.cancel();
      failure = `HTTP ${res.status}`;
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new StopError(`${product} listing: HTTP ${res.status}; stopped the run`);
    }

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new StopError(`${product} listing: the response isn't JSON; stopped the run`);
    }
  }

  throw new StopError(`${product} listing: ${failure}, twice; stopped the run`);
};

/**
 * Fetch a product's whole listing. Pages by `offset` until a page is empty or adds no new file
 * name, and takes the union. ODP's count fields aren't trusted. Pages start at least 1 s apart.
 *
 * @param {{
 *   product: string,
 *   apiBase?: string,
 *   key: string,
 *   sleep?: (ms: number) => Promise<unknown>,
 *   now?: () => number,
 *   signal?: AbortSignal,
 *   progress?: (event: ProgressEvent) => void,
 * }} opts `now` is a millisecond clock, injectable with `sleep` for tests; `progress` gets the
 *   listing events
 * @returns {Promise<Map<string, ListingEntry>>} by `fileName`
 * @throws {ListingQuotaError} on HTTP 429
 * @throws {StopError} for a failed call or a bad listing
 */
export const fetchListing = async ({
  product,
  apiBase = ODP_API_BASE,
  key,
  sleep = defaultSleep,
  now = defaultNow,
  signal,
  progress = noProgress,
}) => {
  /** @type {Map<string, ListingEntry>} */
  const files = new Map();
  /** @type {number | null} */
  let lastStart = null;
  let pages = 0;
  const began = now();
  progress({ type: "listing-start", product });

  for (let offset = 0; ; offset += PAGE_LIMIT) {
    if (lastStart !== null) {
      const wait = lastStart + PAGE_GAP_MS - now();
      if (wait > 0) {
        progress({ type: "gap", call: "listing", ms: wait });
        await sleep(wait);
      }
    }

    lastStart = now();
    const query = new URLSearchParams({
      offset: String(offset),
      limit: String(PAGE_LIMIT),
      includeFiles: "true",
    });
    const url = `${apiBase}${PRODUCTS_PATH}${encodeURIComponent(product)}?${query}`;
    const bag = fileBag(await listingPage({ product, url, key, sleep, signal, progress }));

    if (!Array.isArray(bag)) {
      throw new StopError(`${product} listing: fileDataBag isn't a list; stopped the run`);
    }

    const before = files.size;
    for (const raw of bag) {
      const entry = parseEntry({ product, raw });
      if (!files.has(entry.fileName)) {
        files.set(entry.fileName, entry);
      }
    }

    // The last request, which adds nothing, isn't a page of the listing.
    if (bag.length === 0 || files.size === before) {
      progress({ type: "listing-done", product, files: files.size, pages, ms: now() - began });
      return files;
    }

    pages++;
    progress({ type: "listing-page", product, offset, files: bag.length });
  }
};

/**
 * Check a listing URI before anything is reserved or sent.
 *
 * @param {{ uri: string, apiBase?: string, path: string }} opts `path` is the expected listing path
 * @returns {string | null} what's wrong, or `null` when it's the API file URI for `path`
 */
export const uriProblem = ({ uri, apiBase = ODP_API_BASE, path }) => {
  if (!uri.startsWith(`${apiBase}${FILES_PATH}`)) {
    return `its listing URI isn't under ${apiBase}${FILES_PATH}`;
  }
  if (uri !== fileUri({ apiBase, path })) {
    return `its listing URI doesn't match the expected path ${path}`;
  }

  return null;
};

/**
 * Stream a response body to `partPath`, hashing it and keeping its first 4 bytes.
 *
 * @param {{
 *   res: Response,
 *   partPath: string,
 *   signal?: AbortSignal,
 *   onChunk?: (bytes: number) => void,
 * }} opts `onChunk` gets each chunk's size as it arrives
 * @returns {Promise<{ bytes: number, sha256: string, head: Buffer }>}
 */
const save = async ({ res, partPath, signal, onChunk }) => {
  const hash = createHash("sha256");
  let bytes = 0;
  let head = Buffer.alloc(0);

  /** @param {AsyncIterable<Buffer>} source */
  async function* tap(source) {
    for await (const chunk of source) {
      onChunk?.(chunk.length);
      hash.update(chunk);
      bytes += chunk.length;
      if (head.length < ZIP_SIGNATURE.length) {
        head = Buffer.concat([head, chunk.subarray(0, ZIP_SIGNATURE.length - head.length)]);
      }
      yield chunk;
    }
  }

  await mkdir(dirname(partPath), { recursive: true });
  const body = res.body ? Readable.fromWeb(res.body) : Readable.from([]);
  await pipeline(body, tap, createWriteStream(partPath), signal ? { signal } : {});

  return { bytes, sha256: hash.digest("hex"), head };
};

/**
 * Download one file: the API leg with the key and redirects off, then the signed URL with only a
 * user agent. The body goes to `partPath` (a leftover is deleted first), and is checked: not HTML,
 * a zip signature, `Content-Length` (when sent) and `fileSize` in bytes, and the full zip test.
 * Anything short of `ok` deletes the `.part`. With no response or body data for `stallMs` on either
 * leg, or no data read by the zip test for as long, it gives up with `stalled`.
 *
 * @param {{
 *   uri: string,
 *   apiBase?: string,
 *   key: string,
 *   partPath: string,
 *   fileSize: number,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 *   file?: string,
 *   progress?: (event: ProgressEvent) => void,
 *   check?: typeof checkFull,
 * }} opts `uri` is the listing's `fileDownloadURI`; `stallMs` defaults to `STALL_MS`; `file` names
 *   the download in `progress` events, which report bytes, the zip check, and the end; `check` is
 *   the zip test, for tests
 * @returns {Promise<Downloaded>}
 * @throws {StopError} when `uri` isn't under the API file path, before any request
 * @throws {Error} when `signal` aborts, after deleting the `.part`
 */
export const download = async ({
  uri,
  apiBase = ODP_API_BASE,
  key,
  partPath,
  fileSize,
  signal,
  stallMs = STALL_MS,
  file = "",
  progress = noProgress,
  check = checkFull,
}) => {
  try {
    if (!uri.startsWith(`${apiBase}${FILES_PATH}`)) {
      throw new StopError(`${uri}: not under ${apiBase}${FILES_PATH}; sent nothing`);
    }

    await removePart(partPath);
    const watch = stallWatch({ signal, stallMs });
    try {
      const outcome = await fetchAndCheck({
        uri,
        apiBase,
        key,
        partPath,
        fileSize,
        signal,
        watch,
        file,
        progress,
        check,
      });
      if (outcome.result !== "ok") {
        await removePart(partPath);
      }

      return outcome;
    } catch (err) {
      await removePart(partPath);
      throw err;
    } finally {
      watch.stop();
    }
  } finally {
    // Every way out, even a rejected URI, so the reporter never keeps a download that ended early.
    progress({ type: "download-end", file });
  }
};

/**
 * @param {{
 *   uri: string,
 *   apiBase: string,
 *   key: string,
 *   partPath: string,
 *   fileSize: number,
 *   signal?: AbortSignal,
 *   watch: StallWatch,
 *   file: string,
 *   progress: (event: ProgressEvent) => void,
 *   check: typeof checkFull,
 * }} opts `signal` is the caller's; requests use `watch.signal`
 * @returns {Promise<Downloaded>}
 */
const fetchAndCheck = async ({
  uri,
  apiBase,
  key,
  partPath,
  fileSize,
  signal,
  watch,
  file,
  progress,
  check,
}) => {
  /** @type {"api" | "signed"} */
  let leg = "api";
  let received = 0;
  /** @type {Record<string, unknown>} */
  const detail = {};

  /** @returns {Downloaded} */
  const stalled = () => ({
    result: "stalled",
    detail: { ...detail, leg, bytes: received, stallMs: watch.stallMs },
  });

  /**
   * @param {{ url: string, headers: Record<string, string> }} opts
   * @returns {Promise<Response | Downloaded>}
   */
  const request = async ({ url, headers }) => {
    watch.touch();
    try {
      const res = await fetch(url, { redirect: "manual", headers, signal: watch.signal });
      watch.touch();
      return res;
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (watch.stalled()) {
        return stalled();
      }

      return { result: "http-error", detail: { ...detail, leg, error: describeError(err) } };
    }
  };

  const first = await request({
    url: uri,
    headers: { "x-api-key": key, "user-agent": USER_AGENT },
  });
  if (!(first instanceof Response)) {
    return first;
  }

  /** @type {Response} */
  let res = first;
  detail.apiStatus = first.status;
  const location = first.headers.get("location");

  if (first.status >= 300 && first.status < 400 && location) {
    await first.body?.cancel();
    const target = new URL(location, uri);
    detail.url = bare(target.href);
    const expires = target.searchParams.get("Expires");
    if (expires !== null) {
      detail.expires = expires;
    }

    if (target.host === new URL(apiBase).host) {
      return {
        result: "http-error",
        detail: { ...detail, reason: "the redirect stays on the API host" },
      };
    }

    leg = "signed";
    const second = await request({ url: target.href, headers: { "user-agent": USER_AGENT } });
    if (!(second instanceof Response)) {
      return second;
    }

    res = second;
  }

  detail.status = res.status;
  if (res.status !== 200) {
    await res.body?.cancel();
    return { result: res.status === 429 ? "quota-429" : "http-error", detail };
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (/text\/html/i.test(contentType)) {
    await res.body?.cancel();
    return { result: "html", detail: { ...detail, contentType } };
  }

  const lengthHeader = res.headers.get("content-length");
  const contentLength = lengthHeader === null ? null : parseSize(lengthHeader);
  /** @type {{ bytes: number, sha256: string, head: Buffer }} */
  let saved;
  try {
    saved = await save({
      res,
      partPath,
      signal: watch.signal,
      // The timer counts chunks pulled, so a disk write blocked for the whole timeout also counts
      // as a stall. A disk stuck that long is worth stopping for too.
      onChunk: (n) => {
        received += n;
        watch.touch();
        progress({ type: "download-bytes", file, bytes: received, size: fileSize });
      },
    });
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    if (watch.stalled()) {
      return stalled();
    }

    return { result: "http-error", detail: { ...detail, error: describeError(err) } };
  } finally {
    // The network part is over; stop the timer before the zip test, which can take a while on a
    // large file. `download` stops it again to cover the early returns.
    watch.stop();
  }

  const { bytes, sha256, head } = saved;
  const facts = { ...detail, bytes, contentLength, fileSize };

  if (head[0] === 0x3c) {
    return { result: "html", detail: facts };
  }
  if (!head.equals(ZIP_SIGNATURE)) {
    return { result: "rejected", detail: { ...facts, reason: "no zip signature" } };
  }
  if (contentLength !== null && bytes !== contentLength) {
    return { result: "rejected", detail: { ...facts, reason: "bytes differ from Content-Length" } };
  }
  if (bytes !== fileSize) {
    return { result: "rejected", detail: { ...facts, reason: "bytes differ from fileSize" } };
  }

  // The caller's signal, not the stall watch's: an abort here still deletes the `.part`. The check
  // has its own stall timer, on data read.
  progress({ type: "download-check", file });
  /** @type {import("./zip.mjs").ZipCheck} */
  let zip;
  try {
    zip = await check({ path: partPath, signal, stallMs: watch.stallMs });
  } catch (err) {
    if (err instanceof StallError) {
      return { result: "stalled", detail: { ...facts, stage: "check", stallMs: err.stallMs } };
    }

    throw err;
  }
  if (!zip.ok) {
    return { result: "rejected", detail: { ...facts, reason: zip.reason, zip: zip.detail } };
  }

  return { result: "ok", detail: facts, sha256 };
};
