// The settings of the remote door, read from the environment in this one place.
// A wrong setting stops the start. What is said then names the variable and never its value.

export interface RemoteSettings {
  port: number;
  host: string;
  /** The server's own address, and its resource identifier, exactly as given. */
  publicUrl: string;
  /** The issuer of the tokens that the server accepts, exactly as given: what `iss` is compared with. */
  issuer: string;
  /** Where the issuer's metadata is read, if that is not the issuer's own well-known address: such as an address inside the network. */
  issuerMetadataUrl?: string;
  /** The origins of browser hosts that may call the server, each in its serialized form. */
  allowedOrigins: string[];
  /** The server's own client at the issuer, to ask whether a token is still active. */
  introspection?: { clientId: string; clientSecret: string };
  /** The one API key that the stand-in resolver gives every checked token. */
  standInApiKey?: string;
  anonymousPerMinute: number;
  /** Whether the client's address is read from `X-Forwarded-For`. */
  trustProxy: boolean;
  /** Whether a token has to say `at+jwt` in its type. */
  requireAtJwt: boolean;
  /** How many requests one signed in person can send in a minute. */
  signedInPerMinute: number;
  /** The address of the getclean API. */
  apiBaseUrl?: string;
}

/** What can stop the start: a wrong setting, a port that cannot be had, or metadata of the issuer that cannot be used. */
export type StartProblem =
  | "missing"
  | "not_a_url"
  | "not_https"
  | "not_plain"
  | "not_canonical"
  | "not_a_plain_address"
  | "not_an_origin"
  | "not_a_port"
  | "not_a_count"
  | "not_on_or_off"
  | "needs_its_pair"
  | "cannot_listen"
  | "unreadable"
  | "another_issuer"
  | "not_in_metadata"
  | "endpoint_not_allowed"
  | "no_keys"
  | "api_not_https"
  | "not_absolute";

/** What the start says for each problem, after the name of the variable or of the member of the issuer's metadata. */
export const START_TEXTS: Record<StartProblem, string> = {
  missing: "is not set.",
  not_a_url: "is not an http or https URL.",
  not_https: "has to be an https URL. Plain http is taken only for this machine itself.",
  not_plain: "has to be a URL without a query, a fragment and a user name.",
  not_canonical: "is not written as a URL parser prints it. Write the host in lower case and leave out a default port.",
  not_a_plain_address: "has to have a host of letters, digits, dots and hyphens, and a path whose parts are of letters, digits, '.', '-', '_' and '~', with no empty part.",
  not_an_origin: "has an entry that is not an origin, such as https://host.example.",
  not_a_port: "is not a port from 0 to 65535.",
  not_a_count: "is not a whole number of 1 or more.",
  not_on_or_off: "is not one of true, false, 1 and 0.",
  needs_its_pair: "is not set, and its pair is. Set both, or neither.",
  cannot_listen: "cannot be listened on.",
  unreadable: "leads to no metadata of the issuer that could be read.",
  another_issuer: "in the issuer's metadata is not the value of MCP_ISSUER, letter for letter.",
  not_in_metadata: "is not in the issuer's metadata.",
  endpoint_not_allowed: "in the issuer's metadata is neither an https URL nor at the origin that the metadata was read from.",
  no_keys: "in the issuer's metadata leads to no keys that could be read.",
  api_not_https:
    "has to be an https URL, since each credential is sent there. Plain http is taken for this machine itself, and for an address inside a network that you trust if GETCLEAN_API_INSIDE_NETWORK is true.",
  not_absolute: "has an entry that is no absolute path.",
};

/** A problem that stops the start. `subject` is a variable of the environment, or a member of the issuer's metadata. Never a value. */
export class StartError extends Error {
  constructor(
    readonly subject: string,
    readonly problem: StartProblem,
  ) {
    super(`${subject}: ${problem}`);
  }
}

type Env = Record<string, string | undefined>;

/** An address on the machine itself, where plain http is allowed for a local run. */
export function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

const read = (env: Env, name: string): string | undefined => {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
};

/**
 * An address with no query, fragment or credentials, in its canonical form.
 * `public`: https, or http on the machine itself. `inside`: http or https, for an address inside the network.
 */
function plainUrl(env: Env, name: string, reach: "public" | "inside"): string | undefined {
  const value = read(env, name);
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new StartError(name, "not_a_url");
  }
  if (reach === "inside" && url.protocol !== "https:" && url.protocol !== "http:") throw new StartError(name, "not_a_url");
  if (reach === "public" && url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw new StartError(name, "not_https");
  if (value.includes("?") || value.includes("#") || url.username !== "" || url.password !== "") throw new StartError(name, "not_plain");
  // A public value is compared letter for letter with a token's `aud` and `iss`, so it has to be written as a URL parser writes it.
  if (value !== url.href && !(url.pathname === "/" && value === url.origin)) throw new StartError(name, "not_canonical");
  return value;
}

const publicUrlOf = (env: Env, name: string) => plainUrl(env, name, "public");

