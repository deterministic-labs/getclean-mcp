// The check of a token from the sign in server, as a resource server makes it.
// The signature against the issuer's published keys, with ES256 and RS256 alone. The issuer and the audience,
// each compared as strings. The expiry. A token bound to a key is refused, since this server checks no such proof.
// Then, for a request that calls a tool, and if the server has its own client at the issuer, the issuer is asked
// whether the token is still active. A request that calls no tool gets nothing that needs a credential, so it does not ask.
// The issuer's metadata is read at its well-known address, or at the address that a setting names, such as one inside
// the network. The issuer's own name stays what a token's `iss` and the metadata's `issuer` are compared with.
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey, type RemoteJWKSet } from "jose";
import { isLoopback, StartError } from "./remote-settings.js";
import { timeLimit } from "./types.js";

/** The only algorithms a token may be signed with. */
export const ALGORITHMS = ["ES256", "RS256"];

/** What a checked token says of who calls. */
export interface CheckedToken {
  /** The person. */
  sub: string;
  /** The program that holds the token. */
  azp: string;
  scopes: string[];
  /** The end of the token's life, in seconds since the epoch. */
  expiresAt: number;
}

/** Why a token was refused. Each is a fault of the token, and the answer is `invalid_token`. */
export type Refusal =
  | "malformed"
  | "unsupported"
  | "algorithm"
  | "key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "not_yet"
  | "type"
  | "claims"
  | "bound"
  | "inactive";

/** What of the issuer could not be read. The token may be good, so it is not refused. */
export type Unreachable = "metadata" | "keys" | "introspection";

export type TokenResult =
  | { kind: "valid"; token: CheckedToken }
  | { kind: "refused"; reason: Refusal }
  | { kind: "unavailable"; part: Unreachable };

export interface TokenSettings {
  /** The issuer's name, as a token's `iss` has it. */
  issuer: string;
  /** Where the issuer's metadata is read, if that is not the issuer's own well-known address. */
  metadataUrl?: string;
  /** The server's own resource identifier, which a token's `aud` has to hold. */
  audience: string;
  introspection?: { clientId: string; clientSecret: string };
  requireAtJwt: boolean;
  fetch: typeof fetch;
  now: () => number;
}

/** How long one call to the issuer may take. */
const TIMEOUT_MS = 5_000;
/** How long the issuer's metadata is kept before it is read again. */
const METADATA_MAX_AGE_MS = 60 * 60 * 1000;
/** After a failed read, how long the copy kept before is used before the issuer is asked again. */
const METADATA_RETRY_MS = 30 * 1000;

class Unavailable extends Error {
  constructor(readonly part: Unreachable) {
    super(part);
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** An https address, or http on the machine itself. */
function isSecure(address: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname));
  } catch {
    return false;
  }
}

/**
 * Whether a bearer value has the form of a token of the JOSE family: 3 or 5 parts with a header of JSON.
 * An encrypted token has 5 parts. It is checked as a token too, and refused, so that it is never passed on as a key.
 */
export function isTokenForm(value: string): boolean {
  try {
    decodeProtectedHeader(value);
    return true;
  } catch {
    return false;
  }
}

/** The address of an issuer's metadata: the well-known path inserted between the host and the issuer's own path. */
export function metadataAddress(issuer: string): string {
  const url = new URL(issuer);
  return `${url.origin}/.well-known/oauth-authorization-server${url.pathname.replace(/\/$/, "")}`;
}

/** Whether 2 addresses have one origin: the same scheme, host and port. */
function sameOrigin(one: string, other: string): boolean {
  try {
    return new URL(one).origin === new URL(other).origin;
  } catch {
    return false;
  }
}

function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof errors.JWTExpired) return "expired";
  if (error instanceof errors.JWTClaimValidationFailed) {
    switch (error.claim) {
      case "iss":
        return "issuer";
      case "aud":
        return "audience";
      case "nbf":
        return "not_yet";
      case "typ":
        return "type";
      default:
        return "claims";
    }
  }
  if (error instanceof errors.JOSEAlgNotAllowed) return "algorithm";
  if (error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSMultipleMatchingKeys) return "key";
  if (error instanceof errors.JWSSignatureVerificationFailed) return "signature";
  if (error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid) return "malformed";
  if (error instanceof errors.JOSENotSupported) return "unsupported";
  return undefined;
}

/** The value of `application/x-www-form-urlencoded` for one string. */
const formEncoded = (value: string): string => new URLSearchParams({ v: value }).toString().slice(2);

interface IssuerMetadata {
  jwksUri: string;
  introspectionEndpoint?: string;
}

export class TokenCheck {
  private metadata?: { value: IssuerMetadata; at: number };
  private failedAt?: number;
  private loading?: Promise<IssuerMetadata>;
  private keys?: { uri: string; set: RemoteJWKSet };

  constructor(private readonly settings: TokenSettings) {}

  /**
   * Reads the issuer's metadata and its keys once, before the server takes a request.
   * So a setting that leads nowhere stops the start, and not the first sign in. Throws a `StartError` that names what is wrong.
   */
  async start(): Promise<void> {
    const value = await this.loadMetadata();
    this.metadata = { value, at: this.settings.now() };
    try {
      await this.keySet(value.jwksUri).reload();
    } catch {
      throw new StartError("jwks_uri", "no_keys");
    }
  }

