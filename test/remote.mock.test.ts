// The remote door, through its own function, in one process, and its command once as a process of its own.
// The sign in server is answered by this file, with keys made at run time under a name that never resolves.
// The API is answered by the mock, from the contract's examples: a pass shows that the door and the contract fit.
// It shows nothing about the service, and nothing about the real sign in server.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server as HttpServer } from "node:http";
import { connect as dial, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { base64url, exportJWK, generateKeyPair, SignJWT, type JWTHeaderParameters } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MinuteLimit, createRemoteDoor, DOOR_TEXTS, readCredential, SCOPES, standInResolver, type DoorSettings, type LogLine, type RemoteDoor } from "../src/remote.js";
import { remoteSettings, START_TEXTS, StartError } from "../src/remote-settings.js";
import { toolMap } from "../src/server.js";
import { metadataAddress, type Refusal } from "../src/token.js";
import type { JsonObject } from "../src/types.js";

const MOCK = process.env["GETCLEAN_MOCK_URL"] ?? "http://127.0.0.1:8787";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ISSUER = "https://auth.test/realms/labs";
const PUBLIC = "https://mcp.test/mcp";
const DOCUMENT = "https://mcp.test/.well-known/oauth-protected-resource/mcp";
const KEYS_AT = "https://auth.test/realms/labs/protocol/openid-connect/certs";
const INTROSPECTION_AT = "https://auth.test/realms/labs/protocol/openid-connect/token/introspect";
/** The issuer's address inside the network, under a name that never resolves either. */
const INSIDE = "http://signin.inside.test:8080/realms/labs";
/** Where the issuer's metadata is read inside the network. */
const INSIDE_METADATA = `${INSIDE}/.well-known/oauth-authorization-server`;
/** An address of the issuer, at its inside address. */
const inside = (address: string) => address.replace(ISSUER, INSIDE);
const ALLOWED_ORIGIN = "https://host.test";
const ALL_SCOPES = SCOPES.join(" ");

/** Fresh random text, so that no value of a test is a secret written into this file. */
const fresh = (prefix: string) => `${prefix}${randomBytes(18).toString("base64url")}`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let keys: { es: KeyPair; rs: KeyPair; ps: KeyPair; other: KeyPair };
let published: { keys: object[] };
const standInKey = fresh("stand-in-");
const introspectionClient = { clientId: "getclean-mcp", clientSecret: fresh("") };

interface Sent { url: string; method: string; headers: Headers; body: string }
/** Every call that left the door in a test. */
let sent: Sent[] = [];
let lines: LogLine[] = [];
let unexpected: string[] = [];
let active = true;
let issuerDown = false;
let keysDown = false;
let apiDelayMs = 0;
let metadataDocument: object | undefined;

/** The door's way out: the sign in server is answered here, the API is the mock. */
const outbound: typeof fetch = async (input, init) => {
  const request = new Request(input as RequestInfo, init);
  const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.clone().text();
  sent.push({ url: request.url, method: request.method, headers: new Headers(request.headers), body });
  if (request.url.startsWith(`${MOCK}/`)) {
    if (apiDelayMs > 0) await sleep(apiDelayMs);
    return fetch(request);
  }
  if (issuerDown) throw new TypeError("fetch failed");
  if (request.url === metadataAddress(ISSUER)) return Response.json(metadataDocument ?? { issuer: ISSUER, jwks_uri: KEYS_AT, introspection_endpoint: INTROSPECTION_AT });
  // Asked inside the network, the issuer names its keys and its introspection there, and itself by its public name.
  if (request.url === INSIDE_METADATA) return Response.json(metadataDocument ?? { issuer: ISSUER, jwks_uri: inside(KEYS_AT), introspection_endpoint: inside(INTROSPECTION_AT) });
  if (keysDown && (request.url === KEYS_AT || request.url === inside(KEYS_AT))) return new Response(null, { status: 503 });
  if (request.url === KEYS_AT || request.url === inside(KEYS_AT)) return Response.json(published);
  if (request.url === INTROSPECTION_AT || request.url === inside(INTROSPECTION_AT)) return Response.json({ active });
  unexpected.push(request.url);
  throw new TypeError("no answer in this test");
};

const apiCalls = () => sent.filter(entry => entry.url.startsWith(`${MOCK}/`));

function door(extra: Partial<DoorSettings> = {}): RemoteDoor {
  return createRemoteDoor({
    publicUrl: PUBLIC,
    issuer: ISSUER,
    allowedOrigins: [ALLOWED_ORIGIN],
    resolver: standInResolver(standInKey),
    apiBaseUrl: MOCK,
    fetch: outbound,
    log: line => lines.push(line),
    ...extra,
  });
}

interface Mint { claims?: Record<string, unknown>; omit?: string[]; header?: Record<string, unknown>; alg?: string; kid?: string | null; key?: KeyPair["privateKey"] | Uint8Array }

/** A token as the sign in server makes one: for this server, from this issuer, alive for 900 seconds, with all 8 scopes. */
async function mint(options: Mint = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = { iss: ISSUER, aud: PUBLIC, sub: "person-1", azp: "host-1", scope: ALL_SCOPES, iat: now, exp: now + 900, jti: fresh(""), ...options.claims };
  for (const name of options.omit ?? []) delete claims[name];
  const header = { alg: options.alg ?? "ES256", typ: "JWT", ...(options.kid === null ? {} : { kid: options.kid ?? "es" }), ...options.header };
  return new SignJWT(claims).setProtectedHeader(header as JWTHeaderParameters).sign(options.key ?? keys.es.privateKey);
}

const encode = (value: object) => base64url.encode(JSON.stringify(value));

