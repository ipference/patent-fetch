import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createReporter, formatBytes, formatDuration } from "../lib/progress.mjs";

describe("formatBytes", () => {
  test("uses decimal units with 3 significant digits", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(950_000), "950 kB");
    assert.equal(formatBytes(412_300_000), "412 MB");
    assert.equal(formatBytes(13_700_000), "13.7 MB");
    assert.equal(formatBytes(1_210_000_000), "1.21 GB");
  });

  test("moves to the next unit at the boundaries", () => {
    assert.equal(formatBytes(999), "999 B");
    assert.equal(formatBytes(1000), "1.00 kB");
    assert.equal(formatBytes(999_499), "999 kB");
    assert.equal(formatBytes(999_500), "1.00 MB");
    assert.equal(formatBytes(1_000_000_000), "1.00 GB");
  });

  test("keeps 3 significant digits when rounding reaches 10, 100, or 1000", () => {
    assert.equal(formatBytes(9_996), "10.0 kB");
    assert.equal(formatBytes(99_960), "100 kB");
    assert.equal(formatBytes(999.7), "1.00 kB");
    assert.equal(formatBytes(999_600), "1.00 MB");
  });
});

describe("formatDuration", () => {
  test("picks the form by size", () => {
    assert.equal(formatDuration(4200), "4.2s");
    assert.equal(formatDuration(18_000), "18s");
    assert.equal(formatDuration(88_000), "1m28s");
    assert.equal(formatDuration(252_000), "4m12s");
    assert.equal(formatDuration(7_380_000), "2h03m");
  });

  test("rounds up across a boundary, and drops a zero part", () => {
    assert.equal(formatDuration(9_960), "10s");
    assert.equal(formatDuration(59_600), "1m");
    assert.equal(formatDuration(1_800_000), "30m");
    assert.equal(formatDuration(7_200_000), "2h");
  });
});

/** The wall time every fake reporter reports. */
const NOW = "2026-11-17T21:48:40.123Z";

/**
 * A reporter on fake streams and fake clocks. Set `time.ms` and `wall.at` to move them.
 *
 * @param {{
 *   level?: "quiet" | "default" | "verbose",
 *   tty?: boolean,
 *   columns?: number,
 *   timestamps?: boolean,
 *   color?: { out: boolean, err: boolean },
 * }} [opts]
 */
const harness = ({ level, tty = false, columns, timestamps, color } = {}) => {
  const time = { ms: 0 };
  const wall = { at: NOW };
  /** @type {string[]} */
  const outLog = [];
  /** @type {string[]} */
  const errLog = [];
  /** The fake heartbeat: `fn` is the reporter's tick while one runs, and `periods` is each `ms`. */
  const ticker = {
    /** @type {(() => void) | null} */
    fn: null,
    /** @type {number[]} */
    periods: [],
  };
  const reporter = createReporter({
    out: { write: (text) => outLog.push(text) },
    err: { write: (text) => errLog.push(text), isTTY: tty, columns },
    level,
    clock: () => time.ms,
    now: () => wall.at,
    every: ({ ms, fn }) => {
      ticker.periods.push(ms);
      ticker.fn = fn;

      return () => {
        ticker.fn = null;
      };
    },
    timestamps,
    color,
  });

  return {
    time,
    wall,
    reporter,
    ticker,
    /** Move the clock to `ms` and run the heartbeat, if one is running. */
    tickAt: (/** @type {number} */ ms) => {
      time.ms = ms;
      ticker.fn?.();
    },
    out: () => outLog.join(""),
    err: () => errLog.join(""),
  };
};

/** @typedef {import("../lib/progress.mjs").ProgressEvent} ProgressEvent */

/** @type {ProgressEvent[]} */
const ALL = [
  { type: "run-start", files: 53, from: "2025-01-07", to: "2025-12-30" },
  { type: "listing-start", product: "PTGRXML" },
  { type: "listing-page", product: "PTGRXML", offset: 200, files: 100 },
  { type: "listing-retry", product: "PTGRXML", failure: "HTTP 503", waitMs: 5000 },
  { type: "listing-done", product: "PTGRXML", files: 1312, pages: 14, ms: 18_000 },
  { type: "gap", call: "download", ms: 4200 },
  { type: "lock-busy", holder: "held by h pid 1", waitedMs: 0, waitMaxMs: 1_800_000 },
  { type: "lock-busy", holder: "held by h pid 1", waitedMs: 120_000, waitMaxMs: 1_800_000 },
  { type: "adopt-check", file: "ipg250107.zip", size: 1_210_000_000 },
  { type: "download-start", file: "ipg250107.zip", size: 1_210_000_000 },
  { type: "download-check", file: "ipg250107.zip" },
  { type: "download-end", file: "ipg250107.zip" },
  { type: "download-done", file: "ipg250107.zip", bytes: 1_210_000_000 },
];

