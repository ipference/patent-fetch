// Turns SIGINT and SIGTERM into a download run's stop stages: the first SIGINT lets downloads in
// flight finish and starts nothing new, a second SIGINT or any SIGTERM aborts them, and a signal
// after that ends the process at once.

import { StopError } from "./errors.mjs";

/**
 * Where signals come from, and how one is re-raised. Tests pass a fake.
 *
 * @typedef {object} SignalSource
 * @property {(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void) => void} on
 * @property {(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void) => void} off
 * @property {(signal: NodeJS.Signals) => void} raise
 */

/**
 * @typedef {object} Stop
 * @property {AbortSignal} stopping aborts on the first SIGINT, and with `abort`. Start no new
 *   file, and end listing calls and waits
 * @property {AbortSignal} abort aborts on a second SIGINT or any SIGTERM. Only downloads get it
 * @property {() => NodeJS.Signals | null} caught the signal that last moved the stage
 * @property {<T>(opts: { name: string, fn: () => Promise<T> }) => Promise<T>} track run one
 *   download, named in the messages while it's in flight
 * @property {(name: string) => void} stored note a download stored, so the stop message can
 *   name it when it finished after `stopping`
 * @property {() => string[]} finished downloads stored after `stopping`
 * @property {() => void} close remove the handlers
 */

const SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM"]);

/**
 * A SIGINT this soon after the last counted one is the same keypress. A Ctrl-C goes to the whole
 * foreground process group, and a wrapper in that group that also forwards it delivers one
 * keypress twice. `op run` does: one Ctrl-C reached its child as two SIGINTs 0.4 ms apart. Without
 * this, one press under `op run` would skip the graceful stage.
 */
export const COALESCE_MS = 1000;

/** @type {SignalSource} */
const processSignals = {
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
  raise: (signal) => process.kill(process.pid, signal),
};

/**
 * Install the stop handlers. Call `close` when the run ends.
 *
 * @param {{
 *   warn: (message: string) => void,
 *   source?: SignalSource,
 *   now?: () => number,
 * }} opts `source` and `now` (milliseconds) are for tests
 * @returns {Stop}
 */
export const stopController = ({
  warn,
  source = processSignals,
  now = () => performance.now(),
}) => {
  const stopping = new AbortController();
  const abort = new AbortController();
  /** @type {Set<string>} */
  const inFlight = new Set();
  /** @type {string[]} */
  const finished = [];
  /** @type {NodeJS.Signals | null} */
  let caught = null;
  /** @type {number | null} */
  let lastSigint = null;

  /** @param {NodeJS.Signals} signal */
  const onSignal = (signal) => {
    if (signal === "SIGINT") {
      const at = now();
      if (lastSigint !== null && at - lastSigint <= COALESCE_MS) {
        return;
      }

      lastSigint = at;
    }

    if (abort.signal.aborted) {
      close();
      source.raise(signal);
      return;
    }

    caught = signal;
    if (signal === "SIGINT" && !stopping.signal.aborted) {
      if (inFlight.size > 0) {
        warn(`finishing ${[...inFlight].join(", ")}, then stopping; Ctrl-C again aborts them`);
      }

      stopping.abort();
      return;
    }

    stopping.abort();
    abort.abort();
  };

  const close = () => {
    for (const signal of SIGNALS) {
      source.off(signal, onSignal);
    }
  };

  for (const signal of SIGNALS) {
    source.on(signal, onSignal);
  }

  return {
    stopping: stopping.signal,
    abort: abort.signal,
    caught: () => caught,
    track: async ({ name, fn }) => {
      inFlight.add(name);
      try {
        return await fn();
      } finally {
        inFlight.delete(name);
      }
    },
    stored: (name) => {
      if (stopping.signal.aborted) {
        finished.push(name);
      }
    },
    finished: () => [...finished],
    close,
  };
};

/**
 * How a run stopped, for its `StopError`.
 *
 * @param {{ stop: Stop, left: boolean, done?: string }} opts `left` when files in range were never
 *   started, and `done` is what to say when none were
 * @returns {string}
 */
export const stopMessage = ({ stop, left, done: none = "nothing left in range" }) => {
  const signal = stop.caught();
  if (stop.abort.aborted) {
    return `interrupted by ${signal}; stopped the run`;
  }

  const done = stop.finished();
  const after = done.length > 0 ? ` after finishing ${done.join(", ")}` : "";

  return `stopped by ${signal}${after}; ${left ? "run again to continue" : none}`;
};

/**
 * Run `fn` with the stop handlers installed. When `fn` completes, its result is returned, even
 * after a signal: a stop during the last file leaves nothing to do. When `fn` rejects with an
 * `AbortError` after a signal, the run ends with a `StopError` (exit 2) saying how it stopped. Any
 * other error, including `fn`'s own `StopError`, is thrown as it is.
 *
 * @template T
 * @param {{
 *   warn: (message: string) => void,
 *   source?: SignalSource,
 *   now?: () => number,
 *   fn: (stop: Stop) => Promise<T>,
 * }} opts
 * @returns {Promise<T>}
 */
export const withStop = async ({ warn, source, now, fn }) => {
  const stop = stopController({ warn, source, now });

  try {
    return await fn(stop);
  } catch (err) {
    if (stop.stopping.aborted && err instanceof Error && err.name === "AbortError") {
      throw new StopError(stopMessage({ stop, left: true }), { cause: err });
    }

    throw err;
  } finally {
    stop.close();
  }
};
