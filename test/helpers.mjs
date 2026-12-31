// Shared test helpers. Not a test file, so `node --test` doesn't run it on its own.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import { signRequest } from "../lib/store/sigv4.mjs";
import { checkFull } from "../lib/zip.mjs";

const run = promisify(execFile);

export const BIN = join(import.meta.dirname, "../bin/patent-fetch.mjs");

/**
 * Run the CLI with extra environment variables, and capture its result without throwing on a
 * nonzero exit. The environment otherwise holds only `PATH`, so no API key is ever set.
 *
 * @param {Record<string, string>} env
 * @param {...string} args
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export const cliWith = async (env, ...args) => {
  try {
    const { stdout, stderr } = await run(process.execPath, [BIN, ...args], {
      env: { PATH: process.env.PATH, ...env },
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const { code, stdout, stderr } =
      /** @type {{ code: number, stdout: string, stderr: string }} */ (err);
    return { code, stdout, stderr };
  }
};

/** @returns {Promise<string>} a new empty directory */
export const tempDir = () => mkdtemp(join(tmpdir(), "patent-fetch-test-"));

/**
 * A clock for tests, set by assigning `at`.
 *
 * @param {string} at timestamp
 */
export const clock = (at) => {
  const c = { at, now: () => c.at };
  return c;
};

/**
 * Write a file, creating its directory.
 *
 * @param {{ path: string, text: string }} opts
 */
export const put = async ({ path, text }) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
};

/**
 * One JSONL line per record.
 *
 * @param {object[]} records
 * @returns {string}
 */
export const jsonl = (records) => records.map((r) => `${JSON.stringify(r)}\n`).join("");

/**
 * A `reserve` record.
 *
 * @param {{ id: string, at: string, file?: string, path?: string, host?: string }} opts
 */
export const reserveRec = ({
  id,
  at,
  file = "PTGRXML/ipg240102.zip",
  path = "PTGRXML/2024/ipg240102.zip",
  host = "a",
}) => ({ v: 1, type: "reserve", id, at, file, path, runId: "r", host, pid: 1 });

/**
 * An `outcome` record.
 *
 * @param {{ id: string, at: string, result?: string, sent?: boolean }} opts
 */
export const outcomeRec = ({ id, at, result = "ok", sent = true }) => ({
  v: 1,
  type: "outcome",
  id,
  at,
  sent,
  result,
});

/**
 * A scripted response from the fake ODP. `hang` sends the headers and `body`, then never ends;
 * `release` sends them, then waits for the promise and ends with what it resolves to; `destroy`
 * drops the connection with no response. `drip` sends `body` in four pieces that many ms apart.
 * `hang`, `release`, and `drip` send no `content-length`.
 *
 * @typedef {object} FakeResponse
 * @property {number} [status] default 200
 * @property {Record<string, string>} [headers]
 * @property {string | Buffer} [body]
 * @property {unknown} [json] sent as the body, with a JSON content type
 * @property {boolean} [chunked] send no `content-length`
 * @property {boolean} [hang]
 * @property {Promise<string | Buffer>} [release]
 * @property {number} [drip]
 * @property {boolean} [destroy]
 */

/**
 * One request the fake ODP received.
 *
 * @typedef {object} FakeRequest
 * @property {"api" | "signed"} server
 * @property {string} method
 * @property {string} url path and query
 * @property {import("node:http").IncomingHttpHeaders} headers
 */

/** @typedef {Record<string, FakeResponse | FakeResponse[]>} FakeRoutes keyed by path, no query */

/**
 * A fake ODP: an API server and a signed-URL server on different ports, so their `URL.host`
 * differs. Each path's responses are used in order, and the last one repeats. An unscripted
 * path gets a 404. Every request is recorded.
 *
 * @param {(bases: { apiBase: string, signedBase: string }) => {
 *   api?: FakeRoutes,
 *   signed?: FakeRoutes,
 * }} script
 */
