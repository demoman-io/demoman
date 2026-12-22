import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createHeldClock, GRANT_TASK_CAP } from "../../src/held-clock.js";
import { createNetworkWatch } from "../../src/network-watch.js";
import type { CdpSession } from "../../src/types.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

/** A held clock on `page`, wired as the runner wires one. */
async function heldClock(page: Page) {
  const session = await page.context().newCDPSession(page);
  const cdp = session as unknown as CdpSession;
  const on = (event: string, handler: (p: never) => void) => {
    session.on(event as never, handler as never);
    return () => void session.off(event as never, handler as never);
  };
  const wired: CdpSession = {
    send: (method, params) => cdp.send(method, params),
    on: on as CdpSession["on"],
    detach: async () => {},
  };
  const clock = createHeldClock({
    cdp: wired,
    network: await createNetworkWatch(wired, Date.now),
    scale: 1,
    realNow: Date.now,
    capture: async () => ({ bytes: new Uint8Array(), width: 1, height: 1 }),
    evaluate: async (source, arg, server) => {
      const r = (await wired.send("Runtime.evaluate", {
        expression: `(${source})(${JSON.stringify(arg)}, ${server})`,
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      return r.result?.value;
    },
  });
  const read = async (expression: string) =>
    (
      (await wired.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
      })) as { result: { value: unknown } }
    ).result.value;
  clock.onFrame(async () => {});
  return { clock, read };
}

// React restarts a navigation's render, task after task, until about 270 ms
// have passed. On a held clock none do while a task is waiting to run.
// Red: grant without `maxVirtualTimeTaskStarvationCount`, and the sleep
// rejects with "the page's clock did not move".
it("moves past a page that runs tasks until time passes", async () => {
  const page = await browser.newPage();
  await page.setContent("<title>waiting</title>");
  const { clock, read } = await heldClock(page);
  await clock.hold(Date.now());
  await read(`(() => {
    const { port1, port2 } = new MessageChannel();
    const from = performance.now();
    window.turns = 0;
    port1.onmessage = () => {
      window.turns++;
      const gone = performance.now() - from;
      if (gone < 270) port2.postMessage(0);
      else window.landedAt = gone;
    };
    port2.postMessage(0);
  })()`);
  await clock.sleep(400);

  // The fixture did hold the clock: more tasks than one cap lets by.
  expect(await read("window.turns")).toBeGreaterThan(GRANT_TASK_CAP);
  const landedAt = await read("window.landedAt");
  expect(landedAt).toBeGreaterThanOrEqual(270);
  expect(landedAt).toBeLessThan(400);
  // Page time was moved on, not run away with: it stands where it is held.
  expect(clock.now()).toBeCloseTo(400, 0);
  await page.close();
}, 60_000);

// Red: end `release()` on an `advance` with no budget, and the blank page
// takes a whole core for as long as the browser lives.
it("leaves the page it let go idle", async () => {
  const own = await chromium.launch();
  try {
    const page = await own.newPage();
    const { clock } = await heldClock(page);
    await clock.hold(Date.now());
    await clock.sleep(100);
    await clock.release();
    const system = await own.newBrowserCDPSession();
    const cpuSeconds = async () =>
      (await system.send("SystemInfo.getProcessInfo")).processInfo
        .filter((p) => p.type === "renderer")
        .reduce((sum, p) => sum + p.cpuTime, 0);
    const before = await cpuSeconds();
    await new Promise((r) => setTimeout(r, 1000));
    // Measured: 1.00 s of every second left running, 0.00 s stopped.
    expect((await cpuSeconds()) - before).toBeLessThan(0.5);
    expect(page.url()).toBe("about:blank");
  } finally {
    await own.close();
  }
}, 60_000);

// Red: let the clock run (`advance`) before `release()`'s navigation, and the
// page's own redirect wins: it is still on the app.
it("lets go of a page that keeps redirecting", async () => {
  const server = createServer((_, res) => {
    res.setHeader("content-type", "text/html");
    res.end(
      "<script>setInterval(() => { location.href = '/?' + Math.random(); }, 50)</script>",
    );
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  const { port } = server.address() as AddressInfo;
  const page = await browser.newPage();
  try {
    await page.goto(`http://localhost:${port}/`);
    // The fixture does redirect while its clock runs.
    await page.waitForURL(/\?/);
    const { clock } = await heldClock(page);
    await clock.hold(Date.now());
    await clock.release();
    await expect.poll(() => page.url()).toBe("about:blank");
    // Several of its redirects later, it is still let go.
    await new Promise((r) => setTimeout(r, 300));
    expect(page.url()).toBe("about:blank");
  } finally {
    await page.close();
    server.close();
  }
}, 60_000);
