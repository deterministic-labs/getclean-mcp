// Starts the local door with the command given, as a host does, and lists its tools over stdio with the
// protocol's own client: once in the current revision of the protocol and once with the older handshake.
// The names must be the tool map's tools of the local door, in their order.
// Run: pnpm exec tsx scripts/check-local-door.ts <command> [arguments...]
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import toolMap from "../src/tool-map.json" with { type: "json" };

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: pnpm exec tsx scripts/check-local-door.ts <command> [arguments...]");
  process.exit(2);
}

const expected = toolMap.tools.filter(tool => tool.doors.includes("local")).map(tool => tool.name);
const deadline = setTimeout(() => {
  console.error("The local door did not answer within 60 seconds.");
  process.exit(1);
}, 60_000);

let failed = false;
for (const mode of ["current", "older"] as const) {
  const client = new Client({ name: "check-local-door", version: "1.0.0" }, mode === "current" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  await client.connect(new StdioClientTransport({ command, args, stderr: "inherit" }));
  const names = (await client.listTools()).tools.map(tool => tool.name);
  const server = client.getServerVersion();
  await client.close();
  const same = names.length === expected.length && names.every((name, index) => name === expected[index]);
  console.log(`${mode} handshake: ${server?.name} ${server?.version}, ${names.length} tools${same ? ", the tool map's" : ""}: ${names.join(" ")}`);
  if (!same) {
    console.error(`expected the ${expected.length} tools of the tool map: ${expected.join(" ")}`);
    failed = true;
  }
}
clearTimeout(deadline);
if (failed) process.exit(1);