describe("createReporter: levels", () => {
  test("default prints each default line", () => {
    const { reporter, err, time } = harness();
    for (const event of ALL) {
      // The transfer takes 88 s, from its start to its zip check.
      if (event.type === "download-check") {
        time.ms = 88_000;
      }
      reporter.progress(event);
    }

    assert.equal(
      err(),
      [
        "patent-fetch: 53 files in range, 2025-01-07 to 2025-12-30",
        "patent-fetch: PTGRXML listing: fetching",
        "patent-fetch: PTGRXML listing: HTTP 503; retrying in 5s",
        "patent-fetch: PTGRXML listing: 1312 files in 14 pages, 18s",
        "patent-fetch: ledger is busy: held by h pid 1; waiting up to 30m",
        "patent-fetch: ipg250107.zip: checking a saved file (1.21 GB)",
        "patent-fetch: ipg250107.zip: downloading 1.21 GB",
        "patent-fetch: ipg250107.zip: checking the zip",
        "patent-fetch: ipg250107.zip: downloaded 1.21 GB in 1m28s, 13.8 MB/s",
        "",
      ].join("\n"),
    );
  });

  test("verbose adds pages, pacing waits, and later lock polls", () => {
    const { reporter, err } = harness({ level: "verbose" });
    for (const event of ALL) {
      reporter.progress(event);
    }

    const lines = err().split("\n");
    assert.ok(lines.includes("patent-fetch: PTGRXML listing: page at offset 200, 100 files"));
    assert.ok(lines.includes("patent-fetch: waiting 4.2s before the next download"));
    assert.ok(lines.includes("patent-fetch: ledger still busy after 2m of 30m"));
    assert.equal(lines.length, 13);
  });

  test("quiet prints only warnings and the summary", () => {
    const { reporter, err, time } = harness({ level: "quiet" });
    for (const event of ALL) {
      reporter.progress(event);
    }
    reporter.warn("careful");
    time.ms = 252_000;
    reporter.summary("2 downloaded, 50 held");

    assert.equal(err(), "patent-fetch: careful\npatent-fetch: 2 downloaded, 50 held in 4m12s\n");
  });

  test("results go to stdout as JSON lines, ending with `at`", () => {
    const { reporter, out, err } = harness();
    reporter.result({ file: "a.zip", state: "held" });

    assert.equal(out(), '{"file":"a.zip","state":"held","at":"2026-11-17T21:48:40.123Z"}\n');
    assert.equal(err(), "");
  });

  test("a downloaded file's line", () => {
    const { reporter, out } = harness();
    reporter.result({
      date: "2024-01-02",
      product: "PTGRXML",
      file: "ipg240102.zip",
      path: "uspto/ptgrxml/2024/ipg240102.zip",
      state: "downloaded",
    });

    assert.equal(
      out(),
      '{"date":"2024-01-02","product":"PTGRXML","file":"ipg240102.zip","path":"uspto/ptgrxml/2024/ipg240102.zip","state":"downloaded","at":"2026-11-17T21:48:40.123Z"}\n',
    );
  });
});

describe("createReporter: store retries", () => {
  /** @type {ProgressEvent} */
  const retry = {
    type: "store-retry",
    location: "s3://patents/raw",
    file: "ipg240102.zip",
    failure: "HTTP 500",
    waitMs: 5000,
  };

  test("prints the retry line at the default and verbose levels", () => {
    for (const level of /** @type {const} */ (["default", "verbose"])) {
      const { reporter, err } = harness({ level });
      reporter.progress(retry);

      assert.equal(
        err(),
        "patent-fetch: ipg240102.zip: s3://patents/raw: HTTP 500; retrying in 5s\n",
      );
    }
  });

  test("a 30 s wait reads 30s", () => {
    const { reporter, err } = harness();
    reporter.progress({ ...retry, waitMs: 30_000 });

    assert.equal(
      err(),
      "patent-fetch: ipg240102.zip: s3://patents/raw: HTTP 500; retrying in 30s\n",
    );
  });

  test("quiet prints nothing", () => {
    const { reporter, err } = harness({ level: "quiet" });
    reporter.progress(retry);

    assert.equal(err(), "");
  });

  test("is yellow when color is on", () => {
    const { reporter, err } = harness({ color: { out: false, err: true } });
    reporter.progress(retry);

    assert.ok(
      err().includes("\x1b[33mipg240102.zip: s3://patents/raw: HTTP 500; retrying in 5s\x1b[39m"),
    );
  });
});

