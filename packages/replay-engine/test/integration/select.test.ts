import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { madeFromOf, SELECT_BEAT_MS } from "@demoman/compositor";
import type { SceneDocument } from "@demoman/scene-schema";
import { BRANDING_DEFAULTS, type DemoScript } from "@demoman/scene-schema";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { runAuthored, runReplay } from "../../src/index.js";
import {
  selectorPageAgent,
  withReplayBrowser,
} from "../helpers/cdp-playwright";
import { createNodeFrameEncoder } from "../helpers/frame-encoder-node";
import { createMemoryFrameStore } from "../helpers/frame-store";
import { scene } from "../helpers/replay-scene";

/**
 * The `select` step against real Chromium, asserting what the PAGE holds
 * afterwards. The fixture is the runner's, shared with the compare scripts
 * `native-select-*.json`: `#plan` there shows Continue only once the value is
 * really Team, and the selects after it are this file's refusals.
 */
const PAGE_URL = pathToFileURL(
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
    "native-select-app.html",
  ),
).href;

/** Targets that are not an element id: an option, found by its place. */
const CSS: Record<string, string> = {
  "plan-team": "#plan option:nth-child(2)",
  "colour-green": "#colour option:nth-child(2)",
  shadowed: "#shadow-host >>> #shadowed",
};

const clock = () => ({
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
});

type Result = Awaited<ReturnType<typeof runAuthored>>;
type Step = DemoScript["steps"][number];

/** The fixture's event log; none on a page the run left it for. */
const logOf = async (page: Page): Promise<string[]> =>
  (await page.locator("#log").count()) === 0
    ? ["(left the page)"]
    : ((await page.locator("#log").textContent()) ?? "")
        .split("\n")
        .filter((l) => l !== "");

const valueIn = (page: Page, id: string): Promise<string> =>
  page.locator(`#${id}`).inputValue();

const shadowValue = (page: Page): Promise<string | null> =>
  page.evaluate(
    () =>
      (
        document
          .getElementById("shadow-host")
          ?.shadowRoot?.getElementById("shadowed") as HTMLSelectElement | null
      )?.value ?? null,
  );

