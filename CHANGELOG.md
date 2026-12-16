# Changelog

Every notable change to `getclean-mcp`, newest first. The format follows Keep a Changelog, and the version numbers follow semantic versioning. Each entry names the version of the getclean API contract that the tools were derived from.

## 0.1.1 - 2026-12-16

Built against the getclean API contract 1.0.3, as 0.1.0 is. No tool, argument or result changes.

### Security

- The cleaning of a source's text ends only when a second cleaning would take nothing out. In 0.1.0, taking one thing out could uncover another, which was then passed on: a comment whose opening held an invisible character, a comment built around another comment, and a link reference definition that came to stand on a line of its own once a comment before it was gone.
- A comment that opens before a fenced block of code and ends after it is taken out with the block. In 0.1.0 the block's text was passed on as code.
- A link reference definition is taken out as one that no link uses if only its own title or another definition names its label, and also where it stands right after a definition that a link uses.

### Fixed

- A comment in the text of a block of code stays, since a reader sees it there. In 0.1.0 it was taken out of the block's `text` and kept in the same code in `markdown`.
- Bytes in base64 are never cleaned, also where the contract marks them as a source's own.
- A link reference definition is recognized in a text whose lines end in a carriage return and a line feed.
- The remote door stops at once on SIGTERM or SIGINT while its start still waits for the issuer. In 0.1.0 it listened for them only after its start, so a server that ran as the first process of its container did not hear them until then.

### Changed

- A joiner or a variation selector at the start of a line is taken out, as one at the start of the text already was.
- A text can be written so that each removal uncovers one more comment. Such a text is cleaned with its code kept as code for 4 rounds. After that, a comment is taken out wherever it stands, also in code.
- The remote door writes no log line for a health check that it answers with 200.

## 0.1.0 - 2026-12-13

The first release of the MCP server of getclean, built against the getclean API contract 1.0.3.

### Added

- 19 tools for a research run, each one operation of the API: `web_search`, `web_fetch`, `get_section`, `get_highlights`, `get_tables`, `get_links`, `get_blocks`, `get_citations`, `fill_fields`, `compare_versions`, `get_stored_contents`, `list_stored_contents`, `get_stored_search`, `parse_document`, `get_job`, `list_jobs`, `cancel_job`, `list_datasources` and `get_prices_and_limits`. Each tool's input schema is derived from the contract by a script.
- The local door: `npx -y getclean-mcp` over stdio, with an API key in `GETCLEAN_API_KEY`. It has one tool more, `parse_file`, which reads a file inside the folders of `GETCLEAN_UPLOAD_DIRS`.
- The remote door: `getclean-mcp --http`, the server over HTTP with the check of an access token, as it runs at `https://mcp.getclean.ai/mcp`.
- The MCP revision 2026-07-28, and the older handshake of the revisions from 2025-03-26 to 2025-11-25 on the same address.
- A result is one text of JSON with the API's own names. Before a source's text is passed on, the characters that no reader of the page can see and the comments in its markup are taken out, and a notice says so.
- One key for each call that can be charged, made by the server and kept for 10 minutes from the call's first use, so that a call sent twice is charged once.