describe("createReporter: not a terminal", () => {
  /**
   * @param {{ reporter: import("../lib/progress.mjs").Reporter, time: { ms: number } }} h
   * @param {{ file: string, size: number, seconds: number, every: number }} opts
   */
  const drive = ({ reporter, time }, { file, size, seconds, every }) => {
    reporter.progress({ type: "download-start", file, size });
    for (let t = every; t <= seconds; t += every) {
      time.ms = t * 1000;
      reporter.progress({
        type: "download-bytes",
        file,
        bytes: (size * t) / seconds,
        size,
      });
    }
  };

  test("a 70 s download gets lines at 30 s and 60 s", () => {
    const h = harness();
    drive(h, { file: "ipg250107.zip", size: 700_000_000, seconds: 70, every: 10 });

    assert.equal(
      h.err(),
      [
        "patent-fetch: ipg250107.zip: downloading 700 MB",
        "patent-fetch: ipg250107.zip: 300 MB of 700 MB (42%), 10.0 MB/s",
        "patent-fetch: ipg250107.zip: 600 MB of 700 MB (85%), 10.0 MB/s",
        "",
      ].join("\n"),
    );
  });

  test("a 10 s download gets no line between its start and finish", () => {
    const h = harness();
    drive(h, { file: "a.zip", size: 100_000_000, seconds: 10, every: 1 });
    h.reporter.progress({ type: "download-check", file: "a.zip" });
    h.time.ms = 30_000;
    h.reporter.progress({ type: "download-done", file: "a.zip", bytes: 100_000_000 });

    assert.equal(
      h.err(),
      [
        "patent-fetch: a.zip: downloading 100 MB",
        "patent-fetch: a.zip: checking the zip",
        // The 20 s zip check after the transfer doesn't count toward the time or speed.
        "patent-fetch: a.zip: downloaded 100 MB in 10s, 10.0 MB/s",
        "",
      ].join("\n"),
    );
  });
});

