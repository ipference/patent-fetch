#!/usr/bin/env node

/* oxlint-disable no-console -- the CLI writes results to stdout and messages to stderr */

import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import {
  formatStatus,
  ledgerInit,
  ledgerStatus,
  ledgerUnblock,
  ledgerUnlock,
} from "../lib/actions/ledger.mjs";
import { download, summarize } from "../lib/actions/download.mjs";
import { find } from "../lib/actions/find.mjs";
import { indexZips } from "../lib/actions/index-zips.mjs";
import { list } from "../lib/actions/list.mjs";
import { nowUtc, todayUtc } from "../lib/dates.mjs";
import { loadEnv } from "../lib/env-file.mjs";
import { StopError, UsageError } from "../lib/errors.mjs";
import { STALL_MS } from "../lib/odp.mjs";
import { createReporter, formatLine, formatStamp, supportsColor } from "../lib/progress.mjs";

/**
 * @typedef {{ type: "string", default?: string, short?: string }
 *   | { type: "string", multiple: true, short?: string }
 *   | { type: "boolean", default?: boolean, short?: string }} Option
 */
/** @typedef {Record<string, string | string[] | boolean | undefined>} Values */

/**
 * @typedef {object} Positional
 * @property {string} name as shown in help, such as `<product>/<file>`
 * @property {boolean} [optional]
 * @property {boolean} [multiple] takes every argument left, so it must be the last one
 */

/**
 * @typedef {object} Command
 * @property {string} name
 * @property {string} summary one line for the parent's usage
 * @property {string} help
 * @property {Record<string, Option>} [options]
 * @property {Positional[]} [positionals]
 * @property {Command[]} [subcommands] a command with subcommands has no `run` of its own
 * @property {(opts: {
 *   values: Values,
 *   positionals: string[],
 *   now: () => string,
 * }) => Promise<number | void>} [run] resolves to an exit code, or nothing for 0. `now` is the
 *   wall clock that error stamps also use.
 */

/**
 * @param {string | string[] | boolean | undefined} value
 * @returns {string | undefined}
 */
const str = (value) => (typeof value === "string" ? value : undefined);

/**
 * @param {string | string[] | boolean | undefined} value a `multiple` option's value
 * @returns {string[] | undefined}
 */
const strs = (value) => (Array.isArray(value) ? value : undefined);

/** @param {string} message */
const warn = (message) =>
  console.error(formatLine({ message, format: "yellow", color: supportsColor(process.stderr) }));

/**
 * The reporter for a command that prints JSON lines.
 *
 * @param {{
 *   now: () => string,
 *   level?: import("../lib/progress.mjs").Level,
 *   timestamps?: boolean,
 * }} opts
 */
const reporterFor = ({ now, level, timestamps }) =>
  createReporter({
    out: process.stdout,
    err: process.stderr,
    level,
    now,
    timestamps,
    color: {
      // Results are colored only for a person at a terminal. FORCE_COLOR alone doesn't, so
      // stdout piped or redirected anywhere is always plain JSON lines.
      out: process.stdout.isTTY === true && supportsColor(process.stdout),
      err: supportsColor(process.stderr),
    },
  });

/** Prompts on stderr, so stdout holds only results. `undefined` when there's no terminal. */
const terminalPrompt = () => {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    return undefined;
  }

  return {
    /** @param {string} question */
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    /** @param {string} text */
    say: (text) => console.error(text),
  };
};

/** @type {Record<string, Option>} */
const ENV_FILE_OPTION = { env: { type: "string" } };

/**
 * The environment for an action: the process environment, filled in from `--env` when given.
 *
 * @param {Values} values
 * @returns {Promise<Record<string, string | undefined>>}
 */
const envFor = async (values) => {
  const path = str(values.env);

  return path === undefined ? process.env : loadEnv({ path, env: process.env });
};

/** @type {Record<string, Option>} */
const LEDGER_OPTIONS = {
  "ledger-dir": { type: "string" },
  source: { type: "string", default: "uspto" },
  "key-label": { type: "string", default: "default" },
  host: { type: "string" },
  ...ENV_FILE_OPTION,
};

