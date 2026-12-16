// The reading of a source's text beside the door: in a worker of its own, one text at a time, each with a time limit.
// A text that takes too long, that needs too much memory or that makes the reading fail is not read to its end, and
// the text after it is read as if nothing had happened.
import { describe, expect, it } from "vitest";
import { cleanMarked } from "../src/clean.js";
import { createCleaner, limitFor, MEMORY_MB } from "../src/cleaner.js";
import { readAndClean } from "../src/read.js";
import { shapeResponse } from "../src/result.js";
import { toolMap } from "../src/server.js";
import type { Json, Marks } from "../src/types.js";

const fill = (unit: string, length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const WITH_A_COMMENT = "Revenue rose <!-- words that no reader sees --> 12%.";
/** Lists inside lists, 50 deep. The reader takes seconds for it: its time grows faster than the text. */
const SLOW = fill("- ".repeat(50) + "a <b>\n", 200_000);
/** Block quotes inside each other, deeper than a text for readers has them. The reading refuses it. */
const TOO_DEEP = "> ".repeat(150) + "a <!-- x -->";

describe("the reader beside the door", () => {
  it("reads a text as the reading in place does, and its start does not count against the first text's time", async () => {
    const cleaner = createCleaner({ limit: () => 250 });
    try {
      expect(await cleaner.read(WITH_A_COMMENT, "page")).toEqual(readAndClean(WITH_A_COMMENT, "page"));
      expect(await cleaner.read(WITH_A_COMMENT, "page")).toEqual({ done: true, text: "Revenue rose  12%.", removed: 34 });
      expect(await cleaner.read("[//]: # (a title that a reader sees)", "line")).toEqual({ done: true, text: "[//]: # (a title that a reader sees)", removed: 0 });
    } finally {
      await cleaner.close();
    }
  }, 60_000);

  it("ends the reading of a text that passes its time, and reads the next text", async () => {
    const cleaner = createCleaner({ limit: text => (text === SLOW ? 300 : 5_000) });
    try {
      const started = performance.now();
      expect(await cleaner.read(SLOW, "page")).toEqual({ done: false });
      const took = performance.now() - started;
      expect(took).toBeGreaterThanOrEqual(290);
      expect(took).toBeLessThan(2_500);
      expect(await cleaner.read(WITH_A_COMMENT, "page")).toEqual({ done: true, text: "Revenue rose  12%.", removed: 34 });
    } finally {
      await cleaner.close();
    }
  }, 60_000);

  it("gives a text that the reading fails on as not read, and one that needs more memory than it has", async () => {
    const cleaner = createCleaner({ memoryMb: 24, limit: () => 20_000 });
    try {
      expect(await cleaner.read(TOO_DEEP, "page")).toEqual({ done: false });
      expect(await cleaner.read(WITH_A_COMMENT, "page")).toMatchObject({ done: true, removed: 34 });
      expect(await cleaner.read(fill("Revenue rose 12% in the quarter. See [the filing](https://example.com/f).\n\n<!-- n -->\n\n", 600_000), "page")).toEqual({ done: false });
      expect(await cleaner.read(WITH_A_COMMENT, "page")).toMatchObject({ done: true, removed: 34 });
    } finally {
      await cleaner.close();
    }
  }, 120_000);

  it("reads texts that come at once one after another, each with its own time, in the order in which they came", async () => {
    const cleaner = createCleaner({ limit: text => (text === SLOW ? 300 : 5_000) });
    try {
      const order: string[] = [];
      const all = await Promise.all(
        [SLOW, WITH_A_COMMENT, "[x]: /unused\n", SLOW, "a <?hidden?> b"].map((text, index) =>
          cleaner.read(text, "page").then(read => {
            order.push(String(index));
            return read;
          }),
        ),
      );
      expect(all.map(read => (read.done ? read.text : null))).toEqual([null, "Revenue rose  12%.", "\n", null, "a  b"]);
      expect(order.join("")).toBe("01234");
    } finally {
      await cleaner.close();
    }
  }, 60_000);

  it("answers the texts that still wait as not read when it is closed, and each text after that", async () => {
    const cleaner = createCleaner({ limit: () => 30_000 });
    const waiting = [cleaner.read(SLOW, "page"), cleaner.read(WITH_A_COMMENT, "page")];
    await cleaner.close();
    expect(await Promise.all(waiting)).toEqual([{ done: false }, { done: false }]);
    expect(await cleaner.read(WITH_A_COMMENT, "page")).toEqual({ done: false });
  }, 60_000);

  it("gives a text 2 seconds and 40 milliseconds more for each 1,000 characters, and has 384 MB for one text", () => {
    expect([limitFor(""), limitFor("a".repeat(1_000)), limitFor("a".repeat(20_000)), limitFor("a".repeat(1_000_000))]).toEqual([2_000, 2_040, 2_800, 42_000]);
    expect(MEMORY_MB).toBe(384);
  });
});

describe("a result with a text that is not read to its end", () => {
  it("has that text empty and says so in the notice, and the thread that serves requests stays free meanwhile", async () => {
    const cleaner = createCleaner({ limit: text => (text === SLOW ? 1_000 : 5_000) });
    // A clock on the serving thread: if the reading held that thread, its ticks would stop for as long.
    let longest = 0;
    let last = performance.now();
    const clock = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 20);
    try {
      const response = { markdown: SLOW, title: "A title <!-- hidden -->", notices: [] as object[] };
      const marks = { markdown: true, title: true } as unknown as Marks;
      const { removed } = await cleanMarked(response as unknown as Json, marks, cleaner.read);
      expect(response.markdown).toBe("");
      expect(response.title).toBe("A title ");
      expect(removed).toBe(SLOW.length + 15);
      expect(longest).toBeLessThan(400);
      const tool = toolMap.tools.find(one => one.name === "get_stored_contents")!;
      const shaped = JSON.parse((await shapeResponse(tool, { id: "cnt_1", outcome: { kind: "delivered" }, notices: [], markdown: TOO_DEEP }, { [tool.operation]: { markdown: true } as unknown as Marks }, toolMap, cleaner.read)).text) as { markdown: string; notices: { code: string; message: string }[] };
      expect(shaped.markdown).toBe("");
      // The notice says the heavier news: that a text was withheld, and why.
      expect(shaped.notices).toEqual([{ code: "characters_removed", message: toolMap.server_texts.text_withheld }]);
      expect(toolMap.server_texts.text_withheld).toBe("A text of this response was withheld whole. The server could not read it to its end, so it could not tell which of its words a reader sees. `get_section` reads a source in smaller parts.");
      const plain = JSON.parse((await shapeResponse(tool, { id: "cnt_1", outcome: { kind: "delivered" }, notices: [], markdown: WITH_A_COMMENT }, { [tool.operation]: { markdown: true } as unknown as Marks }, toolMap, cleaner.read)).text) as { markdown: string; notices: { code: string; message: string }[] };
      expect([plain.markdown, plain.notices]).toEqual(["Revenue rose  12%.", [{ code: "characters_removed", message: toolMap.server_texts.characters_removed }]]);
    } finally {
      clearInterval(clock);
      await cleaner.close();
    }
  }, 60_000);
});
