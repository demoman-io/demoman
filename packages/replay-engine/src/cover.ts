import { evaluatedValue } from "./evaluated.js";
import type { CdpSession } from "./types.js";

/**
 * What floats over a target: an element fixed or stuck to the screen (a bar,
 * a banner, a dialog's backdrop) that would take a click meant for it. The
 * click check (`click-probe.ts`) asks where a click arrived, not what was on
 * top there. Found 2026-12-22: Rallly's floating "No times selected" bar
 * covered the day a step clicked, the bar took the click, and the run went on
 * as if the day were picked.
 *
 * Only what floats counts, and never the target's own (a list's sticky header). A link stretched over its card also takes the
 * card's clicks, on purpose, and no scroll parts the two.
 *
 * Called on the target with the spot in its box a click lands on (0 to 1
 * each way). `landing` asks about where the shortest scroll will leave the
 * target instead of where it stands, for a page whose window scrolls; the
 * walk asks again after the scroll for one whose panel does. Answers the cover in words, or null.
 *
 * shortcut: a target in a frame is asked about inside that frame, and a
 * cover placed `absolute` is not seen; upgrade if an app shows one.
 */
export const COVER_MARKER = "__demomanCover";
export const COVER_FUNCTION = `function(fx, fy, landing){
  const ${COVER_MARKER} = true;
  const doc = this.ownerDocument;
  const view = doc.defaultView;
  if (!view) return null;
  const up = (el) => el.assignedSlot || el.parentElement || (el.parentNode && el.parentNode.host) || null;
  const box = this.getBoundingClientRect();
  let top = box.top;
  if (landing) {
    if (top < 0) top = 0;
    else if (box.bottom > view.innerHeight) top = view.innerHeight - box.height;
  }
  const x = box.left + box.width * fx;
  const y = top + box.height * fy;
  let hit = doc.elementFromPoint(x, y);
  while (hit && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  // On top of the target, and part of it: the click is the target's.
  for (let el = hit; el; el = up(el)) if (el === this) return null;
  const holding = new Set();
  for (let el = this; el; el = up(el)) holding.add(el);
  for (let el = hit; el && !holding.has(el); el = up(el)) {
    const position = view.getComputedStyle(el).position;
    if (position !== "fixed" && position !== "sticky") continue;
    const words = (el.innerText || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
    return "a <" + el.tagName.toLowerCase() + ">" + (words ? " reading " + JSON.stringify(words.length > 60 ? words.slice(0, 60) + "…" : words) : "");
  }
  return null;
}`;

/** Asks {@link COVER_FUNCTION}. Never throws, because a click must not fail
 *  for want of a check on it: `unasked` is why the page could not say. */
export async function coverOf(
  cdp: CdpSession,
  objectId: string,
  spot: { x: number; y: number },
  landing: boolean,
): Promise<{ cover: string | null; unasked?: string }> {
  try {
    const reply = await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: COVER_FUNCTION,
      arguments: [{ value: spot.x }, { value: spot.y }, { value: landing }],
      returnByValue: true,
    });
    const value = evaluatedValue(reply);
    return { cover: typeof value === "string" ? value : null };
  } catch (error) {
    return {
      cover: null,
      // Its first line: a page's own error carries its stack.
      unasked: String(error instanceof Error ? error.message : error).split(
        "\n",
        1,
      )[0],
    };
  }
}
