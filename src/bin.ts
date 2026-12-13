#!/usr/bin/env node
// The command `getclean-mcp`. With no option it is the local door, over stdio. With `--http` it is the remote door.
import { VERSION } from "./version.js";

const option = process.argv[2];

if (option === "--version") {
  process.stdout.write(`${VERSION}\n`);
} else if (option === "--http") {
  const { serveRemote } = await import("./remote.js");
  await serveRemote();
} else if (option === undefined) {
  const { startLocal } = await import("./local.js");
  const handle = startLocal();
  if (handle) {
    process.on("SIGINT", () => void handle.close());
    process.on("SIGTERM", () => void handle.close());
  }
} else {
  process.stderr.write(`getclean-mcp: unknown option ${option}\n`);
  process.exitCode = 2;
}
