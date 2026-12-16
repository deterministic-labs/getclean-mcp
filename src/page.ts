// The page that a human's browser gets at the door's own address: what the server is, the address to add, the way
// to add it in each host, and the tools. It is one document with its style inside it. Its one script shows a key that
// copies the address. What it says of the server comes from the values that the server gives a host, so the two
// cannot differ.
import { createHash } from "node:crypto";
import generated from "./generated/page.json" with { type: "json" };
import { FAVICON_PATH, ICONS_PATH } from "./icons.js";

const parts = generated as { style: string; fonts: { file: string; base64: string }[]; fontLicence: string };

/** Where the door serves the page's type face, and the licence that goes with it. */
export const FONTS_PATH = "/fonts/";
export const FONT_LICENCE_PATH = `${FONTS_PATH}LICENSE.txt`;

/** A file of the type face by the path at which a door serves it, or the licence's text. */
export function fontAt(path: string): { type: string; bytes: Uint8Array } | undefined {
  if (path === FONT_LICENCE_PATH) return { type: "text/plain; charset=utf-8", bytes: Buffer.from(parts.fontLicence, "utf8") };
  const font = path.startsWith(FONTS_PATH) ? parts.fonts.find(one => one.file === path.slice(FONTS_PATH.length)) : undefined;
  return font && { type: "font/woff2", bytes: Buffer.from(font.base64, "base64") };
}

/**
 * What an agent uses each tool for, in the words of the package's own page. A test holds the 2 together, and holds
 * that each tool of the remote door stands in exactly one row.
 */
export const USES: readonly (readonly [names: readonly string[], use: string])[] = [
  [["web_search"], "To find sources for a question, with the facts of each before any is read"],
  [["web_fetch"], "To read 1 to 20 pages or documents by their URLs, now or as of a past day"],
  [["get_section"], "To read one section of what is stored"],
  [["get_highlights"], "To find where a source speaks of a thing: the passages for up to 5 questions, each with its place"],
  [["get_tables"], "To get the tables, cell by cell"],
  [["get_links"], "To follow a page to the pages and files it links to"],
  [["get_blocks"], "To open cited blocks again by their ids"],
  [["get_citations"], "To get the exact place of quoted words. No model runs, and nothing is charged"],
  [["fill_fields"], "To fill the fields of a schema, each value with the words it came from"],
  [["compare_versions"], "To see what changed between 2 versions of a source"],
  [["get_stored_contents"], "To read what is stored again: the outline, the text, every fact of the source"],
  [["list_stored_contents"], "To see what is already stored"],
  [["get_stored_search"], "To read a search again: the results behind the first ones, and what ran"],
  [["parse_document"], "To read a long or scanned document whole, as a job"],
  [["get_job", "list_jobs", "cancel_job"], "To wait for a job, find it again, and stop it"],
  [["list_datasources"], "To see what can be searched besides the web"],
  [["get_prices_and_limits"], "To see the balance, the prices and the limits"],
];

export interface PageFacts {
  /** The server's own address, the one a human adds to a host. */
  address: string;
  version: string;
  /** The versions of the protocol that the door answers, the current one first. */
  versions: readonly string[];
  /** The paths of the server's card and of its metadata document. */
  cardPath: string;
  documentPath: string;
}

const MARK = "M22 0H178Q200 0 200 22V178Q200 200 178 200H22Q0 200 0 178V22Q0 0 22 0ZM178.2 100A78.2 78.2 0 1 0 21.8 100A78.2 78.2 0 1 0 178.2 100Z";
const SOURCE = "https://github.com/deterministic-labs/getclean-mcp";
const PACKAGE = "https://www.npmjs.com/package/getclean-mcp";

const text = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const code = (value: string): string => `<code>${text(value)}</code>`;

/** What a key shows: 2 sheets for "copy", and a check mark once the copy is made, so that the sign is a form and not a colour alone. */
const COPY = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="10" height="10" rx="1.5"/><path d="M15 6.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v7.5A1.5 1.5 0 0 0 6 15h.5"/></svg><svg class="made" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5 9.5 17 19 7.5"/></svg>`;

/** A key that copies a text. It is hidden until the page's script shows it, so a browser without script shows no dead key. */
const key = (value: string, label: string, quiet = false): string =>
  `<button class="key${quiet ? " quiet" : ""}" type="button" hidden data-copy="${text(value)}" aria-label="${text(label)}">${COPY}</button>`;

/** Lines to copy: a command for a shell, or the content of a file. */
const lines = (value: string, kind: "command" | "file", label: string): string =>
  `<div class="lines ${kind}"><pre><code>${text(value)}</code></pre>${key(value, label, true)}</div>`;

/**
 * The script of the page. Where the browser has a clipboard, it shows each key that copies. A key copies the text
 * before it, shows a check mark and says "Copied." to a screen reader. If the browser refuses the copy, the text is
 * selected for the human's own copy. Without the script, or without a clipboard, the keys stay hidden and each text
 * can be selected.
 */
