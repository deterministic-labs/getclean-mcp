// A source's own text is cleaned before a model reads it.
// Taken out is what changes nothing that a reader of the page sees: invisible characters, and comments in markup.
// What a reader does see is kept, letter for letter.
// What leaves the cleaning holds nothing that the cleaning would take out: a text that is cleaned again comes back as it is.
import { own, type Json, type JsonObject, type Marks } from "./types.js";

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const LINE_FEED = 0x0a;

/** Joiners shape letters in several scripts and build emoji. A reader sees their effect. */
const isJoiner = (point: number) => point === 0x200c || point === 0x200d;
/** Controls of direction order what a reader sees. */
const isDirection = (point: number) =>
  point === 0x061c || point === 0x200e || point === 0x200f || (point >= 0x202a && point <= 0x202e) || (point >= 0x2066 && point <= 0x2069);
/** A variation selector picks the form of the letter before it. Unicode lists them, the Mongolian ones among them. */
const VARIATION = /^\p{Variation_Selector}$/u;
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
 * The start of a line is as the start of the text: no letter stands before what comes first on it. So a text keeps
 * the same characters when a line before one of its lines is taken out.
 */
export function removeInvisible(text: string): Cleaned {
  if (!IGNORABLE.test(text)) return { text, removed: 0 };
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
      last = point === LINE_FEED ? "none" : "visible";
    } else if (isDirection(point)) {
      out += character;
      last = "invisible";
    } else if (isJoiner(point) && (last === "visible" || last === "variation")) {
      out += character;
      last = "invisible";
    } else if (VARIATION.test(character) && last === "visible") {
      out += character;
      last = "variation";
    } else {
      removed += 1;
    }
  }
  return { text: out, removed };
}

const OPENING = "<!--";
const CLOSING = "-->";
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** An empty line. It ends a paragraph. */
const EMPTY_LINE = /\n[ \t\r]*\n/g;

/** A line that can open or close a fenced block of code. */
interface FenceLine { start: number; end: number; marker: string; bare: boolean }

function fenceLines(text: string): FenceLine[] {
  const found: FenceLine[] = [];
  if (!text.includes("```") && !text.includes("~~~")) return found;
  for (let start = 0; start < text.length; ) {
    const feed = text.indexOf("\n", start);
    const end = feed === -1 ? text.length : feed;
    const head = text.charCodeAt(start);
    if (head === 32 || head === 96 || head === 126) {
      const line = text.slice(start, end);
      const marker = FENCE.exec(line)?.[1];
      if (marker) found.push({ start, end, marker, bare: line.trim() === marker });
    }
    start = end + 1;
  }
  return found;
}

/** Each run of backticks, with the next run of its length. */
function backtickRuns(text: string): { start: number; length: number; closer: number }[] {
  const runs: { start: number; length: number; closer: number }[] = [];
  for (let at = text.indexOf("`"); at !== -1; ) {
    let after = at + 1;
    while (text.charCodeAt(after) === 96) after++;
    runs.push({ start: at, length: after - at, closer: -1 });
    at = text.indexOf("`", after);
  }
  const lastOfLength = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index]!;
    run.closer = lastOfLength.get(run.length) ?? -1;
    lastOfLength.set(run.length, index);
  }
  return runs;
}

/**
 * Takes comments out of a text. A comment is `<!--` and all up to the next `-->`.
 * With `code`, a comment whose opening stands inside code is text that a reader sees, and it stays: inside a fenced
 * block, and inside a span of code, which is a run of backticks and all up to the next run of the same length in the
 * same paragraph. What opens first counts: a comment that opens before a fence takes the fence with it.
 * Where a comment is taken out, what stood before it and what stands after it come together, and the opening of a
 * comment can come to stand there. It is found in the same reading, so a comment that was built around another one
 * goes with it.
 * A comment that has no end is left as it is: to cut from its start to the end of the text could take away words that a reader sees.
 * The text is read once from its start to its end, whatever it holds, so the time grows with its length and no faster.
 */
