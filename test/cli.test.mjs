import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import pkg from "../package.json" with { type: "json" };
import { isTimestamp } from "../lib/dates.mjs";
import { STYLE_TEXT_CHECKS_STREAM } from "../lib/progress.mjs";
import { writeRecord } from "../lib/store/record.mjs";
import { BIN, cliWith, put, tempDir } from "./helpers.mjs";
import { ipgDoc, patentZip } from "./patent-zips.mjs";
import { zipBytes } from "./zips.mjs";

const run = promisify(execFile);

/** @param {...string} args */
const cli = (...args) => cliWith({}, ...args);

/**
 * @param {string} stdout `download`'s
 * @returns {Record<string, unknown>[]} its result lines, without `at`, which changes every run
 */
const resultsOf = (stdout) =>
  stdout
    .trimEnd()
    .split("\n")
    .map((line) => {
      const { at: _at, ...rest } = JSON.parse(line);
      return rest;
    });

/**
 * @param {string} text
 * @returns {Promise<string>} the path of a new `.env` file holding `text`
 */
const envFile = async (text) => {
  const path = join(await tempDir(), "test.env");
  await writeFile(path, text);
  return path;
};

/** A regex source for the start of a `--timestamps` stderr line, to the `patent-fetch: ` prefix. */
const STAMPED = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z patent-fetch: `;

/**
 * @param {string} help
 * @returns {number[]} each distinct column where an option's description starts
 */
const descriptionColumns = (help) => [
  ...new Set(
    help
      .split("\n")
      .map((line) => /^ {2}-.*? {2,}(?=\S)/.exec(line)?.[0].length)
      .filter((column) => column !== undefined),
  ),
];

describe("cli: help and usage", () => {
  test("no subcommand prints usage to stderr and exits 1", async () => {
    const { code, stdout, stderr } = await cli();
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Usage: patent-fetch <command>/);
    assert.match(stderr, /^ {2}list /m);
  });

  test("unknown subcommand prints usage to stderr and exits 1", async () => {
    const { code, stdout, stderr } = await cli("frobnicate");
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /unknown command "frobnicate"/);
    assert.match(stderr, /^ {2}list /m);
  });

  test("--help prints usage to stdout and exits 0", async () => {
    const { code, stdout, stderr } = await cli("--help");
    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.match(stdout, /^Usage: patent-fetch <command>/);
    assert.match(stdout, /^ {2}list /m);
  });

  test("--version prints the package version to stdout and exits 0", async () => {
    const { code, stdout, stderr } = await cli("--version");
    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.equal(stdout, `${pkg.version}\n`);
  });

  test("list --help prints flags and defaults to stdout and exits 0", async () => {
    const { code, stdout, stderr } = await cli("list", "--help");
    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.match(stdout, /^Usage: patent-fetch list/);
    for (const flag of ["--type", "--country", "--year", "--from", "--to"]) {
      assert.match(stdout, new RegExp(`^ {2}${flag} `, "m"));
    }
    assert.match(
      stdout,
      /^ {2}--type <type> +grant, application, or all for both \(default: grant\)$/m,
    );
    assert.match(stdout, /default: US/);
    assert.deepEqual(descriptionColumns(stdout), [30]);
  });

  test("ledger with no subcommand prints its usage to stderr and exits 1", async () => {
    const { code, stdout, stderr } = await cli("ledger");
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Usage: patent-fetch ledger <command>/);
  });

  test("an unknown ledger subcommand exits 1", async () => {
    const { code, stderr } = await cli("ledger", "frob");
    assert.equal(code, 1);
    assert.match(stderr, /^patent-fetch: unknown command "ledger frob"/);
  });

  test("--help lists ledger, and ledger --help lists its commands", async () => {
    assert.match((await cli("--help")).stdout, /^ {2}ledger /m);
    const { code, stdout } = await cli("ledger", "--help");
    assert.equal(code, 0);
    for (const name of ["init", "status", "unlock", "unblock"]) {
      assert.match(stdout, new RegExp(`^ {2}${name} `, "m"));
    }
    for (const name of ["init", "status", "unlock", "unblock"]) {
      const help = (await cli("ledger", name, "--help")).stdout;
      assert.match(help, /^ {2}--ledger-dir /m, name);
      assert.match(help, /^ {2}--env <path> /m, name);
    }
  });
});

describe("cli: --env", () => {
  test("list doesn't take it", async () => {
    const { code, stdout, stderr } = await cli("list", "--env", "x");
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.equal(stderr, "patent-fetch: Unknown option '--env'\n");
  });

  test("a missing file is a usage error on index and find", async () => {
    const path = join(await tempDir(), "nope.env");
    for (const args of [["index"], ["find", "11856757"]]) {
      assert.deepEqual(
        await cli(...args, "--env", path),
        { code: 1, stdout: "", stderr: `patent-fetch: --env: can't read ${path} (ENOENT)\n` },
        args.join(" "),
      );
    }
  });

  test("a missing file is a usage error on download and each ledger subcommand", async () => {
    const path = join(await tempDir(), "nope.env");
    for (const args of [
      ["download", "--check"],
      ["ledger", "init", "--host", "a"],
      ["ledger", "status"],
      ["ledger", "unlock"],
      ["ledger", "unblock"],
    ]) {
      const r = await cli(...args, "--ledger-dir", "x", "--env", path);
      assert.deepEqual(
        r,
        { code: 1, stdout: "", stderr: `patent-fetch: --env: can't read ${path} (ENOENT)\n` },
        args.join(" "),
      );
    }
  });

  test("the ledger reads its directory from the file", async () => {
    const path = await envFile("PATENT_FETCH_LEDGER_DIR=/nonexistent/ledger\n");

    const r = await cliWith({ XDG_STATE_HOME: await tempDir() }, "ledger", "status", "--env", path);

    assert.deepEqual(r, {
      code: 2,
      stdout: "",
      stderr:
        "patent-fetch: no ledger at /nonexistent/ledger/uspto/default; " +
        "run `patent-fetch ledger init` to create one\n",
    });
  });

  test("download reads the file before checking its other flags", async () => {
    const path = join(await tempDir(), "nope.env");

    const r = await cli("download", "--quiet", "--verbose", "--env", path);

    assert.deepEqual(r, {
      code: 1,
      stdout: "",
      stderr: `patent-fetch: --env: can't read ${path} (ENOENT)\n`,
    });
  });
});