/**
 * The server's own address. It stands on the server's page as a link, and inside commands that a human copies into
 * a shell. So its host and its path hold nothing that a link or a shell reads as more than a name.
 */
function ownAddressOf(env: Env, name: string): string | undefined {
  const value = publicUrlOf(env, name);
  if (value === undefined) return undefined;
  const url = new URL(value);
  const host = /^[a-z0-9.-]+$/.test(url.hostname) || /^\[[0-9a-f:.]+\]$/.test(url.hostname);
  if (!host || !/^(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(url.pathname)) throw new StartError(name, "not_a_plain_address");
  return value;
}

function required(env: Env, name: string, parse: (env: Env, name: string) => string | undefined): string {
  const value = parse(env, name);
  if (value === undefined) throw new StartError(name, "missing");
  return value;
}

function whole(env: Env, name: string, fallback: number, least: number, most: number, problem: StartProblem): number {
  const value = read(env, name);
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new StartError(name, problem);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < least || number > most) throw new StartError(name, problem);
  return number;
}

function onOrOff(env: Env, name: string): boolean {
  const value = read(env, name);
  if (value === undefined) return false;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new StartError(name, "not_on_or_off");
}

/** The serialized origins of a list separated by commas. */
function origins(env: Env, name: string): string[] {
  const entries = (read(env, name) ?? "").split(",").map(entry => entry.trim()).filter(entry => entry !== "");
  for (const entry of entries) {
    let origin: string;
    try {
      origin = new URL(entry).origin;
    } catch {
      throw new StartError(name, "not_an_origin");
    }
    if (origin === "null" || origin !== entry) throw new StartError(name, "not_an_origin");
  }
  return entries;
}

/**
 * The address of the API, to which each credential is sent. So it is https. Plain http is taken on the machine itself,
 * and on another host only where the one who runs the server says that the way there lies inside a network that they trust.
 */
export function apiAddress(env: Env = process.env): string | undefined {
  const name = "GETCLEAN_BASE_URL";
  const value = read(env, name);
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new StartError(name, "not_a_url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new StartError(name, "not_a_url");
  if (url.protocol === "http:" && !isLoopback(url.hostname) && !onOrOff(env, "GETCLEAN_API_INSIDE_NETWORK")) throw new StartError(name, "api_not_https");
  return value;
}

/**
 * How many requests a minute the door serves if no setting says otherwise: to one address, of what it serves to
 * anyone, and to one signed in human, of the protocol. A browser asks up to 8 times for one view of the page, for
 * the page itself, its type face and its icon. So the first number lets some 75 humans behind one address open the
 * page in the same minute.
 */
export const PER_MINUTE = { anonymous: 600, signedIn: 600 } as const;

/** Reads every setting. Throws a `StartError` for the first that is wrong. */
export function remoteSettings(env: Env = process.env): RemoteSettings {
  const port = whole(env, "PORT", 8080, 0, 65535, "not_a_port");
  const host = read(env, "HOST") ?? "127.0.0.1";
  const publicUrl = required(env, "MCP_PUBLIC_URL", ownAddressOf);
  const issuer = required(env, "MCP_ISSUER", publicUrlOf);
  const issuerMetadataUrl = plainUrl(env, "MCP_ISSUER_METADATA_URL", "inside");
  const allowedOrigins = origins(env, "MCP_ALLOWED_ORIGINS");
  const clientId = read(env, "MCP_INTROSPECTION_CLIENT_ID");
  const clientSecret = read(env, "MCP_INTROSPECTION_CLIENT_SECRET");
  if (clientId !== undefined && clientSecret === undefined) throw new StartError("MCP_INTROSPECTION_CLIENT_SECRET", "needs_its_pair");
  if (clientId === undefined && clientSecret !== undefined) throw new StartError("MCP_INTROSPECTION_CLIENT_ID", "needs_its_pair");
  const standInApiKey = read(env, "MCP_STAND_IN_API_KEY");
  const anonymousPerMinute = whole(env, "MCP_ANONYMOUS_PER_MINUTE", PER_MINUTE.anonymous, 1, Number.MAX_SAFE_INTEGER, "not_a_count");
  const signedInPerMinute = whole(env, "MCP_SIGNED_IN_PER_MINUTE", PER_MINUTE.signedIn, 1, Number.MAX_SAFE_INTEGER, "not_a_count");
  const trustProxy = onOrOff(env, "MCP_TRUST_PROXY");
  const requireAtJwt = onOrOff(env, "MCP_REQUIRE_AT_JWT");
  const apiBaseUrl = apiAddress(env);
  return {
    port,
    host,
    publicUrl,
    issuer,
    ...(issuerMetadataUrl !== undefined ? { issuerMetadataUrl } : {}),
    allowedOrigins,
    ...(clientId !== undefined && clientSecret !== undefined ? { introspection: { clientId, clientSecret } } : {}),
    ...(standInApiKey !== undefined ? { standInApiKey } : {}),
    anonymousPerMinute,
    signedInPerMinute,
    trustProxy,
    requireAtJwt,
    ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
  };
}
