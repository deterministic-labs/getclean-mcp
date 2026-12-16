// Asks an installed copy of the package to read a source's text: its reader starts a worker from the installed files,
// and the worker loads the package's own dependencies. So this shows that the package, as a user's machine installs
// it, can clean a text at all.
//
// Run: pnpm exec tsx scripts/check-reader.ts <the folder of the installed package>
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const folder = process.argv[2];
if (folder === undefined) {
  console.error("Name the folder of the installed package, such as node_modules/getclean-mcp.");
  process.exit(2);
}
const timer = setTimeout(() => {
  console.error("FAIL the reader did not answer within 60 seconds");
  process.exit(1);
}, 60_000);

interface Read { done: boolean; text?: string; removed?: number }
const { createCleaner } = (await import(pathToFileURL(resolve(folder, "dist/cleaner.js")).href)) as { createCleaner: () => { read: (text: string, kind: "page" | "line") => Promise<Read>; close: () => Promise<void> } };
const cleaner = createCleaner();
const failures: string[] = [];
const check = (what: string, read: Read, text: string, removed: number): void => {
  const passed = read.done && read.text === text && read.removed === removed;
  console.log(`${passed ? "ok  " : "FAIL"} ${what}${passed ? "" : `: ${JSON.stringify(read)}`}`);
  if (!passed) failures.push(what);
};
check("a page of markdown loses a comment and a definition that nothing uses", await cleaner.read("Revenue rose <!-- words that no reader sees --> 12%.\n\n[//]: # (nor these)\n", "page"), "Revenue rose  12%.\n\n\n", 34 + 19);
check("a title keeps a line in the form of a definition and loses a comment", await cleaner.read("[1]: a title <?hidden?>", "line"), "[1]: a title ", 10);
await cleaner.close();
clearTimeout(timer);
process.exit(failures.length === 0 ? 0 : 1);
