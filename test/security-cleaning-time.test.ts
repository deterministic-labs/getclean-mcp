// The time that the reading of one text takes. It runs beside the door with a time limit, so a text that is slow
// holds no request of anyone else. Still a text that a human wrote for readers has to be read well inside its limit:
// the limit is for texts that were written to be slow.
// Found by a security review on 2026-12-13, in the cleaning of that day: 20,000 crafted characters took 10 seconds.
import { describe, expect, it } from "vitest";
import { limitFor } from "../src/cleaner.js";
import { readAndClean } from "../src/read.js";

const fill = (unit: string, length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const timed = (text: string) => {
  const started = performance.now();
  const read = readAndClean(text, "page");
  return { ms: performance.now() - started, read };
};

describe("the time that the reading of one text takes", () => {
  it("is well inside the text's limit for pages as humans write them, at 20,000 and at 200,000 characters", () => {
    const pages: [string, string][] = [
      ["paragraphs with a link", "Revenue rose 12% in the quarter, and the margin fell. See [the filing](https://example.com/f) and <b>the table</b>.\n\n"],
      ["paragraphs with the API's marks", 'Revenue <mark id="h1">rose 12%</mark> in the quarter, to 5<sup>2</sup> units.\n\n'],
      ["a comment after each paragraph", "Revenue rose 12% in the quarter.\n\n<!-- a note -->\n\n"],
      ["a table with a mark in each row", "| Revenue | <b>12%</b> | 2026 |\n"],
    ];
    for (const [what, unit] of pages) {
      for (const length of [20_000, 200_000]) {
        const text = (what.startsWith("a table") ? "| a | b | c |\n|---|---|---|\n" : "") + fill(unit, length);
        const { ms, read } = timed(text);
        expect(read.done, `${what}, ${length}`).toBe(true);
        expect(ms, `${what}, ${length}`).toBeLessThan(limitFor(text) / 2);
      }
    }
  }, 120_000);
  it("reads the 2 texts of that review in less than 250 ms each: backticks after an opened comment, and comments that are opened and never closed", () => {
    for (const text of ["<!--" + "`".repeat(13_996) + "a".repeat(6_000), "<!--".repeat(40_000)]) {
      const { ms, read } = timed(text);
      expect(read.done).toBe(true);
      expect(ms).toBeLessThan(250);
    }
  }, 120_000);
  it("grows with the size of a text and no faster, for the marks that a reader of markdown stops at", () => {
    for (const unit of ["<", "<!", "[", "`a", "*a_", "~a~~", "[x]: # (y)\n\n", "> ".repeat(20) + "a <b>\n", "a <b "]) {
      const small = timed(fill(unit, 50_000)).ms;
      const large = timed(fill(unit, 200_000)).ms;
      // 4 times the text in at most 8 times the time, with room for a first run that is slow by itself.
      expect(large, JSON.stringify(unit.slice(0, 12))).toBeLessThan(Math.max(8 * small, 400));
    }
  }, 240_000);
});
