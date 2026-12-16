// The remote door: the server over HTTP, as at https://mcp.getclean.ai/mcp.
// One function in the web standard's form serves every request, and a small mount puts it on node:http.
// Before the protocol sees a request, the door checks its origin and its credential,
// and it limits the requests that carry no credential.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createMcpHandler, DEFAULT_MAX_REQUEST_BODY_SIZE, getOAuthProtectedResourceMetadataUrl, readRequestBody } from "@modelcontextprotocol/server";
import { Api, type Caller } from "./api.js";
import type { Reader } from "./clean.js";
import { createCleaner } from "./cleaner.js";
import { linkedIcons, pictureAt } from "./icons.js";
import { keyCaller } from "./local.js";
import { fontAt, page, PAGE_POLICY } from "./page.js";
import { PER_MINUTE, remoteSettings, START_TEXTS, StartError, type RemoteSettings } from "./remote-settings.js";
import { buildServer, toolMap, toolsFor } from "./server.js";
import { isTokenForm, TokenCheck, type CheckedToken, type Refusal, type Unreachable } from "./token.js";
import { REGISTRY_NAME, REPOSITORY, VERSION } from "./version.js";

/**
 * The versions of the protocol that the door answers and that the server's card names: the current revision, and the
 * older handshake's revisions back to the one that brought this transport. A test asks the door for each.
 */
export const SERVED_VERSIONS: readonly string[] = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];

/** The form of the server's card: its schema, its media type, and where it stands beside the server's address. */
const CARD_SCHEMA = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
const CARD_TYPE = "application/mcp-server-card+json";
const CARD_SUFFIX = "/server-card";

/** The 8 scopes that a human approves for this server, in the order of the consent page. A test holds them to the tool map. */
export const SCOPES: readonly string[] = ["contents:model", "contents:fetch", "search:run", "jobs:cancel", "contents:read", "jobs:read", "search:read", "limits:read"];

/** What the door itself answers in a body, where the protocol's own words do not stand. */
export const DOOR_TEXTS = {
  origin_not_allowed: "This origin is not allowed to call the server.",
  too_many_requests: "Too many requests without a credential came from this address. Retry-After says after how many seconds to ask again.",
  too_many_signed_in: "Too many requests came with this sign in. Retry-After says after how many seconds to ask again.",
  closing: "The server is stopping and takes no new request. Send the request again.",
  issuer_unavailable: "The sign in server could not be reached, so the token could not be checked. Send the request again.",
  no_resolver: "This server is not set up to serve the calls of a sign in. An API key as the bearer value works.",
  resolver_unavailable: "The account of this sign in could not be read now. Send the request again.",
  internal: "The server failed on this request. Send the request again.",
} as const;

/** The step from a checked token to the credential that the API is called with. */
export interface Resolver {
  /** Who a checked token calls as. It throws if the answer cannot be had now. */
  resolve(token: CheckedToken): Promise<Caller>;
}

/**
 * A stand-in for the control plane, which does not exist yet. It resolves every checked token to one API key,
 * so every person shares one account: it is made for a run against the mock of the API, never for real people.
 * The identity is the grant, the person and the program, so a repeated call is still told apart by its grant.
 */
export function standInResolver(apiKey: string): Resolver {
  return { resolve: async token => ({ credential: apiKey, identity: `grant:${token.sub}:${token.azp}` }) };
}

/** One line of the log. Never a token, a key, an argument or any text of a source. */
export interface LogLine {
  time: string;
  route: "mcp" | "metadata" | "health" | "card" | "icon" | "page" | "font" | "none";
  http_method: string;
  method?: string;
  tool?: string;
  auth?: "none" | "key" | "token";
  sub?: string;
  azp?: string;
  refused?: Refusal;
  unavailable?: Unreachable;
  /** Which of the door's own answers this was, where the door answered and not the protocol behind it. */
  answer?: keyof typeof DOOR_TEXTS;
  /** The one who asked left before an answer was there, so none was sent and the line has no status. */
  gone?: true;
  status?: number;
  duration_ms?: number;
  request_id?: string;
}