describe("cli: flags and arguments", () => {
  test("unknown flag names it on stderr, leaves stdout empty, and exits 1", async () => {
    const { code, stdout, stderr } = await cli("list", "--color", "red");
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.equal(stderr, "patent-fetch: Unknown option '--color'\n");
  });

  test("missing flag value names it and exits 1", async () => {
    const { code, stdout, stderr } = await cli("list", "--from");
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /--from/);
  });

  test("an extra positional is a usage error starting with the command", async () => {
    const { code, stdout, stderr } = await cli(
      "ledger",
      "status",
      "PTGRXML/a.zip",
      "PTGRXML/b.zip",
      "--ledger-dir",
      "x",
    );
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.equal(stderr, 'patent-fetch: ledger status: unexpected argument "PTGRXML/b.zip"\n');
  });

  test("checkPositionals names a missing required positional", async () => {
    const { checkPositionals } = await import("../bin/patent-fetch.mjs");
    assert.throws(
      () => checkPositionals({ command: "ledger show", declared: [{ name: "<file>" }], given: [] }),
      { name: "UsageError", message: "ledger show: missing <file>" },
    );
    assert.doesNotThrow(() =>
      checkPositionals({ command: "ledger show", declared: [{ name: "<file>" }], given: ["a/b"] }),
    );
  });

  test("a positional on a command without positionals exits 1", async () => {
    const { code, stdout, stderr } = await cli("list", "extra");
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^patent-fetch: Unexpected argument 'extra'/);
  });

  test("a ledger subcommand with no directory is a usage error starting --ledger-dir:", async () => {
    for (const name of ["init", "status", "unlock", "unblock"]) {
      const { code, stdout, stderr } = await cli("ledger", name, "--host", "a");
      assert.equal(code, 1, name);
      assert.equal(stdout, "");
      assert.match(stderr, /^patent-fetch: --ledger-dir: required/);
    }
  });

  test("an unknown source exits 1 with --source:", async () => {
    const { code, stderr } = await cli(
      "ledger",
      "status",
      "--ledger-dir",
      "x",
      "--source",
      "nowhere",
    );
    assert.equal(code, 1);
    assert.match(stderr, /^patent-fetch: --source: unknown source "nowhere"/);
  });
});

