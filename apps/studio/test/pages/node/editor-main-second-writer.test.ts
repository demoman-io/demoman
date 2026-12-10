import type { SceneDocument } from "@demoman/scene-schema";
import type { VideoSummary } from "@demoman/studio-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proceduralBundle } from "../../../../../packages/replay-engine/test/helpers/bundles";
import { readonlyScene } from "../../../../../packages/replay-engine/test/helpers/scenes";
import { writerWords } from "../../../pages/src/editor/writer-words";
import type { FolderListing } from "../../../pages/src/platform/types";
import { editorDom } from "../helpers/editor-dom";
import {
  createMemoryPlatform,
  type MemoryPlatform,
} from "../helpers/memory-platform";
import { captureNavigations, type Navigations } from "../helpers/navigation";

const state = vi.hoisted(() => ({
  memory: null as MemoryPlatform | null,
  /** Calls of the hover check, the motion-hint check's last step. */
  hoverChecks: 0,
  /** The motion each bundle's detection finds; none for one not named. */
  motionOf: new Map<object, { startMs: number; endMs: number }[]>(),
  /** The hints every camera decision an edit made was handed. */
  decidedWith: [] as unknown[],
}));
// The real module's other exports (`StudioError` among them) stay; only the
// platform the page builds is the memory one.
vi.mock("#platform", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createPlatform: () => state.memory,
}));

vi.mock("@demoman/compositor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@demoman/compositor")>();
  return {
    ...actual,
    detectKeyframeMotion: async (bundle: object) =>
      state.motionOf.get(bundle) ?? [],
    decideCamera: (...args: Parameters<typeof actual.decideCamera>) => {
      state.decidedWith.push(args[3]);
      return actual.decideCamera(...args);
    },
    hoverVerdicts: async () => {
      state.hoverChecks += 1;
      return [];
    },
  };
});

class FakeOffscreenCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext(): Record<string, never> {
    return {};
  }
}

/**
 * Another writer changes the take this editor has open (spec 2026-11-28
 * second writer, §4), against the real `entrypoints/editor/main.ts` and the
 * memory platform, whose `writeAsOther` stores a new revision and rings the
 * folder's change listeners as the studio's watch does.
 *
 * Production changes that redden it, each made and watched go red:
 * - call `session.reload()` straight from the folder event, with no pointer
 *   hold: "a held pointer holds the reload" sees the new size mid-gesture;
 * - drop the `activeElement` check where `render` sets `#name`: "the name
 *   field keeps its typing" reads the scene's name back;
 * - drop `#name`'s `blur` listener: "the name field takes the scene's name
 *   when focus leaves" keeps the stale name;
 * - arm the hold on any button: "a right-click holds nothing" waits for a
 *   release macOS's context menu never sends.
 */

const SCENE = readonlyScene();
const ID = SCENE.meta.id;

/** The take with another pointer size, as another writer saves it. */
const withScale = (scale: number): SceneDocument => ({
  ...SCENE,
  cursor: { ...SCENE.cursor, scale },
});

/** The two lines jsdom's missing 2D context prints when the Cursor panel
 *  paints its style previews (as editor-main-cursor.test.ts filters). */
const EXPECTED_STDERR = [
  /^Not implemented: HTMLCanvasElement's getContext\(\)/,
  /^the cursor panel could not paint its ".*" preview: no 2D context$/,
];

async function openCursorPanel(): Promise<void> {
  const entry = await vi.waitFor(() => {
    const node = document.querySelector<HTMLButtonElement>(
      '#rail [data-rail="cursor"]',
    );
    if (!node) throw new Error("rail not rendered yet");
    return node;
  });
  entry.click();
  await vi.waitFor(() => {
    if (!document.querySelector("[data-panel-cursor] [data-cursor-scale]")) {
      throw new Error("cursor panel not rendered yet");
    }
  });
}

/** The pointer size the Cursor panel shows. */
const shownScale = (): string | undefined =>
  document.querySelector<HTMLInputElement>("[data-cursor-scale]")?.value;

const notice = (): HTMLElement | null =>
  document.querySelector("#stage [data-update-notice]");

/** How many times the page has read the folder listing: the same event
 *  that asks for a reload asks for one of these, so a count that moved says
 *  the event was heard. */
const listingReads = (memory: MemoryPlatform): number =>
  memory.calls.filter((c) => c.member === "folder" && c.method === "read")
    .length;
const sceneReads = (memory: MemoryPlatform): number =>
  memory.calls.filter((c) => c.member === "scenes" && c.method === "get")
    .length;

/**
 * The boot's motion-hint check has ended and rendered. That render rebuilds
 * the inspector, and it lands a few microtasks after the panel can first be
 * opened (the hints are awaited by an edit that decides the camera), so a
 * field found before it is not the field on screen after. The hold is for
 * a focused field; these tests focus one once that render is past.
 */
const hintsChecked = async (): Promise<void> => {
  await vi.waitFor(() => {
    if (state.hoverChecks === 0) throw new Error("hint check not run yet");
  });
  // Its result and render follow in microtasks, all run before this task.
  await new Promise((r) => setTimeout(r, 0));
};

