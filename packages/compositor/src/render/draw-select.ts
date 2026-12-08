/**
 * The select card: Chrome's macOS popup for a native `<select>`, drawn
 * because the popup is an OS window and never in the captured frames. A
 * white rounded panel under the select's box, as wide as the select, its
 * picked row filled blue with a check, in page space so a zoom carries it
 * as it carries the page.
 *
 * Its text is Geist and nothing else, for the dialog card's reason
 * (`draw-dialog.ts`): a render whose Geist is not loaded throws rather than
 * draw a fallback face.
 */
import type { Rect } from "../geometry.js";
import { DIALOG_FONT, dialogFontLoaded } from "./draw-dialog.js";

/** The panel's measures, in CSS px. */
export const SELECT_CARD = {
  minWidth: 120,
  /** Between the select's box and the panel. */
  gap: 2,
  padY: 5,
  /** The picked row's fill is inset this far from the panel's sides. */
  padX: 5,
  rowHeight: 22,
  /** Where a label starts, from the panel's left: the check sits before it. */
  textX: 24,
  textSize: 13,
  radius: 6,
  rowRadius: 4,
  maxRows: 12,
} as const;

const INK = "#1a1a1a";
const BLUE = "#1a73e8";

/** What a card draws: the select's box (CSS px), the list and the pick. */
export interface SelectCard {
  rect: Rect;
  option: string;
  options: string[];
  /** The picked row's index in `options`: recorded, never searched for,
   *  since two rows can share a label. */
  picked: number;
}

export interface SelectCardLayout {
  /** In output px. */
  panel: Rect;
  /** Each shown row's label and top, in output px. */
  rows: { label: string; y: number; picked: boolean }[];
  /** Opened above the select, as Chrome does when the list would run off
   *  the page's bottom and there is more room above. */
  upward: boolean;
}

/** Where the panel and its rows go, in output px. `pageRect` and `cssScale`
 *  as `drawDialogCard` takes them. */
export function selectCardLayout(
  card: SelectCard,
  pageRect: Rect,
  cssScale: number,
): SelectCardLayout {
  const c = SELECT_CARD;
  const s = cssScale;
  const picked = card.picked;
  // A longer list shows the rows around the pick, as Chrome's scrolls to it.
  const first = Math.max(
    0,
    Math.min(picked - c.maxRows / 2, card.options.length - c.maxRows),
  );
  const shown = card.options.slice(first, first + c.maxRows);
  const height = shown.length * c.rowHeight + 2 * c.padY;
  const width = Math.max(card.rect.width, c.minWidth);

  // In CSS px, against the page's own height. A list that fits neither way
  // opens on the roomier side and the page's edge cuts it.
  const pageHeight = pageRect.height / s;
  const below = card.rect.y + card.rect.height + c.gap;
  const upward =
    below + height > pageHeight &&
    card.rect.y > pageHeight - (card.rect.y + card.rect.height);
  const top = upward ? card.rect.y - c.gap - height : below;

  const panel = {
    x: pageRect.x + card.rect.x * s,
    y: pageRect.y + top * s,
    width: width * s,
    height: height * s,
  };
  return {
    panel,
    rows: shown.map((label, i) => ({
      label,
      y: panel.y + (c.padY + i * c.rowHeight) * s,
      picked: first + i === picked,
    })),
    upward,
  };
}

/** One card over the page; see `selectCardLayout` for the arguments. */
export function drawSelectCard(
  ctx: OffscreenCanvasRenderingContext2D,
  card: SelectCard,
  pageRect: Rect,
  cssScale: number,
): void {
  if (!dialogFontLoaded()) {
    throw new Error(
      `a select card needs the font ${DIALOG_FONT}, which is not loaded (loadDialogFont); it is never drawn in another face`,
    );
  }
  const c = SELECT_CARD;
  const s = cssScale;
  const { panel, rows } = selectCardLayout(card, pageRect, s);
  const shape = () => {
    ctx.beginPath();
    ctx.roundRect(panel.x, panel.y, panel.width, panel.height, c.radius * s);
  };

  ctx.save();
  // The page's own edge cuts the panel and its shadow, as it does a dialog's.
  ctx.beginPath();
  ctx.rect(pageRect.x, pageRect.y, pageRect.width, pageRect.height);
  ctx.clip();

  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.2)";
  ctx.shadowBlur = 14 * s;
  ctx.shadowOffsetY = 4 * s;
  shape();
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.restore();
  shape();
  ctx.lineWidth = s;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.1)";
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.fill();

  // A label longer than the panel is cut at its edge.
  shape();
  ctx.clip();
  ctx.font = `400 ${c.textSize * s}px ${DIALOG_FONT}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const rowHeight = c.rowHeight * s;
  for (const row of rows) {
    const mid = row.y + rowHeight / 2;
    if (row.picked) {
      ctx.beginPath();
      ctx.roundRect(
        panel.x + c.padX * s,
        row.y,
        panel.width - 2 * c.padX * s,
        rowHeight,
        c.rowRadius * s,
      );
      ctx.fillStyle = BLUE;
      ctx.fill();
      // The check, a path rather than a glyph: no face's ✓ to differ.
      const x = panel.x + (c.padX + 6) * s;
      ctx.beginPath();
      ctx.moveTo(x, mid);
      ctx.lineTo(x + 3.5 * s, mid + 3.5 * s);
      ctx.lineTo(x + 10 * s, mid - 4 * s);
      ctx.lineWidth = 1.8 * s;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    }
    ctx.fillStyle = row.picked ? "#ffffff" : INK;
    ctx.fillText(row.label, panel.x + c.textX * s, mid);
  }
  ctx.restore();
}
