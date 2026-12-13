// One key for one call that can be charged. The same call from the same caller within 10 minutes has the same key,
// so the API returns the first response and charges once. A call after those 10 minutes is new work.
//
// The 10 minutes are counted from the call's first use. For that the server keeps each call's key in its memory
// for 10 minutes. A call that it has no memory of gets the key of the clock's own 10-minute window, which every
// copy of the server makes alike. So one copy is exact. With several copies, or after a restart, the same call
// has the same key as long as both stand in one clock window, and a new key if the window's edge lies between them.
//
// A call is told by its request as the server sends it. So 2 calls with one key always have one body,
// and the API never meets a key that it knows with a body that it does not.
import { createHash } from "node:crypto";

export const WINDOW_MS = 10 * 60 * 1000;

/**
 * The key of a call in the clock's 10-minute window that `now` lies in. Every copy of the server makes the same one.
 * @param caller who calls, by an identity that stays the same when a token is renewed. Never a token's own bytes.
 * @param request the request as it is sent, as one text.
 */
export function callKey(caller: string, tool: string, request: string, now: number): string {
  const window = Math.floor(now / WINDOW_MS);
  const digest = createHash("sha256").update([caller, tool, request, String(window)].join("\n")).digest("base64url");
  return `mcp-${digest}`;
}

interface KeptKey {
  key: string;
  until: number;
  caller: string;
}

/** Kept keys by the digest of their call, the first kept standing first, with a share for each caller. */
class Kept {
  private readonly entries = new Map<string, KeptKey>();
  private readonly ofCaller = new Map<string, Set<string>>();

  constructor(
    private readonly most: number,
    private readonly mostOfOneCaller: number,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** Forgets from the front what is past its 10 minutes. */
  sweep(now: number): void {
    for (const [call, entry] of this.entries) {
      if (entry.until > now) break;
      this.drop(call);
    }
  }

  get(call: string, now: number): KeptKey | undefined {
    const entry = this.entries.get(call);
    return entry && entry.until > now ? entry : undefined;
  }

  /** Keeps a call's key. A caller past its share loses its own oldest call, and past the most the oldest of all goes. */
  put(call: string, entry: KeptKey): void {
    this.drop(call);
    const own = this.ofCaller.get(entry.caller);
    if (own && own.size >= this.mostOfOneCaller) this.drop(own.values().next().value!);
    if (this.entries.size >= this.most) this.drop(this.entries.keys().next().value!);
    this.entries.set(call, entry);
    const calls = this.ofCaller.get(entry.caller) ?? new Set<string>();
    calls.add(call);
    this.ofCaller.set(entry.caller, calls);
  }

  drop(call: string): void {
    const entry = this.entries.get(call);
    if (!entry) return;
    this.entries.delete(call);
    const own = this.ofCaller.get(entry.caller);
    own?.delete(call);
    if (own?.size === 0) this.ofCaller.delete(entry.caller);
  }
}

/**
 * The keys of the calls of the last 10 minutes, each kept from its first use.
 *
 * A caller whose credential nobody has checked yet could fill the memory with calls of made-up credentials and push
 * out the keys of everyone else. So there are 2 memories. A call of a caller that is known, since the server checked
 * its token or the API took its key, is kept among the known ones, where each caller has a share. A call of a caller
 * that is not known yet waits in a small memory of its own, and moves when the API has answered it.
 */
export class CallKeys {
  private readonly known: Kept;
  private readonly waiting: Kept;

  /**
   * @param most how many calls of known callers are remembered at once. Past it the oldest is forgotten first.
   * @param mostOfOneCaller the share of one caller among them.
   * @param mostWaiting how many calls wait at once for the API's first answer to their caller.
   */
  constructor(most = 100_000, mostOfOneCaller = 1_000, mostWaiting = 10_000) {
    this.known = new Kept(most, mostOfOneCaller);
    this.waiting = new Kept(mostWaiting, mostOfOneCaller);
  }

  get size(): number {
    return this.known.size + this.waiting.size;
  }

  private static call(caller: string, tool: string, request: string): string {
    return createHash("sha256").update([caller, tool, request].join("\n")).digest("base64url");
  }

  /**
   * The key of this call: the one of its first use if that was less than 10 minutes ago, or else a new one.
   * @param known whether the caller's credential has been checked already, as a token of the issuer has.
   */
  key(caller: string, tool: string, request: string, now: number, known = false): string {
    this.known.sweep(now);
    this.waiting.sweep(now);
    const call = CallKeys.call(caller, tool, request);
    const kept = this.known.get(call, now) ?? this.waiting.get(call, now);
    if (kept) return kept.key;
    const key = callKey(caller, tool, request, now);
    (known ? this.known : this.waiting).put(call, { key, until: now + WINDOW_MS, caller });
    return key;
  }

  /** The API took the caller's credential on this call. Its key is kept among the known callers', from its first use. */
  accept(caller: string, tool: string, request: string, key: string, firstUsed: number): void {
    const call = CallKeys.call(caller, tool, request);
    const now = firstUsed;
    if (this.known.get(call, now)) return;
    const waited = this.waiting.get(call, now);
    this.waiting.drop(call);
    this.known.put(call, waited ?? { key, until: firstUsed + WINDOW_MS, caller });
  }

  /** The API refused the caller's credential on this call. Nothing of the call is kept. */
  forget(caller: string, tool: string, request: string): void {
    this.waiting.drop(CallKeys.call(caller, tool, request));
  }
}
