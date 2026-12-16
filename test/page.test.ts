// The page that a human's browser gets at the door's own address. It has to say what the server says to a host, with
// each tool in the words of the package's own page, and a browser has to load and run nothing but the page's own parts.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { pageParts } from "../scripts/derive.js";
import { FAVICON_PATH, ICONS_PATH } from "../src/icons.js";
import { FONT_LICENCE_PATH, FONTS_PATH, page, PAGE_POLICY, USES } from "../src/page.js";
import { createRemoteDoor, listenerFor, SERVED_VERSIONS, type RemoteDoor } from "../src/remote.js";
import { PER_MINUTE } from "../src/remote-settings.js";
import { toolsFor } from "../src/server.js";
import { VERSION } from "../src/version.js";

const PUBLIC = "https://mcp.test/mcp";
const file = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url));
const door = (anonymousPerMinute?: number) =>
  createRemoteDoor({ publicUrl: PUBLIC, issuer: "https://auth.test/realms/labs", fetch: async () => new Response(null, { status: 404 }), log: () => {}, ...(anonymousPerMinute === undefined ? {} : { anonymousPerMinute }) });
const ask = (path: string, init: RequestInit = {}, theDoor = door()) => theDoor.fetch(new Request(`https://mcp.test${path}`, init), { address: "192.0.2.7" });
/** What a browser sends when a human opens an address in it. */
const BROWSER = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
const CLIENT = { accept: "application/json, text/event-stream" };
const pageText = async () => (await ask("/", { headers: BROWSER })).text();
const plain = (html: string) => html.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const digestOf = (text: string) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)];
/** The rows of one list of the page, as the name and the line of each. */
const rows = (html: string, list: string) => {
  const inside = new RegExp(`<dl class="rows ${list}">([\\s\\S]*?)</dl>`).exec(html);
  expect(inside, list).not.toBeNull();
  return all(inside![1]!, /<div class="row"><dt>([\s\S]*?)<\/dt><dd>([\s\S]*?)<\/dd><\/div>/g).map(row => [row[1]!, row[2]!] as const);
};

