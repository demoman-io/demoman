import type { SceneDocument } from "@demoman/scene-schema";
import { beforeAll, describe, expect, it } from "vitest";
import geistUrl from "../../../../apps/studio/pages/public/fonts/geist-variable.woff2?url";
import { planScene } from "../../src/plan/plan";
import { resolvePlan } from "../../src/plan/resolve";
import { SELECT_BEAT_MS } from "../../src/plan/select-cards";
import { cssRectToOutput, renderFrame } from "../../src/render/compose";
import {
  DIALOG_FONT,
  dialogFontLoaded,
  loadDialogFont,
} from "../../src/render/draw-dialog";
import {
  drawSelectCard,
  SELECT_CARD,
  type SelectCard,
  selectCardLayout,
} from "../../src/render/draw-select";
import {
  contentScale,
  derivePresentation,
} from "../../src/render/presentation";
import { LANDSCAPE_1080P } from "../../src/render/target";
import { sceneCameraAt } from "../../src/render/window";
import { proceduralBundle } from "../fixtures/bundle";
import { createProceduralFrameSource } from "../fixtures/procedural";
import { readonlyScene } from "../fixtures/scene";

const OPTIONS = ["Draft", "Sent", "Paid", "Overdue"];
const select: SelectCard = {
  rect: { x: 300, y: 200, width: 220, height: 32 },
  option: "Paid",
  options: OPTIONS,
  picked: 2,
};

/** The page's colour: not white, so the panel's white tells apart from it. */
const PAGE = { r: 154, g: 154, b: 154 };
/** The page area: it starts 100px down the canvas, the way a frame is inset. */
const PAGE_RECT = { x: 0, y: 100, width: 1280, height: 700 };
const BLUE = { r: 0x1a, g: 0x73, b: 0xe8 };
const WHITE = { r: 255, g: 255, b: 255 };

type Px = { r: number; g: number; b: number };
const near = (p: Px, q: Px, tol: number) =>
  Math.abs(p.r - q.r) <= tol &&
  Math.abs(p.g - q.g) <= tol &&
  Math.abs(p.b - q.b) <= tol;
const show = (p: Px) => `rgb(${p.r}, ${p.g}, ${p.b})`;

function at(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number): Px {
  const [r, g, b] = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
  return { r: r as number, g: g as number, b: b as number };
}

/** Rows of a region holding a pixel near `colour`, as canvas y's. */
function rowsOf(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y0: number,
  y1: number,
  colour: Px,
): number[] {
  const rows: number[] = [];
  for (let y = Math.max(0, y0); y < y1; y++) {
    if (near(at(ctx, x, y), colour, 6)) rows.push(y);
  }
  return rows;
}

function draw(card: SelectCard, pageRect = PAGE_RECT, s = 1) {
  const canvas = new OffscreenCanvas(1280, 800);
  const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
  ctx.fillStyle = show(PAGE);
  ctx.fillRect(0, 0, 1280, 800);
  drawSelectCard(ctx, card, pageRect, s);
  return { ctx, layout: selectCardLayout(card, pageRect, s) };
}

beforeAll(async () => {
  const response = await fetch(geistUrl);
  expect(response.ok, `fetching ${geistUrl}: ${response.status}`).toBe(true);
  await loadDialogFont(await response.arrayBuffer());
});

