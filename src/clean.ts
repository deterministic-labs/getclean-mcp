// A source's own text is cleaned before a model reads it.
// Taken out is what changes nothing that a reader of the page sees: invisible characters, and comments in markup.
// What a reader does see is kept, letter for letter.
import { own, type Json, type JsonObject, type Marks } from "./types.js";

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

/** Joiners shape letters in several scripts and build emoji. A reader sees their effect. */
const isJoiner = (point: number) => point === 0x200c || point === 0x200d;
/** Controls of direction order what a reader sees. */
const isDirection = (point: number) =>
  point === 0x061c || point === 0x200e || point === 0x200f || (point >= 0x202a && point <= 0x202e) || (point >= 0x2066 && point <= 0x2069);
/** A variation selector picks the form of the letter before it. */
const isVariation = (point: number) => (point >= 0xfe00 && point <= 0xfe0f) || (point >= 0xe0100 && point <= 0xe01ef);
const isTag = (point: number) => point >= 0xe0020 && point <= 0xe007e;
const BLACK_FLAG = 0x1f3f4;
const CANCEL_TAG = 0xe007f;
/** The flags of regions that Unicode lists. Only in them do tags make something that a reader sees. */
const LISTED_FLAG = /^\p{RGI_Emoji_Tag_Sequence}$/v;

export interface Cleaned { text: string; removed: number }

/**
 * Takes out each character that a reader cannot see and that changes nothing a reader sees.
 * What is kept of the invisible ones is kept only where it has its effect: a joiner or a variation selector right after
 * a letter that a reader sees, so that none can follow another without end and carry a hidden text.
 * Controls of direction are kept wherever they stand.
 */
export function removeInvisible(text: string): Cleaned {
  const points = Array.from(text);
  let out = "";
  let removed = 0;
  let last: "none" | "visible" | "variation" | "invisible" = "none";
  for (let index = 0; index < points.length; index++) {
    const character = points[index]!;
    const point = character.codePointAt(0)!;
    if (point === BLACK_FLAG) {
      // A flag of a region is a black flag, then tags, then a tag that ends them.
      let end = index + 1;
      while (end < points.length && isTag(points[end]!.codePointAt(0)!)) end++;
      const whole = points.slice(index, end + 1).join("");
      if (end < points.length && points[end]!.codePointAt(0) === CANCEL_TAG && LISTED_FLAG.test(whole)) {
        out += whole;
        index = end;
        last = "visible";
        continue;
      }
    }
    if (!IGNORABLE.test(character)) {
      out += character;
      last = "visible";
    } else if (isDirection(point)) {
      out += character;
      last = "invisible";
    } else if (isJoiner(point) && (last === "visible" || last === "variation")) {
      out += character;
      last = "invisible";
    } else if (isVariation(point) && last === "visible") {
      out += character;
      last = "variation";
    } else {
      removed += 1;
    }
  }
  return { text: out, removed };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BLANK_LINE = /\n[ \t]*\n/g;

/**
 * Takes comments out of a text that has no block of code in it. A span of code is kept, since a reader sees it:
 * a run of backticks, and all up to the next run of the same length in the same paragraph.
 * A comment that has no end is left as it is: to cut from its start to the end of the text could take away words that a reader sees.
 * The text is read once from its start to its end, whatever it holds, so the time grows with its length and no faster.
 */
function stripComments(part: string, count: { removed: number }): string {
  // Each run of backticks, with the next run of its length.
  const runs: { start: number; length: number; closer: number }[] = [];
  for (let at = part.indexOf("`"); at !== -1; ) {
    let after = at + 1;
    while (part.charCodeAt(after) === 96) after++;
    runs.push({ start: at, length: after - at, closer: -1 });
    at = part.indexOf("`", after);
  }
  const lastOfLength = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index]!;
    run.closer = lastOfLength.get(run.length) ?? -1;
    lastOfLength.set(run.length, index);
  }
  const paragraphEnds = [...part.matchAll(BLANK_LINE)].map(found => found.index);
  let paragraph = 0;
  let out = "";
  let index = 0;
  let run = 0;
  let comment = part.indexOf("<!--");
  while (index < part.length) {
    while (run < runs.length && runs[run]!.start < index) run++;
    if (comment !== -1 && comment < index) comment = part.indexOf("<!--", index);
    const code = runs[run];
    if (comment !== -1 && (!code || comment < code.start)) {
      const close = part.indexOf("-->", comment + 4);
      // No comment after this one has an end either.
      if (close === -1) comment = -1;
      else {
        out += part.slice(index, comment);
        count.removed += Array.from(part.slice(comment, close + 3)).length;
        index = close + 3;
      }
    } else if (code) {
      while (paragraph < paragraphEnds.length && paragraphEnds[paragraph]! < code.start) paragraph++;
      const closer = code.closer === -1 ? undefined : runs[code.closer];
      const within = closer !== undefined && (paragraph >= paragraphEnds.length || closer.start < paragraphEnds[paragraph]!);
      const until = within ? closer.start + closer.length : code.start + code.length;
      out += part.slice(index, until);
      index = until;
    } else break;
  }
  return out + part.slice(index);
}

