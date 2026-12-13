// The memory of the keys of repeated calls: calls with API keys that the API refuses must take no place from a
// customer's calls. Found by a security review on 2026-12-13: 100,000 such calls pushed out every caller's keys then,
// so a call that a host sent again across the edge of a clock window got a new key and would have been charged again.
import { expect, it } from "vitest";
import { WINDOW_MS } from "../src/idempotency.js";
import { createRemoteDoor } from "../src/remote.js";

const API = "http://api.stub.test";
const REAL_KEY = "gc-a-real-key-of-a-customer";

it("control: with no other calls, the customer's second sending across the edge has the first one's key", async () => {
  const edge = Math.ceil(Date.now() / WINDOW_MS) * WINDOW_MS + WINDOW_MS;
  // The door's own clock, set by the test: 2 seconds before the edge of a clock window, then 2 seconds after it.
  let clock = edge - 2_000;
  const keys: string[] = [];
  const outbound: typeof fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    if (request.url.endsWith("/v1/search")) {
      keys.push(request.headers.get("idempotency-key")!);
      return Response.json({ id: "srch_1", outcome: { kind: "delivered" }, candidates: [], request_id: "req_1" }, { status: 201 });
    }
    return Response.json({}, { status: 200 });
  };
  const door = createRemoteDoor({ publicUrl: "https://mcp.test/mcp", issuer: "https://auth.test/realms/labs", apiBaseUrl: API, fetch: outbound, log: () => {}, now: () => clock });
  const send = async () => {
    const answer = await door.fetch(new Request("https://mcp.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${REAL_KEY}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_search", arguments: { query: "EU AI Act article 50 marking obligations" } } }),
    }));
    await answer.text();
  };
  await send();
  clock = edge + 2_000;
  await send();
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

it("keeps a customer's key of a repeated call while others send 100,000 calls with keys that the API refuses", async () => {
  const edge = Math.ceil(Date.now() / WINDOW_MS) * WINDOW_MS + WINDOW_MS;
  // The door's own clock, set by the test: 2 seconds before the edge of a clock window, then 2 seconds after it.
  let clock = edge - 2_000;
  const keysOfTheCustomer: string[] = [];
  // The API is answered here: it knows one key and refuses every other one. Nothing leaves this process.
  const outbound: typeof fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    if (request.headers.get("authorization") !== `Bearer ${REAL_KEY}`) {
      return Response.json({ type: "https://api.getclean.ai/problems/unauthenticated", title: "The key is unknown", status: 401 }, { status: 401 });
    }
    if (request.url.endsWith("/v1/search")) {
      keysOfTheCustomer.push(request.headers.get("idempotency-key")!);
      return Response.json({ id: "srch_1", outcome: { kind: "delivered" }, candidates: [], request_id: "req_1" }, { status: 201 });
    }
    return Response.json({}, { status: 200 });
  };
  const door = createRemoteDoor({ publicUrl: "https://mcp.test/mcp", issuer: "https://auth.test/realms/labs", apiBaseUrl: API, fetch: outbound, log: () => {}, now: () => clock });
  const send = async (key: string, name: string, args: object) => {
    const answer = await door.fetch(new Request("https://mcp.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    await answer.text();
  };
  await send(REAL_KEY, "web_search", { query: "EU AI Act article 50 marking obligations" });
  // 100,000 calls, each with a made-up key that the API refuses, and each charged nothing.
  for (let index = 0; index < 100_000; index += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) => send(`made-up-${index + offset}`, "get_citations", { contents_id: "cnt_3Fk9abCdEfGhIjKlMnOpQr", highlights: [`q${index + offset}`] })));
    // The API is answered inside this process, so no call ever waits for the network. Without this turn of the event
    // loop the 100,000 calls would be one unbroken job, and what a job has looked at through a weak reference is kept
    // until that job ends. A server gets each request from the network, which is such a turn.
    await new Promise(resolve => setImmediate(resolve));
  }
  // 4 seconds after the first sending, across the edge of the clock's window, the host sends the customer's call again.
  clock = edge + 2_000;
  await send(REAL_KEY, "web_search", { query: "EU AI Act article 50 marking obligations" });
  expect(keysOfTheCustomer).toHaveLength(2);
  expect(keysOfTheCustomer[1], "the second sending has the first one's key, so the API charges it once").toBe(keysOfTheCustomer[0]);
}, 300_000);
