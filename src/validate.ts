// What the server checks itself before a call: that each argument is one of the tool's, and that none that is required is missing.
// Every other rule of a value is the API's, and its own problem comes back as the result.
// And the one form of a call's arguments, from which both the request and the key of a repeated call are made.
import { own, type Json, type JsonObject, type Schema } from "./types.js";

export interface Violation {
  kind: "unknown_field" | "required" | "not_allowed";
  place: "body";
  pointer: string;
  field: string;
  message: string;
  allowed_values?: string[];
}

/** The API's own type and title for a field that is not valid, as its contract writes them. */
export const INVALID_FIELD = { type: "https://api.getclean.ai/problems/invalid-field", title: "A field is invalid" } as const;

export function invalidField(violations: Violation[]): JsonObject {
  return {
    ...INVALID_FIELD,
    detail: violations[0]!.message,
    who_must_act: "caller",
    retryable: false,
    violations: violations as unknown as Json,
  };
}

export function checkArguments(args: Json, schema: Schema, texts: { unknown_argument: string; required_argument: string }): Violation[] {
  const found: Violation[] = [];
  // A member inside an item is named by its own name, and the item stands in the pointer, as the API's contract has it.
  const walk = (value: Json, at: Schema, pointer: string): void => {
    if (at["type"] === "array" && Array.isArray(value) && at["items"]) {
      value.forEach((entry, index) => walk(entry, at["items"] as Schema, `${pointer}/${index}`));
      return;
    }
    const properties = at["properties"] as Record<string, Schema> | undefined;
    if (at["type"] !== "object" || !properties || !value || typeof value !== "object" || Array.isArray(value)) return;
    const allowed = Object.keys(properties);
    for (const name of Object.keys(value)) {
      const described = own(properties, name);
      const filled = own(value, name);
      if (described === undefined) {
        found.push({ kind: "unknown_field", place: "body", pointer: `${pointer}/${name}`, field: name, message: texts.unknown_argument, allowed_values: allowed });
      } else if (filled !== null && filled !== undefined) walk(filled, described, `${pointer}/${name}`);
    }
    for (const name of (at["required"] as string[] | undefined) ?? []) {
      const filled = own(value, name);
      if (filled === undefined || filled === null) {
        found.push({ kind: "required", place: "body", pointer: `${pointer}/${name}`, field: name, message: texts.required_argument });
      }
    }
  };
  walk(args, schema, "");
  return found;
}

/**
 * A call's arguments in one form: the members of each object that the schema describes in the order of their names,
 * and a member that is null left out, as the API reads a null. So the same call has the same form however its
 * members were ordered. An object that the schema leaves open, such as a JSON Schema of the caller, stays as it is:
 * the order of its members can have a meaning.
 */
export function inOneForm(value: Json, schema: Schema | undefined): Json {
  if (schema?.["type"] === "array" && Array.isArray(value) && schema["items"]) {
    return value.map(entry => inOneForm(entry, schema["items"] as Schema));
  }
  const properties = schema?.["properties"] as Record<string, Schema> | undefined;
  if (schema?.["type"] !== "object" || !properties || !value || typeof value !== "object" || Array.isArray(value)) return value;
  const members = Object.keys(value)
    .sort()
    .filter(name => own(value, name) !== null && own(value, name) !== undefined)
    .map(name => [name, inOneForm(own(value, name)!, own(properties, name))] as [string, Json]);
  return Object.fromEntries(members);
}
