import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CLOCK_READ_CAP,
  createHeldClock,
  GRANT_TASK_CAP,
  HELD_FRAMES_SCRIPT,
} from "../../src/held-clock.js";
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
async function heldClock(page: Page, shoot = false) {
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
    capture: async () => {
      if (shoot) await wired.send("Page.captureScreenshot", {});
      return { bytes: new Uint8Array(), width: 1, height: 1 };
    },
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

/** A page with the held frames script, as every document of a recording has. */
async function heldPage(shoot = false) {
  const page = await browser.newPage();
  await page.addInitScript(HELD_FRAMES_SCRIPT);
  await page.goto("data:text/html,<title>loops</title>");
  const { clock, read } = await heldClock(page, shoot);
  await clock.hold(Date.now());
  await clock.sleep(100);
  /** `read`, or why not: a loop that never ends leaves no answer. */
  const answer = (expression: string) =>
    Promise.race([
      read(expression),
      new Promise((r) => setTimeout(() => r("no answer in 5 s"), 5_000)),
    ]);
  return { page, clock, answer };
}

// One task that loops until time passes: the task cap above never sees it
// end. Red: drop the reads' count from heldFramesScript, and each answers
// "no answer in 5 s".
it.each([
  ["Date.now()", "Date.now()"],
  ["performance.now()", "performance.now()"],
  ["new Date()", "new Date().getTime()"],
])(
  "ends a script that loops on %s until time passes",
  async (_, now) => {
    const { page, clock, answer } = await heldPage();
    // How far the page's clock stands from its animation frames' timestamps.
    // Not 0: a document that starts off the frame grid is put on it.
    const behind = async () => {
      await answer(
        `requestAnimationFrame((t) => { window.behind = performance.now() - t; })`,
      );
      await clock.sleep(100);
      return (await answer("window.behind")) as number;
    };
    const before = await behind();
    const heldAt = clock.now();
    const waited = await answer(
      `(() => { const from = ${now}; while (${now} < from + 700); return ${now} - from; })()`,
    );
    expect(waited).toBeGreaterThanOrEqual(700);
    expect(waited).toBeLessThan(702);
    // The recording's own time did not move for it.
    expect(clock.now()).toBe(heldAt);

    // The page's clocks still agree once it goes on: an animation measures its
    // frames' time from a performance.now() of its own.
    expect(Math.abs((await behind()) - before)).toBeLessThan(1);

    // Said, once however often it loops.
    await answer(
      `(() => { const from = ${now}; while (${now} < from + 50); })()`,
    );
    await clock.sleep(100);
    expect(clock.unpinned().map((u) => u.what)).toEqual([
      "a script on the page waited in a loop for time to pass: the page's clock was moved on for it, and the wait is not in the video",
    ]);
    await page.close();
  },
  30_000,
);

// Red: count from the first read, or never start the count again.
it("leaves the page's clock alone for a script that only reads it often", async () => {
  const { page, clock, answer } = await heldPage();
  const reads = `(() => { const from = performance.now(); for (let i = 0; i < ${CLOCK_READ_CAP - 10}; i++) performance.now(); return performance.now() - from; })()`;
  expect(await answer(reads)).toBe(0);
  await clock.sleep(100);
  expect(await answer(reads)).toBe(0);
  expect(clock.unpinned()).toEqual([]);
  // The page still sees the dates it asks for, and its own Date.
  expect(
    await answer(
      `[new Date(5).getTime(), new Date(2020, 1, 3).getDate(), typeof Date(), new Date() instanceof Date, new Date().constructor === Date].join()`,
    ),
  ).toBe("5,3,string,true,true");
  await page.close();
}, 30_000);

// A loop that also works on each pass makes few passes a second, and the
// run stops 15 s in. Counted in passes, which no machine's speed changes.
// Red: move the clock on by the same step for every read (800,000 passes).
it("ends a loop in few passes, however slow each one is", async () => {
  const { page, answer } = await heldPage();
  const passes = await answer(
    `(() => { let n = 0; const from = performance.now(); while (performance.now() < from + 700) n++; return n; })()`,
  );
  expect(passes).toBeGreaterThan(CLOCK_READ_CAP - 10);
  expect(passes).toBeLessThan(CLOCK_READ_CAP * 2);
  await page.close();
}, 30_000);

// Red: say it for any move at all.
it("does not call a script that read its clock a little too often a wait", async () => {
  const { page, clock, answer } = await heldPage();
  const moved = await answer(
    `(() => { const from = performance.now(); for (let i = 0; i < ${CLOCK_READ_CAP + 100}; i++) performance.now(); return performance.now() - from; })()`,
  );
  // The fixture did go past the cap.
  expect(moved).toBeGreaterThan(0);
  expect(moved).toBeLessThan(1);
  await clock.sleep(100);
  expect(clock.unpinned()).toEqual([]);
  await page.close();
}, 30_000);

// A frame the held queue cannot reach keeps Chrome's animation frames.
// Red: leave its requestAnimationFrame as Chrome's, 700 ms behind its clock.
it("keeps a sandboxed frame's animation frames on its moved clock", async () => {
  // Chrome times the frame's animation frames as it draws them.
  const { page, clock, answer } = await heldPage(true);
  await answer(`(() => {
    window.told = [];
    addEventListener("message", (e) => told.push(e.data));
    const f = document.createElement("iframe");
    f.sandbox = "allow-scripts";
    f.srcdoc = "<script>let waited = 0; const tell = () => requestAnimationFrame((t) => { parent.postMessage({ waited, behind: performance.now() - t }, '*'); tell(); }); tell(); addEventListener('message', () => { const from = performance.now(); while (performance.now() < from + 700); waited = performance.now() - from; });</" + "script>";
    document.body.append(f);
  })()`);
  const told = async (after: boolean) => {
    for (let i = 0; i < 50; i++) {
      await clock.sleep(100);
      const said = (
        (await answer("told")) as { waited: number; behind: number }[]
      ).filter((m) => m.waited > 0 === after);
      if (said.length > 2) return said;
    }
    throw new Error(`the frame said ${JSON.stringify(await answer("told"))}`);
  };
  const before = await told(false);
  await answer("frames[0].postMessage(0, '*')");
  const after = await told(true);
  const said = JSON.stringify({ before, after });
  expect(after[0]?.waited, said).toBeGreaterThanOrEqual(700);
  for (const m of [...before, ...after])
    expect(Math.abs(m.behind), said).toBeLessThan(200);
  await page.close();
}, 60_000);

// Red: keep the move in one document (the next page's Date is before the
// last one's, and a frame's apart from its page's).
it("carries a moved clock to the page's frames and to the next page", async () => {
  const server = createServer((_, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<iframe srcdoc='a frame'></iframe>");
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  const { port } = server.address() as AddressInfo;
  const page = await browser.newPage();
  try {
    await page.addInitScript(HELD_FRAMES_SCRIPT);
    await page.goto(`http://localhost:${port}/a`);
    const { clock, read } = await heldClock(page);
    await clock.hold(Date.now());
    await clock.sleep(100);
    const left = (await read(
      `(() => { const from = Date.now(); while (Date.now() < from + 5000); return Date.now(); })()`,
    )) as number;
    const apart = (await read("frames[0].Date.now() - Date.now()")) as number;
    expect(Math.abs(apart)).toBeLessThan(5);
    await clock.sleep(100);
    const heldAt = clock.now();
    await read(`void (location.href = "/b")`);
    for (let i = 0; i < 20; i++) {
      await clock.sleep(100);
      if ((await read("location.pathname")) === "/b") break;
    }
    expect(await read("location.pathname")).toBe("/b");
    // The fixture did arrive before the held clock made up the loop's 5 s.
    expect(clock.now() - heldAt).toBeLessThan(4000);
    expect(await read("Date.now()")).toBeGreaterThan(left);
    // The next page did not wait itself, so it says nothing.
    expect(clock.unpinned()).toHaveLength(1);
  } finally {
    await page.close();
    server.close();
  }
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
