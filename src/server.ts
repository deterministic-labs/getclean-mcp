// The server: the list of tools, and one way from a call to a result.
import { Server } from "@modelcontextprotocol/server";
import { GetCleanError, GetCleanTimeoutError } from "getclean";
import { Api, type Caller, CALL_SECONDS, FileNotAllowed } from "./api.js";
import thirdParty from "./generated/third-party.json" with { type: "json" };
import toolList from "./generated/tool-list.json" with { type: "json" };
import { embeddedIcons } from "./icons.js";
import type { Reader } from "./clean.js";
import { shapeProblem, shapeResponse, type Shaped } from "./result.js";
import toolMapJson from "./tool-map.json" with { type: "json" };
import { timeLimit, type Door, type Json, type JsonObject, type Marks, type Tool, type ToolDefinition, type ToolMap } from "./types.js";
import { checkArguments, INVALID_FIELD, invalidField } from "./validate.js";

export const toolMap = toolMapJson as unknown as ToolMap;
export const definitions = toolList as unknown as ToolDefinition[];
const marks = thirdParty as unknown as Record<string, Marks>;

export interface ServerSettings {
  door: Door;
  api: Api;
  version: string;
  /** Who calls. On the remote door a call without one never reaches the server. */
  caller?: Caller;
  uploadDirs?: string[];
  now?: () => number;
  /** The server's own time limit for one call, in seconds. */
  callSeconds?: number;
  /** What reads a source's text to find what no reader sees. A door has one for its whole life. */
  read: Reader;
}

/** How long a host can keep the list. It is the same for everyone who asks. */
const LIST_TTL_MS = 60 * 60 * 1000;

export function toolsFor(door: Door): { tool: Tool; definition: ToolDefinition }[] {
  return toolMap.tools.map((tool, index) => ({ tool, definition: definitions[index]! })).filter(entry => entry.tool.doors.includes(door));
}

export function buildServer(settings: ServerSettings): Server {
  const offered = toolsFor(settings.door);
  const byName = new Map(offered.map(entry => [entry.tool.name, entry]));
  const server = new Server(
    {
      name: toolMap.server.name,
      title: toolMap.server.title,
      version: settings.version,
      description: toolMap.server.description,
      websiteUrl: toolMap.server.website_url,
      icons: embeddedIcons(),
    },
    {
      capabilities: { tools: {} },
      instructions: toolMap.instructions,
      cacheHints: { "tools/list": { ttlMs: LIST_TTL_MS, cacheScope: "public" }, "server/discover": { ttlMs: LIST_TTL_MS, cacheScope: "public" } },
    },
  );

  server.setRequestHandler("tools/list", async () => ({ tools: offered.map(entry => entry.definition) as never }));

  server.setRequestHandler("tools/call", async (request, context) => {
    const entry = byName.get(request.params.name);
    if (!entry) return result({ text: toolMap.server_texts.unknown_tool, isError: true });
    if (!settings.caller) return result({ text: toolMap.server_texts.no_key, isError: true });
    const args = (request.params.arguments ?? {}) as JsonObject;
    const violations = checkArguments(args, entry.definition.inputSchema, toolMap.server_texts);
    if (violations.length > 0) return result(shapeProblem(invalidField(violations), toolMap));
    const deadline = timeLimit((settings.callSeconds ?? CALL_SECONDS) * 1000, context.mcpReq.signal);
    try {
      const response = await settings.api.call(entry.tool, args, settings.caller, {
        signal: deadline.signal,
        now: (settings.now ?? Date.now)(),
        uploadDirs: settings.uploadDirs ?? [],
      });
      return result(await shapeResponse(entry.tool, response, marks, toolMap, settings.read));
    } catch (error) {
      return result(shapeFailure(error, deadline.signal.aborted));
    } finally {
      deadline.done();
    }
  });

  return server;
}

/**
 * What a failed call becomes. A refusal of the API is its own problem, passed on.
 * The server's own failures have the same form. A fault of the server itself is not dressed as one of them: it is raised.
 */
function shapeFailure(error: unknown, pastDeadline: boolean): Shaped {
  if (error instanceof GetCleanError && error.body && typeof error.body === "object") {
    return shapeProblem(error.body as JsonObject, toolMap);
  }
  if (error instanceof FileNotAllowed) {
    return shapeProblem(
      invalidField([{ kind: "not_allowed", place: "body", pointer: "/path", field: "path", message: toolMap.server_texts.file_not_allowed }]),
      toolMap,
    );
  }
  if (pastDeadline || error instanceof GetCleanTimeoutError) return ownProblem(GATEWAY_TIMEOUT, toolMap.server_texts.out_of_time);
  if (error instanceof GetCleanError) return ownProblem(GATEWAY_ERROR, toolMap.server_texts.api_unreachable);
  throw error;
}

/**
 * The API's own types and titles for a step behind the service that timed out or failed, as its contract writes them.
 * For an agent this server is such a step: getclean has to act, and the call can be sent again.
 */
export const GATEWAY_TIMEOUT = { type: "https://api.getclean.ai/problems/gateway-timeout", title: "A step behind the service timed out" } as const;
export const GATEWAY_ERROR = { type: "https://api.getclean.ai/problems/gateway-error", title: "A step behind the service failed" } as const;

/** A problem that the server itself states, under the API's type for it. No request of the API stands behind it, so it has no request id. */
function ownProblem(kind: { type: string; title: string }, detail: string): Shaped {
  return shapeProblem({ ...kind, detail, who_must_act: "service", retryable: true }, toolMap);
}

function result(shaped: Shaped): { content: { type: "text"; text: string }[]; isError?: boolean; _meta?: { [key: string]: Json } } {
  return {
    content: [{ type: "text", text: shaped.text }],
    ...(shaped.isError ? { isError: true } : {}),
    ...(shaped.requestId ? { _meta: { "ai.getclean/request_id": shaped.requestId } } : {}),
  };
}

export { INVALID_FIELD };
