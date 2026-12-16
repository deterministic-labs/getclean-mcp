// The gates. They hold the tool list to the API's contract and to the limits of the hosts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bytes, deref, deriveAll, type Json, type Schema } from "../scripts/derive.js";

const { contract, map, ops, definitions } = deriveAll();
const byName = new Map(definitions.map(entry => [entry.name, entry]));

/** Every schema below a field, with references followed once each. */
function subtree(node: Json, seen = new Set<Json>()): Schema[] {
  if (!node || typeof node !== "object" || seen.has(node)) return [];
  seen.add(node);
  if (Array.isArray(node)) return node.flatMap(entry => subtree(entry, seen));
  const schema = deref(contract, node);
  return [schema, ...Object.values(schema).flatMap(value => subtree(value, seen))];
}
const numberKeys = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems", "default", "const"];
function numbersOf(schemas: Schema[]): Set<string> {
  const found = new Set<string>();
  for (const schema of schemas) {
    for (const key of numberKeys) if (typeof schema[key] === "number") found.add(String(schema[key]));
    for (const text of [schema["description"], schema["pattern"]]) {
      if (typeof text === "string") for (const match of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) found.add(match[0].replaceAll(",", ""));
    }
  }
  return found;
}
const everySchema = subtree(contract["components"] as Json).concat(subtree(contract["paths"] as Json));
const contractWords = new Set<string>();
for (const schema of everySchema) {
  for (const name of Object.keys((schema["properties"] as Schema | undefined) ?? {})) contractWords.add(name);
  for (const value of (schema["enum"] as Json[] | undefined) ?? []) contractWords.add(String(value));
  if (typeof schema["description"] === "string") for (const match of schema["description"].matchAll(/`([^`]+)`/g)) contractWords.add(match[1]!);
  if (typeof schema["name"] === "string") contractWords.add(schema["name"]);
  for (const type of [schema["type"]].flat()) if (typeof type === "string") contractWords.add(type);
}

describe("the tool list is the contract's", () => {
  it("is derived fresh", () => {
    const written = JSON.parse(readFileSync(new URL("../src/generated/tool-list.json", import.meta.url), "utf8"));
    expect(written).toEqual(definitions);
  });
  it("has 19 tools on the remote door and one more on the local door", () => {
    expect(map.tools.filter(tool => tool.doors.includes("remote")).length).toBe(19);
    expect(map.tools.filter(tool => tool.doors.includes("local")).length).toBe(20);
    expect(new Set(map.tools.map(tool => tool.name)).size).toBe(map.tools.length);
  });
  it("is made for this version of the contract", () => {
    expect((contract["info"] as Schema)["version"]).toBe(map.contract_version);
  });
  for (const tool of map.tools) {
    it(`${tool.name}: each value the server sets is a field of ${tool.operation}`, () => {
      const operation = ops.get(tool.operation)!;
      for (const name of [...Object.keys(tool.fixed), ...Object.keys(tool.defaults), ...Object.keys(tool.limits)]) expect(operation.fields.has(name), name).toBe(true);
      for (const name of Object.keys(tool.fixed)) expect(tool.arguments.some(argument => argument.name === name), `${name} is fixed and also an argument`).toBe(false);
    });
    it(`${tool.name}: each required field of ${tool.operation} is filled or set`, () => {
      const operation = ops.get(tool.operation)!;
      for (const field of operation.fields.values()) {
        if (!field.required) continue;
        const filled = tool.arguments.some(argument => argument.name === field.name && argument.required) || field.name in tool.fixed;
        expect(filled, field.name).toBe(true);
      }
    });
    it(`${tool.name}: each number in an argument's text is the contract's or the server's own limit`, () => {
      const operation = ops.get(tool.operation)!;
      for (const argument of tool.arguments) {
        if (argument.own) continue;
        const field = operation.fields.get(argument.name)!;
        const allowed = numbersOf(subtree(field.schema));
        for (const own of [tool.defaults[argument.name], tool.limits[argument.name]]) if (own !== undefined) allowed.add(String(own));
        for (const text of [argument.text, ...(argument.members ?? []).map(member => member.text ?? "")]) {
          // A number that an example in the same text shows is the example's, not a limit.
          const shown = new Set([...text.matchAll(/`[^`]*`/g)].flatMap(example => [...example[0].matchAll(/\d[\d,]*(?:\.\d+)?/g)].map(found => found[0])));
          const plain = text.replaceAll(/`[^`]*`/g, " ");
          for (const match of plain.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
            const number = match[0].replaceAll(",", "");
            expect(allowed.has(number) || shown.has(number), `${argument.name}: ${match[0]} in "${text}"`).toBe(true);
          }
        }
      }
    });
    it(`${tool.name}: each code name in an argument's text is a word of the contract or a tool`, () => {
      for (const argument of tool.arguments) {
        // A code name after "such as" is an example of a value and is not checked.
        for (const match of argument.text.matchAll(/(such as )?`([a-z][a-z0-9_.]*)`/g)) {
          if (match[1]) continue;
          const word = match[2]!;
          const known = contractWords.has(word) || byName.has(word) || word.split(".").every(part => contractWords.has(part));
          expect(known, `${argument.name}: \`${word}\``).toBe(true);
        }
      }
    });
  }
  it("names each of the contract's operations for a result", () => {
    for (const id of ops.keys()) expect(id in map.operation_names, id).toBe(true);
    for (const name of Object.values(map.operation_names)) if (name !== null) expect(byName.has(name), name).toBe(true);
  });
  it("keeps a contents' short form to members of the contract", () => {
    const schemas = (contract["components"] as Schema)["schemas"] as Schema;
    for (const name of map.short_form.contents) expect(name in ((schemas["Contents"] as Schema)["properties"] as Schema), name).toBe(true);
    for (const name of map.short_form.source) expect(name in ((schemas["Source"] as Schema)["properties"] as Schema), name).toBe(true);
  });
});

describe("the tool list keeps the hosts' limits", () => {
  it("has instructions that stand alone in 512 characters", () => {
    expect(map.instructions.length).toBeLessThanOrEqual(512);
  });
  for (const entry of definitions) {
    it(`${entry.name}: the input schema has at most 5,000 bytes`, () => {
      expect(bytes(entry.inputSchema)).toBeLessThanOrEqual(5000);
    });
    it(`${entry.name}: the first sentence has at most 300 characters and the name at most 64`, () => {
      expect(entry.description.split("\n\n")[0]!.length).toBeLessThanOrEqual(300);
      expect(entry.name).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    });
    it(`${entry.name}: a tool that only reads is not marked destructive`, () => {
      if (entry.annotations.readOnlyHint) expect(entry.annotations.destructiveHint).toBe(false);
    });
  }
  it("has a list of at most 36,000 bytes on the remote door", () => {
    const remote = definitions.filter((_, index) => map.tools[index]!.doors.includes("remote"));
    expect(bytes(remote)).toBeLessThanOrEqual(36000);
  });
});

describe("the version", () => {
  const text = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
  const version = (JSON.parse(text("package.json")) as { version: string }).version;
  it("is the same in the package, in the registry's entry, on the package's page and at the head of the changelog", () => {
    const entry = JSON.parse(text("server.json")) as { version: string; packages: { version: string }[] };
    expect([entry.version, ...entry.packages.map(one => one.version)]).toEqual([version, version]);
    expect(text("README.md")).toContain(`This is getclean-mcp ${version}, `);
    expect(/^## (\S+) - \d{4}-\d{2}-\d{2}$/m.exec(text("CHANGELOG.md"))?.[1]).toBe(version);
  });
});
