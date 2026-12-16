import { readFileSync } from "node:fs";

/**
 * Package version, read once from package.json. Kept in its own dependency-free
 * module so low-level code (e.g. the dev_audit link probe's User-Agent) can use
 * it without importing the MCP server module.
 */
export const PACKAGE_VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
).version;