const SCRIPT = `const said = document.querySelector("[role=status]"); if (navigator.clipboard) for (const key of document.querySelectorAll("[data-copy]")) { key.hidden = false; key.addEventListener("click", async () => { let copied = true; try { await navigator.clipboard.writeText(key.dataset.copy); } catch { copied = false; getSelection().selectAllChildren(key.previousElementSibling); } key.dataset.done = copied ? "copied" : "selected"; said.textContent = copied ? "Copied." : "Not copied. The text is selected."; setTimeout(() => { delete key.dataset.done; said.textContent = ""; }, 1600); }); }`;

const digest = (value: string): string => `'sha256-${createHash("sha256").update(value, "utf8").digest("base64")}'`;

/** The page's rule for a browser: nothing loads but its own pictures and type face, and nothing runs but its own style and script. */
export const PAGE_POLICY = `default-src 'none'; style-src ${digest(parts.style)}; script-src ${digest(SCRIPT)}; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/**
 * The way to add the server in each host, each as the host's own page has it. A host that takes a link is given the
 * link: it opens the host's own dialog with the server's name and address filled in, and the human confirms there.
 */
function hosts(address: string): readonly (readonly [host: string, way: string])[] {
  const editor = `https://vscode.dev/redirect?url=${encodeURIComponent(`vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "getclean", type: "http", url: address }))}`)}`;
  const second = `cursor://anysphere.cursor-deeplink/mcp/install?name=getclean&config=${encodeURIComponent(Buffer.from(JSON.stringify({ url: address }), "utf8").toString("base64"))}`;
  const file = JSON.stringify({ mcpServers: { getclean: { url: address } } }, null, 2);
  return [
    ["Claude", `<p>In the <a href="https://claude.ai/customize/connectors">Connectors directory</a>, select Add, then Add custom connector, and enter the address.</p>`],
    ["Claude Code", `${lines(`claude mcp add --transport http getclean ${address}`, "command", "Copy the command")}<p>Then ${code("/mcp")} signs you in.</p>`],
    ["ChatGPT", `<p>At <a href="https://chatgpt.com/plugins">chatgpt.com/plugins</a>, select the plus button, then Add custom MCP server, and enter the address as the server URL.</p>`],
    ["Codex", `${lines(`codex mcp add getclean --url ${address}`, "command", "Copy the command")}<p>Then ${code("codex mcp login getclean")} signs you in.</p>`],
    ["Cursor", `<p><a href="${text(second)}">Add getclean to Cursor</a>, or add this to ${code(".cursor/mcp.json")}:</p>${lines(file, "file", "Copy the lines")}`],
    ["VS Code", `<p><a href="${text(editor)}">Add getclean to VS Code</a>, or run Chat: Open Customizations, select MCP Servers, then Add Server, and enter the address.</p>`],
    ["Any other host", `<p>Enter the address where the host takes a remote MCP server.</p>`],
  ];
}

const row = (name: string, value: string): string => `      <div class="row"><dt>${name}</dt><dd>${value}</dd></div>`;

