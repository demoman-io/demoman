import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { madeFromOf } from "@demoman/compositor";
import {
  BRANDING_DEFAULTS,
  type DemoScript,
  type SceneDocument,
} from "@demoman/scene-schema";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import {
  type ReplayResult,
  runAuthored,
  runReplay,
  WAIT_TIMEOUT_MS,
} from "../../src/index.js";
import {
  selectorPageAgent,
  withReplayBrowser,
} from "../helpers/cdp-playwright";
import { createNodeFrameEncoder } from "../helpers/frame-encoder-node";
import { createMemoryFrameStore } from "../helpers/frame-store";
import { scene } from "../helpers/replay-scene";

/**
 * A step that opens a new tab (a `target=_blank` link, `window.open`)
 * against real Chromium: the walk plays that page in the tab it records,
 * and every tab that opened is listed. The fixtures are the runner's
 * (`compare/scripts/new-tab.json` serves the first two).
 */
const fixture = (name: string): string =>
  pathToFileURL(
    join(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "..",
      "apps",
      "runner",
      "test",
      "fixtures",
      name,
    ),
  ).href;
const APP_URL = fixture("new-tab-app.html");
const REPORT_URL = fixture("new-tab-report.html");
const OPENER_URL = fixture("opener-app.html");

/** The run's clock, which `skip` moves forward without waiting. */
const clock = () => {
  let skew = 0;
  return {
    now: () => Date.now() + skew,
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    skip: (ms: number) => {
      skew += ms;
    },
  };
};

/** The run's result, with the note a failed run said (`onProgress`). */
type Result = Awaited<ReturnType<typeof runAuthored>> & { note?: string };
/** A re-recorded take's result, with its note the same way. */
type Replayed = ReplayResult & { note?: string };

/**
 * Runs `steps` from `url`, and hands over the result and the page. A target
 * in `absent` is one the case expects never to be there: the source waits
 * `WAIT_TIMEOUT_MS` of the run's clock for a target not yet on the page, so
 * the clock skips that wait at its answer, and the stop comes at once (the
 * file took 48 s waiting them out). Only those: a wait for something on its
 * way (`#timer`) runs on the clock as it is.
 */
async function runTabs(
  url: string,
  readySelector: string,
  steps: DemoScript["steps"],
  then: (result: Result, page: Page) => Promise<void>,
  absent: readonly string[] = [],
): Promise<void> {
  await withReplayBrowser(
    async ({ cdp, page }) => {
      const selectors: Record<string, string> = {};
      const script: DemoScript = {
        scriptVersion: 9,
        name: "tabs",
        target: url,
        steps,
      };
      const store = createMemoryFrameStore();
      let n = 0;
      let note: string | undefined;
      const runClock = clock();
      const result: Result = await runAuthored(script, {
        cdp,
        page: selectorPageAgent(page, selectors),
        encoder: createNodeFrameEncoder(store, "tabs"),
        store,
        clock: runClock,
        mayReplay: true,
        captureResolved: async (intent) => {
          const id = intent.fingerprint.stableId ?? "";
          const css = `#${id}`;
          selectors[intent.id] = css;
          // Counted first: `boundingBox` waits Playwright's 30 s for an
          // element that is not there.
          const box =
            (await page.locator(css).count()) === 0
              ? null
              : await page
                  .locator(css)
                  .boundingBox()
                  .catch(() => null);
          if (box !== null && absent.includes(id))
            throw new Error(`#${id} is on the page, which the case says not`);
          if (box === null && absent.includes(id))
            runClock.skip(WAIT_TIMEOUT_MS);
          if (box === null)
            return {
              anchor: null,
              failureReason: "unresolved",
              intentResolution: null,
              pageUrl: page.url(),
            };
          return {
            anchor: {
              id: intent.id,
              fingerprint: { ...intent.fingerprint, boundingRect: box },
              resolution: {
                url: page.url(),
                actionIndex: 0,
                entryState: false,
                strategy: "stableId",
                failureReason: null,
                candidates: 1,
              },
            },
            failureReason: null,
            intentResolution: {
              strategy: "stableId",
              candidates: 1,
              failureReason: null,
            },
            pageUrl: page.url(),
          };
        },
        newId: (prefix) => `${prefix}-${++n}`,
        sceneId: "tabs",
        createdAt: "2026-12-07T00:00:00.000Z",
        viewport: { width: 1024, height: 640 },
        startingBranding: BRANDING_DEFAULTS,
        cameraFor: () => ({ camera: [], zoomsSkipped: [] }),
        onProgress: (progress) => {
          if (progress.state === "failed") note = progress.note ?? undefined;
        },
      });
      if (note !== undefined) result.note = note;
      await then(result, page);
    },
    { url, readySelector },
  );
}