const LEDGER_OPTIONS_HELP = `  --ledger-dir <path>   Ledger directory (default: $PATENT_FETCH_LEDGER_DIR)
  --source <name>       Data source whose rules apply (default: uspto)
  --key-label <label>   Name for the API key or account (default: default)
  --host <name>         This machine's host name (default: $PATENT_FETCH_HOST, else the
                        name saved by "ledger init")
  --env <path>          Read variables from a .env file; the process environment wins
  -h, --help            Show this help`;

/** @param {Values} values */
const ledgerArgs = async (values) => ({
  ledgerDir: str(values["ledger-dir"]),
  source: str(values.source) ?? "uspto",
  keyLabel: str(values["key-label"]) ?? "default",
  host: str(values.host),
  env: await envFor(values),
});

/** @type {Command[]} */
const LEDGER_COMMANDS = [
  {
    name: "init",
    summary: "Choose this machine's host name and create its ledger file",
    options: LEDGER_OPTIONS,
    help: `Usage: patent-fetch ledger init [options]

Choose this machine's host name and create its file,
<ledger-dir>/<source>/<key-label>/attempts.<host>.jsonl. On a terminal it lists the host names
already in use and asks for one. Without a terminal, --host is required.

Options:
${LEDGER_OPTIONS_HELP}`,
    run: async ({ values }) => {
      const { path, notices } = await ledgerInit({
        ...(await ledgerArgs(values)),
        prompt: terminalPrompt(),
      });
      for (const notice of notices) {
        warn(notice);
      }

      console.log(path);
    },
  },
  {
    name: "status",
    summary: "Show counts, blocks, and each host's last record",
    options: { ...LEDGER_OPTIONS, json: { type: "boolean" } },
    positionals: [{ name: "<product>/<file>", optional: true }],
    help: `Usage: patent-fetch ledger status [<product>/<file>] [options]

Show each file's counted attempts, last attempt, unresolved attempts, and, for a capped file, its
manual download link. With <product>/<file>, show that file's records. Reads without the lock.

Options:
  --json                Print JSON
${LEDGER_OPTIONS_HELP}`,
    run: async ({ values, positionals }) => {
      const report = await ledgerStatus({
        ...(await ledgerArgs(values)),
        file: positionals[0],
        warn,
      });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatStatus(report));
    },
  },
  {
    name: "unlock",
    summary: "Remove this host's lock file by hand",
    options: LEDGER_OPTIONS,
    help: `Usage: patent-fetch ledger unlock [options]

Remove this host's lock, ledger.<host>.lock. Use it only when no patent-fetch is running here.

Options:
${LEDGER_OPTIONS_HELP}`,
    run: async ({ values }) => {
      warn(await ledgerUnlock(await ledgerArgs(values)));
    },
  },
  {
    name: "unblock",
    summary: "Lift a block from an HTTP 429 before the weekly reset",
    options: {
      ...LEDGER_OPTIONS,
      "on-busy": { type: "string", default: "stop" },
      "wait-max": { type: "string", default: "30m" },
    },
    help: `Usage: patent-fetch ledger unblock [options]

Append an "unblock" record, so a 429 no longer blocks the key. Use it only when you know the 429
was a burst, such as another tool using the key at the same time.

Options:
  --on-busy <stop|wait> When another run holds the lock (default: stop)
  --wait-max <time>     Longest wait with --on-busy wait, such as 90s, 30m, or 2h (default: 30m)
${LEDGER_OPTIONS_HELP}`,
    run: async ({ values }) => {
      warn(
        await ledgerUnblock({
          ...(await ledgerArgs(values)),
          onBusy: str(values["on-busy"]),
          waitMax: str(values["wait-max"]),
          warn,
        }),
      );
    },
  },
];

