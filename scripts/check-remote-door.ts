// Starts the remote door with the command given, beside a stand-in for the issuer on this machine, and asks from
// outside what a host meets: the health address, the server's own metadata document, the page for a human's browser
// with its type face, a first request without a credential in both handshakes, the list of tools in both handshakes with the protocol's own client, and a token of
// the issuer. Then it sends SIGTERM and expects the command to end with 0.
//
// The command gets the door's settings in its environment: MCP_PUBLIC_URL, MCP_ISSUER, MCP_ISSUER_METADATA_URL,
// and PORT and HOST for a command that listens on this machine itself. A container takes the 3 MCP_ settings by
// name and keeps its own port, which the caller publishes at the address of --url.
//
// Run: pnpm exec tsx scripts/check-remote-door.ts --url <the door's address> [--issuer-host <name>] <command> [arguments...]
//
// With --live and no command, it asks a door that already runs, such as a deployed one, and starts nothing:
// the health address, the metadata document with the issuer that --issuer names, the page for a human's browser
// with its type face, a first request without a credential in both handshakes, the list of tools in both handshakes, and a bearer value that is no token of the issuer.
// A door checks an API key only when a tool is called, by the API. So the list is asked for with a value in the form
// of a key, which is no key of anyone.
// Run: pnpm exec tsx scripts/check-remote-door.ts --url <the door's address> --live --issuer <the issuer's name>
//
// --public-url <address> names what the door calls itself, its MCP_PUBLIC_URL, where that differs from the address
// at which it is asked: such as on a rehearsal that is reached under another name than the one its tokens are made for.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import toolMap from "../src/tool-map.json" with { type: "json" };

const options = process.argv.slice(2);
let url: string | undefined;
let issuerHost = "127.0.0.1";
let live = false;
let liveIssuer: string | undefined;
let givenPublicUrl: string | undefined;
while (options[0]?.startsWith("--")) {
  const name = options.shift();
  if (name === "--live") live = true;
  else if (name === "--url") url = options.shift();
  else if (name === "--issuer-host") issuerHost = options.shift() ?? issuerHost;
  else if (name === "--issuer") liveIssuer = options.shift();
  else if (name === "--public-url") givenPublicUrl = options.shift();
  else url = undefined;
}
const [command, ...args] = options;
if (!url || (live ? command !== undefined || !liveIssuer : !command)) {
  console.error("usage: pnpm exec tsx scripts/check-remote-door.ts --url <the door's address> [--issuer-host <name>] <command> [arguments...]");
  console.error("   or: pnpm exec tsx scripts/check-remote-door.ts --url <the door's address> --live --issuer <the issuer's name> [--public-url <what the door calls itself>]");
  process.exit(2);
}

const door = new URL(url);
/** Where the door is asked. */
const askedAt = `${door.origin}/mcp`;
/** What the door calls itself: the resource of its metadata document and the audience of its tokens. */
const publicUrl = givenPublicUrl ?? askedAt;
const documentAt = new URL(publicUrl).origin + "/.well-known/oauth-protected-resource/mcp";
const ISSUER = liveIssuer ?? "https://issuer.invalid/realms/check";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// The stand-in for the issuer: its metadata and its keys, as an issuer that is asked inside a network answers them.
const keys = await generateKeyPair("ES256");
const published = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "check", alg: "ES256", use: "sig" }] };
let issuerOrigin = "";
const issuer = createServer((req, res) => {
  const body =
    req.url === "/realms/check/.well-known/oauth-authorization-server"
      ? { issuer: ISSUER, jwks_uri: `${issuerOrigin}/realms/check/protocol/openid-connect/certs` }
      : req.url === "/realms/check/protocol/openid-connect/certs"
        ? published
        : undefined;
  if (body === undefined) res.writeHead(404).end();
  else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
});
// A command on this machine reaches the stand-in on the loopback. A container reaches it through the machine's own address.
let child: ChildProcess | undefined;
let ended: number | null | undefined;
if (!live) {
  issuer.listen(0, issuerHost === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0");
  await once(issuer, "listening");
  issuerOrigin = `http://${issuerHost}:${(issuer.address() as AddressInfo).port}`;
  child = spawn(command!, args, {
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...process.env,
      PORT: door.port,
      HOST: "127.0.0.1",
      MCP_PUBLIC_URL: publicUrl,
      MCP_ISSUER: ISSUER,
      MCP_ISSUER_METADATA_URL: `${issuerOrigin}/realms/check/.well-known/oauth-authorization-server`,
    },
  });
  child.once("exit", code => (ended = code));
}

/** The end of the checks of a door that runs for real. */
class Live extends Error {}

const failures: string[] = [];
const check = (what: string, passed: boolean, seen?: unknown): void => {
  console.log(`${passed ? "ok  " : "FAIL"} ${what}${passed || seen === undefined ? "" : `: ${JSON.stringify(seen)}`}`);
  if (!passed) failures.push(what);
};

const token = (claims: Record<string, unknown> = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: ISSUER, aud: publicUrl, sub: "check", azp: "check", scope: "limits:read", iat: now, exp: now + 300, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: "check", typ: "JWT" })
    .sign(keys.privateKey);
};
const post = (message: object, bearer?: string) =>
  fetch(askedAt, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
  });