describe("cli: list", () => {
  test("list prints a JSON array of rows with exactly the spec fields, and needs no key", async () => {
    const { code, stdout, stderr } = await cli("list", "--year", "2024");
    assert.equal(code, 0);
    assert.equal(stderr, "");
    const rows = JSON.parse(stdout);
    assert.ok(Array.isArray(rows));
    assert.equal(rows.length, 55);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), [
        "date",
        "type",
        "country",
        "product",
        "file",
        "revision",
        "webUrl",
        "apiUrl",
      ]);
    }
  });

  test("list with an empty range prints [], a notice, and exits 0", async () => {
    const { code, stdout, stderr } = await cli("list", "--type", "application", "--year", "2000");
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), []);
    assert.equal(
      stderr,
      "patent-fetch: no application files in range; applications start on 2001-03-15\n",
    );
  });

  test("list past the snapshot keeps the notice off stdout", async () => {
    const { code, stdout, stderr } = await cli("list", "--year", "2026");
    assert.equal(code, 0);
    assert.ok(Array.isArray(JSON.parse(stdout)));
    assert.equal(
      stderr,
      "patent-fetch: revisions posted after the catalog snapshot (2026-11-08) aren't known\n",
    );
  });

  test("list usage errors name the flag and leave stdout empty", async () => {
    for (const [args, message] of /** @type {const} */ ([
      [["--from", "2024-13"], "patent-fetch: --from: invalid date"],
      [["--country", "EP", "--year", "2024"], "patent-fetch: --country: only US is supported"],
    ])) {
      const { code, stdout, stderr } = await cli("list", ...args);
      assert.equal(code, 1);
      assert.equal(stdout, "");
      assert.ok(stderr.startsWith(message), stderr);
    }
  });
});

describe("cli: exit codes", () => {
  test("an unexpected error prints one stderr line and exits 1", async () => {
    // Preload a module that makes Date.now throw a two-line error, so `list` fails unexpectedly.
    const boom = `data:text/javascript,${encodeURIComponent(
      "Date.now = () => { throw new Error('boom\\nsecond line'); };",
    )}`;
    await assert.rejects(
      run(process.execPath, ["--import", boom, BIN, "list"], { env: { PATH: process.env.PATH } }),
      { code: 1, stdout: "", stderr: "patent-fetch: unexpected error: boom\n" },
    );
  });

  test("a StopError prints one stderr line and exits 2", async () => {
    const dir = await tempDir();
    // An empty state dir, so the test never reads this machine's saved host name.
    const { code, stdout, stderr } = await cliWith(
      { XDG_STATE_HOME: await tempDir() },
      "ledger",
      "status",
      "--ledger-dir",
      dir,
    );
    assert.equal(code, 2);
    assert.equal(stdout, "");
    assert.equal(
      stderr,
      `patent-fetch: no ledger at ${join(dir, "uspto", "default")}; run \`patent-fetch ledger init\` to create one\n`,
    );
  });
});

