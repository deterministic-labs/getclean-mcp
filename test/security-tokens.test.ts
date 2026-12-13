// Requests that carry a token, and the load that one token can put on the sign in server. From a security review
// on 2026-12-13. The sign in server and the API are answered by this file; nothing leaves the process.
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { createRemoteDoor, SCOPES, standInResolver, type DoorSettings } from "../src/remote.js";
import { metadataAddress } from "../src/token.js";

const ISSUER = "https://auth.test/realms/labs";
const PUBLIC = "https://mcp.test/mcp";
const KEYS_AT = "https://auth.test/realms/labs/certs";
const INTROSPECTION_AT = "https://auth.test/realms/labs/introspect";
const API = "http://api.stub.test";

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let pair: KeyPair;
let published: object;
beforeAll(async () => {
  pair = await generateKeyPair("ES256");
  published = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "es", alg: "ES256", use: "sig" }] };
});

const mint = (claims: Record<string, unknown>) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: ISSUER, aud: PUBLIC, scope: SCOPES.join(" "), iat: now, exp: now + 900, ...claims }).setProtectedHeader({ alg: "ES256", typ: "JWT", kid: "es" }).sign(pair.privateKey);
};

interface Seen { url: string; method: string; key: string | null }
function world(extra: Partial<DoorSettings> = {}) {
  const seen: Seen[] = [];
  const outbound: typeof fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    seen.push({ url: request.url, method: request.method, key: request.headers.get("idempotency-key") });
    if (request.url === metadataAddress(ISSUER)) return Response.json({ issuer: ISSUER, jwks_uri: KEYS_AT, introspection_endpoint: INTROSPECTION_AT });
    if (request.url === KEYS_AT) return Response.json(published);
    if (request.url === INTROSPECTION_AT) return Response.json({ active: true });
    if (request.url.endsWith("/v1/search")) return Response.json({ id: "srch_1", outcome: { kind: "delivered" }, candidates: [], request_id: "req_1" }, { status: 201 });
    return Response.json({}, { status: 200 });
  };
  const door = createRemoteDoor({ publicUrl: PUBLIC, issuer: ISSUER, apiBaseUrl: API, fetch: outbound, log: () => {}, resolver: standInResolver("gc-stand-in"), ...extra });
  const send = async (token: string, body: object) => {
    const answer = await door.fetch(new Request(PUBLIC, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }));
    await answer.text();
    return answer.status;
  };
  return { door, seen, send };
}

describe("the sign in server's load from one token", () => {
  it("asks the issuer at most 120 times when one token sends 300 requests in one minute", async () => {
    const { seen, send } = world({ introspection: { clientId: "getclean-mcp", clientSecret: "a-test-secret" }, now: () => 1_800_000_000_000 });
    const token = await mint({ sub: "person-1", azp: "host-1", exp: 1_800_000_900 });
    const statuses: number[] = [];
    for (let index = 0; index < 300; index++) statuses.push(await send(token, { jsonrpc: "2.0", id: index, method: "tools/list" }));
    const asked = seen.filter(entry => entry.url === INTROSPECTION_AT).length;
    console.log(`300 lists with one token: ${statuses.filter(status => status === 200).length} served, ${statuses.filter(status => status === 429).length} refused with 429; the issuer was asked ${asked} times`);
    expect(asked).toBeLessThanOrEqual(120);
  });
});
