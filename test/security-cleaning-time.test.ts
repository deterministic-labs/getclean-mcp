// The cleaning of a source's text has to run in time that grows with the length of the text and no faster: it runs
// on the one thread that serves every request, and a source's text is chosen by whoever writes the page.
// Found by a security review on 2026-12-13: 20,000 crafted characters took 10 seconds then.
import { describe, expect, it } from "vitest";
import { cleanText } from "../src/clean.js";
import { createRemoteDoor } from "../src/remote.js";

/** 20,000 characters, the size of one source's text in `web_fetch` and `get_stored_contents` when the agent says nothing. */
const BACKTICKS = "<!--" + "`".repeat(13_996) + "a".repeat(6_000);
/** 160,000 characters: the opening of a comment, 40,000 times, never closed. */
const OPENINGS = "<!--".repeat(40_000);

const timed = (text: string) => {
  const started = performance.now();
  const cleaned = cleanText(text);
  return { ms: performance.now() - started, cleaned };
};

describe("the time that the cleaning of one text takes", () => {
  it("cleans 20,000 characters of backticks after an opened comment in less than 250 ms", () => {
    const { ms, cleaned } = timed(BACKTICKS);
    expect(cleaned.text).toBe(BACKTICKS);
    expect(ms).toBeLessThan(250);
  }, 120_000);
  it("cleans 160,000 characters of comments that are opened and never closed in less than 250 ms", () => {
    const { ms } = timed(OPENINGS);
    expect(ms).toBeLessThan(250);
  }, 120_000);
});

describe("the door while one source's text is cleaned", () => {
  it("answers /healthz within 500 ms while a call reads a stored source of 20,000 characters", async () => {
    const API = "http://api.stub.test";
    const contents = {
      id: "cnt_3Fk9abCdEfGhIjKlMnOpQr", outcome: { kind: "delivered", reason: "whole" }, notices: [], markdown: BACKTICKS,
      source: { url: "https://example.com/report", title: "Report" }, request_id: "req_test",
    };
    let health: Promise<{ status: number; ms: number }> | undefined;
    // The API is answered here: stored contents whose text is the crafted one. Nothing leaves this process.
    // 50 ms after the API has answered, another visitor asks /healthz.
    const outbound: typeof fetch = async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      if (request.method === "GET" && request.url.startsWith(`${API}/v1/contents/`)) {
        const asked = performance.now() + 50;
        health = new Promise(resolve =>
          setTimeout(async () => {
            const answer = await door.fetch(new Request("https://mcp.test/healthz"));
            resolve({ status: answer.status, ms: performance.now() - asked });
          }, 50),
        );
        return Response.json(contents, { headers: { "request-id": "req_test" } });
      }
      return new Response(null, { status: 404 });
    };
    const door = createRemoteDoor({ publicUrl: "https://mcp.test/mcp", issuer: "https://auth.test/realms/labs", apiBaseUrl: API, fetch: outbound, log: () => {} });
    const answer = await door.fetch(new Request("https://mcp.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer gc-test-key" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_stored_contents", arguments: { contents_id: contents.id } } }),
    }));
    const text = await answer.text();
    expect(text).toContain("cnt_3Fk9abCdEfGhIjKlMnOpQr");
    const asked = await health!;
    expect(asked.status).toBe(200);
    expect(asked.ms, "how long /healthz waited for its answer, in ms").toBeLessThan(500);
  }, 120_000);
});