/** What the run and the page say, for a failure message. */
const evidence = async (result: Replayed, page: Page): Promise<string> =>
  JSON.stringify({
    reason: result.reason,
    note: result.note,
    completed: result.completed,
    tabs: result.tabs,
    url: page.url(),
    pages: page
      .context()
      .pages()
      .map((p) => p.url()),
    page: await page.innerText("body").catch(() => "(unreadable)"),
  });

/** `compare/scripts/new-tab.json`'s steps. */
const NEW_TAB: DemoScript["steps"] = [
  { do: "waitForLoad" },
  { do: "click", on: { stableId: "open-report" } },
  { do: "pause", ms: 600 },
  { do: "click", on: { stableId: "download" } },
];

describe("a step that opens a new tab", () => {
  it("premise: the link opens a second page in a plain browser", async () => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(APP_URL);
      const [opened] = await Promise.all([
        context.waitForEvent("page"),
        page.click("#open-report"),
      ]);
      await opened.waitForLoadState();
      expect(opened.url()).toBe(REPORT_URL);
      // The tab that clicked stayed where it was: the run's tab.
      expect(page.url()).toBe(APP_URL);
      expect(context.pages()).toHaveLength(2);
    } finally {
      await browser.close();
    }
  });

  it("plays the new page in the recorded tab, and lists the tab", async () => {
    await runTabs(APP_URL, "#open-report", NEW_TAB, async (result, page) => {
      const said = await evidence(result, page);
      expect(result.reason, said).toBeNull();
      expect(page.url(), said).toBe(REPORT_URL);
      expect(await page.isVisible("#download"), said).toBe(true);
      const click = result.steps.find((s) => s.index === 1);
      expect(click?.actionId, said).toEqual(expect.any(String));
      expect(result.tabs, said).toEqual([
        { actionId: click?.actionId, url: REPORT_URL, playedInPlace: true },
      ]);
    });
  });

  it("a page that needs window.opener is played in place, and named", async () => {
    await runTabs(
      OPENER_URL,
      "#open-pay",
      [
        { do: "waitForLoad" },
        { do: "click", on: { stableId: "open-pay" } },
        { do: "click", on: { stableId: "pay" } },
      ],
      async (result, page) => {
        const said = await evidence(result, page);
        // The premise: the link asks for its opener (rel=opener), which a
        // page played in the tab that clicked does not have.
        expect(await page.evaluate(() => window.opener === null), said).toBe(
          true,
        );
        expect(result.reason, said).toBeNull();
        expect(await page.isVisible("text=no opener"), said).toBe(true);
        expect(result.tabs, said).toEqual([
          expect.objectContaining({
            url: `${OPENER_URL}?pay`,
            playedInPlace: true,
          }),
        ]);
      },
    );
  });

  it("two tabs from one step: the first plays here, both are listed, and a target on neither stops twoTabsOpened", async () => {
    await runTabs(
      OPENER_URL,
      "#two",
      [
        { do: "waitForLoad" },
        { do: "click", on: { stableId: "two" } },
        { do: "click", on: { stableId: "pay" } },
      ],
      async (result, page) => {
        const said = await evidence(result, page);
        const click = result.steps.find((s) => s.index === 1);
        expect(result.tabs, said).toEqual([
          {
            actionId: click?.actionId,
            url: `${REPORT_URL}?analytics`,
            playedInPlace: true,
          },
          {
            actionId: click?.actionId,
            url: `${OPENER_URL}?pay`,
            playedInPlace: false,
          },
        ]);
        // The premise: the run is on the first tab's page, where `#pay`
        // is not.
        expect(page.url(), said).toBe(`${REPORT_URL}?analytics`);
        expect(result.reason, said).toBe("twoTabsOpened");
        // The stop names both tabs, by address without the query.
        expect(result.note, said).toContain(REPORT_URL);
        expect(result.note, said).toContain(OPENER_URL);
        expect(result.note, said).not.toContain("?analytics");
      },
      ["pay"],
    );
  });

  it("two tabs from one step: a wait for a target on neither stops twoTabsOpened, not waitTimeout", async () => {
    await runTabs(
      OPENER_URL,
      "#two",
      [
        { do: "waitForLoad" },
        { do: "click", on: { stableId: "two" } },
        { do: "waitFor", on: { stableId: "pay" }, until: "visible" },
      ],
      async (result, page) => {
        const said = await evidence(result, page);
        // The premise: the run is on the first tab's page, and the wait's
        // last look found its target nowhere there.
        expect(page.url(), said).toBe(`${REPORT_URL}?analytics`);
        expect(result.tabs?.length, said).toBe(2);
        expect(result.steps.at(-1)?.waitSaw, said).toBe("absent");
        expect(result.reason, said).toBe("twoTabsOpened");
        expect(result.note, said).toContain(REPORT_URL);
        expect(result.note, said).toContain(OPENER_URL);
      },
      ["pay"],
    );
  });

  it("a tab whose address is a download is listed, not followed, and the run goes on", async () => {
    await runTabs(
      OPENER_URL,
      "#export",
      [
        { do: "waitForLoad" },
        { do: "click", on: { stableId: "export" } },
        { do: "click", on: { stableId: "stay" } },
      ],
      async (result, page) => {
        const said = await evidence(result, page);
        expect(result.reason, said).toBeNull();
        // The recorded tab stayed on the page that clicked, and the click
        // after it happened there.
        expect(page.url(), said).toBe(OPENER_URL);
        expect(result.completed, said).toBe(3);
        expect(result.tabs, said).toEqual([
          {
            actionId: result.steps.find((s) => s.index === 1)?.actionId,
            url: fixture("export.zip"),
            playedInPlace: false,
            notFollowed: expect.stringMatching(
              /export\.zip did not open as a page \(a download/,
            ),
          },
        ]);
        // The premise: the fixture is a download in this Chromium, so the
        // walk's not-followed branch was the one a download takes. The
        // note alone cannot say: it reads the same for a page with nothing
        // to show.
        const probe = await page.context().newPage();
        try {
          const downloaded = probe.waitForEvent("download", { timeout: 5000 });
          await probe.goto(fixture("export.zip")).catch(() => undefined);
          expect((await downloaded).suggestedFilename(), said).toBe(
            "export.zip",
          );
        } finally {
          await probe.close();
        }
      },
    );
  });

  it("after a two-tab step, a target found on the played page ends it: a later missing one keeps unresolvedAnchor", async () => {
    await runTabs(
      OPENER_URL,
      "#two",
      [
        { do: "waitForLoad" },
        { do: "click", on: { stableId: "two" } },
        { do: "click", on: { stableId: "download" } },
        { do: "click", on: { stableId: "nothere" } },
      ],
      async (result, page) => {
        const said = await evidence(result, page);
        // The premise: the step opened two tabs, and the click on the
        // played page's own button happened.
        expect(result.tabs?.length, said).toBe(2);
        expect(result.completed, said).toBe(3);
        expect(result.reason, said).toBe("unresolvedAnchor");
      },
      ["nothere"],
    );
  });

  it("a tab whose page cannot be played here stops the run, naming it", async () => {
    await runTabs(
      OPENER_URL,
      "#broken",
      [
        { do: "waitForLoad" },
        { do: "click", on: { stableId: "broken" } },
        { do: "click", on: { stableId: "stay" } },
      ],
      async (result, page) => {
        const said = await evidence(result, page);
        expect(result.reason, said).toBe("portFailure");
        expect(result.note, said).toContain(
          "the step opened a new tab at http://127.0.0.1:9/receipt",
        );
        expect(result.tabs, said).toEqual([
          expect.objectContaining({
            url: "http://127.0.0.1:9/receipt",
            playedInPlace: false,
          }),
        ]);
        // The step that opened it is the one the run stopped on.
        expect(result.completed, said).toBe(1);
      },
    );
  });

  it("a tab a timer opens with no step acting is listed with no step, and not followed", async () => {
    // `#arm-timer` opens the tab a second after its click: while the wait
    // after it runs, which arms nothing.
    await runTabs(
      OPENER_URL,
      "#arm-timer",
      [
        { do: "waitForLoad" },
        { do: "click", on: { stableId: "arm-timer" } },
        { do: "waitFor", on: { stableId: "timer" }, until: "visible" },
        { do: "click", on: { stableId: "stay" } },
      ],
      async (result, page) => {
        const said = await evidence(result, page);
        expect(result.reason, said).toBeNull();
        expect(result.tabs, said).toEqual([
          {
            actionId: null,
            url: `${REPORT_URL}?timer`,
            playedInPlace: false,
          },
        ]);
        expect(page.url(), said).toBe(OPENER_URL);
      },
    );
  });
});

