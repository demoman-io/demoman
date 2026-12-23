import { madeFromOf } from "@demoman/compositor";
import type { SceneDocument } from "@demoman/scene-schema";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { PageAgent, ResolveReport } from "../../src/index.js";
import { REPLAY_TARGETS, runReplay } from "../../src/index.js";
import { wrapCdp } from "../helpers/cdp-playwright";
import { createNodeFrameEncoder } from "../helpers/frame-encoder-node";
import { createMemoryFrameStore } from "../helpers/frame-store";
import { SCENE_VIEWPORT, scene } from "../helpers/replay-scene";

/**
 * Found 2026-12-22 on Rallly's new-poll form: its floating "No times
 * selected" bar covered the day a step clicked. The click landed on the bar,
 * exactly where it was sent, so the click check called it delivered, and the
 * run went on with no day picked.
 */
let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

const BAR = `<div id="bar" style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#ddd">No times selected</div>`;
const button = (top: number) =>
  `<button id="day" style="position:absolute;left:300px;top:${top}px;width:80px;height:40px">10</button>`;
const tall = (body: string) =>
  `<!doctype html><meta charset=utf-8><body style="margin:0;height:3000px">${body}
<script>window.hits=[];addEventListener("click",(e)=>hits.push(e.target.id),true)</script>`;

/** Plays one click on `#day`, and says what the page saw. */
async function clickDay(html: string) {
  const page = await browser.newPage({ viewport: SCENE_VIEWPORT });
  const cdp = wrapCdp(await page.context().newCDPSession(page));
  await page.setContent(html);
  /** What is on top at `#day`'s centre; null when that is off screen. */
  const onTop = () =>
    page.evaluate(() => {
      const r = document.querySelector("#day")?.getBoundingClientRect();
      return r === undefined
        ? "no #day"
        : (document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
            ?.id ?? null);
    });
  const before = await onTop();
  const agent: PageAgent = {
    resolve: (anchors) =>
      Promise.all(
        anchors.map(async (a): Promise<ResolveReport> => {
          await page.evaluate(
            ({ key, id }) => {
              const w = window as unknown as Record<
                string,
                Record<string, unknown>
              >;
              w[key] = { ...w[key], [id]: document.querySelector(`#${id}`) };
            },
            { key: REPLAY_TARGETS, id: a.id },
          );
          return {
            anchorId: a.id,
            strategy: "stableId",
            resolved: true,
            failureReason: null,
          };
        }),
      ),
  };
  const base = scene({ anchorIds: ["day"] });
  const doc = {
    ...base,
    meta: {
      ...base.meta,
      capture: { ...base.meta.capture, originUrl: page.url() },
    },
  } as SceneDocument;
  const store = createMemoryFrameStore();
  const notes: string[] = [];
  const result = await runReplay(doc, {
    cdp,
    page: agent,
    encoder: createNodeFrameEncoder(store, doc.meta.id),
    store,
    clock: {
      now: () => Date.now(),
      sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    },
    mayReplay: true,
    madeFrom: madeFromOf(doc),
    onProgress: (p) => {
      if (p.note !== null) notes.push(p.note);
    },
  });
  const seen = await page.evaluate(() => ({
    hits: (window as unknown as { hits: string[] }).hits,
    scrolled: window.scrollY,
  }));
  await page.close();
  return { before, result, notes, ...seen };
}

// Red: aim the approach at "nearest" whatever covers the target.
it("scrolls a target in view out from under a floating bar, then clicks it", async () => {
  const r = await clickDay(tall(button(720) + BAR));
  expect(r.before).toBe("bar");
  expect(r.hits, JSON.stringify(r.notes)).toEqual(["day"]);
  expect(r.result.outcome).toBe("complete");
}, 30_000);

// The shortest scroll puts a target from below the fold at the bottom edge,
// under the bar. Red: ask what covers it only where it stands now.
it("scrolls a target from below the fold clear of the bar", async () => {
  const r = await clickDay(tall(button(1500) + BAR));
  expect(r.before).toBe(null);
  expect(r.hits, JSON.stringify(r.notes)).toEqual(["day"]);
  expect(r.result.outcome).toBe("complete");
}, 30_000);

