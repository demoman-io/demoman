// apps/runner/test/executor-tabs.test.ts
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrandKitsRead, RunReport } from "@demoman/run-core";
import type { BrowserContext } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBrowserSession } from "../src/executor/browser.js";
import { createLibrary } from "../src/executor/library.js";
import { installExecutorEntry } from "../src/executor/page-ops.js";
import { runScript } from "../src/executor/run.js";
import { createSessionStore } from "../src/executor/sessions.js";
import { installResolver } from "../src/page-agent.js";
import { watchNavigation } from "../src/replay.js";

/**
 * End to end, in a real browser: `compare/scripts/new-tab.json`, whose
 * link opens its page in a new tab, plays that page in the recorded tab.
 * The extra tab is closed as it appears and said in the log, the recorded
 * page stays the visible one and its frames go on, and the report lists
 * the tab with its step.
 */
const lines: string[] = [];
const log = (line: string) => void lines.push(line);
let server: Server;
let base: string;
let home: string;
let context: BrowserContext | null = null;
const session = createBrowserSession({
  headless: true,
  log,
  onLaunched: async (launched) => {
    context = launched.context;
    await installResolver(launched.context);
    await installExecutorEntry(launched.context);
  },
});
const kits: BrandKitsRead = { state: "ready", kits: [], defaultId: null };
const library = () => createLibrary(home);

