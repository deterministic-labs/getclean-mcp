// The address of the API, to which each API key is sent, takes plain http only on this machine, or where a setting
// says that the way lies inside a trusted network. Found by a security review on 2026-12-13.
import { expect, it } from "vitest";
import { remoteSettings, StartError } from "../src/remote-settings.js";

it("refuses plain http for GETCLEAN_BASE_URL on another host than this machine", () => {
  let error: unknown;
  try {
    remoteSettings({ MCP_PUBLIC_URL: "https://mcp.test/mcp", MCP_ISSUER: "https://auth.test/realms/labs", GETCLEAN_BASE_URL: "http://api.example" });
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(StartError);
});
