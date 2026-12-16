// The reading of a text, beside the door. It runs as a worker of its own, so that a text which takes long, or which
// makes the reading fail, holds no request of anyone else. The door gives each text a time limit and ends this
// worker when a text passes it: see cleaner.ts.
import { parentPort } from "node:worker_threads";
import { readAndClean, type Kind, type Read } from "./read.js";

if (!parentPort) throw new Error("read-worker runs as a worker alone");
const port = parentPort;
port.on("message", (job: { id: number; text: string; kind: Kind }) => {
  let read: Read;
  try {
    read = readAndClean(job.text, job.kind);
  } catch {
    // Whatever the reading failed on, the text was not read to its end.
    read = { done: false };
  }
  port.postMessage({ id: job.id, read });
});
// The readers are loaded. A text's time is counted from here on.
port.postMessage({ ready: true });
