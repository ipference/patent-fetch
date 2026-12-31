// The S3 store: files as objects in an S3-compatible bucket (R2, AWS S3, B2), with the record as
// user metadata. Path-style URLs, SigV4 headers, no multipart, no SDK.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import { SourceMismatchError, StopError, UsageError, describeError } from "../errors.mjs";
import { StallError, watched } from "../stall.mjs";
import { indexPath, storePath } from "./layout.mjs";
import { recordProblem } from "./record.mjs";
import { encodeRfc3986, signRequest } from "./sigv4.mjs";
import { STORE_API, indexChanged } from "./store.mjs";

/** @typedef {import("./store.mjs").Probe} Probe */
/** @typedef {import("./store.mjs").Store} Store */
/** @typedef {import("./record.mjs").FileRecord} FileRecord */

export const apiVersion = STORE_API;

const ENDPOINT_ENV = "PATENT_FETCH_S3_ENDPOINT";
const KEY_ID_ENV = "PATENT_FETCH_S3_ACCESS_KEY_ID";
const SECRET_ENV = "PATENT_FETCH_S3_SECRET_ACCESS_KEY";
const REGION_ENV = "PATENT_FETCH_S3_REGION";

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const META_PREFIX = "x-amz-meta-";
/** An index upload is sent in pieces of this many bytes, so a slow one isn't taken for a stall. */
const PIECE_BYTES = 64 * 1024;
/** Waits before the second and third attempts at a request. */
const RETRY_WAITS_MS = [5000, 30000];
/** Printable ASCII with no space at either end: HTTP would trim it, so the stored value differs. */
const META_VALUE_RE = /^(?:[!-~]|[!-~][ -~]*[!-~])$/;
/** The five predefined XML entities. */
const XML_ENTITIES = /** @type {Record<string, string>} */ ({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
});

/**
 * @param {string} text XML character data
 * @returns {string} with the five predefined entities and numeric references decoded
 */
const xmlText = (text) =>
  text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(\w+));/g, (ref, hex, dec, name) =>
    hex || dec
      ? String.fromCodePoint(Number.parseInt(hex ?? dec, hex ? 16 : 10))
      : (XML_ENTITIES[name] ?? ref),
  );

/**
 * @param {{ env: Record<string, string | undefined>, name: string }} opts
 * @returns {string} a variable that must be set and non-empty
 * @throws {UsageError} naming the variable
 */
const required = ({ env, name }) => {
  const value = env[name];
  if (!value) {
    throw new UsageError(`${name}: not set; an s3 store needs it`);
  }

  return value;
};

/**
 * @param {string} location `s3://<bucket>[/<prefix>]`
 * @returns {{ bucket: string, prefix: string }}
 * @throws {UsageError} starting `--store:`, never echoing userinfo
 */
const parseLocation = (location) => {
  const bad = (/** @type {string} */ why) =>
    new UsageError(`--store: invalid s3 location, ${why} (expected s3://<bucket>[/<prefix>])`);

  if (/[?#]/.test(location)) {
    throw bad("it has a query or fragment");
  }

  /** @type {URL} */
  let url;
  try {
    url = new URL(location);
  } catch {
    throw bad("it isn't a valid URL");
  }

  if (url.username || url.password || location.includes("@")) {
    throw bad("it has userinfo; set the keys in the environment instead");
  }
  if (url.port) {
    throw bad("it has a port");
  }
  if (!BUCKET_RE.test(url.hostname)) {
    throw bad(`${JSON.stringify(url.hostname)} isn't a valid bucket name`);
  }

  /** @type {string} */
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    throw bad("the prefix isn't valid percent-encoding");
  }

  return { bucket: url.hostname, prefix: path.replace(/^\/+/, "").replace(/\/+$/, "") };
};

/**
 * @param {string} text
 * @returns {string} the endpoint's origin and path, with no trailing `/`
 * @throws {UsageError}
 */