describe("createReporter: no data", () => {
  const CLEAR = "\r\x1b[2K";

  test("a stalled download gets 30 s lines saying how long it has had no data", () => {
    const h = harness();
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 100_000_000 });
    for (const t of [10, 20]) {
      h.tickAt(t * 1000);
      h.reporter.progress({
        type: "download-bytes",
        file: "a.zip",
        bytes: t * 1_000_000,
        size: 100_000_000,
      });
    }
    // Data stops at 20 s. Ticks run every second to 60 s.
    for (let t = 21; t <= 60; t++) {
      h.tickAt(t * 1000);
    }

    assert.equal(
      h.err(),
      [
        "patent-fetch: a.zip: downloading 100 MB",
        "patent-fetch: a.zip: 20.0 MB of 100 MB (20%), no data for 10s",
        "patent-fetch: a.zip: 20.0 MB of 100 MB (20%), no data for 40s",
        "",
      ].join("\n"),
    );
  });

  test("a stalled download that resumes gets its speed back on its 30 s lines", () => {
    const h = harness();
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 100_000_000 });
    h.time.ms = 10_000;
    h.reporter.progress({
      type: "download-bytes",
      file: "a.zip",
      bytes: 10_000_000,
      size: 100_000_000,
    });
    // Data stops at 10 s and resumes at 40 s.
    for (let t = 11; t <= 39; t++) {
      h.tickAt(t * 1000);
    }
    for (const t of [40, 50, 60]) {
      h.time.ms = t * 1000;
      h.reporter.progress({
        type: "download-bytes",
        file: "a.zip",
        bytes: (t - 20) * 1_000_000,
        size: 100_000_000,
      });
    }

    assert.equal(
      h.err(),
      [
        "patent-fetch: a.zip: downloading 100 MB",
        "patent-fetch: a.zip: 10.0 MB of 100 MB (10%), no data for 20s",
        "patent-fetch: a.zip: 40.0 MB of 100 MB (40%), 600 kB/s",
        "",
      ].join("\n"),
    );
  });

  test("the live line shows the speed again once data resumes", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 100_000 });
    h.time.ms = 1000;
    h.reporter.progress({ type: "download-bytes", file: "a.zip", bytes: 1000, size: 100_000 });
    h.tickAt(14_000);
    assert.ok(h.err().endsWith(`${CLEAR}a.zip 1% 1.00 kB/100 kB no data for 13s`));

    h.time.ms = 15_000;
    h.reporter.progress({ type: "download-bytes", file: "a.zip", bytes: 15_000, size: 100_000 });

    assert.ok(h.err().endsWith(`${CLEAR}a.zip 15% 15.0 kB/100 kB 1.00 kB/s`));
  });

  test("a download with no data from the start gets lines too", () => {
    const h = harness();
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    for (let t = 1; t <= 30; t++) {
      h.tickAt(t * 1000);
    }

    assert.equal(
      h.err(),
      "patent-fetch: a.zip: downloading 1.00 kB\npatent-fetch: a.zip: 0 B of 1.00 kB (0%), no data for 30s\n",
    );
  });

  test("a short pause keeps the speed", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 10_000 });
    h.time.ms = 1000;
    h.reporter.progress({ type: "download-bytes", file: "a.zip", bytes: 1000, size: 10_000 });
    h.time.ms = 2000;
    h.reporter.progress({ type: "download-bytes", file: "a.zip", bytes: 2000, size: 10_000 });
    h.tickAt(6000);

    assert.ok(h.err().endsWith(`${CLEAR}a.zip 20% 2.00 kB/10.0 kB 200 B/s`));
  });

  test("the live line shows no data for 12s in place of the speed", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 10_000 });
    h.time.ms = 1000;
    h.reporter.progress({ type: "download-bytes", file: "a.zip", bytes: 1000, size: 10_000 });
    h.time.ms = 2000;
    h.reporter.progress({ type: "download-bytes", file: "a.zip", bytes: 2000, size: 10_000 });
    h.tickAt(14_000);

    assert.ok(h.err().endsWith(`${CLEAR}a.zip 20% 2.00 kB/10.0 kB no data for 12s`));
  });

  test("the live line keeps updating on each tick", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.tickAt(6000);
    h.tickAt(7000);

    assert.equal(
      h.err(),
      `patent-fetch: a.zip: downloading 1.00 kB\n${CLEAR}a.zip 0% 0 B/1.00 kB` +
        `${CLEAR}a.zip 0% 0 B/1.00 kB no data for 6.0s` +
        `${CLEAR}a.zip 0% 0 B/1.00 kB no data for 7.0s`,
    );
  });

  test("one 1 s ticker starts with the first download and is shared", () => {
    const h = harness();
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.progress({ type: "download-start", file: "b.zip", size: 1000 });

    assert.deepEqual(h.ticker.periods, [1000]);
  });

  test("the ticker is cancelled after the last download ends", () => {
    const h = harness();
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.progress({ type: "download-start", file: "b.zip", size: 1000 });
    h.reporter.progress({ type: "download-check", file: "a.zip" });
    assert.notEqual(h.ticker.fn, null);

    h.reporter.progress({ type: "download-end", file: "b.zip" });
    assert.equal(h.ticker.fn, null);
  });

  test("the ticker is cancelled by download-done and restarts for the next download", () => {
    const h = harness();
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.progress({ type: "download-done", file: "a.zip", bytes: 1000 });
    assert.equal(h.ticker.fn, null);

    h.reporter.progress({ type: "download-start", file: "b.zip", size: 1000 });
    assert.notEqual(h.ticker.fn, null);
    assert.deepEqual(h.ticker.periods, [1000, 1000]);
  });

  test("close cancels the ticker, and a tick after it writes nothing", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    const tick = h.ticker.fn;
    h.reporter.close();
    const after = h.err();
    h.time.ms = 90_000;
    tick?.();

    assert.equal(h.ticker.fn, null);
    assert.equal(h.err(), after);
  });

  test("quiet never starts a ticker", () => {
    const h = harness({ level: "quiet" });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });

    assert.deepEqual(h.ticker.periods, []);
  });
});