describe("cli: download", () => {
  test("download --help prints flags to stdout and exits 0", async () => {
    const { code, stdout, stderr } = await cli("download", "--help");

    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.match(stdout, /^Usage: patent-fetch download \[options\]/);
    for (const flag of [
      "--store",
      "--store-dir",
      "--staging-dir",
      "--check",
      "--find-revisions",
      "--stall-timeout",
      "--no-ledger",
      "--allow-repeat",
      "-q, --quiet",
      "-v, --verbose",
      "--timestamps",
      "--env",
    ]) {
      assert.match(stdout, new RegExp(`^ {2}${flag} `, "m"));
    }
    assert.match(
      stdout,
      /^ {2}--type <type> +grant, application, or all for both \(default: grant\)$/m,
    );
    assert.deepEqual(descriptionColumns(stdout), [30]);
  });

  test("no store dir is a usage error, before anything else", async () => {
    const { code, stdout, stderr } = await cliWith(
      { USPTO_API_KEY: "k" },
      "download",
      "--year",
      "2024",
    );

    assert.deepEqual(
      { code, stdout, stderr },
      {
        code: 1,
        stdout: "",
        stderr:
          "patent-fetch: --store: required (or --store-dir, or set PATENT_FETCH_STORES or PATENT_FETCH_STORE_DIR)\n",
      },
    );
  });

  test("with no API key, a file no store holds is skipped and the run exits 2", async () => {
    const dir = await tempDir();
    const { code, stdout, stderr } = await cli(
      "download",
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-02",
      "--store-dir",
      dir,
    );

    assert.equal(code, 2);
    assert.deepEqual(resultsOf(stdout), [
      {
        date: "2024-01-02",
        product: "PTGRXML",
        file: "ipg240102.zip",
        path: "uspto/ptgrxml/2024/ipg240102.zip",
        state: "skipped",
        reason: "no-key",
      },
    ]);
    assert.match(
      stderr,
      /^patent-fetch: USPTO_API_KEY: not set; files that need an ODP listing \(in no store, or held with no record\) were skipped$/m,
    );
  });

  test("--check --find-revisions with no API key names USPTO_API_KEY and exits 1", async () => {
    const dir = await tempDir();
    const { code, stdout, stderr } = await cli(
      "download",
      "--year",
      "2024",
      "--check",
      "--find-revisions",
      "--store-dir",
      dir,
    );

    assert.deepEqual(
      { code, stdout, stderr },
      {
        code: 1,
        stdout: "",
        stderr: "patent-fetch: USPTO_API_KEY: not set; --find-revisions needs the API key\n",
      },
    );
  });

  test("a bad range is a usage error naming the flag", async () => {
    const dir = await tempDir();
    const { code, stdout, stderr } = await cliWith(
      { USPTO_API_KEY: "k" },
      "download",
      "--year",
      "24",
      "--store-dir",
      dir,
    );

    assert.deepEqual(
      { code, stdout, stderr },
      { code: 1, stdout: "", stderr: 'patent-fetch: --year: invalid year "24" (use YYYY)\n' },
    );
  });

  test("a bad --stall-timeout is a usage error naming the flag", async () => {
    const dir = await tempDir();
    const results = [];
    for (const value of ["0s", "10", "25h"]) {
      results.push(
        await cli("download", "--year", "2024", "--store-dir", dir, "--stall-timeout", value),
      );
    }

    assert.deepEqual(results, [
      { code: 1, stdout: "", stderr: "patent-fetch: --stall-timeout: must be more than 0\n" },
      {
        code: 1,
        stdout: "",
        stderr:
          'patent-fetch: --stall-timeout: invalid duration "10" (use a number and s, m, or h)\n',
      },
      { code: 1, stdout: "", stderr: "patent-fetch: --stall-timeout: must be 24h or less\n" },
    ]);
  });

  test("an unknown --source is a usage error", async () => {
    const dir = await tempDir();
    const { code, stderr } = await cli("download", "--check", "--store-dir", dir, "--source", "..");

    assert.equal(code, 1);
    assert.equal(stderr, 'patent-fetch: --source: unknown source ".." (known: uspto)\n');
  });

  /** @returns {Promise<string>} a store holding two recorded files */
  const heldStore = async () => {
    const dir = await tempDir();
    const zip = await zipBytes({ entries: [{ name: "a.xml", data: "<xml/>" }] });
    for (const name of ["ipg240102.zip", "ipg240109.zip"]) {
      const file = join(dir, "uspto", "ptgrxml", "2024", name);
      await put({ path: file, text: "" });
      await writeFile(file, zip);
      await writeRecord({
        path: `${file}.json`,
        record: {
          v: 1,
          path: `PTGRXML/2024/${name}`,
          filesize: zip.length,
          sha256: "0".repeat(64),
          lastmodified: "2024-01-02 00:15:04",
          verifiedat: "2026-11-15T00:00:00.000Z",
          arrived: "manual",
        },
      });
    }

    return dir;
  };

  /**
   * Run `download --check` over the two weeks `heldStore` holds.
   *
   * @param {Record<string, string>} env
   * @param {...string} args
   */
  const checkHeld = (env, ...args) =>
    cliWith(env, "download", "--check", "--from", "2024-01-02", "--to", "2024-01-09", ...args);

  /** @param {string} stdout */
  const statesOf = (stdout) =>
    stdout
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l).state);

  test("--store names the store, and wins over PATENT_FETCH_STORE_DIR", async () => {
    const dir = await heldStore();

    const { code, stdout } = await checkHeld(
      { PATENT_FETCH_STORE_DIR: await tempDir() },
      "--store",
      dir,
    );

    assert.equal(code, 0);
    assert.deepEqual(statesOf(stdout), ["held", "held"]);
  });

  test("--store takes a file: URL", async () => {
    const dir = await heldStore();

    const { code, stdout } = await checkHeld({}, "--store", pathToFileURL(dir).href);

    assert.equal(code, 0);
    assert.deepEqual(statesOf(stdout), ["held", "held"]);
  });

  test("--store with an unknown scheme is a usage error naming it", async () => {
    const r = await checkHeld({}, "--store", "ftp://host/store");

    assert.deepEqual(r, {
      code: 1,
      stdout: "",
      stderr: "patent-fetch: --store: unknown store scheme ftp (known: file, s3)\n",
    });
  });

  test("--store with --store-dir, or twice, is a usage error", async () => {
    const both = await checkHeld({}, "--store", "a", "--store-dir", "b");
    const twice = await checkHeld({}, "--store", "a", "--store", "b");

    assert.deepEqual(both, {
      code: 1,
      stdout: "",
      stderr: "patent-fetch: --store: can't be used with --store-dir\n",
    });
    assert.deepEqual(twice, {
      code: 1,
      stdout: "",
      stderr: "patent-fetch: --store: one disk store per run; got a and b\n",
    });
  });

  test("--env supplies the store directory", async () => {
    const path = await envFile(`PATENT_FETCH_STORE_DIR=${await heldStore()}\n`);

    const { code, stdout } = await checkHeld({}, "--env", path);

    assert.equal(code, 0);
    assert.deepEqual(statesOf(stdout), ["held", "held"]);
  });

  test("the process environment wins over --env", async () => {
    const path = await envFile(`PATENT_FETCH_STORE_DIR=${await tempDir()}\n`);

    const { code, stdout } = await checkHeld(
      { PATENT_FETCH_STORE_DIR: await heldStore() },
      "--env",
      path,
    );

    assert.equal(code, 0);
    assert.deepEqual(statesOf(stdout), ["held", "held"]);
  });

  test("the last --env wins", async () => {
    const first = await envFile(`PATENT_FETCH_STORE_DIR=${await tempDir()}\n`);
    const last = await envFile(`PATENT_FETCH_STORE_DIR=${await heldStore()}\n`);

    const { code, stdout } = await checkHeld({}, "--env", first, "--env", last);

    assert.equal(code, 0);
    assert.deepEqual(statesOf(stdout), ["held", "held"]);
  });

  test("--check on a fully recorded store prints held lines and exits 0, with no key", async () => {
    const dir = await heldStore();

    const { code, stdout, stderr } = await cliWith(
      { PATENT_FETCH_STORE_DIR: dir },
      "download",
      "--check",
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-09",
    );

    assert.equal(code, 0);

    // `at` is the last key, and the one value that changes from run to run.
    const results = stdout
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    for (const result of results) {
      assert.equal(Object.keys(result).at(-1), "at");
      assert.ok(isTimestamp(result.at));
    }
    assert.deepEqual(
      results.map(({ at: _at, ...rest }) => rest),
      [
        {
          date: "2024-01-02",
          product: "PTGRXML",
          file: "ipg240102.zip",
          path: "uspto/ptgrxml/2024/ipg240102.zip",
          state: "held",
        },
        {
          date: "2024-01-09",
          product: "PTGRXML",
          file: "ipg240109.zip",
          path: "uspto/ptgrxml/2024/ipg240109.zip",
          state: "held",
        },
      ],
    );
    assert.match(
      stderr,
      /^patent-fetch: 2 files in range, 2024-01-02 to 2024-01-09\npatent-fetch: PTGRXML: revisions posted after .* weren't looked for; set USPTO_API_KEY and pass --find-revisions to fetch its listing\npatent-fetch: 2 held in \d+\.\ds\n$/,
    );
  });

  test("--quiet leaves only the revision notice and the summary for an all-held run", async () => {
    const dir = await heldStore();
    const { code, stdout, stderr } = await cliWith(
      { PATENT_FETCH_STORE_DIR: dir },
      "download",
      "--check",
      "--quiet",
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-09",
    );

    assert.equal(code, 0);
    assert.equal(stdout.split("\n").length, 3);
    assert.match(
      stderr,
      /^patent-fetch: PTGRXML: revisions posted after .* weren't looked for; set USPTO_API_KEY and pass --find-revisions to fetch its listing\npatent-fetch: 2 held in \d+\.\ds\n$/,
    );
  });

  test("FORCE_COLOR colors stderr but leaves piped stdout plain JSON", async () => {
    const dir = await heldStore();
    const { code, stdout, stderr } = await cliWith(
      { PATENT_FETCH_STORE_DIR: dir, FORCE_COLOR: "1" },
      "download",
      "--check",
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-09",
    );

    assert.equal(code, 0);
    assert.equal(stdout.includes("\x1b["), false);
    assert.deepEqual(
      stdout
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l).state),
      ["held", "held"],
    );
    // A Node whose styleText can't check streams gets no color at all.
    assert.equal(stderr.includes("\x1b["), STYLE_TEXT_CHECKS_STREAM);
  });

  test("--timestamps stamps every stderr line, and leaves stdout alone", async () => {
    const dir = await heldStore();
    const { code, stdout, stderr } = await cliWith(
      { PATENT_FETCH_STORE_DIR: dir },
      "download",
      "--check",
      "--timestamps",
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-09",
    );

    assert.equal(code, 0);
    assert.match(stderr, new RegExp(`^(${STAMPED}.*\n){3}$`));
    // Each stdout line is still a whole JSON result, with no stamp in front.
    assert.deepEqual(
      stdout
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l).file),
      ["ipg240102.zip", "ipg240109.zip"],
    );
  });

  test("--timestamps stamps a parse error", async () => {
    const { code, stdout, stderr } = await cli("download", "--timestamps", "--frm", "2024");

    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, new RegExp(`^${STAMPED}Unknown option '--frm'\n$`));
  });

  test("--timestamps stamps a stop line that exits 2", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "uspto", "ptgrxml", "2024", "ipg240102.zip"), { recursive: true });
    const { code, stdout, stderr } = await cliWith(
      { PATENT_FETCH_STORE_DIR: dir },
      "download",
      "--check",
      "--timestamps",
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-02",
    );

    assert.equal(code, 2);
    assert.equal(stdout, "");
    assert.match(stderr, new RegExp(`^(${STAMPED}.*\n){2}$`));
    assert.match(stderr.trimEnd().split("\n").at(-1) ?? "", /: not a regular file; move it aside/);
  });

  test("a usage error from a --timestamps run is stamped, and exits 1", async () => {
    const dir = await tempDir();
    const { code, stderr } = await cli(
      "download",
      "--timestamps",
      "-q",
      "-v",
      "--check",
      "--store-dir",
      dir,
    );

    assert.equal(code, 1);
    assert.match(stderr, new RegExp(`^${STAMPED}--quiet: can't be used with --verbose\n$`));
  });

  test("without --timestamps, every stderr line starts patent-fetch:", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "uspto", "ptgrxml", "2024", "ipg240102.zip"), { recursive: true });
    const { code, stderr } = await cliWith(
      { PATENT_FETCH_STORE_DIR: dir },
      "download",
      "--check",
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-02",
    );

    assert.equal(code, 2);
    assert.match(stderr, /^(patent-fetch: .*\n){2}$/);
  });

  test("--quiet and --verbose together are a usage error starting --quiet:", async () => {
    const dir = await tempDir();
    const { code, stdout, stderr } = await cli(
      "download",
      "--check",
      "--store-dir",
      dir,
      "-q",
      "-v",
    );

    assert.deepEqual(
      { code, stdout, stderr },
      { code: 1, stdout: "", stderr: "patent-fetch: --quiet: can't be used with --verbose\n" },
    );
  });

  test("--check with a missing file and no key skips it and exits 2", async () => {
    const dir = await tempDir();
    const { code, stdout, stderr } = await cli(
      "download",
      "--check",
      "--store-dir",
      dir,
      "--from",
      "2024-01-02",
      "--to",
      "2024-01-02",
    );

    assert.equal(code, 2);
    assert.deepEqual(resultsOf(stdout), [
      {
        date: "2024-01-02",
        product: "PTGRXML",
        file: "ipg240102.zip",
        path: "uspto/ptgrxml/2024/ipg240102.zip",
        state: "skipped",
        reason: "no-key",
      },
    ]);
    assert.match(
      stderr,
      /^patent-fetch: USPTO_API_KEY: not set; files that need an ODP listing \(in no store, or held with no record\) were skipped$/m,
    );
  });
});

