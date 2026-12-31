import { styleText } from "node:util";

import { nowUtc, secondTimestamp } from "./dates.mjs";

// Progress output for a download run. `lib/` emits typed events; the reporter here decides wording,
// levels, and terminal handling. It writes only to the streams it's given.

/**
 * What `lib/` reports about a run. `ms` values are measured with the run's injected clock.
 *
 * @typedef {{ type: "run-start", files: number, from?: string, to?: string }
 *   | { type: "listing-start", product: string }
 *   | { type: "listing-page", product: string, offset: number, files: number }
 *   | { type: "listing-retry", product: string, failure: string, waitMs: number }
 *   | { type: "store-retry", location: string, file: string, failure: string, waitMs: number }
 *   | { type: "listing-done", product: string, files: number, pages: number, ms: number }
 *   | { type: "revisions-found", product: string, files: string[] }
 *   | { type: "gap", call: "download" | "listing", ms: number }
 *   | { type: "lock-busy", holder: string, waitedMs: number, waitMaxMs: number }
 *   | { type: "download-start", file: string, size: number }
 *   | { type: "download-bytes", file: string, bytes: number, size: number }
 *   | { type: "download-check", file: string }
 *   | { type: "download-end", file: string }
 *   | { type: "download-done", file: string, bytes: number }
 *   | { type: "adopt-check", file: string, size: number }
 *   | { type: "copy-start", file: string, size: number, from: string, to: string }
 *   | { type: "copy-bytes", file: string, bytes: number, size: number }
 *   | { type: "copy-end", file: string }
 *   | { type: "copy-done", file: string, bytes: number, to: string }
 *   | { type: "copy-check", file: string }
 *   | { type: "index-start", location: string, zips: number, missing: number }} ProgressEvent
 */

/**
 * @typedef {object} Sink a writable stream, or a fake of one
 * @property {(text: string) => unknown} write
 * @property {boolean} [isTTY]
 * @property {number} [columns]
 */

/** @typedef {"quiet" | "default" | "verbose"} Level */

const UNITS = ["B", "kB", "MB", "GB", "TB"];

/** The live line is redrawn at most this often. */
const DRAW_MS = 250;

/** A download on a non-terminal gets a line this often. */
const LINE_MS = 30_000;

/** The heartbeat ticks this often, so a download with no data still updates. */
const TICK_MS = 1000;

/** After this long with no data, a download shows how long it's had none instead of its speed. */
const QUIET_MS = 5000;

/**
 * Call `fn` every `ms` until the returned cancel runs. The timer is unref'd, so it never keeps the
 * process alive.
 *
 * @typedef {(opts: { ms: number, fn: () => void }) => () => void} Every
 */

/** @type {Every} */
const everyInterval = ({ ms, fn }) => {
  const timer = setInterval(fn, ms);
  timer.unref();

  return () => clearInterval(timer);
};

/** Clear the current line. */
const CLEAR = "\r\x1b[2K";

/** Separates downloads on the live line. */
const JOIN = " · ";

/** Width assumed when the terminal doesn't say. */
const DEFAULT_COLUMNS = 80;

/**
 * A format for Node's `styleText`.
 *
 * @typedef {Parameters<typeof styleText>[0]} Format
 */

/** @type {{ out: boolean, err: boolean }} */
const NO_COLOR = { out: false, err: false };

/**
 * Whether this Node's `styleText` checks streams for color (Node 20.19+, 22.8+), so output can be
 * colored at all. An older one ignores its options and always adds escape codes. One that has them
 * rejects a bad `validateStream`, whatever the environment says about color, so that's the probe.
 */
export const STYLE_TEXT_CHECKS_STREAM = (() => {
  try {
    // @ts-expect-error -- a deliberately invalid value, to see whether Node validates the option
    styleText("bold", "x", { validateStream: "probe" });
    return false;
  } catch {
    return true;
  }
})();

