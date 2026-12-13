// A text that the API writes can name one of its operations. A model here knows the tools, not the operations.
// So each operation's name becomes this server's name for it, in the API's own texts and nowhere else.
import { own, type Json, type Marks } from "./types.js";

export function renamer(operationNames: Record<string, string | null>): (text: string) => string {
  const pairs = Object.entries(operationNames).filter((pair): pair is [string, string] => pair[1] !== null && pair[1] !== pair[0]);
  // A name with an underscore is a name wherever it stands. A plain word such as "search" is a name only in code marks.
  const anywhere = pairs.filter(([operation]) => operation.includes("_")).sort((a, b) => b[0].length - a[0].length);
  const marked = pairs.filter(([operation]) => !operation.includes("_"));
  const pattern = anywhere.length > 0 ? new RegExp(`(?<![A-Za-z0-9_])(${anywhere.map(([operation]) => operation).join("|")})(?![A-Za-z0-9_])`, "g") : undefined;
  const lookup = new Map(pairs);
  return text => {
    let out = pattern ? text.replace(pattern, found => lookup.get(found) ?? found) : text;
    for (const [operation, tool] of marked) out = out.replaceAll(`\`${operation}\``, `\`${tool}\``);
    return out;
  };
}

/** The members in which the API speaks in its own words: a message, a detail, and the operation of a change. */
const OWN_TEXT = new Set(["message", "detail"]);

/** Renames operations in the API's own texts of a response, in place. A source's own text is never touched. */
export function renameOperations(value: Json, marks: Marks | undefined, operationNames: Record<string, string | null>): void {
  const rename = renamer(operationNames);
  const walk = (node: Json, at: Marks | undefined, key: string | undefined, parent: string | undefined): Json => {
    if (at === true || at === "empty") return node;
    if (typeof node === "string") {
      if (key !== undefined && OWN_TEXT.has(key)) return rename(node);
      if (key === "operation" && parent === "change") return own(operationNames, node) ?? node;
      return node;
    }
    if (Array.isArray(node)) {
      const each = own(at, "[]");
      for (let index = 0; index < node.length; index++) node[index] = walk(node[index]!, each, key, parent);
      return node;
    }
    if (node && typeof node === "object") {
      for (const name of Object.keys(node)) {
        const below = walk(own(node, name)!, own(at, name) ?? own(at, "*"), name, key);
        Object.defineProperty(node, name, { value: below, writable: true, enumerable: true, configurable: true });
      }
    }
    return node;
  };
  walk(value, marks, undefined, undefined);
}