describe("createReporter: live line", () => {
  const CLEAR = "\r\x1b[2K";

  test("draws one line, throttled to every 250 ms", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    const first = h.err();
    for (const [ms, bytes] of [
      [100, 100],
      [200, 200],
      [300, 300],
    ]) {
      h.time.ms = ms ?? 0;
      h.reporter.progress({ type: "download-bytes", file: "a.zip", bytes: bytes ?? 0, size: 1000 });
    }

    assert.equal(first, `patent-fetch: a.zip: downloading 1.00 kB\n${CLEAR}a.zip 0% 0 B/1.00 kB`);
    // Drawn at 0 by the start, skipped at 100 and 200, drawn at 300 with the speed since 100.
    assert.equal(h.err(), `${first}${CLEAR}a.zip 30% 300 B/1.00 kB 1.00 kB/s`);
  });

  test("a transfer that starts over after a retry measures its speed from the restart", () => {
    const h = harness({ tty: true });
    h.reporter.progress({
      type: "copy-start",
      file: "a.zip",
      size: 1000,
      from: "/s",
      to: "s3://b",
    });
    for (const [ms, bytes] of [
      [100, 100],
      [400, 400],
      [5400, 100],
      [5800, 500],
    ]) {
      h.time.ms = ms ?? 0;
      h.reporter.progress({ type: "copy-bytes", file: "a.zip", bytes: bytes ?? 0, size: 1000 });
    }

    // From the restart at 5.4 s: 400 B in 400 ms.
    assert.equal(h.err().split(CLEAR).at(-1), "a.zip 50% 500 B/1.00 kB 1.00 kB/s");
  });

  test("a warning lands on its own line, and the live line is redrawn below it", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.warn("finishing a.zip, then stopping");

    assert.equal(
      h.err(),
      [
        "patent-fetch: a.zip: downloading 1.00 kB\n",
        `${CLEAR}a.zip 0% 0 B/1.00 kB`,
        `${CLEAR}patent-fetch: finishing a.zip, then stopping\n`,
        `${CLEAR}a.zip 0% 0 B/1.00 kB`,
      ].join(""),
    );
  });

  test("two files in flight share one line, cut to the terminal width", () => {
    const h = harness({ tty: true, columns: 40 });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.progress({ type: "download-start", file: "b.zip", size: 2000 });

    const drawn = h.err().split(CLEAR).at(-1);
    assert.equal(drawn, "a.zip 0% 0 B/1.00 kB · b.zip 0% 0 B/2.0");
    assert.equal(drawn?.length, 39);
  });

  test("it is cleared when no download is left, and before the summary", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.progress({ type: "download-check", file: "a.zip" });
    assert.equal(h.err().endsWith(`${CLEAR}patent-fetch: a.zip: checking the zip\n`), true);

    h.reporter.progress({ type: "download-start", file: "b.zip", size: 1000 });
    h.reporter.summary("1 bad");
    assert.equal(h.err().endsWith(`${CLEAR}patent-fetch: 1 bad in 0.0s\n`), true);
  });

  test("a download that ends early leaves it, and later lines don't redraw it", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.progress({ type: "download-end", file: "a.zip" });
    h.reporter.warn("a.zip: download ended with HTTP 500; stopped the run");

    assert.equal(
      h.err(),
      [
        "patent-fetch: a.zip: downloading 1.00 kB\n",
        `${CLEAR}a.zip 0% 0 B/1.00 kB`,
        CLEAR,
        "patent-fetch: a.zip: download ended with HTTP 500; stopped the run\n",
      ].join(""),
    );
  });

  test("an early end keeps the other downloads on the line", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.progress({ type: "download-start", file: "b.zip", size: 1000 });
    h.reporter.progress({ type: "download-end", file: "a.zip" });

    assert.equal(h.err().split(CLEAR).at(-1), "b.zip 0% 0 B/1.00 kB");
  });

  test("close clears it with no summary, and is safe to call twice", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.close();
    h.reporter.close();
    h.reporter.warn("unexpected");

    assert.equal(
      h.err(),
      [
        "patent-fetch: a.zip: downloading 1.00 kB\n",
        `${CLEAR}a.zip 0% 0 B/1.00 kB`,
        CLEAR,
        "patent-fetch: unexpected\n",
      ].join(""),
    );
  });

  test("a result on stdout clears and redraws it too", () => {
    const h = harness({ tty: true });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    h.reporter.result({ file: "x" });

    assert.equal(h.err().split(CLEAR).length, 4);
    assert.equal(h.out(), `{"file":"x","at":"${NOW}"}\n`);
  });

  test("quiet draws no live line", () => {
    const h = harness({ tty: true, level: "quiet" });
    h.reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });

    assert.equal(h.err(), "");
  });
});

