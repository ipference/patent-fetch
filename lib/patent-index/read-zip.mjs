// Reads one zip's patent numbers with patent-splitter, which is loaded only when a zip is read.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { watched } from "../stall.mjs";
import { toRuns } from "./runs.mjs";

/** @returns {Promise<string>} the installed `patent-splitter`'s version */
export const splitterVersion = async () => {
  const path = fileURLToPath(import.meta.resolve("patent-splitter/package.json"));

  return String(JSON.parse(await readFile(path, "utf8")).version);
};

/**
 * Read every document in a local zip. A sequence listing isn't counted: its patent has the same
 * number and is a document of its own.
 *
 * @param {{ path: string, signal?: AbortSignal, stallMs?: number }} opts
 * @returns {Promise<{ docs: number, runs: import("./runs.mjs").Runs }>}
 * @throws {Error} the splitter's, for a damaged zip or a document whose number it can't read
 * @throws {import("../stall.mjs").StallError} when `stallMs` passes with no document read
 */
export const readZip = ({ path, signal, stallMs }) =>
  watched({
    signal,
    stallMs,
    what: "reading the zip",
    work: async ({ signal: ends, touch }) => {
      const { fileSource, split } = await import("patent-splitter");
      /** @type {string[]} */
      const numbers = [];
      for await (const { number, part } of split({ source: await fileSource(path) })) {
        ends?.throwIfAborted();
        touch();
        if (part === "patent") {
          numbers.push(number);
        }
      }

      return { docs: numbers.length, runs: toRuns(numbers) };
    },
  });
