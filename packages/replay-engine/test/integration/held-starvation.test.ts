import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CLOCK_READ_CAP,
  createHeldClock,
  GRANT_TASK_CAP,
  HELD_FRAME_MS,
  HELD_FRAMES_SCRIPT,
  heldFramesScript,
  STARVED_TASK_CAP,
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
async function heldClock(page: Page, frameMs = HELD_FRAME_MS) {
  const session = await page.context().newCDPSession(page);
  const cdp = session as unknown as CdpSession;
  const on = (event: string, handler: (p: never) => void) => {
    session.on(event as never, handler as never);
    return () => void session.off(event as never, handler as never);
  };
  /** The task cap of every grant, in order. */
  const caps: unknown[] = [];
  const wired: CdpSession = {
    send: (method, params) => {
      if (params?.policy === "advance")
        caps.push(params.maxVirtualTimeTaskStarvationCount);
      return cdp.send(method, params);
    },
    on: on as CdpSession["on"],
    detach: async () => {},
  };
  const clock = createHeldClock({
    cdp: wired,
    network: await createNetworkWatch(wired, Date.now),
    scale: 1,
    frameMs,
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
  return { clock, read, caps };
}

/** A page with the held frames script, as every document of a recording has,
 *  its clock held and settled. */
async function heldPage(
  html = "<title>loops</title>",
  frameMs = HELD_FRAME_MS,
) {
  const page = await browser.newPage();
  await page.addInitScript(heldFramesScript(frameMs));
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
  const held = await heldClock(page, frameMs);
  await held.clock.hold(Date.now());
  await held.clock.sleep(100);
  /** `read`, or why not: a loop that never ends leaves no answer. */
  const answer = (expression: string) =>
    Promise.race([
      held.read(expression),
      new Promise((r) => setTimeout(() => r("no answer in 5 s"), 5_000)),
    ]);
  return { page, ...held, answer };
}

/** Page script: `run(more, done)`, a task after a task while `more()`. */
const RUN = `window.run = (more, done) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => more() ? port2.postMessage(0) : done();
  port2.postMessage(0);
};`;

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

// The loop above was given the whole cap in every frame, and again for every
// timer due in it: seconds a frame. It reads its clock too seldom for
// `CLOCK_READ_CAP` to end it.
// Counted in the page's tasks, not timed: the tasks are what the seconds were.
// Red: always grant `GRANT_TASK_CAP`, and the loop runs about 18000 turns.
it.each([30, 60])(
  "does not give every frame of a loop the whole cap, at %i fps",
  async (fps) => {
    const frameMs = 1000 / fps;
    const { page, clock, read, caps } = await heldPage(
      "<title>loop</title>",
      frameMs,
    );
    await read(`(() => {
    ${RUN}
    const from = performance.now();
    window.turns = window.ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    run(() => (turns++, performance.now() - from < 270), () => {
      clearInterval(timer);
      window.landed = true;
    });
  })()`);
    await clock.sleep(400);
    expect(await read("window.landed")).toBe(true);
    const [turns, ticks] = (await read("[turns, ticks]")) as [number, number];
    // The fixture did starve, with timers due: a cap at the least for the
    // first frame, and timers in every one.
    expect(turns).toBeGreaterThan(GRANT_TASK_CAP);
    expect(ticks).toBeGreaterThan(20);
    // The first frame at the full cap, the rest at the small one: each wake-up
    // (a timer, the pin's own 1 ms one, a frame's end) costs a cap.
    const frames = Math.ceil(270 / frameMs);
    const wakeUps = Math.ceil(frameMs / 10) + 2;
    expect(turns).toBeLessThan(
      wakeUps * (GRANT_TASK_CAP + frames * STARVED_TASK_CAP) + GRANT_TASK_CAP,
    );
    expect(caps).toContain(STARVED_TASK_CAP);

    // Over, the page has its whole cap back: ordinary work ends in the frame it
    // began in.
    expect(caps.at(-1)).toBe(GRANT_TASK_CAP);
    await read(`(() => {
    let left = ${GRANT_TASK_CAP - 100};
    const from = performance.now();
    run(() => --left > 0, () => { window.tookMs = performance.now() - from; });
  })()`);
    await clock.sleep(100);
    expect(await read("window.tookMs")).toBeLessThan(1);
    await page.close();
  },
  60_000,
);

// Red: call a grant starved by the tasks it ran, or by real time, and work
// longer than the small cap spreads over the frames after it. After a loop:
// hold the small cap for as long as the page is behind, and it never is not.
it.each([
  ["from the start", 0],
  ["after a loop", 270],
])(
  "keeps the whole cap for a page that is only busy, %s",
  async (_, loopMs) => {
    const { page, clock, read, caps } = await heldPage("<title>busy</title>");
    // Every frame, work of many times the small cap, and some of it slow.
    await read(`(() => {
      ${RUN}
      const start = performance.now();
      if (${loopMs}) run(() => performance.now() - start < ${loopMs}, () => {});
      window.took = [];
      setInterval(() => {
        let left = ${GRANT_TASK_CAP - 100};
        const from = performance.now();
        run(() => {
          for (let i = 0, x = 0; i < 1e4; i++) x += i % 7;
          return --left > 0;
        }, () => took.push(performance.now() - from));
      }, 33);
    })()`);
    await clock.sleep(1500);
    // The fixture did starve, or did not.
    expect(caps.includes(STARVED_TASK_CAP)).toBe(loopMs > 0);
    const took = (await read("took")) as number[];
    expect(took.length).toBeGreaterThan(30);
    expect(Math.max(...took.slice(-10))).toBeLessThan(1);
    expect(caps.at(-1)).toBe(GRANT_TASK_CAP);
    await page.close();
  },
  60_000,
);

// Both kinds of waiting on one page: every animation frame loops on the
// page's clock for 50 ms, which moves that clock on, and tasks run until 8 of
// them have. The frames run after the pin's tasks and before its look.
// Red: read the page's own `performance.now()` in the pin's look, and a
// task that ran at the frame's end is 50 ms early: no small cap.
it.each([
  ["and is behind", 8],
  ["and keeps up", 0],
])(
  "judges a page that loops on its clock, %s",
  async (_, frames) => {
    const { page, clock, answer, caps } = await heldPage();
    await answer(`(() => {
    ${RUN}
    window.frames8 = 0;
    const from = performance.now();
    const tick = () => {
      const at = performance.now();
      while (performance.now() < at + 50);
      if (++frames8 < 8) requestAnimationFrame(tick);
      else window.took = performance.now() - from;
    };
    requestAnimationFrame(tick);
    if (${frames}) run(() => frames8 < ${frames}, () => { window.landed = true; });
  })()`);
    const before = caps.length;
    await clock.sleep(HELD_FRAME_MS * 12);
    // The fixture did move the page's clock on, 50 ms in each of 8 frames, on
    // top of the time held.
    expect(await answer("frames8")).toBe(8);
    expect(await answer("window.took")).toBeGreaterThan(8 * 50 + 7 * 33);
    const small = caps.slice(before).filter((c) => c === STARVED_TASK_CAP);
    if (frames === 0) expect(small).toEqual([]);
    else {
      expect(await answer("window.landed")).toBe(true);
      // Every frame of the loop after its first.
      expect(small.length, `caps ${caps.slice(before)}`).toBeGreaterThanOrEqual(
        6,
      );
    }
    expect(caps.at(-1)).toBe(GRANT_TASK_CAP);
    await page.close();
  },
  60_000,
);

// Red: post the pin's tasks through the page's `scheduler`, and the first
// frame stops the recording: "postTask is not a function".
it("does not take the page's own scheduler for Chrome's", async () => {
  const { page, clock, read } = await heldPage(
    "<script>function Scheduler() {}; window.scheduler = new Scheduler();</script>",
  );
  expect(await read("typeof scheduler.postTask")).toBe("undefined");
  await clock.sleep(100);
  expect(clock.now()).toBeCloseTo(200, 0);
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