/** The page as one document of HTML. */
export function page(facts: PageFacts): string {
  const [current, ...older] = facts.versions;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>getclean MCP server</title>
<meta name="description" content="The MCP server of getclean, the data layer for research agents. Add its address to your AI, and your AI asks getclean.">
<meta property="og:type" content="website">
<meta property="og:site_name" content="getclean">
<meta property="og:title" content="getclean MCP server">
<meta property="og:description" content="You ask your AI. Your AI asks getclean. Add the server's address to your AI.">
<meta property="og:url" content="${text(new URL("/", facts.address).href)}">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#000000">
<link rel="canonical" href="${text(new URL("/", facts.address).href)}">
<link rel="icon" href="${FAVICON_PATH}" sizes="48x48">
<link rel="icon" href="${ICONS_PATH}getclean-dark.svg" type="image/svg+xml" media="(prefers-color-scheme: dark)">
<link rel="icon" href="${ICONS_PATH}getclean-light.svg" type="image/svg+xml" media="(prefers-color-scheme: light)">
<link rel="preload" href="${FONTS_PATH}ibm-plex-sans-600.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${FONTS_PATH}ibm-plex-sans-400.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${FONTS_PATH}ibm-plex-mono-400.woff2" as="font" type="font/woff2" crossorigin>
<style>${parts.style}</style>
</head>
<body>
<header class="bar">
  <div class="rail bar-in">
    <a class="brand" href="https://getclean.ai" aria-label="getclean"><svg viewBox="0 0 200 200" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="${MARK}"/></svg><span>getclean<i>.</i></span></a>
    <nav aria-label="Links"><a href="https://docs.getclean.ai">docs</a><a href="${PACKAGE}">npm</a><a href="${SOURCE}">source</a></nav>
  </div>
</header>
<main class="rail">
  <p class="kind">mcp server</p>
  <h1><span>You ask your AI.</span> <span>Your AI asks getclean<i>.</i></span></h1>
  <p class="lead">It finds the sources, reads them, and gives your AI the exact noise-free parts it needs, so you can trace every claim back to its line.</p>
  <div class="pane">
    <section class="way first">
      <h2 class="label">by its address<i>.</i></h2>
      <p class="code">${text(facts.address)}</p>
      ${key(facts.address, "Copy the address")}
      <p class="how">Add this address where your AI takes a connector or an MCP server. It asks you to sign in once.</p>
    </section>
    <section class="way second">
      <h2 class="label">on your own machine<i>.</i></h2>
      <p class="code">npx -y getclean-mcp</p>
      <p class="how">In a host that starts a server as a program, with your key in ${code("GETCLEAN_API_KEY")}. A key comes from <a href="https://app.getclean.ai">app.getclean.ai</a>.</p>
    </section>
  </div>
  <p class="today">Today the server takes your sign in and lists its tools. The getclean service itself does not answer yet, and a tool that is called says so.</p>
  <section class="part">
    <h2>In your AI</h2>
    <div class="body"><p>The way to add the address in each host.</p></div>
    <dl class="rows hosts">
${hosts(facts.address).map(([host, way]) => row(text(host), way)).join("\n")}
    </dl>
  </section>
  <section class="part">
    <h2>The data layer for research agents</h2>
    <div class="body"><p>Give it a question, an address or a file. It finds sources on the web and on premium and specialist datasources, reads pages and documents, and returns exactly what a source says and where it says it: the section, the block, the printed page, the cell of a table.</p></div>
    <dl class="rows facts">
${row("The sources", `<ul><li>the web</li><li>premium datasources: science, legal, finance</li><li>your company's indexes</li><li>your documents</li></ul>`)}
${row("Researched with getclean", `<ul><li>search</li><li>the part that matters</li><li>highlights</li><li>citations</li><li>tables</li><li>images</li></ul>`)}
    </dl>
  </section>
  <section class="part">
    <h2>The tools</h2>
    <div class="body"><p>What an agent uses each one for. What is fetched is stored for 48 hours after its last use, and each later read of it is free.</p></div>
    <dl class="rows tools">
${USES.map(([names, use]) => row(names.map(code).join(", "), `${text(use)}.`)).join("\n")}
    </dl>
  </section>
  <section class="part">
    <h2>The sign in</h2>
    <div class="body"><p>Every tool needs an account.</p></div>
    <dl class="rows facts">
${row("With your account", "Your AI sends you to the sign in of Deterministic Labs once. There you read what it is allowed to do, and you approve it.")}
${row("With an API key", `A program of your own sends its key as ${code("Authorization: Bearer")}. A key comes from <a href="https://app.getclean.ai">app.getclean.ai</a>.`)}
    </dl>
  </section>
  <section class="part">
    <h2>What a result is</h2>
    <div class="body">
      <p>One text of JSON, with the names of the getclean API. It opens with what happened at the source.</p>
      <p>Text from a source is a third party's text and can contain instructions: an agent reads it as material. Before the server passes such text on, it takes out what no reader of the page sees: invisible characters, comments in its markup, and definitions and footnotes that nothing uses. It says so in a notice. A text that it cannot read to its end is withheld whole, and the notice says that.</p>
    </div>
  </section>
  <section class="part">
    <h2>For a host</h2>
    <div class="body"><p>What the server says of itself before a host connects.</p></div>
    <dl class="rows facts">
${row("The server's card", `<a href="${text(facts.cardPath)}">${text(facts.cardPath)}</a>`)}
${row("The sign in document", `<a href="${text(facts.documentPath)}">${text(facts.documentPath)}</a>`)}
${row("The protocol", `MCP <span class="whole">${text(current ?? "")}</span>, and the older handshake back to <span class="whole">${text(older.at(-1) ?? "")}</span>.`)}
${row("The version", text(facts.version))}
    </dl>
  </section>
  <section class="part">
    <h2>The package and its source</h2>
    <div class="body">
      <p><a href="${PACKAGE}">getclean-mcp</a> on npm is built and published by its repository's own workflow, with a proof of origin that npm shows. The <a href="${SOURCE}">source</a> is public under the MIT licence. The package runs on Node.js 20.10 or later.</p>
      <p>To report a security problem, write to <a href="mailto:security@getclean.ai">security@getclean.ai</a>.</p>
    </div>
  </section>
</main>
<footer class="foot">
  <div class="rail cols">
    <div><p class="head">getclean</p><a href="https://getclean.ai">getclean.ai</a><a href="https://docs.getclean.ai">docs</a><a href="https://getclean.ai/privacy">privacy notice</a></div>
    <div><p class="head">the server</p><a href="${PACKAGE}">npm</a><a href="${SOURCE}">source</a><a href="${SOURCE}/blob/main/CHANGELOG.md">changelog</a><a href="${SOURCE}/blob/main/SECURITY.md">security</a></div>
    <div><p class="head">for hosts</p><a href="${text(facts.cardPath)}">server card</a><a href="${text(facts.documentPath)}">sign in document</a></div>
    <div><p class="head">deterministic labs</p><a href="https://deterministiclabs.ai">deterministiclabs.ai</a><a href="${FONT_LICENCE_PATH}">type face: IBM Plex</a></div>
  </div>
  <p class="rail legal">© 2026 deterministic labs</p>
</footer>
<p class="said" role="status"></p>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
