import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BRANDING_DEFAULTS, type DemoScript } from "@demoman/scene-schema";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { runAuthored } from "../../src/index.js";
import {
  selectorPageAgent,
  withReplayBrowser,
} from "../helpers/cdp-playwright";
import { createNodeFrameEncoder } from "../helpers/frame-encoder-node";
import { createMemoryFrameStore } from "../helpers/frame-store";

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

const clock = () => ({
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
});

/** The run's result, with the note a failed run said (`onProgress`). */
type Result = Awaited<ReturnType<typeof runAuthored>> & { note?: string };

/** Runs `steps` from `url`, and hands over the result and the page. */
async function runTabs(
  url: string,
  readySelector: string,
  steps: DemoScript["steps"],
  then: (result: Result, page: Page) => Promise<void>,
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
      const result: Result = await runAuthored(script, {
        cdp,
        page: selectorPageAgent(page, selectors),
        encoder: createNodeFrameEncoder(store, "tabs"),
        store,
        clock: clock(),
        mayReplay: true,
        captureResolved: async (intent) => {
          const css = `#${intent.fingerprint.stableId ?? ""}`;
          selectors[intent.id] = css;
          const box = await page
            .locator(css)
            .boundingBox()
            .catch(() => null);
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
const evidence = async (result: Result, page: Page): Promise<string> =>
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
    await runTabs(
      `${OPENER_URL}?timer`,
      "#stay",
      [
        { do: "waitForLoad" },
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
        expect(page.url(), said).toBe(`${OPENER_URL}?timer`);
      },
    );
  });
});
