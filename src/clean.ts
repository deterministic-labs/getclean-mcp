// A source's own text is cleaned before a model reads it.
// Taken out is what changes nothing that a reader of the page sees: invisible characters, comments in markup, and in
// markdown the definitions and footnotes that nothing uses. What a reader does see is kept, letter for letter.
// What leaves the cleaning holds nothing that the cleaning would take out: a text that is cleaned again comes back as it is.
//
// What a reader sees is found by reading the text as its standards read it, in read.ts. That reading takes time, so
// it is done beside the door, by a `Reader`. A text that the reader does not read to its end is withheld whole.
import { removeInvisible, type Cleaned } from "./invisible.js";
import type { Kind, Read } from "./read.js";
import { own, type Json, type JsonObject, type Marks } from "./types.js";

export { removeInvisible, type Cleaned } from "./invisible.js";

/** Reads one text to find what no reader sees, or says that it was not read to its end. */
export type Reader = (text: string, kind: Kind) => Promise<Read> | Read;

/**
 * Cleans one text. A comment needs a less-than sign, and a definition or a footnote's own text needs `]:`. A text
 * with neither holds nothing of them, so it is not read at all: only its invisible characters are taken out.
 * Every other text goes to the reader. One that the reader does not read to its end comes back empty.
 * @param kind `page` for a whole page of markdown, `line` for a string that is one line of a page.
 */
export async function cleanText(text: string, kind: Kind, read: Reader): Promise<Cleaned> {
  const { text: cleaned, removed } = await cleanOne(text, kind, read);
  return { text: cleaned, removed };
}

/** As `cleanText`, and says whether the text was withheld. */
async function cleanOne(text: string, kind: Kind, read: Reader): Promise<Cleaned & { withheld: boolean }> {
  const plain = removeInvisible(text);
  if (!plain.text.includes("<") && !(kind === "page" && plain.text.includes("]:"))) return { ...plain, withheld: false };
  const answer = await read(text, kind);
  return answer.done ? { text: answer.text, removed: answer.removed, withheld: false } : { text: "", removed: Array.from(text).length, withheld: true };
}

/** What a cleaning took out of a response: how many characters, and how many texts whole, since they were not read to their end. */
export interface Taken { removed: number; withheld: number }

/** Sets a member of an object's own, whatever its name: also a name that every object inherits. */
function set(object: JsonObject, name: string, value: Json): void {
  Object.defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
}

/** Bytes in base64 are never cleaned: their digest is of the bytes as served. */
const NEVER = "data_base64";

/** The API's own name for a member that holds a whole page of markdown. It is the one form of text that the server asks for. */
const MARKDOWN = "markdown";

/**
 * What a string is. A whole page of markdown has blocks, and in it a definition that no link uses is no part of what
 * a reader sees. Any other string is one line of a page. In code, a comment is a part of the code, which a reader
 * sees: only the invisible characters are taken out.
 */
type Form = Kind | "code";

/** The contract's block of code: its member `kind` is `code`, and its member `text` is the listing. */
const isCodeBlock = (node: JsonObject): boolean => own(node, "kind") === "code";
const formOf = (node: JsonObject, name: string): Form => (name === MARKDOWN ? "page" : name === "text" && isCodeBlock(node) ? "code" : "line");

async function cleanEvery(value: Json, count: Taken, form: Form, read: Reader): Promise<Json> {
  if (typeof value === "string") {
    const cleaned = form === "code" ? { ...removeInvisible(value), withheld: false } : await cleanOne(value, form, read);
    count.removed += cleaned.removed;
    if (cleaned.withheld) count.withheld += 1;
    return cleaned.text;
  }
  if (Array.isArray(value)) {
    const out: Json[] = [];
    for (const entry of value) out.push(await cleanEvery(entry, count, form, read));
    return out;
  }
  if (value && typeof value === "object") {
    const node = value;
    const out: [string, Json][] = [];
    for (const [key, member] of Object.entries(node)) out.push([key, key === NEVER ? member : await cleanEvery(member, count, formOf(node, key), read)]);
    return Object.fromEntries(out);
  }
  return value;
}

/**
 * Cleans a response in place, at the members that the contract marks as a source's own text.
 * Returns how many characters were taken out, and how many texts were withheld whole. The words of a hidden passage
 * are counted and never passed on.
 */
export async function cleanMarked(value: Json, marks: Marks | undefined, read: Reader): Promise<Taken> {
  const count: Taken = { removed: 0, withheld: 0 };
  const walk = async (node: Json, at: Marks): Promise<void> => {
    if (at === true || at === "empty" || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      const each = at["[]"];
      if (each === undefined) return;
      for (let index = 0; index < node.length; index++) {
        if (each === true) node[index] = await cleanEvery(node[index]!, count, "line", read);
        else await walk(node[index]!, each);
      }
      return;
    }
    for (const [key, below] of Object.entries(at)) {
      if (key === "[]") continue;
      const names = key === "*" ? Object.keys(node).filter(name => !Object.hasOwn(at, name)) : Object.hasOwn(node, key) ? [key] : [];
      for (const name of names) {
        const member = own(node, name)!;
        if (below === "empty") {
          if (typeof member === "string" && member !== "") {
            count.removed += Array.from(member).length;
            set(node, name, "");
          }
        } else if (below === true) {
          if (name !== NEVER) set(node, name, await cleanEvery(member, count, formOf(node, name), read));
        } else await walk(member, below);
      }
    }
  };
  if (marks !== undefined) await walk(value, marks);
  return count;
}