// Red: drop the check before the press, and the backdrop is clicked.
it("stops before clicking a target that stays covered, and names what covers it", async () => {
  const r = await clickDay(
    tall(
      `${button(300)}<div id="backdrop" style="position:fixed;inset:0"><p>Accept cookies?</p></div>`,
    ),
  );
  expect(r.before).toBe("backdrop");
  expect(r.hits).toEqual([]);
  expect(r.result.reason).toBe("targetCovered");
  expect(r.notes.join("\n")).toContain('"Accept cookies?"');
}, 30_000);

// A card's link stretched over it takes the click on purpose, and moves with
// the card: no scroll clears it. Red: count a cover of any position.
it("clicks through a link stretched over the target, without scrolling", async () => {
  const r = await clickDay(
    tall(
      `${button(300)}<a id="link" href="#" style="position:absolute;left:250px;top:250px;width:300px;height:200px"></a>`,
    ),
  );
  expect(r.before).toBe("link");
  expect(r.hits).toEqual(["link"]);
  expect(r.result.outcome).toBe("complete");
  expect(r.scrolled).toBe(0);
}, 30_000);

// Red: ask only about the covering element, not whether it holds the target.
it("clicks a target inside the floating bar itself", async () => {
  const r = await clickDay(
    tall(
      `<div id="bar" style="position:fixed;left:0;right:0;bottom:0;height:120px"><button id="day"><b id="label">10</b></button></div>`,
    ),
  );
  expect(r.before).toBe("label");
  expect(r.hits).toEqual(["label"]);
  expect(r.result.outcome).toBe("complete");
  expect(r.scrolled).toBe(0);
}, 30_000);

// Red: answer "nothing covers it" for a page that could not say.
it("says so when the page cannot say what covers the target, and still clicks", async () => {
  const r = await clickDay(
    tall(
      `${button(300)}<div id="bar" style="position:fixed;inset:0"></div><script>window.getComputedStyle=()=>{throw new Error("not today")}</script>`,
    ),
  );
  expect(r.before).toBe("bar");
  expect(r.hits).toEqual(["bar"]);
  const said = r.result.degradations.filter(
    (d) => d.kind === "clickUnconfirmed",
  );
  expect(said.map((d) => d.note).join()).toMatch(
    /could not say what covers its target \(.*not today/,
  );
  expect(r.result.unconfirmedClicks).toHaveLength(1);
}, 30_000);

// Its own sticky header is part of the target: the click lands in it.
// Red: ask only whether what is on top holds the target, not whether the
// target holds it.
it("clicks a target whose own sticky child is on top at the spot", async () => {
  const r = await clickDay(
    tall(
      `<div id="day" style="position:absolute;left:300px;top:200px;width:200px;height:200px;overflow:auto"><div id="head" style="position:sticky;top:0;height:150px">Head</div><div style="height:900px"></div></div>`,
    ),
  );
  expect(r.before).toBe("head");
  expect(r.hits, JSON.stringify(r.notes)).toEqual(["head"]);
  expect(r.result.outcome).toBe("complete");
}, 30_000);

// A panel that scrolls by itself: where the shortest scroll leaves the target
// is not foretold, only seen. Red: do not ask again after the scroll.
it("centres a target its panel's shortest scroll leaves under a sticky bar", async () => {
  const r = await clickDay(
    tall(
      `<div style="position:fixed;inset:0"><div id="panel" style="position:absolute;left:200px;top:100px;width:400px;height:400px;overflow:auto"><div style="height:900px"></div><button id="day" style="display:block;margin-left:160px;width:80px;height:40px">10</button><div style="height:900px"></div><div id="bar" style="position:sticky;bottom:0;height:120px;background:#ddd">Save bar</div></div></div>`,
    ),
  );
  expect(r.before).not.toBe("day");
  expect(r.hits, JSON.stringify(r.notes)).toEqual(["day"]);
  expect(r.result.outcome).toBe("complete");
}, 30_000);

// A toast over the target goes by itself. Red: stop at the first answer.
it("waits for a cover that goes away", async () => {
  const r = await clickDay(
    tall(
      `${button(300)}<div id="toast" style="position:fixed;inset:0">Saved</div><script>setTimeout(()=>{window.goneAt=performance.now();document.querySelector("#toast").remove()},3000)</script>`,
    ),
  );
  expect(r.before).toBe("toast");
  expect(r.hits, JSON.stringify(r.notes)).toEqual(["day"]);
  expect(r.result.outcome).toBe("complete");
}, 30_000);