describe("the page at the door's own address", () => {
  it("is a document of HTML with the rule for a browser, and a browser can keep it", async () => {
    const theDoor = door();
    const first = await ask("/", { headers: BROWSER }, theDoor);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(first.headers.get("content-security-policy")).toBe(PAGE_POLICY);
    expect(first.headers.get("x-frame-options")).toBe("DENY");
    expect(first.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(first.headers.get("cache-control")).toBe("public, max-age=300");
    const html = await first.text();
    expect(html.startsWith("<!doctype html>\n<html lang=\"en\">")).toBe(true);
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
    const tag = first.headers.get("etag")!;
    expect(tag).toMatch(/^W\/"[0-9a-f]{32}"$/);
    const again = await ask("/", { headers: { ...BROWSER, "if-none-match": tag } }, theDoor);
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    const head = await ask("/", { method: "HEAD", headers: BROWSER }, theDoor);
    expect([head.status, head.headers.get("content-type"), await head.text()]).toEqual([200, "text/html; charset=utf-8", ""]);
    const post = await ask("/", { method: "POST", headers: BROWSER, body: "x" }, theDoor);
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
  });

  it("lets a browser run its one style and its one script, and load its own type face and pictures alone", async () => {
    const html = await pageText();
    const styles = all(html, /<style>([\s\S]*?)<\/style>/g);
    const scripts = all(html, /<script>([\s\S]*?)<\/script>/g);
    expect([styles.length, scripts.length]).toEqual([1, 1]);
    expect(all(html, /<script\b/g).length).toBe(1);
    expect(PAGE_POLICY).toBe(
      `default-src 'none'; style-src ${digestOf(styles[0]![1]!)}; script-src ${digestOf(scripts[0]![1]!)}; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    // Nothing of the page needs more than the rule gives: no style or script on an element, and nothing from another place.
    expect(all(html, /\sstyle=/g)).toEqual([]);
    expect(all(html, /\son[a-z]+=/g)).toEqual([]);
    expect(all(html, /<(?:img|iframe|object|embed|form|base|video|audio)\b/g)).toEqual([]);
    expect(all(html, /rel="stylesheet"/g)).toEqual([]);
    expect(all(styles[0]![1]!, /@import/g)).toEqual([]);
    const loaded = [...all(styles[0]![1]!, /url\(([^)]+)\)/g).map(match => match[1]!), ...all(html, /<link rel="(?:icon|preload)" href="([^"]+)"/g).map(match => match[1]!)];
    expect(loaded.length).toBeGreaterThanOrEqual(10);
    for (const address of loaded) expect(address.startsWith(FONTS_PATH) || address.startsWith(ICONS_PATH) || address === FAVICON_PATH, address).toBe(true);
  });

  it("says of the server what the server says to a host, and each address it names is answered", async () => {
    const html = await pageText();
    expect(html).toContain(`<p class="code">${PUBLIC}</p>`);
    expect(html).toContain(`<link rel="canonical" href="https://mcp.test/">`);
    const facts = Object.fromEntries(all(html, /<div class="row"><dt>([^<]+)<\/dt><dd>([\s\S]*?)<\/dd><\/div>/g).map(row => [row[1]!, row[2]!]));
    expect(facts["The version"]).toBe(VERSION);
    expect(facts["The protocol"]!.replace(/<[^>]+>/g, "")).toBe(`MCP ${SERVED_VERSIONS[0]}, and the older handshake back to ${SERVED_VERSIONS.at(-1)}.`);
    expect(facts["The server's card"]).toBe(`<a href="/mcp/server-card">/mcp/server-card</a>`);
    expect(facts["The sign in document"]).toBe(`<a href="/.well-known/oauth-protected-resource/mcp">/.well-known/oauth-protected-resource/mcp</a>`);
    const own = [...new Set(all(html, /(?:href|src)="(\/[^"]*)"/g).map(match => match[1]!))];
    expect(own).toEqual(expect.arrayContaining(["/mcp/server-card", "/.well-known/oauth-protected-resource/mcp", FONT_LICENCE_PATH, FAVICON_PATH]));
    const theDoor = door(1000);
    for (const path of own) expect((await ask(path, {}, theDoor)).status, path).toBe(200);
  });

  it("has each tool of the remote door once, with the line of the package's own page", async () => {
    expect(USES.flatMap(([names]) => names)).toEqual(toolsFor("remote").map(({ tool }) => tool.name));
    const table = all(file("README.md").toString("utf8"), /^\| (`[a-z_`, ]+`) \| (.+) \|$/gm).map(row => [row[1]!.replaceAll("`", "").split(", "), row[2]!]);
    expect(table).toEqual(USES);
    const html = await pageText();
    expect(rows(html, "tools")).toEqual(USES.map(([names, use]) => [names.map(name => `<code>${name}</code>`).join(", "), `${use}.`]));
  });

  it("gives each host the server's own address, in that host's own form", async () => {
    const html = await pageText();
    const ways = Object.fromEntries(rows(html, "hosts"));
    expect(Object.keys(ways)).toEqual(["Claude", "Claude Code", "ChatGPT", "Codex", "Cursor", "VS Code", "Any other host"]);
    const copied = (way: string) => all(way, /data-copy="([^"]*)"/g).map(match => plain(match[1]!));
    expect(copied(ways["Claude Code"]!)).toEqual([`claude mcp add --transport http getclean ${PUBLIC}`]);
    expect(copied(ways["Codex"]!)).toEqual([`codex mcp add getclean --url ${PUBLIC}`]);
    expect(copied(ways["Cursor"]!).map(lines => JSON.parse(lines))).toEqual([{ mcpServers: { getclean: { url: PUBLIC } } }]);
    // A link that adds the server holds the server's name and address in the form that its host reads.
    const link = (way: string) => plain(/<a href="([^"]+)">Add getclean to /.exec(way)![1]!);
    const editor = new URL(link(ways["VS Code"]!));
    expect(`${editor.origin}${editor.pathname}`).toBe("https://vscode.dev/redirect");
    const inner = editor.searchParams.get("url")!;
    expect(inner.startsWith("vscode:mcp/install?")).toBe(true);
    expect(JSON.parse(decodeURIComponent(inner.slice("vscode:mcp/install?".length)))).toEqual({ name: "getclean", type: "http", url: PUBLIC });
    const second = new URL(link(ways["Cursor"]!));
    expect(`${second.protocol}//${second.host}${second.pathname}`).toBe("cursor://anysphere.cursor-deeplink/mcp/install");
    expect(second.searchParams.get("name")).toBe("getclean");
    expect(JSON.parse(Buffer.from(second.searchParams.get("config")!, "base64").toString("utf8"))).toEqual({ url: PUBLIC });
  });

  it("shows a key that copies only once its script runs, and each key copies what stands beside it", async () => {
    const html = await pageText();
    const keys = all(html, /<button\b[^>]*>/g).map(match => match[0]);
    expect(keys.length).toBe(4);
    for (const key of keys) expect(key).toMatch(/^<button class="key(?: quiet)?" type="button" hidden data-copy="[^"]+" aria-label="Copy the (?:address|command|lines)">$/);
    expect(/<p class="code">([^<]+)<\/p>\s*<button class="key" type="button" hidden data-copy="([^"]+)"/.exec(html)!.slice(1)).toEqual([PUBLIC, PUBLIC]);
    const blocks = all(html, /<div class="lines (?:command|file)"><pre><code>([\s\S]*?)<\/code><\/pre><button class="key quiet" type="button" hidden data-copy="([^"]*)"/g);
    expect(blocks.length).toBe(3);
    for (const block of blocks) expect(block[1]).toBe(block[2]);
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(script).toContain("key.hidden = false");
    // A key shows only where the browser has a clipboard. A copy that the browser refuses selects the text instead.
    expect(script).toMatch(/^const said = document\.querySelector\("\[role=status\]"\); if \(navigator\.clipboard\) for \(/);
    expect(script).toContain("catch { copied = false; getSelection().selectAllChildren(key.previousElementSibling); }");
    // Until the script shows a key, the style hides it, and no rule of the style can show it before.
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    expect(style).toMatch(/\.key\[hidden\] \{ display: none; \}/);
  });

  it("says a copy by a form and in words, not by a colour alone", async () => {
    const html = await pageText();
    // Each key holds 2 drawings: the sheets, and a check mark that the style shows once the copy is made.
    for (const key of all(html, /<button\b[^>]*>([\s\S]*?)<\/button>/g)) expect(all(key[1]!, /<svg( class="made")? viewBox="0 0 24 24" aria-hidden="true">/g).map(match => match[1])).toEqual([undefined, ' class="made"']);
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    expect(style).toContain('.key .made, .key[data-done="copied"] svg { display: none; }');
    expect(style).toContain('.key[data-done="copied"] .made { display: block; }');
    // A screen reader is told in words, in a place that takes no room on the page.
    expect(all(html, /<p class="said" role="status"><\/p>/g).length).toBe(1);
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(script).toContain('said.textContent = copied ? "Copied." : "Not copied. The text is selected."');
    expect(script).toContain('key.dataset.done = copied ? "copied" : "selected"');
  });

  it("keeps an odd address of the server inside the places where it stands", () => {
    // The settings take no such address. A program that makes a door itself can give one.
    const html = page({ address: 'https://a"b.test/x<y>&z/mcp', version: "1.2.3", versions: ["2026-07-28", "2025-03-26"], cardPath: "/mcp/server-card", documentPath: "/.well-known/oauth-protected-resource/mcp" });
    const own = new URL("/", 'https://a"b.test/x<y>&z/mcp').href;
    expect(own).toContain('"');
    const escaped = own.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
    expect(html).toContain(`<link rel="canonical" href="${escaped}">`);
    expect(html).toContain(`<meta property="og:url" content="${escaped}">`);
    // Outside its script and its style, the page has no quote, angle bracket or ampersand of the address as it is.
    expect(all(html.replace(/<(script|style)>[\s\S]*?<\/\1>/g, ""), /a"b\.test|x<y>|>&z/g)).toEqual([]);
  });

  it("says the product in the sentences of the product's own site, letter for letter", async () => {
    const html = plain(await pageText());
    expect(html).toContain("<h1><span>You ask your AI.</span> <span>Your AI asks getclean<i>.</i></span></h1>");
    expect(html).toContain('<p class="lead">It finds the sources, reads them, and gives your AI the exact noise-free parts it needs, so you can trace every claim back to its line.</p>');
    expect(html).toContain(
      "<p>Give it a question, an address or a file. It finds sources on the web and on premium and specialist datasources, reads pages and documents, and returns exactly what a source says and where it says it: the section, the block, the printed page, the cell of a table.</p>",
    );
    const lists = Object.fromEntries(rows(html, "facts").map(([name, line]) => [name, all(line, /<li>([^<]+)<\/li>/g).map(match => match[1]!)]));
    expect(lists["The sources"]).toEqual(["the web", "premium datasources: science, legal, finance", "your company's indexes", "your documents"]);
    expect(lists["Researched with getclean"]).toEqual(["search", "the part that matters", "highlights", "citations", "tables", "images"]);
  });

  it("is counted with its type face, the card and the pictures for one address", async () => {
    const theDoor = door(2);
    expect([(await ask("/", {}, theDoor)).status, (await ask(`${FONTS_PATH}ibm-plex-sans-400.woff2`, {}, theDoor)).status]).toEqual([200, 200]);
    const third = await ask("/", {}, theDoor);
    expect([third.status, third.headers.get("retry-after")]).toEqual([429, expect.stringMatching(/^\d+$/)]);
  });

  it("can be opened in one minute by 50 humans behind one address, with the count as it is set by itself", async () => {
    // One view of the page asks for the page and for each thing of the door that the page names to a browser.
    const html = await pageText();
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    const view = new Set(["/", ...all(style, /url\(([^)]+)\)/g).map(match => match[1]!), ...all(html, /<link rel="icon" href="([^"]+)"/g).map(match => match[1]!)]);
    expect(view.size).toBe(8);
    expect(PER_MINUTE.anonymous / view.size).toBeGreaterThanOrEqual(50);
    const theDoor = door();
    for (let human = 0; human < 50; human++) for (const path of view) expect((await ask(path, {}, theDoor)).status, `${human} ${path}`).toBe(200);
  });
});

