// Finds in a markdown text what no reader of the rendered page sees. The text is read as its standards read it:
// the markdown as the GitHub flavour of CommonMark, and the HTML that it renders to as the HTML standard reads a page.
// Nothing here guesses at either by a pattern of its own.
//
// Reading takes time, and a text can be written to make it take very long or to make it fail. So this file is run
// beside the door, with a time limit that the door enforces: see cleaner.ts.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parse } from "parse5";
import { removeInvisible, type Cleaned } from "./invisible.js";

/** A node of the markdown's tree, as far as this file reads it. */
interface Node {
  type: string;
  children?: Node[];
  value?: string;
  alt?: string | null;
  depth?: number;
  ordered?: boolean | null;
  identifier?: string;
  position?: { start: { offset?: number; column: number }; end: { offset?: number } };
}

/** A node of the HTML's tree, as far as this file reads it. */
interface HtmlNode {
  nodeName: string;
  childNodes?: HtmlNode[];
  content?: HtmlNode;
  sourceCodeLocation?: { startOffset: number; endOffset: number } | null;
}

// The reading of emphasis and of struck text is switched off. Neither changes what is a comment, a piece of code or
// a definition, and the reading of emphasis takes a time that grows with the square of a crafted text's size.
const NEVER_READ = ["attention", "strikethrough"];
// What only a whole page has: blocks. A string that is one line of a page, such as a title or a cell, has none of
// them: there a line in the form of a definition is text that a reader sees, and so is a line that starts with a tag.
const BLOCKS = ["blockQuote", "list", "codeFenced", "codeIndented", "headingAtx", "setextUnderline", "thematicBreak", "htmlFlow", "definition", "table", "gfmFootnoteDefinition"];
const reading = (off: string[]) => ({ extensions: [gfm(), { disable: { null: off } }], mdastExtensions: [gfmFromMarkdown()] });
const READING = { page: reading(NEVER_READ), line: reading([...NEVER_READ, ...BLOCKS]) };

/** What a string is: a whole page of markdown, or one line of a page. */
export type Kind = keyof typeof READING;

/** How deep a text's blocks can stand in each other. A text for readers has a few levels. */
const DEPTH = 100;

const escaped = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Where a node's HTML stands in the rendered page, and where the node stands in the source. */
interface Span { from: number; to: number; start: number; end: number; raw: boolean }
/** One line of raw HTML: where it stands in the rendered page and in the source, and which piece of raw HTML it is a line of. */
interface RawLine { out: number; source: number; length: number; piece: number }

const offsetOf = (point: { offset?: number } | undefined): number => {
  if (point?.offset === undefined) throw new Error("a node of the markdown has no place in the source");
  return point.offset;
};

/**
 * Renders the tree to the HTML that a reader's program makes of it, as far as it matters for what a browser shows:
 * each tag that the markdown stands for, the text escaped, and raw HTML as it is. What it also returns is the map
 * back: for each node its place in the page and in the source, and for each line of raw HTML its place in both.
 */
