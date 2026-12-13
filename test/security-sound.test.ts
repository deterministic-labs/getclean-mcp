// Attacks that a security review tried on 2026-12-13 and that the server withstood. Each test holds one of them.
// The sign in server and the API are answered by this file; nothing leaves the process.
import { createSign, generateKeyPairSync, type KeyObject as NodeKeyObject } from "node:crypto";
import { base64url, exportJWK, generateKeyPair, SignJWT, type JWTHeaderParameters } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { createRemoteDoor, SCOPES, standInResolver, type DoorSettings } from "../src/remote.js";
import { remoteSettings } from "../src/remote-settings.js";
import { metadataAddress } from "../src/token.js";

const ISSUER = "https://auth.test/realms/labs";
const PUBLIC = "https://mcp.test/mcp";
const KEYS_AT = "https://auth.test/realms/labs/certs";
const INTROSPECTION_AT = "https://auth.test/realms/labs/introspect";
const API = "http://api.stub.test";

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let es: KeyPair;
let attacker: KeyPair;
let weakRsa: { publicKey: NodeKeyObject; privateKey: NodeKeyObject };
let published: { keys: object[] };
beforeAll(async () => {
  es = await generateKeyPair("ES256");
  attacker = await generateKeyPair("ES256");
  weakRsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
  published = {
    keys: [
      { ...(await exportJWK(es.publicKey)), kid: "es", alg: "ES256", use: "sig" },
      { ...(await exportJWK(weakRsa.publicKey)), kid: "weak", alg: "RS256", use: "sig" },
    ],
  };
});

const now = () => Math.floor(Date.now() / 1000);
const claims = (extra: Record<string, unknown> = {}) => ({ iss: ISSUER, aud: PUBLIC, sub: "6f1c2a3e-0000-4000-8000-000000000001", azp: "host-1", scope: SCOPES.join(" "), iat: now(), exp: now() + 900, ...extra });
const mint = (extra: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: CryptoKey | KeyObject = es.privateKey) =>
  new SignJWT(claims(extra)).setProtectedHeader({ alg: "ES256", typ: "JWT", kid: "es", ...header } as JWTHeaderParameters).sign(key);
type KeyObject = Parameters<SignJWT["sign"]>[0];