/** @type {Command[]} */
const COMMANDS = [
  {
    name: "list",
    summary: "List weekly US bulk files for a type and date range",
    options: {
      type: { type: "string", default: "grant" },
      country: { type: "string", default: "US" },
      year: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
    },
    help: `Usage: patent-fetch list [options]

List the weekly US full-text bulk files for a type and date range, as a JSON array.

Options:
  --type <type>               grant, application, or all for both (default: grant)
  --country <US>              Country; only US is supported (default: US)
  --year <YYYY>               One calendar year; use instead of --from/--to
  --from <date>               Range start: YYYY, YYYY-MM, or YYYY-MM-DD
                              (default: the first week of the type)
  --to <date>                 Range end, same formats (default: today, UTC)
  -h, --help                  Show this help`,
    run: async ({ values }) => {
      const { rows, notices } = list({
        type: str(values.type),
        country: str(values.country),
        year: str(values.year),
        from: str(values.from),
        to: str(values.to),
        today: todayUtc(),
      });
      for (const notice of notices) {
        warn(notice);
      }

      console.log(JSON.stringify(rows, null, 2));
    },
  },
  {
    name: "download",
    summary: "Download bulk files into a store, or check what it holds",
    options: {
      type: { type: "string", default: "grant" },
      country: { type: "string", default: "US" },
      year: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      store: { type: "string", multiple: true },
      "store-dir": { type: "string" },
      "staging-dir": { type: "string" },
      check: { type: "boolean" },
      "find-revisions": { type: "boolean" },
      "stall-timeout": { type: "string" },
      ...LEDGER_OPTIONS,
      "no-ledger": { type: "boolean" },
      "allow-repeat": { type: "boolean" },
      "on-busy": { type: "string", default: "stop" },
      "wait-max": { type: "string", default: "30m" },
      quiet: { type: "boolean", short: "q" },
      verbose: { type: "boolean", short: "v" },
      timestamps: { type: "boolean" },
    },
    help: `Usage: patent-fetch download [options]

Download the files "patent-fetch list" prints for the same range into each store, one at a time,
then any newer revisions of them, in a store or in an ODP listing the run fetches. Files already held
are checked, not fetched. A held file with no record (such as one saved from the ODP website) is
checked against ODP's listing and adopted. A bad or changed file is flagged and left alone, never
downloaded again.

Prints one JSON line per file on stdout, ending with "at", the UTC time it resolved. Progress goes
to stderr, ending with a summary and the run time: on a terminal, one live line for the download in
flight; otherwise a line every 30 s. Exits 0 when every file is held, adopted, downloaded, or
copied, and 2 otherwise. USPTO_API_KEY is needed only for a file that needs the ODP listing (in
no store, or held with no record), and for --find-revisions; without it, such a file is skipped
(no-key).

Range:
  --type <type>               grant, application, or all for both (default: grant)
  --country <US>              Country; only US is supported (default: US)
  --year <YYYY>               One calendar year; use instead of --from/--to
  --from <date>               Range start: YYYY, YYYY-MM, or YYYY-MM-DD
                              (default: the first week of the type)
  --to <date>                 Range end, same formats (default: today, UTC)
  --find-revisions            Fetch the listing of every product in range, even when every file is
                              held, to find revisions newer than the built-in catalog

Store:
  --store <location>          Where files are kept: a directory path, a file: URL, or
                              s3://<bucket>[/<prefix>]. Repeat it for more stores, at most one
                              of each kind, in the order they're read; put disk first
                              (default: $PATENT_FETCH_STORES, comma-separated, else
                              $PATENT_FETCH_STORE_DIR). Files go to
                              <store>/<source>/<product>/<year>/<file>, lowercased
  --store-dir <path>          Shorthand for one --store <path>
  --staging-dir <path>        Where downloads land until checked (default:
                              $PATENT_FETCH_STAGING_DIR, else <disk store>/.staging); needed
                              when no store is on disk
  --check                     Report each file as held, adoptable, missing, bad, or skipped,
                              with no downloads and no writes; exits 0 only when all are held
  --stall-timeout <time>      Give up on a download that gets no data for this long, such as
                              90s or 2m, and stop the run; at most 24h (default: ${STALL_MS / 1000}s)

Ledger:
  --ledger-dir <path>         Ledger directory (default: $PATENT_FETCH_LEDGER_DIR); off when
                              neither is set
  --no-ledger                 Turn the ledger off, even when $PATENT_FETCH_LEDGER_DIR is set
  --source <name>             Data source whose rules apply (default: uspto)
  --key-label <label>         Name for the API key or account (default: default)
  --host <name>               This machine's host name (default: $PATENT_FETCH_HOST, else the
                              name saved by "ledger init")
  --allow-repeat              Try a file again after an earlier attempt that didn't succeed
  --on-busy <stop|wait>       When another run holds the lock (default: stop)
  --wait-max <time>           Longest wait with --on-busy wait, such as 90s, 30m, or 2h
                              (default: 30m)

Environment:
  --env <path>                Read variables from a .env file; the process environment wins

Output:
  -q, --quiet                 Print only warnings, errors, and the summary
  -v, --verbose               Also print each listing page, pacing wait, and lock poll
  --timestamps                Start each stderr line with the UTC time, such as
                              2026-11-17T21:48:40Z, except the live line
  -h, --help                  Show this help`,
    run: async ({ values, now }) => {
      // Read the file first, as the ledger commands do, so it fails before any other usage error.
      const env = await envFor(values);
      if (values.quiet === true && values.verbose === true) {
        throw new UsageError("--quiet: can't be used with --verbose");
      }

      const reporter = reporterFor({
        now,
        level: values.quiet === true ? "quiet" : values.verbose === true ? "verbose" : "default",
        timestamps: values.timestamps === true,
      });
      /** @type {import("../lib/actions/download.mjs").FileState[]} */
      const states = [];
      let started = false;
      try {
        const { complete } = await download({
          type: str(values.type),
          country: str(values.country),
          year: str(values.year),
          from: str(values.from),
          to: str(values.to),
          today: todayUtc(),
          stores: strs(values.store),
          storeDir: str(values["store-dir"]),
          stagingDir: str(values["staging-dir"]),
          source: str(values.source),
          check: values.check === true,
          findRevisions: values["find-revisions"] === true,
          stallTimeout: str(values["stall-timeout"]),
          ledgerDir: str(values["ledger-dir"]),
          noLedger: values["no-ledger"] === true,
          keyLabel: str(values["key-label"]),
          host: str(values.host),
          allowRepeat: values["allow-repeat"] === true,
          onBusy: str(values["on-busy"]),
          waitMax: str(values["wait-max"]),
          env,
          onResult: (result) => {
            states.push(result.state);
            reporter.result(result);
          },
          warn: reporter.warn,
          progress: reporter.progress,
        });
        started = true;

        return complete ? 0 : 2;
      } finally {
        // Clear the live line even when no summary prints, so an error message starts its own line.
        reporter.close();
        if (started || states.length > 0) {
          reporter.summary(summarize(states));
        }
      }
    },
  },
  {
    name: "index",
    summary: "Index which patent numbers each stored zip holds",
    options: {
      store: { type: "string", multiple: true },
      "store-dir": { type: "string" },
      "staging-dir": { type: "string" },
      check: { type: "boolean" },
      redo: { type: "boolean" },
      ...ENV_FILE_OPTION,
      timestamps: { type: "boolean" },
    },
    help: `Usage: patent-fetch index [options]

Bring each store's patent index, <store>/uspto/index.jsonl.gz, up to date with the grant and
application zips the store holds, for "patent-fetch find" to look numbers up in. Only zips the index
lacks are read, one at a time. With several stores, a zip is read from the first one that holds the
same bytes. It never contacts ODP and needs no USPTO_API_KEY.

Prints one JSON line per zip and store on stdout: indexed, copied (from another store's index),
failed, or unindexed (--check). Zips already indexed are only counted, in the summary on stderr. A
zip that can't be read is left out, and the next run tries it again. Progress is saved every 50
zips, so rerunning a stopped run picks up where it left off. Exits 0 when every zip is indexed, and
2 otherwise.

Options:
  --check                     Report each zip that isn't indexed as unindexed, reading no zip and
                              writing nothing
  --redo                      Also read again the zips an older or newer patent-splitter read, or
                              whose stored bytes changed. From a bucket, that can mean pulling every
                              zip, so run it where there's a disk store too

Store:
  --store <location>          Where files are kept: a directory path, a file: URL, or
                              s3://<bucket>[/<prefix>]. Repeat it for more stores, at most one
                              of each kind, in the order they're read; put disk first
                              (default: $PATENT_FETCH_STORES, comma-separated, else
                              $PATENT_FETCH_STORE_DIR)
  --store-dir <path>          Shorthand for one --store <path>
  --staging-dir <path>        Where a zip pulled from a bucket lands until it's read (default:
                              $PATENT_FETCH_STAGING_DIR, else <disk store>/.staging); needed
                              when no store is on disk, except with --check

Environment:
  --env <path>                Read variables from a .env file; the process environment wins

Output:
  --timestamps                Start each stderr line with the UTC time, such as
                              2026-11-17T21:48:40Z, except the live line
  -h, --help                  Show this help`,
    run: async ({ values, now }) => {
      const env = await envFor(values);
      const reporter = reporterFor({ now, timestamps: values.timestamps === true });
      try {
        const { complete } = await indexZips({
          stores: strs(values.store),
          storeDir: str(values["store-dir"]),
          stagingDir: str(values["staging-dir"]),
          check: values.check === true,
          redo: values.redo === true,
          today: todayUtc(),
          env,
          onResult: reporter.result,
          summary: reporter.summary,
          warn: reporter.warn,
          progress: reporter.progress,
        });

        return complete ? 0 : 2;
      } finally {
        // Clear the live line, so an error message starts its own.
        reporter.close();
      }
    },
  },
  {
    name: "find",
    summary: "Find which stored zips hold a patent number",
    options: {
      store: { type: "string", multiple: true },
      "store-dir": { type: "string" },
      ...ENV_FILE_OPTION,
    },
    positionals: [{ name: "<number>", multiple: true }],
    help: `Usage: patent-fetch find <number>... [options]

Look US patent numbers up in each store's index, which "patent-fetch index" builds, and print a JSON
array with one object per number: every zip that holds it, best copy first, and the stores that hold
the zip. It opens no zip, never contacts ODP, and needs no USPTO_API_KEY. Exits 0 when every number
is found, and 2 otherwise.

Numbers can be written the usual ways:
  Grants                      11,641,973 or "US 11641973 B2"
  Other grants                D0452599, "Re. 28,671", PP12345, H2000, T964006
  Application publications    2001/0011382, US20010011382A1, or US2001011382

A kind code is ignored, with a notice. An application serial number, such as 14/123,456, is refused.

Options:
  --store <location>          Where files are kept: a directory path, a file: URL, or
                              s3://<bucket>[/<prefix>]. Repeat it for more stores, at most one
                              of each kind (default: $PATENT_FETCH_STORES, comma-separated,
                              else $PATENT_FETCH_STORE_DIR)
  --store-dir <path>          Shorthand for one --store <path>
  --env <path>                Read variables from a .env file; the process environment wins
  -h, --help                  Show this help`,
    run: async ({ values, positionals, now }) => {
      const env = await envFor(values);
      const { progress, warn: notice } = reporterFor({ now });
      const { results, complete } = await find({
        numbers: positionals,
        stores: strs(values.store),
        storeDir: str(values["store-dir"]),
        env,
        warn: notice,
        progress,
      });
      console.log(JSON.stringify(results, null, 2));

      return complete ? 0 : 2;
    },
  },
  {
    name: "ledger",
    summary: "Create and inspect the optional download ledger",
    subcommands: LEDGER_COMMANDS,
    help: `Usage: patent-fetch ledger <command> [options]

The download ledger counts download attempts per file, so a file isn't requested past ODP's yearly
quota. It's off unless a directory is given with --ledger-dir or PATENT_FETCH_LEDGER_DIR.

Commands:
${LEDGER_COMMANDS.map(({ name, summary }) => `  ${name.padEnd(9)}${summary}`).join("\n")}

Run "patent-fetch ledger <command> --help" for a command's options.`,
  },
];