export const fakeOdp = async (script) => {
  /** @type {FakeRequest[]} */
  const requests = [];
  /** @type {Record<"api" | "signed", FakeRoutes>} */
  const routes = { api: {}, signed: {} };
  /** @type {Map<string, number>} */
  const used = new Map();

  /** @param {"api" | "signed"} server */
  const serve = (server) =>
    createServer((req, res) => {
      const url = req.url ?? "/";
      const path = url.split("?")[0] ?? url;
      requests.push({ server, method: req.method ?? "GET", url, headers: req.headers });

      const scripted = routes[server][path];
      const list = Array.isArray(scripted) ? scripted : scripted ? [scripted] : [];
      const key = `${server} ${path}`;
      const n = used.get(key) ?? 0;
      used.set(key, n + 1);
      const reply = list[Math.min(n, list.length - 1)] ?? { status: 404, body: "not scripted" };

      if (reply.destroy) {
        req.socket.destroy();
        return;
      }

      const body = reply.json === undefined ? (reply.body ?? "") : JSON.stringify(reply.json);
      const headers = {
        ...(reply.json === undefined ? {} : { "content-type": "application/json" }),
        ...(reply.hang || reply.release || reply.drip || reply.chunked
          ? {}
          : { "content-length": String(Buffer.byteLength(body)) }),
        ...reply.headers,
      };
      res.writeHead(reply.status ?? 200, headers);
      if (reply.hang) {
        res.write(body);
        return;
      }
      if (reply.drip) {
        const bytes = Buffer.from(body);
        const size = Math.ceil(bytes.length / 4);
        const send = (/** @type {number} */ i) => {
          if (i >= bytes.length) {
            res.end();
            return;
          }

          res.write(bytes.subarray(i, i + size));
          setTimeout(() => send(i + size), reply.drip);
        };
        send(0);
        return;
      }
      if (reply.release) {
        res.write(body);
        reply.release.then((rest) => res.end(rest));
        return;
      }

      res.end(body);
    });

  const api = serve("api");
  const signed = serve("signed");
  const listen = (/** @type {import("node:http").Server} */ server) =>
    new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  await Promise.all([listen(api), listen(signed)]);

  const base = (/** @type {import("node:http").Server} */ server) =>
    `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
  const apiBase = base(api);
  const signedBase = base(signed);
  const built = script({ apiBase, signedBase });
  routes.api = built.api ?? {};
  routes.signed = built.signed ?? {};

  return {
    apiBase,
    signedBase,
    requests,
    close: async () => {
      for (const server of [api, signed]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve(undefined)));
      }
    },
  };
};

/**
 * A product listing page, shaped like ODP's.
 *
 * @param {{ product: string, files: object[] }} opts
 */
export const listingPage = ({ product, files }) => ({
  count: 1,
  bulkDataProductBag: [
    { productIdentifier: product, productFileBag: { count: files.length, fileDataBag: files } },
  ],
});

/**
 * One listing entry, with the download URI under `apiBase`.
 *
 * @param {{ apiBase: string, path: string, fileSize: number | string, lastModified?: string }} opts
 */
export const listingFile = ({ apiBase, path, fileSize, lastModified = "2024-01-02 00:15:04" }) => ({
  fileName: path.split("/").at(-1),
  fileSize,
  fileDataFromDate: "2024-01-02",
  fileDataToDate: "2024-01-02",
  fileTypeText: "Data",
  fileDownloadURI: `${apiBase}/api/v1/datasets/products/files/${path}`,
  fileReleaseDate: "2024-01-02",
  fileLastModifiedDateTime: lastModified,
});

/**
 * A fake clock and `sleep` for pacing tests: `sleep` advances the clock and records each wait.
 */
export const fakeTime = () => {
  /** @type {number[]} */
  const sleeps = [];
  const time = {
    ms: 0,
    sleeps,
    now: () => time.ms,
    /** @param {number} ms */
    sleep: async (ms) => {
      sleeps.push(ms);
      time.ms += ms;
    },
  };

  return time;
};

/** A fake signal source: `send` delivers a signal, and `raised` records re-raises. */
export const fakeSignals = () => {
  /** @type {Map<string, Set<(signal: NodeJS.Signals) => void>>} */
  const handlers = new Map();
  /** @type {NodeJS.Signals[]} */
  const raised = [];

  return {
    raised,
    /** @param {NodeJS.Signals} signal */
    count: (signal) => handlers.get(signal)?.size ?? 0,
    /** @param {NodeJS.Signals} signal */
    send: (signal) => {
      for (const handler of handlers.get(signal) ?? []) {
        handler(signal);
      }
    },
    /** @type {import("../lib/stop.mjs").SignalSource["on"]} */
    on: (signal, handler) => {
      handlers.set(signal, (handlers.get(signal) ?? new Set()).add(handler));
    },
    /** @type {import("../lib/stop.mjs").SignalSource["off"]} */
    off: (signal, handler) => {
      handlers.get(signal)?.delete(handler);
    },
    /** @param {NodeJS.Signals} signal */
    raise: (signal) => {
      raised.push(signal);
    },
  };
};

/** @type {import("../lib/stall.mjs").OpenStream} A read that never produces data, as in a real run. */
export const stuckStream = () => new Readable({ read() {} });

/** @type {import("../lib/stall.mjs").OpenStream} A read that fails with EIO. */
export const failingStream = () =>
  new Readable({
    read() {
      this.destroy(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
    },
  });

/** @type {typeof checkFull} A full zip test whose reads never produce data. */
export const stuckCheck = (opts) => checkFull({ ...opts, openStream: stuckStream });

/**
 * One object in the fake S3.
 *
 * @typedef {object} FakeObject
 * @property {Buffer} body
 * @property {Record<string, string>} meta user metadata, names without `x-amz-meta-`
 */

/**
 * @typedef {{
 *   method: string,
 *   key: string,
 *   query: string,
 *   headers: import("node:http").IncomingHttpHeaders,
 * }} FakeS3Request `query` is the raw query string, without `?`
 */

/** @param {string} text */
const xmlEscape = (text) =>
  text.replace(
    /[&<>"']/g,
    (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" }[c]};`,
  );

