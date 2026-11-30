// apps/runner/compare/login-fixture.ts
// The sign-in brief's app: `node apps/runner/compare/login-fixture.ts [--port 4300]`
// (node strips the types). It serves the test login app with one demo account.
import { parseArgs } from "node:util";
import { serveLoginApp } from "../test/login-app.ts";

const { values } = parseArgs({ options: { port: { type: "string" } } });
const port = Number(values.port ?? 4300);
if (!Number.isInteger(port))
  throw new Error(`--port ${values.port}: not a port`);
const app = await serveLoginApp({
  accounts: { "demo@example.com": "demo-password-1" },
  port,
});
console.info(`login fixture: ${app.url}/ (demo@example.com / demo-password-1)`);