const USAGE = `Usage: patent-fetch <command> [options]

Commands:
${COMMANDS.map(({ name, summary }) => `  ${name.padEnd(10)}${summary}`).join("\n")}

Run "patent-fetch <command> --help" for a command's options, or "patent-fetch --version" for the
installed version.`;

/** @returns {Promise<string>} the version in this package's `package.json` */
const packageVersion = async () => {
  const pkg = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));

  return String(pkg.version);
};

/**
 * Check positional arguments against a command's declared ones.
 *
 * @param {{ command: string, declared?: Positional[], given: string[] }} opts `command` is the
 *   full command name for messages, such as `ledger status`
 * @throws {UsageError} starting with `command` when one is missing or extra
 */
export const checkPositionals = ({ command, declared = [], given }) => {
  const required = declared.filter((p) => !p.optional);
  const missing = required[given.length];
  const extra = declared.at(-1)?.multiple ? undefined : given[declared.length];

  if (missing) {
    throw new UsageError(`${command}: missing ${missing.name}`);
  }
  if (extra !== undefined) {
    throw new UsageError(`${command}: unexpected argument "${extra}"`);
  }
};

/**
 * @param {unknown} err
 * @returns {boolean}
 */
const isParseArgsError = (err) =>
  err instanceof TypeError && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS_");