export interface DoorSettings {
  publicUrl: string;
  /** The issuer's public name: what a token's `iss` is compared with, and what the document names. */
  issuer: string;
  /** Where the issuer's metadata is read, if that is not the issuer's own well-known address. */
  issuerMetadataUrl?: string;
  allowedOrigins?: string[];
  introspection?: { clientId: string; clientSecret: string };
  requireAtJwt?: boolean;
  anonymousPerMinute?: number;
  /** How many requests one signed in person can send in a minute. */
  signedInPerMinute?: number;
  trustProxy?: boolean;
  apiBaseUrl?: string;
  /** With no resolver, a checked token's tool call cannot be served. */
  resolver?: Resolver;
  /** Every call that leaves the door: to the issuer and to the API. */
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: LogLine) => void;
  /** What reads a source's text to find what no reader sees. Without one the door reads in a worker of its own. */
  read?: Reader;
}

/** What the mount knows of the connection that a request came on. */
export interface Connection {
  address?: string;
}

export interface RemoteDoor {
  /** Reads the issuer's metadata once, before the door takes a request. Throws a `StartError` that names what is wrong. */
  start(): Promise<void>;
  fetch(request: Request, connection?: Connection): Promise<Response>;
  /** Takes no new request, lets the running ones end, then closes the protocol's handler. */
  close(): Promise<void>;
}

/** The largest body the door and the protocol's handler read, the handler's own default. */
const MAX_BODY = DEFAULT_MAX_REQUEST_BODY_SIZE;

/**
 * The methods of the protocol, as the schemas of the revisions 2026-07-28 and 2025-11-25 name them.
 * The log names a method only from this set, so no text that a client made up reaches it.
 */
const PROTOCOL_METHODS = new Set([
  "completion/complete", "elicitation/create", "initialize", "logging/setLevel", "notifications/cancelled",
  "notifications/elicitation/complete", "notifications/initialized", "notifications/message", "notifications/progress",
  "notifications/prompts/list_changed", "notifications/resources/list_changed", "notifications/resources/updated",
  "notifications/roots/list_changed", "notifications/subscriptions/acknowledged", "notifications/tasks/status",
  "notifications/tools/list_changed", "ping", "prompts/get", "prompts/list", "resources/list", "resources/read",
  "resources/subscribe", "resources/templates/list", "resources/unsubscribe", "roots/list", "sampling/createMessage",
  "server/discover", "subscriptions/listen", "tasks/cancel", "tasks/get", "tasks/list", "tasks/result", "tools/call", "tools/list",
]);
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"]);

const writeLine = (line: object): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

type Credential = { kind: "none" } | { kind: "malformed" } | { kind: "token"; value: string } | { kind: "key"; value: string };

/**
 * Reads the `Authorization` header. The scheme is read without regard to case.
 * A scheme other than `Bearer` is no credential here, as for a request that has none.
 * A bearer value that is empty, holds a space or holds a comma, as 2 headers joined do, is malformed.
 */
export function readCredential(header: string | null): Credential {
  if (header === null) return { kind: "none" };
  const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)(?: +(.*))?$/.exec(header);
  if (!match || match[1]!.toLowerCase() !== "bearer") return { kind: "none" };
  const value = match[2] ?? "";
  if (value === "" || /[\s,]/.test(value)) return { kind: "malformed" };
  return isTokenForm(value) ? { kind: "token", value } : { kind: "key", value };
}

/** At most a number of requests in any 60 seconds from one address, or from one person. */
export class MinuteLimit {
  private readonly seen = new Map<string, number[]>();

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number,
    private readonly maxAddresses = 100_000,
  ) {}

  /** Counts one request. Returns the seconds to wait if the address has had its number in the last 60 seconds. */
  take(address: string): number | undefined {
    const now = this.now();
    const since = now - 60_000;
    const times = this.seen.get(address) ?? [];
    this.seen.delete(address);
    while (times.length > 0 && times[0]! <= since) times.shift();
    // The map keeps the most recent address last, so the first entries are the ones to drop.
    this.seen.set(address, times);
    for (const [key, kept] of this.seen) {
      if (key !== address && (kept.length === 0 || kept[kept.length - 1]! <= since || this.seen.size > this.maxAddresses)) this.seen.delete(key);
      else break;
    }
    if (times.length >= this.perMinute) return Math.max(1, Math.ceil((times[0]! + 60_000 - now) / 1000));
    times.push(now);
    return undefined;
  }
}