/** A disk store holding ipg240102.zip and its record, with documents 11856757 and 11856759. */
const patentStore = async () => {
  const root = await tempDir();
  const file = join(root, "uspto/ptgrxml/2024/ipg240102.zip");
  const bytes = await patentZip({
    file: "ipg240102.zip",
    docs: ["11856757", "11856759"].map(ipgDoc),
  });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, bytes);
  await writeRecord({
    path: `${file}.json`,
    record: {
      v: 1,
      path: "PTGRXML/2024/ipg240102.zip",
      filesize: bytes.length,
      sha256,
      lastmodified: "2024-01-02 00:15:04",
      verifiedat: "2024-01-02T10:00:00.000Z",
      arrived: "api",
    },
  });

  return { root, sha256 };
};

describe("cli: index", () => {
  test("--help lists its flags", async () => {
    const { code, stdout, stderr } = await cli("index", "--help");

    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.match(stdout, /^Usage: patent-fetch index \[options\]\n/);
    for (const flag of ["--check", "--redo", "--store", "--staging-dir", "--env", "--timestamps"]) {
      assert.match(stdout, new RegExp(`^ {2}${flag} `, "m"));
    }
    assert.deepEqual(descriptionColumns(stdout), [30]);
    assert.match((await cli("--help")).stdout, /^ {2}index /m);
  });

  test("builds an index with no API key, then finds nothing new", async () => {
    const { root } = await patentStore();

    const built = await cli("index", "--store", root);

    assert.equal(built.code, 0);
    assert.deepEqual(resultsOf(built.stdout), [
      { zip: "uspto/ptgrxml/2024/ipg240102.zip", store: root, state: "indexed", docs: 2 },
    ]);
    assert.equal(isTimestamp(JSON.parse(built.stdout).at), true);
    assert.match(
      built.stderr,
      new RegExp(
        `^patent-fetch: ${root}: 1 zip, 1 not indexed\npatent-fetch: 1 indexed in [\\d.]+s\n$`,
      ),
    );

    const again = await cli("index", "--store", root);
    assert.equal(again.code, 0);
    assert.equal(again.stdout, "");
    assert.match(again.stderr, /\npatent-fetch: 1 already indexed in [\d.]+s\n$/);
  });

  test("--check exits 2 when a zip isn't indexed", async () => {
    const { root } = await patentStore();

    const { code, stdout } = await cli("index", "--check", "--store", root);

    assert.equal(code, 2);
    assert.deepEqual(resultsOf(stdout), [
      { zip: "uspto/ptgrxml/2024/ipg240102.zip", store: root, state: "unindexed" },
    ]);
  });

  test("--check with --redo exits 1", async () => {
    assert.deepEqual(await cli("index", "--check", "--redo", "--store", "x"), {
      code: 1,
      stdout: "",
      stderr: "patent-fetch: --check: can't be used with --redo\n",
    });
  });

  test("--timestamps stamps stderr, and --env names the store", async () => {
    const { root } = await patentStore();
    const env = await envFile(`PATENT_FETCH_STORE_DIR=${root}\n`);

    const { code, stderr } = await cli("index", "--timestamps", "--env", env);

    assert.equal(code, 0);
    for (const line of stderr.trimEnd().split("\n")) {
      assert.match(line, new RegExp(`^${STAMPED}`));
    }
  });
});

