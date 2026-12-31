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

/** @typedef {{ size: number, read: (range: { start: number, end: number }) => Promise<Buffer> }} Source */

/**
 * Read every document in a local zip. A sequence listing isn't counted: its patent has the same
 * number and is a document of its own.
 *
 * @param {{
 *   path: string,
 *   signal?: AbortSignal,
 *   stallMs?: number,
 *   open?: (path: string) => Promise<Source>,
 * }} opts `open` is for tests
 * @returns {Promise<{ docs: number, runs: import("./runs.mjs").Runs }>}
 * @throws {Error} the splitter's, for a damaged zip or a document whose number it can't read
 * @throws {import("../stall.mjs").StallError} when `stallMs` passes with nothing read
 */
export const readZip = ({ path, signal, stallMs, open }) =>
  watched({
    signal,
    stallMs,
    what: "reading the zip",
    work: async ({ signal: ends, touch }) => {
      const { fileSource, split } = await import("patent-splitter");
      const file = await (open ?? fileSource)(path);
      // Each read counts as progress, not each document, since one document can take many reads.
      /** @type {Source} */
      const source = {
        size: file.size,
        read: async (range) => {
          ends?.throwIfAborted();
          const bytes = await file.read(range);
          touch();

          return bytes;
        },
      };
      /** @type {string[]} */
      const numbers = [];
      for await (const { number, part } of split({ source })) {
        ends?.throwIfAborted();
        touch();
        if (part === "patent") {
          numbers.push(number);
        }
      }

      return { docs: numbers.length, runs: toRuns(numbers) };
    },
  });