/** A token that says `alg` `none` and has no signature. */
const unsigned = () => {
  const now = Math.floor(Date.now() / 1000);
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ iss: ISSUER, aud: PUBLIC, sub: "person-1", azp: "host-1", scope: ALL_SCOPES, exp: now + 900 })}.`;
};

/** A value of the encrypted form: 5 parts with a header of JSON. */
const encryptedForm = () => `${encode({ alg: "dir", enc: "A256GCM" })}..${base64url.encode("iv")}.${base64url.encode("ciphertext")}.${base64url.encode("tag")}`;

const legacy = (method: string, params?: object, id: number | null = 1) => ({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) });
const ENVELOPE = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
const modern = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } });
const call = (name: string, args: JsonObject = {}) => ({ name, arguments: args });

function post(body: unknown, headers: Record<string, string> = {}, path = "/mcp"): Request {
  const message = body as { method?: string; params?: { name?: string; _meta?: object } };
  const isModern = !Array.isArray(body) && message.params?._meta !== undefined;
  return new Request(`https://mcp.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(isModern ? { "mcp-protocol-version": "2026-07-28", "mcp-method": message.method!, ...(message.params?.name ? { "mcp-name": message.params.name } : {}) } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function connect(theDoor: RemoteDoor, era: "modern" | "legacy", bearer?: string, address = "192.0.2.1"): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(PUBLIC), {
    fetch: (url, init) => theDoor.fetch(new Request(url, init), { address }),
    ...(bearer ? { authProvider: { token: async () => bearer } } : {}),
  });
  const client = new Client({ name: "test", version: "1.0.0" }, era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  await client.connect(transport);
  return client;
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => JSON.parse((result.content as { text: string }[])[0]!.text) as JsonObject;

beforeAll(async () => {
  const reachable = await fetch(`${MOCK}/v1/limits`, { headers: { authorization: "Bearer x" } }).then(answer => answer.ok, () => false);
  if (!reachable) throw new Error(`the mock of the API does not answer at ${MOCK}. Start it, or set GETCLEAN_MOCK_URL.`);
  keys = { es: await generateKeyPair("ES256"), rs: await generateKeyPair("RS256"), ps: await generateKeyPair("PS256"), other: await generateKeyPair("ES256") };
  published = {
    keys: [
      { ...(await exportJWK(keys.es.publicKey)), kid: "es", alg: "ES256", use: "sig" },
      { ...(await exportJWK(keys.rs.publicKey)), kid: "rs", alg: "RS256", use: "sig" },
      { ...(await exportJWK(keys.ps.publicKey)), kid: "ps", alg: "PS256", use: "sig" },
    ],
  };
});
beforeEach(() => {
  sent = [];
  lines = [];
  unexpected = [];
  active = true;
  issuerDown = false;
  keysDown = false;
  apiDelayMs = 0;
  metadataDocument = undefined;
});
afterEach(() => {
  expect(unexpected, "every call that left the door went to the mock or to the issuer's 3 addresses").toEqual([]);
});

describe("the document and the routes", () => {
  it("serves the document of part 5.2: exactly its 5 members, the public address as the resource, open to any origin", async () => {
    const answer = await door().fetch(new Request(DOCUMENT));
    expect(answer.status).toBe(200);
    expect(answer.headers.get("access-control-allow-origin")).toBe("*");
    expect(answer.headers.get("content-type")).toMatch(/^application\/json/);
    const body = (await answer.json()) as JsonObject;
    expect(Object.keys(body)).toEqual(["resource", "authorization_servers", "scopes_supported", "bearer_methods_supported", "resource_name"]);
    expect(body).toEqual({ resource: PUBLIC, authorization_servers: [ISSUER], scopes_supported: [...SCOPES], bearer_methods_supported: ["header"], resource_name: "getclean" });
  });
  it("names as its scopes the union of the remote tools' scopes in the tool map, each once, in the order of part 5.3", () => {
    const union = new Set(toolMap.tools.filter(tool => tool.doors.includes("remote")).flatMap(tool => tool.scopes));
    expect(new Set(SCOPES)).toEqual(union);
    expect(SCOPES.length).toBe(union.size);
    expect(SCOPES).toEqual(["contents:model", "contents:fetch", "search:run", "jobs:cancel", "contents:read", "jobs:read", "search:read", "limits:read"]);
  });
  it("answers a browser's preflight for the document, and refuses another method with 405 and Allow", async () => {
    const preflight = await door().fetch(new Request(DOCUMENT, { method: "OPTIONS", headers: { "access-control-request-headers": "mcp-protocol-version" } }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toBe("mcp-protocol-version");
    const refused = await door().fetch(new Request(DOCUMENT, { method: "POST", body: "{}" }));
    expect(refused.status).toBe(405);
    expect(refused.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  });
  it("answers /healthz with 200 and calls nothing, and every other path with 404", async () => {
    const theDoor = door();
    expect((await theDoor.fetch(new Request("https://mcp.test/healthz"))).status).toBe(200);
    expect(sent).toEqual([]);
    for (const path of ["/index.html", "/mcp/", "/MCP", "/.well-known/oauth-protected-resource", "/healthz/x"]) {
      expect((await theDoor.fetch(post(legacy("tools/list"), {}, path))).status, path).toBe(404);
    }
    // The door's own address is a page for a human's browser. It takes no request of the protocol.
    const atThePage = await theDoor.fetch(post(legacy("tools/list"), {}, "/"));
    expect([atThePage.status, atThePage.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    expect(sent).toEqual([]);
  });
  it("writes no log line for a health check that is answered 200, which a platform asks every few seconds, and one for any other answer", async () => {
    const theDoor = door();
    for (const method of ["GET", "HEAD"]) expect((await theDoor.fetch(new Request("https://mcp.test/healthz", { method }))).status).toBe(200);
    expect(lines).toEqual([]);
    expect((await theDoor.fetch(new Request("https://mcp.test/healthz", { method: "POST", body: "{}" }))).status).toBe(405);
    expect(lines).toMatchObject([{ route: "health", http_method: "POST", status: 405 }]);
  });
});

describe("a request without a credential", () => {
  it("is refused with 401, the document's address and the 8 scopes, whatever it asks and in both eras, and nothing is called", async () => {
    const theDoor = door();
    const asked = [
      legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } }),
      legacy("tools/list"),
      legacy("tools/call", call("get_prices_and_limits")),
      modern("server/discover"),
      modern("tools/list"),
      modern("tools/call", call("get_prices_and_limits")),
      [legacy("tools/list", undefined, 1), legacy("tools/call", call("get_prices_and_limits"), 2)],
    ];
    for (const body of asked) {
      const answer = await theDoor.fetch(post(body));
      expect(answer.status, JSON.stringify(body).slice(0, 60)).toBe(401);
      expect(answer.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${DOCUMENT}", scope="${ALL_SCOPES}"`);
      expect(await answer.text()).toBe("");
    }
    expect(apiCalls()).toEqual([]);
    expect(sent, "no issuer is asked either").toEqual([]);
    expect(lines.at(-1)).toMatchObject({ route: "mcp", auth: "none", status: 401 });
    expect(lines.at(-1)!.method, "the request's body was not read").toBeUndefined();
  });
  it("is refused before its body is read: a body that is no JSON gets the same 401", async () => {
    const answer = await door().fetch(new Request(PUBLIC, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{ not json" }));
    expect([answer.status, answer.headers.get("www-authenticate")]).toEqual([401, `Bearer resource_metadata="${DOCUMENT}", scope="${ALL_SCOPES}"`]);
  });
  it("by another method than POST is left to the protocol, which names the method it takes", async () => {
    const answer = await door().fetch(new Request(PUBLIC, { headers: { accept: "text/event-stream" } }));
    expect([answer.status, answer.headers.get("allow")]).toEqual([405, "POST"]);
  });
  it("ignores a token in the query string: the request is 401 without an error code, and the token is never checked", async () => {
    const theDoor = door();
    const good = await mint();
    for (const [method, query] of [["tools/call", good], ["tools/list", "not-a-token"]] as const) {
      const answer = await theDoor.fetch(post(legacy(method, method === "tools/call" ? call("get_prices_and_limits") : undefined), {}, `/mcp?access_token=${query}`));
      expect(answer.status).toBe(401);
      expect(answer.headers.get("www-authenticate")).not.toContain("error=");
    }
    expect(sent.filter(entry => entry.url.startsWith("https://auth.test/")), "the token was never checked, so never read").toEqual([]);
  });
  it("takes a scheme other than Bearer as no credential", async () => {
    const theDoor = door();
    for (const authorization of [`Basic ${btoa("a:b")}`, "DPoP x.y.z"]) {
      const answer = await theDoor.fetch(post(legacy("tools/list"), { authorization }));
      expect(answer.status, authorization).toBe(401);
      expect(answer.headers.get("www-authenticate")).not.toContain("error=");
    }
  });
});

describe("a host that has a credential", () => {
  it("is given the list of the tools and server/discover in both eras, by a token and by a key, and no API is called for it", async () => {
    const theDoor = door();
    for (const bearer of [await mint(), fresh("gc-")]) {
      for (const era of ["legacy", "modern"] as const) {
        const client = await connect(theDoor, era, bearer);
        expect(client.getProtocolEra()).toBe(era);
        expect((await client.listTools()).tools.map(tool => tool.name), era).toEqual(toolMap.tools.filter(tool => tool.doors.includes("remote")).map(tool => tool.name));
      }
      const discover = await theDoor.fetch(post(modern("server/discover"), { authorization: `Bearer ${bearer}` }));
      expect(discover.status).toBe(200);
      expect(JSON.stringify(await discover.json())).toContain('"getclean"');
    }
    expect(apiCalls()).toEqual([]);
  });
});

describe("the count of what the door answers to anyone: its page, its card and its pictures", () => {
  const card = (theDoor: RemoteDoor, address: string, headers: Record<string, string> = {}) => theDoor.fetch(new Request("https://mcp.test/mcp/server-card", { headers }), { address });
  it("allows the number in a minute for one address, then answers 429 with Retry-After, and counts each address apart", async () => {
    let clock = 1_800_000_000_000;
    const theDoor = door({ anonymousPerMinute: 3, now: () => clock });
    for (let index = 0; index < 3; index++) expect((await card(theDoor, "198.51.100.1")).status).toBe(200);
    clock += 20_000;
    const refused = await card(theDoor, "198.51.100.1");
    expect([refused.status, refused.headers.get("retry-after"), await refused.text()]).toEqual([429, "40", ""]);
    expect(lines.at(-1)).toMatchObject({ route: "card", status: 429, answer: "too_many_requests" });
    expect((await card(theDoor, "198.51.100.2")).status).toBe(200);
    const refusedCall = await theDoor.fetch(post(legacy("tools/list")), { address: "198.51.100.1" });
    expect(refusedCall.status, "a request of the protocol without a credential is not counted: it is refused as ever").toBe(401);
    expect((await theDoor.fetch(post(legacy("tools/list"), { authorization: `Bearer ${fresh("key-")}` }), { address: "198.51.100.1" })).status, "nor is one with a credential").toBe(200);
    clock += 40_000;
    expect((await card(theDoor, "198.51.100.1")).status).toBe(200);
  });
  it("reads the address from X-Forwarded-For only when it is told to trust the proxy", async () => {
    const clock = 1_800_000_000_000;
    for (const trustProxy of [false, true]) {
      const theDoor = door({ anonymousPerMinute: 1, now: () => clock, trustProxy });
      const first = await card(theDoor, "10.0.0.1", { "x-forwarded-for": "203.0.113.1" });
      const second = await card(theDoor, "10.0.0.1", { "x-forwarded-for": "203.0.113.2" });
      expect([first.status, second.status], `trust ${trustProxy}`).toEqual(trustProxy ? [200, 200] : [200, 429]);
    }
  });
  it("counts by the entry that the front wrote, the last one, so a visitor who writes an entry of his own does not escape the limit", async () => {
    const clock = 1_800_000_000_000;
    const theDoor = door({ anonymousPerMinute: 1, now: () => clock, trustProxy: true });
    const from = (header: string) => card(theDoor, "10.0.0.1", { "x-forwarded-for": header });
    expect((await from("198.51.100.1, 203.0.113.5")).status).toBe(200);
    expect((await from("198.51.100.2, 203.0.113.5")).status, "the same visitor under another name of his own").toBe(429);
    expect((await from("198.51.100.1, 203.0.113.6")).status, "another visitor who writes the first one's name").toBe(200);
  });
  it("forgets an address after a minute without a request, and keeps at most its number of addresses", () => {
    let clock = 0;
    const limit = new MinuteLimit(1, () => clock, 2);
    expect(limit.take("a")).toBeUndefined();
    expect(limit.take("a")).toBe(60);
    expect(limit.take("b")).toBeUndefined();
    expect(limit.take("c")).toBeUndefined();
    expect(limit.take("a"), "the oldest address was dropped when a third came").toBeUndefined();
    clock += 60_000;
    expect(limit.take("b")).toBeUndefined();
  });
});

describe("a signed token", () => {
  it("reaches the API with the resolver's credential, never with the host's token, in both eras, signed with ES256 or RS256", async () => {
    const theDoor = door();
    for (const [era, token] of [["legacy", await mint()], ["modern", await mint({ alg: "RS256", kid: "rs", key: keys.rs.privateKey })]] as const) {
      sent = [];
      const client = await connect(theDoor, era, token);
      expect(client.getProtocolEra()).toBe(era);
      const result = await client.callTool(call("get_prices_and_limits"));
      expect(result.isError, era).toBeFalsy();
      expect(textOf(result)["request_id"]).toMatch(/^req_/);
      expect(apiCalls().length, era).toBeGreaterThanOrEqual(1);
      for (const entry of apiCalls()) expect(entry.headers.get("authorization")).toBe(`Bearer ${standInKey}`);
      for (const entry of sent) {
        expect(entry.url).not.toContain(token);
        expect(entry.body).not.toContain(token);
        for (const [, value] of entry.headers) expect(value).not.toContain(token);
      }
    }
  });
  it("compares the audience on the token's own claim: it takes a token whose aud holds this server among others, whatever the issuer's answer on it says", async () => {
    const theDoor = door({ introspection: introspectionClient });
    // As the sign in server makes them: one resource asked gives one string, none asked gives a list of the resources.
    for (const aud of [PUBLIC, [PUBLIC, "https://api.test"], ["https://api.test", PUBLIC]]) {
      const answer = await theDoor.fetch(post(legacy("tools/call", call("get_prices_and_limits")), { authorization: `Bearer ${await mint({ claims: { aud } })}` }));
      expect(answer.status, JSON.stringify(aud)).toBe(200);
      await answer.text();
    }
    const elsewhere = await theDoor.fetch(post(legacy("tools/call", call("get_prices_and_limits")), { authorization: `Bearer ${await mint({ claims: { aud: "https://api.test" } })}` }));
    expect(elsewhere.status, "a token made for another resource alone").toBe(401);
    expect(sent.filter(entry => entry.url === INTROSPECTION_AT).length, "the issuer is asked for the 3 tokens that passed, and never for the one that did not").toBe(3);
  });
  it("names the grant, the person and the program, in the key of a repeated call", async () => {
    const theDoor = door();
    const keyOf = async (token: string) => {
      sent = [];
      await (await connect(theDoor, "modern", token)).callTool(call("web_search", { query: "EU AI Act article 50 marking obligations" }));
      return apiCalls().find(entry => entry.url.endsWith("/v1/search"))!.headers.get("idempotency-key");
    };
    const first = await keyOf(await mint());
    expect(first).toMatch(/^mcp-/);
    expect(await keyOf(await mint()), "a renewed token of the same grant").toBe(first);
    expect(await keyOf(await mint({ claims: { azp: "host-2" } })), "another program").not.toBe(first);
    expect(await keyOf(await mint({ claims: { sub: "person-2" } })), "another person").not.toBe(first);
  });

  const refusals: [string, () => Promise<string> | string, Refusal][] = [
    ["a wrong audience", () => mint({ claims: { aud: "https://api.test" } }), "audience"],
    ["an audience list without this server", () => mint({ claims: { aud: ["https://api.test", "https://mcp.test/mcp/"] } }), "audience"],
    ["a wrong issuer", () => mint({ claims: { iss: "https://auth.test/realms/other" } }), "issuer"],
    ["an issuer with one more slash", () => mint({ claims: { iss: `${ISSUER}/` } }), "issuer"],
    ["an expired token", () => mint({ claims: { exp: Math.floor(Date.now() / 1000) - 5 } }), "expired"],
    ["a token without an expiry", () => mint({ omit: ["exp"] }), "claims"],
    ["a token signed by another key under the published key's id", () => mint({ key: keys.other.privateKey }), "signature"],
    ["a token signed by another key under an id of its own", () => mint({ key: keys.other.privateKey, kid: "unknown" }), "key"],
    ["alg none", unsigned, "algorithm"],
    ["PS256, though its key is published", () => mint({ alg: "PS256", kid: "ps", key: keys.ps.privateKey }), "algorithm"],
    ["HS256 with a shared secret", () => mint({ alg: "HS256", kid: null, key: randomBytes(32) }), "algorithm"],
    ["a token bound to a key by cnf", () => mint({ claims: { cnf: { jkt: base64url.encode(randomBytes(32)) } } }), "bound"],
    ["a token without azp", () => mint({ omit: ["azp"] }), "claims"],
    ["a value of the encrypted form", encryptedForm, "malformed"],
  ];
  for (const [name, make, reason] of refusals) {
    it(`refuses ${name} with 401 invalid_token, on a tool call and on the list of tools, and calls no API`, async () => {
      const theDoor = door();
      const token = await make();
      for (const body of [legacy("tools/call", call("get_prices_and_limits")), legacy("tools/list")]) {
        const answer = await theDoor.fetch(post(body, { authorization: `Bearer ${token}` }));
        expect(answer.status).toBe(401);
        expect(answer.headers.get("www-authenticate")).toBe(`Bearer error="invalid_token", resource_metadata="${DOCUMENT}", scope="${ALL_SCOPES}"`);
        expect(await answer.json()).toEqual({ error: "invalid_token" });
      }
      expect(apiCalls()).toEqual([]);
      expect(lines.map(line => line.refused)).toEqual([reason, reason]);
    });
  }

  it("answers a bearer value that is empty, holds a space, or comes in 2 headers with 400 invalid_request, and checks no token", async () => {
    const theDoor = door();
    const token = await mint();
    for (const header of ["Bearer", "Bearer ", `Bearer ${token} x`, `Bearer ${token}, Bearer ${token}`]) {
      const answer = await theDoor.fetch(post(legacy("tools/list"), { authorization: header }));
      expect(answer.status, JSON.stringify(header)).toBe(400);
      expect(answer.headers.get("www-authenticate")).toBe('Bearer error="invalid_request"');
      expect(await answer.json()).toEqual({ error: "invalid_request" });
    }
    expect(sent, "no issuer and no API was asked").toEqual([]);
    expect(readCredential(`Bearer ${token}`).kind).toBe("token");
    expect(readCredential(`bEaReR ${token}`).kind, "the scheme is read without regard to case").toBe("token");
  });
  it("reads the scheme without regard to case", async () => {
    const theDoor = door();
    for (const scheme of ["bearer", "BEARER", "Bearer"]) {
      const answer = await theDoor.fetch(post(legacy("tools/call", call("get_prices_and_limits")), { authorization: `${scheme} ${await mint()}` }));
      expect(answer.status, scheme).toBe(200);
      await answer.text();
    }
    expect(lines.map(line => line.sub)).toEqual(["person-1", "person-1", "person-1"]);
  });
  it("answers a token short of a scope with 403 and every scope the call needs, and serves a call that has them", async () => {
    const theDoor = door();
    const readOnly = await mint({ claims: { scope: "contents:read search:run" } });
    const refused = await theDoor.fetch(post(legacy("tools/call", call("get_highlights", { contents_id: "cnt_3Fk9abCdEfGhIjKlMnOpQr", highlights: ["x"] })), { authorization: `Bearer ${readOnly}` }));
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toBe(`Bearer error="insufficient_scope", resource_metadata="${DOCUMENT}", scope="contents:model contents:read"`);
    expect(apiCalls()).toEqual([]);
    const batch = await theDoor.fetch(
      post([legacy("tools/call", call("get_prices_and_limits"), 1), legacy("tools/call", call("web_search", { query: "x" }), 2)], { authorization: `Bearer ${readOnly}` }),
    );
    expect(batch.status, "a batch needs the scopes of each call").toBe(403);
    expect(batch.headers.get("www-authenticate")).toContain('scope="search:run limits:read"');
    const served = await theDoor.fetch(post(legacy("tools/call", call("web_search", { query: "EU AI Act" })), { authorization: `Bearer ${readOnly}` }));
    expect(served.status).toBe(200);
    await served.text();
    expect(apiCalls().some(entry => entry.url.endsWith("/v1/search"))).toBe(true);
  });
  it("asks for the model's scope too when a fetch or a document is given highlights, and not without them", async () => {
    const theDoor = door();
    const fetchOnly = await mint({ claims: { scope: "contents:fetch" } });
    const send = (name: string, args: JsonObject) => theDoor.fetch(post(legacy("tools/call", call(name, args)), { authorization: `Bearer ${fetchOnly}` }));
    const asked = await send("web_fetch", { items: [{ url: "https://a.example/report" }, { url: "https://b.example/filing", highlights: ["what drove the margin"] }] });
    expect(asked.status).toBe(403);
    expect(asked.headers.get("www-authenticate")).toBe(`Bearer error="insufficient_scope", resource_metadata="${DOCUMENT}", scope="contents:model contents:fetch"`);
    const document = await send("parse_document", { url: "https://example.com/report.pdf", highlights: ["what drove the margin"] });
    expect(document.status).toBe(403);
    expect(apiCalls(), "no call reached the API").toEqual([]);
    const plain = await send("web_fetch", { items: [{ url: "https://a.example/report", highlights: null }] });
    expect(plain.status).toBe(200);
    await plain.text();
    let nested: unknown = { highlights: ["x"] };
    for (let level = 0; level < 10; level++) nested = [nested];
    const deep = await send("web_fetch", { items: nested } as unknown as JsonObject);
    expect(deep.status, "a body that nests deeper than any argument is not walked to its end, and the server's own check answers it").toBe(200);
    expect(await deep.text()).toContain("invalid-field");
  });
  it("asks the issuer before each tool call whether the token is active, with the server's own client, and refuses one that is not", async () => {
    const theDoor = door({ introspection: introspectionClient });
    const token = await mint();
    const send = async (method: string, params?: object) => {
      const answer = await theDoor.fetch(post(legacy(method, params), { authorization: `Bearer ${token}` }));
      await answer.text();
      return answer.status;
    };
    expect(await send("tools/call", call("get_prices_and_limits"))).toBe(200);
    expect(await send("tools/call", call("get_prices_and_limits"))).toBe(200);
    const asked = sent.filter(entry => entry.url === INTROSPECTION_AT);
    expect(asked.length).toBe(2);
    expect(asked[0]!.method).toBe("POST");
    expect(asked[0]!.headers.get("authorization")).toBe(`Basic ${btoa(`getclean-mcp:${introspectionClient.clientSecret}`)}`);
    expect(new URLSearchParams(asked[0]!.body).get("token")).toBe(token);
    active = false;
    const callsBefore = apiCalls().length;
    expect(await send("tools/call", call("get_prices_and_limits"))).toBe(401);
    expect(lines.at(-1)!.refused).toBe("inactive");
    expect(apiCalls().length, "a grant that was taken back reaches no API").toBe(callsBefore);
  });
  it("does not ask the issuer for a request that calls no tool, since a list needs no credential", async () => {
    const theDoor = door({ introspection: introspectionClient });
    const token = await mint();
    active = false;
    for (const method of ["tools/list", "ping"]) {
      const answer = await theDoor.fetch(post(legacy(method), { authorization: `Bearer ${token}` }));
      expect(answer.status, method).toBe(200);
      await answer.text();
    }
    expect(sent.filter(entry => entry.url === INTROSPECTION_AT)).toEqual([]);
  });
  it("counts the requests of one signed in person in a minute, and answers 429 with Retry-After past their number", async () => {
    let clock = Date.now();
    const theDoor = door({ signedInPerMinute: 3, now: () => clock });
    const list = async (sub: string) => theDoor.fetch(post(legacy("tools/list"), { authorization: `Bearer ${await mint({ claims: { sub } })}` }));
    for (let index = 0; index < 3; index++) expect((await list("person-1")).status).toBe(200);
    clock += 20_000;
    const refused = await list("person-1");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("40");
    expect((await refused.json()) as JsonObject).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: DOOR_TEXTS.too_many_signed_in }, id: null });
    expect((await list("person-2")).status, "another person is counted apart").toBe(200);
    clock += 40_000;
    expect((await list("person-1")).status).toBe(200);
  });
  it("answers 503 and refuses nothing while the issuer cannot be reached", async () => {
    issuerDown = true;
    const answer = await door().fetch(post(legacy("tools/list"), { authorization: `Bearer ${await mint()}` }));
    expect(answer.status).toBe(503);
    expect(answer.headers.get("www-authenticate")).toBeNull();
    expect((await answer.json()) as JsonObject).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: DOOR_TEXTS.issuer_unavailable }, id: null });
    expect(lines.at(-1)).toMatchObject({ unavailable: "metadata", answer: "issuer_unavailable", status: 503 });
  });
  it("finds the issuer's metadata at the address of its contract, and uses it only if it names this issuer letter for letter with keys at an https address", async () => {
    expect(metadataAddress("https://auth.deterministiclabs.ai/realms/labs")).toBe("https://auth.deterministiclabs.ai/.well-known/oauth-authorization-server/realms/labs");
    for (const document of [
      { issuer: `${ISSUER}/`, jwks_uri: KEYS_AT },
      { issuer: "https://auth.test/realms/other", jwks_uri: KEYS_AT },
      { issuer: ISSUER, jwks_uri: "http://auth.test/certs" },
      { issuer: ISSUER },
    ]) {
      metadataDocument = document;
      const answer = await door().fetch(post(legacy("tools/list"), { authorization: `Bearer ${await mint()}` }));
      expect(answer.status, JSON.stringify(document)).toBe(503);
      await answer.text();
    }
    expect(sent.some(entry => entry.url === KEYS_AT), "no key was read from metadata that was not used").toBe(false);
  });
  it("checks the type at+jwt only when that setting is on", async () => {
    const plain = await mint();
    const typed = await mint({ header: { typ: "at+jwt" } });
    const status = async (theDoor: RemoteDoor, token: string) => {
      const answer = await theDoor.fetch(post(legacy("tools/list"), { authorization: `Bearer ${token}` }));
      await answer.text();
      return answer.status;
    };
    expect(await status(door(), plain)).toBe(200);
    expect(await status(door({ requireAtJwt: true }), plain)).toBe(401);
    expect(lines.at(-1)!.refused).toBe("type");
    expect(await status(door({ requireAtJwt: true }), typed)).toBe(200);
  });
  it("with no resolver serves the list and an API key, and answers a token's tool call with 503", async () => {
    const theDoor = door({ resolver: undefined });
    const token = await mint();
    const listed = await theDoor.fetch(post(legacy("tools/list"), { authorization: `Bearer ${token}` }));
    expect(listed.status).toBe(200);
    await listed.text();
    const called = await theDoor.fetch(post(legacy("tools/call", call("get_prices_and_limits")), { authorization: `Bearer ${token}` }));
    expect(called.status).toBe(503);
    expect((await called.json()) as JsonObject).toMatchObject({ error: { message: DOOR_TEXTS.no_resolver } });
    expect(lines.at(-1), "the log names which of the door's own answers it was").toMatchObject({ status: 503, answer: "no_resolver", auth: "token", sub: "person-1", tool: "get_prices_and_limits" });
    expect(lines.at(-1)!.unavailable, "the issuer was reached").toBeUndefined();
    expect(apiCalls()).toEqual([]);
    const byKey = await theDoor.fetch(post(legacy("tools/call", call("get_prices_and_limits")), { authorization: `Bearer ${fresh("key-")}` }));
    expect(byKey.status).toBe(200);
    await byKey.text();
  });
});

describe("the issuer's metadata at an address inside the network", () => {
  const insideDoor = (extra: Partial<DoorSettings> = {}) => door({ issuerMetadataUrl: INSIDE_METADATA, introspection: introspectionClient, ...extra });
  const issuerCalls = () => sent.filter(entry => !entry.url.startsWith(`${MOCK}/`)).map(entry => entry.url);

  it("reads the metadata there and the keys at the start, and follows the keys and each introspection where that metadata names them", async () => {
    const theDoor = insideDoor();
    await theDoor.start();
    expect(issuerCalls()).toEqual([INSIDE_METADATA, inside(KEYS_AT)]);
    const token = await mint();
    for (const body of [legacy("tools/list"), legacy("tools/call", call("get_prices_and_limits"))]) {
      const answer = await theDoor.fetch(post(body, { authorization: `Bearer ${token}` }));
      expect(answer.status).toBe(200);
      await answer.text();
    }
    expect(issuerCalls(), "no call went to the public name, the keys were read once, and the tool call alone asked whether the token is active").toEqual([INSIDE_METADATA, inside(KEYS_AT), inside(INTROSPECTION_AT)]);
    expect(apiCalls().length).toBeGreaterThanOrEqual(1);
  });
  it("passes a token whose iss is the issuer's name, and refuses one whose iss is the inside address", async () => {
    const theDoor = insideDoor();
    const status = async (token: string) => {
      const answer = await theDoor.fetch(post(legacy("tools/list"), { authorization: `Bearer ${token}` }));
      await answer.text();
      return answer.status;
    };
    expect(await status(await mint())).toBe(200);
    expect(await status(await mint({ claims: { iss: INSIDE } }))).toBe(401);
    expect(lines.at(-1)!.refused).toBe("issuer");
  });
  it("names the issuer by its own name in the document, and the inside address nowhere", async () => {
    const answer = await insideDoor().fetch(new Request(DOCUMENT));
    const text = await answer.text();
    expect((JSON.parse(text) as JsonObject)["authorization_servers"]).toEqual([ISSUER]);
    expect(text).not.toContain("inside.test");
  });
  it("stops the start if the metadata's issuer is not the issuer's name letter for letter", async () => {
    for (const issuer of [INSIDE, `${ISSUER}/`, "https://auth.test/realms/other"]) {
      metadataDocument = { issuer, jwks_uri: inside(KEYS_AT), introspection_endpoint: inside(INTROSPECTION_AT) };
      await expect(insideDoor().start(), issuer).rejects.toMatchObject({ subject: "issuer", problem: "another_issuer" });
    }
    metadataDocument = { issuer: INSIDE, jwks_uri: KEYS_AT };
    await expect(door().start(), "without the setting too").rejects.toMatchObject({ subject: "issuer", problem: "another_issuer" });
  });
  it("stops the start, naming the member, for an endpoint that is missing, or in plain http at another origin than the metadata's", async () => {
    const elsewhere = "http://other.inside.test:8080/realms/labs/protocol/openid-connect/certs";
    const cases: [object, string, string][] = [
      [{ issuer: ISSUER, jwks_uri: elsewhere, introspection_endpoint: inside(INTROSPECTION_AT) }, "jwks_uri", "endpoint_not_allowed"],
      [{ issuer: ISSUER, jwks_uri: inside(KEYS_AT).replace(":8080", ":8081"), introspection_endpoint: inside(INTROSPECTION_AT) }, "jwks_uri", "endpoint_not_allowed"],
      [{ issuer: ISSUER, jwks_uri: "not a URL", introspection_endpoint: inside(INTROSPECTION_AT) }, "jwks_uri", "endpoint_not_allowed"],
      [{ issuer: ISSUER, introspection_endpoint: inside(INTROSPECTION_AT) }, "jwks_uri", "not_in_metadata"],
      [{ issuer: ISSUER, jwks_uri: inside(KEYS_AT), introspection_endpoint: elsewhere }, "introspection_endpoint", "endpoint_not_allowed"],
      [{ issuer: ISSUER, jwks_uri: inside(KEYS_AT) }, "introspection_endpoint", "not_in_metadata"],
    ];
    for (const [document, subject, problem] of cases) {
      metadataDocument = document;
      let error: unknown;
      await insideDoor().start().catch(caught => (error = caught));
      expect(error, JSON.stringify(document)).toBeInstanceOf(StartError);
      expect(error).toMatchObject({ subject, problem });
    }
    expect(issuerCalls().every(url => url === INSIDE_METADATA), "nothing was followed from metadata that stops the start").toBe(true);
    metadataDocument = { issuer: ISSUER, jwks_uri: inside(KEYS_AT) };
    await expect(door().start(), "without the setting, an endpoint in plain http is not taken").rejects.toMatchObject({ subject: "jwks_uri", problem: "endpoint_not_allowed" });
  });
  it("takes an https endpoint as the metadata names it, also at another host than the issuer's", async () => {
    metadataDocument = { issuer: ISSUER, jwks_uri: KEYS_AT, introspection_endpoint: INTROSPECTION_AT };
    await insideDoor().start();
    expect(issuerCalls()).toEqual([INSIDE_METADATA, KEYS_AT]);
  });
  it("stops the start when the keys cannot be read, so that a setting that leads nowhere does not wait for the first sign in", async () => {
    keysDown = true;
    await expect(insideDoor().start()).rejects.toMatchObject({ subject: "jwks_uri", problem: "no_keys" });
    await expect(door().start()).rejects.toMatchObject({ subject: "jwks_uri", problem: "no_keys" });
  });
  it("stops the start when the issuer does not answer, naming the setting that was asked", async () => {
    issuerDown = true;
    await expect(insideDoor().start()).rejects.toMatchObject({ subject: "MCP_ISSUER_METADATA_URL", problem: "unreadable" });
    await expect(door().start()).rejects.toMatchObject({ subject: "MCP_ISSUER", problem: "unreadable" });
  });
});

describe("an API key", () => {
  it("is passed to the API as it is, and the issuer is never asked", async () => {
    const theDoor = door();
    const key = fresh("gc-");
    for (const era of ["legacy", "modern"] as const) {
      sent = [];
      const result = await (await connect(theDoor, era, key)).callTool(call("get_prices_and_limits"));
      expect(result.isError).toBeFalsy();
      expect(apiCalls().length).toBeGreaterThanOrEqual(1);
      for (const entry of apiCalls()) expect(entry.headers.get("authorization")).toBe(`Bearer ${key}`);
      expect(sent.filter(entry => entry.url.startsWith("https://auth.test/"))).toEqual([]);
    }
  });
});

describe("the origin", () => {
  it("answers an origin outside the list with 403 before any credential is read, and serves one in the list", async () => {
    const theDoor = door();
    for (const origin of ["https://evil.test", "null", "https://host.test:8443", "http://host.test"]) {
      const answer = await theDoor.fetch(post(legacy("tools/list"), { origin, authorization: `Bearer ${await mint()}` }));
      expect(answer.status, origin).toBe(403);
      expect((await answer.json()) as JsonObject).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: DOOR_TEXTS.origin_not_allowed }, id: null });
    }
    expect(sent, "a refused origin asks no issuer").toEqual([]);
    const key = { authorization: `Bearer ${fresh("gc-")}` };
    const allowed = await theDoor.fetch(post(legacy("tools/list"), { origin: ALLOWED_ORIGIN, ...key }));
    expect(allowed.status).toBe(200);
    expect((await theDoor.fetch(post(legacy("tools/list"), key))).status, "no origin, as from a host that is no browser").toBe(200);
    expect((await theDoor.fetch(post(legacy("tools/list"), { origin: "https://evil.test" }))).status, "an origin outside the list is refused before a missing credential is").toBe(403);
  });
});