describe("cli: find", () => {
  test("--help lists its flags", async () => {
    const { code, stdout, stderr } = await cli("find", "--help");

    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.match(stdout, /^Usage: patent-fetch find <number>\.\.\. \[options\]\n/);
    for (const flag of ["--store", "--store-dir", "--env"]) {
      assert.match(stdout, new RegExp(`^ {2}${flag} `, "m"));
    }
    assert.match((await cli("--help")).stdout, /^ {2}find /m);
  });

  test("prints one object per number", async () => {
    const { root, sha256 } = await patentStore();
    await cli("index", "--store", root);
    const env = await envFile(`PATENT_FETCH_STORES=${root}\n`);

    const one = await cli("find", "US 11856757 B2", "--env", env);

    assert.equal(one.code, 0);
    assert.equal(
      one.stdout,
      `[
  {
    "input": "US 11856757 B2",
    "number": "11856757",
    "type": "grant",
    "status": "found",
    "copies": [
      {
        "zip": "uspto/ptgrxml/2024/ipg240102.zip",
        "date": "2024-01-02",
        "revision": null,
        "sha256": "${sha256}",
        "stores": [
          "${root}"
        ]
      }
    ],
    "absentFrom": []
  }
]
`,
    );
    assert.equal(
      one.stderr,
      "patent-fetch: US 11856757 B2: the kind code B2 wasn't checked; the index doesn't hold them\n",
    );

    const two = await cli("find", "11856757", "11856758", "--store", root);
    assert.equal(two.code, 2);
    assert.deepEqual(
      JSON.parse(two.stdout).map((/** @type {{ status: string }} */ r) => r.status),
      ["found", "gap"],
    );
  });

  test("no number is a usage error", async () => {
    assert.deepEqual(await cli("find", "--store", "x"), {
      code: 1,
      stdout: "",
      stderr: "patent-fetch: find: missing <number>\n",
    });
  });

  test("a refused number exits 1 with nothing on stdout", async () => {
    assert.deepEqual(await cli("find", "11856757", "14/123,456", "--store", "x"), {
      code: 1,
      stdout: "",
      stderr:
        'patent-fetch: find: "14/123,456" is an application serial number, which the bulk files aren\'t numbered by; use the grant or publication number\n',
    });
  });

  test("a store with no index exits 2", async () => {
    const root = await tempDir();

    assert.deepEqual(await cli("find", "11856757", "--store", root), {
      code: 2,
      stdout: "",
      stderr: `patent-fetch: no patent index in ${root}; run \`patent-fetch index\` to build one (a store with no weekly zips doesn't get one)\n`,
    });
  });
});