/**
 * Whether Node would color text for `stream`: a terminal with color support, with `NO_COLOR` and
 * `NODE_DISABLE_COLORS` unset. `FORCE_COLOR` turns it on anywhere. Always false on a Node whose
 * `styleText` can't check streams, so output there is plain.
 *
 * @param {NodeJS.WriteStream} stream
 * @returns {boolean}
 */
export const supportsColor = (stream) =>
  STYLE_TEXT_CHECKS_STREAM && styleText("bold", "x", { stream }) !== "x";

/**
 * @param {{ format: Format, text: string, on: boolean }} opts
 * @returns {string} `text` in `format` when `on`, else as is
 */
const paint = ({ format, text, on }) =>
  on ? styleText(format, text, { validateStream: false }) : text;

/**
 * One stderr line, with its `patent-fetch: ` prefix dim.
 *
 * @param {{ message: string, format?: Format, color: boolean }} opts
 * @returns {string} the line, without a newline
 */
export const formatLine = ({ message, format, color }) =>
  `${paint({ format: "dim", text: "patent-fetch:", on: color })} ${format ? paint({ format, text: message, on: color }) : message}`;

/**
 * @param {{ at: string, color: boolean }} opts `at` is a `YYYY-MM-DDTHH:mm:ss.sssZ` timestamp
 * @returns {string} the time to the second, dim when `color`, then a space, to put before a line
 */
export const formatStamp = ({ at, color }) =>
  `${paint({ format: "dim", text: secondTimestamp(at), on: color })} `;

/** The color of a result's `state` on a terminal. */
const STATE_FORMAT = /** @type {Record<string, Format>} */ ({
  downloaded: "green",
  adopted: "green",
  copied: "green",
  indexed: "green",
  held: "dim",
  adoptable: "yellow",
  missing: "yellow",
  unindexed: "yellow",
  skipped: "yellow",
  bad: "red",
  failed: "red",
  refused: "red",
});

/** @type {(event: ProgressEvent) => void} */
export const noProgress = () => {};

/**
 * @param {number} bytes
 * @returns {string} decimal units with 3 significant digits, such as `950 kB` or `1.21 GB`
 */
export const formatBytes = (bytes) => {
  let value = bytes;
  let unit = 0;
  // Round first, so a value that rounds up to 1000 moves to the next unit.
  /** @param {number} v */
  const round = (v) => (unit === 0 ? Math.round(v) : Number(v.toPrecision(3)));
  while (round(value) >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }

  const rounded = round(value);

  return `${unit === 0 ? rounded : rounded.toPrecision(3)} ${UNITS[unit]}`;
};

/** @param {number} n */
const two = (n) => String(n).padStart(2, "0");

/**
 * @param {number} ms
 * @returns {string} `4.2s` under 10 s, `18s` under a minute, `1m28s` under an hour, else `2h03m`.
 *   A whole number of minutes or hours drops the zero part: `30m`, `2h`.
 */
export const formatDuration = (ms) => {
  const seconds = ms / 1000;
  if (seconds < 9.95) {
    return `${seconds.toFixed(1)}s`;
  }

  const total = Math.round(seconds);
  if (total < 60) {
    return `${total}s`;
  }
  if (total < 3600) {
    const rest = total % 60;

    return `${Math.floor(total / 60)}m${rest === 0 ? "" : `${two(rest)}s`}`;
  }

  const minutes = Math.round(total / 60);
  const rest = minutes % 60;

  return `${Math.floor(minutes / 60)}h${rest === 0 ? "" : `${two(rest)}m`}`;
};

/**
 * @param {number} ms
 * @returns {string} a retry wait, in whole seconds under 10 s (`5s`), else as `formatDuration`
 */
const formatWait = (ms) => (ms < 9950 ? `${Math.round(ms / 1000)}s` : formatDuration(ms));

/**
 * @param {{ bytes: number, ms: number }} opts
 * @returns {string} such as `13.7 MB/s`, or `` when no time has passed
 */
const speed = ({ bytes, ms }) => (ms > 0 ? `${formatBytes((bytes * 1000) / ms)}/s` : "");