/** A line that is a link reference definition by itself: `[label]: destination`, with a title or without. No reader sees it. */
const DEFINITION = /^ {0,3}\[([^\[\]]{1,999})\]:[ \t]*(?:<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/;
const label = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** How often each label stands in square brackets in a text. Read once from the start to the end. */
function bracketed(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  let open = text.indexOf("[");
  let close = text.indexOf("]");
  while (open !== -1 && close !== -1) {
    if (close < open) {
      close = text.indexOf("]", open + 1);
      continue;
    }
    const next = text.indexOf("[", open + 1);
    if (next !== -1 && next < close) {
      open = next;
      continue;
    }
    if (close - open - 1 <= 999) {
      const name = label(text.slice(open + 1, close));
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    open = next;
    close = text.indexOf("]", close + 1);
  }
  return counts;
}

/**
 * Takes out comments in markup. A comment inside code is text that a reader sees, so it stays.
 * In markdown, a link reference definition that no link uses is a comment too, such as `[//]: # (words)`:
 * it is taken out where it stands after an empty line, which is where it is a definition and not a line of a paragraph.
 * @param markdown whether the text is markdown. In another text, a line of that form is text that a reader sees.
 */
export function removeComments(text: string, markdown = false): Cleaned {
  const hasDefinitions = markdown && text.includes("]:");
  if (!text.includes("<!--") && !hasDefinitions) return { text, removed: 0 };
  const count = { removed: 0 };
  const lines = text.split("\n");
  // A definition is unused if its label stands in brackets nowhere but in definitions of that label.
  const unused = new Set<string>();
  if (hasDefinitions) {
    const defined = new Map<string, number>();
    for (const line of lines) {
      const found = DEFINITION.exec(line);
      if (found) defined.set(label(found[1]!), (defined.get(label(found[1]!)) ?? 0) + 1);
    }
    const stands = defined.size > 0 ? bracketed(text) : new Map<string, number>();
    for (const [name, times] of defined) if ((stands.get(name) ?? 0) <= times) unused.add(name);
  }
  const out: string[] = [];
  let outside: string[] = [];
  let fence: string | undefined;
  /** Whether a definition can stand on the next line: at the start, after an empty line, or after a definition that was taken out. */
  let opens = true;
  const flush = () => {
    if (outside.length > 0) out.push(stripComments(outside.join("\n"), count));
    outside = [];
  };
  for (const line of lines) {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      out.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      opens = false;
    } else if (marker) {
      flush();
      fence = marker;
      out.push(line);
      opens = false;
    } else {
      const found = opens && unused.size > 0 ? DEFINITION.exec(line) : null;
      if (found && unused.has(label(found[1]!))) {
        count.removed += Array.from(line).length;
        continue;
      }
      outside.push(line);
      opens = line.trim() === "";
    }
  }
  flush();
  return { text: out.join("\n"), removed: count.removed };
}

/** @param markdown whether the text is markdown, as the member named `markdown` of a response is. */
export function cleanText(text: string, markdown = false): Cleaned {
  const comments = removeComments(text, markdown);
  const invisible = removeInvisible(comments.text);
  return { text: invisible.text, removed: comments.removed + invisible.removed };
}

/** Sets a member of an object's own, whatever its name: also a name that every object inherits. */
function set(object: JsonObject, name: string, value: Json): void {
  Object.defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
}

/** Bytes in base64 are never cleaned: their digest is of the bytes as served. */
const NEVER = "data_base64";

/** The API's own name for a member that holds markdown. It is the one form of text that the server asks for. */
const MARKDOWN = "markdown";

function cleanEvery(value: Json, count: { removed: number }, markdown: boolean): Json {
  if (typeof value === "string") {
    const cleaned = cleanText(value, markdown);
    count.removed += cleaned.removed;
    return cleaned.text;
  }
  if (Array.isArray(value)) return value.map(entry => cleanEvery(entry, count, markdown));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, key === NEVER ? member : cleanEvery(member, count, key === MARKDOWN)]));
  }
  return value;
}

/**
 * Cleans a response in place, at the members that the contract marks as a source's own text.
 * Returns how many characters were taken out. The words of a hidden passage are counted and never passed on.
 */
export function cleanMarked(value: Json, marks: Marks | undefined): number {
  const count = { removed: 0 };
  const walk = (node: Json, at: Marks): void => {
    if (at === true || at === "empty" || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      const each = at["[]"];
      if (each === undefined) return;
      for (let index = 0; index < node.length; index++) {
        if (each === true) node[index] = cleanEvery(node[index]!, count, false);
        else walk(node[index]!, each);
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
        } else if (below === true) set(node, name, cleanEvery(member, count, name === MARKDOWN));
        else walk(member, below);
      }
    }
  };
  if (marks !== undefined) walk(value, marks);
  return count.removed;
}
