import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SceneAnswer, TakesAnswer } from "@demoman/studio-protocol";
import type { Page, Response } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedTake } from "./painted-take.js";
import {
  api,
  pageEvidence,
  type Studio,
  settled,
  sizeWindow,
  startStudio,
  watchConsole,
} from "./studio-harness.js";
import {
  joinAsFirstVersion,
  landNewerVersion,
  openPage,
  PAINT_MS,
} from "./studio-pages.js";

// Two editor windows on one take, through the real server and the real
// built pages: a second writer no longer locks the editor (spec "Testing",
// "Real server, browser"). Page B changes the cursor through its panel;
// page A shows who did and B's size, edits and saves first try, undoes
// only its own change, and finishes a timeline drag and a Cursor slider
// drag that B's writes landed in the middle of. Pointer and keys are
// Playwright's real mouse and keyboard on each page.
//
// Measured locally (2026-12-09, M-series Mac, headless): the whole case
// 2.5-3.0 s, seeding included. x5 for CI is 15 s; 120 s leaves room for a
// cold Chromium start and the macOS leg's slowest runs on top (the
// edit-export lane's 23.9-59.6 s there, studio-edit-export.test.ts).
const LANE_MS = 120_000;

let running: Studio | null = null;
const homes: string[] = [];

afterEach(async () => {
  const studio = running;
  running = null;
  try {
    if (studio !== null) await studio.stop();
  } finally {
    for (const home of homes.splice(0)) {
      await rm(home, { recursive: true, force: true });
    }
  }
});

async function sceneOf(studio: Studio, takeId: string): Promise<SceneAnswer> {
  const got = await api(studio, `/api/takes/${takeId}/scene`);
  if (got.status !== 200) {
    throw new Error(`GET scene answered ${got.status}: ${got.text}`);
  }
  return got.json() as SceneAnswer;
}

/** One page's scene requests, each with the node-side time its answer
 *  came back: the page's request log, read for who saved when. */
type Logged = { method: string; status: number; at: number };
function sceneLog(page: Page, takeId: string): Logged[] {
  const log: Logged[] = [];
  const path = `/api/takes/${takeId}/scene`;
  page.on("response", (r: Response) => {
    if (new URL(r.url()).pathname !== path) return;
    log.push({
      method: r.request().method(),
      status: r.status(),
      at: Date.now(),
    });
  });
  return log;
}
const puts = (log: Logged[]) => log.filter((l) => l.method === "PUT");

/** A zoom without its scale: where it starts and ends. */
const rangeOf = (zoom: unknown): string => {
  const { scale: _, ...range } = (zoom ?? {}) as Record<string, unknown>;
  return JSON.stringify(range);
};

/** When each of a page's requests to `path` was sent, node-side. */
function sentLog(page: Page, path: string, method = "GET"): number[] {
  const log: number[] = [];
  page.on("request", (r) => {
    if (r.method() === method && new URL(r.url()).pathname === path)
      log.push(Date.now());
  });
  return log;
}

/** The pill's words, or null when there is none. */
const pillText = (page: Page) =>
  page.evaluate(
    () =>
      document
        .querySelector<HTMLElement>("#stage [data-update-notice]")
        ?.innerText.trim() ?? null,
  );

/** The Cursor panel's Size, as the page shows it. Opens the panel first. */
async function shownCursorSize(page: Page): Promise<number> {
  if ((await page.locator("[data-cursor-scale]").count()) === 0) {
    await page.locator('#rail [data-rail="cursor"]').click();
  }
  return Number(await page.locator("[data-cursor-scale]").inputValue());
}

/**
 * The watch's event for a write that answered at `writtenAt` reached `page`
 * while its button was down (its listing read went out after it), and the
 * reload it asks for is held: no scene read since.
 */
async function heardMidPress(
  page: Page,
  listed: number[],
  sceneReads: number[],
  writtenAt: number,
  evidence: () => Promise<string>,
): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!listed.some((t) => t > writtenAt))
        throw new Error(
          `the event has not reached the page mid-press: ${await evidence()}`,
        );
    },
    { timeout: PAINT_MS, interval: 50 },
  );
  // Two frames for a reload that was not held to go out.
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
  expect(
    sceneReads.filter((t) => t > writtenAt),
    `the reload was held while the button was down: ${await evidence()}`,
  ).toEqual([]);
}