/**
 * @param {{ bytes: number, size: number }} opts
 * @returns {number} whole percent, never over 100
 */
const percent = ({ bytes, size }) =>
  size > 0 ? Math.min(100, Math.floor((bytes / size) * 100)) : 0;

/**
 * @typedef {object} Flight one download in progress
 * @property {number} size
 * @property {number} bytes
 * @property {number} startedAt when it started
 * @property {number} lastLine when its last 30 s line was printed, or it started
 * @property {number} lastDataAt when bytes last arrived, or it started
 * @property {number | null} firstAt when its first bytes arrived
 * @property {number} firstBytes bytes at `firstAt`
 */

/**
 * @typedef {object} Reporter
 * @property {(event: ProgressEvent) => void} progress
 * @property {(message: string) => void} warn a warning or notice, as a `patent-fetch: ` line
 * @property {(result: object) => void} result one JSON line on stdout, with `at` added
 * @property {(counts: string) => void} summary `counts` and the run's time, as a final line
 * @property {() => void} close clear the live line; call it however the run ends
 */

/**
 * Build the reporter for one run. `quiet` drops every progress event, and `verbose` adds the
 * listing pages, pacing waits, and lock polls. On a terminal, downloads share one live line.
 * Elsewhere, each prints a line every 30 s. Every write goes through here, so a line never lands
 * inside the live line.
 *
 * Colors apply per stream and are off unless `color` says otherwise. The prefix is dim, warnings
 * and waits are yellow, a finished download is green, the summary is bold, the live line is cyan,
 * and a result's `state` is green, dim, yellow, or red.
 *
 * @param {{
 *   out: Sink,
 *   err: Sink,
 *   level?: Level,
 *   clock?: () => number,
 *   now?: () => string,
 *   every?: Every,
 *   timestamps?: boolean,
 *   color?: { out: boolean, err: boolean },
 * }} opts `clock` is monotonic milliseconds, for durations; `every` is a 1 s timer that keeps the
 *   output moving while no data arrives, and `now` is the wall time as a
 *   `YYYY-MM-DDTHH:mm:ss.sssZ` timestamp. With `timestamps`, each stderr line starts with that time
 *   to the second, dim when stderr has color. The live line is never stamped.
 * @returns {Reporter}
 */