  async check(token: string): Promise<TokenResult> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.key, {
        algorithms: ALGORITHMS,
        issuer: this.settings.issuer,
        audience: this.settings.audience,
        requiredClaims: ["exp", "sub", "azp"],
        currentDate: new Date(this.settings.now()),
        ...(this.settings.requireAtJwt ? { typ: "at+jwt" } : {}),
      }));
    } catch (error) {
      const reason = refusalOf(error);
      if (reason) return { kind: "refused", reason };
      return { kind: "unavailable", part: error instanceof Unavailable ? error.part : "keys" };
    }
    if (Object.hasOwn(payload, "cnf")) return { kind: "refused", reason: "bound" };
    const { sub, azp, exp, scope } = payload;
    if (typeof sub !== "string" || sub === "" || typeof azp !== "string" || azp === "" || typeof exp !== "number") {
      return { kind: "refused", reason: "claims" };
    }
    const scopes = typeof scope === "string" ? scope.split(" ").filter(entry => entry !== "") : [];
    return { kind: "valid", token: { sub, azp, scopes, expiresAt: exp } };
  }

  /**
   * Whether a token that passed `check` is still active at its issuer: asked before a tool is called with it,
   * so that a grant that was taken back stops at its next call. Without a client of the server's own at the issuer, nothing is asked.
   */
  async stillActive(token: string): Promise<{ kind: "active" } | { kind: "refused"; reason: "inactive" } | { kind: "unavailable"; part: Unreachable }> {
    if (!this.settings.introspection) return { kind: "active" };
    try {
      return (await this.active(token, this.settings.introspection)) ? { kind: "active" } : { kind: "refused", reason: "inactive" };
    } catch (error) {
      return { kind: "unavailable", part: error instanceof Unavailable ? error.part : "introspection" };
    }
  }

  /** The key for a token's header. It is read only after the header's algorithm passed. */
  private readonly key: JWTVerifyGetKey = async (header, token) => {
    const { jwksUri } = await this.issuerMetadata();
    return this.keySet(jwksUri)(header, token);
  };

  /** The issuer's keys at an address. They are kept, and read again when a token names a key that is not among them. */
  private keySet(jwksUri: string): RemoteJWKSet {
    if (this.keys?.uri !== jwksUri) {
      this.keys = { uri: jwksUri, set: createRemoteJWKSet(new URL(jwksUri), { [customFetch]: this.settings.fetch, timeoutDuration: TIMEOUT_MS }) };
    }
    return this.keys.set;
  }

  private async issuerMetadata(): Promise<IssuerMetadata> {
    const kept = this.metadata;
    const now = this.settings.now();
    if (kept && now - kept.at < METADATA_MAX_AGE_MS) return kept.value;
    if (kept && this.failedAt !== undefined && now - this.failedAt < METADATA_RETRY_MS) return kept.value;
    this.loading ??= this.loadMetadata().finally(() => {
      this.loading = undefined;
    });
    try {
      const value = await this.loading;
      this.metadata = { value, at: this.settings.now() };
      this.failedAt = undefined;
      return value;
    } catch {
      this.failedAt = this.settings.now();
      if (kept) return kept.value;
      throw new Unavailable("metadata");
    }
  }

  /**
   * The issuer's metadata, used only if its `issuer` is the issuer's name letter for letter: that member is the `iss`
   * that a token carries. Each failure is a `StartError` that names what is wrong.
   */
  private async loadMetadata(): Promise<IssuerMetadata> {
    let document: unknown;
    const limit = timeLimit(TIMEOUT_MS);
    try {
      const response = await this.settings.fetch(this.settings.metadataUrl ?? metadataAddress(this.settings.issuer), {
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: limit.signal,
      });
      if (response.status === 200) document = await response.json();
      else await response.body?.cancel();
    } catch {
      document = undefined;
    } finally {
      limit.done();
    }
    if (!isPlainObject(document)) throw new StartError(this.settings.metadataUrl === undefined ? "MCP_ISSUER" : "MCP_ISSUER_METADATA_URL", "unreadable");
    if (document["issuer"] !== this.settings.issuer) throw new StartError("issuer", "another_issuer");
    return {
      jwksUri: this.endpoint(document, "jwks_uri"),
      ...(this.settings.introspection ? { introspectionEndpoint: this.endpoint(document, "introspection_endpoint") } : {}),
    };
  }

  /**
   * An endpoint that the metadata names, used as it is named. It has to be https. Plain http is taken on the machine
   * itself, and at the origin that a setting gave for the metadata: an issuer that is asked inside the network names
   * its keys and its introspection there.
   */
  private endpoint(document: Record<string, unknown>, member: "jwks_uri" | "introspection_endpoint"): string {
    const address = document[member];
    if (typeof address !== "string") throw new StartError(member, "not_in_metadata");
    const atGivenOrigin = this.settings.metadataUrl !== undefined && sameOrigin(address, this.settings.metadataUrl);
    if (!isSecure(address) && !atGivenOrigin) throw new StartError(member, "endpoint_not_allowed");
    return address;
  }

  /** Asks the issuer whether a token is still active. The token goes to its own issuer and nowhere else. */
  private async active(token: string, client: { clientId: string; clientSecret: string }): Promise<boolean> {
    const { introspectionEndpoint } = await this.issuerMetadata();
    if (introspectionEndpoint === undefined) throw new Unavailable("introspection");
    let response: Response;
    let answer: unknown;
    const limit = timeLimit(TIMEOUT_MS);
    try {
      response = await this.settings.fetch(introspectionEndpoint, {
        method: "POST",
        headers: {
          authorization: `Basic ${btoa(`${formEncoded(client.clientId)}:${formEncoded(client.clientSecret)}`)}`,
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString(),
        redirect: "manual",
        signal: limit.signal,
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Unavailable("introspection");
      }
      answer = await response.json();
    } catch {
      throw new Unavailable("introspection");
    } finally {
      limit.done();
    }
    return isPlainObject(answer) && answer["active"] === true;
  }
}
