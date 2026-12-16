// A reader for tests of what the cleaning takes out: it reads in place, with no worker and no time limit.
import type { Reader } from "../src/clean.js";
import { readAndClean } from "../src/read.js";

export const inPlace: Reader = (text, kind) => readAndClean(text, kind);
