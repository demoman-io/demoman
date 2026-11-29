// apps/runner/test/vercel-deployment.ts
//
// A stand-in for a Vercel deployment behind Deployment Protection, answering
// as Vercel's docs and its recorded page do: the bypass secret with
// `x-vercel-set-bypass-cookie: true` redirects to the same URL setting the
// bypass cookie; the cookie serves the app, whose image comes from another
// origin; anything else gets the recorded protection page with a 401.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const PROTECTION_PAGE = readFileSync(
  new URL("./fixtures/vercel-protection-page.html", import.meta.url),
  "utf8",
);

export interface Seen {
  at: "deployment" | "other";
  path: string;
  /** The bypass header's value, or null. */
  bypass: string | null;
}

export interface ProtectedDeployment {
  origin: string;
  /** Every request the deployment and the other origin were sent. */
  seen: Seen[];
  close(): Promise<void>;
}

const listen = async (s: Server, host: string) => {
  await new Promise<void>((r) => s.listen(0, host, r));
  return (s.address() as AddressInfo).port;
};

export async function serveProtectedDeployment(
  secret: string,
): Promise<ProtectedDeployment> {
  const seen: Seen[] = [];
  const bypassOf = (h: string | string[] | undefined) =>
    typeof h === "string" ? h : null;
  let otherOrigin = "";
  const deployment = createServer((req, res) => {
    const bypass = bypassOf(req.headers["x-vercel-protection-bypass"]);
    seen.push({ at: "deployment", path: req.url ?? "", bypass });
    if (
      bypass === secret &&
      req.headers["x-vercel-set-bypass-cookie"] === "true"
    ) {
      res.writeHead(307, {
        location: req.url ?? "/",
        "set-cookie": "_vercel_jwt=ok; Path=/; HttpOnly",
      });
      res.end();
      return;
    }
    if ((req.headers.cookie ?? "").includes("_vercel_jwt=ok")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><title>The app</title><h1>The app</h1><input type="text" data-testid="nick" aria-label="Nickname"><img src="${otherOrigin}/pixel.gif" alt="">`,
      );
      return;
    }
    res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
    res.end(PROTECTION_PAGE);
  });
  const other = createServer((req, res) => {
    seen.push({
      at: "other",
      path: req.url ?? "",
      bypass: bypassOf(req.headers["x-vercel-protection-bypass"]),
    });
    res.writeHead(404);
    res.end();
  });
  const origin = `http://127.0.0.1:${await listen(deployment, "127.0.0.1")}`;
  otherOrigin = `http://localhost:${await listen(other, "127.0.0.1")}`;
  return {
    origin,
    seen,
    close: async () => {
      await new Promise((r) => deployment.close(r));
      await new Promise((r) => other.close(r));
    },
  };
}