/** Lets every promise the memory platform answers with settle. */
const drain = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("editor main — a change made elsewhere", () => {
  let memory: MemoryPlatform;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    state.hoverChecks = 0;
    state.motionOf.clear();
    state.decidedWith = [];
    vi.resetModules();
    editorDom();
    history.replaceState({}, "", `/editor.html?scene=${ID}`);
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    const original = console.error.bind(console);
    consoleError = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => {
        const first = args[0];
        if (
          typeof first === "string" &&
          EXPECTED_STDERR.some((line) => line.test(first))
        ) {
          return;
        }
        original(...args);
      });
    memory = createMemoryPlatform({
      scenes: [SCENE],
      bundles: { [ID]: proceduralBundle({ motionSpans: [] }) },
    });
    state.memory = memory;
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("reloads the take and says who changed it", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await openCursorPanel();
    // Premise: the fixture's size is not the one the other writer saves.
    expect(Number(shownScale())).not.toBe(1.6);
    // The positive control: no change elsewhere, no notice and no
    // unwatched card.
    expect(notice()).toBeNull();
    expect(document.querySelector("[data-unwatched]")).toBeNull();
    // The live region is there from boot, empty: one made with its first
    // words is not announced.
    const said = document.querySelector("#stage #update-notice-said");
    expect(said?.getAttribute("role")).toBe("status");
    expect(said?.textContent).toBe("");

    memory.writeAsOther(withScale(1.6), { page: "library" });

    await vi.waitFor(() => {
      if (shownScale() !== "1.6") throw new Error("not reloaded yet");
    });
    expect(notice()?.textContent).toContain("Updated by the Flows page.");
    // Said in the region that was there before them; the pill is no second
    // live region.
    expect(document.querySelector("#update-notice-said")).toBe(said);
    expect(said?.textContent).toBe("Updated by the Flows page.");
    expect(notice()?.hasAttribute("role")).toBe(false);
    // New words keep the same pill (its live region, and any focus on its
    // dismiss), with only the line replaced.
    const pill = notice();
    memory.writeAsOther(withScale(1.2), { page: "editor", window: "other" });
    await vi.waitFor(() => {
      if (shownScale() !== "1.2") throw new Error("second change not shown");
    });
    expect(notice()).toBe(pill);
    expect(notice()?.textContent).toBe("Updated by another editor window.");
    expect(said?.textContent).toBe("Updated by another editor window.");
    // Its dismiss clears it, and the region with it.
    notice()
      ?.querySelector<HTMLButtonElement>("[data-update-notice-dismiss]")
      ?.click();
    expect(notice()).toBeNull();
    expect(said?.textContent).toBe("");
  }, 20_000);

  // A save refused because the take moved adopts the newer take's frames
  // with no render between, and re-runs the edit on them. Red if the
  // re-run reads the hints detected on the frames held before.
  it("decides a rebased edit with the motion of the frames it adopted", async () => {
    const before = proceduralBundle({ motionSpans: [] });
    const after = { ...proceduralBundle({ motionSpans: [] }), madeFrom: [] };
    state.motionOf.set(before, [{ startMs: 100, endMs: 200 }]);
    state.motionOf.set(after, [{ startMs: 300, endMs: 400 }]);
    memory = createMemoryPlatform({
      scenes: [SCENE],
      bundles: { [ID]: before },
    });
    state.memory = memory;
    // The page hears no change elsewhere, so its next save is the first to
    // learn of one.
    memory.answer("folder.onChange", () => () => {});
    await import("../../../pages/entrypoints/editor/main");
    await vi.waitFor(() => {
      if (!document.querySelector('[data-tick="act-2"]')) {
        throw new Error("timeline not rendered yet");
      }
    });
    await hintsChecked();
    (document.querySelector('[data-tick="act-2"]') as HTMLElement).click();
    const zoomOn = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        '[data-zoom-on-step="act-2"]',
      );
      if (node === null) throw new Error("no Zoom on this step");
      return node;
    });

    memory.writeAsOther(withScale(1.6), { page: "editor", window: "other" });
    memory.serveBundle(after);
    // Premise: the newer frames are other frames, read as another object.
    expect(JSON.stringify(after)).not.toBe(JSON.stringify(before));
    zoomOn.click();
    const put = await vi.waitFor(() => {
      const last = memory.putCalls().at(-1);
      if (last === undefined || last.scene.camera.length === 0)
        throw new Error("no zoom saved yet");
      return last;
    });
    expect(put.scene.cursor.scale, "rebased on the other writer's").toBe(1.6);
    // The first try decided on the frames it held, the re-run on the
    // frames it adopted.
    expect(state.decidedWith).toEqual([
      [{ startMs: 100, endMs: 200 }],
      [{ startMs: 300, endMs: 400 }],
    ]);
  }, 20_000);

  it("a held pointer holds the reload until it is released", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await openCursorPanel();
    const before = shownScale();

    document
      .getElementById("timeline")
      ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    const listed = listingReads(memory);
    const read = sceneReads(memory);
    memory.writeAsOther(withScale(1.6), { page: "library" });
    // Premise: the event was heard (it re-reads the listing too).
    await vi.waitFor(() => {
      if (listingReads(memory) === listed) throw new Error("event not heard");
    });
    await drain();
    expect(sceneReads(memory), "read the take mid-gesture").toBe(read);
    expect(shownScale()).toBe(before);
    expect(notice()).toBeNull();

    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await vi.waitFor(() => {
      if (shownScale() !== "1.6") throw new Error("not reloaded on release");
    });
    expect(notice()?.textContent).toContain("Updated by the Flows page.");
  }, 20_000);

  // Red if only a release lets the hold go: the release of a press the
  // author switched away from lands in another window, and the change
  // elsewhere would wait for the next press.
  it.each([
    [
      "the window loses the focus",
      () => window.dispatchEvent(new Event("blur")),
    ],
    [
      "the page is hidden",
      () => {
        Object.defineProperty(document, "visibilityState", {
          value: "hidden",
          configurable: true,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      },
    ],
  ])(
    "a held reload runs when %s mid-press",
    async (_, away) => {
      await import("../../../pages/entrypoints/editor/main");
      await openCursorPanel();
      const before = shownScale();
      document
        .getElementById("timeline")
        ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const listed = listingReads(memory);
      memory.writeAsOther(withScale(1.6), { page: "library" });
      await vi.waitFor(() => {
        if (listingReads(memory) === listed) throw new Error("event not heard");
      });
      await drain();
      // Premise: the press holds it.
      expect(shownScale()).toBe(before);

      try {
        away();
        await vi.waitFor(() => {
          if (shownScale() !== "1.6") throw new Error("still held");
        });
      } finally {
        // jsdom's own value back, for the tests after this one.
        Reflect.deleteProperty(document, "visibilityState");
      }
    },
    20_000,
  );

  it("a right-click holds nothing: its release may never come", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await openCursorPanel();
    document
      .getElementById("timeline")
      ?.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 2 }),
      );
    memory.writeAsOther(withScale(1.6), { page: "library" });
    // No `pointerup`: macOS's context menu takes it.
    await vi.waitFor(() => {
      if (shownScale() !== "1.6") throw new Error("held by a right-click");
    });
  }, 20_000);

  it("the name field takes the scene's name when focus leaves", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await openCursorPanel();
    const name = document.getElementById("name") as HTMLInputElement;
    name.focus();
    const renamed = withScale(1.6);
    renamed.meta = { ...renamed.meta, name: "Renamed elsewhere" };
    memory.writeAsOther(renamed, { page: "library" });
    await vi.waitFor(() => {
      if (shownScale() !== "1.6") throw new Error("not reloaded yet");
    });
    // Premise: focused, the field was left alone.
    expect(name.value).not.toBe("Renamed elsewhere");

    name.blur();
    await vi.waitFor(() => {
      if (name.value !== "Renamed elsewhere") {
        throw new Error(`the field still reads "${name.value}"`);
      }
    });
  }, 20_000);

  it("the name field keeps its typing", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await openCursorPanel();
    const name = document.getElementById("name") as HTMLInputElement;
    name.focus();
    // Premise: the field holds the focus `render` checks for.
    expect(document.activeElement).toBe(name);
    name.value = "Half typed";

    memory.writeAsOther(withScale(1.6), { page: "editor", window: "other" });
    await vi.waitFor(() => {
      if (shownScale() !== "1.6") throw new Error("not reloaded yet");
    });
    expect(notice()?.textContent).toContain(
      "Updated by another editor window.",
    );
    expect(name.value).toBe("Half typed");
  }, 20_000);

  it("a field in the inspector keeps its typing, and commits it on top", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await vi.waitFor(() => {
      if (!document.querySelector('[data-tick="act-1"]')) {
        throw new Error("timeline not rendered yet");
      }
    });
    await hintsChecked();
    (document.querySelector('[data-tick="act-1"]') as HTMLElement).click();
    const field = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>(
        'input[data-gap="act-1"]',
      );
      if (node === null) throw new Error("no pause field");
      return node;
    });
    field.focus();
    // Premise: the field holds the focus `render` checks for.
    expect(document.activeElement).toBe(field);
    field.value = "900";

    memory.writeAsOther(withScale(1.6), { page: "editor", window: "other" });
    // The reload rendered: its notice is up.
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    expect(field.isConnected, "the field was rebuilt under the typing").toBe(
      true,
    );
    expect(field.value).toBe("900");

    // Its commit, then the focus leaving, as a browser sends them.
    field.dispatchEvent(new Event("change"));
    field.blur();
    const put = await vi.waitFor(() => {
      const last = memory.putCalls().at(-1);
      if (last === undefined) throw new Error("no save yet");
      return last;
    });
    expect(put.scene.edits.gaps[0]).toMatchObject({
      afterActionId: "act-1",
      durationMs: 900,
    });
    expect(put.scene.cursor.scale, "on top of the other writer's").toBe(1.6);
    // And the rebuild it held lands once the focus has left.
    await vi.waitFor(() => {
      if (document.querySelector('input[data-gap="act-1"]') === field)
        throw new Error("the inspector was not rebuilt after the blur");
    });
  }, 20_000);

  /** Boots on act-1's step panel, the pause field focused with `typed`
   *  in it and not committed. */
  const typingAPause = async (typed: string): Promise<HTMLInputElement> => {
    await import("../../../pages/entrypoints/editor/main");
    await vi.waitFor(() => {
      if (!document.querySelector('[data-tick="act-1"]')) {
        throw new Error("timeline not rendered yet");
      }
    });
    await hintsChecked();
    (document.querySelector('[data-tick="act-1"]') as HTMLElement).click();
    const field = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>(
        'input[data-gap="act-1"]',
      );
      if (node === null) throw new Error("no pause field");
      return node;
    });
    field.focus();
    field.value = typed;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    // Premise: the field holds the focus `render` checks for.
    expect(document.activeElement).toBe(field);
    return field;
  };

  const solid: SceneDocument = {
    ...SCENE,
    branding: {
      ...SCENE.branding,
      background: { kind: "solid", color: "#1b2a4a" },
    },
  };
  /** Boots on a solid background's panel, its colour box focused with
   *  `typed` in it and not committed. */
  const typingAColour = async (typed: string): Promise<HTMLInputElement> => {
    memory = createMemoryPlatform({
      scenes: [solid],
      bundles: { [ID]: proceduralBundle({ motionSpans: [] }) },
    });
    state.memory = memory;
    await import("../../../pages/entrypoints/editor/main");
    const rail = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        '#rail [data-rail="background"]',
      );
      if (node === null) throw new Error("rail not rendered yet");
      return node;
    });
    await hintsChecked();
    rail.click();
    const box = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>(
        "#inspector [data-colour-text]",
      );
      if (node === null) throw new Error("no colour box");
      return node;
    });
    box.focus();
    expect(document.activeElement).toBe(box);
    box.value = typed;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    return box;
  };

  // A refusal line stands until an edit of the author's lands. Red if that
  // is read off the scene: a reload queued before an edit that writes
  // nothing changes the scene, and the line went with no edit landed.
  it("an edit that writes nothing behind a reload keeps the refusal line", async () => {
    memory = createMemoryPlatform({
      scenes: [solid],
      bundles: { [ID]: proceduralBundle({ motionSpans: [] }) },
    });
    state.memory = memory;
    const pause = await typingAPause("-500");
    pause.dispatchEvent(new Event("change", { bubbles: true }));
    const refused = (): string =>
      document.querySelector("[data-refusal]")?.textContent ?? "";
    // Premise: the pause was refused, with a line that says so.
    expect(refused()).toMatch(/shorter than nothing/i);
    pause.blur();
    document
      .querySelector<HTMLButtonElement>('#rail [data-rail="background"]')
      ?.click();
    const box = await vi.waitFor(() => {
      const node = document.querySelector<HTMLInputElement>(
        "#inspector [data-colour-text]",
      );
      if (node === null) throw new Error("no colour box");
      return node;
    });
    const puts = memory.putCalls().length;

    // The colour it already is, committed just behind the reload's read.
    box.value = "#1b2a4a";
    memory.writeAsOther(
      { ...solid, cursor: { ...solid.cursor, scale: 1.6 } },
      { page: "editor", window: "other" },
    );
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    await drain();
    // Premise: nothing was written.
    expect(memory.putCalls()).toHaveLength(puts);
    expect(refused()).toMatch(/shorter than nothing/i);

    // The control: an edit that lands retires it.
    const again = document.querySelector<HTMLInputElement>(
      "#inspector [data-colour-text]",
    );
    if (again === null) throw new Error("no colour box");
    again.value = "#123456";
    again.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      if (memory.putCalls().length === puts) throw new Error("not saved yet");
    });
    await vi.waitFor(() => {
      if (refused() !== "") throw new Error(`still says ${refused()}`);
    });
  }, 20_000);

  it("a commit that writes nothing still pays the render its field held", async () => {
    // The colour it already is: `setBranding` writes nothing.
    const box = await typingAColour("#1b2a4a");
    memory.writeAsOther(
      { ...solid, cursor: { ...solid.cursor, scale: 1.6 } },
      { page: "editor", window: "other" },
    );
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    expect(box.isConnected).toBe(true);
    const puts = memory.putCalls().length;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      if (document.querySelector("#inspector [data-colour-text]") === box)
        throw new Error("the panel is stale");
    });
    // Premise: nothing was written, so no save's render paid it.
    expect(memory.putCalls()).toHaveLength(puts);
  }, 20_000);

  it("a colour box that refused its text keeps it and the reason", async () => {
    const box = await typingAColour("#zz");
    box.dispatchEvent(new Event("change", { bubbles: true }));
    // Premise: the box refused it, and says why.
    expect(box.getAttribute("aria-invalid")).toBe("true");
    const why = document.querySelector("#inspector [data-colour-error]");
    expect(why?.textContent).not.toBe("");
    memory.writeAsOther(
      { ...solid, cursor: { ...solid.cursor, scale: 1.6 } },
      { page: "editor", window: "other" },
    );
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    expect(box.isConnected, "the refused text was rebuilt away").toBe(true);
    expect(box.value).toBe("#zz");
  }, 20_000);

  it("a Background colour box keeps its typing, and commits it on top", async () => {
    const box = await typingAColour("#12");

    memory.writeAsOther(
      { ...solid, cursor: { ...solid.cursor, scale: 1.6 } },
      { page: "editor", window: "other" },
    );
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    expect(box.isConnected, "the colour box was rebuilt under the typing").toBe(
      true,
    );
    expect(box.value).toBe("#12");

    box.value = "#123456";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new Event("change", { bubbles: true }));
    box.blur();
    const put = await vi.waitFor(() => {
      const last = memory.putCalls().at(-1);
      if (last === undefined) throw new Error("no save yet");
      return last;
    });
    expect(put.scene.branding.background).toEqual({
      kind: "solid",
      color: "#123456",
    });
    expect(put.scene.cursor.scale, "on top of the other writer's").toBe(1.6);
  }, 20_000);

  it("a press elsewhere after typing keeps its target until the release", async () => {
    const field = await typingAPause("900");
    memory.writeAsOther(withScale(1.6), { page: "editor", window: "other" });
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    const button = document.querySelector<HTMLButtonElement>(
      "#inspector [data-step-panel] button",
    );
    // Premise: there is a control beside the field to press.
    expect(button).not.toBeNull();
    // A press on it: down, the field blurs, and the owed render waits.
    button?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    field.blur();
    await drain();
    expect(button?.isConnected, "rebuilt under the press").toBe(true);
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await vi.waitFor(() => {
      if (button?.isConnected) throw new Error("not rebuilt on release");
    });
  }, 20_000);

  // Opening Keyboard shortcuts hands its search the focus on that draw
  // only. A draw that held the inspector for a typed field spends it too:
  // red if a later draw (the commit's) takes the focus to the search.
  it("a draw held for a typed field spends the shortcuts search's focus", async () => {
    const field = await typingAPause("900");
    // The header's ? button; a click in jsdom leaves the focus where it is.
    document.querySelector<HTMLButtonElement>("#shortcuts-open")?.click();
    // Premise: that draw held the inspector, the field still in it.
    expect(
      document.querySelector("#inspector [data-panel-shortcuts]"),
    ).toBeNull();
    expect(document.activeElement).toBe(field);

    field.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      if (memory.putCalls().at(-1)?.scene.edits.gaps[0]?.durationMs !== 900)
        throw new Error("not saved yet");
    });
    await vi.waitFor(() => {
      if (!document.querySelector("#inspector [data-panel-shortcuts]"))
        throw new Error("the shortcuts panel is not drawn yet");
    });
    expect(
      document.activeElement?.matches("[data-shortcuts-search]"),
      "the search took the focus on a later draw",
    ).toBe(false);
  }, 20_000);

  it("refuses a pause in its own words on the step as it now stands", async () => {
    const field = await typingAPause("900");
    // Another writer leaves act-1 the last step: a pause after it is
    // refused by the resolver, by name.
    memory.writeAsOther(
      { ...SCENE, actions: SCENE.actions.filter((a) => a.id === "act-1") },
      { page: "editor", window: "other" },
    );
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    const puts = memory.putCalls().length;
    field.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      const said = document.querySelector("[data-refusal]")?.textContent ?? "";
      if (!/is the last step/.test(said))
        throw new Error(`the refusal says ${JSON.stringify(said)}`);
    });
    expect(memory.putCalls()).toHaveLength(puts);
  }, 20_000);

  it("Enter in a pause commits it and rebuilds the step panel, focus kept or not", async () => {
    const field = await typingAPause("900");
    memory.writeAsOther(withScale(1.6), { page: "editor", window: "other" });
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    // Premise: held while the text is uncommitted.
    expect(field.isConnected).toBe(true);
    // Enter: `change`, the focus stays.
    field.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      const last = memory.putCalls().at(-1);
      if (last?.scene.edits.gaps[0]?.durationMs !== 900)
        throw new Error("not saved yet");
    });
    await vi.waitFor(() => {
      const now = document.querySelector<HTMLInputElement>(
        'input[data-gap="act-1"]',
      );
      if (now === field || now?.value !== "900")
        throw new Error(`the step panel is stale: ${now?.value}`);
    });
  }, 20_000);

  it("an export pressed while a reload is out names that reload's aspect with its revision", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        "[data-export-start]",
      );
      if (node === null || node.disabled) throw new Error("no Export yet");
    });
    // Premise: the other writer's aspect is not the one on screen.
    expect(SCENE.canvas.aspect).not.toBe("9:16");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    memory.answer("bundles.active", async () => {
      await gate;
      return { bundle: proceduralBundle({ motionSpans: [] }), replay: null };
    });
    const framesRead = () =>
      memory.calls.filter(
        (c) => c.member === "bundles" && c.method === "active",
      ).length;
    const before = framesRead();
    memory.writeAsOther(
      { ...SCENE, canvas: { aspect: "9:16" } },
      { page: "library" },
    );
    await vi.waitFor(() => {
      if (framesRead() === before) throw new Error("the reload is not out");
    });

    document.querySelector<HTMLButtonElement>("[data-export-start]")?.click();
    await drain();
    const started = () =>
      memory.calls.find((c) => c.member === "exports" && c.method === "start");
    // Premise: the export waits for the reload.
    expect(started()).toBeUndefined();
    release();
    const start = await vi.waitFor(() => {
      const call = started();
      if (call === undefined) throw new Error("not posted yet");
      return call;
    });
    expect(start.args[1]).toMatchObject({
      aspect: "9:16",
      revision: (await memory.scenes.get(ID))?.revision,
    });
  }, 20_000);

  it("an export names the revision the reload adopted", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await vi.waitFor(() => {
      if (!document.querySelector('[data-tick="act-1"]')) {
        throw new Error("timeline not rendered yet");
      }
    });
    const opened = (await memory.scenes.get(ID))?.revision;

    memory.writeAsOther(withScale(1.6), null);
    await vi.waitFor(() => {
      if (notice() === null) throw new Error("not reloaded yet");
    });
    expect(notice()?.textContent).toContain(
      "Updated by something outside the Studio.",
    );
    const reloaded = (await memory.scenes.get(ID))?.revision;
    // Premise: the other write moved the revision.
    expect(reloaded).not.toBe(opened);

    const button = await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        "[data-export-start]",
      );
      if (node === null || node.disabled) throw new Error("no Export yet");
      return node;
    });
    button.click();
    const start = await vi.waitFor(() => {
      const call = memory.calls.find(
        (c) => c.member === "exports" && c.method === "start",
      );
      if (call === undefined) throw new Error("not posted yet");
      return call;
    });
    expect((start.args[1] as { revision: string | null }).revision).toBe(
      reloaded,
    );
  }, 20_000);

  it("exports every file from one revision, though a reload lands between them", async () => {
    await import("../../../pages/entrypoints/editor/main");
    await vi.waitFor(() => {
      const node = document.querySelector<HTMLButtonElement>(
        "[data-export-start]",
      );
      if (node === null || node.disabled) throw new Error("no Export yet");
    });
    document.querySelector<HTMLInputElement>('[data-file-type="gif"]')?.click();
    await vi.waitFor(() => {
      if (
        !document.querySelector<HTMLInputElement>('[data-file-type="gif"]')
          ?.checked
      )
        throw new Error("GIF not ticked yet");
    });
    const opened = (await memory.scenes.get(ID))?.revision;
    const named: (string | null)[] = [];
    memory.answer("exports.start", async (...args: unknown[]) => {
      named.push((args[1] as { revision: string | null }).revision);
      if (named.length === 1) {
        // Another writer lands between the two files, and the page adopts it.
        memory.writeAsOther(withScale(1.6), { page: "library" });
        await vi.waitFor(() => {
          if (notice() === null) throw new Error("not reloaded between them");
        });
      }
      return { jobId: `job-${named.length}` };
    });

    document.querySelector<HTMLButtonElement>("[data-export-start]")?.click();
    await vi.waitFor(() => {
      if (named.length < 2) throw new Error(`started ${named.length} of 2`);
    });
    // Premise: the reload moved the revision the page holds.
    expect((await memory.scenes.get(ID))?.revision).not.toBe(opened);
    expect(named).toEqual([opened, opened]);
  }, 20_000);

  it("says when changes made elsewhere cannot be heard", async () => {
    const listing: FolderListing = {
      videos: [],
      videoOf: {},
      scenes: [],
      sizes: {},
      unreadable: [],
      unwatched: "the takes folder could not be watched (EMFILE).",
    };
    memory.answer("folder.read", async () => listing);
    await import("../../../pages/entrypoints/editor/main");
    await vi.waitFor(() => {
      if (document.querySelector("[data-unwatched]") === null) {
        throw new Error("no unwatched card yet");
      }
    });
    expect(document.querySelector("[data-unwatched]")?.textContent).toBe(
      "Changes made elsewhere won't show here until your next edit: the takes folder could not be watched (EMFILE).",
    );
    // A warning, not an error: it does not turn the Notes button red.
    expect(
      document.getElementById("notes-open")?.getAttribute("data-level"),
    ).toBe("warn");
  }, 20_000);

  /**
   * A re-record lands as the video's next version (spec §9). The editor
   * reads the server's `current` and decides nothing of its own.
   *
   * Production changes that redden it, each made and watched go red:
   * - drop `current.version > own.version`: "not newer" shows the line for
   *   an older version;
   * - call `location.assign` without `leaveAfterOwedWrites`: "open waits
   *   for owed writes" navigates while the save is held.
   */
  describe("a newer video of this flow", () => {
    let nav: Navigations;
    /** What the folder answers; a test changes it, then `emitTakes()`. */
    let served: FolderListing;

    beforeEach(() => {
      nav = captureNavigations();
      served = listingWith(currentAt(1, ID));
      memory.answer("folder.read", async () => structuredClone(served));
    });
    afterEach(() => nav.restore());

    /** The page is up and has drawn the listing it read last. */
    const settledOn = async (reads: number): Promise<void> => {
      await vi.waitFor(() => {
        if (!document.querySelector('[data-tick="act-1"]')) {
          throw new Error("timeline not rendered yet");
        }
        if (listingReads(memory) < reads) throw new Error("not read yet");
      });
      await drain();
    };

    /** jsdom paints nothing (no 2D context), so the preview's first draw
     *  fails and renders once, at a time of its own. Waited for, so the
     *  only render during a press is the one under test. */
    const drawFailed = async (): Promise<void> => {
      await vi.waitFor(() => {
        if (document.querySelector("[data-preview-error]") === null)
          throw new Error("the preview has not drawn yet");
      });
    };

    const openIt = (): HTMLButtonElement | null =>
      newerLine()?.querySelector<HTMLButtonElement>("[data-newer-open]") ??
      null;

    it("shows the line when the video's newest complete take is another, newer one", async () => {
      // Premise: `current` names this take, at this take's version.
      expect(served.videos[0]?.current?.takeId).toBe(ID);
      expect(served.videoOf[ID]?.version).toBe(1);
      await import("../../../pages/entrypoints/editor/main");
      await settledOn(1);
      // The positive control: this take is the newest, no line.
      expect(newerLine()).toBeNull();

      served = listingWith(currentAt(2));
      expect(served.videos[0]?.current).toMatchObject({
        takeId: NEWER,
        version: 2,
        expired: false,
      });
      memory.emitTakes();
      const line = await vi.waitFor(() => {
        const node = newerLine();
        if (node === null) throw new Error("no newer line yet");
        return node;
      });
      expect(line.getAttribute("data-newer-take")).toBe(NEWER);
      expect(line.textContent).toBe(
        "There is a newer video of this flow.Open it",
      );
      expect(openIt()?.textContent).toBe("Open it");
      expect(openIt()?.className).toContain("btn");
    }, 20_000);

    it.each([
      ["no complete version yet", () => listingWith(null)],
      ["an older version", () => listingWith(currentAt(1), versionOf(2))],
      ["its frames expired", () => listingWith(currentAt(2, NEWER, true))],
    ])(
      "shows nothing when %s",
      async (_why, listing) => {
        served = listing();
        // Premise: each fixture is what its name says.
        const current = served.videos[0]?.current ?? null;
        const own = served.videoOf[ID];
        expect(own).toBeDefined();
        expect(
          current === null ||
            current.expired ||
            current.version < (own?.version ?? 0),
        ).toBe(true);
        await import("../../../pages/entrypoints/editor/main");
        await settledOn(1);
        expect(newerLine()).toBeNull();
      },
      20_000,
    );

    it("a right-click holds no render: its release may never come", async () => {
      await import("../../../pages/entrypoints/editor/main");
      await settledOn(1);
      await drawFailed();
      expect(newerLine()).toBeNull();
      document
        .getElementById("timeline")
        ?.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 2 }),
        );
      served = listingWith(currentAt(2));
      memory.emitTakes();
      // No `pointerup`: macOS's context menu takes it.
      await vi.waitFor(() => {
        if (newerLine() === null) throw new Error("held by a right-click");
      });
    }, 20_000);

    it("a Control-click's menu pays the render its press held", async () => {
      await import("../../../pages/entrypoints/editor/main");
      await settledOn(1);
      await drawFailed();
      document
        .getElementById("timeline")
        ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const reads = listingReads(memory);
      served = listingWith(currentAt(2));
      memory.emitTakes();
      await vi.waitFor(() => {
        if (listingReads(memory) === reads) throw new Error("event not heard");
      });
      await drain();
      // Premise: the primary press held the render.
      expect(newerLine()).toBeNull();
      expect(document.body.hasAttribute("data-render-owed")).toBe(true);

      // The menu takes the release; it pays the render instead.
      window.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      expect(newerLine()).not.toBeNull();
      expect(document.body.hasAttribute("data-render-owed")).toBe(false);
    }, 20_000);

    it("Open it waits for the writes this page owes", async () => {
      served = listingWith(currentAt(2));
      let answerPut: (reply: unknown) => void = () => undefined;
      memory.answer(
        "scenes.put",
        () =>
          new Promise((resolve) => {
            answerPut = resolve;
          }),
      );
      await import("../../../pages/entrypoints/editor/main");
      await settledOn(1);
      const name = document.getElementById("name") as HTMLInputElement;
      name.value = "Renamed before leaving";
      name.dispatchEvent(new Event("change"));
      // Premise: the save is on its way and held.
      await vi.waitFor(() => {
        if (memory.putCalls().length === 0) throw new Error("not sent yet");
      });

      // Premise: the action is there to click.
      expect(openIt()?.textContent).toBe("Open it");
      openIt()?.click();
      await drain();
      expect(nav.assigned, "left with a write owed").toEqual([]);

      answerPut({ revision: "r9" });
      await vi.waitFor(() => {
        if (nav.assigned.length === 0) throw new Error("not navigated yet");
      });
      expect(nav.assigned).toEqual([`/editor.html?scene=${NEWER}`]);
    }, 20_000);

    it("stays, says why and keeps Open it when an owed write fails", async () => {
      served = listingWith(currentAt(2));
      let failPut: (error: Error) => void = () => undefined;
      memory.answer(
        "scenes.put",
        () =>
          new Promise((_resolve, reject) => {
            failPut = reject;
          }),
      );
      await import("../../../pages/entrypoints/editor/main");
      await settledOn(1);
      const name = document.getElementById("name") as HTMLInputElement;
      name.value = "Renamed before leaving";
      name.dispatchEvent(new Event("change"));
      await vi.waitFor(() => {
        if (memory.putCalls().length === 0) throw new Error("not sent yet");
      });

      // Premise: the action is there to click.
      expect(openIt()?.textContent).toBe("Open it");
      openIt()?.click();
      failPut(new Error("the disk is full, marker-31"));
      await vi.waitFor(() => {
        const card = document.querySelector("[data-action-error]");
        if (!card?.textContent?.includes("marker-31")) {
          throw new Error("no error card yet");
        }
      });
      await drain();
      expect(nav.assigned).toEqual([]);
      expect(openIt()?.textContent).toBe("Open it");
    }, 20_000);

    it("Open it leaves past an older refusal that a reload says again in the wait", async () => {
      served = listingWith(currentAt(2));
      await import("../../../pages/entrypoints/editor/main");
      await settledOn(1);
      const name = document.getElementById("name") as HTMLInputElement;
      name.value = "Mine";
      name.dispatchEvent(new Event("change"));
      await vi.waitFor(() => {
        if (memory.puts().length === 0) throw new Error("not saved yet");
      });
      // Another writer renames it too, so undoing "Mine" is refused.
      const theirs = (await memory.scenes.get(ID))?.scene as SceneDocument;
      theirs.meta = { ...theirs.meta, name: "Theirs" };
      memory.writeAsOther(theirs, { page: "library" });
      await vi.waitFor(() => {
        if (name.value !== "Theirs") throw new Error("not reloaded yet");
      });
      document.getElementById("undo")?.click();
      const refused =
        "Couldn't undo the rename: it was changed elsewhere since. Undo again for the step before.";
      const card = () =>
        document.querySelector("[data-action-error]")?.textContent ?? "";
      await vi.waitFor(() => {
        if (!card().includes(refused)) throw new Error("no refusal yet");
      });

      // The next change's reload waits on its frames, holding the lane.
      let release: () => void = () => undefined;
      memory.answer(
        "bundles.active",
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                bundle: proceduralBundle({ motionSpans: [] }),
                replay: null,
              });
          }),
      );
      const frameReads = () =>
        memory.calls.filter(
          (c) => c.member === "bundles" && c.method === "active",
        ).length;
      const reads = frameReads();
      memory.writeAsOther(
        { ...theirs, cursor: { ...theirs.cursor, scale: 1.6 } },
        { page: "library" },
      );
      await vi.waitFor(() => {
        if (frameReads() === reads) throw new Error("reload not reading yet");
      });
      expect(openIt()?.textContent).toBe("Open it");
      openIt()?.click();
      await drain();
      expect(nav.assigned, "left before the lane drained").toEqual([]);
      // Premise: the old refusal is on screen as the reload lands.
      expect(card()).toContain(refused);

      release();
      await vi.waitFor(() => {
        if (nav.assigned.length === 0) throw new Error("not navigated");
      });
      expect(nav.assigned).toEqual([`/editor.html?scene=${NEWER}`]);
    }, 20_000);

    it("a dismiss hides it for that take, and a still newer one shows it again", async () => {
      served = listingWith(currentAt(2));
      await import("../../../pages/entrypoints/editor/main");
      await vi.waitFor(() => {
        if (newerLine() === null) throw new Error("no newer line yet");
      });
      notice()
        ?.querySelector<HTMLButtonElement>("[data-update-notice-dismiss]")
        ?.click();
      expect(newerLine()).toBeNull();

      const read = listingReads(memory);
      memory.emitTakes();
      await settledOn(read + 1);
      expect(newerLine(), "the same take came back").toBeNull();

      served = listingWith(currentAt(3, "take-v3"));
      expect(served.videos[0]?.current?.version).toBe(3);
      memory.emitTakes();
      await vi.waitFor(() => {
        if (newerLine()?.getAttribute("data-newer-take") !== "take-v3") {
          throw new Error("version 3 not shown");
        }
      });
    }, 20_000);

    it("says when the listing cannot be read, until a read succeeds", async () => {
      memory.answer("folder.read", async () => {
        throw new Error("the takes folder is gone (EACCES).");
      });
      await import("../../../pages/entrypoints/editor/main");
      const card = await vi.waitFor(() => {
        const node = document.querySelector("[data-newer-check]");
        if (node === null) throw new Error("no warning yet");
        return node;
      });
      expect(card.textContent).toBe(
        "Couldn't check for a newer video of this flow: the takes folder is gone (EACCES).",
      );
      expect(card.hasAttribute("data-warn")).toBe(true);
      // Still logged, as before.
      expect(consoleError).toHaveBeenCalledWith(
        "demoman editor:",
        expect.objectContaining({ message: expect.stringContaining("EACCES") }),
      );

      memory.answer("folder.read", async () => structuredClone(served));
      memory.emitTakes();
      await vi.waitFor(() => {
        if (document.querySelector("[data-newer-check]") !== null) {
          throw new Error("the warning stayed");
        }
      });
    }, 20_000);
  });
});

