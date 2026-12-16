// The local door: the server on a human's own machine, over stdio, with an API key from its environment.
import { createHash } from "node:crypto";
import { delimiter, isAbsolute } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Api, type Caller } from "./api.js";
import { createCleaner } from "./cleaner.js";
import { apiAddress, START_TEXTS, StartError } from "./remote-settings.js";
import { buildServer } from "./server.js";
import { VERSION } from "./version.js";

export interface LocalSettings {
  apiKey?: string;
  baseUrl?: string;
  /** The folders from which `parse_file` reads a file. None means that it reads none. */
  uploadDirs: string[];
}

/**
 * Reads the local door's settings. Throws a `StartError` for one that is wrong.
 * A folder for `parse_file` has to be named by its whole path: a relative one would mean another folder
 * for each place that a host starts the server in.
 */
export function localSettings(env: NodeJS.ProcessEnv = process.env): LocalSettings {
  const uploadDirs = (env["GETCLEAN_UPLOAD_DIRS"] ?? "").split(delimiter).filter(entry => entry !== "");
  if (uploadDirs.some(entry => !isAbsolute(entry))) throw new StartError("GETCLEAN_UPLOAD_DIRS", "not_absolute");
  return { apiKey: env["GETCLEAN_API_KEY"] || undefined, baseUrl: apiAddress(env), uploadDirs };
}

/** A key is named by its digest wherever the server needs a name for the caller, never by its own letters. */
export function keyCaller(apiKey: string): Caller {
  return { credential: apiKey, identity: `key:${createHash("sha256").update(apiKey).digest("base64url")}` };
}

/** Starts the local door. A wrong setting stops the start with one line on stderr, which names the variable and never its value. */
export function startLocal(env: NodeJS.ProcessEnv = process.env): ReturnType<typeof serveStdio> | undefined {
  try {
    return serveLocal(localSettings(env));
  } catch (error) {
    if (!(error instanceof StartError)) throw error;
    process.stderr.write(`getclean-mcp: ${error.subject} ${START_TEXTS[error.problem]}\n`);
    process.exitCode = 1;
    return undefined;
  }
}

export function serveLocal(settings: LocalSettings = localSettings()): ReturnType<typeof serveStdio> {
  const api = new Api({ baseUrl: settings.baseUrl, version: VERSION });
  const caller = settings.apiKey ? keyCaller(settings.apiKey) : undefined;
  // One reader of sources' texts for the door's whole life. It starts its worker at the first text that needs one.
  const cleaner = createCleaner();
  return serveStdio(() => buildServer({ door: "local", api, caller, version: VERSION, uploadDirs: settings.uploadDirs, read: cleaner.read }));
}
