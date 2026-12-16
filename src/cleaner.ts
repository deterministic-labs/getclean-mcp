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
 * How long one text may take, in milliseconds: half a second, and 8 more for each 1,000 characters. A plain text of
 * 1,000,000 characters is read in about a third of a second and its largest forms in 3.4 seconds, and a text from
 * which something was taken out is read once more. A text that was written to be slow takes many times that.
 */
export const limitFor = (text: string): number => 500 + 8 * Math.ceil(text.length / 1000);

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