/** Counts the requests that are running, so that a stop can wait for them. */
class Running {
  private count = 0;
  private waiting: (() => void)[] = [];

  begin(): () => void {
    this.count++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.count--;
      if (this.count === 0) for (const wake of this.waiting.splice(0)) wake();
    };
  }

  idle(): Promise<void> {
    return this.count === 0 ? Promise.resolve() : new Promise(resolve => this.waiting.push(resolve));
  }
}

/** What a request ends with when the one who asked has left: nothing is left to answer. */
const GONE = Symbol("gone");
const whenGone = (signal: AbortSignal): Promise<typeof GONE> =>
  new Promise(resolve => {
    if (signal.aborted) resolve(GONE);
    else signal.addEventListener("abort", () => resolve(GONE), { once: true });
  });

/** The header that every answer of the door has. */
const NO_GUESS = ["x-content-type-options", "nosniff"] as const;

/** Calls `done` once the body of a response has been read to its end, or cancelled. */
function whenDone(response: Response, done: () => void): Response {
  const source = response.body;
  if (source === null) {
    done();
    return response;
  }
  const reader = source.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          finish();
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** What one request carries from the door through the protocol to the calls of the API. The caller is never logged. */
interface RequestState {
  record: LogLine;
  caller?: Caller;
  requestId?: string;
}

interface Message {
  method?: string;
  name?: string;
  /** The arguments of a tool call, as the body has them. */
  arguments?: unknown;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The messages of a JSON-RPC body: one, or each of a batch. */
function messagesOf(body: unknown): Message[] {
  return (Array.isArray(body) ? body : [body]).filter(isPlainObject).map(message => ({
    ...(typeof message["method"] === "string" ? { method: message["method"] } : {}),
    ...(isPlainObject(message["params"]) && typeof message["params"]["name"] === "string" ? { name: message["params"]["name"] } : {}),
    ...(isPlainObject(message["params"]) ? { arguments: message["params"]["arguments"] } : {}),
  }));
}

/**
 * Reads a POST body from a copy of the request, as the protocol's handler reads it, so that the handler gets the same value.
 * A body that is too large, cannot be read or is not JSON is left to the handler, which answers it.
 */
async function readBody(request: Request): Promise<{ parsed?: { value: unknown } }> {
  if (request.method.toUpperCase() !== "POST" || request.body === null) return {};
  const copy = request.clone();
  try {
    const read = await readRequestBody(copy, MAX_BODY);
    if (read.tooLarge || read.text.length === 0) return {};
    return { parsed: { value: JSON.parse(read.text) } };
  } catch {
    return {};
  } finally {
    void copy.body?.cancel().catch(() => {});
  }
}

/**
 * Whether a call's arguments fill an argument of this name, at any level that a tool's arguments have. One that is null is left out.
 * The walk ends below those levels, so that no body can make it deep.
 */
function fills(value: unknown, name: string, depth = 0): boolean {
  if (depth > 8) return false;
  if (Array.isArray(value)) return value.some(entry => fills(entry, name, depth + 1));
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([member, inner]) => (member === name && inner !== null && inner !== undefined) || fills(inner, name, depth + 1));
}

const quoted = (value: string): string => `"${value.replaceAll(/[\\"]/g, "\\$&")}"`;

export function createRemoteDoor(settings: DoorSettings): RemoteDoor {
  const outbound = settings.fetch ?? globalThis.fetch;
  const now = settings.now ?? Date.now;
  const log = settings.log ?? writeLine;
  const allowedOrigins = settings.allowedOrigins ?? [];
  const publicUrl = new URL(settings.publicUrl);
  const mcpPath = publicUrl.pathname;
  const documentAddress = getOAuthProtectedResourceMetadataUrl(publicUrl);
  const documentPath = new URL(documentAddress).pathname;
  const document = {
    resource: settings.publicUrl,
    authorization_servers: [settings.issuer],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: toolMap.server.title,
  };
  const toolsByName = new Map(toolsFor("remote").map(({ tool }) => [tool.name, tool]));
  const tokens = new TokenCheck({
    issuer: settings.issuer,
    ...(settings.issuerMetadataUrl ? { metadataUrl: settings.issuerMetadataUrl } : {}),
    audience: settings.publicUrl,
    ...(settings.introspection ? { introspection: settings.introspection } : {}),
    requireAtJwt: settings.requireAtJwt ?? false,
    fetch: outbound,
    now,
  });
  // What the door answers to anyone, the page with its type face, the card and the icon's pictures, is counted for each address.
  const fixedLimit = new MinuteLimit(settings.anonymousPerMinute ?? PER_MINUTE.anonymous, now);
  const cardPath = `${mcpPath === "/" ? "" : mcpPath}${CARD_SUFFIX}`;
  /**
   * The server's card: what a host or a registry can read of the server before it connects. It says what
   * `server/discover` says once a host is connected, and it names the icon's pictures by their addresses at this door.
   */
  const card = new TextEncoder().encode(
    JSON.stringify({
      $schema: CARD_SCHEMA,
      name: REGISTRY_NAME,
      version: VERSION,
      description: toolMap.server.description,
      title: toolMap.server.title,
      websiteUrl: toolMap.server.website_url,
      repository: REPOSITORY,
      icons: linkedIcons(publicUrl.origin),
      remotes: [{ type: "streamable-http", url: settings.publicUrl, supportedProtocolVersions: SERVED_VERSIONS }],
    }),
  );
  /** The page for a human's browser, at the door's own address. */
  const home = new TextEncoder().encode(page({ address: settings.publicUrl, version: VERSION, versions: SERVED_VERSIONS, cardPath, documentPath }));
  const homeHeaders = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=300",
    "content-security-policy": PAGE_POLICY,
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-frame-options": "DENY",
  };
  /** The card can be read by a page in a browser, from any origin: it holds nothing that is not public. */
  const cardHeaders = {
    "content-type": CARD_TYPE,
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET",
    "access-control-allow-headers": "Content-Type, If-None-Match",
    "access-control-expose-headers": "ETag",
    "cache-control": "public, max-age=3600",
  };
  const signedInLimit = new MinuteLimit(settings.signedInPerMinute ?? PER_MINUTE.signedIn, now);
  const perRequest = new AsyncLocalStorage<RequestState>();
  // The API names each answer by its `Request-Id`. The last one that a request saw is the answer it used.
  const api = new Api({
    baseUrl: settings.apiBaseUrl,
    version: VERSION,
    fetch: async (input, init) => {
      const response = await outbound(input, init);
      const state = perRequest.getStore();
      const id = response.headers.get("request-id");
      if (state && id !== null) state.requestId = id;
      return response;
    },
  });
  // One reader of sources' texts for the door's whole life. It starts its worker at the first text that needs one.
  const cleaner = settings.read ? undefined : createCleaner();
  const read = settings.read ?? cleaner!.read;
  const handler = createMcpHandler(() => buildServer({ door: "remote", api, version: VERSION, caller: perRequest.getStore()?.caller, now, read }), {
    maxRequestBodySize: MAX_BODY,
  });
  const running = new Running();
  let closing = false;

  const challenge = (error: "invalid_token" | "insufficient_scope" | undefined, scopes: readonly string[]): string =>
    `Bearer ${[...(error ? [`error=${quoted(error)}`] : []), `resource_metadata=${quoted(documentAddress)}`, `scope=${quoted(scopes.join(" "))}`].join(", ")}`;
  /** A request without a usable credential: no error code, as for a request that carries none. */
  const needsCredential = () => new Response(null, { status: 401, headers: { "www-authenticate": challenge(undefined, SCOPES) } });
  const invalidToken = () => Response.json({ error: "invalid_token" }, { status: 401, headers: { "www-authenticate": challenge("invalid_token", SCOPES) } });
  /** A request whose credential is not in the form of one: more than one, an empty one, one with a space. */
  const invalidRequest = () => Response.json({ error: "invalid_request" }, { status: 400, headers: { "www-authenticate": 'Bearer error="invalid_request"' } });
  const insufficientScope = (scopes: string[]) =>
    Response.json({ error: "insufficient_scope" }, { status: 403, headers: { "www-authenticate": challenge("insufficient_scope", scopes) } });
  /** An answer of the door's own. Its name goes into the request's log line, so that a status alone is never a riddle. */
  const ownError = (record: LogLine, status: number, text: keyof typeof DOOR_TEXTS, headers: Record<string, string> = {}) => {
    record.answer = text;
    return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: DOOR_TEXTS[text] }, id: null }, { status, headers });
  };
  const notAllowed = (allow: string, headers: Record<string, string> = {}) => new Response(null, { status: 405, headers: { allow, ...headers } });

  /** The scopes that one tool call needs: the tool's own, and those of each argument that it fills and that adds some. */
  const scopesOf = (call: Message): string[] => {
    const tool = call.name === undefined ? undefined : toolsByName.get(call.name);
    if (!tool) return [];
    return [...tool.scopes, ...Object.entries(tool.scopes_with).flatMap(([argument, scopes]) => (fills(call.arguments, argument) ? scopes : []))];
  };

  /** Every scope that the tool calls of a request need, in the order of `SCOPES`. */
  const neededScopes = (calls: Message[]): string[] => {
    const needed = new Set(calls.flatMap(scopesOf));
    return [...SCOPES.filter(scope => needed.has(scope)), ...[...needed].filter(scope => !SCOPES.includes(scope))];
  };

  /**
   * The visitor's address. Behind a front that is trusted, it is the last entry of `X-Forwarded-For`: the one that the
   * front itself wrote. An entry before it is whatever the visitor sent, so it is never read.
   */
  const clientAddress = (request: Request, connection: Connection): string => {
    if (settings.trustProxy) {
      const last = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
      if (last) return last;
    }
    return connection.address ?? "unknown";
  };

  /** Hands a request to the protocol, with the same body the door read and the caller it resolved. */
  const serve = (request: Request, parsed: { value: unknown } | undefined, state: RequestState, caller?: Caller): Promise<Response> => {
    if (caller) state.caller = caller;
    return perRequest.run(state, () => handler.fetch(request, parsed ? { parsedBody: parsed.value } : undefined));
  };

  const note = (record: LogLine, messages: Message[], isBatch: boolean): void => {
    if (isBatch) record.method = "batch";
    else if (messages[0]?.method !== undefined) record.method = PROTOCOL_METHODS.has(messages[0].method) ? messages[0].method : "other";
    const name = messages[0]?.name;
    if (!isBatch && record.method === "tools/call" && name !== undefined && toolsByName.has(name)) record.tool = name;
  };

  async function mcp(request: Request, connection: Connection, state: RequestState): Promise<Response> {
    const { record } = state;
    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.includes(origin)) return ownError(record, 403, "origin_not_allowed");
    const credential = readCredential(request.headers.get("authorization"));
    if (credential.kind === "malformed") {
      record.refused = "malformed";
      return invalidRequest();
    }
    if (credential.kind === "none") {
      record.auth = "none";
      // Every tool needs an account. So a request of the protocol without a credential is refused at once, before its
      // body is read, and a host learns from the refusal where to sign in: it need not wait for a tool call to find out.
      // A request by another method is left to the protocol, which names the method it takes.
      if (request.method.toUpperCase() === "POST") return needsCredential();
      return serve(request, undefined, state);
    }
    let token: CheckedToken | undefined;
    if (credential.kind === "token") {
      record.auth = "token";
      const result = await tokens.check(credential.value);
      if (result.kind === "unavailable") {
        record.unavailable = result.part;
        return ownError(record, 503, "issuer_unavailable");
      }
      if (result.kind === "refused") {
        record.refused = result.reason;
        return invalidToken();
      }
      token = result.token;
      record.sub = token.sub;
      record.azp = token.azp;
      const wait = signedInLimit.take(token.sub);
      if (wait !== undefined) return ownError(record, 429, "too_many_signed_in", { "retry-after": String(wait) });
    }
    const { parsed } = await readBody(request);
    const messages = parsed ? messagesOf(parsed.value) : [];
    note(record, messages, Array.isArray(parsed?.value));
    const calls = messages.filter(message => message.method === "tools/call");
    if (credential.kind === "key") {
      record.auth = "key";
      return serve(request, parsed, state, keyCaller(credential.value));
    }
    if (calls.length === 0) return serve(request, parsed, state);
    // A tool is called: the issuer is asked whether the grant still lives.
    const active = await tokens.stillActive((credential as { value: string }).value);
    if (active.kind === "unavailable") {
      record.unavailable = active.part;
      return ownError(record, 503, "issuer_unavailable");
    }
    if (active.kind === "refused") {
      record.refused = active.reason;
      return invalidToken();
    }
    const needed = neededScopes(calls);
    if (!needed.every(scope => token!.scopes.includes(scope))) return insufficientScope(needed);
    if (!settings.resolver) return ownError(record, 503, "no_resolver");
    let caller: Caller;
    try {
      // The server checked this caller's token itself, so the caller is known before the API answers.
      caller = { ...(await settings.resolver.resolve(token!)), known: true };
    } catch {
      return ownError(record, 503, "resolver_unavailable");
    }
    return serve(request, parsed, state, caller);
  }

  /**
   * An answer that is the same for everyone who asks: the card, or a picture of the icon. It names its bytes by an
   * entity tag, and one who has them already and sends that tag gets 304 and no bytes.
   */
  function fixed(request: Request, connection: Connection, record: LogLine, bytes: Uint8Array, given: Record<string, string>, preflight = false): Response {
    const method = request.method.toUpperCase();
    if (preflight && method === "OPTIONS") return new Response(null, { status: 204, headers: given });
    if (method !== "GET" && method !== "HEAD") return notAllowed(preflight ? "GET, HEAD, OPTIONS" : "GET, HEAD");
    const wait = fixedLimit.take(clientAddress(request, connection));
    if (wait !== undefined) {
      record.answer = "too_many_requests";
      return new Response(null, { status: 429, headers: { "retry-after": String(wait) } });
    }
    // A weak tag: it names the content and not its bytes on the wire, so it stays true where a front compresses the answer.
    const tag = `W/"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"`;
    const headers = { ...given, etag: tag };
    // A tag that comes back is held against this one by what it names, whether it is written as weak or not.
    const named = (one: string): string => one.trim().replace(/^W\//, "");
    const known = request.headers.get("if-none-match")?.split(",").map(named) ?? [];
    if (known.includes(named(tag)) || known.includes("*")) return new Response(null, { status: 304, headers });
    return new Response(method === "HEAD" ? null : (bytes as unknown as BodyInit), { status: 200, headers });
  }

  function metadata(request: Request): Response {
    const method = request.method.toUpperCase();
    const open = { "access-control-allow-origin": "*" };
    if (method === "OPTIONS") {
      const asked = request.headers.get("access-control-request-headers");
      return new Response(null, {
        status: 204,
        headers: { ...open, "access-control-allow-methods": "GET, HEAD, OPTIONS", ...(asked === null ? {} : { "access-control-allow-headers": asked, vary: "Access-Control-Request-Headers" }) },
      });
    }
    if (method !== "GET" && method !== "HEAD") return notAllowed("GET, HEAD, OPTIONS", open);
    const response = Response.json(document, { headers: open });
    return method === "HEAD" ? new Response(null, { status: 200, headers: response.headers }) : response;
  }

  async function route(request: Request, connection: Connection, state: RequestState): Promise<Response> {
    const { record } = state;
    const path = new URL(request.url).pathname;
    const method = request.method.toUpperCase();
    if (path === mcpPath) {
      record.route = "mcp";
      if (method !== "GET" && method !== "HEAD") return mcp(request, connection, state);
      // A human who opens the server's address in a browser asks for a page and for no stream of the protocol. The
      // page is one step up, or right here where the server's address is the root of its origin. A client of the
      // protocol gets the protocol's answer. The 2 differ by what each says it takes, and a cache has to know that.
      const accept = request.headers.get("accept") ?? "";
      const browser = accept.includes("text/html") && !accept.includes("text/event-stream");
      let answer: Response;
      if (!browser) answer = await mcp(request, connection, state);
      else if (mcpPath === "/") {
        record.route = "page";
        answer = fixed(request, connection, record, home, homeHeaders);
      } else answer = new Response(null, { status: 303, headers: { location: "/" } });
      answer.headers.append("vary", "Accept");
      return answer;
    }
    if (path === "/") {
      record.route = "page";
      return fixed(request, connection, record, home, homeHeaders);
    }
    const font = fontAt(path);
    if (font) {
      record.route = "font";
      return fixed(request, connection, record, font.bytes, { "content-type": font.type, "cache-control": "public, max-age=86400" });
    }
    if (path === documentPath) {
      record.route = "metadata";
      return metadata(request);
    }
    if (path === "/healthz") {
      record.route = "health";
      return method === "GET" || method === "HEAD" ? new Response(null, { status: 200 }) : notAllowed("GET, HEAD");
    }
    if (path === cardPath) {
      record.route = "card";
      return fixed(request, connection, record, card, cardHeaders, true);
    }
    const picture = pictureAt(path);
    if (picture) {
      record.route = "icon";
      return fixed(request, connection, record, picture.bytes, {
        "content-type": picture.type,
        "cache-control": "public, max-age=86400",
        // A picture in SVG is a document to a browser that opens it: it may run nothing and load nothing.
        ...(picture.type === "image/svg+xml" ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
      });
    }
    return new Response(null, { status: 404 });
  }

  return {
    start: () => tokens.start(),
    async fetch(request, connection = {}) {
      const started = performance.now();
      const method = request.method.toUpperCase();
      const record: LogLine = { time: new Date(now()).toISOString(), route: "none", http_method: HTTP_METHODS.has(method) ? method : "other" };
      const state: RequestState = { record };
      const end = running.begin();
      let response: Response;
      try {
        if (closing) response = ownError(record, 503, "closing");
        else {
          // A request can stop in the middle of its body and never go on: then no answer would ever come. So the
          // door also listens for the one who asked leaving, and ends the request then.
          const work = route(request, connection, state);
          const answer = await Promise.race([work, whenGone(request.signal)]);
          if (answer === GONE) {
            work.catch(() => {});
            end();
            log({ ...record, gone: true, duration_ms: Math.round(performance.now() - started) });
            return new Response(null, { status: 499 });
          }
          response = answer;
        }
      } catch {
        response = ownError(record, 500, "internal");
      }
      // Whatever the answer is, a browser takes its content type as the answer states it and guesses nothing.
      response.headers.set(NO_GUESS[0], NO_GUESS[1]);
      return whenDone(response, () => {
        end();
        // A platform asks for the server's health every few seconds for as long as it runs. A good answer writes no line.
        if (record.route === "health" && response.status === 200) return;
        log({
          ...record,
          status: response.status,
          duration_ms: Math.round(performance.now() - started),
          ...(state.requestId !== undefined ? { request_id: state.requestId } : {}),
        });
      });
    },
    async close() {
      closing = true;
      await running.idle();
      await handler.close();
      await cleaner?.close();
    },
  };
}

/** A web request from a node:http request. Of the target only the path and the query are kept. */
function webRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new Headers();
  for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) headers.append(req.rawHeaders[index]!, req.rawHeaders[index + 1]!);
  const method = req.method ?? "GET";
  const target = req.url?.startsWith("/") ? req.url : "/";
  const body = method === "GET" || method === "HEAD" ? null : (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>);
  return new Request(`http://localhost${target}`, { method, headers, body, signal, duplex: "half" } as RequestInit);
}