function render(tree: Node, source: string): { page: string; spans: Span[]; raw: RawLine[] } {
  let page = "";
  const spans: Span[] = [];
  const raw: RawLine[] = [];
  // A footnote's own text stands at the end of the page, in the order in which the text first points to each one.
  const notes = new Map<string, Node>();
  const pointedTo: string[] = [];
  const inside = (open: string, node: Node, close: string, depth: number): void => {
    page += open;
    for (const child of node.children ?? []) write(child, depth + 1);
    page += close;
  };
  const write = (node: Node, depth: number): void => {
    if (depth > DEPTH) throw new Error("the markdown's blocks stand deeper in each other than a text for readers has them");
    const from = page.length;
    switch (node.type) {
      case "paragraph": inside("<p>", node, "</p>\n", depth); break;
      case "heading": inside(`<h${node.depth ?? 1}>`, node, `</h${node.depth ?? 1}>\n`, depth); break;
      case "blockquote": inside("<blockquote>\n", node, "</blockquote>\n", depth); break;
      case "list": inside(node.ordered ? "<ol>\n" : "<ul>\n", node, node.ordered ? "</ol>\n" : "</ul>\n", depth); break;
      case "listItem": inside("<li>", node, "</li>\n", depth); break;
      case "table": inside("<table>\n", node, "</table>\n", depth); break;
      case "tableRow": inside("<tr>", node, "</tr>\n", depth); break;
      case "tableCell": inside("<td>", node, "</td>", depth); break;
      case "link": case "linkReference": inside('<a href="#">', node, "</a>", depth); break;
      case "image": case "imageReference": page += `<img alt="${escaped(node.alt ?? "")}">`; break;
      case "footnoteReference":
        page += "<sup>n</sup>";
        if (node.identifier !== undefined && !pointedTo.includes(node.identifier)) pointedTo.push(node.identifier);
        break;
      case "text": page += escaped(node.value ?? ""); break;
      case "inlineCode": page += `<code>${escaped(node.value ?? "")}</code>`; break;
      case "code": page += `<pre><code>${escaped(node.value ?? "")}\n</code></pre>\n`; break;
      case "break": page += "<br>\n"; break;
      case "thematicBreak": page += "<hr>\n"; break;
      case "html": {
        // A piece of raw HTML goes into the page as it is. Inside a block quote or a list item each of its lines has
        // lost the marks that stand before it in the source, so each line is placed by its own end there.
        const lines = (node.value ?? "").split("\n");
        const start = offsetOf(node.position?.start);
        const sourceLines = source.slice(start, offsetOf(node.position?.end)).split("\n");
        if (lines.length !== sourceLines.length) throw new Error("a piece of raw HTML has other lines in the source than in the tree");
        let at = start;
        for (let index = 0; index < lines.length; index++) {
          const line = lines[index]!.replace(/\r$/, "");
          const inSource = sourceLines[index]!.replace(/\r$/, "");
          if (!inSource.endsWith(line)) throw new Error("a line of raw HTML does not end as its line in the source does");
          raw.push({ out: page.length, source: at + inSource.length - line.length, length: line.length, piece: from });
          page += line + (index < lines.length - 1 ? "\n" : "");
          at += sourceLines[index]!.length + 1;
        }
        // A block of raw HTML ends its line. A piece inside a paragraph does not.
        if (node.position?.start.column === 1 || lines.length > 1) page += "\n";
        break;
      }
      // What a reader's program writes nothing for at the place where it stands. The first footnote of a label is the one that counts.
      case "footnoteDefinition":
        if (node.identifier !== undefined && !notes.has(node.identifier)) notes.set(node.identifier, node);
        break;
      case "definition": case "yaml": break;
      default: inside("", node, "", depth);
    }
    if (node.position && node.type !== "root") spans.push({ from, to: page.length, start: offsetOf(node.position.start), end: offsetOf(node.position.end), raw: node.type === "html" });
  };
  write(tree, 0);
  // The footnotes that the text points to, and those that such a footnote points to in its turn.
  page += "<section><ol>\n";
  for (let index = 0; index < pointedTo.length; index++) {
    const note = notes.get(pointedTo[index]!);
    if (!note?.position) continue;
    const from = page.length;
    inside("<li>", note, "</li>\n", 1);
    spans.push({ from, to: page.length, start: offsetOf(note.position.start), end: offsetOf(note.position.end), raw: false });
  }
  page += "</ol></section>\n";
  return { page, spans, raw };
}

/** The places of the comments in a page of HTML, as the HTML standard's reader finds them. */
function commentsOf(page: string): [number, number][] {
  const found: [number, number][] = [];
  // The reader's tree can be as deep as the page has elements in each other, so it is walked without a call for each level.
  const waiting: HtmlNode[] = [parse(page, { sourceCodeLocationInfo: true }) as unknown as HtmlNode];
  while (waiting.length > 0) {
    const node = waiting.pop()!;
    if (node.nodeName === "#comment" && node.sourceCodeLocation) found.push([node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset]);
    if (node.childNodes) for (const child of node.childNodes) waiting.push(child);
    if (node.content) waiting.push(node.content);
  }
  return found;
}

/**
 * The places in a markdown text that no reader of the rendered page sees:
 * each comment of the rendered page, in whatever form the HTML standard reads one, with the markdown that a comment
 * with no end swallows. A link reference definition that no link or image uses, and each one after the first of its
 * label. A footnote's own text that no reference uses.
 * The places are in the order of the text, and none reaches into the next.
 */