const NEWER = "take-v2";

const newerLine = (): HTMLElement | null =>
  document.querySelector("#stage [data-update-notice] [data-newer-take]");

const versionOf = (version: number): FolderListing["videoOf"][string] => ({
  videoId: "v1",
  version,
  expired: false,
  exports: [],
  filmedCode: null,
});

const currentAt = (
  version: number,
  takeId = NEWER,
  expired = false,
): VideoSummary["current"] => ({
  version,
  takeId,
  recordedAt: "2026-12-09T10:00:00.000Z",
  expired,
});

/** One video, v1, with this take as version `own.version` and `current`
 *  as the server's newest complete version. */
function listingWith(
  current: VideoSummary["current"],
  own = versionOf(1),
): FolderListing {
  return {
    videos: [
      {
        id: "v1",
        name: "Checkout",
        repo: { unknown: true },
        startPage: "https://app.test/",
        versions: 3,
        current,
        pages: [],
        steps: [],
        exports: [],
        kept: null,
        addedTo: null,
      },
    ],
    videoOf: { [ID]: own },
    scenes: [],
    sizes: {},
    unreadable: [],
    unwatched: null,
  };
}

describe("writerWords", () => {
  const self = { page: "editor", window: "w1" } as const;

  it("names each writer as the spec's table does", () => {
    expect(writerWords({ page: "editor", window: "w2" }, self)).toEqual({
      by: "another editor window",
    });
    expect(writerWords({ page: "editor", window: "w1" }, self)).toEqual({
      self: true,
    });
    expect(writerWords({ page: "library" }, self)).toEqual({
      by: "the Flows page",
    });
    expect(writerWords({ page: "unknown" }, self)).toEqual({
      by: "another Studio page",
    });
    expect(writerWords(null, self)).toEqual({
      by: "something outside the Studio",
    });
  });

  it("is never this window for a page that named no window", () => {
    expect(
      writerWords({ page: "editor", window: "w1" }, { page: "unknown" }),
    ).toEqual({ by: "another editor window" });
  });
});