export const createReporter = ({
  out,
  err,
  level = "default",
  clock = () => performance.now(),
  now: wallClock = nowUtc,
  every = everyInterval,
  timestamps = false,
  color = NO_COLOR,
}) => {
  const started = clock();
  const live = err.isTTY === true && level !== "quiet";
  /** @type {Map<string, Flight>} */
  const flights = new Map();
  /** Transfer time by file, from its start to its zip check, for the `download-done` line. */
  /** @type {Map<string, number>} */
  const transfers = new Map();
  let shown = false;
  let lastDraw = Number.NEGATIVE_INFINITY;
  let lockSeen = false;
  /** @type {(() => void) | null} cancels the heartbeat, while one runs */
  let cancelTick = null;

  /**
   * @param {{ flight: Flight, now: number }} opts
   * @returns {string} `no data for 12s` after 5 s with no data, else the speed since the first byte
   */
  const pace = ({ flight, now }) =>
    now - flight.lastDataAt >= QUIET_MS
      ? `no data for ${formatDuration(now - flight.lastDataAt)}`
      : flight.firstAt === null
        ? ""
        : speed({ bytes: flight.bytes - flight.firstBytes, ms: now - flight.firstAt });

  const clear = () => {
    if (shown) {
      err.write(CLEAR);
      shown = false;
    }
  };

  const draw = () => {
    if (!live || flights.size === 0) {
      return;
    }

    const now = clock();
    const text = [...flights]
      .map(([file, f]) => {
        const rate = pace({ flight: f, now });

        return [file, `${percent(f)}%`, `${formatBytes(f.bytes)}/${formatBytes(f.size)}`, rate]
          .filter(Boolean)
          .join(" ");
      })
      .join(JOIN);
    // A wrapped line can't be cleared with `\r`, so stay one column short.
    const width = (err.columns ?? DEFAULT_COLUMNS) - 1;
    const fitted = text.slice(0, Math.max(1, width));
    err.write(`${CLEAR}${paint({ format: "cyan", text: fitted, on: color.err })}`);
    shown = true;
    lastDraw = now;
  };

  /**
   * @param {{ sink: Sink, text: string }} opts `text` is one line, without its newline
   */
  const line = ({ sink, text }) => {
    clear();
    const stamp =
      timestamps && sink === err ? formatStamp({ at: wallClock(), color: color.err }) : "";
    sink.write(`${stamp}${text}\n`);
    draw();
  };

  /**
   * @param {string} message
   * @param {Format} [format]
   */
  const say = (message, format) =>
    line({ sink: err, text: formatLine({ message, format, color: color.err }) });

  /**
   * Redraw the live line, or print a download's 30 s line if one is due.
   *
   * @param {{ file: string, flight: Flight, now: number }} opts
   */
  const check = ({ file, flight, now }) => {
    if (live) {
      if (now - lastDraw >= DRAW_MS) {
        draw();
      }
    } else if (now - flight.lastLine >= LINE_MS) {
      flight.lastLine = now;
      const rate = pace({ flight, now });
      say(
        `${file}: ${formatBytes(flight.bytes)} of ${formatBytes(flight.size)} (${percent(flight)}%)${rate ? `, ${rate}` : ""}`,
      );
    }
  };

  /** Redraw the live line, which shows every download, or check each one for a due 30 s line. */
  const tick = () => {
    if (live) {
      draw();
      return;
    }

    const now = clock();
    for (const [file, flight] of flights) {
      check({ file, flight, now });
    }
  };

  const stopTick = () => {
    cancelTick?.();
    cancelTick = null;
  };

  /** Stop the heartbeat once no download is in flight. */
  const stopTickIfIdle = () => {
    if (flights.size === 0) {
      stopTick();
    }
  };

  /** @param {{ file: string, size: number }} event a download or copy starting */
  const startFlight = ({ file, size }) => {
    const now = clock();
    flights.set(file, {
      size,
      bytes: 0,
      startedAt: now,
      lastLine: now,
      lastDataAt: now,
      firstAt: null,
      firstBytes: 0,
    });
    cancelTick ??= every({ ms: TICK_MS, fn: tick });
    draw();
  };

  /**
   * End a download or copy with its time and speed.
   *
   * @param {{ file: string, bytes: number, ms: number | undefined, done: string }} opts `ms` is
   *   the transfer's time, when known; `done` starts the line, such as `downloaded 1.21 GB`
   */
  const finishFlight = ({ file, bytes, ms, done }) => {
    flights.delete(file);
    stopTickIfIdle();
    const time = ms === undefined ? "" : ` in ${formatDuration(ms)}`;
    const rate = ms === undefined ? "" : speed({ bytes, ms });
    say(`${file}: ${done}${time}${rate ? `, ${rate}` : ""}`, "green");
  };

  const close = () => {
    flights.clear();
    stopTick();
    clear();
  };

  /** @type {Reporter["progress"]} */
  const progress = (event) => {
    if (level === "quiet") {
      return;
    }

    switch (event.type) {
      case "run-start": {
        const range = event.files > 0 ? `, ${event.from} to ${event.to}` : "";
        say(`${event.files} ${event.files === 1 ? "file" : "files"} in range${range}`);
        break;
      }
      case "index-start":
        say(
          `${event.location}: ${event.zips} ${event.zips === 1 ? "zip" : "zips"}, ${event.missing} not indexed`,
        );
        break;
      case "listing-start":
        say(`${event.product} listing: fetching`);
        break;
      case "listing-page":
        if (level === "verbose") {
          say(
            `${event.product} listing: page at offset ${event.offset}, ${event.files} files`,
            "dim",
          );
        }
        break;
      case "listing-retry":
        say(
          `${event.product} listing: ${event.failure}; retrying in ${formatWait(event.waitMs)}`,
          "yellow",
        );
        break;
      case "store-retry":
        say(
          `${event.file}: ${event.location}: ${event.failure}; retrying in ${formatWait(event.waitMs)}`,
          "yellow",
        );
        break;
      case "listing-done":
        say(
          `${event.product} listing: ${event.files} files in ${event.pages} pages, ${formatDuration(event.ms)}`,
        );
        break;
      case "revisions-found": {
        const n = event.files.length;
        say(
          `${event.product} listing: ${n} ${n === 1 ? "revision" : "revisions"} newer than the catalog: ${event.files.join(", ")}`,
        );
        break;
      }
      case "gap":
        if (level === "verbose") {
          say(
            `waiting ${formatDuration(event.ms)} before the next ${event.call === "listing" ? "listing page" : "download"}`,
            "dim",
          );
        }
        break;
      case "lock-busy":
        if (!lockSeen) {
          lockSeen = true;
          say(
            `ledger is busy: ${event.holder}; waiting up to ${formatDuration(event.waitMaxMs)}`,
            "yellow",
          );
        } else if (level === "verbose") {
          say(
            `ledger still busy after ${formatDuration(event.waitedMs)} of ${formatDuration(event.waitMaxMs)}`,
            "dim",
          );
        }
        break;
      case "adopt-check":
        say(`${event.file}: checking a saved file (${formatBytes(event.size)})`);
        break;
      case "download-start":
        say(`${event.file}: downloading ${formatBytes(event.size)}`);
        startFlight(event);
        break;
      case "copy-start":
        say(`${event.file}: copying ${formatBytes(event.size)} from ${event.from} to ${event.to}`);
        startFlight(event);
        break;
      case "copy-check":
        say(`${event.file}: checking the copy`);
        break;
      case "copy-done": {
        const flight = flights.get(event.file);
        finishFlight({
          file: event.file,
          bytes: event.bytes,
          ms: flight ? clock() - flight.startedAt : undefined,
          done: `copied ${formatBytes(event.bytes)} to ${event.to}`,
        });
        break;
      }
      case "copy-bytes":
      case "download-bytes": {
        const flight = flights.get(event.file);
        if (!flight) {
          break;
        }

        const now = clock();
        // Fewer bytes than before means a retry started over: measure speed from there.
        const restarted = event.bytes < flight.bytes;
        flight.bytes = event.bytes;
        flight.lastDataAt = now;
        if (flight.firstAt === null || restarted) {
          flight.firstAt = now;
          flight.firstBytes = event.bytes;
        }

        check({ file: event.file, flight, now });
        break;
      }
      case "download-check": {
        const flight = flights.get(event.file);
        if (flight) {
          transfers.set(event.file, clock() - flight.startedAt);
          flights.delete(event.file);
          stopTickIfIdle();
        }
        say(`${event.file}: checking the zip`);
        break;
      }
      case "copy-end":
      case "download-end":
        // A download that ended early, such as on an error or a stall, leaves the live line.
        if (flights.delete(event.file)) {
          stopTickIfIdle();
          clear();
          draw();
        }
        break;
      case "download-done": {
        const ms = transfers.get(event.file);
        transfers.delete(event.file);
        finishFlight({
          file: event.file,
          bytes: event.bytes,
          ms,
          done: `downloaded ${formatBytes(event.bytes)}`,
        });
        break;
      }
    }
  };

  return {
    progress,
    warn: (message) => say(message, "yellow"),
    result: (result) => {
      const text = JSON.stringify({ ...result, at: wallClock() });
      const format = STATE_FORMAT[/** @type {{ state?: string }} */ (result).state ?? ""];

      line({
        sink: out,
        text: format
          ? text.replace(/"state":"[^"]*"/, (m) => paint({ format, text: m, on: color.out }))
          : text,
      });
    },
    summary: (counts) => {
      close();
      say(`${counts} in ${formatDuration(clock() - started)}`, "bold");
    },
    close,
  };
};