/** Serves one node:http request through the door and writes the answer back. A host that leaves cancels its request. */
async function serveNode(door: RemoteDoor, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const abort = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  let request: Request;
  try {
    request = webRequest(req, abort.signal);
  } catch {
    res.statusCode = 400;
    res.setHeader(...NO_GUESS);
    res.end();
    return;
  }
  let response: Response;
  try {
    response = await door.fetch(request, { address: req.socket.remoteAddress });
  } catch {
    res.statusCode = 500;
    res.setHeader(...NO_GUESS);
    res.end();
    return;
  }
  res.statusCode = response.status;
  for (const [name, value] of response.headers) res.setHeader(name, value);
  if (response.body === null) {
    res.end();
    return;
  }
  try {
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>), res);
  } catch {
    // The host left before the answer was written. The stream was cancelled, and the door has its log line.
  }
}

/** What a node:http server calls for each request, to serve it through a door. */
export const listenerFor = (door: RemoteDoor) => (req: IncomingMessage, res: ServerResponse): void => void serveNode(door, req, res);

/**
 * How long the server keeps a connection open after its last response. A front that passes requests on keeps its
 * connections to the server for some time and sends the next request on one of them: a common default is 2 minutes.
 * If the server closed such a connection first, that next request would be lost. So this time is longer than that.
 */