describe("createReporter: colors", () => {
  const DIM = (/** @type {string} */ t) => `\x1b[2m${t}\x1b[22m`;
  const paint = (
    /** @type {string} */ open,
    /** @type {string} */ close,
    /** @type {string} */ t,
  ) => `\x1b[${open}m${t}\x1b[${close}m`;

  /** @param {{ out: boolean, err: boolean }} color */
  const colored = (color) => harness({ color });

  test("stderr: a dim prefix, a yellow warning, a green download, a bold summary", () => {
    const { reporter, err } = colored({ out: false, err: true });
    reporter.warn("careful");
    reporter.progress({ type: "listing-start", product: "PTGRXML" });
    reporter.summary("1 bad");

    assert.equal(
      err(),
      [
        `${DIM("patent-fetch:")} ${paint("33", "39", "careful")}`,
        `${DIM("patent-fetch:")} PTGRXML listing: fetching`,
        `${DIM("patent-fetch:")} ${paint("1", "22", "1 bad in 0.0s")}`,
        "",
      ].join("\n"),
    );
  });

  test("stdout: the state is colored, and the JSON text is otherwise unchanged", () => {
    const { reporter, out, err } = colored({ out: true, err: false });
    reporter.result({ file: "a.zip", state: "bad", reason: "zip" });
    reporter.result({ file: "b.zip", state: "downloaded" });

    assert.equal(
      out(),
      `{"file":"a.zip",${paint("31", "39", '"state":"bad"')},"reason":"zip","at":"${NOW}"}\n` +
        `{"file":"b.zip",${paint("32", "39", '"state":"downloaded"')},"at":"${NOW}"}\n`,
    );
    assert.equal(err(), "");
  });

  test("a stream with color off gets no escape codes", () => {
    const { reporter, out, err } = colored({ out: false, err: false });
    reporter.warn("careful");
    reporter.result({ state: "bad" });

    assert.equal(err() + out(), `patent-fetch: careful\n{"state":"bad","at":"${NOW}"}\n`);
  });
});

describe("createReporter: timestamps", () => {
  /**
   * A `harness` with timestamps on, at 2026-11-17 21:48:27.9 UTC.
   *
   * @param {{ timestamps?: boolean, color?: boolean, tty?: boolean }} [opts]
   */
  const stamped = ({ timestamps = true, color = false, tty = false } = {}) => {
    const h = harness({ timestamps, tty, color: { out: false, err: color } });
    h.wall.at = "2026-11-17T21:48:27.900Z";

    return h;
  };

  test("a download start line starts with the time to the second", () => {
    const { reporter, err } = stamped();
    reporter.progress({ type: "download-start", file: "ipg180628.zip", size: 139_000_000 });

    assert.equal(err(), "2026-11-17T21:48:27Z patent-fetch: ipg180628.zip: downloading 139 MB\n");
  });

  test("warnings and the summary are stamped too", () => {
    const { reporter, err, wall, time } = stamped();
    reporter.warn("careful");
    time.ms = 2000;
    wall.at = "2026-11-17T21:50:00.000Z";
    reporter.summary("50 held");

    assert.equal(
      err(),
      "2026-11-17T21:48:27Z patent-fetch: careful\n" +
        "2026-11-17T21:50:00Z patent-fetch: 50 held in 2.0s\n",
    );
  });

  test("results on stdout are not stamped", () => {
    const { reporter, out } = stamped();
    reporter.result({ file: "a.zip", state: "held" });

    assert.equal(out(), '{"file":"a.zip","state":"held","at":"2026-11-17T21:48:27.900Z"}\n');
  });

  test("the stamp is dim when stderr has color", () => {
    const { reporter, err } = stamped({ color: true });
    reporter.progress({ type: "listing-start", product: "PTGRXML" });

    assert.equal(
      err(),
      "\x1b[2m2026-11-17T21:48:27Z\x1b[22m \x1b[2mpatent-fetch:\x1b[22m PTGRXML listing: fetching\n",
    );
  });

  test("the live line has no stamp, and the line above it does", () => {
    const { reporter, err } = stamped({ tty: true });
    reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });

    assert.equal(
      err(),
      "2026-11-17T21:48:27Z patent-fetch: a.zip: downloading 1.00 kB\n\r\x1b[2Ka.zip 0% 0 B/1.00 kB",
    );
  });

  test("a heartbeat line is stamped like any other", () => {
    const { reporter, err, tickAt, wall } = stamped();
    reporter.progress({ type: "download-start", file: "a.zip", size: 1000 });
    wall.at = "2026-11-17T21:48:57.900Z";
    tickAt(30_000);

    assert.equal(
      err(),
      "2026-11-17T21:48:27Z patent-fetch: a.zip: downloading 1.00 kB\n" +
        "2026-11-17T21:48:57Z patent-fetch: a.zip: 0 B of 1.00 kB (0%), no data for 30s\n",
    );
  });

  test("without the option, lines carry no stamp", () => {
    const { reporter, err } = stamped({ timestamps: false });
    reporter.warn("careful");
    reporter.summary("1 held");

    assert.equal(err(), "patent-fetch: careful\npatent-fetch: 1 held in 0.0s\n");
  });
});

