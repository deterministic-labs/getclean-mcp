// What the server says of itself to a host, to a registry and to a person's browser: its icon in its identity, the
// same pictures at the remote door, and its card. Each of them has to say the same as the others.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pictures } from "../scripts/derive.js";
import { embeddedIcons, FAVICON_PATH, ICONS_PATH, linkedIcons } from "../src/icons.js";
import { createRemoteDoor, SERVED_VERSIONS } from "../src/remote.js";
import { PER_MINUTE } from "../src/remote-settings.js";
import { toolMap } from "../src/server.js";
import type { JsonObject } from "../src/types.js";
import { VERSION } from "../src/version.js";

const PUBLIC = "https://mcp.test/mcp";
const file = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url));
const door = (log: (line: object) => void = () => {}) =>
  createRemoteDoor({ publicUrl: PUBLIC, issuer: "https://auth.test/realms/labs", fetch: async () => new Response(null, { status: 404 }), log });
const ask = (path: string, init: RequestInit = {}, theDoor = door()) => theDoor.fetch(new Request(`https://mcp.test${path}`, init), { address: "192.0.2.7" });
const post = (body: object, headers: Record<string, string> = {}) =>
  ask("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer gc-a-key-of-the-test", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) });
const resultOf = async (answer: Response): Promise<JsonObject> => {
  const text = await answer.text();
  const data = text.startsWith("{") ? text : text.split("\n").find(line => line.startsWith("data: "))!.slice(6);
  return (JSON.parse(data) as { result: JsonObject }).result;
};
const initialize = (version: string) => post({ method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } });
const discover = () =>
  post(
    { method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} } } },
    { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
  );

