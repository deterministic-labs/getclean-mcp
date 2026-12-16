// The server's version is the package's. So are its name in the protocol's registry and the address of its source.
import { createRequire } from "node:module";

const pack = createRequire(import.meta.url)("../package.json") as { version: string; mcpName: string; repository: { url: string } };

export const VERSION: string = pack.version;
/** The server's name in the protocol's registry, under the product's own domain. */
export const REGISTRY_NAME: string = pack.mcpName;
/** Where the source can be read: the package's repository as a web address, with the name of the service that hosts it. */
export const REPOSITORY: { url: string; source: string } = { url: pack.repository.url.replace(/^git\+/, "").replace(/\.git$/, ""), source: "github" };