describe("the page's type face", () => {
  it("is served as the files in assets/fonts, byte for byte, with its licence", async () => {
    const style = pageParts().style;
    const faces = all(style, /url\((\/fonts\/[^)]+)\) format\("woff2"\)/g).map(match => match[1]!);
    expect(faces).toEqual(["ibm-plex-sans-400", "ibm-plex-sans-500", "ibm-plex-sans-600", "ibm-plex-mono-400"].map(name => `${FONTS_PATH}${name}.woff2`));
    const theDoor = door();
    for (const path of faces) {
      const answer = await ask(path, {}, theDoor);
      expect([answer.status, answer.headers.get("content-type"), answer.headers.get("cache-control")], path).toEqual([200, "font/woff2", "public, max-age=86400"]);
      const bytes = Buffer.from(await answer.arrayBuffer());
      expect(bytes.subarray(0, 4).toString("latin1"), path).toBe("wOF2");
      expect(bytes.equals(file(`assets${path}`)), path).toBe(true);
    }
    const licence = await ask(FONT_LICENCE_PATH, {}, theDoor);
    expect([licence.status, licence.headers.get("content-type")]).toEqual([200, "text/plain; charset=utf-8"]);
    const words = await licence.text();
    expect(words).toBe(file("assets/fonts/LICENSE.txt").toString("utf8"));
    expect(words).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect(words).toContain("IBM Corp.");
    for (const path of [FONTS_PATH, `${FONTS_PATH}other.woff2`, `${FONTS_PATH}ibm-plex-sans-400.woff2/`, "/fonts"]) expect((await ask(path, {}, theDoor)).status, path).toBe(404);
  });

  it("is brought into the code fresh from the files", () => {
    expect(JSON.parse(file("src/generated/page.json").toString("utf8"))).toEqual(pageParts());
  });
});