describe("two editor windows on one take", () => {
  it(
    "says another window's change, saves on top of it first try, undoes only its own, and keeps a drag the other write landed in",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "studio-second-writer-"));
      homes.push(home);
      const take = await seedTake(home);
      const { takeId } = take;
      const zoomId = take.scene.camera[0]?.id ?? "";
      expect(
        take.scene.camera.map((c) => [c.id, c.kind, c.scale]),
        "the premise: the take has one zoom, at 2.2x",
      ).toEqual([["cam-search", "zoom", 2.2]]);

      const studio = await startStudio(home, join(home, "out"));
      running = studio;
      const opened = await api(studio, "/api/window", {
        method: "POST",
        body: { takeId },
      });
      expect(opened.status, `${opened.text}\n${studio.logs.join("\n")}`).toBe(
        200,
      );
      const context = studio.context();
      const a = context.pages()[0] as Page;
      // B in a window of its own: `newPage()` opens a tab in A's window,
      // which the window's bounds never reach.
      const arrived = context.waitForEvent("page", { timeout: PAINT_MS });
      const cdp = await context.newCDPSession(a);
      await cdp.send("Target.createTarget", {
        url: "about:blank",
        newWindow: true,
      });
      await cdp.detach();
      const b = await arrived;
      const consoleA = watchConsole(a);
      const consoleB = watchConsole(b);
      const logA = sceneLog(a, takeId);
      const logB = sceneLog(b, takeId);
      // The folder watch's event, as A hears it: the listing read it asks
      // for beside the reload (`platform.folder.onChange` in main.ts).
      const listedA = sentLog(a, "/api/takes");
      const sceneReadsA = sentLog(a, `/api/takes/${takeId}/scene`);
      await sizeWindow(context, a, 1440, 900);
      await sizeWindow(context, b, 1440, 900);
      await openPage(a, studio, "editor", takeId, new Set());
      await openPage(b, studio, "editor", takeId, new Set());
      const evidence = async () =>
        `A: ${await pageEvidence(a)}; B: ${await pageEvidence(b)}; A's log ${JSON.stringify(logA)}; B's log ${JSON.stringify(logB)}`;

      // 1. B changes the cursor's size through its panel. A shows who did
      // and B's size, with no edit of its own; B says nothing of its own
      // save.
      const sizeA0 = await shownCursorSize(a);
      const sizeB0 = await shownCursorSize(b);
      expect(sizeB0, "the premise: both windows read one size").toBe(sizeA0);
      expect(await pillText(a), "the control: no pill before B writes").toBe(
        null,
      );
      const bPut = b.waitForResponse(
        (r) =>
          r.request().method() === "PUT" &&
          new URL(r.url()).pathname === `/api/takes/${takeId}/scene`,
        { timeout: PAINT_MS },
      );
      await b.locator("[data-cursor-scale]").focus();
      await b.keyboard.press("ArrowRight");
      expect((await bPut).status(), await evidence()).toBe(200);
      const sizeB = (await sceneOf(studio, takeId)).scene.cursor.scale;
      expect(sizeB, "the premise: B's size is on disk, and new").not.toBe(
        sizeA0,
      );
      await vi.waitFor(
        async () => {
          const said = await pillText(a);
          const size = await shownCursorSize(a);
          if (said !== "Updated by another editor window." || size !== sizeB)
            throw new Error(
              `A says ${JSON.stringify(said)} and shows ${size}, not ${sizeB}: ${await evidence()}`,
            );
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      expect(puts(logA), "A made no edit of its own").toEqual([]);
      // B heard its own save echo back (a scene read after its put), and
      // said nothing of it.
      const bPutAt = puts(logB)[0]?.at ?? Number.NaN;
      await vi.waitFor(
        () => {
          if (!logB.some((l) => l.method === "GET" && l.at > bPutAt))
            throw new Error(`B never read its echo: ${JSON.stringify(logB)}`);
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      await settled(b);
      expect(await pillText(b), `B's own save: ${await evidence()}`).toBe(null);

      // 2. A changes the zoom's scale, and it saves on the first try.
      const segment = '[data-track="zoom"] [data-segment]';
      await a.locator(segment).first().click();
      const scale = a.locator(`[data-zoom-scale="${zoomId}"]`);
      await scale.waitFor({ timeout: PAINT_MS });
      const putsBefore = puts(logA).length;
      await scale.focus();
      await a.keyboard.press("ArrowRight");
      const scaled = await vi.waitFor(
        async () => {
          const now = await sceneOf(studio, takeId);
          if (now.scene.camera[0]?.scale === 2.2)
            throw new Error(`the scale is not saved yet: ${await evidence()}`);
          return now;
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      expect(scaled.scene.camera[0]?.scale).toBeCloseTo(2.25, 5);
      expect(scaled.scene.cursor.scale, "B's size kept").toBe(sizeB);
      // The log is filled by Playwright's `response` event, which can come
      // after the disk shows the write: waited for, then asserted exactly.
      await vi.waitFor(
        async () => {
          if (puts(logA).length === putsBefore)
            throw new Error(`A's save is not logged yet: ${await evidence()}`);
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      expect(
        puts(logA).slice(putsBefore),
        `A's saves for the scale: ${await evidence()}`,
      ).toEqual([{ method: "PUT", status: 200, at: expect.any(Number) }]);

      // 3. A's Undo brings its scale back and leaves B's cursor.
      await a.locator("#undo").click();
      const undone = await vi.waitFor(
        async () => {
          const now = await sceneOf(studio, takeId);
          if (now.scene.camera[0]?.scale !== 2.2)
            throw new Error(`not undone yet: ${await evidence()}`);
          return now;
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      expect(undone.scene.cursor.scale, "B's size, after A's undo").toBe(sizeB);

      // 4. A drags the zoom's end cap with the real mouse while B writes a
      // cursor change; the event for B's write reaches A before A lets go.
      // A's own undo rings the watch too: heard before the press, so the
      // listing read awaited below is B's event.
      await vi.waitFor(
        async () => {
          const undoAt = puts(logA)[putsBefore + 1]?.at;
          if (undoAt === undefined || !listedA.some((t) => t > undoAt))
            throw new Error(`A has not heard its undo: ${await evidence()}`);
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      await settled(a);
      // Waited for, not read once: on the slower Linux runner the timeline
      // can still be rebuilding from the undo's echo when this is reached,
      // and a box read mid-rebuild is null. The failure names what the
      // timeline held.
      const { seg, grab } = await vi.waitFor(
        async () => {
          const read = await a.evaluate(
            ([segSel, capSel]: [string, string]) => {
              const box = (el: Element | null) => {
                if (el === null) return null;
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height };
              };
              const segEl = document.querySelector(segSel);
              return {
                seg: box(segEl),
                grab: box(segEl?.querySelector(capSel) ?? null),
                window: [innerWidth, innerHeight],
                segments: [...document.querySelectorAll(segSel)].map((el) => {
                  const r = el.getBoundingClientRect();
                  const s = getComputedStyle(el);
                  return `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)} ${s.display}/${s.visibility}`;
                }),
                held: document
                  .querySelector("#timeline")
                  ?.getAttribute("data-render-held"),
                owed: document.body.getAttribute("data-render-owed"),
              };
            },
            [segment, '.cap[data-cap="end"]'] as [string, string],
          );
          const { seg, grab } = read;
          if (
            seg === null ||
            grab === null ||
            seg.width === 0 ||
            grab.width === 0
          ) {
            throw new Error(
              `no zoom to drag: ${JSON.stringify(read)}; ${await evidence()}`,
            );
          }
          return { seg, grab };
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      const before = (await sceneOf(studio, takeId)).scene.camera[0];
      const x = grab.x + grab.width / 2;
      const y = grab.y + grab.height / 2;
      // A third of the zoom's width earlier: inside the take, past its start.
      const to = x - seg.width / 3;
      await a.mouse.move(x, y);
      await a.mouse.down();
      await a.mouse.move(x - (x - to) / 2, y, { steps: 4 });
      const bPut2 = b.waitForResponse(
        (r) =>
          r.request().method() === "PUT" &&
          new URL(r.url()).pathname === `/api/takes/${takeId}/scene`,
        { timeout: PAINT_MS },
      );
      await b.locator("[data-cursor-scale]").focus();
      await b.keyboard.press("ArrowRight");
      expect((await bPut2).status(), await evidence()).toBe(200);
      const bPut2At = Date.now();
      const sizeB2 = (await sceneOf(studio, takeId)).scene.cursor.scale;
      expect(sizeB2, "the premise: B's second size is new").not.toBe(sizeB);
      await heardMidPress(a, listedA, sceneReadsA, bPut2At, evidence);
      await a.mouse.move(to, y, { steps: 4 });
      const releasedAt = Date.now();
      await a.mouse.up();
      // A's drag committed: the zoom's range moved on disk, B's size kept.
      const dragged = await vi.waitFor(
        async () => {
          const now = await sceneOf(studio, takeId);
          const range = rangeOf(now.scene.camera[0]);
          if (range === rangeOf(before))
            throw new Error(
              `the zoom's range is unmoved (${range}): ${await evidence()}`,
            );
          return now;
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      expect(dragged.scene.cursor.scale, "B's size, after A's drag").toBe(
        sizeB2,
      );
      // Not saved blind over B's write. The held reload runs on the release
      // (`pointerReleased`, a capture listener on window), so it is queued
      // on the session's lane before the timeline's own release listener
      // dispatches the drag: the reload reads B's scene and the drag saves
      // on it first try, [200]. A drag queued ahead of the reload would save
      // on the revision from before B's write, be refused and be re-run on
      // top, [409, 200]. Both keep both writes; which one ran is shown by a
      // scene read between the release and A's save, or by the 409.
      const afterRelease = () => puts(logA).filter((l) => l.at > releasedAt);
      await vi.waitFor(
        async () => {
          if (!afterRelease().some((l) => l.status === 200))
            throw new Error(`A's drag is not logged yet: ${await evidence()}`);
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      const statuses = afterRelease().map((l) => l.status);
      expect(
        [[200], [409, 200]],
        `A's saves after the release: ${await evidence()}`,
      ).toContainEqual(statuses);
      const savedAt = afterRelease().find((l) => l.status === 200)?.at ?? 0;
      expect(
        statuses.includes(409) ||
          logA.some(
            (l) => l.method === "GET" && l.at > releasedAt && l.at < savedAt,
          ),
        `A read B's scene or was refused before its drag saved: ${await evidence()}`,
      ).toBe(true);
      // And A shows B's cursor.
      await vi.waitFor(
        async () => {
          const size = await shownCursorSize(a);
          if (size !== sizeB2)
            throw new Error(
              `A shows ${size}, not ${sizeB2}: ${await evidence()}`,
            );
        },
        { timeout: PAINT_MS, interval: 50 },
      );

      // 5. A drags the Cursor panel's Size slider with the real mouse while
      // B changes the zoom's scale; the event for B's write reaches A before
      // A lets go. A render then would rebuild the slider under the pointer
      // and end the drag, so the listing that event reads waits for the
      // release too. A's drag above rings the watch as well: heard before
      // the press, so the listing read awaited below is B's event.
      await vi.waitFor(
        async () => {
          if (!listedA.some((t) => t > savedAt))
            throw new Error(`A has not heard its drag: ${await evidence()}`);
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      await settled(a);
      await b.locator(segment).first().click();
      const scaleB = b.locator(`[data-zoom-scale="${zoomId}"]`);
      await scaleB.waitFor({ timeout: PAINT_MS });
      const zoomScale0 = (await sceneOf(studio, takeId)).scene.camera[0]?.scale;
      const slider = a.locator("[data-cursor-scale]");
      const track = await slider.boundingBox();
      if (track === null)
        throw new Error(`no Size slider: ${await evidence()}`);
      const along = (f: number) => track.x + track.width * f;
      const sy = track.y + track.height / 2;
      await a.mouse.move(along(0.25), sy);
      await a.mouse.down();
      await a.mouse.move(along(0.4), sy, { steps: 4 });
      const bPut3 = b.waitForResponse(
        (r) =>
          r.request().method() === "PUT" &&
          // B may not have heard A's drag yet: its first put can be refused
          // and re-run on top. The one that lands is B's write.
          r.status() === 200 &&
          new URL(r.url()).pathname === `/api/takes/${takeId}/scene`,
        { timeout: PAINT_MS },
      );
      await scaleB.focus();
      await b.keyboard.press("ArrowRight");
      await bPut3;
      const bPut3At = Date.now();
      const zoomScaleB = (await sceneOf(studio, takeId)).scene.camera[0]?.scale;
      expect(zoomScaleB, "the premise: B's zoom scale is new").not.toBe(
        zoomScale0,
      );
      await heardMidPress(a, listedA, sceneReadsA, bPut3At, evidence);
      const heldAt = Number(await slider.inputValue());
      await a.mouse.move(along(0.75), sy, { steps: 4 });
      const draggedTo = Number(await slider.inputValue());
      // The drag still moves the slider after the event: its capture
      // survived.
      expect(
        draggedTo,
        `the slider moved after the event (${heldAt} -> ${draggedTo}): ${await evidence()}`,
      ).toBeGreaterThan(heldAt);
      await a.mouse.up();
      const slid = await vi.waitFor(
        async () => {
          const now = await sceneOf(studio, takeId);
          if (Math.abs(now.scene.cursor.scale - draggedTo) > 1e-9)
            throw new Error(
              `the size on disk is ${now.scene.cursor.scale}, not ${draggedTo}: ${await evidence()}`,
            );
          return now;
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      expect(slid.scene.camera[0]?.scale, "B's zoom scale kept").toBe(
        zoomScaleB,
      );

      // 6. A types half a colour into the Background panel's first colour
      // box; B's write lands meanwhile. The box keeps the half-typed text
      // (the same element, still focused), and the rest typed after it
      // commits on Enter, on top of B's write.
      await settled(a);
      await a.locator('#rail [data-rail="background"]').click();
      const box = a.locator("#inspector [data-colour-text]").first();
      await box.waitFor({ timeout: PAINT_MS });
      const background0 = (await sceneOf(studio, takeId)).scene.branding
        .background;
      expect(
        background0.kind,
        "the premise: a gradient, whose first box is its From",
      ).toBe("gradient");
      await box.click();
      await a.keyboard.press("ControlOrMeta+a");
      await a.keyboard.type("#12");
      await box.evaluate((e) => {
        (e as HTMLElement & { marked?: true }).marked = true;
      });
      const bPut4 = b.waitForResponse(
        (r) =>
          r.request().method() === "PUT" &&
          r.status() === 200 &&
          new URL(r.url()).pathname === `/api/takes/${takeId}/scene`,
        { timeout: PAINT_MS },
      );
      // B's zoom is still selected from step 5.
      await scaleB.focus();
      await b.keyboard.press("ArrowRight");
      await bPut4;
      const bPut4At = Date.now();
      const zoomScaleB4 = (await sceneOf(studio, takeId)).scene.camera[0]
        ?.scale;
      expect(zoomScaleB4, "the premise: B's zoom scale moved").not.toBe(
        zoomScaleB,
      );
      // A reads B's scene: the reload that renders.
      await vi.waitFor(
        async () => {
          if (!sceneReadsA.some((t) => t > bPut4At))
            throw new Error(`A has not read B's write: ${await evidence()}`);
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      await a.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      const typed = await a.evaluate(() => {
        const e = document.activeElement as
          | (HTMLInputElement & { marked?: true })
          | null;
        return {
          same: e?.marked === true && e.matches("[data-colour-text]"),
          value: e?.value ?? null,
        };
      });
      expect(
        typed,
        `the half-typed colour after B's write: ${await evidence()}`,
      ).toEqual({ same: true, value: "#12" });
      await a.keyboard.type("3456");
      await a.keyboard.press("Enter");
      const coloured = await vi.waitFor(
        async () => {
          const now = await sceneOf(studio, takeId);
          const bg = now.scene.branding.background;
          if (bg.kind !== "gradient" || bg.from !== "#123456")
            throw new Error(
              `the colour on disk is ${JSON.stringify(bg)}: ${await evidence()}`,
            );
          return now;
        },
        { timeout: PAINT_MS, interval: 50 },
      );
      expect(coloured.scene.camera[0]?.scale, "B's zoom scale kept").toBe(
        zoomScaleB4,
      );

      // No fault on either page. A save made on the revision from before
      // another's write is refused (409) and re-run on top: that refusal is
      // the design, not a fault.
      const faults = (c: ReturnType<typeof watchConsole>) =>
        c
          .faults()
          .filter(
            (l) =>
              !/^response: 409 PUT .*\/api\/takes\/[^/]+\/scene$/.test(l) &&
              !/^error: Failed to load resource: .* 409 \(Conflict\) \(.*\/api\/takes\/[^/]+\/scene\)$/.test(
                l,
              ),
          );
      expect(faults(consoleA), consoleA.lines.join("\n")).toEqual([]);
      expect(faults(consoleB), consoleB.lines.join("\n")).toEqual([]);
    },
    LANE_MS,
  );
});

describe("a newer video of the open take's flow", () => {
  it(
    "says so without a reload when a run joins it, and Open it opens it in this tab",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "studio-newer-take-"));
      homes.push(home);
      const { takeId } = await seedTake(home);
      const videoId = await joinAsFirstVersion(home, takeId);
      const newer = "newer-take";

      const studio = await startStudio(home, join(home, "out"));
      running = studio;
      const listing = async (): Promise<TakesAnswer> => {
        const got = await api(studio, "/api/takes");
        if (got.status !== 200) {
          throw new Error(`GET takes answered ${got.status}: ${got.text}`);
        }
        return got.json() as TakesAnswer;
      };
      const before = await listing();
      expect(
        {
          own: before.videoOf[takeId]?.version,
          current: before.videos.find((v) => v.id === videoId)?.current?.takeId,
        },
        "the premise: the open take is the flow's version 1, and its newest",
      ).toEqual({ own: 1, current: takeId });

      const opened = await api(studio, "/api/window", {
        method: "POST",
        body: { takeId },
      });
      expect(opened.status, `${opened.text}\n${studio.logs.join("\n")}`).toBe(
        200,
      );
      const context = studio.context();
      const a = context.pages()[0] as Page;
      const consoleA = watchConsole(a);
      await sizeWindow(context, a, 1440, 900);
      await openPage(a, studio, "editor", takeId, new Set());
      const line = "#stage [data-update-notice] [data-newer-take]";
      expect(
        await a.locator(line).count(),
        "the control: no line while this take is the newest",
      ).toBe(0);
      // Set on this document: still there afterwards means no reload.
      await a.evaluate(() => {
        (window as unknown as { sameDocument: boolean }).sameDocument = true;
      });

      // A's listing reads, each by when it was sent, once answered.
      const sent = new Map<object, number>();
      const read: number[] = [];
      a.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/takes") sent.set(r, Date.now());
      });
      a.on("requestfinished", (r) => {
        const at = sent.get(r);
        if (at !== undefined) read.push(at);
      });
      // The run's status first. The watch settles on it, and A reads the
      // listing that event asks for, with the take complete but in no
      // flow: no line. Only then the join, which must announce the take
      // again by itself (`video.json` counts in `isTakesChange`).
      await landNewerVersion(home, takeId, videoId, newer, async () => {
        const statusAt = Date.now();
        await vi.waitFor(
          async () => {
            if (!read.some((at) => at > statusAt))
              throw new Error(
                `A has not read the listing since the status (${JSON.stringify(read)}): ${await pageEvidence(a)}`,
              );
          },
          { timeout: PAINT_MS, interval: 50 },
        );
        await settled(a);
        const mid = await listing();
        expect(
          {
            joined: mid.videoOf[newer],
            current: mid.videos.find((v) => v.id === videoId)?.current?.takeId,
          },
          "the premise: complete, and in no flow yet",
        ).toEqual({ joined: undefined, current: takeId });
        expect(
          await a.locator(line).count(),
          "no line on the status alone",
        ).toBe(0);
      });
      await a.locator(line).waitFor({ timeout: PAINT_MS });
      expect(await a.locator(line).getAttribute("data-newer-take")).toBe(newer);
      expect(await a.locator(line).innerText()).toContain(
        "There is a newer video of this flow.",
      );
      expect(
        await a.evaluate(
          () => (window as unknown as { sameDocument?: boolean }).sameDocument,
        ),
        "shown without a reload",
      ).toBe(true);
      const after = await listing();
      expect(
        {
          own: after.videoOf[takeId]?.version,
          current: after.videos.find((v) => v.id === videoId)?.current,
        },
        "the premise: the server's newest complete version is version 2",
      ).toEqual({
        own: 1,
        current: expect.objectContaining({
          takeId: newer,
          version: 2,
          expired: false,
        }),
      });
      expect(consoleA.faults(), consoleA.lines.join("\n")).toEqual([]);

      await a.locator(`${line} [data-newer-open]`).click();
      await a.waitForURL((url) => url.searchParams.get("scene") === newer, {
        timeout: PAINT_MS,
      });
      expect(new URL(a.url()).pathname).toBe("/editor.html");
    },
    LANE_MS,
  );
});