describe("createReporter: copies between stores", () => {
  test("an upload names the file, the stores, and the size, then its time and speed", () => {
    const h = harness();
    h.reporter.progress({
      type: "copy-start",
      file: "ipg240102.zip",
      size: 1_210_000_000,
      from: "/s",
      to: "s3://patents/raw",
    });
    for (let t = 10; t <= 40; t += 10) {
      h.time.ms = t * 1000;
      h.reporter.progress({
        type: "copy-bytes",
        file: "ipg240102.zip",
        bytes: 30_250_000 * t,
        size: 1_210_000_000,
      });
    }
    h.reporter.progress({
      type: "copy-done",
      file: "ipg240102.zip",
      bytes: 1_210_000_000,
      to: "s3://patents/raw",
    });

    assert.equal(
      h.err(),
      [
        "patent-fetch: ipg240102.zip: copying 1.21 GB from /s to s3://patents/raw",
        "patent-fetch: ipg240102.zip: 908 MB of 1.21 GB (75%), 30.3 MB/s",
        "patent-fetch: ipg240102.zip: copied 1.21 GB to s3://patents/raw in 40s, 30.3 MB/s",
        "",
      ].join("\n"),
    );
    assert.equal(h.ticker.fn, null);
  });

  test("a copy that ends early leaves no flight, and a pulled copy's check is named", () => {
    const h = harness();
    h.reporter.progress({ type: "copy-start", file: "a.zip", size: 10, from: "s3://b", to: "/t" });
    h.reporter.progress({ type: "copy-end", file: "a.zip" });
    h.reporter.progress({ type: "copy-check", file: "a.zip" });

    assert.equal(
      h.err(),
      [
        "patent-fetch: a.zip: copying 10 B from s3://b to /t",
        "patent-fetch: a.zip: checking the copy",
        "",
      ].join("\n"),
    );
    assert.equal(h.ticker.fn, null);
  });
});

describe("createReporter: revisions found", () => {
  test("names one or several, and quiet drops the line", () => {
    const { reporter, err } = harness();
    reporter.progress({
      type: "revisions-found",
      product: "PTGRXML",
      files: ["ipg261124_r1.zip"],
    });
    reporter.progress({
      type: "revisions-found",
      product: "PTGRXML",
      files: ["ipg261124_r1.zip", "ipg261201_r1.zip"],
    });

    assert.equal(
      err(),
      "patent-fetch: PTGRXML listing: 1 revision newer than the catalog: ipg261124_r1.zip\npatent-fetch: PTGRXML listing: 2 revisions newer than the catalog: ipg261124_r1.zip, ipg261201_r1.zip\n",
    );

    const quiet = harness({ level: "quiet" });
    quiet.reporter.progress({
      type: "revisions-found",
      product: "PTGRXML",
      files: ["ipg261124_r1.zip"],
    });
    assert.equal(quiet.err(), "");
  });
});