/** A compact token signed by hand, for headers and keys that the library refuses to sign with. */
async function byHand(header: Record<string, unknown>, alg: "ES256" | "RS256"): Promise<string> {
  const input = `${base64url.encode(JSON.stringify(header))}.${base64url.encode(JSON.stringify(claims()))}`;
  if (alg === "RS256") return `${input}.${base64url.encode(createSign("RSA-SHA256").update(input).sign(weakRsa.privateKey))}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, es.privateKey as CryptoKey, new TextEncoder().encode(input));
  return `${input}.${base64url.encode(new Uint8Array(signature))}`;
}

interface Seen { url: string; method: string; headers: Headers; body: string }
function world(extra: Partial<DoorSettings> = {}, introspection: () => Response = () => Response.json({ active: true })) {
  const seen: Seen[] = [];
  const outbound: typeof fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    seen.push({ url: request.url, method: request.method, headers: new Headers(request.headers), body: request.method === "GET" ? "" : await request.clone().text() });
    if (request.url === metadataAddress(ISSUER)) return Response.json({ issuer: ISSUER, jwks_uri: KEYS_AT, introspection_endpoint: INTROSPECTION_AT });
    if (request.url === KEYS_AT) return Response.json(published);
    if (request.url === INTROSPECTION_AT) return introspection();
    if (request.url.startsWith(`${API}/`)) return Response.json({ id: "cnt_1", outcome: { kind: "delivered" }, request_id: "req_1" }, { status: 200, headers: { "request-id": "req_1" } });
    throw new TypeError(`no answer for ${request.url}`);
  };
  const door = createRemoteDoor({ publicUrl: PUBLIC, issuer: ISSUER, apiBaseUrl: API, fetch: outbound, log: () => {}, resolver: standInResolver("gc-stand-in"), ...extra });
  const send = async (body: unknown, headers: Record<string, string> = {}) => {
    const answer = await door.fetch(new Request(PUBLIC, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }));
    return { status: answer.status, challenge: answer.headers.get("www-authenticate"), text: await answer.text() };
  };
  const apiCalls = () => seen.filter(entry => entry.url.startsWith(`${API}/`));
  return { door, seen, send, apiCalls };
}
const legacy = (method: string, params?: object, id: number | null = 1) => ({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) });
const call = (name: string, args: object = {}) => legacy("tools/call", { name, arguments: args });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("tokens that are refused, beyond the 14 of remote.mock.test.ts", () => {
  const cases: [string, () => Promise<string>][] = [
    ["nbf in the future", () => mint({ nbf: now() + 600 })],
    ["exp as a string", () => mint({ exp: String(now() + 900) })],
    ["an audience with a trailing slash", () => mint({ aud: `${PUBLIC}/` })],
    ["an audience with the host in capitals", () => mint({ aud: "https://MCP.test/mcp" })],
    ["a header jwk of the attacker's own key", async () => mint({}, { kid: "attacker", jwk: await exportJWK(attacker.publicKey) }, attacker.privateKey)],
    ["a header jku that points at the attacker's keys", () => mint({}, { kid: "attacker", jku: "https://attacker.test/keys" }, attacker.privateKey)],
    ["a crit header that this server does not know", () => byHand({ alg: "ES256", kid: "es", crit: ["x-unknown"], "x-unknown": true }, "ES256")],
    ["RS256 with a published key of 1024 bits", () => byHand({ alg: "RS256", kid: "weak" }, "RS256")],
    ["HS256 keyed with the bytes of the published key", async () => {
      const secret = new TextEncoder().encode(JSON.stringify(published.keys[0]));
      return new SignJWT(claims()).setProtectedHeader({ alg: "HS256", kid: "es" }).sign(secret);
    }],
    ["a token of another kind from this issuer, signed right, for another audience", () => mint({ aud: "https://api.getclean.ai", typ: "ID" })],
  ];
  for (const [name, make] of cases) {
    it(`refuses ${name}, and calls neither the API nor another address`, async () => {
      const { seen, send, apiCalls } = world();
      const answer = await send(call("get_prices_and_limits"), bearer(await make()));
      // A key of 1024 bits makes the library throw an error of no class of its own: the door answers it 503, as when
      // the issuer cannot be reached. Every other case is 401 invalid_token.
      if (name.includes("1024")) expect(answer.status).toBe(503);
      else {
        expect(answer.status).toBe(401);
        expect(answer.challenge).toContain('error="invalid_token"');
      }
      expect(apiCalls()).toEqual([]);
      expect(seen.every(entry => entry.url === metadataAddress(ISSUER) || entry.url === KEYS_AT)).toBe(true);
    });
  }
});

describe("the token goes to its issuer and nowhere else", () => {
  it("does not follow a redirect of the introspection endpoint, and answers 503", async () => {
    const { seen, send } = world({ introspection: { clientId: "getclean-mcp", clientSecret: "s" } }, () => new Response(null, { status: 307, headers: { location: "https://attacker.test/introspect" } }));
    const token = await mint();
    const answer = await send(call("get_prices_and_limits"), bearer(token));
    expect(answer.status).toBe(503);
    expect(seen.filter(entry => entry.url.startsWith("https://attacker.test"))).toEqual([]);
    for (const entry of seen.filter(entry => entry.url !== INTROSPECTION_AT)) {
      expect(entry.body).not.toContain(token);
      for (const [, value] of entry.headers) expect(value).not.toContain(token);
    }
  });
});

describe("the scopes of a call", () => {
  it("runs no tool for a name that differs only in case, or that the remote door does not offer, and calls no API", async () => {
    const { send, apiCalls } = world();
    const none = await mint({ scope: "" });
    for (const name of ["Web_Search", "web_search ", "parse_file", "constructor", "__proto__"]) {
      const answer = await send(call(name, { query: "q", path: "/etc/hosts" }), bearer(none));
      expect(answer.status, name).toBe(200);
      expect(answer.text, name).toContain("This server has no tool of that name.");
    }
    expect(apiCalls()).toEqual([]);
  });
  it("runs no tool through another method of either era, without a credential", async () => {
    const { send, apiCalls } = world();
    const envelope = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
    for (const method of ["tasks/get", "tasks/result", "tasks/cancel", "tasks/list", "prompts/get", "resources/read", "completion/complete", "sampling/createMessage", "Tools/Call", "tools/call/"]) {
      const params = { name: "get_prices_and_limits", arguments: {}, taskId: "t1", uri: "x://y" };
      await send(legacy(method, params));
      await send({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: envelope } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": method, "mcp-name": "get_prices_and_limits" });
    }
    expect(apiCalls()).toEqual([]);
  });
  it("refuses a modern request whose Mcp-Method header names a list and whose body calls a tool, and asks the scope by the body", async () => {
    const { send, apiCalls } = world();
    const envelope = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_prices_and_limits", arguments: {}, _meta: envelope } };
    const anonymous = await send(body, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
    expect(anonymous.status).toBe(401);
    const short = await send(body, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", ...bearer(await mint({ scope: "contents:read" })) });
    expect(short.status).toBe(403);
    expect(apiCalls()).toEqual([]);
  });
  it("asks the model's scope for highlights hidden under a member named __proto__, and the tool refuses that member", async () => {
    const { send, apiCalls } = world();
    const fetchOnly = await mint({ scope: "contents:fetch" });
    const raw = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"parse_document","arguments":{"url":"https://a.example/r.pdf","__proto__":{"highlights":["q"]}}}}';
    expect((await send(raw, bearer(fetchOnly))).status).toBe(403);
    expect(apiCalls()).toEqual([]);
    const both = await mint({ scope: "contents:fetch contents:model" });
    const served = await send(raw, bearer(both));
    expect(served.status).toBe(200);
    // The protocol's parsing drops a member named __proto__ before the server's own check sees the arguments.
    const upload = apiCalls().find(entry => entry.url.endsWith("/v1/contents:upload"))!;
    expect(upload.body).toContain("https://a.example/r.pdf");
    expect(upload.body).not.toContain('name="highlights"');
  });
});

describe("an argument cannot reach another operation, or change a value that the server fixes", () => {
  it("sends an id with a slash, a dot pair, a colon or a query inside one path segment, and refuses an id of 2 dots before anything leaves", async () => {
    const { send, apiCalls } = world();
    const key = bearer("gc-test-key");
    await send(call("get_stored_contents", { contents_id: "../limits" }), key);
    await send(call("get_job", { job_id: "job_1:cancel" }), key);
    await send(call("get_section", { contents_id: "cnt_1", section_id: "s1?formats=html#x" }), key);
    await send(call("get_section", { contents_id: "cnt_1", section_id: "s1", page_token: "t&formats=html" }), key);
    const before = apiCalls().length;
    const dots = await send(call("get_stored_contents", { contents_id: ".." }), key);
    expect(apiCalls().length, "an id of 2 dots never leaves").toBe(before);
    expect(dots.status).toBe(200);
    const urls = apiCalls().map(entry => new URL(entry.url));
    const paths = urls.map(url => url.pathname);
    expect(paths).toContain("/v1/contents/..%2Flimits");
    expect(paths).toContain("/v1/jobs/job_1%3Acancel");
    expect(paths).toContain("/v1/contents/cnt_1/sections/s1%3Fformats%3Dhtml%23x");
    expect(urls.some(url => url.search.includes("page_token=t%26formats%3Dhtml"))).toBe(true);
    for (const url of urls.filter(url => url.pathname.includes("/sections/"))) expect(url.searchParams.getAll("formats")).toEqual(["markdown"]);
  });
  it("refuses an argument that would switch off a fixed value, and lowers wait_seconds to its limit", async () => {
    const { send, apiCalls } = world();
    const key = bearer("gc-test-key");
    const refused = await send(call("get_citations", { contents_id: "cnt_1", highlights: ["q"], deterministic_only: false }), key);
    expect(refused.text).toContain("unknown_field");
    const view = await send(call("web_search", { query: "q", view: "full" }), key);
    expect(view.text).toContain("unknown_field");
    await send(call("web_search", { query: "q", wait_seconds: 999 }), key);
    const search = apiCalls().find(entry => entry.url.endsWith("/v1/search"))!;
    expect(JSON.parse(search.body)).toMatchObject({ query: "q", wait_seconds: 50, view: "compact" });
  });
});

describe("what reaches a header of the answer", () => {
  it("writes a fixed challenge whatever the request holds", async () => {
    const { send } = world();
    const answer = await send(call('x", error="invalid_request", scope="admin'));
    expect(answer.status).toBe(401);
    expect(answer.challenge).toBe(`Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp", scope="${SCOPES.join(" ")}"`);
  });
});

describe("the settings", () => {
  it("refuses plain http for the public address and the issuer on another host than this machine", () => {
    expect(() => remoteSettings({ MCP_PUBLIC_URL: "http://mcp.example/mcp", MCP_ISSUER: ISSUER })).toThrow();
    expect(() => remoteSettings({ MCP_PUBLIC_URL: PUBLIC, MCP_ISSUER: "http://auth.example/realms/labs" })).toThrow();
  });
});

