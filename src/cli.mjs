#!/usr/bin/env node
// Dependency-free entry point, so a fresh clone gets a clear message instead of an import error.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [major] = process.versions.node.split(".").map(Number);
if (major < 20) {
  console.error(`✖ Node.js ${process.versions.node} is too old — install Node.js 20 or newer (https://nodejs.org).`);
  process.exit(1);
}
if (!existsSync(path.join(root, "node_modules", "commander"))) {
  console.error(`✖ Dependencies are not installed. Run "npm install" in ${root}, then "node src/cli.mjs doctor".`);
  process.exit(1);
}
await import("./commands.mjs");
