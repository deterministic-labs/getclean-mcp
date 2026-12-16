# getclean-mcp

The MCP server of getclean, the data layer for research agents. A product of [Deterministic Labs](https://deterministiclabs.ai).

You ask your AI. Your AI asks getclean. It finds the sources, reads them, and gives your AI the exact noise-free parts it needs, so you can trace every claim back to its line.

Give it a question, an address or a file. It finds sources on the web and on premium and specialist datasources, reads pages and documents, and returns exactly what a source says and where it says it: the section, the block, the printed page, the cell of a table.

The server gives an agent in a chat product or in a coding agent the tools for a whole research run: find sources, read a source, read the part it needs, find the lines that answer, get the exact place of a quote, see what changed between 2 versions, and read a long document to its end.

## Connect

**By its address.** In a host that takes a server by its address, add:

```
https://mcp.getclean.ai/mcp
```

The host asks you to sign in once. On the sign in page you read what the agent is allowed to do, and you approve it. [mcp.getclean.ai](https://mcp.getclean.ai) has the way to add the address in each host.

**On your own machine.** In a host that starts a server as a program:

```json
{
  "mcpServers": {
    "getclean": {
      "command": "npx",
      "args": ["-y", "getclean-mcp"],
      "env": { "GETCLEAN_API_KEY": "your key" }
    }
  }
}
```

A key comes from [app.getclean.ai](https://app.getclean.ai). Node.js 20.10 or later.

This way has one tool more, `parse_file`, which reads a file from your machine and sends it to getclean to be read. It reads a file only inside the folders that you name in `GETCLEAN_UPLOAD_DIRS`, each by its whole path. Without that setting it reads none.

## The tools

| Tool | What an agent uses it for |
|---|---|
| `web_search` | To find sources for a question, with the facts of each before any is read |
| `web_fetch` | To read 1 to 20 pages or documents by their URLs, now or as of a past day |
| `get_section` | To read one section of what is stored |
| `get_highlights` | To find where a source speaks of a thing: the passages for up to 5 questions, each with its place |
| `get_tables` | To get the tables, cell by cell |
| `get_links` | To follow a page to the pages and files it links to |
| `get_blocks` | To open cited blocks again by their ids |
| `get_citations` | To get the exact place of quoted words. No model runs, and nothing is charged |
| `fill_fields` | To fill the fields of a schema, each value with the words it came from |
| `compare_versions` | To see what changed between 2 versions of a source |
| `get_stored_contents` | To read what is stored again: the outline, the text, every fact of the source |
| `list_stored_contents` | To see what is already stored |
| `get_stored_search` | To read a search again: the results behind the first ones, and what ran |
| `parse_document` | To read a long or scanned document whole, as a job |
| `get_job`, `list_jobs`, `cancel_job` | To wait for a job, find it again, and stop it |
| `list_datasources` | To see what can be searched besides the web |
| `get_prices_and_limits` | To see the balance, the prices and the limits |

What is fetched is stored for 48 hours after its last use. Each later read of it is free.

## What a result is

One text of JSON, with the names of the getclean API. It opens with what happened at the source. Text from a source is a third party's text and can contain instructions: an agent reads it as material. Before the server passes such text on, it takes out what no reader of the page sees: invisible characters, comments in its markup, and definitions and footnotes that nothing uses. It says so in a notice. A text that it cannot read to its end is withheld whole, and the notice says that.

## Develop

```sh
pnpm install
pnpm derive      # writes each tool's input schema from the API's contract
pnpm typecheck
pnpm test:unit   # needs nothing but this repository
pnpm test:mock   # needs a mock of the API at GETCLEAN_MOCK_URL
```

Each tool is one operation of the API's contract, `contract/openapi.yaml`. A tool's name, title, description and arguments are in `src/tool-map.json`, and its input schema is derived from the contract by `scripts/derive.ts`. The tests in `test/gates.test.ts` hold the two together.

## Versioning

This is getclean-mcp 0.1.2, built against version 1.0.3 of the getclean API contract. The package's version starts at 0.1.0 and moves to 1.0.0 with the service's first release. A tool's name, its arguments and the form of its result change only by addition within a major version.

## Links

- Documentation: https://docs.getclean.ai
- The API contract: https://github.com/deterministic-labs/getclean-api
- The SDKs: [getclean for TypeScript](https://github.com/deterministic-labs/getclean-typescript), [getclean for Python](https://github.com/deterministic-labs/getclean-python)
- Changes: [CHANGELOG.md](./CHANGELOG.md)
- Security: [SECURITY.md](./SECURITY.md)
- Licence: MIT, [LICENSE](./LICENSE)