/**
 * @param {Buffer} body
 * @returns {string} the fake S3's `ETag`: the md5, quoted
 */
const etagOf = (body) => `"${createHash("md5").update(body).digest("hex")}"`;

/**
 * A fake S3 on node:http with path-style URLs: `HEAD`, `GET`, and `PUT` with `If-None-Match: *`
 * (412 when the key exists), `If-Match` (412 when the quoted `ETag` differs or the key is gone), and
 * user metadata, and `ListObjectsV2` (`GET /<bucket>?list-type=2`)
 * with `prefix`, `delimiter`, `max-keys`, and `continuation-token`. It checks every request's SigV4 signature against
 * the given keys by signing the same request again, and answers 403 when they differ. Objects are
 * keyed `<bucket>/<key>`. `fail` scripts a status for a method and key, and `stall` makes one
 * never finish: a `HEAD` or `PUT` never answers, and a `GET` sends half the body, then stops. `fail`
 * can limit itself to a number of requests, and `drop` cuts the connection for a number of requests:
 * a `GET` after half the body, anything else after reading the whole request, with no answer.
 * `lose` stores a `PUT` as usual, then cuts the connection instead of answering.
 *
 * @param {{ accessKeyId?: string, secretAccessKey?: string, region?: string }} [opts]
 */
