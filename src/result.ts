// How a response of the API becomes a result that a model reads: one text of JSON, with the API's own names.
import { cleanMarked, type Reader } from "./clean.js";
import { renameOperations } from "./names.js";
import type { Json, JsonObject, Marks, Tool, ToolMap } from "./types.js";

export interface Shaped {
  text: string;
  isError: boolean;
  requestId?: string;
}

const NOT_DELIVERED = new Set(["failed", "refused", "needs_person"]);

const isObject = (value: Json | undefined): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const below = (marks: Marks | undefined, ...path: string[]): Marks | undefined => {
  let at = marks;
  for (const name of path) at = at === undefined || at === true || at === "empty" ? undefined : at[name];
  return at;
};

/** The named members of a value, in the order in which the API sent them. */
function pick(value: JsonObject, names: string[]): JsonObject {
  const out: JsonObject = {};
  for (const [name, member] of Object.entries(value)) if (names.includes(name)) out[name] = member;
  return out;
}

/** The members of contents that research needs in each result. `get_stored_contents` returns every member. */
export function shortForm(contents: JsonObject, map: ToolMap): JsonObject {
  const out = pick(contents, map.short_form.contents);
  if (isObject(out["source"])) out["source"] = pick(out["source"], map.short_form.source);
  return out;
}

async function clean(target: JsonObject, marks: Marks | undefined, map: ToolMap, read: Reader): Promise<void> {
  const taken = await cleanMarked(target, marks, read);
  if (taken.removed > 0 && Array.isArray(target["notices"])) {
    // A text that was withheld whole is the heavier news, so the notice says that.
    target["notices"].push({ code: "characters_removed", message: taken.withheld > 0 ? map.server_texts.text_withheld : map.server_texts.characters_removed });
  }
}

function notDelivered(holder: Json | undefined): boolean {
  return isObject(holder) && isObject(holder["outcome"]) && NOT_DELIVERED.has(String(holder["outcome"]["kind"]));
}

/** A result is marked as an error when the call that made a thing did not get it. A later read of that thing is a plain result. */
function isError(tool: Tool, response: JsonObject): boolean {
  switch (tool.operation) {
    case "search":
      return notDelivered(response);
    case "fetch_contents_batch": {
      const counts = isObject(response["counts"]) ? response["counts"] : {};
      return Number(counts["delivered"] ?? 0) + Number(counts["partial"] ?? 0) === 0;
    }
    case "upload_contents":
      return isObject(response["contents"]) ? notDelivered(response["contents"]) : failedWithNothing(response["job"]);
    case "get_job":
      return failedWithNothing(response);
    default:
      return false;
  }
}

function failedWithNothing(job: Json | undefined): boolean {
  return isObject(job) && job["state"] === "failed" && job["contents_id"] === undefined;
}

export async function shapeResponse(tool: Tool, body: Json, marksByOperation: Record<string, Marks>, map: ToolMap, read: Reader): Promise<Shaped> {
  const response = structuredClone(body);
  if (!isObject(response)) return { text: JSON.stringify(response), isError: false };
  const marks = marksByOperation[tool.operation];
  if (tool.result === "batch_short" && Array.isArray(response["results"])) {
    const each = below(marks, "results", "[]", "contents");
    for (const entry of response["results"]) {
      if (!isObject(entry) || !isObject(entry["contents"])) continue;
      // The short form first: what is not passed on is not cleaned, and no notice speaks of it.
      entry["contents"] = shortForm(entry["contents"], map);
      await clean(entry["contents"], each, map, read);
    }
  } else if (tool.result === "upload_short" && isObject(response["contents"])) {
    response["contents"] = shortForm(response["contents"], map);
    await clean(response["contents"], below(marks, "contents"), map, read);
  } else {
    await clean(response, marks, map, read);
  }
  renameOperations(response, marks, map.operation_names);
  const requestId = typeof response["request_id"] === "string" ? response["request_id"] : undefined;
  return { text: JSON.stringify(response), isError: isError(tool, response), requestId };
}

/** A problem is a result marked as an error, as the problem in JSON. */
export function shapeProblem(problem: JsonObject, map: ToolMap): Shaped {
  const body = structuredClone(problem);
  delete body["status"];
  renameOperations(body, undefined, map.operation_names);
  const requestId = typeof body["request_id"] === "string" ? body["request_id"] : undefined;
  return { text: JSON.stringify(body), isError: true, requestId };
}
