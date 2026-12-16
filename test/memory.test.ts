// What the server keeps of a call after the call has ended: nothing. A server that kept a part of each call until the
// call's time limit would have ended, 55 seconds, grew by all the calls of those seconds: the checks found 2 GB.
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { Api } from "../src/api.js";
import { buildServer } from "../src/server.js";
import { inPlace } from "./reading.js";

const collect = (globalThis as { gc?: () => void }).gc;

/** The heap in use after a collection, in MB. */
async function heapInUse(): Promise<number> {
  for (let round = 0; round < 3; round++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    collect!();
  }
  return process.memoryUsage().heapUsed / 1e6;
}

describe("after a call has ended", () => {
  it("the workers of these tests can ask for a collection", async () => {
    expect(collect).toBeTypeOf("function");
  });
  it("the server keeps nothing of it: 20,000 calls leave less than 8 MB behind", async () => {
    // The API is this object: it answers at once.
    const api = { call: async () => ({ balance: { amount: "1.00", currency: "USD" }, request_id: "req_test" }) } as unknown as Api;
    const handler = createMcpHandler(() => buildServer({ read: inPlace, door: "remote", api, caller: { credential: "k", identity: "key:k" }, version: "0.0.0-test" }));
    const call = async () => {
      const answer = await handler.fetch(new Request("http://test.local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_prices_and_limits", arguments: {} } }),
      }));
      return answer.text();
    };
    expect(await call()).toContain("req_test");
    for (let warm = 0; warm < 500; warm++) await call();
    const before = await heapInUse();
    for (let round = 0; round < 200; round++) {
      await Promise.all(Array.from({ length: 100 }, call));
      // A turn of the event loop, as each request from the network is one.
      await new Promise(resolve => setImmediate(resolve));
    }
    const left = (await heapInUse()) - before;
    console.log(`20,000 calls left ${left.toFixed(1)} MB behind`);
    expect(left).toBeLessThan(8);
  }, 120_000);
});