/** @param {string} arg */
const isHelp = (arg) => arg === "--help" || arg === "-h";

/**
 * @param {{ argv: string[], now?: () => string }} opts `now` is the wall clock for stamps
 * @returns {Promise<number>} exit code
 */
const main = async ({ argv, now = nowUtc }) => {
  const [name, ...rest] = argv;
  if (name !== undefined && isHelp(name)) {
    console.log(USAGE);
    return 0;
  }
  if (name === "--version") {
    console.log(await packageVersion());
    return 0;
  }

  let command = COMMANDS.find((c) => c.name === name);
  if (!command) {
    console.error(name ? `patent-fetch: unknown command "${name}"\n\n${USAGE}` : USAGE);
    return 1;
  }

  let label = command.name;
  let args = rest;
  if (command.subcommands) {
    const [subName, ...subArgs] = rest;
    if (subName !== undefined && isHelp(subName)) {
      console.log(command.help);
      return 0;
    }

    const sub = command.subcommands.find((c) => c.name === subName);
    if (!sub) {
      const unknown = subName ? `patent-fetch: unknown command "${label} ${subName}"\n\n` : "";
      console.error(`${unknown}${command.help}`);
      return 1;
    }

    label = `${label} ${sub.name}`;
    command = sub;
    args = subArgs;
  }

  // Read from the raw args, so a parse error in a --timestamps run is stamped too.
  const stamp = command.options?.timestamps !== undefined && args.includes("--timestamps");
  try {
    const { values, positionals } = parseArgs({
      args,
      options: { ...command.options, help: { type: "boolean", short: "h" } },
      strict: true,
      allowPositionals: Boolean(command.positionals),
    });
    const { help, ...flags } = values;
    if (help) {
      console.log(command.help);
      return 0;
    }

    checkPositionals({ command: label, declared: command.positionals, given: positionals });

    return (await command.run?.({ values: flags, positionals, now })) ?? 0;
  } catch (err) {
    return printError({ err, at: stamp ? now() : undefined });
  }
};

