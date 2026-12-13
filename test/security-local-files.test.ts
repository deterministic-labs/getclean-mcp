// The local door's `path` argument: what a file is, and which folders are allowed. Found by a security review on 2026-12-13.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { allowedFile, Api, FileNotAllowed } from "../src/api.js";
import { localSettings } from "../src/local.js";
import { toolMap } from "../src/server.js";

const parseFile = toolMap.tools.find(tool => tool.name === "parse_file")!;

describe("a special file inside an allowed folder", () => {
  it("ends a parse_file call on a named pipe once the call's time is over, and reads nothing from it", async () => {
    const folder = mkdtempSync(join(tmpdir(), "getclean-test-fifo-"));
    const pipe = join(folder, "report.pdf");
    execFileSync("mkfifo", [pipe]);
    let apiCalls = 0;
    const api = new Api({ baseUrl: "http://api.stub.test", version: "0.0.0-test", fetch: async () => (apiCalls++, Response.json({}, { status: 201 })) });
    const call = api.call(parseFile, { path: pipe }, { credential: "k", identity: "key:k" }, { signal: AbortSignal.timeout(300), now: Date.now(), uploadDirs: [folder] });
    const outcome = await Promise.race([
      call.then(() => "answered", error => (error instanceof FileNotAllowed ? "refused" : "failed")),
      new Promise(resolve => setTimeout(() => resolve("still waiting after 3 s"), 3_000)),
    ]);
    // Free each thread that waits on the pipe, so that this process can end: a writer that opens and closes gives a
    // waiting reader the end of the file.
    const freeing = setInterval(() => {
      try {
        closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {
        // No reader waits now.
      }
    }, 50);
    await Promise.race([call.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
    clearInterval(freeing);
    rmSync(folder, { recursive: true, force: true });
    expect(outcome).not.toBe("still waiting after 3 s");
    expect(apiCalls, "nothing of a pipe is sent").toBe(0);
  }, 20_000);
});

describe("a relative entry in GETCLEAN_UPLOAD_DIRS", () => {
  it("is not taken as a folder whose meaning is the folder the server was started in", async () => {
    // From the test's own working folder, this relative entry names the root of the file system.
    const entry = relative(process.cwd(), "/") || ".";
    let refused: unknown;
    try {
      const { uploadDirs } = localSettings({ GETCLEAN_UPLOAD_DIRS: entry });
      await allowedFile("/etc/hosts", uploadDirs);
    } catch (error) {
      refused = error;
    }
    expect(refused, `GETCLEAN_UPLOAD_DIRS=${entry} let /etc/hosts be read`).toBeDefined();
  });
});

describe("the command's start with a relative folder", () => {
  it("ends with 1 and one line on stderr that names the variable and not its value", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const run = spawnSync(process.execPath, ["--import", "tsx", "src/bin.ts"], {
      cwd: root, encoding: "utf8", timeout: 20_000,
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", GETCLEAN_UPLOAD_DIRS: "some/relative-folder" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr.trimEnd().split("\n")).toEqual(["getclean-mcp: GETCLEAN_UPLOAD_DIRS has an entry that is no absolute path."]);
    expect(run.stdout).toBe("");
  });
  it("ends with 1 for an address of the API in plain http on another host", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const run = spawnSync(process.execPath, ["--import", "tsx", "src/bin.ts"], {
      cwd: root, encoding: "utf8", timeout: 20_000,
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", GETCLEAN_BASE_URL: "http://api.elsewhere.test" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("getclean-mcp: GETCLEAN_BASE_URL has to be an https URL");
    expect(run.stderr).not.toContain("elsewhere");
  });
});