/** The width and the height that a PNG states in its head. */
const pngSize = (bytes: Buffer) => `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;

describe("the icon in the server's identity", () => {
  it("is the mark in each handshake, with its pictures inside the answer", async () => {
    const older = (await resultOf(await initialize("2025-11-25")))["serverInfo"] as JsonObject;
    const current = ((await resultOf(await discover()))["_meta"] as JsonObject)["io.modelcontextprotocol/serverInfo"] as JsonObject;
    for (const identity of [older, current]) {
      expect(identity).toMatchObject({ name: "getclean", title: "getclean", version: VERSION, description: toolMap.server.description, websiteUrl: toolMap.server.website_url });
      expect(identity["icons"]).toEqual(embeddedIcons());
    }
  });
  it("has each picture as a data address of the file in assets/icons, byte for byte", () => {
    const icons = embeddedIcons();
    expect(icons.map(icon => [icon.mimeType, icon.sizes, icon.theme])).toEqual([
      ["image/png", ["48x48"], undefined],
      ["image/png", ["96x96"], undefined],
      ["image/svg+xml", ["any"], "light"],
      ["image/svg+xml", ["any"], "dark"],
    ]);
    const names = ["getclean-48.png", "getclean-96.png", "getclean-light.svg", "getclean-dark.svg"];
    for (const [index, icon] of icons.entries()) {
      const head = `data:${icon.mimeType};base64,`;
      expect(icon.src.startsWith(head), names[index]).toBe(true);
      const bytes = Buffer.from(icon.src.slice(head.length), "base64");
      expect(bytes.equals(file(`assets/icons/${names[index]}`)), names[index]).toBe(true);
      if (icon.mimeType === "image/png") expect(pngSize(bytes)).toBe(icon.sizes[0]);
    }
  });
  it("starts with a picture that fits every background, for a host that takes the first one", () => {
    expect(embeddedIcons()[0]).toMatchObject({ mimeType: "image/png" });
    expect(embeddedIcons()[0]!.theme).toBeUndefined();
  });
  it("shows the same mark for a light and for a dark background, black and white", () => {
    const [light, dark] = ["getclean-light.svg", "getclean-dark.svg"].map(name => file(`assets/icons/${name}`).toString("utf8"));
    expect(light).toContain('fill="#000000"');
    expect(dark).toBe(light!.replace('fill="#000000"', 'fill="#ffffff"'));
    expect(light).not.toMatch(/<script|href|style|on[a-z]+=/i);
  });
  it("is brought into the code fresh from the files", () => {
    expect(JSON.parse(file("src/generated/icons.json").toString("utf8"))).toEqual(pictures());
  });
});

describe("the icon's pictures at the remote door", () => {
  const served = [...linkedIcons("https://mcp.test").map(icon => [new URL(icon.src).pathname, icon.mimeType] as const), [FAVICON_PATH, "image/x-icon"] as const];
  it("are served at the addresses that the card and the registry's entry name, each with its type", async () => {
    expect(served.map(([path]) => path)).toEqual([`${ICONS_PATH}getclean-48.png`, `${ICONS_PATH}getclean-96.png`, `${ICONS_PATH}getclean-light.svg`, `${ICONS_PATH}getclean-dark.svg`, "/favicon.ico"]);
    for (const [path, type] of served) {
      const answer = await ask(path);
      expect([answer.status, answer.headers.get("content-type")], path).toEqual([200, type]);
      expect(answer.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(answer.headers.get("cache-control"), path).toBe("public, max-age=86400");
      const bytes = Buffer.from(await answer.arrayBuffer());
      expect(bytes.equals(file(`assets/icons/${path.split("/").at(-1)}`)), path).toBe(true);
      const head = await ask(path, { method: "HEAD" });
      expect([head.status, head.headers.get("content-type"), (await head.arrayBuffer()).byteLength], path).toEqual([200, type, 0]);
      expect((await ask(path, { headers: { "if-none-match": answer.headers.get("etag")! } })).status, path).toBe(304);
      expect((await ask(path, { method: "POST", body: "{}" })).status, path).toBe(405);
    }
  });
  it("answer a picture in SVG so that a browser runs nothing of it", async () => {
    expect((await ask(`${ICONS_PATH}getclean-light.svg`)).headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
  });
  it("answer 404 for a name that is no picture", async () => {
    for (const path of [`${ICONS_PATH}`, `${ICONS_PATH}favicon.ico`, `${ICONS_PATH}getclean-48.png/x`, `${ICONS_PATH}GETCLEAN-48.PNG`, "/icons", "/favicon.png"]) expect((await ask(path)).status, path).toBe(404);
  });
  it("are counted for each address, and the count takes nothing from the requests of the protocol", async () => {
    const lines: JsonObject[] = [];
    const theDoor = door(line => lines.push(line as JsonObject));
    for (let asked = 0; asked < PER_MINUTE.anonymous; asked++) expect((await ask("/favicon.ico", {}, theDoor)).status).toBe(200);
    const refused = await ask("/favicon.ico", {}, theDoor);
    expect([refused.status, Number(refused.headers.get("retry-after")) > 0]).toEqual([429, true]);
    expect(lines.at(-1)).toMatchObject({ route: "icon", status: 429, answer: "too_many_requests" });
    const list = await theDoor.fetch(new Request(PUBLIC, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer gc-a-key-of-the-test" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), { address: "192.0.2.7" });
    expect(list.status).toBe(200);
  });
});

describe("the server's card", () => {
  const CARD = "/mcp/server-card";
  it("is served beside the server's address, with the type and the headers that its rules ask for", async () => {
    const answer = await ask(CARD, { headers: { accept: "application/mcp-server-card+json" } });
    expect(answer.status).toBe(200);
    expect(Object.fromEntries(["content-type", "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers", "access-control-expose-headers", "cache-control"].map(name => [name, answer.headers.get(name)]))).toEqual({
      "content-type": "application/mcp-server-card+json",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET",
      "access-control-allow-headers": "Content-Type, If-None-Match",
      "access-control-expose-headers": "ETag",
      "cache-control": "public, max-age=3600",
    });
    const text = await answer.text();
    // The tag is a weak one: it names the content, so it stays true where a front compresses the answer.
    const strong = `"${createHash("sha256").update(text).digest("hex").slice(0, 32)}"`;
    expect(answer.headers.get("etag")).toBe(`W/${strong}`);
    for (const sent of [answer.headers.get("etag")!, strong, `"other", ${answer.headers.get("etag")}`, `W/"other", ${strong}`, "*"]) {
      const again = await ask(CARD, { headers: { "if-none-match": sent } });
      expect([again.status, again.headers.get("etag"), await again.text()], sent).toEqual([304, answer.headers.get("etag"), ""]);
    }
    expect((await ask(CARD, { headers: { "if-none-match": '"other"' } })).status).toBe(200);
    const preflight = await ask(CARD, { method: "OPTIONS", headers: { origin: "https://a.test", "access-control-request-method": "GET" } });
    expect([preflight.status, preflight.headers.get("access-control-allow-origin"), preflight.headers.get("access-control-allow-methods")]).toEqual([204, "*", "GET"]);
    expect((await ask(CARD, { method: "POST", body: "{}" })).status).toBe(405);
    expect((await ask(`${CARD}/`)).status).toBe(404);
  });
  it("says what the server says of itself once a host is connected", async () => {
    const card = JSON.parse(await (await ask(CARD)).text()) as JsonObject;
    const identity = ((await resultOf(await discover()))["_meta"] as JsonObject)["io.modelcontextprotocol/serverInfo"] as JsonObject;
    expect(card).toEqual({
      $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
      name: "ai.getclean/getclean",
      version: identity["version"],
      description: identity["description"],
      title: identity["title"],
      websiteUrl: identity["websiteUrl"],
      repository: { url: "https://github.com/deterministic-labs/getclean-mcp", source: "github" },
      icons: linkedIcons("https://mcp.test"),
      remotes: [{ type: "streamable-http", url: PUBLIC, supportedProtocolVersions: [...SERVED_VERSIONS] }],
    });
    // The limits of the card's own schema for these members.
    expect(String(card["name"])).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(String(card["description"]).length).toBeLessThanOrEqual(100);
    expect(String(card["title"]).length).toBeLessThanOrEqual(100);
  });
  it("names only versions of the protocol that the door answers", async () => {
    expect(SERVED_VERSIONS).toEqual(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]);
    expect((await resultOf(await discover()))["supportedVersions"]).toEqual(SERVED_VERSIONS.slice(0, 1));
    for (const version of SERVED_VERSIONS.slice(1)) expect((await resultOf(await initialize(version)))["protocolVersion"], version).toBe(version);
  });
  it("says the same as the registry's entry, whose pictures are the door's own", async () => {
    const card = JSON.parse(await (await ask(CARD)).text()) as JsonObject;
    const entry = JSON.parse(file("server.json").toString("utf8")) as JsonObject;
    for (const member of ["name", "title", "websiteUrl", "repository", "version"]) expect(entry[member], member).toEqual(card[member]);
    expect((entry["remotes"] as JsonObject[]).map(remote => [remote["type"], remote["url"]])).toEqual([["streamable-http", "https://mcp.getclean.ai/mcp"]]);
    expect(entry["icons"]).toEqual(linkedIcons("https://mcp.getclean.ai"));
  });
});