/**
 * Print an error as one stderr line.
 *
 * @param {{ err: unknown, at?: string }} opts `at` is a timestamp to put in front, to the second
 * @returns {number} the exit code: 2 for a stop, else 1
 */
const printError = ({ err, at }) => {
  const stop = err instanceof StopError;
  const usage = err instanceof UsageError || isParseArgsError(err);
  const color = supportsColor(process.stderr);
  // parseArgs adds a hint about positionals after the first sentence; keep the sentence.
  const message = (err instanceof Error ? err.message : String(err)).replace(
    /\. To specify a positional argument.*$/s,
    "",
  );
  const line = formatLine({
    message: `${stop || usage ? "" : "unexpected error: "}${message.split("\n")[0]}`,
    format: "red",
    color,
  });
  console.error(`${at === undefined ? "" : formatStamp({ at, color })}${line}`);

  return stop ? 2 : 1;
};

// Run only as the script Node started. `argv[1]` is resolved because npm starts bins through a
// symlink; `import.meta.main` would do this, but needs Node 22.18.
if (process.argv[1] !== undefined && (await realpath(process.argv[1])) === import.meta.filename) {
  main({ argv: process.argv.slice(2) })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      // main prints its own errors; this catches only a failure while printing one.
      process.exitCode = printError({ err });
    });
}