try {
  let healthy = false;
  for (let attempt = 0; attempt < 120 && ended === undefined && !healthy; attempt++) {
    healthy = await fetch(`${door.origin}/healthz`).then(answer => answer.status === 200, () => false);
    if (!healthy) await sleep(500);
  }
  check("the health address answers 200 within 60 seconds", healthy, ended === undefined ? "no answer" : `the command ended with ${ended}`);
  if (healthy) {
    const document = await fetch(`${door.origin}/.well-known/oauth-protected-resource/mcp`).then(answer => answer.json() as Promise<Record<string, unknown>>);
    check("the metadata document names this address as the resource and the issuer as its authorization server", document["resource"] === publicUrl && JSON.stringify(document["authorization_servers"]) === JSON.stringify([ISSUER]), document);

    // What a human's browser gets at the door's own address: a page that names the address to add, with a rule that
    // lets a browser load and run the page's own parts alone. And a browser at the protocol's address is led there.
    const asBrowser = { accept: "text/html,application/xhtml+xml" };
    const home = await fetch(`${door.origin}/`, { headers: asBrowser });
    const homeText = await home.text();
    const rule = home.headers.get("content-security-policy") ?? "";
    check(
      "a browser at the door's own address gets the page, which names this address and has its rule for a browser",
      home.status === 200 && home.headers.get("content-type") === "text/html; charset=utf-8" && homeText.includes(`<p class="code">${publicUrl}</p>`) && rule.startsWith("default-src 'none'; ") && home.headers.get("x-content-type-options") === "nosniff",
      [home.status, home.headers.get("content-type"), rule, home.headers.get("x-content-type-options")],
    );
    const faces = [...homeText.matchAll(/url\((\/fonts\/[^)]+)\)/g)].map(match => match[1]!);
    const served: [number, string | null][] = [];
    for (const path of faces) {
      const answer = await fetch(`${door.origin}${path}`);
      await answer.body?.cancel();
      served.push([answer.status, answer.headers.get("content-type")]);
    }
    check("the page's type face is served, each of its files", faces.length > 0 && served.every(([status, type]) => status === 200 && type === "font/woff2"), served);
    const led = await fetch(askedAt, { headers: asBrowser, redirect: "manual" });
    await led.body?.cancel();
    check("a browser at the protocol's address is led to the page", led.status === 303 && led.headers.get("location") === "/", [led.status, led.headers.get("location")]);

    // What a host sends first, in each handshake. Without a credential the door refuses it and says where to sign in.
    const envelope = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "check-remote-door", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
    const first = {
      current: () => fetch(askedAt, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: envelope } }) }),
      older: () => post({ method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "check-remote-door", version: "1.0.0" } } }),
    };
    for (const mode of ["current", "older"] as const) {
      const anonymous = await first[mode]();
      const challenge = anonymous.headers.get("www-authenticate") ?? "";
      await anonymous.body?.cancel();
      check(`${mode} handshake: a first request without a credential is answered 401 with the address of the metadata document`, anonymous.status === 401 && challenge.includes(`resource_metadata="${documentAt}"`), [anonymous.status, challenge]);
    }

    const expected = toolMap.tools.filter(tool => tool.doors.includes("remote")).map(tool => tool.name);
    for (const mode of ["current", "older"] as const) {
      const client = new Client({ name: "check-remote-door", version: "1.0.0" }, mode === "current" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
      await client.connect(new StreamableHTTPClientTransport(new URL(askedAt), { requestInit: { headers: { authorization: "Bearer check-remote-door-no-key-of-anyone" } } }));
      const names = (await client.listTools()).tools.map(tool => tool.name);
      await client.close();
      check(`${mode} handshake: the tools are the tool map's ${expected.length} of the remote door, listed for a credential`, JSON.stringify(names) === JSON.stringify(expected), names);
    }

    const call = { method: "tools/call", params: { name: "get_prices_and_limits", arguments: {} } };

    // A token that this issuer did not sign. On a door that runs for real, no other token can be made here.
    const stranger = await post({ method: "tools/list" }, await token());
    if (live) check("a token that the issuer did not sign is refused with 401 invalid_token", stranger.status === 401 && (stranger.headers.get("www-authenticate") ?? "").includes('error="invalid_token"'), stranger.status);
    await stranger.body?.cancel();
    if (live) throw new Live();
    check("a token of the issuer for this address is taken", stranger.status === 200, stranger.status);
    const elsewhere = await post({ method: "tools/list" }, await token({ aud: "https://elsewhere.invalid/mcp" }));
    check("a token of the issuer for another address is refused with 401 invalid_token", elsewhere.status === 401 && (elsewhere.headers.get("www-authenticate") ?? "").includes('error="invalid_token"'), elsewhere.status);
    const expired = await post({ method: "tools/list" }, await token({ exp: Math.floor(Date.now() / 1000) - 60 }));
    check("a token past its expiry is refused with 401", expired.status === 401, expired.status);
    // The door has no way from a token to an account here, so a tool call of a good token is refused by the door, and no API is called.
    const unresolved = await post(call, await token());
    check("a tool call of a good token is answered 503 where no account can be read for it", unresolved.status === 503, unresolved.status);
  }
} catch (error) {
  if (!(error instanceof Live)) check("the checks ran to their end", false, String(error));
} finally {
  if (child && ended === undefined) {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), sleep(20_000)]);
    check("the command ends with 0 within 20 seconds of SIGTERM", ended === 0, ended === undefined ? "still running" : ended);
    if (ended === undefined) child.kill("SIGKILL");
  }
  issuer.close();
}
if (failures.length > 0) process.exit(1);