function stripComments(text: string, code: boolean, count: { removed: number }): string {
  const fences = code ? fenceLines(text) : [];
  const runs = code ? backtickRuns(text) : [];
  const paragraphEnds = code ? [...text.matchAll(EMPTY_LINE)].map(found => found.index) : [];
  const pieces: string[] = [];
  /** Starts of an opening that wait for their next character. Each one stands right before the next, and the last one is read on. */
  const waiting: string[] = [];
  let at = 0;
  let less = text.indexOf(OPENING[0]!);
  let run = 0;
  let fence = 0;
  let paragraph = 0;
  while (at < text.length) {
    if (waiting.length > 0) {
      const start = waiting[waiting.length - 1]!;
      const character = text[at]!;
      if (character === OPENING[start.length]) {
        if (start.length + 1 < OPENING.length) {
          waiting[waiting.length - 1] = start + character;
          at += 1;
          continue;
        }
        const close = text.indexOf(CLOSING, at + 1);
        // No comment from here on has an end.
        if (close === -1) break;
        count.removed += OPENING.length + Array.from(text.slice(at + 1, close + CLOSING.length)).length;
        at = close + CLOSING.length;
        waiting.pop();
        continue;
      }
      if (character === OPENING[0]) {
        waiting.push(character);
        at += 1;
        continue;
      }
      // What follows is no part of an opening, so none of the starts can become one.
      pieces.push(waiting.join(""));
      waiting.length = 0;
    }
    while (run < runs.length && runs[run]!.start < at) run++;
    while (fence < fences.length && fences[fence]!.start < at) fence++;
    if (less !== -1 && less < at) less = text.indexOf(OPENING[0]!, at);
    const span = runs[run];
    const block = fences[fence];
    const first = Math.min(less === -1 ? Infinity : less, span?.start ?? Infinity, block?.start ?? Infinity);
    if (first === Infinity) break;
    if (block?.start === first) {
      // A fenced block runs to the end of the line that closes it, or to the end of the text.
      let closing = fence + 1;
      while (closing < fences.length && !(fences[closing]!.bare && fences[closing]!.marker[0] === block.marker[0] && fences[closing]!.marker.length >= block.marker.length)) closing++;
      const until = closing < fences.length ? fences[closing]!.end : text.length;
      pieces.push(text.slice(at, until));
      at = until;
    } else if (span?.start === first) {
      while (paragraph < paragraphEnds.length && paragraphEnds[paragraph]! < span.start) paragraph++;
      const paragraphEnd = Math.min(paragraphEnds[paragraph] ?? Infinity, block?.start ?? Infinity);
      const closer = span.closer === -1 ? undefined : runs[span.closer];
      const until = closer !== undefined && closer.start < paragraphEnd ? closer.start + closer.length : span.start + span.length;
      pieces.push(text.slice(at, until));
      at = until;
    } else {
      pieces.push(text.slice(at, less));
      waiting.push(OPENING[0]!);
      at = less + 1;
    }
  }
  return pieces.join("") + waiting.join("") + text.slice(at);
}

/**
 * A line that is a link reference definition by itself: `[label]: destination`, with a title or without. No reader sees it.
 * The carriage return of a line that ends in a carriage return and a line feed belongs to the line's end.
 * A definition that runs over more than one line is not read as one: its lines stay.
 */
const DEFINITION = /^ {0,3}\[([^\[\]]{1,999})\]:[ \t]*(?:<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*\r?$/;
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
 * In markdown, a link reference definition that no link uses is a comment too, such as `[//]: # (words)`.
 * It is taken out where it is a definition and not a line of a paragraph: at the start of the text, after an empty
 * line, or right after another definition. A line inside a fenced block is code and stays.
 * A link uses a definition if the definition's label stands in square brackets in a line that is no definition.
 * So a definition does not count as its own use, or as the use of another one.
 */
function removeUnusedDefinitions(text: string, count: { removed: number }): string {
  const lines = text.split("\n");
  /** The label of each line that is a definition. */
  const labels: (string | undefined)[] = [];
  let fence: string | undefined;
  let opens = true;
  let any = false;
  for (const line of lines) {
    const marker = FENCE.exec(line)?.[1];
    let found: string | undefined;
    if (fence !== undefined) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      opens = false;
    } else if (marker) {
      fence = marker;
      opens = false;
    } else {
      found = opens ? DEFINITION.exec(line)?.[1] : undefined;
      if (found === undefined) opens = line.trim() === "";
    }
    labels.push(found === undefined ? undefined : label(found));
    any ||= found !== undefined;
  }
  if (!any) return text;
  const used = bracketed(lines.filter((_, index) => labels[index] === undefined).join("\n"));
  const kept = lines.filter((line, index) => {
    const name = labels[index];
    if (name === undefined || used.has(name)) return true;
    count.removed += Array.from(line).length;
    return false;
  });
  // The line feed between 2 lines goes with a line that is taken out.
  count.removed += lines.length - 1 - Math.max(0, kept.length - 1);
  return kept.join("\n");
}

