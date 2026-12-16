# Changelog

Every notable change to `getclean-mcp`, newest first. The format follows Keep a Changelog, and the version numbers follow semantic versioning. Each entry names the version of the getclean API contract that the tools were derived from.

## 0.1.2 - 2026-12-16

Built against the getclean API contract 1.0.3, as 0.1.1 is. No tool is added or removed, and no argument changes. A result can come with a text withheld: see "Changed".

### Security

- The cleaning of a source's text reads the text as its standards read it: the markdown as the GitHub flavour of CommonMark, and the HTML that it renders to as the HTML standard reads a page. Versions 0.1.0 and 0.1.1 read markdown by patterns of their own, and a text could be written that those patterns read differently than a reader's program does. So those versions passed on words that no reader sees: a comment written as a processing instruction, as a declaration or as a CDATA section, a comment that ends in `--!>`, a comment after a backtick that a backslash takes away, and a definition that nothing uses where it stands after a heading, in a block quote or in a list item.
- What a comment with no end swallows is taken out with it, be it raw HTML or the markdown after it. A browser shows none of it.
- A footnote's own text that no reference uses is taken out, and each definition after the first of one label.

### Fixed

- A request whose body stops before its declared end, as a front sends one that it cuts at its own bound, no longer holds a stop of the remote door: a stop closes its connection at once, since no call is in work for it. When its sender leaves, the door ends the request and writes a line for it with `gone`. In 0.1.1 such a request never ended in the door, got no line, and a stop waited for it until the server was ended by force. A request has 60 seconds to arrive whole.
- Words that a reader sees stay: after an empty comment `<!-->`, in an indented block of code, in a fenced block inside a list item, and in a line that has the form of a definition and is none. Versions 0.1.0 and 0.1.1 took them out.

### Changed

- A text that the server cannot read to its end is withheld whole. Its member comes empty, and the notice `characters_removed` says so. This holds for a text that still changes after 4 rounds of cleaning, for one that takes longer than its time limit, which is 2 seconds and 40 milliseconds for each 1,000 characters, and for one that makes the reading fail. In 0.1.1 a text of more than 4 layers lost every comment, also one in code, and was passed on.
- The reading runs in a worker beside the server, one text at a time, with at most 384 MB of memory. A string with no `<` and, on a page of markdown, no `]:` is not read at all. An operator gives the server room for that worker.
- A definition that is taken out leaves the end of its line in the text. In 0.1.1 the whole line went.
- A string that is one line of a page, such as a title or a cell, is read as a line: a comment in any form goes, and a line in the form of a definition stays, as before.
- The image starts the server under a small init, tini, as the container's first process. A stop that reaches the container before node has set its handlers ended nothing in 0.1.1, since a first process gets only the signals that it listens for, and the container lived until it was ended by force. The init passes the stop on.
- The tag of the page, the card and the pictures is a weak one, `W/"..."`. It names the content and not its bytes on the wire, so it stays true where a front compresses the answer.
- 4 dependencies are new: `mdast-util-from-markdown`, `micromark-extension-gfm` and `mdast-util-gfm`, which read the markdown, and `parse5`, which reads the HTML.

## 0.1.1 - 2026-12-16

Built against the getclean API contract 1.0.3, as 0.1.0 is. No tool is added or removed, and no argument or result changes its form.

### Added

- The server's icon. getclean's mark stands in the server's identity on both doors and in both handshakes, as pictures inside the answer.
- A page for a human's browser at the remote door's own address, as at `https://mcp.getclean.ai`: the address to add, the way to add it in each host, the tools and the sign in. A browser that opens the protocol's address is led to that page, and the answer there says `Vary: Accept`, since a client of the protocol gets another one. Where the server's own address is the root of its origin, the page stands at that address.
- The server's card at `/mcp/server-card` of the remote door, and the icon's pictures at `/icons/` and `/favicon.ico`. The card has the form of the protocol's Server Card extension, which is not final yet.

### Security

- The cleaning of a source's text ends only when a second cleaning would take nothing out. In 0.1.0, taking one thing out could uncover another, which was then passed on: a comment whose opening held an invisible character, a comment built around another comment, and a link reference definition that came to stand on a line of its own once a comment before it was gone.
- A comment that opens before a fenced block of code and ends after it is taken out with the block. In 0.1.0 the block's text was passed on as code.
- A link reference definition is taken out as one that no link uses if only its own title or another definition names its label, and also where it stands right after a definition that a link uses.

### Fixed

- A comment in the text of a block of code stays, since a reader sees it there. In 0.1.0 it was taken out of the block's `text` and kept in the same code in `markdown`.
- Bytes in base64 are never cleaned, also where the contract marks them as a source's own.
- A link reference definition is recognized in a text whose lines end in a carriage return and a line feed.
- A variation selector after a letter stays for each selector that Unicode lists, the Mongolian ones among them. In 0.1.0 those were taken out.
- The remote door stops at once on SIGTERM or SIGINT while its start still waits for the issuer. In 0.1.0 it listened for them only after its start, so a server that ran as the first process of its container did not hear them until then.

### Changed

- The remote door answers each request of the protocol that has no credential with 401 and the address of its sign in document, also a host's first one. So a host finds the sign in by itself when a human adds the address, and the human signs in then. In 0.1.0 the door listed its tools without a credential and asked for the sign in at the first tool call.
- 9 sentences in the tools' texts say their matter more exactly: the order of `ranking_priorities` and what `official` means, which limit `max_cost` cannot pass, where `subject_country` and `as_of_date` point to another argument, what a section's own text is in `get_section`, that a row and a column are counted from 0 in `compare_versions` and `get_tables`, the units in `get_prices_and_limits`, and what `max_characters` `0` returns in `get_stored_contents`. No name and no value changes.
- Every answer that the remote door writes has `X-Content-Type-Options: nosniff`. A request that the HTTP layer under the door cannot read gets that layer's own answer, which has no body.
- `MCP_PUBLIC_URL`, the server's own address, has to be a plain one: a host of letters, digits, dots and hyphens, and a path whose parts are of letters, digits, `.`, `-`, `_` and `~`, with no empty part. The address stands in links and in commands on the page. An address that is not plain stops the start.
- The remote door serves one address 600 requests a minute of what needs no credential, where 0.1.0 served 120. A browser asks up to 8 times for one view of the page. `MCP_ANONYMOUS_PER_MINUTE` sets another number.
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