const parseEndpoint = (text) => {
  /** @type {URL} */
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new UsageError(`${ENDPOINT_ENV}: not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UsageError(`${ENDPOINT_ENV}: must be an http: or https: URL`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new UsageError(`${ENDPOINT_ENV}: must have no userinfo, query, or fragment`);
  }

  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
};

/**
 * @param {FileRecord} record
 * @returns {Record<string, string>} `x-amz-meta-*` headers, numbers as decimal strings
 */
const metaHeaders = (record) =>
  Object.fromEntries(Object.entries(record).map(([k, v]) => [`${META_PREFIX}${k}`, String(v)]));

/**
 * @param {Headers} headers
 * @returns {Record<string, string>} the user metadata, names without the prefix
 */
const metaOf = (headers) => {
  /** @type {Record<string, string>} */
  const meta = {};
  for (const [name, value] of headers) {
    if (name.startsWith(META_PREFIX)) {
      meta[name.slice(META_PREFIX.length)] = value;
    }
  }

  return meta;
};

/**
 * @param {{ err: unknown, signal?: AbortSignal }} opts
 * @returns {boolean} whether a request that failed with `err` is worth another attempt: HTTP 5xx or
 *   429, a stall, or a network error. Never an abort, another status, or any other error
 */
export const retryable = ({ err, signal }) => {
  if (signal?.aborted || !(err instanceof Error) || err.name === "AbortError") {
    return false;
  }
  if (err instanceof StopError) {
    const { status } = /** @type {{ status?: unknown }} */ (err);

    return typeof status === "number" && ((status >= 500 && status < 600) || status === 429);
  }
  if (err instanceof StallError) {
    return true;
  }

  // `fetch` rejects with a TypeError when the connection fails or drops. A failed read of an
  // upload's source is mapped to its own error first, in `put`.
  return err instanceof TypeError;
};

/**
 * Open an S3 store. No I/O.
 *
 * @param {import("./store.mjs").StoreOptions} opts
 * @returns {Store}
 * @throws {UsageError} for a bad location, or an unset or invalid variable
 */
export const create = ({
  location,
  env,
  fetch: fetchWith = fetch,
  now,
  progress,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
}) => {
  const { bucket, prefix } = parseLocation(location);
  const endpoint = parseEndpoint(required({ env, name: ENDPOINT_ENV }));
  const accessKeyId = required({ env, name: KEY_ID_ENV });
  const secretAccessKey = required({ env, name: SECRET_ENV });
  const region = env[REGION_ENV] || "auto";
  const printable = `s3://${bucket}${prefix ? `/${prefix}` : ""}`;

  /** @param {string} rel */
  const keyOf = (rel) => (prefix ? `${prefix}/${rel}` : rel);

  /**
   * One signed request, with the response handed to `handle`. Stalls and aborts settle at once.
   *
   * @template T
   * @param {{
   *   method: "HEAD" | "GET" | "PUT",
   *   key: string,
   *   query?: string,
   *   headers?: Record<string, string>,
   *   body?: (opts: { touch: () => void, track: import("../stall.mjs").Reads["track"] }) => AsyncIterable<Buffer>,
   *   signal?: AbortSignal,
   *   stallMs?: number,
   *   what: string,
   *   handle: (opts: { res: Response, reads: import("../stall.mjs").Reads }) => Promise<T>,
   * }} opts
   * @returns {Promise<T>}
   */
  const send = ({ method, key, query, headers, body, signal, stallMs, what, handle }) =>
    watched({
      signal,
      stallMs,
      what,
      work: async (reads) => {
        const path = key ? `/${key.split("/").map(encodeRfc3986).join("/")}` : "";
        const url = `${endpoint}/${bucket}${path}${query ? `?${query}` : ""}`;
        const { headers: signed } = signRequest({
          method,
          url,
          headers,
          region,
          accessKeyId,
          secretAccessKey,
          now,
        });
        /** @type {RequestInit & { duplex?: "half" }} */
        const init = { method, headers: signed, signal: reads.signal };
        if (body) {
          init.body = /** @type {NonNullable<RequestInit["body"]>} */ (
            /** @type {unknown} */ (Readable.from(body(reads), { objectMode: false }))
          );
          init.duplex = "half";
        }

        const res = await fetchWith(url, init);

        return handle({ res, reads });
      },
    });

  /**
   * Run `fn`, at most three times in all, again after a failure `retryable` allows. Before each wait
   * it reports a `store-retry`. The last failure is thrown as it came.
   *
   * @template T
   * @param {{ key: string, signal?: AbortSignal, fn: (opts: { retry: boolean }) => Promise<T> }} opts
   *   `key` names the file, or a folder ending in `/`, in the report. `retry` tells `fn` an earlier attempt failed
   * @returns {Promise<T>}
   */
  const withRetry = async ({ key, signal, fn }) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn({ retry: attempt > 0 });
      } catch (err) {
        const waitMs = RETRY_WAITS_MS[attempt];
        if (waitMs === undefined || !retryable({ err, signal })) {
          throw err;
        }

        const { status } = /** @type {{ status?: unknown }} */ (err);
        progress?.({
          type: "store-retry",
          location: printable,
          // A folder, for a listing, is named in full.
          file: key.endsWith("/") ? key : (key.split("/").at(-1) ?? key),
          failure: typeof status === "number" ? `HTTP ${status}` : describeError(err),
          waitMs,
        });
        await sleep(waitMs, signal);
      }
    }
  };

  /**
   * @param {{ method: string, key: string, res: Response }} opts
   * @returns {Promise<never>}
   */
  const refused = async ({ method, key, res }) => {
    await res.body?.cancel().catch(() => {});

    throw Object.assign(
      new StopError(
        `s3://${bucket}${key ? `/${key}` : ""}: ${method} failed with HTTP ${res.status}; stopped the run`,
      ),
      { status: res.status },
    );
  };

  /**
   * @param {{ key: string, signal?: AbortSignal, stallMs?: number }} opts
   * @returns {Promise<{
   *   size: number,
   *   meta: Record<string, string>,
   *   etag: string | null,
   * } | null>} `null` for a 404
   */
  const head = ({ key, signal, stallMs }) =>
    withRetry({
      key,
      signal,
      fn: () =>
        send({
          method: "HEAD",
          key,
          signal,
          stallMs,
          what: "s3 head",
          handle: async ({ res }) => {
            if (res.status === 404) {
              return null;
            }
            if (!res.ok) {
              return refused({ method: "HEAD", key, res });
            }

            const length = res.headers.get("content-length");
            if (length === null || !DECIMAL_RE.test(length)) {
              throw new StopError(`s3://${bucket}/${key}: HEAD gave no valid content-length`);
            }

            return {
              size: Number(length),
              meta: metaOf(res.headers),
              etag: res.headers.get("etag"),
            };
          },
        }),
    });

  /**
   * Stop on a bucket listing's failure: a missing bucket, refused permission, or any other status.
   *
   * @param {{ res: Response, prefix?: string }} opts `prefix` is the folder listed, if any
   * @returns {Promise<void>} when the response is ok
   */
  const listingOk = async ({ res, prefix = "" }) => {
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      throw new StopError(`s3://${bucket}: no such bucket (HTTP 404); stopped the run`);
    }
    if (res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new StopError(
        `s3://${bucket}: listing the bucket was refused (HTTP 403); check the credentials, and that they may list the bucket; stopped the run`,
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(
        new StopError(
          `s3://${bucket}${prefix ? `/${prefix}` : ""}: listing failed with HTTP ${res.status}; stopped the run`,
        ),
        { status: res.status },
      );
    }
  };

  /**
   * One listing of at most one key, so a mistyped or missing bucket stops the run before any probe
   * reads as missing and costs an ODP download. A HEAD's 404 can't tell a missing bucket from a
   * missing key.
   *
   * @param {{ key: string, signal?: AbortSignal, stallMs?: number }} opts `key` is the probe's, for
   *   the retry report
   * @returns {Promise<void>}
   */
  const checkBucket = ({ key, signal, stallMs }) =>
    withRetry({
      key,
      signal,
      fn: () =>
        send({
          method: "GET",
          key: "",
          query: "list-type=2&max-keys=1",
          signal,
          stallMs,
          what: "s3 bucket check",
          handle: async ({ res }) => {
            await listingOk({ res });
            await res.body?.cancel().catch(() => {});
          },
        }),
    });
  /** @type {Promise<void> | null} */
  let bucketChecked = null;

  /**
   * One page of a `ListObjectsV2` listing of the keys under `prefix`, not in a deeper folder.
   *
   * @param {{ prefix: string, token: string | null, signal?: AbortSignal, stallMs?: number }} opts
   * @returns {Promise<{ keys: string[], next: string | null }>}
   */
  const listPage = ({ prefix, token, signal, stallMs }) =>
    withRetry({
      key: prefix,
      signal,
      fn: () =>
        send({
          method: "GET",
          key: "",
          query: [
            ...(token === null ? [] : [`continuation-token=${encodeRfc3986(token)}`]),
            "delimiter=%2F",
            "list-type=2",
            `prefix=${encodeRfc3986(prefix)}`,
          ].join("&"),
          signal,
          stallMs,
          what: "s3 list",
          handle: async ({ res, reads }) => {
            await listingOk({ res, prefix });
            // Read by chunk, so a slow page that's still arriving doesn't count as a stall.
            const chunks = [];
            for await (const chunk of res.body ?? []) {
              reads.touch();
              chunks.push(chunk);
            }
            const xml = Buffer.concat(chunks).toString("utf8");
            const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
            const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1];
            if (truncated && !next) {
              throw new StopError(
                `s3://${bucket}/${prefix}: a truncated listing gave no continuation token; stopped the run`,
              );
            }

            return {
              keys: [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => xmlText(m[1] ?? "")),
              next: truncated && next ? xmlText(next) : null,
            };
          },
        }),
    });

  return {
    kind: "s3",
    location: printable,
    names: async (dir, { signal, stallMs } = {}) => {
      const prefix = `${keyOf(dir)}/`;
      /** @type {string[]} */
      const names = [];
      /** @type {string | null} */
      let token = null;
      do {
        const page = await listPage({ prefix, token, signal, stallMs });
        for (const key of page.keys) {
          const name = key.slice(prefix.length);
          if (key.startsWith(prefix) && name && !name.includes("/")) {
            names.push(name);
          }
        }
        token = page.next;
      } while (token !== null);

      return names;
    },
    probe: async ({ source, path, signal, stallMs }) => {
      // A failed check is forgotten, so the next probe tries again.
      const key = keyOf(storePath({ source, path }));
      bucketChecked ??= checkBucket({ key, signal, stallMs }).catch((err) => {
        bucketChecked = null;
        throw err;
      });
      await bucketChecked;
      const found = await head({ key, signal, stallMs });
      if (!found) {
        return { present: false, size: null, record: null, recordError: null, structure: null };
      }

      const { size, meta, etag } = found;
      /** @param {string} recordError */
      const broken = (recordError) => ({
        present: true,
        size,
        record: null,
        recordError,
        structure: null,
        etag,
      });

      if (Object.keys(meta).length === 0) {
        return broken("no record in object metadata");
      }

      const value = Object.fromEntries(
        Object.entries(meta).map(([k, v]) => [
          k,
          (k === "v" || k === "filesize") && DECIMAL_RE.test(v) ? Number(v) : v,
        ]),
      );
      const problem = recordProblem(value);
      if (problem !== null) {
        return broken(problem);
      }

      const record = /** @type {FileRecord} */ (value);
      if (record.path !== path) {
        return broken(`record is for ${record.path}`);
      }

      return { present: true, size, record, recordError: null, structure: null, etag };
    },
    get: async ({ rel, to, signal, stallMs, onBytes }) => {
      const key = keyOf(rel);

      await withRetry({
        key,
        signal,
        fn: async () => {
          /** @type {{ opening: Promise<import("node:fs/promises").FileHandle> | null }} */
          const local = { opening: null };

          try {
            await send({
              method: "GET",
              key,
              signal,
              stallMs,
              what: "s3 download",
              handle: async ({ res, reads }) => {
                if (!res.ok || !res.body) {
                  return refused({ method: "GET", key, res });
                }

                await mkdir(dirname(to), { recursive: true });
                // Cut off while making the directory: create nothing for a retry to trip on.
                reads.signal?.throwIfAborted();
                local.opening = open(to, "wx");
                const file = await local.opening.catch(async (err) => {
                  await res.body?.cancel().catch(() => {});
                  throw err;
                });

                let bytes = 0;
                const source = Readable.fromWeb(
                  /** @type {import("node:stream/web").ReadableStream} */ (res.body),
                );
                const sink = file.createWriteStream();
                reads.track(source);

                await pipeline(
                  source,
                  async function* (chunks) {
                    for await (const chunk of chunks) {
                      bytes += chunk.length;
                      reads.touch();
                      onBytes?.(bytes);
                      yield chunk;
                    }
                  },
                  sink,
                );
              },
            });
          } catch (err) {
            // The partial file goes before any retry, so `to` is free for `wx` again. A stall can
            // end the attempt while `open` is pending, so wait for it.
            const file = await local.opening?.catch(() => null);
            if (file) {
              await file.close().catch(() => {});
              await rm(to, { force: true });
            }

            throw err;
          }
        },
      });
    },
    put: async ({ rel, from, record, signal, stallMs, onBytes }) => {
      const problem = recordProblem(record);
      if (problem !== null) {
        throw new Error(`invalid file record: ${problem}`);
      }

      const meta = metaHeaders(record);
      const unsendable = Object.entries(meta).find(([, value]) => !META_VALUE_RE.test(value));
      if (unsendable) {
        throw new Error(
          `invalid file record: ${unsendable[0].slice(META_PREFIX.length)} can't be stored as S3 metadata`,
        );
      }

      const key = keyOf(rel);
      const { size } = await stat(from);
      /**
       * @type {{ sha256: string | null, error: unknown }} the hash of what was read, once it's
       *   known, and a failed read of the source
       */
      const read = { sha256: null, error: null };
      const exists = () =>
        Object.assign(new Error(`s3://${bucket}/${key}: already exists`), { code: "EEXIST" });
      const mismatched = () =>
        read.sha256 !== null && read.sha256 !== record.sha256
          ? new SourceMismatchError({ from, sha256: read.sha256, expected: record.sha256 })
          : null;

      // `found` when a retry hit 412: the lost attempt may have stored the object after all.
      const sent = await withRetry({
        key,
        signal,
        fn: async ({ retry }) => {
          read.sha256 = null;
          read.error = null;

          try {
            return await send({
              method: "PUT",
              key,
              headers: {
                "content-length": String(size),
                "if-none-match": "*",
                "content-type": "application/octet-stream",
                // The server hashes the body and refuses it unless it matches the record.
                "x-amz-checksum-sha256": Buffer.from(record.sha256, "hex").toString("base64"),
                ...meta,
              },
              body: ({ touch, track }) => {
                const source = createReadStream(from);
                track(source);

                // Each chunk is sent one behind, so a mismatch ends the body short and nothing is stored.
                return (async function* () {
                  const hash = createHash("sha256");
                  let bytes = 0;
                  /** @type {Buffer | null} */
                  let held = null;
                  try {
                    for await (const chunk of source) {
                      hash.update(chunk);
                      if (held) {
                        yield held;
                      }
                      held = chunk;
                      bytes += chunk.length;
                      touch();
                      onBytes?.(bytes);
                    }
                  } catch (err) {
                    read.error = err;
                    throw err;
                  }

                  read.sha256 = hash.digest("hex");
                  const err = mismatched();
                  if (err) {
                    throw err;
                  }
                  if (held) {
                    yield held;
                  }
                })();
              },
              signal,
              stallMs,
              what: "s3 upload",
              handle: async ({ res }) => {
                if (res.status === 412) {
                  await res.body?.cancel().catch(() => {});
                  if (retry) {
                    return "found";
                  }

                  throw exists();
                }
                if (!res.ok) {
                  return refused({ method: "PUT", key, res });
                }

                await res.body?.cancel().catch(() => {});

                return "stored";
              },
            });
          } catch (err) {
            // Past a key that already exists, a source that didn't match its record or failed to
            // read is the cause. Mapped here, so a retry never sees either as a dropped connection.
            if (/** @type {NodeJS.ErrnoException} */ (err).code === "EEXIST") {
              throw err;
            }
            throw mismatched() ?? read.error ?? err;
          }
        },
      });

      const stored = await head({ key, signal, stallMs });
      const differs = Object.entries(meta).find(
        ([name, value]) => stored?.meta[name.slice(META_PREFIX.length)] !== value,
      );
      if (!stored || stored.size !== size || differs) {
        if (stored && sent === "found") {
          throw exists();
        }

        throw new StopError(
          `s3://${bucket}/${key}: uploaded, but the object doesn't match what was sent; stopped the run`,
        );
      }
    },
    readIndex: ({ source, signal, stallMs }) => {
      const key = keyOf(indexPath({ source }));

      return withRetry({
        key,
        signal,
        fn: () =>
          send({
            method: "GET",
            key,
            signal,
            stallMs,
            what: "s3 index read",
            handle: async ({ res, reads }) => {
              if (!res.ok && res.status !== 404) {
                return refused({ method: "GET", key, res });
              }

              const chunks = [];
              for await (const chunk of res.body ?? []) {
                reads.touch();
                chunks.push(chunk);
              }
              const bytes = Buffer.concat(chunks);
              if (res.status === 404) {
                // Unlike a HEAD's, a GET's 404 says whether it's the bucket that's missing.
                if (bytes.includes("NoSuchBucket")) {
                  throw new StopError(`s3://${bucket}: no such bucket (HTTP 404); stopped the run`);
                }

                return null;
              }

              const version = res.headers.get("etag");
              if (!version) {
                throw new StopError(`s3://${bucket}/${key}: GET gave no ETag; stopped the run`);
              }

              return { bytes, version };
            },
          }),
      });
    },
    writeIndex: async ({ source, bytes, version, signal, stallMs }) => {
      const key = keyOf(indexPath({ source }));

      await withRetry({
        key,
        signal,
        fn: () =>
          send({
            method: "PUT",
            key,
            headers: {
              "content-length": String(bytes.length),
              // The ETag goes back exactly as it came, quotes included.
              ...(version === null ? { "if-none-match": "*" } : { "if-match": version }),
              // No content-encoding: `fetch` would decompress the body when it's read.
              "content-type": "application/gzip",
              "x-amz-checksum-sha256": createHash("sha256").update(bytes).digest("base64"),
            },
            body: async function* ({ touch }) {
              for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
                yield bytes.subarray(at, at + PIECE_BYTES);
                touch();
              }
            },
            signal,
            stallMs,
            what: "s3 index write",
            handle: async ({ res }) => {
              // 412 is the usual answer. AWS S3 also gives 409 to racing writes, and 404 when the
              // object to match is gone.
              if ([409, 412].includes(res.status) || (res.status === 404 && version !== null)) {
                await res.body?.cancel().catch(() => {});
                throw indexChanged(`s3://${bucket}/${key}`);
              }
              if (!res.ok) {
                return refused({ method: "PUT", key, res });
              }

              await res.body?.cancel().catch(() => {});
            },
          }),
      });
    },
  };
};
