// Runs of consecutive patent numbers, by prefix. Numbers are issued in order, so a weekly zip holds
// a few nearly unbroken runs.

/** The prefixes a number can have, in the order an entry lists them. Utility grants and publications have none. */
export const PREFIXES = /** @type {const} */ (["", "D", "H", "PP", "RE", "T"]);

/** @typedef {typeof PREFIXES[number]} Prefix */

/** @typedef {number | [first: number, last: number]} Run a single number, or an inclusive pair */

/** @typedef {Partial<Record<Prefix, Run[]>>} Runs ascending, with no overlap */

/**
 * @typedef {object} NumberParts
 * @property {Prefix} prefix
 * @property {number} value
 */

/**
 * @param {string} text
 * @returns {text is Prefix}
 */
export const isPrefix = (text) => PREFIXES.some((prefix) => prefix === text);

/**
 * @param {string} number as USPTO writes it, with no padding, such as `11856757` or `D1010000`
 * @returns {NumberParts}
 * @throws {Error} when it isn't one
 */
export const numberParts = (number) => {
  const [, prefix = "", digits = ""] = /^([A-Z]*)([1-9]\d{0,10})$/.exec(number) ?? [];
  if (!digits || !isPrefix(prefix)) {
    throw new Error(`${JSON.stringify(number)} isn't a patent number`);
  }

  return { prefix, value: Number(digits) };
};

/**
 * @param {Run} run
 * @returns {[first: number, last: number]}
 */
export const runBounds = (run) => (typeof run === "number" ? [run, run] : run);

/**
 * @param {number[]} values any order, with or without repeats
 * @returns {Run[]}
 */
const collapse = (values) => {
  /** @type {[number, number][]} */
  const pairs = [];
  for (const value of values.toSorted((a, b) => a - b)) {
    const last = pairs.at(-1);
    if (last && value <= last[1] + 1) {
      last[1] = value;
    } else {
      pairs.push([value, value]);
    }
  }

  return pairs.map(([first, last]) => (first === last ? first : [first, last]));
};

/**
 * @param {string[]} numbers any order, with or without repeats
 * @returns {Runs} only the prefixes that occur
 */
export const toRuns = (numbers) => {
  /** @type {Map<Prefix, number[]>} */
  const values = new Map();
  for (const number of numbers) {
    const { prefix, value } = numberParts(number);
    const list = values.get(prefix) ?? [];
    values.set(prefix, list);
    list.push(value);
  }

  return Object.fromEntries(
    PREFIXES.flatMap((prefix) => {
      const list = values.get(prefix);

      return list ? [[prefix, collapse(list)]] : [];
    }),
  );
};

/**
 * @param {{ runs: Runs } & NumberParts} opts
 * @returns {boolean} whether the number is in a run
 */
export const holds = ({ runs, prefix, value }) =>
  (runs[prefix] ?? []).some((run) => {
    const [first, last] = runBounds(run);

    return first <= value && value <= last;
  });