/** Comments, and in markdown the definitions that no link uses. With `code`, a comment in code stays. */
function takeComments(text: string, markdown: boolean, code: boolean): Cleaned {
  const count = { removed: 0 };
  let out = text.includes(OPENING) && text.includes(CLOSING) ? stripComments(text, code, count) : text;
  if (markdown && out.includes("]:")) out = removeUnusedDefinitions(out, count);
  return { text: out, removed: count.removed };
}

/**
 * Takes out comments in markup. A comment inside code is text that a reader sees, so it stays.
 * @param markdown whether the text is markdown. In another text, a line in the form of a definition is text that a reader sees.
 */
export function removeComments(text: string, markdown = false): Cleaned {
  return takeComments(text, markdown, true);
}

/**
 * How often comments are taken out of one text with its code kept as code.
 * Once is enough for a text unless it was written so that taking one comment out uncovers the next: an invisible
 * character inside an opening, or backticks that come to stand side by side and no longer hold a span of code together.
 * Such a text can be written to need as many rounds as it has layers. So after this many rounds the rule is the
 * plain one, which needs no further round: a comment is taken out wherever it stands, also in code.
 * Of 400,000 texts put together at random from whole comments, spans, fenced blocks and definitions, none needed more than 3.
 */
export const ROUNDS = 4;

/**
 * Cleans one text. First the invisible characters, so that none hides the marks of a comment. Then the comments, and
 * the invisible characters that came to stand where a comment was. This is done again until nothing more is taken out.
 * @param markdown whether the text is markdown, as the member named `markdown` of a response is.
 */
export function cleanText(text: string, markdown = false): Cleaned {
  const first = removeInvisible(text);
  let removed = first.removed;
  text = first.text;
  for (let round = 0; ; round++) {
    const comments = takeComments(text, markdown, true);
    if (comments.removed === 0) return { text, removed };
    if (round === ROUNDS) break;
    const invisible = removeInvisible(comments.text);
    removed += comments.removed + invisible.removed;
    text = invisible.text;
  }
  // The plain rule leaves no opening of a comment that has an end, whether in code or not. The invisible characters
  // that then stand where a comment was have no letter before them, so taking them out brings no marks together.
  // And taking out a whole line changes neither of the two.
  const count = { removed: 0 };
  const plain = removeInvisible(stripComments(text, false, count));
  const out = markdown && plain.text.includes("]:") ? removeUnusedDefinitions(plain.text, count) : plain.text;
  return { text: out, removed: removed + count.removed + plain.removed };
}

/** Sets a member of an object's own, whatever its name: also a name that every object inherits. */
function set(object: JsonObject, name: string, value: Json): void {
  Object.defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
}

/** Bytes in base64 are never cleaned: their digest is of the bytes as served. */
const NEVER = "data_base64";

/** The API's own name for a member that holds markdown. It is the one form of text that the server asks for. */
const MARKDOWN = "markdown";

/**
 * What a string is. In markdown, a definition that no link uses is a comment.
 * In code, a comment is a part of the code, which a reader sees: only the invisible characters are taken out.
 */
type Form = "text" | "markdown" | "code";

/** The contract's block of code: its member `kind` is `code`, and its member `text` is the listing. */
const isCodeBlock = (node: JsonObject): boolean => own(node, "kind") === "code";
const formOf = (node: JsonObject, name: string): Form => (name === MARKDOWN ? "markdown" : name === "text" && isCodeBlock(node) ? "code" : "text");

function cleanEvery(value: Json, count: { removed: number }, form: Form): Json {
  if (typeof value === "string") {
    const cleaned = form === "code" ? removeInvisible(value) : cleanText(value, form === "markdown");
    count.removed += cleaned.removed;
    return cleaned.text;
  }
  if (Array.isArray(value)) return value.map(entry => cleanEvery(entry, count, form));
  if (value && typeof value === "object") {
    const node = value;
    return Object.fromEntries(Object.entries(node).map(([key, member]) => [key, key === NEVER ? member : cleanEvery(member, count, formOf(node, key))]));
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
        if (each === true) node[index] = cleanEvery(node[index]!, count, "text");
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
        } else if (below === true) {
          if (name !== NEVER) set(node, name, cleanEvery(member, count, formOf(node, name)));
        }
        else walk(member, below);
      }
    }
  };
  if (marks !== undefined) walk(value, marks);
  return count.removed;
}