describe("the log", () => {
  it("writes one line for each request, with sub and azp, the tool and the API's request id, and never a token, a key or an argument", async () => {
    const inner = door();
    let requests = 0;
    const theDoor: RemoteDoor = { start: () => inner.start(), fetch: (request, connection) => (requests++, inner.fetch(request, connection)), close: () => inner.close() };
    const token = await mint();
    const query = fresh("a question nobody else asks ");
    await (await connect(theDoor, "modern", token)).callTool(call("web_search", { query }));
    const key = fresh("gc-");
    await (await connect(theDoor, "legacy", key)).callTool(call("get_prices_and_limits"));
    const refusedToken = await mint({ claims: { aud: "https://api.test" } });
    await (await theDoor.fetch(post(legacy("tools/list"), { authorization: `Bearer ${refusedToken}` }))).text();
    await (await theDoor.fetch(post(legacy("tools/list")))).text();
    expect(lines.at(-1), "a request without a credential has its line too, with no method, since its body is not read").toMatchObject({ auth: "none", status: 401 });
    await (await theDoor.fetch(post(legacy("Bearer-text-of-a-client"), { authorization: `Bearer ${key}` }))).text();
    const searched = lines.find(line => line.tool === "web_search")!;
    expect(searched).toMatchObject({ route: "mcp", http_method: "POST", method: "tools/call", auth: "token", sub: "person-1", azp: "host-1", status: 200 });
    expect(searched.request_id).toMatch(/^req_/);
    expect(searched.answer, "a request that the protocol answered has no name of an answer of the door").toBeUndefined();
    expect(new Date(searched.time).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(searched.duration_ms).toBeGreaterThanOrEqual(0);
    expect(lines.find(line => line.auth === "key" && line.method === "tools/call")).toMatchObject({ tool: "get_prices_and_limits", status: 200 });
    expect(lines.at(-1)!.method, "a method outside the protocol is not written as the client wrote it").toBe("other");
    expect(requests).toBeGreaterThan(4);
    expect(lines.length, "one line for each request that reached the door").toBe(requests);
    const text = JSON.stringify(lines);
    for (const secret of [token, refusedToken, key, standInKey, query]) expect(text).not.toContain(secret);
  });
});

describe("stopping", () => {
  it("takes no new request, lets a running call end, then closes", async () => {
    apiDelayMs = 400;
    const theDoor = door();
    const key = fresh("gc-");
    const running = theDoor.fetch(post(legacy("tools/call", call("get_prices_and_limits")), { authorization: `Bearer ${key}` }));
    while (apiCalls().length === 0) await sleep(5);
    let closed = false;
    const closing = theDoor.close().then(() => (closed = true));
    const late = await theDoor.fetch(post(legacy("tools/list")));
    expect(late.status).toBe(503);
    expect((await late.json()) as JsonObject).toMatchObject({ error: { message: DOOR_TEXTS.closing } });
    expect(closed).toBe(false);
    const answer = await running;
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("request_id");
    await closing;
    expect(closed).toBe(true);
  });
  // The server announces no change of its list, so the protocol's handler ends a stream of changes at once.
  // If the server ever announces changes, such a stream stays open: this test then fails, and a stop would wait for the stream.
  it("ends a stream of changes at once, since the server announces none, so a stop waits for no stream", async () => {
    const theDoor = door();
    const listen = await theDoor.fetch(post(modern("subscriptions/listen", { notifications: { toolsListChanged: true } }), { authorization: `Bearer ${fresh("gc-")}` }));
    expect(listen.status).toBe(200);
    expect(listen.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const text = await Promise.race([listen.text(), sleep(2_000).then(() => "still open")]);
    expect(text).toContain("io.modelcontextprotocol/subscriptionId");
    expect(lines.at(-1)).toMatchObject({ method: "subscriptions/listen", status: 200 });
    await Promise.race([theDoor.close(), sleep(2_000).then(() => Promise.reject(new Error("the stop waited")))]);
  });
});

describe("the command", () => {
  let proxy: HttpServer;
  let proxyUrl: string;
  let arrived: (() => void) | undefined;
  // The issuer for the command's start, at an inside address on this machine: its metadata and its keys.
  let issuer: HttpServer;
  let issuerInside: string;
  let issuerMetadata: string;
  let issuerKeys: string;
  let issuerDocument: object = {};
  beforeAll(async () => {
    issuer = createServer((req, res) => {
      const body = req.url === "/realms/labs/.well-known/oauth-authorization-server" ? issuerDocument : req.url === "/realms/labs/protocol/openid-connect/certs" ? published : undefined;
      if (body === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    issuer.listen(0, "127.0.0.1");
    await once(issuer, "listening");
    issuerInside = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}/realms/labs`;
    issuerMetadata = `${issuerInside}/.well-known/oauth-authorization-server`;
    issuerKeys = `${issuerInside}/protocol/openid-connect/certs`;
  });
  beforeEach(() => {
    issuerDocument = { issuer: ISSUER, jwks_uri: issuerKeys };
  });
  afterAll(() => {
    issuer.close();
  });
  beforeAll(async () => {
    // A slow way to the mock, so that a call is still running when the command is told to stop.
    proxy = createServer(async (req, res) => {
      arrived?.();
      await sleep(600);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !["host", "connection", "content-length", "transfer-encoding"].includes(name))) as Record<string, string>;
      const answer = await fetch(`${MOCK}${req.url}`, { method: req.method!, headers, ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}) });
      res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json", "request-id": answer.headers.get("request-id") ?? "" });
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    proxy.close();
  });

  // Each command that a test starts. A test that fails before its command has ended must leave no process behind.
  const started: ReturnType<typeof spawn>[] = [];
  afterEach(() => {
    for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  function start(env: Record<string, string>) {
    const child = spawn(process.execPath, ["--import", "tsx", "src/bin.ts", "--http"], {
      cwd: ROOT,
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: process.env["TMPDIR"] ?? "", ...env },
    });
    started.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += String(chunk)));
    child.stderr.on("data", chunk => (stderr += String(chunk)));
    return { child, out: () => stdout, err: () => stderr };
  }

  it("stops on SIGTERM only after the running call has ended, and exits with 0", async () => {
    const { child, out } = start({
      PORT: "0", HOST: "127.0.0.1", MCP_PUBLIC_URL: "http://127.0.0.1/mcp", MCP_ISSUER: ISSUER, MCP_ISSUER_METADATA_URL: issuerMetadata, GETCLEAN_BASE_URL: proxyUrl,
      MCP_STAND_IN_API_KEY: fresh("stand-in-"),
    });
    while (!out().includes('"event":"start"')) {
      if (child.exitCode !== null) throw new Error("the command ended before it started");
      await sleep(20);
    }
    const started = JSON.parse(out().split("\n").find(line => line.includes('"event":"start"'))!) as { port: number; resolver: string };
    expect(started.resolver, "the start line names the stand-in").toBe("stand-in");
    // Asked before the stop: on a connection that the server is to keep open, it says for how long.
    const kept = (await fetch(`http://127.0.0.1:${started.port}/healthz`, { headers: { connection: "keep-alive" } })).headers.get("keep-alive");
    const inFlight = new Promise<void>(resolve => (arrived = resolve));
    const answer = fetch(`http://127.0.0.1:${started.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${fresh("gc-")}` },
      body: JSON.stringify(legacy("tools/call", call("get_prices_and_limits"))),
    });
    await inFlight;
    child.kill("SIGTERM");
    const response = await answer;
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("request_id");
    const [code] = (await once(child, "exit")) as [number | null];
    expect(kept, "the server keeps a connection longer than the 2 minutes for which a front keeps its own").toBe("timeout=125");
    expect(code).toBe(0);
    const written = out().trim().split("\n").map(line => JSON.parse(line) as { event?: string; route?: string });
    expect(written.at(-1)!.event).toBe("stop");
    expect(written.findIndex(line => line.route === "mcp")).toBeLessThan(written.length - 1);
  });
  /** Starts the command and sends it a request with a credential whose body stops before its declared end. The connection stays open. */
  const withACutBody = async () => {
    const { child, out } = start({ PORT: "0", HOST: "127.0.0.1", MCP_PUBLIC_URL: "http://127.0.0.1/mcp", MCP_ISSUER: ISSUER, MCP_ISSUER_METADATA_URL: issuerMetadata, GETCLEAN_BASE_URL: proxyUrl });
    while (!out().includes('"event":"start"')) {
      if (child.exitCode !== null) throw new Error("the command ended before it started");
      await sleep(20);
    }
    const { port } = JSON.parse(out().split("\n").find(line => line.includes('"event":"start"'))!) as { port: number };
    const socket = dial(port, "127.0.0.1");
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${fresh("gc-")}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 100000\r\n\r\n{"jsonrpc":`);
    await sleep(300);
    const lines = () => out().trim().split("\n").map(line => JSON.parse(line) as { event?: string; route?: string; gone?: boolean; status?: number });
    return { child, socket, lines };
  };
  it("stops at once on SIGTERM when a request's body has not arrived whole: such a request is no call in work", async () => {
    const { child, socket, lines } = await withACutBody();
    try {
      const asked = performance.now();
      child.kill("SIGTERM");
      const [code, signal] = (await once(child, "exit")) as [number | null, string | null];
      expect([code, signal]).toEqual([0, null]);
      expect(performance.now() - asked, "ms from the signal to the end").toBeLessThan(3_000);
      expect(lines().at(-1)!.event).toBe("stop");
      expect(lines().filter(line => line.route === "mcp")).toEqual([expect.objectContaining({ gone: true })]);
    } finally {
      socket.destroy();
    }
  }, 30_000);
  it("writes a line for a request whose sender left before its body had arrived, and counts it as ended", async () => {
    const { child, socket, lines } = await withACutBody();
    socket.destroy();
    for (let waited = 0; waited < 100 && !lines().some(line => line.route === "mcp"); waited++) await sleep(20);
    const line = lines().find(one => one.route === "mcp")!;
    expect(line).toMatchObject({ route: "mcp", gone: true });
    expect(line.status, "no answer was sent, so the line names no status").toBeUndefined();
    child.kill("SIGTERM");
    const [code] = (await once(child, "exit")) as [number | null];
    expect(code).toBe(0);
    expect(lines().at(-1)!.event).toBe("stop");
  }, 30_000);
  it("stops at once on SIGTERM while the start still waits for the issuer, and exits with 0", async () => {
    // An issuer that takes the question and never answers it.
    let arrivedAtIssuer = () => {};
    const waits = new Promise<void>(resolve => (arrivedAtIssuer = resolve));
    const silent = createServer(() => arrivedAtIssuer());
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    try {
      const { child, out } = start({
        PORT: "0", HOST: "127.0.0.1", MCP_PUBLIC_URL: "http://127.0.0.1/mcp", MCP_ISSUER: ISSUER,
        MCP_ISSUER_METADATA_URL: `http://127.0.0.1:${(silent.address() as AddressInfo).port}/metadata`,
      });
      await waits;
      const asked = performance.now();
      child.kill("SIGTERM");
      const [code, signal] = (await once(child, "exit")) as [number | null, string | null];
      expect([code, signal], "the command ended by itself, with 0, and was not ended by the signal").toEqual([0, null]);
      expect(performance.now() - asked, "ms from the signal to the end").toBeLessThan(2_000);
      expect(out().trim().split("\n").map(line => (JSON.parse(line) as { event?: string }).event)).toEqual(["stop"]);
    } finally {
      silent.closeAllConnections();
      silent.close();
    }
  });
  it("stops the start on a wrong setting with one line on stderr that names the variable and never its value", async () => {
    const value = `ftp://${fresh("value-")}.test/mcp`;
    const { child, out, err } = start({ MCP_PUBLIC_URL: value, MCP_ISSUER: ISSUER });
    const [code] = (await once(child, "exit")) as [number | null];
    expect(code).toBe(1);
    expect(err().trimEnd().split("\n")).toEqual([`getclean-mcp: MCP_PUBLIC_URL ${START_TEXTS.not_https}`]);
    expect(START_TEXTS.not_https).toBe("has to be an https URL. Plain http is taken only for this machine itself.");
    expect(err() + out()).not.toContain(value);
    expect(out()).toBe("");
  });
  it("stops the start with one line that names the member or the variable, when the issuer's metadata cannot be used", async () => {
    const env = { PORT: "0", HOST: "127.0.0.1", MCP_PUBLIC_URL: "http://127.0.0.1/mcp", MCP_ISSUER: ISSUER };
    const cases: [object, Record<string, string>, string][] = [
      [{ issuer: "https://auth.test/realms/other", jwks_uri: issuerKeys }, { MCP_ISSUER_METADATA_URL: issuerMetadata }, `getclean-mcp: issuer ${START_TEXTS.another_issuer}`],
      [{ issuer: ISSUER, jwks_uri: "http://other.test/certs" }, { MCP_ISSUER_METADATA_URL: issuerMetadata }, `getclean-mcp: jwks_uri ${START_TEXTS.endpoint_not_allowed}`],
      [{ issuer: ISSUER, jwks_uri: `${issuerInside}/no-keys-here` }, { MCP_ISSUER_METADATA_URL: issuerMetadata }, `getclean-mcp: jwks_uri ${START_TEXTS.no_keys}`],
      [{ issuer: ISSUER, jwks_uri: issuerKeys }, { MCP_ISSUER_METADATA_URL: `${issuerInside}/nothing-here` }, `getclean-mcp: MCP_ISSUER_METADATA_URL ${START_TEXTS.unreadable}`],
    ];
    for (const [document, setting, line] of cases) {
      issuerDocument = document;
      const { child, out, err } = start({ ...env, ...setting });
      const [code] = (await once(child, "exit")) as [number | null];
      expect(code, line).toBe(1);
      expect(err().trimEnd().split("\n")).toEqual([line]);
      expect(out(), "no start line").toBe("");
    }
  });
});

