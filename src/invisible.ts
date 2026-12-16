// Invisible characters in a source's own text. Taken out is each one that changes nothing that a reader sees.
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