describe("a browser at the address of the protocol", () => {
  it("is led to the page, and a client of the protocol is answered as before", async () => {
    for (const method of ["GET", "HEAD"]) {
      const led = await ask("/mcp", { method, headers: BROWSER });
      expect([led.status, led.headers.get("location"), led.headers.get("vary"), await led.text()], method).toEqual([303, "/", "Accept", ""]);
    }
    // A client that asks for a stream, or says nothing of what it takes, gets the protocol's own answer.
    for (const headers of [CLIENT, { accept: "text/event-stream" }, { accept: "text/html, text/event-stream" }, {}] as Record<string, string>[]) {
      const answer = await ask("/mcp", { headers });
      // The one address gives 2 answers by what a request says it takes. A cache between has to know that.
      expect([answer.status, answer.headers.get("allow"), answer.headers.get("vary")], JSON.stringify(headers)).toEqual([405, "POST", "Accept"]);
    }
    // What a browser's page could send without a credential is refused as any such request.
    const refused = await ask("/mcp", { method: "POST", headers: { ...BROWSER, "content-type": "application/json" }, body: "{}" });
    expect([refused.status, refused.headers.get("www-authenticate")?.startsWith("Bearer resource_metadata=")]).toEqual([401, true]);
  });
});

describe("a server whose own address is the root of its origin", () => {
  const atRoot = () => createRemoteDoor({ publicUrl: "https://mcp.test/", issuer: "https://auth.test/realms/labs", fetch: async () => new Response(null, { status: 404 }), log: () => {} });
  const askRoot = (path: string, init: RequestInit = {}) => atRoot().fetch(new Request(`https://mcp.test${path}`, init), { address: "192.0.2.7" });
  it("gives a browser the page at that address, and a client the protocol's answer", async () => {
    for (const method of ["GET", "HEAD"]) {
      const shown = await askRoot("/", { method, headers: BROWSER });
      expect([shown.status, shown.headers.get("content-type"), shown.headers.get("location"), shown.headers.get("vary")], method).toEqual([200, "text/html; charset=utf-8", null, "Accept"]);
    }
    expect(await (await askRoot("/", { headers: BROWSER })).text()).toContain('<p class="code">https://mcp.test/</p>');
    const client = await askRoot("/", { headers: CLIENT });
    expect([client.status, client.headers.get("allow"), client.headers.get("vary")]).toEqual([405, "POST", "Accept"]);
    const refused = await askRoot("/", { method: "POST", headers: { ...CLIENT, "content-type": "application/json" }, body: "{}" });
    expect(refused.status).toBe(401);
  });
  it("serves its card and its metadata document at paths of one slash", async () => {
    const html = await (await askRoot("/", { headers: BROWSER })).text();
    const own = [...new Set(all(html, /href="(\/[^"]*)"/g).map(match => match[1]!))];
    expect(own).toEqual(expect.arrayContaining(["/server-card", "/.well-known/oauth-protected-resource"]));
    for (const path of own) {
      expect(path.startsWith("//"), path).toBe(false);
      expect((await askRoot(path)).status, path).toBe(200);
    }
  });
});

describe("the layer under the door, which reads a request from the network", () => {
  /** Sends bytes to a server of this layer and returns the head of what comes back. */
  const raw = async (door: RemoteDoor, bytes: string): Promise<string> => {
    const server = createServer(listenerFor(door));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      return await new Promise<string>((resolve, reject) => {
        const socket = connect((server.address() as AddressInfo).port, "127.0.0.1", () => socket.write(bytes));
        let got = "";
        socket.on("data", chunk => (got += chunk.toString("latin1")));
        socket.on("end", () => resolve(got));
        socket.on("error", reject);
        setTimeout(() => socket.destroy(new Error("no answer within 5 seconds")), 5_000).unref();
      });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
  const head = (answer: string) => answer.split("\r\n\r\n")[0]!.toLowerCase().split("\r\n");
  it("has the header on the answers that it writes itself: for a request that no door can take, and when a door fails", async () => {
    // TRACE is a method that a web request cannot have, so the layer answers before the door is asked.
    const refused = head(await raw(door(), "TRACE / HTTP/1.1\r\nHost: mcp.test\r\nConnection: close\r\n\r\n"));
    expect([refused[0], refused.includes("x-content-type-options: nosniff")]).toEqual(["http/1.1 400 bad request", true]);
    const broken: RemoteDoor = { start: async () => {}, fetch: async () => Promise.reject(new Error("a door that fails")), close: async () => {} };
    const failed = head(await raw(broken, "GET / HTTP/1.1\r\nHost: mcp.test\r\nConnection: close\r\n\r\n"));
    expect([failed[0], failed.includes("x-content-type-options: nosniff")]).toEqual(["http/1.1 500 internal server error", true]);
    const served = head(await raw(door(), "GET / HTTP/1.1\r\nHost: mcp.test\r\nConnection: close\r\n\r\n"));
    expect([served[0], served.includes("x-content-type-options: nosniff"), served.includes("content-type: text/html; charset=utf-8")]).toEqual(["http/1.1 200 ok", true, true]);
  });
});

describe("every answer of the door", () => {
  it("has a browser take its content type as stated", async () => {
    const theDoor = door();
    const tag = (await ask("/", {}, theDoor)).headers.get("etag")!;
    const key = { authorization: "Bearer gc-a-key-of-the-test" };
    const call = (body: object) => ({ method: "POST", headers: { ...CLIENT, ...key, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) });
    const asked: [string, number, string, RequestInit][] = [
      ["the page", 200, "/", {}],
      ["the page, known", 304, "/", { headers: { "if-none-match": tag } }],
      ["a font", 200, `${FONTS_PATH}ibm-plex-mono-400.woff2`, {}],
      ["a picture", 200, `${ICONS_PATH}getclean-dark.svg`, {}],
      ["the favicon", 200, FAVICON_PATH, {}],
      ["the card", 200, "/mcp/server-card", {}],
      ["the card, asked first", 204, "/mcp/server-card", { method: "OPTIONS" }],
      ["the document", 200, "/.well-known/oauth-protected-resource/mcp", {}],
      ["the health address", 200, "/healthz", {}],
      ["no such path", 404, "/nothing", {}],
      ["a wrong method", 405, "/", { method: "DELETE" }],
      ["a browser at the protocol's address", 303, "/mcp", { headers: BROWSER }],
      ["a client's GET", 405, "/mcp", { headers: CLIENT }],
      ["no credential", 401, "/mcp", { method: "POST", headers: CLIENT, body: "{}" }],
      ["2 credentials", 400, "/mcp", { method: "POST", headers: [["authorization", "Bearer a"], ["authorization", "Bearer b"]], body: "{}" }],
      ["another origin", 403, "/mcp", { method: "POST", headers: { ...CLIENT, ...key, origin: "https://elsewhere.test" }, body: "{}" }],
      ["a list of the tools", 200, "/mcp", call({ method: "tools/list", params: {} })],
      ["a body that is no JSON", 400, "/mcp", { method: "POST", headers: { ...CLIENT, ...key, "content-type": "application/json" }, body: "{" }],
    ];
    for (const [what, status, path, init] of asked) {
      const answer = await ask(path, init, theDoor);
      expect([what, answer.status, answer.headers.get("x-content-type-options")]).toEqual([what, status, "nosniff"]);
    }
  });
});