describe("the settings", () => {
  const base = { MCP_PUBLIC_URL: PUBLIC, MCP_ISSUER: ISSUER };
  it("takes the server's own address in each plain form", () => {
    for (const address of ["https://mcp.test/mcp", "https://mcp.test/", "https://mcp.test", "https://mcp.test/a-b_c.d~e/mcp/", "https://mcp.test:8443/v1/mcp", "http://127.0.0.1:8080/mcp", "http://[::1]:8080/mcp", "https://xn--mnchen-3ya.test/mcp"]) {
      expect(remoteSettings({ ...base, MCP_PUBLIC_URL: address }).publicUrl, address).toBe(address);
    }
    // The issuer's address is the issuer's own and stands in no command: it keeps the wider rule.
    expect(remoteSettings({ ...base, MCP_ISSUER: "https://auth.test/realms/a%20b" }).issuer).toBe("https://auth.test/realms/a%20b");
  });
  it("has its defaults", () => {
    expect(remoteSettings(base)).toEqual({ port: 8080, host: "127.0.0.1", publicUrl: PUBLIC, issuer: ISSUER, allowedOrigins: [], anonymousPerMinute: 600, signedInPerMinute: 600, trustProxy: false, requireAtJwt: false });
  });
  it("reads every setting", () => {
    const secret = fresh("");
    const settings = remoteSettings({
      ...base, PORT: "9000", HOST: "0.0.0.0", MCP_ISSUER_METADATA_URL: INSIDE_METADATA, MCP_ALLOWED_ORIGINS: "https://a.test, https://b.test:8443", MCP_INTROSPECTION_CLIENT_ID: "getclean-mcp",
      MCP_INTROSPECTION_CLIENT_SECRET: secret, MCP_STAND_IN_API_KEY: standInKey, MCP_ANONYMOUS_PER_MINUTE: "30", MCP_SIGNED_IN_PER_MINUTE: "90", MCP_TRUST_PROXY: "1", MCP_REQUIRE_AT_JWT: "true", GETCLEAN_BASE_URL: MOCK,
    });
    expect(settings).toEqual({
      port: 9000, host: "0.0.0.0", publicUrl: PUBLIC, issuer: ISSUER, issuerMetadataUrl: INSIDE_METADATA, allowedOrigins: ["https://a.test", "https://b.test:8443"],
      introspection: { clientId: "getclean-mcp", clientSecret: secret }, standInApiKey: standInKey, anonymousPerMinute: 30, signedInPerMinute: 90, trustProxy: true, requireAtJwt: true, apiBaseUrl: MOCK,
    });
  });
  const wrong: [Record<string, string>, string, string][] = [
    [{ MCP_PUBLIC_URL: "" }, "MCP_PUBLIC_URL", "missing"],
    [{ MCP_ISSUER: "" }, "MCP_ISSUER", "missing"],
    [{ MCP_PUBLIC_URL: "mcp.test/mcp" }, "MCP_PUBLIC_URL", "not_a_url"],
    [{ MCP_PUBLIC_URL: "http://mcp.test/mcp" }, "MCP_PUBLIC_URL", "not_https"],
    [{ MCP_ISSUER: "https://auth.test/realms/labs?x=1" }, "MCP_ISSUER", "not_plain"],
    [{ MCP_ISSUER: "https://user:pass@auth.test/realms/labs" }, "MCP_ISSUER", "not_plain"],
    [{ MCP_PUBLIC_URL: "https://MCP.test/mcp" }, "MCP_PUBLIC_URL", "not_canonical"],
    // The server's own address stands in links and in commands for a shell: nothing in it is more than a name.
    [{ MCP_PUBLIC_URL: "https://mcp.test//elsewhere.test/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_PUBLIC_URL: "https://mcp.test/$(id)/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_PUBLIC_URL: "https://mcp.test/a;b/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_PUBLIC_URL: "https://mcp.test/a|b&c/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_PUBLIC_URL: "https://mcp.test/a%20b/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_PUBLIC_URL: "https://mcp.test/it's/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_PUBLIC_URL: "https://a`id`.test/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_PUBLIC_URL: "https://a$b.test/mcp" }, "MCP_PUBLIC_URL", "not_a_plain_address"],
    [{ MCP_ALLOWED_ORIGINS: "https://a.test/path" }, "MCP_ALLOWED_ORIGINS", "not_an_origin"],
    [{ MCP_ALLOWED_ORIGINS: "null" }, "MCP_ALLOWED_ORIGINS", "not_an_origin"],
    [{ PORT: "70000" }, "PORT", "not_a_port"],
    [{ MCP_ANONYMOUS_PER_MINUTE: "0" }, "MCP_ANONYMOUS_PER_MINUTE", "not_a_count"],
    [{ MCP_TRUST_PROXY: "yes" }, "MCP_TRUST_PROXY", "not_on_or_off"],
    [{ MCP_INTROSPECTION_CLIENT_ID: "getclean-mcp" }, "MCP_INTROSPECTION_CLIENT_SECRET", "needs_its_pair"],
    [{ MCP_INTROSPECTION_CLIENT_SECRET: "a-secret-value" }, "MCP_INTROSPECTION_CLIENT_ID", "needs_its_pair"],
    [{ GETCLEAN_BASE_URL: "ftp://api.test" }, "GETCLEAN_BASE_URL", "not_a_url"],
    [{ GETCLEAN_BASE_URL: "http://api.inside.test:8080" }, "GETCLEAN_BASE_URL", "api_not_https"],
    [{ GETCLEAN_BASE_URL: "http://api.inside.test:8080", GETCLEAN_API_INSIDE_NETWORK: "false" }, "GETCLEAN_BASE_URL", "api_not_https"],
    [{ MCP_SIGNED_IN_PER_MINUTE: "0" }, "MCP_SIGNED_IN_PER_MINUTE", "not_a_count"],
    [{ MCP_ISSUER_METADATA_URL: "ftp://signin.inside.test/realms/labs" }, "MCP_ISSUER_METADATA_URL", "not_a_url"],
    [{ MCP_ISSUER_METADATA_URL: `${INSIDE_METADATA}?x=1` }, "MCP_ISSUER_METADATA_URL", "not_plain"],
    [{ MCP_ISSUER_METADATA_URL: "http://SIGNIN.inside.test:8080/realms/labs" }, "MCP_ISSUER_METADATA_URL", "not_canonical"],
  ];
  for (const [change, variable, problem] of wrong) {
    it(`refuses ${JSON.stringify(change)}, naming ${variable} and not the value`, () => {
      let error: unknown;
      try {
        remoteSettings({ ...base, ...change });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(StartError);
      expect(error).toMatchObject({ subject: variable, problem });
      for (const value of Object.values(change)) if (value !== "") expect((error as Error).message).not.toContain(value);
    });
  }
  it("takes plain http for the inside address on any host, as an address inside the network", () => {
    expect(remoteSettings({ ...base, MCP_ISSUER_METADATA_URL: INSIDE_METADATA }).issuerMetadataUrl).toBe(INSIDE_METADATA);
  });
  it("takes plain http for the API on another host only where the setting says that the way lies inside a trusted network", () => {
    expect(remoteSettings({ ...base, GETCLEAN_BASE_URL: "http://api.inside.test:8080", GETCLEAN_API_INSIDE_NETWORK: "true" }).apiBaseUrl).toBe("http://api.inside.test:8080");
    expect(remoteSettings({ ...base, GETCLEAN_BASE_URL: "https://api.test" }).apiBaseUrl).toBe("https://api.test");
    expect(remoteSettings({ ...base, GETCLEAN_BASE_URL: "http://127.0.0.1:8787" }).apiBaseUrl).toBe("http://127.0.0.1:8787");
  });
  it("allows plain http only on the machine itself", () => {
    expect(remoteSettings({ MCP_PUBLIC_URL: "http://127.0.0.1:8080/mcp", MCP_ISSUER: "http://localhost:8180/realms/labs" }).issuer).toBe("http://localhost:8180/realms/labs");
  });
});
