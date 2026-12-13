# Changelog

Every notable change to `getclean-mcp`, newest first. The format follows Keep a Changelog, and the version numbers follow semantic versioning. Each entry names the version of the getclean API contract that the tools were derived from.

## 0.1.0 - 2026-12-13

The first release of the MCP server of getclean, built against the getclean API contract 1.0.3.

### Added

- 19 tools for a research run, each one operation of the API: `web_search`, `web_fetch`, `get_section`, `get_highlights`, `get_tables`, `get_links`, `get_blocks`, `get_citations`, `fill_fields`, `compare_versions`, `get_stored_contents`, `list_stored_contents`, `get_stored_search`, `parse_document`, `get_job`, `list_jobs`, `cancel_job`, `list_datasources` and `get_prices_and_limits`. Each tool's input schema is derived from the contract by a script.
- The local door: `npx -y getclean-mcp` over stdio, with an API key in `GETCLEAN_API_KEY`. It has one tool more, `parse_file`, which reads a file inside the folders of `GETCLEAN_UPLOAD_DIRS`.
- The remote door: `getclean-mcp --http`, the server over HTTP with the check of an access token, as it runs at `https://mcp.getclean.ai/mcp`.
- The MCP revision 2026-07-28, and the older handshake of the revisions from 2025-03-26 to 2025-11-25 on the same address.
- A result is one text of JSON with the API's own names. Before a source's text is passed on, the characters that no reader of the page can see and the comments in its markup are taken out, and a notice says so.
- One key for each call that can be charged, made by the server and kept for 10 minutes from the call's first use, so that a call sent twice is charged once.