export const fakeS3 = async ({
  accessKeyId = "AKIDTEST",
  secretAccessKey = "test-secret-key",
  region = "auto",
} = {}) => {
  /** @type {Map<string, FakeObject>} */
  const objects = new Map();
  /** @type {FakeS3Request[]} */
  const requests = [];
  /** @type {Map<string, { status: number, times: number }>} */
  const failures = new Map();
  /** @type {Map<string, number>} */
  const drops = new Map();
  /** @type {Map<string, number>} */
  const losses = new Map();
  /** @type {Set<string>} */
  const stalls = new Set();

  /** @param {import("node:http").IncomingMessage} req */
  const signatureOk = (req) => {
    const auth = req.headers.authorization ?? "";
    const names = /SignedHeaders=([^,]+),/.exec(auth)?.[1]?.split(";") ?? [];
    const stamp = String(req.headers["x-amz-date"] ?? "");
    const time = stamp.replace(
      /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
      "$1-$2-$3T$4:$5:$6.000Z",
    );
    /** @type {Record<string, string>} */
    const headers = {};
    for (const name of names) {
      if (name !== "host" && name !== "x-amz-date" && name !== "x-amz-content-sha256") {
        headers[name] = String(req.headers[name]);
      }
    }

    try {
      const { headers: expected } = signRequest({
        method: /** @type {"GET"} */ (req.method),
        url: `http://${req.headers.host}${req.url}`,
        headers,
        region,
        accessKeyId,
        secretAccessKey,
        payloadHash: String(req.headers["x-amz-content-sha256"]),
        now: () => time,
      });

      return expected.authorization === auth;
    } catch {
      return false;
    }
  };

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const [rawPath = "/", query = ""] = (req.url ?? "/").split("?");
    const key = decodeURIComponent(rawPath).slice(1);
    requests.push({ method, key, query, headers: req.headers });

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const scripted = `${method} ${key}`;

    if (!signatureOk(req)) {
      res.writeHead(403).end("SignatureDoesNotMatch");
      return;
    }
    if (stalls.has(scripted)) {
      if (method === "GET") {
        const found = objects.get(key);
        res.writeHead(200, { "content-length": String(found?.body.length ?? 0) });
        res.write(found?.body.subarray(0, Math.floor((found?.body.length ?? 0) / 2)));
      }
      return;
    }

    const dropsLeft = drops.get(scripted) ?? 0;
    if (dropsLeft > 0) {
      drops.set(scripted, dropsLeft - 1);
      if (method === "GET") {
        const found = objects.get(key);
        res.writeHead(200, { "content-length": String(found?.body.length ?? 0) });
        res.write(found?.body.subarray(0, Math.floor((found?.body.length ?? 0) / 2)));
      }
      // Let the half body leave before the socket goes.
      setTimeout(() => req.socket.destroy(), 20);
      return;
    }

    const failure = failures.get(scripted);
    if (failure !== undefined) {
      const { status } = failure;
      failure.times -= 1;
      if (failure.times <= 0) {
        failures.delete(scripted);
      }
      res.writeHead(status).end(method === "HEAD" ? undefined : "scripted failure");
      return;
    }

    // A bucket listing. A bucket exists unless scripted. The continuation token is an offset.
    if (method === "GET" && !key.includes("/")) {
      const params = new URLSearchParams(query);
      const prefix = params.get("prefix") ?? "";
      const delimiter = params.get("delimiter") ?? "";
      const maxKeys = Number(params.get("max-keys") ?? 1000);
      const start = Number(params.get("continuation-token") ?? 0);
      const all = [...objects.keys()]
        .filter((k) => k.startsWith(`${key}/`))
        .map((k) => k.slice(key.length + 1))
        .filter((k) => k.startsWith(prefix))
        .filter((k) => !delimiter || !k.slice(prefix.length).includes(delimiter))
        .toSorted();
      const page = all.slice(start, start + maxKeys);
      const truncated = start + maxKeys < all.length;
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
        `<Name>${key}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>`,
        `<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>`,
        ...page.map(
          (k) =>
            `<Contents><Key>${xmlEscape(k)}</Key><Size>${objects.get(`${key}/${k}`)?.body.length}</Size></Contents>`,
        ),
        truncated ? `<NextContinuationToken>${start + maxKeys}</NextContinuationToken>` : "",
        "</ListBucketResult>",
      ].join("");
      res.writeHead(200, { "content-type": "application/xml" }).end(xml);
      return;
    }

    const found = objects.get(key);
    if (method === "PUT") {
      if (req.headers["if-none-match"] === "*" && found) {
        res.writeHead(412).end("PreconditionFailed");
        return;
      }
      const match = req.headers["if-match"];
      if (match !== undefined && (!found || match !== etagOf(found.body))) {
        res.writeHead(412).end("PreconditionFailed");
        return;
      }
      if (Number(req.headers["content-length"]) !== body.length) {
        res.writeHead(400).end("IncompleteBody");
        return;
      }
      const checksum = req.headers["x-amz-checksum-sha256"];
      if (checksum && checksum !== createHash("sha256").update(body).digest("base64")) {
        res.writeHead(400).end("BadDigest");
        return;
      }

      /** @type {Record<string, string>} */
      const meta = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (name.startsWith("x-amz-meta-")) {
          meta[name.slice("x-amz-meta-".length)] = String(value);
        }
      }
      objects.set(key, { body, meta });
      const lossesLeft = losses.get(scripted) ?? 0;
      if (lossesLeft > 0) {
        losses.set(scripted, lossesLeft - 1);
        req.socket.destroy();
        return;
      }
      res.writeHead(200).end();
      return;
    }
    if (!found) {
      res.writeHead(404).end(method === "HEAD" ? undefined : "NoSuchKey");
      return;
    }

    /** @type {Record<string, string>} */
    const headers = {
      "content-length": String(found.body.length),
      etag: etagOf(found.body),
    };
    for (const [name, value] of Object.entries(found.meta)) {
      headers[`x-amz-meta-${name}`] = value;
    }
    res.writeHead(200, headers).end(method === "HEAD" ? undefined : found.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));

  return {
    endpoint: `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`,
    accessKeyId,
    secretAccessKey,
    objects,
    requests,
    /**
     * @param {string} method
     * @param {string} key `<bucket>/<key>`
     * @param {number} status
     * @param {number} [times] how many requests to fail, then answer normally; default all
     */
    fail: (method, key, status, times = Infinity) =>
      failures.set(`${method} ${key}`, { status, times }),
    /**
     * Drop the connection on the next `times` requests.
     *
     * @param {string} method
     * @param {string} key `<bucket>/<key>`
     * @param {number} [times]
     */
    drop: (method, key, times = 1) => drops.set(`${method} ${key}`, times),
    /**
     * Store the next `times` uploads to `key`, then cut each connection instead of answering.
     *
     * @param {string} key `<bucket>/<key>`
     * @param {number} [times]
     */
    lose: (key, times = 1) => losses.set(`PUT ${key}`, times),
    /**
     * Stop failing what `fail` scripted.
     *
     * @param {string} method
     * @param {string} key `<bucket>/<key>`
     */
    heal: (method, key) => failures.delete(`${method} ${key}`),
    /**
     * @param {string} method
     * @param {string} key `<bucket>/<key>`
     */
    stall: (method, key) => stalls.add(`${method} ${key}`),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
};