async function runSelect(
  steps: Step[],
  then: (
    result: Result,
    page: Page,
    said: () => Promise<string>,
    /** The walk's failure note: the stop's own words. */
    note: () => string | null,
  ) => Promise<void>,
  /** A premise only this case needs, asserted before the run. */
  premise?: (page: Page) => Promise<void>,
): Promise<void> {
  await withReplayBrowser(
    async ({ cdp, page }) => {
      // The premise every case shares: Free picked everywhere, Continue
      // hidden, nothing logged.
      for (const id of ["plan", "rerender", "refuses"])
        expect(await valueIn(page, id), id).toBe("Free");
      expect(await page.locator("#continue").isVisible()).toBe(false);
      expect(await logOf(page)).toEqual([]);
      await premise?.(page);
      // The walk answers dialogs; without a listener Playwright dismisses
      // them first (`dialogs.test.ts`).
      page.on("dialog", () => undefined);
      const selectors: Record<string, string> = {};
      const store = createMemoryFrameStore();
      let n = 0;
      let failedNote: string | null = null;
      const result = await runAuthored(
        {
          scriptVersion: 11,
          name: "select",
          target: PAGE_URL,
          steps,
        },
        {
          cdp,
          page: selectorPageAgent(page, selectors),
          encoder: createNodeFrameEncoder(store, "select"),
          store,
          clock: clock(),
          mayReplay: true,
          onProgress: (p) => {
            if (p.state === "failed") failedNote = p.note;
          },
          captureResolved: async (intent) => {
            const id = intent.fingerprint.stableId ?? "";
            const css = CSS[id] ?? `#${id}`;
            selectors[intent.id] = css;
            // Playwright's css crosses open shadow roots by itself.
            const found = page.locator(css.replace(" >>> ", " "));
            // An option of a closed select has no box, and is still there.
            if ((await found.count()) === 0)
              return {
                anchor: null,
                failureReason: "unresolved",
                intentResolution: null,
                pageUrl: PAGE_URL,
              };
            const box = await found.boundingBox();
            return {
              anchor: {
                id: intent.id,
                fingerprint: { ...intent.fingerprint, boundingRect: box },
                resolution: {
                  url: PAGE_URL,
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
              pageUrl: PAGE_URL,
            };
          },
          newId: (prefix) => `${prefix}-${++n}`,
          sceneId: "select",
          createdAt: "2026-12-03T00:00:00.000Z",
          viewport: { width: 1024, height: 640 },
          startingBranding: BRANDING_DEFAULTS,
          cameraFor: () => ({ camera: [], zoomsSkipped: [] }),
        },
      );
      await then(
        result,
        page,
        async () =>
          JSON.stringify({
            reason: result.reason,
            note: failedNote,
            log: await logOf(page),
            url: page.url(),
            plan: await page
              .locator("#plan")
              .inputValue({ timeout: 500 })
              .catch(() => "(no #plan)"),
          }),
        () => failedNote,
      );
    },
    { url: PAGE_URL, readySelector: "#plan" },
  );
}

const on = (stableId: string) => ({ stableId });
const pick = (id: string, option: string): Step => ({
  do: "select",
  on: on(id),
  option,
});

describe("the select step, against a real page", () => {
  it("picks Team: the value is Team, Continue shows, one change, and the take records the pick", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("plan", "Team")],
      async (result, page, said) => {
        expect(result.reason, await said()).toBeNull();
        expect(await valueIn(page, "plan"), await said()).toBe("Team");
        expect(await page.locator("#continue").isVisible(), await said()).toBe(
          true,
        );
        const log = await logOf(page);
        expect(
          log.filter((l) => l.startsWith("change")),
          await said(),
        ).toEqual(["change plan Team"]);
        // `input` before `change`, as a person's pick fires them.
        expect(log, await said()).toEqual([
          "input plan Team",
          "change plan Team",
        ]);
        const action = result.document?.actions.at(-1);
        expect(action, await said()).toMatchObject({
          kind: "select",
          option: "Team",
          options: ["Free", "Team", "Enterprise"],
          picked: 1,
          beatMs: SELECT_BEAT_MS,
        });
        // The select's box, which the card is drawn under.
        expect(action?.rect?.width, await said()).toBeGreaterThan(0);
      },
    );
  });

  // Recorded as matched, so the card finds its row: `option` equals an
  // entry of `options`, though the script spaced the label differently.
  it("records the label as matched, whatever its spacing in the script", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("plan", "  Team ")],
      async (result, page, said) => {
        expect(result.reason, await said()).toBeNull();
        expect(await valueIn(page, "plan"), await said()).toBe("Team");
        const action = result.document?.actions.at(-1);
        expect(action?.kind === "select" && action.option, await said()).toBe(
          "Team",
        );
        expect(
          action?.kind === "select" && action.options.includes(action.option),
          await said(),
        ).toBe(true);
      },
    );
  });

  // A disabled option with the same label is no rival: only one can be
  // picked, so this is not optionAmbiguous.
  it("picks the one enabled option of two with the same label", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("tier", "Max")],
      async (result, page, said) => {
        // Premise: two options say Max, and the first is disabled.
        expect(
          await page
            .locator("#tier option")
            .evaluateAll((os: HTMLOptionElement[]) =>
              os.filter((o) => o.label === "Max").map((o) => o.disabled),
            ),
        ).toEqual([true, false]);
        expect(result.reason, await said()).toBeNull();
        expect(await valueIn(page, "tier"), await said()).toBe("max");
        // The card's row is the enabled one, not the first that says Max.
        const action = result.document?.actions.at(-1);
        expect(action?.kind === "select" && action.picked, await said()).toBe(
          5,
        );
      },
    );
  });

  it("picks from a select inside an open shadow root", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("shadowed", "Team")],
      async (result, page, said) => {
        expect(result.reason, await said()).toBeNull();
        expect(await shadowValue(page), await said()).toBe("Team");
        expect(
          (await logOf(page)).filter((l) => l.startsWith("change")),
          await said(),
        ).toEqual(["change shadowed Team"]);
      },
      // Premise: the shadow select starts on Free.
      async (page) => expect(await shadowValue(page)).toBe("Free"),
    );
  });

  it("keeps Team on a select the page rebuilds on change", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("rerender", "Team")],
      async (result, page, said) => {
        expect(result.reason, await said()).toBeNull();
        // Premise: the page did rebuild it — one change, from the old node.
        expect(await logOf(page), await said()).toContain(
          "change rerender Team",
        );
        expect(await valueIn(page, "rerender"), await said()).toBe("Team");
      },
    );
  });

  // The read-back is of the select found afresh: the node the pick was made
  // on still shows Team, detached, and only the live one shows Free.
  it("stops selectNotChanged when the page puts the old value back", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("refuses", "Team")],
      async (result, page, said) => {
        // Premise: the pick did reach the page, which then refused it.
        expect(await logOf(page), await said()).toContain(
          "change refuses Team",
        );
        expect(result.reason, await said()).toBe("selectNotChanged");
        expect(result.outcome, await said()).not.toBe("complete");
        expect(await valueIn(page, "refuses"), await said()).toBe("Free");
      },
    );
  });

  // Chrome fires neither event when a person re-picks the row already
  // picked; nor does the step, and the read-back still confirms it.
  it("re-picking the option already picked fires nothing, and counts", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("plan", "Free")],
      async (result, page, said) => {
        expect(result.reason, await said()).toBeNull();
        expect(await valueIn(page, "plan"), await said()).toBe("Free");
        expect(await logOf(page), await said()).toEqual([]);
      },
    );
  });

  it("keeps the dialog its change handler opened on the select, and the step", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("alerting", "Team")],
      async (result, page, said) => {
        expect(result.reason, await said()).toBeNull();
        // Premise: the pick reached the page, whose handler alerts.
        expect(await logOf(page), await said()).toContain(
          "change alerting Team",
        );
        expect(await valueIn(page, "alerting"), await said()).toBe("Team");
        const action = result.document?.actions.at(-1);
        expect(action?.kind, await said()).toBe("select");
        const want = [
          expect.objectContaining({
            kind: "alert",
            message: "Plan: Team",
            answer: "accept",
          }),
        ];
        expect(
          action?.kind === "select" && action.dialogs,
          await said(),
        ).toEqual(want);
        expect(result.steps.at(-1)?.dialogs, await said()).toEqual(want);
      },
    );
  });

  // Not found again after the change: the node picked still shows the
  // option, so the pick counts, and the step says it was not read back.
  for (const [id, words] of [
    ["hides", /#hides shows "Team" but was not found again/],
    ["removes", /#removes was taken out of the page.*"Team"/],
  ] as const) {
    it(`counts a pick whose select the change ${id === "hides" ? "hid" : "took out"}, and says so`, async () => {
      await runSelect(
        [{ do: "waitForLoad" }, pick(id, "Team")],
        async (result, page, said) => {
          // Premise: the change reached the page, which then hid or removed
          // the select.
          expect(await logOf(page), await said()).toContain(
            `change ${id} Team`,
          );
          expect(await page.locator(`#${id}`).isVisible(), await said()).toBe(
            false,
          );
          expect(result.reason, await said()).toBeNull();
          expect(result.outcome, await said()).toBe("complete");
          expect(
            result.steps.at(-1)?.pickRead?.unconfirmed,
            await said(),
          ).toMatch(words);
        },
      );
    });
  }

  it("counts the pick of a jump menu whose change leaves the page", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, pick("jump", "Report"), { do: "waitForLoad" }],
      async (result, page, said) => {
        // Premise: the change navigated, to a page with no #jump.
        await page.waitForURL(/new-tab-report\.html\?jumped$/);
        expect(await page.locator("#jump").count(), await said()).toBe(0);
        expect(result.reason, await said()).toBeNull();
        expect(result.outcome, await said()).toBe("complete");
        expect(
          result.document?.actions.some(
            (a) => a.kind === "select" && a.option === "Report",
          ),
          await said(),
        ).toBe(true);
      },
    );
  });

  const refusals: Array<[string, Step, RegExp]> = [
    ["optionMissing", pick("plan", "Gold"), /#plan.*"Gold".*"Free"/],
    ["selectDisabled", pick("locked", "Team"), /#locked.*disabled.*"Team"/],
    ["selectDisabled", pick("fenced", "Team"), /#fenced.*disabled.*"Team"/],
    ["optionDisabled", pick("tier", "Legacy"), /"Legacy".*#tier/],
    [
      "optionAmbiguous",
      pick("tier", "Pro"),
      /#tier.*"Pro".*"pro-monthly" and "pro-yearly"/,
    ],
    ["selectMultiple", pick("addons", "Support"), /#addons.*"Support"/],
  ];
  for (const [reason, step, note] of refusals) {
    it(`stops ${reason} on #${(step as { on: { stableId: string } }).on.stableId}, naming the label and the select, and changes nothing`, async () => {
      const id = (step as { on: { stableId: string } }).on.stableId;
      await runSelect(
        [{ do: "waitForLoad" }, step],
        async (result, page, said, noted) => {
          const held = await page
            .locator(`#${id}`)
            .evaluate((s: HTMLSelectElement) =>
              Array.from(s.selectedOptions, (o) => o.value).join(","),
            );
          expect(result.reason, await said()).toBe(reason);
          expect(noted(), await said()).toMatch(note);
          expect(await logOf(page), await said()).toEqual([]);
          // Nothing picked where nothing was: the default, or none for the
          // multi-select.
          expect(held, await said()).toBe(
            id === "addons" ? "" : id === "tier" ? "basic" : "Free",
          );
        },
      );
    });
  }

  it("stops useSelect on a click on the closed select, and on a click on its option", async () => {
    for (const target of ["plan", "plan-team", "shadowed"]) {
      await runSelect(
        [{ do: "waitForLoad" }, { do: "click", on: on(target) }],
        async (result, page, said) => {
          expect(result.reason, `${target} ${await said()}`).toBe("useSelect");
          expect(await valueIn(page, "plan"), await said()).toBe("Free");
          expect(await shadowValue(page), await said()).toBe("Free");
          expect(await logOf(page), await said()).toEqual([]);
        },
      );
    }
  });

  it("leaves a click on a listbox's option alone: it has a box, and picks", async () => {
    await runSelect(
      [{ do: "waitForLoad" }, { do: "click", on: on("colour-green") }],
      async (result, page, said) => {
        expect(result.reason, await said()).toBeNull();
        expect(await valueIn(page, "colour"), await said()).toBe("Green");
      },
    );
  });
});

describe("a re-recorded take's select", () => {
  // A take whose list was read before the page changed: the re-record
  // reads it afresh, as an authored run would.
  it("keeps the labels and the picked row the page lists now", async () => {
    const base = scene({ anchorIds: ["plan"] });
    const [click] = base.actions;
    if (click === undefined) throw new Error("premise: the take has an action");
    const take = {
      ...base,
      meta: {
        ...base.meta,
        capture: { ...base.meta.capture, originUrl: PAGE_URL },
      },
      actions: [
        {
          id: click.id,
          anchorId: click.anchorId,
          timestamp: click.timestamp,
          marker: "select:plan",
          kind: "select",
          option: "Team",
          options: ["Stale", "Team"],
          picked: 0,
          beatMs: SELECT_BEAT_MS,
        },
      ],
    } as SceneDocument;
    // Premise: the saved take starts with a stale list and a stale row,
    // both of which the page must change.
    expect(take.actions[0], "premise: stale take").toMatchObject({
      options: ["Stale", "Team"],
      picked: 0,
    });
    await withReplayBrowser(
      async ({ cdp, page }) => {
        const store = createMemoryFrameStore();
        const result = await runReplay(take, {
          cdp,
          page: selectorPageAgent(page, {}),
          encoder: createNodeFrameEncoder(store, take.meta.id),
          store,
          clock: clock(),
          mayReplay: true,
          madeFrom: madeFromOf(take),
        });
        const said = JSON.stringify({
          reason: result.reason,
          action: take.actions[0],
        });
        expect(result.reason, said).toBeNull();
        // Premise: the pick happened on the page.
        expect(await valueIn(page, "plan"), said).toBe("Team");
        expect(take.actions[0], said).toMatchObject({
          options: ["Free", "Team", "Enterprise"],
          picked: 1,
        });
      },
      { url: PAGE_URL, readySelector: "#plan" },
    );
  });
});
