// The calls to the API, through its own published client. One call for each operation that a tool is.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { GetClean, GetCleanError } from "getclean";
import keyedOperations from "./generated/keyed-operations.json" with { type: "json" };
import toolList from "./generated/tool-list.json" with { type: "json" };
import { CallKeys } from "./idempotency.js";
import type { Json, JsonObject, Schema, Tool, ToolDefinition } from "./types.js";
import { inOneForm } from "./validate.js";

/** Each tool's input schema, by which a call's arguments are brought into one form. */
const SCHEMAS = new Map((toolList as unknown as ToolDefinition[]).map(definition => [definition.name, definition.inputSchema] as [string, Schema]));

/** Who calls: the credential that the API is called with, and an identity that stays the same when a token is renewed. */
export interface Caller {
  credential: string;
  identity: string;
  /** Whether the credential has been checked already: a token of the issuer has, an API key is checked by the API alone. */
  known?: boolean;
}

export interface CallOptions {
  signal: AbortSignal;
  now: number;
  /** The folders from which `parse_file` reads a file. */
  uploadDirs: string[];
}

/** The server's own time limit for one call. It stands under the 60 seconds after which a host gives up. */
export const CALL_SECONDS = 55;

type Options = { abortSignal: AbortSignal; timeoutInSeconds: number };
type Call = (client: GetClean, request: JsonObject, options: Options) => Promise<unknown>;

const page = async (result: Promise<{ response: unknown }>): Promise<unknown> => (await result).response;
const without = (request: JsonObject, ...names: string[]): never => {
  const rest = { ...request };
  for (const name of names) delete rest[name];
  return rest as never;
};
const id = (request: JsonObject, name: string): string => String(request[name]);

/** The published client's method for each operation. A request has the contract's own names. */
const CALLS: Record<string, Call> = {
  search: (client, request, options) => client.search(request as never, options),
  get_search: (client, request, options) => page(client.getSearch(id(request, "search_id"), without(request, "search_id"), options)),
  list_datasources: (client, request, options) => page(client.listDatasources(request as never, options)),
  get_limits: (client, _request, options) => client.getLimits(options),
  fetch_contents_batch: (client, request, options) => client.fetchContentsBatch(request as never, options),
  upload_contents: (client, request, options) => client.uploadContents(request as never, options),
  get_contents: (client, request, options) => client.getContents(id(request, "contents_id"), without(request, "contents_id"), options),
  list_contents: (client, request, options) => page(client.listContents(request as never, options)),
  get_section: (client, request, options) =>
    client.getSection(id(request, "contents_id"), id(request, "section_id"), without(request, "contents_id", "section_id"), options),
  list_blocks: (client, request, options) => page(client.listBlocks(id(request, "contents_id"), without(request, "contents_id"), options)),
  list_links: (client, request, options) => page(client.listLinks(id(request, "contents_id"), without(request, "contents_id"), options)),
  highlight_contents: (client, request, options) => client.highlightContents(id(request, "contents_id"), without(request, "contents_id"), options),
  fill_schema: (client, request, options) => client.fillSchema(id(request, "contents_id"), without(request, "contents_id"), options),
  compare_contents: (client, request, options) => page(client.compareContents(id(request, "contents_id"), without(request, "contents_id"), options)),
  get_job: (client, request, options) => client.getJob(id(request, "job_id"), without(request, "job_id"), options),
  list_jobs: (client, request, options) => page(client.listJobs(request as never, options)),
  cancel_job: (client, request, options) => client.cancelJob(id(request, "job_id"), {}, options),
};

export const OPERATIONS_WITH_A_CALL = Object.keys(CALLS);

/** A file that `parse_file` was asked for lies outside the folders that the human allowed. */
export class FileNotAllowed extends Error {}

export class Api {
  private readonly clients = new Map<string, GetClean>();
  /** One memory of keys for every caller, for as long as the server runs. */
  private readonly keys: CallKeys;

