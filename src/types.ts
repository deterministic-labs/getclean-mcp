// The shapes that the tool map, the derived list and the server share.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export type Schema = JsonObject;

export interface Member { name: string; text?: string; required?: boolean }
export interface Argument { name: string; text: string; required?: boolean; own?: boolean; members?: Member[] }

/**
 * A member of an object by a name that comes from outside: an argument, a member of a response, a word of a text.
 * Only a member of the object's own counts. A name that every object inherits, such as `constructor`, is no member.
 */
export function own<T>(object: { [name: string]: T } | undefined, name: string): T | undefined {
  return object !== undefined && Object.hasOwn(object, name) ? object[name] : undefined;
}

/**
 * A time limit for one piece of work: a signal that ends after the time, alone or together with other signals,
 * and `done`, which drops the timer as soon as the work has ended. A limit whose timer is left to run keeps a part
 * of each piece of work until its time is over, and a server with many calls grows by all of them.
 */
export function timeLimit(ms: number, ...also: AbortSignal[]): { signal: AbortSignal; done: () => void } {
  const own = new AbortController();
  const timer = setTimeout(() => own.abort(new DOMException("The time limit is over.", "TimeoutError")), ms);
  return { signal: also.length > 0 ? AbortSignal.any([own.signal, ...also]) : own.signal, done: () => clearTimeout(timer) };
}

export type Door = "remote" | "local";

export interface Tool {
  name: string;
  title: string;
  description: string;
  /** The operation of the API's contract that this tool is. */
  operation: string;
  doors: Door[];
  arguments: Argument[];
  /** Values that the server sends on each call. They are no arguments. */
  fixed: JsonObject;
  /** Values that the server sends when the caller leaves the argument out. */
  defaults: JsonObject;
  /** The most that the server passes on for an argument. */
  limits: Record<string, number>;
  hints: { readOnly: boolean; destructive: boolean; idempotent: boolean; openWorld: boolean };
  scopes: string[];
  /** The scopes that a call needs besides, if it fills this argument at any level. */
  scopes_with: Record<string, string[]>;
  /** How a response becomes a result: whole, or with contents in their short form. */
  result: "whole" | "batch_short" | "upload_short";
}

export interface ToolMap {
  contract_version: string;
  server_texts: Record<"characters_removed" | "unknown_argument" | "required_argument" | "file_not_allowed" | "out_of_time" | "api_unreachable" | "unknown_tool" | "text_withheld" | "no_key", string>;
  server: { name: string; title: string; description: string; website_url: string };
  instructions: string;
  tools: Tool[];
  /** This server's name for each operation of the contract, for a text of the API that names one. */
  operation_names: Record<string, string | null>;
  short_form: { contents: string[]; source: string[] };
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Schema;
  annotations: { title: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

/**
 * Where a response holds a source's own text, as the contract marks it.
 * `true` is a member whose every string is such text. `"empty"` is the text of a hidden passage, which is never passed on.
 * `"[]"` stands for each item of a list and `"*"` for each member of a map.
 */
export type Marks = true | "empty" | { [member: string]: Marks };
