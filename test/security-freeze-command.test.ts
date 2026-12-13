// The command `getclean-mcp --http`, as a process of its own, has to answer another request while it cleans one
// source's text. Found by a security review on 2026-12-13. The API and the issuer are answered by this file on 127.0.0.1.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, get, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ISSUER = "https://auth.test/realms/labs";
/** 20,000 characters, the size of one source's text in `get_stored_contents` when the agent says nothing. */
const CRAFTED = "<!--" + "`".repeat(13_996) + "a".repeat(6_000);
const listen = async (server: HttpServer) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

let issuer: HttpServer;
let api: HttpServer;
let issuerAt = "";
let apiAt = "";
beforeAll(async () => {
  const { publicKey } = await generateKeyPair("ES256");
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: "es", alg: "ES256", use: "sig" }] };
  issuer = createServer((req, res) => {
    const body =
      req.url === "/realms/labs/.well-known/oauth-authorization-server" ? { issuer: ISSUER, jwks_uri: `${issuerAt}/realms/labs/certs` } : req.url === "/realms/labs/certs" ? jwks : undefined;
    if (body === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  issuerAt = await listen(issuer);
  api = createServer((req, res) => {
    if (req.method !== "GET" || !req.url?.startsWith("/v1/contents/")) return void res.writeHead(404).end();
    const contents = { id: "cnt_3Fk9abCdEfGhIjKlMnOpQr", outcome: { kind: "delivered", reason: "whole" }, notices: [], markdown: CRAFTED, source: { url: "https://example.com/r", title: "R" }, request_id: "req_test" };
    res.writeHead(200, { "content-type": "application/json", "request-id": "req_test" }).end(JSON.stringify(contents));
  });
  apiAt = await listen(api);
});
afterAll(() => {
  issuer.close();
  api.close();
});

it("the command answers /healthz within 500 ms while one call reads a stored source of 20,000 characters", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "src/bin.ts", "--http"], {
    cwd: ROOT,
    env: {
      PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: process.env["TMPDIR"] ?? "",
      PORT: "0", HOST: "127.0.0.1", MCP_PUBLIC_URL: "http://127.0.0.1/mcp", MCP_ISSUER: ISSUER,
      MCP_ISSUER_METADATA_URL: `${issuerAt}/realms/labs/.well-known/oauth-authorization-server`, GETCLEAN_BASE_URL: apiAt,
    },
  });
  let out = "";
  child.stdout.on("data", chunk => (out += String(chunk)));
  try {
    while (!out.includes('"event":"start"')) {
      if (child.exitCode !== null) throw new Error("the command ended before it started");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const port = (JSON.parse(out.split("\n").find(line => line.includes('"event":"start"'))!) as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const started = performance.now();
    const call = fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer gc-test-key" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_stored_contents", arguments: { contents_id: "cnt_3Fk9abCdEfGhIjKlMnOpQr" } } }),
    }).then(answer => answer.text());
    let finished = false;
    const waits: number[] = [];
    const failures: string[] = [];
    // Each ask on a connection of its own, as another visitor's.
    const ask = () =>
      new Promise<void>(resolve => {
        const asked = performance.now();
        get(`${base}/healthz`, { agent: false }, answer => {
          answer.resume();
          answer.on("end", () => {
            waits.push(performance.now() - asked);
            resolve();
          });
        }).on("error", error => {
          failures.push((error as NodeJS.ErrnoException).code ?? error.message);
          resolve();
        });
      });
    const health = (async () => {
      while (!finished) {
        await ask();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    })();
    const text = await call;
    const callMs = performance.now() - started;
    finished = true;
    await health;
    console.log(`the call took ${Math.round(callMs)} ms; /healthz was answered ${waits.length} times, its longest wait ${Math.round(Math.max(...waits))} ms; failed asks: ${failures.length}`);
    expect(text).toContain("cnt_3Fk9abCdEfGhIjKlMnOpQr");
    expect(failures).toEqual([]);
    expect(Math.max(...waits), "the longest wait of /healthz, in ms").toBeLessThan(500);
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
}, 120_000);