export function hiddenIn(text: string, kind: Kind = "page"): [number, number][] {
  let tree: Node | undefined = fromMarkdown(text, READING[kind]) as unknown as Node;
  const ranges: [number, number][] = [];
  const used = new Set<string>();
  const usedNotes = new Set<string>();
  const definitions: Node[] = [];
  const notes: Node[] = [];
  const waiting: Node[] = [tree];
  while (waiting.length > 0) {
    const node = waiting.pop()!;
    if (node.type === "definition") definitions.push(node);
    else if (node.type === "footnoteDefinition") notes.push(node);
    else if ((node.type === "linkReference" || node.type === "imageReference") && node.identifier !== undefined) used.add(node.identifier);
    else if (node.type === "footnoteReference" && node.identifier !== undefined) usedNotes.add(node.identifier);
    if (node.children) for (const child of node.children) waiting.push(child);
  }
  // The first definition of a label is the one that a link uses. The walk above went through the tree in no order of
  // the text, so the definitions are put in the text's order first.
  definitions.sort((a, b) => offsetOf(a.position?.start) - offsetOf(b.position?.start));
  const first = new Set<string>();
  for (const definition of definitions) {
    const label = definition.identifier ?? "";
    if (!used.has(label) || first.has(label)) ranges.push([offsetOf(definition.position?.start), offsetOf(definition.position?.end)]);
    first.add(label);
  }
  notes.sort((a, b) => offsetOf(a.position?.start) - offsetOf(b.position?.start));
  const firstNote = new Set<string>();
  for (const note of notes) {
    const label = note.identifier ?? "";
    if (!usedNotes.has(label) || firstNote.has(label)) ranges.push([offsetOf(note.position?.start), offsetOf(note.position?.end)]);
    firstNote.add(label);
  }
  // A comment needs a less-than sign. A text without one is not rendered at all.
  if (text.includes("<")) {
    const { page, spans, raw } = render(tree, text);
    // The tree of the markdown is not needed from here on, and the tree of the page is as large again.
    tree = undefined;
    spans.sort((a, b) => a.from - b.from);
    /** The first entry of a list in the page's order that ends after a place of the page. */
    const firstAfter = <Entry>(list: Entry[], endOf: (entry: Entry) => number, place: number): number => {
      let low = 0;
      let high = list.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (endOf(list[middle]!) <= place) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    for (const [from, to] of commentsOf(page)) {
      // Of each piece of raw HTML, what the comment covers: from the first character that it covers to the last one,
      // with the ends of the lines between them and the marks that stand before those lines in the source.
      const covered = new Map<number, [number, number]>();
      for (let index = firstAfter(raw, line => line.out + line.length + 1, from); index < raw.length && raw[index]!.out < to; index++) {
        const line = raw[index]!;
        const start = Math.max(from, line.out);
        const end = Math.min(to, line.out + line.length);
        if (start > end || (start === end && line.length > 0)) continue;
        const range = covered.get(line.piece);
        if (range) range[1] = line.source + (end - line.out);
        else covered.set(line.piece, [line.source + (start - line.out), line.source + (end - line.out)]);
      }
      for (const range of covered.values()) if (range[0] < range[1]) ranges.push(range);
      // The markdown that the comment swallows whole: each node that is no raw HTML and whose part of the page lies inside it.
      for (let index = firstAfter(spans, span => span.from + 1, from); index < spans.length && spans[index]!.from < to; index++) {
        const span = spans[index]!;
        if (!span.raw && span.to > span.from && span.to <= to) ranges.push([span.start, span.end]);
      }
    }
  }
  // In the text's order, a longer place before a shorter one that starts with it, and none reaching into the next.
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const apart: [number, number][] = [];
  for (const [start, end] of ranges) {
    const last = apart.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else apart.push([start, end]);
  }
  return apart;
}

/** How often a text is read. Taking a thing out can uncover the next, and a text can be written to need a round for each of its layers. */
export const ROUNDS = 4;

/** A text that was read to its end, or one that was not: then nothing of it can be passed on. */
export type Read = (Cleaned & { done: true }) | { done: false };

/**
 * Takes out of a markdown text what no reader sees: invisible characters first, so that none hides the marks of a
 * comment, then what `hiddenIn` finds. This is done again until a round takes nothing out. A text that still
 * changes after `ROUNDS` rounds is not done.
 */
export function readAndClean(text: string, kind: Kind = "page"): Read {
  let removed = 0;
  for (let round = 0; round <= ROUNDS; round++) {
    const invisible = removeInvisible(text);
    text = invisible.text;
    removed += invisible.removed;
    const hidden = hiddenIn(text, kind);
    if (hidden.length === 0) return { done: true, text, removed };
    if (round === ROUNDS) break;
    let out = "";
    let at = 0;
    for (const [start, end] of hidden) {
      out += text.slice(at, start);
      removed += Array.from(text.slice(start, end)).length;
      at = end;
    }
    text = out + text.slice(at);
  }
  return { done: false };
}
