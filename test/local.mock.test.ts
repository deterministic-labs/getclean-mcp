// The local door, as a host starts it: the command over stdio, with its settings in the environment.
// The API behind it is the mock. A pass shows that the door works, and nothing about the service.
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolMap } from "../src/server.js";
import type { JsonObject } from "../src/types.js";

const MOCK = process.env["GETCLEAN_MOCK_URL"] ?? "http://127.0.0.1:8787";
const root = fileURLToPath(new URL("..", import.meta.url));
const allowed = mkdtempSync(join(tmpdir(), "getclean-allowed-"));
const elsewhere = mkdtempSync(join(tmpdir(), "getclean-elsewhere-"));
writeFileSync(join(allowed, "minutes.txt"), "Minutes of the meeting. Revenue rose 12%.\n");
writeFileSync(join(elsewhere, "private.txt"), "Not for reading.\n");
symlinkSync(join(elsewhere, "private.txt"), join(allowed, "link.txt"));

const clients: Client[] = [];
async function start(env: Record<string, string>): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/bin.ts"],
    cwd: root,
    env: { PATH: process.env["PATH"] ?? "", GETCLEAN_BASE_URL: MOCK, ...env },
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  clients.push(client);
  return client;
}
const body = (result: { content?: unknown }) => JSON.parse((result.content as { text: string }[])[0]!.text) as JsonObject;

let withKey: Client;
beforeAll(async () => {
  const reachable = await fetch(`${MOCK}/v1/limits`, { headers: { authorization: "Bearer x" } }).then(answer => answer.ok, () => false);
  if (!reachable) throw new Error(`the mock of the API does not answer at ${MOCK}. Start it, or set GETCLEAN_MOCK_URL.`);
  withKey = await start({ GETCLEAN_API_KEY: "test-key", GETCLEAN_UPLOAD_DIRS: allowed });
});
afterAll(async () => {
  await Promise.all(clients.map(client => client.close()));
});

describe("the local door", () => {
  it("lists the 19 tools and `parse_file`", async () => {
    const names = (await withKey.listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(toolMap.tools.map(tool => tool.name));
    expect(names.length).toBe(20);
    expect(names.at(-1)).toBe("parse_file");
  });
  it("calls the API with the key of its environment", async () => {
    const result = await withKey.callTool({ name: "get_prices_and_limits", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(body(result)["prices"]).toBeDefined();
  });
  it("reads a file inside an allowed folder", async () => {
    const result = await withKey.callTool({ name: "parse_file", arguments: { path: join(allowed, "minutes.txt") } });
    expect(result.isError).toBeFalsy();
    expect(body(result)["contents"] ?? body(result)["job"]).toBeDefined();
  });
  it("refuses a file outside the allowed folders, also through a link inside them, and a file that is not there", async () => {
    for (const path of [join(elsewhere, "private.txt"), join(allowed, "link.txt"), join(allowed, "..", "getclean-nowhere.txt"), join(allowed, "missing.txt")]) {
      const result = await withKey.callTool({ name: "parse_file", arguments: { path } });
      expect(result.isError, path).toBe(true);
      expect(body(result), path).toMatchObject({
        type: "https://api.getclean.ai/problems/invalid-field",
        violations: [{ kind: "not_allowed", field: "path", message: toolMap.server_texts.file_not_allowed }],
      });
    }
  });
  it("reads no file when no folder is allowed", async () => {
    const none = await start({ GETCLEAN_API_KEY: "test-key" });
    const result = await none.callTool({ name: "parse_file", arguments: { path: join(allowed, "minutes.txt") } });
    expect(result.isError).toBe(true);
    expect(body(result)).toMatchObject({ violations: [{ kind: "not_allowed" }] });
  });
  it("without a key lists its tools and answers a call in its own sentence", async () => {
    const keyless = await start({});
    expect((await keyless.listTools()).tools.length).toBe(20);
    const result = await keyless.callTool({ name: "web_search", arguments: { query: "anything" } });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]!.text).toBe(toolMap.server_texts.no_key);
  });
});