export const KEEP_ALIVE_MS = 125_000;

/**
 * How long a request may take to arrive whole, with its body. A body is at most 4 MB, and a request that stops in its
 * middle holds a connection until this time has passed.
 */
export const REQUEST_MS = 60_000;

/** Starts the remote door on node:http with the settings of the environment. It stops on SIGTERM or SIGINT. */
export async function serveRemote(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // A stop can be asked for at any moment, also while the start still reads the issuer's metadata. Where the server
  // is the first process of its container, a signal that nothing listens for is ignored. So both signals are listened
  // for before the first wait. Until the server listens, nothing is in work, and a stop ends the process at once.
  let stopping = false;
  let stopServing: (() => void) | undefined;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    if (stopServing) stopServing();
    else process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), event: "stop" })}\n`, () => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const stopStart = (error: unknown): void => {
    if (!(error instanceof StartError)) throw error;
    process.stderr.write(`getclean-mcp: ${error.subject} ${START_TEXTS[error.problem]}\n`);
    process.exitCode = 1;
  };
  let settings: RemoteSettings;
  try {
    settings = remoteSettings(env);
  } catch (error) {
    stopStart(error);
    return;
  }
  const door = createRemoteDoor({
    publicUrl: settings.publicUrl,
    issuer: settings.issuer,
    ...(settings.issuerMetadataUrl ? { issuerMetadataUrl: settings.issuerMetadataUrl } : {}),
    allowedOrigins: settings.allowedOrigins,
    ...(settings.introspection ? { introspection: settings.introspection } : {}),
    requireAtJwt: settings.requireAtJwt,
    anonymousPerMinute: settings.anonymousPerMinute,
    signedInPerMinute: settings.signedInPerMinute,
    trustProxy: settings.trustProxy,
    ...(settings.apiBaseUrl ? { apiBaseUrl: settings.apiBaseUrl } : {}),
    ...(settings.standInApiKey ? { resolver: standInResolver(settings.standInApiKey) } : {}),
  });
  try {
    await door.start();
  } catch (error) {
    stopStart(error);
    return;
  }
  // The answers still being written, so that a stop closes no connection in the middle of one.
  const open = new Set<ServerResponse>();
  let drained: (() => void) | undefined;
  const listener = listenerFor(door);
  const server = createServer((req, res) => {
    open.add(res);
    res.once("close", () => {
      open.delete(res);
      if (open.size === 0) drained?.();
    });
    listener(req, res);
  });
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.requestTimeout = REQUEST_MS;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(settings.port, settings.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    process.stderr.write(`getclean-mcp: ${code === "EADDRINUSE" || code === "EACCES" ? "PORT" : "HOST"} ${START_TEXTS.cannot_listen}\n`);
    process.exitCode = 1;
    return;
  }
  // From here on a stop waits for the calls in work.
  stopServing = () => {
    server.close();
    server.closeIdleConnections();
    // A request whose body has not arrived whole is no call in work. Its connection is closed now: the body could
    // stop in its middle and never go on, and the stop would wait for it without end.
    for (const response of open) if (!response.req.complete) response.req.socket.destroy();
    void (async () => {
      await door.close();
      if (open.size > 0) await new Promise<void>(resolve => (drained = resolve));
      server.closeAllConnections();
      writeLine({ time: new Date().toISOString(), event: "stop" });
    })();
  };
  writeLine({
    time: new Date().toISOString(),
    event: "start",
    version: VERSION,
    port: (server.address() as AddressInfo).port,
    resolver: settings.standInApiKey ? "stand-in" : "none",
  });
}