beforeAll(async () => {
  server = createServer((req, res) => {
    const name = (req.url ?? "/").slice(1).split("?")[0] ?? "";
    readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8").then(
      (html) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
      },
      () => {
        res.writeHead(404);
        res.end();
      },
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  home = await mkdtemp(join(tmpdir(), "demoman-tabs-"));
}, 30_000); // a server and a temp dir, no browser: a few ms here; 5x is still ms.
afterAll(async () => {
  await session.close();
  server.close();
  await rm(home, { recursive: true, force: true });
});
beforeEach(() => {
  lines.length = 0;
});

/** `compare/scripts/new-tab.json`, served from this test's server. */
const newTabScript = async () => {
  const script = JSON.parse(
    await readFile(
      new URL("../compare/scripts/new-tab.json", import.meta.url),
      "utf8",
    ),
  ) as { target: string; steps: unknown[] };
  return {
    ...script,
    scriptVersion: 9,
    target: script.target.replace("http://127.0.0.1:8130/", base),
  };
};

const run = async () =>
  runScript(
    (await newTabScript()) as never,
    {
      session,
      library: library(),
      kits,
      log,
      sessions: [],
      sessionStore: createSessionStore(home),
      signinCommand: "npx demoman signin",
      recordingFrameRate: { value: 30, from: "default" } as const,
      loadSessions: async () => ({ ok: true as const, files: [] }),
      sessionsContext: {} as BrowserContext,
    },
    () => undefined,
  );

/** One pixel of a frame's bytes, decoded by the browser. */
async function pixelOf(
  ctx: BrowserContext,
  bytes: Uint8Array,
): Promise<number[]> {
  const page = await ctx.newPage();
  try {
    return await page.evaluate(async (b64) => {
      const blob = await (await fetch(`data:image/jpeg;base64,${b64}`)).blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const g = canvas.getContext("2d");
      if (g === null) throw new Error("no 2d context");
      g.drawImage(bitmap, 0, 0);
      // A corner of the page's margin: its background, nothing drawn on it.
      return [...g.getImageData(8, 8, 1, 1).data.slice(0, 3)];
    }, Buffer.from(bytes).toString("base64"));
  } finally {
    await page.close();
  }
}

/** Whether a pixel is the report page's amber (#fde68a), within 12. */
const amber = ([r, g, b]: number[]): boolean =>
  Math.abs((r ?? 0) - 0xfd) <= 12 &&
  Math.abs((g ?? 0) - 0xe6) <= 12 &&
  Math.abs((b ?? 0) - 0x8a) <= 12;

// Both clocks: a held page is filmed a frame at a time, a real-time one by
// the screencast, which stops for a tab that is not in front.
describe.each(["held", "real"] as const)(
  "on a %s clock, a link that opens a new tab",
  (clock) => {
    it("plays its page in the recorded tab, closes the tab, and the report lists it", async () => {
      const was = process.env.DEMOMAN_HELD_CLOCK;
      if (clock === "real") process.env.DEMOMAN_HELD_CLOCK = "0";
      let report: RunReport;
      try {
        report = await run();
      } finally {
        if (was === undefined) delete process.env.DEMOMAN_HELD_CLOCK;
        else process.env.DEMOMAN_HELD_CLOCK = was;
      }
      const said = JSON.stringify({ tabs: report.tabs, lines, report });
      // The premise: the clock this case is about.
      expect(report.run.recording?.clock, said).toBe(clock);
      expect(report.outcome, said).toBe("complete");
      expect(report.tabs, said).toEqual([
        { step: 2, url: `${base}new-tab-report.html`, playedInPlace: true },
      ]);
      expect(
        report.endPage !== undefined && "url" in report.endPage
          ? report.endPage.url
          : null,
        said,
      ).toBe(`${base}new-tab-report.html`);
      // The tab the browser opened was closed, and said.
      expect(
        lines.some((l) =>
          l.includes(
            `closed a tab the page opened (${base}new-tab-report.html)`,
          ),
        ),
        said,
      ).toBe(true);

      // The page played here was visible from its load to the run's end, and
      // never hidden behind the tab the browser opened.
      const endText =
        report.endPage !== undefined && "text" in report.endPage
          ? report.endPage.text
          : "";
      expect(endText, said).toContain("visibility: visible");
      expect(endText, said).not.toContain("hidden");

      // The browser holds the recorded page alone (let go to about:blank once
      // the run is done), and it is the visible one.
      const ctx = context as BrowserContext | null;
      expect(ctx, said).not.toBeNull();
      if (ctx === null) return;
      const pages = ctx.pages();
      expect(pages, said).toHaveLength(1);
      const kept = pages[0];
      if (kept === undefined) return;
      // A held run ends by sending its page to about:blank (`release()`),
      // and Page.navigate answers before the load commits: read the page
      // once it is there, or the read races that navigation (CI, 2026-12-08:
      // "Execution context was destroyed").
      if (clock === "held")
        await kept
          .waitForURL("about:blank", { timeout: 15_000 })
          .catch((error: unknown) => {
            throw new Error(
              `the held page never reached about:blank (at ${kept.url()}): ${String(error)} ${said}`,
            );
          });
      expect(
        await kept.evaluate(() => document.visibilityState),
        `${kept.url()} ${said}`,
      ).toBe("visible");

      // Frames went on after the open, and the last shows the report page.
      const takeId = report.provenance.takeId;
      expect(takeId, said).not.toBeNull();
      const store = library().frameStore(takeId ?? "");
      const bundle = await store.getBundle(takeId ?? "");
      expect(bundle, said).not.toBeNull();
      if (bundle === null) return;
      // The premise: one marker a step, the pause none (waitForLoad, the
      // click that opened the tab, the click on its page).
      expect(bundle.markers.length, said).toBe(3);
      const click = bundle.markers[1];
      const after = bundle.keyframes.filter(
        (k) => k.sourceTimeMs > (click?.sourceTimeMs ?? Infinity),
      );
      const framesSaid = JSON.stringify({
        markers: bundle.markers,
        keyframes: bundle.keyframes.map((k) => k.sourceTimeMs),
      });
      expect(after.length, framesSaid).toBeGreaterThan(0);
      const first = bundle.keyframes[0];
      const last = bundle.keyframes.at(-1);
      if (first === undefined || last === undefined) return;
      // The control: the opening frame is the white page that opened the tab.
      const opening = await pixelOf(ctx, await store.load(first.ref));
      expect(amber(opening), `${framesSaid} ${opening}`).toBe(false);
      const ending = await pixelOf(ctx, await store.load(last.ref));
      expect(amber(ending), `${framesSaid} ${ending}`).toBe(true);
    }, 120_000); // 5.8 s held, 6.3 s real time here (each launches the browser); 5x is 32 s.
  },
);

describe("watchNavigation given the start address", () => {
  it("says the start page did not load, and not a tab's page", async () => {
    // Every navigation answers an error, as a page nothing serves would.
    const watched = watchNavigation(
      {
        send: async () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
        on: () => () => undefined,
        detach: async () => undefined,
      },
      "http://app.test/",
    );
    // A tab's page, which the walk says itself: not the start page's error.
    await watched.cdp.send("Page.navigate", { url: "http://app.test/report" });
    expect(watched.error()).toBeNull();
    await watched.cdp.send("Page.navigate", { url: "http://app.test/" });
    expect(watched.error()).toBe("net::ERR_CONNECTION_REFUSED");
  });
});