describe("drawSelectCard", () => {
  it("premise: Geist is loaded", () => {
    expect(dialogFontLoaded()).toBe(true);
    expect(document.fonts.check(`13px ${DIALOG_FONT}`)).toBe(true);
  });

  it("opens a white panel under the select, as wide as it, the picked row blue", () => {
    const { ctx, layout } = draw(select);
    const box = {
      x: select.rect.x,
      y: PAGE_RECT.y + select.rect.y,
      bottom: PAGE_RECT.y + select.rect.y + select.rect.height,
    };
    expect(layout.upward).toBe(false);
    expect(layout.panel.x).toBe(box.x);
    expect(layout.panel.width).toBe(select.rect.width);
    expect(layout.panel.y).toBeGreaterThanOrEqual(box.bottom);
    expect(layout.rows.map((r) => r.label)).toEqual(OPTIONS);

    // A column inside the panel, right of the check and the labels.
    const x = box.x + select.rect.width - 20;
    // The panel is white below the select and the page untouched above it.
    const firstRow = at(ctx, x, layout.panel.y + SELECT_CARD.padY + 4);
    expect(firstRow, `first row: ${show(firstRow)}`).toEqual(WHITE);
    const aboveSelect = at(ctx, x, box.y - 30);
    expect(near(aboveSelect, PAGE, 2), `above: ${show(aboveSelect)}`).toBe(
      true,
    );

    // The blue: one band, inside the panel, below the select's rect, where
    // the picked row (third) is laid out.
    const blue = rowsOf(ctx, x, 0, 800, BLUE);
    expect(blue.length, `blue rows at x=${x}: ${blue}`).toBeGreaterThan(10);
    const [top, bottom] = [blue[0] ?? 0, blue[blue.length - 1] ?? 0];
    expect(top, `blue ${top}..${bottom}`).toBeGreaterThan(box.bottom);
    expect(bottom).toBeLessThan(layout.panel.y + layout.panel.height);
    const picked = layout.rows.find((r) => r.picked);
    expect(picked?.label).toBe("Paid");
    expect(top).toBeGreaterThanOrEqual(Math.floor(picked?.y ?? 0));
    expect(bottom).toBeLessThanOrEqual(
      Math.ceil((picked?.y ?? 0) + SELECT_CARD.rowHeight),
    );
  });

  it("draws the picked label and its check in white on the blue", () => {
    const { ctx, layout } = draw(select);
    const picked = layout.rows.find((r) => r.picked);
    if (picked === undefined) throw new Error("premise: a picked row");
    const whiteIn = (x0: number, x1: number) => {
      let n = 0;
      for (let x = x0; x < x1; x++) {
        for (
          let y = picked.y + 3;
          y < picked.y + SELECT_CARD.rowHeight - 3;
          y++
        )
          if (near(at(ctx, x, y), WHITE, 40)) n++;
      }
      return n;
    };
    const left = layout.panel.x;
    // The check's column, then the label's.
    const check = whiteIn(
      left + SELECT_CARD.padX + 2,
      left + SELECT_CARD.textX - 4,
    );
    const label = whiteIn(
      left + SELECT_CARD.textX,
      left + SELECT_CARD.textX + 30,
    );
    expect(check, "white pixels in the check's column").toBeGreaterThan(5);
    expect(label, "white pixels in the label's column").toBeGreaterThan(5);
    // Control: an unpicked row has no check.
    const other = layout.rows.find((r) => !r.picked);
    if (other === undefined) throw new Error("premise: an unpicked row");
    let ink = 0;
    for (
      let x = left + SELECT_CARD.padX + 2;
      x < left + SELECT_CARD.textX - 4;
      x++
    )
      for (let y = other.y + 3; y < other.y + SELECT_CARD.rowHeight - 3; y++)
        if (!near(at(ctx, x, y), WHITE, 0)) ink++;
    expect(ink, "ink in an unpicked row's check column").toBe(0);
  });

  it("ticks the recorded row of two that share a label", () => {
    // A disabled "Paid" twin before the one picked, at index 3.
    const twins = ["Draft", "Paid", "Sent", "Paid"];
    // Premise: searching for the label finds the other row.
    expect(twins.indexOf("Paid")).toBe(1);
    const layout = selectCardLayout(
      { ...select, options: twins, picked: 3 },
      PAGE_RECT,
      1,
    );
    expect(layout.rows.map((r) => r.picked)).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("is at least 120 CSS px wide under a narrow select", () => {
    const { layout } = draw({
      ...select,
      rect: { ...select.rect, width: 60 },
    });
    expect(layout.panel.width).toBe(SELECT_CARD.minWidth);
    expect(layout.panel.width).toBe(120);
  });

  it("shows at most 12 rows, the 12 around the picked one", () => {
    const many = Array.from({ length: 40 }, (_, i) => `Option ${i + 1}`);
    const { layout } = draw({
      ...select,
      options: many,
      option: "Option 30",
      picked: 29,
    });
    expect(layout.rows).toHaveLength(12);
    const labels = layout.rows.map((r) => r.label);
    expect(labels).toContain("Option 30");
    expect(labels[0]).toBe("Option 24");
    // At the end of the list, the last 12.
    const end = draw({
      ...select,
      options: many,
      option: "Option 40",
      picked: 39,
    });
    expect(end.layout.rows.map((r) => r.label)[11]).toBe("Option 40");
    expect(end.layout.rows).toHaveLength(12);
  });

  it("opens upward, as Chrome does, when the list would run off the page's bottom", () => {
    // A select 60px from the page's bottom (700 CSS px tall at scale 1).
    const low = { ...select, rect: { ...select.rect, y: 620 } };
    const { ctx, layout } = draw(low);
    const selectTop = PAGE_RECT.y + low.rect.y;
    expect(layout.upward).toBe(true);
    expect(layout.panel.y + layout.panel.height).toBeLessThanOrEqual(selectTop);
    const blue = rowsOf(ctx, low.rect.x + low.rect.width - 20, 0, 800, BLUE);
    expect(blue.length, "blue rows").toBeGreaterThan(10);
    expect(blue[blue.length - 1] ?? 800, `blue ${blue[0]}..`).toBeLessThan(
      selectTop,
    );
    // Control: the same select higher up opens downward.
    expect(draw(select).layout.upward).toBe(false);
  });

  it("refuses to draw in another face when Geist is not loaded", () => {
    const fonts = document.fonts as unknown as {
      forEach(each: (face: FontFace) => void): void;
      add(face: FontFace): unknown;
      delete(face: FontFace): boolean;
    };
    const geist: FontFace[] = [];
    fonts.forEach((face) => {
      if (face.family.replace(/"/g, "") === DIALOG_FONT) geist.push(face);
    });
    expect(geist.length, "premise: Geist faces to take away").toBeGreaterThan(
      0,
    );
    for (const face of geist) fonts.delete(face);
    try {
      expect(() => draw(select)).toThrow(/never drawn in another face/);
    } finally {
      for (const face of geist) fonts.add(face);
    }
    expect(dialogFontLoaded()).toBe(true);
  });
});

describe("renderFrame's select card", () => {
  it("draws the card on a take whose cursor is off, over the hold only", async () => {
    const base = readonlyScene();
    const scene: SceneDocument = {
      ...base,
      cursor: { ...base.cursor, hidden: true },
      actions: base.actions.map((a) =>
        a.id === "act-3"
          ? {
              id: a.id,
              anchorId: "a-checkout",
              timestamp: a.timestamp,
              marker: "select:a-checkout",
              kind: "select" as const,
              option: select.option,
              options: select.options,
              picked: select.picked,
              beatMs: SELECT_BEAT_MS,
              rect: select.rect,
            }
          : a,
      ),
    };
    const bundle = proceduralBundle();
    const resolved = resolvePlan(planScene(scene), bundle, scene);
    expect(resolved.cursorLook.hidden, "premise: no cursor").toBe(true);
    const [card] = resolved.selectCards;
    if (card === undefined) throw new Error("premise: one card");
    const target = LANDSCAPE_1080P;
    const viewport = resolved.plan.viewport;
    const presentation = derivePresentation(scene.branding, target, viewport);

    const pickedAt = async (outputTimeMs: number) => {
      const canvas = new OffscreenCanvas(target.width, target.height);
      const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
      await renderFrame({
        resolved,
        target,
        presentation,
        frames: createProceduralFrameSource(bundle),
        ctx,
        outputTimeMs,
      });
      const camera = sceneCameraAt(
        resolved,
        presentation,
        target,
        outputTimeMs,
      );
      const { frameRect } = presentation;
      const pageRect = cssRectToOutput(
        { x: 0, y: 0, ...viewport },
        camera,
        frameRect,
        viewport,
      );
      const s = contentScale(frameRect, viewport) * camera.scale;
      const { panel, rows } = selectCardLayout(card, pageRect, s);
      const picked = rows.find((r) => r.picked);
      if (picked === undefined) throw new Error("premise: a picked row");
      return {
        canvas,
        px: at(
          ctx,
          panel.x + panel.width - 10 * s,
          picked.y + (SELECT_CARD.rowHeight * s) / 2,
        ),
      };
    };

    const during = await pickedAt(card.range.startMs + 100);
    expect(near(during.px, BLUE, 12), `picked during: ${show(during.px)}`).toBe(
      true,
    );
    // Control: once the beat is over, the card is gone from the same spot.
    const after = await pickedAt(card.range.endMs + 100);
    expect(near(after.px, BLUE, 12), `same spot after: ${show(after.px)}`).toBe(
      false,
    );
  });
});