/** A take of clicks on `anchorIds` against the opener page, by selector. */
function take(anchorIds: string[]): SceneDocument {
  const base = scene({ anchorIds });
  return {
    ...base,
    meta: {
      ...base.meta,
      capture: { ...base.meta.capture, originUrl: OPENER_URL },
    },
  } as SceneDocument;
}

/** Re-records `doc`, where the walk resolves each target itself. */
async function rerecord(
  doc: SceneDocument,
  then: (result: Replayed, page: Page) => Promise<void>,
): Promise<void> {
  await withReplayBrowser(
    async ({ cdp, page }) => {
      const store = createMemoryFrameStore();
      let note: string | undefined;
      const result: Replayed = await runReplay(doc, {
        cdp,
        page: selectorPageAgent(page, {}),
        encoder: createNodeFrameEncoder(store, doc.meta.id),
        store,
        clock: clock(),
        mayReplay: true,
        madeFrom: madeFromOf(doc),
        onProgress: (progress) => {
          if (progress.state === "failed") note = progress.note ?? undefined;
        },
      });
      if (note !== undefined) result.note = note;
      await then(result, page);
    },
    { url: OPENER_URL, readySelector: "#two" },
  );
}

describe("a re-recorded take, whose walk finds each target itself", () => {
  it("a target missing after a two-tab step stops twoTabsOpened", async () => {
    await rerecord(take(["two", "pay"]), async (result, page) => {
      const said = await evidence(result, page);
      // The premise: the click opened both tabs and played the first.
      expect(
        result.tabs?.map((t) => t.playedInPlace),
        said,
      ).toEqual([true, false]);
      expect(result.reason, said).toBe("twoTabsOpened");
      expect(result.note, said).toContain("a step opened 2 tabs at once");
    });
  });

  it("a wait for a target missing after a two-tab step stops twoTabsOpened", async () => {
    const doc = take(["two", "pay"]);
    const [click, wait] = doc.actions;
    if (click === undefined || wait === undefined)
      throw new Error("premise: the take has two actions");
    await rerecord(
      {
        ...doc,
        actions: [
          click,
          {
            id: wait.id,
            anchorId: wait.anchorId,
            timestamp: wait.timestamp,
            marker: `waitFor:${wait.anchorId}`,
            kind: "waitFor",
            condition: "visible",
          },
        ],
      },
      async (result, page) => {
        const said = await evidence(result, page);
        // The premise: the click opened both tabs, played the first, and
        // the run waited on its page.
        expect(
          result.tabs?.map((t) => t.playedInPlace),
          said,
        ).toEqual([true, false]);
        expect(page.url(), said).toBe(`${REPORT_URL}?analytics`);
        expect(result.reason, said).toBe("twoTabsOpened");
        expect(result.note, said).toContain("a step opened 2 tabs at once");
      },
    );
  });

  it("one found on the played page first keeps a later miss unresolvedAnchor", async () => {
    await rerecord(
      take(["two", "download", "nothere"]),
      async (result, page) => {
        const said = await evidence(result, page);
        expect(result.tabs?.length, said).toBe(2);
        // The premise: the played page's own button was clicked.
        expect(result.completed, said).toBe(2);
        expect(result.reason, said).toBe("unresolvedAnchor");
      },
    );
  });
});
