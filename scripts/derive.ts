// Derives each tool's input schema from the API's contract and the tool map.
// Nothing of a schema is written by hand: a tool's arguments are fields of its operation,
// with the contract's types, in the portable subset that every model provider takes.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

import type { Json, Marks, Member, Schema, Tool, ToolDefinition, ToolMap } from "../src/types.js";

export type { Json, Schema };

export interface Field { name: string; where: "path" | "query" | "body" | "form"; required: boolean; schema: Schema }
export interface Operation { id: string; method: string; path: string; fields: Map<string, Field>; idempotencyKey: boolean }

export function loadContract(): Schema {
  return parse(readFileSync(resolve(root, "contract/openapi.yaml"), "utf8")) as Schema;
}
export function loadToolMap(): ToolMap {
  return JSON.parse(readFileSync(resolve(root, "src/tool-map.json"), "utf8")) as ToolMap;
}

/** Follows a reference of the contract. Members written beside a reference stay beside it. */
export function deref(contract: Schema, node: Json): Schema {
  let current = node as Schema;
  for (let depth = 0; depth < 20 && current && typeof current === "object" && typeof current["$ref"] === "string"; depth++) {
    const { $ref, ...beside } = current;
    let target: Json = contract;
    for (const part of ($ref as string).replace(/^#\//, "").split("/")) target = (target as Schema)[part] as Json;
    current = { ...(target as Schema), ...beside };
  }
  return current;
}

export function operations(contract: Schema): Map<string, Operation> {
  const found = new Map<string, Operation>();
  for (const [path, item] of Object.entries(contract["paths"] as Schema)) {
    const shared = ((item as Schema)["parameters"] as Json[] | undefined) ?? [];
    for (const [method, op] of Object.entries(item as Schema)) {
      if (!["get", "post", "delete", "put", "patch"].includes(method)) continue;
      const operation = op as Schema;
      const fields = new Map<string, Field>();
      let idempotencyKey = false;
      for (const raw of [...shared, ...((operation["parameters"] as Json[] | undefined) ?? [])]) {
        const parameter = deref(contract, raw);
        if (parameter["in"] === "header") { if (parameter["name"] === "Idempotency-Key") idempotencyKey = true; continue; }
        fields.set(parameter["name"] as string, {
          name: parameter["name"] as string, where: parameter["in"] as "path" | "query",
          required: parameter["required"] === true,
          // A parameter's own text stands beside its schema in the contract. The gates read both.
          schema: { ...deref(contract, parameter["schema"] as Json), description: (parameter["description"] as string | undefined) ?? "" },
        });
      }
      const content = ((operation["requestBody"] as Schema | undefined)?.["content"] as Schema | undefined) ?? {};
      for (const [mediaType, media] of Object.entries(content)) {
        const body = deref(contract, (media as Schema)["schema"] as Json);
        const required = (body["required"] as string[] | undefined) ?? [];
        for (const [name, schema] of Object.entries((body["properties"] as Schema | undefined) ?? {})) {
          fields.set(name, { name, where: mediaType === "multipart/form-data" ? "form" : "body", required: required.includes(name), schema: deref(contract, schema) });
        }
      }
      found.set(operation["operationId"] as string, { id: operation["operationId"] as string, method: method.toUpperCase(), path, fields, idempotencyKey });
    }
  }
  return found;
}

/** A contract schema in the portable subset: types, closed sets and nesting, and no other keyword. */
export function portable(contract: Schema, node: Json, members?: Member[]): Schema {
  const schema = deref(contract, node);
  const variants = (schema["oneOf"] ?? schema["anyOf"]) as Json[] | undefined;
  if (variants) {
    const types = new Set(variants.map(variant => portable(contract, variant)["type"] as string).filter(type => type !== "null"));
    if (types.size !== 1) throw new Error(`a field with variants of several types has no portable form: ${JSON.stringify(schema).slice(0, 120)}`);
    return { type: [...types][0] as string };
  }
  let type = schema["type"] as string | string[] | undefined;
  if (Array.isArray(type)) type = type.find(entry => entry !== "null");
  if (schema["const"] !== undefined && type === undefined) type = typeof schema["const"] === "number" ? "integer" : typeof schema["const"];
  if (Array.isArray(schema["enum"])) return { type: type ?? "string", enum: schema["enum"] as Json[] };
  if (type === "array") return { type: "array", items: portable(contract, schema["items"] as Json, members) };
  if (type === "object") {
    const properties = schema["properties"] as Schema | undefined;
    if (!properties) return { type: "object" };
    const chosen = members ?? Object.keys(properties).map(name => ({ name } as Member));
    const out: Schema = {};
    for (const member of chosen) {
      if (!(member.name in properties)) throw new Error(`the contract has no member ${member.name}`);
      const inner = portable(contract, properties[member.name] as Json);
      out[member.name] = member.text ? { ...inner, description: member.text } : inner;
    }
    const required = ((schema["required"] as string[] | undefined) ?? []).filter(name => chosen.some(member => member.name === name));
    for (const member of chosen) if (member.required && !required.includes(member.name)) required.push(member.name);
    return { type: "object", properties: out, required, additionalProperties: false };
  }
  if (type === undefined) throw new Error(`a field without a type has no portable form: ${JSON.stringify(schema).slice(0, 120)}`);
  return { type };
}

export function definition(contract: Schema, ops: Map<string, Operation>, tool: Tool): ToolDefinition {
  const operation = ops.get(tool.operation);
  if (!operation) throw new Error(`${tool.name}: the contract has no operation ${tool.operation}`);
  const properties: Schema = {};
  for (const argument of tool.arguments) {
    if (argument.own) { properties[argument.name] = { type: "string", description: argument.text }; continue; }
    const field = operation.fields.get(argument.name);
    if (!field) throw new Error(`${tool.name}: ${argument.name} is no field of ${tool.operation}`);
    properties[argument.name] = { ...portable(contract, field.schema, argument.members), description: argument.text };
  }
  return {
    name: tool.name, title: tool.title, description: tool.description,
    inputSchema: { type: "object", properties, required: tool.arguments.filter(argument => argument.required).map(argument => argument.name), additionalProperties: false },
    annotations: { title: tool.title, readOnlyHint: tool.hints.readOnly, destructiveHint: tool.hints.destructive, idempotentHint: tool.hints.idempotent, openWorldHint: tool.hints.openWorld },
  };
}

export function marks(contract: Schema, node: Json, path: string[] = []): Marks | undefined {
  if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
  const reference = typeof node["$ref"] === "string" ? (node["$ref"] as string).split("/").pop()! : undefined;
  if (reference && path.includes(reference)) return undefined;
  const schema = deref(contract, node);
  const below = reference ? [...path, reference] : path;
  if (schema["x-third-party"] === true) return true;
  const out: { [member: string]: Marks } = {};
  for (const [name, member] of Object.entries((schema["properties"] as Schema | undefined) ?? {})) {
    const found = reference === "HiddenText" && name === "text" ? "empty" : marks(contract, member, below);
    if (found !== undefined) out[name] = found;
  }
  if (schema["additionalProperties"] && typeof schema["additionalProperties"] === "object") {
    const found = marks(contract, schema["additionalProperties"] as Json, below);
    if (found !== undefined) out["*"] = found;
  }
  if (schema["items"]) {
    const found = marks(contract, schema["items"] as Json, below);
    if (found !== undefined) out["[]"] = found;
  }
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    for (const variant of (schema[key] as Json[] | undefined) ?? []) {
      const found = marks(contract, variant, below);
      if (found === true || found === "empty") return found;
      if (found) Object.assign(out, found);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The marks of each operation's response, and of a problem. */
export function responseMarks(contract: Schema): Record<string, Marks> {
  const out: Record<string, Marks> = {};
  for (const item of Object.values(contract["paths"] as Schema)) {
    for (const [method, op] of Object.entries(item as Schema)) {
      if (!["get", "post", "delete", "put", "patch"].includes(method)) continue;
      const operation = op as Schema;
      const merged: { [member: string]: Marks } = {};
      for (const [status, response] of Object.entries(operation["responses"] as Schema)) {
        if (!status.startsWith("2")) continue;
        const body = ((deref(contract, response)["content"] as Schema | undefined)?.["application/json"] as Schema | undefined)?.["schema"];
        const found = body ? marks(contract, body as Json) : undefined;
        if (found && found !== true && found !== "empty") Object.assign(merged, found);
      }
      if (Object.keys(merged).length > 0) out[operation["operationId"] as string] = merged;
    }
  }
  const problem = marks(contract, { $ref: "#/components/schemas/Problem" });
  if (problem) out["Problem"] = problem;
  return out;
}

export function deriveAll(): { contract: Schema; map: ToolMap; ops: Map<string, Operation>; definitions: ToolDefinition[] } {
  const contract = loadContract();
  const map = loadToolMap();
  const ops = operations(contract);
  return { contract, map, ops, definitions: map.tools.map(tool => definition(contract, ops, tool)) };
}

export function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * The pictures of the server's icon, as scripts/make-icons.sh makes them in assets/icons.
 * The first one is the mark on its own square, which fits every background: a host that takes one icon takes this one.
 */
const ICONS: { file: string; type: string; sizes: string[]; theme?: "light" | "dark" }[] = [
  { file: "getclean-48.png", type: "image/png", sizes: ["48x48"] },
  { file: "getclean-96.png", type: "image/png", sizes: ["96x96"] },
  { file: "getclean-light.svg", type: "image/svg+xml", sizes: ["any"], theme: "light" },
  { file: "getclean-dark.svg", type: "image/svg+xml", sizes: ["any"], theme: "dark" },
];
const FAVICON = { file: "favicon.ico", type: "image/x-icon" };

/** The type face of the door's page: IBM Plex, the Latin part, under the SIL Open Font License 1.1, whose text goes with it. */
const FONTS = ["ibm-plex-sans-400.woff2", "ibm-plex-sans-500.woff2", "ibm-plex-sans-600.woff2", "ibm-plex-mono-400.woff2"];

/** The style of the door's page, its type face's files in base64, and the type face's licence, for the code. */
export function pageParts(): { style: string; fonts: { file: string; base64: string }[]; fontLicence: string } {
  const read = (path: string) => readFileSync(resolve(root, "assets", path));
  return {
    style: read("page/page.css").toString("utf8"),
    fonts: FONTS.map(file => ({ file, base64: read(`fonts/${file}`).toString("base64") })),
    fontLicence: read("fonts/LICENSE.txt").toString("utf8"),
  };
}

/** Each picture with its bytes in base64, for the code. */
export function pictures(): { icons: (typeof ICONS[number] & { base64: string })[]; favicon: typeof FAVICON & { base64: string } } {
  const read = (file: string) => readFileSync(resolve(root, "assets/icons", file)).toString("base64");
  return { icons: ICONS.map(icon => ({ ...icon, base64: read(icon.file) })), favicon: { ...FAVICON, base64: read(FAVICON.file) } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { map, definitions } = deriveAll();
  const target = resolve(root, "src/generated/tool-list.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(definitions, null, 2) + "\n");
  writeFileSync(resolve(root, "src/generated/third-party.json"), JSON.stringify(responseMarks(loadContract()), null, 2) + "\n");
  // Which operations take the key for a repeated call, read from the contract's own parameters.
  const keyed = [...deriveAll().ops.values()].filter(operation => operation.idempotencyKey).map(operation => operation.id).sort();
  writeFileSync(resolve(root, "src/generated/keyed-operations.json"), JSON.stringify(keyed, null, 2) + "\n");
  writeFileSync(resolve(root, "src/generated/icons.json"), JSON.stringify(pictures(), null, 2) + "\n");
  writeFileSync(resolve(root, "src/generated/page.json"), JSON.stringify(pageParts(), null, 2) + "\n");
  const remote = definitions.filter((_, index) => map.tools[index]!.doors.includes("remote"));
  for (const entry of definitions) console.log(`${entry.name.padEnd(22)} input schema ${String(bytes(entry.inputSchema)).padStart(5)} bytes, whole ${String(bytes(entry)).padStart(5)}`);
  console.log(`the remote door's list: ${remote.length} tools, ${bytes(remote)} bytes`);
}