  constructor(
    private readonly settings: {
      baseUrl?: string;
      version: string;
      maxClients?: number;
      /** The sizes of the memory of keys: of all known callers, of one caller, and of the calls that wait for the API's first answer. */
      keyMemory?: { most?: number; mostOfOneCaller?: number; mostWaiting?: number };
      fetch?: typeof fetch;
    },
  ) {
    this.keys = new CallKeys(settings.keyMemory?.most, settings.keyMemory?.mostOfOneCaller, settings.keyMemory?.mostWaiting);
  }

  /** One client for one credential. The client reads the account's limits once, so it is kept. */
  private client(caller: Caller): GetClean {
    const key = createHash("sha256").update(caller.credential).digest("base64url");
    let client = this.clients.get(key);
    if (client) {
      this.clients.delete(key);
    } else {
      client = new GetClean({
        apiKey: caller.credential,
        baseUrl: this.settings.baseUrl,
        fetch: this.settings.fetch,
        appInfo: { name: "getclean-mcp", version: this.settings.version },
      });
      if (this.clients.size >= (this.settings.maxClients ?? 500)) this.clients.delete(this.clients.keys().next().value!);
    }
    this.clients.set(key, client);
    return client;
  }

  /** Calls the operation that a tool is, with what the caller filled and what the server sets. */
  async call(tool: Tool, args: JsonObject, caller: Caller, options: CallOptions): Promise<Json> {
    // An argument that is null is one that is left out, as the API reads it. So it cannot switch off a value of the server.
    const filled = inOneForm(args, SCHEMAS.get(tool.name)) as JsonObject;
    const request: JsonObject = { ...tool.defaults, ...filled, ...tool.fixed };
    for (const [name, most] of Object.entries(tool.limits)) {
      if (typeof request[name] === "number" && request[name] > most) request[name] = most;
    }
    // What the key of a repeated call is made from: the request as it is sent. For a file, its place and its bytes.
    let sent: JsonObject = request;
    if ("path" in request) {
      const file = await allowedFile(String(request["path"]), options.uploadDirs);
      delete request["path"];
      sent = { ...request, document: { path: file, sha256: await fileDigest(file, options.signal) } };
      request["document"] = { path: file };
    }
    const call = CALLS[tool.operation];
    if (!call) throw new Error(`no call for the operation ${tool.operation}`);
    if (!(keyedOperations as string[]).includes(tool.operation)) {
      return (await call(this.client(caller), request, { abortSignal: options.signal, timeoutInSeconds: CALL_SECONDS })) as Json;
    }
    const form = JSON.stringify(sent);
    const key = this.keys.key(caller.identity, tool.name, form, options.now, caller.known === true);
    request["Idempotency-Key"] = key;
    try {
      const response = (await call(this.client(caller), request, { abortSignal: options.signal, timeoutInSeconds: CALL_SECONDS })) as Json;
      this.keys.accept(caller.identity, tool.name, form, key, options.now);
      return response;
    } catch (error) {
      // The API refused the credential: nothing of the call is kept. Every other call that did not succeed stays where
      // it is, for its repeat: a failure or a refusal of another kind does not show that the API took the credential.
      const status = error instanceof GetCleanError ? error.statusCode : undefined;
      if (status === 401 || status === 403) this.keys.forget(caller.identity, tool.name, form);
      throw error;
    }
  }
}

/** The SHA-256 digest of a file's bytes. The reading ends when the call's time is over. */
async function fileDigest(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash, { signal });
  return hash.digest("base64url");
}

/**
 * The real place of a file, if it lies inside one of the allowed folders. Links are followed first, on both sides.
 * Only a regular file is one: a pipe or a device has no end to read to. A folder that is not named by its whole path is none.
 */
export async function allowedFile(path: string, dirs: string[]): Promise<string> {
  let real: string;
  try {
    real = await realpath(path);
    if (!(await stat(real)).isFile()) throw new FileNotAllowed(path);
  } catch {
    throw new FileNotAllowed(path);
  }
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    let root: string;
    try {
      root = await realpath(dir);
    } catch {
      continue;
    }
    if (real.startsWith(root.endsWith(sep) ? root : root + sep)) return real;
  }
  throw new FileNotAllowed(path);
}
