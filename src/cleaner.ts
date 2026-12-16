// The door's side of the reading. A text is read in a worker beside the door, one text at a time, each with a time
// limit. A text that is not read to its end within its limit ends the worker, and the next text gets a new one.
import { Worker } from "node:worker_threads";
import type { Kind, Read } from "./read.js";

/** Reads one text, or says that it was not read to its end. It never rejects. */
export type Reader = (text: string, kind: Kind) => Promise<Read>;

export interface Cleaner {
  read: Reader;
  /** Ends the worker. A text that still waits is answered as not read. */
  close(): Promise<void>;
}

/**
 * How long one text may take, in milliseconds: 2 seconds, and 40 more for each 1,000 characters.
 * The limit is there for a text that was written to be slow, and it must never take the text of a page that a human
 * wrote for readers. So it is set from the slowest machine that the reading was measured on, a shared one of 2
 * processors: there a page of 331,000 characters with 4,000 numbered citations and their definitions took 2.8 seconds
 * and one of 200,000 with a comment after each paragraph 1.6, which is up to 9 ms for each 1,000 characters, and a
 * text from which something is taken out is read a second time. The limit leaves twice that. A text that was
 * written to be slow takes many times as long: lists inside lists, 50 deep, take 4.8 seconds for 200,000 characters
 * on a fast machine and 116 for 1,000,000.
 */
export const limitFor = (text: string): number => 2_000 + 40 * Math.ceil(text.length / 1000);

/**
 * The most memory that the reading of one text can take, in megabytes. Past it the worker ends, and the text is not
 * read. Measured: a text of 200,000 characters is read within 96 MB. One of 1,000,000 characters with a comment in
 * each paragraph needs more than 192 MB and is read within 384 MB. A table of 50,000 rows with a comment in each is not.
 */
export const MEMORY_MB = 384;

/** How long a worker may take to start, in milliseconds. One that does not start reads nothing. */
const START_MS = 15_000;

interface Job { id: number; text: string; kind: Kind; done: (read: Read) => void }

/** Where the worker's code lies: beside this file, as TypeScript where the server runs from its source. */
const fromSource = import.meta.url.endsWith(".ts");
const WORKER = new URL(fromSource ? "./read-worker.ts" : "./read-worker.js", import.meta.url);

export interface CleanerSettings {
  /** How long one text may take, in milliseconds. */
  limit?: (text: string) => number;
  /** The most memory that the reading of one text can take, in megabytes. */
  memoryMb?: number;
}

export function createCleaner(settings: CleanerSettings = {}): Cleaner {
  const limit = settings.limit ?? limitFor;
  const memoryMb = settings.memoryMb ?? MEMORY_MB;
  let worker: Worker | undefined;
  /** Whether the worker has loaded its readers and can take a text. */
  let ready = false;
  let current: Job | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let next = 0;
  const waiting: Job[] = [];

  /** Ends the work on the current text with an answer, and goes on with the next one. */
  const finish = (read: Read): void => {
    const job = current;
    if (!job) return;
    current = undefined;
    clearTimeout(timer);
    job.done(read);
    start();
  };
  /** Ends the worker, whatever it does. The text in work was not read to its end. */
  const drop = (): void => {
    const old = worker;
    worker = undefined;
    ready = false;
    clearTimeout(timer);
    if (old) {
      old.removeAllListeners();
      void old.terminate();
    }
    finish({ done: false });
  };
  /** Gives the worker the text in work, and starts that text's time. */
  const give = (): void => {
    if (!current || !worker) return;
    clearTimeout(timer);
    timer = setTimeout(drop, limit(current.text));
    worker.postMessage({ id: current.id, text: current.text, kind: current.kind });
  };
  const spawn = (): Worker => {
    const made = new Worker(WORKER, { resourceLimits: { maxOldGenerationSizeMb: memoryMb }, ...(fromSource ? { execArgv: ["--import", "tsx"] } : {}) });
    made.on("message", (answer: { ready: true } | { id: number; read: Read }) => {
      if (worker !== made) return;
      if ("ready" in answer) {
        ready = true;
        give();
      } else if (current && answer.id === current.id) finish(answer.read);
    });
    // A worker that fails or ends by itself has read nothing to its end.
    made.on("error", () => {
      if (worker === made) drop();
    });
    made.on("exit", () => {
      if (worker === made) drop();
    });
    // The worker alone keeps no process alive.
    made.unref();
    return made;
  };
  function start(): void {
    if (current || closed) return;
    const job = waiting.shift();
    if (!job) return;
    current = job;
    if (worker && ready) return give();
    // A new worker loads its readers first. It gets the text when it says that it can read.
    worker ??= spawn();
    clearTimeout(timer);
    timer = setTimeout(drop, START_MS);
  }

  return {
    read: (text, kind) =>
      new Promise<Read>(done => {
        if (closed) return done({ done: false });
        waiting.push({ id: next++, text, kind, done });
        start();
      }),
    async close() {
      closed = true;
      for (const job of waiting.splice(0)) job.done({ done: false });
      const old = worker;
      worker = undefined;
      ready = false;
      clearTimeout(timer);
      if (current) {
        const job = current;
        current = undefined;
        job.done({ done: false });
      }
      if (old) {
        old.removeAllListeners();
        await old.terminate();
      }
    },
  };
}
