/**
 * Picking from a native `<select>`, which a recording cannot do with the
 * mouse: the open list is an OS popup that no frame shows, and on macOS keys
 * on a closed select change nothing. So the walk sets the value inside the
 * page, as a person's pick would leave it, and the compositor draws the popup
 * from what this records (`options`, `option`, `beatMs`).
 */
import type { CdpSession } from "./types.js";

/** A label as the walk matches and records it: whitespace collapsed and
 *  trimmed, the same rule `PICK` applies in the page. */
export const labelOf = (label: string): string =>
  label.replace(/\s+/g, " ").trim();

/** The most labels a take keeps for one select (the schema's cap). */
export const OPTIONS_KEPT = 50;

/** Why a pick did not happen, as the walk stops with it. */
export type SelectRefusal =
  | "optionMissing"
  | "optionDisabled"
  | "optionAmbiguous"
  | "selectMultiple"
  | "selectNotChanged"
  | "unperformableStep";

export type SelectOutcome =
  | { ok: true; options: string[]; index: number }
  | { ok: false; reason: SelectRefusal; note: string };

/**
 * True for a dropdown `<select>` or an `<option>` inside one: a click there
 * opens the OS popup, which no frame shows (`useSelect`). A listbox
 * (`multiple`, or `size` above 1) draws its options in the page, so a click
 * there is an ordinary click.
 */
export const NATIVE_DROPDOWN = `function () {
  const s = this.localName === "option" ? this.closest("select") : this.localName === "select" ? this : null;
  return s !== null && !s.multiple && s.size <= 1;
}`;

/**
 * Called on the select with the label asked for. Finds the one enabled
 * option with that label, focuses the select, sets `selectedIndex` and
 * fires `input` then `change`, bubbling, as Chrome does for a person's pick.
 * The value is NOT read back here: a framework may replace the node on
 * `change`, so the walk reads it from the element it finds again.
 */
const PICK = `function (asked) {
  const norm = (s) => String(s).replace(/\\s+/g, " ").trim();
  const name = this.id ? "#" + this.id : this.name ? 'the select named "' + this.name + '"' : "the select";
  if (this.localName !== "select") return { refused: "notSelect", name: "<" + this.localName + ">" };
  if (this.multiple) return { refused: "selectMultiple", name };
  const all = Array.from(this.options);
  const labels = all.map((o) => norm(o.label));
  const want = norm(asked);
  const hits = all.filter((o, i) => labels[i] === want);
  if (hits.length === 0) return { refused: "optionMissing", name, labels };
  // A disabled option is one no person could pick, so it is no rival.
  const enabled = hits.filter((o) => {
    const group = o.parentElement;
    return !o.disabled && !(group && group.localName === "optgroup" && group.disabled);
  });
  if (enabled.length === 0) return { refused: "optionDisabled", name };
  if (enabled.length > 1) return { refused: "optionAmbiguous", name, values: enabled.map((o) => o.value) };
  const option = enabled[0];
  this.focus({ preventScroll: true });
  this.selectedIndex = option.index;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return { name, labels, index: option.index };
}`;

/** The label the live select shows as picked, or null with none picked. */
const PICKED = `function () {
  const o = this.selectedOptions && this.selectedOptions[0];
  return o ? String(o.label).replace(/\\s+/g, " ").trim() : null;
}`;

interface Picked {
  refused?: string;
  name?: string;
  labels?: string[];
  values?: string[];
  index?: number;
}

async function call(
  cdp: CdpSession,
  objectId: string,
  functionDeclaration: string,
  args: unknown[] = [],
): Promise<unknown> {
  const reply = await cdp.send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  const thrown = reply.exceptionDetails as
    | { text?: string; exception?: { description?: string } }
    | undefined;
  if (thrown !== undefined)
    throw new Error(
      thrown.exception?.description ?? thrown.text ?? "the page threw",
    );
  return (reply.result as { value?: unknown } | undefined)?.value;
}

/** Whether the element is a dropdown select or an option in one. */
export async function isNativeDropdown(
  cdp: CdpSession,
  objectId: string,
): Promise<boolean> {
  return (await call(cdp, objectId, NATIVE_DROPDOWN)) === true;
}

/**
 * Picks `label` on the select `objectId` names, then reads the value back
 * from the select `relocate` finds afresh (null: it found none). Every way
 * the pick did not take is a refusal with a note naming the label and the
 * select and the move, which the CLI prints as the stop's detail; only a
 * read-back that shows the label is `ok`.
 */
export async function pickOption(
  cdp: CdpSession,
  objectId: string,
  label: string,
  relocate: () => Promise<string | null>,
): Promise<SelectOutcome> {
  const said = JSON.stringify(label);
  const picked = (await call(cdp, objectId, PICK, [label])) as Picked | null;
  const name = picked?.name ?? "the select";
  switch (picked?.refused) {
    case undefined:
      break;
    case "notSelect":
      return {
        ok: false,
        reason: "unperformableStep",
        note: `a select step picks from a native <select>, and its target is a ${name}; click the control that opens this list instead`,
      };
    case "selectMultiple":
      return {
        ok: false,
        reason: "selectMultiple",
        note: `${name} is a multi-select, and a select step picks one option (${said}); click each option instead`,
      };
    case "optionMissing":
      return {
        ok: false,
        reason: "optionMissing",
        note: `${name} has no option labelled ${said}; its options are ${(picked.labels ?? []).map((l) => JSON.stringify(l)).join(", ")}; name one of them exactly as the list shows it`,
      };
    case "optionAmbiguous":
      return {
        ok: false,
        reason: "optionAmbiguous",
        note: `${name} has more than one option labelled ${said}, with the values ${(picked.values ?? []).map((v) => JSON.stringify(v)).join(" and ")}, so the run would be guessing which; the page's labels need telling apart before a script can pick one`,
      };
    case "optionDisabled":
      return {
        ok: false,
        reason: "optionDisabled",
        note: `the option ${said} in ${name} is disabled, so a person could not pick it; do what enables it first, or pick another option`,
      };
    default:
      throw new Error(`pickOption: the page refused with ${picked?.refused}`);
  }
  if (picked === null || picked.index === undefined || !picked.labels)
    throw new Error("pickOption: the page answered the pick with nothing");
  // From the element as it is now, not the handle above: a page that rebuilt
  // the select on `change` left that one detached, still showing the pick.
  const live = await relocate();
  if (live === null)
    return {
      ok: false,
      reason: "selectNotChanged",
      note: `${name} could not be found again after picking ${said}, so its value is unknown and the step is not counted; run it again, and say so if it repeats`,
    };
  const now = await call(cdp, live, PICKED);
  if (now !== labelOf(label))
    return {
      ok: false,
      reason: "selectNotChanged",
      note: `${name} was set to ${said} and shows ${now === null ? "no option" : JSON.stringify(now)} after its change event: the page put it back, so the step did not happen; check what the page needs before it takes that option`,
    };
  return { ok: true, options: picked.labels, index: picked.index };
}

/**
 * At most `OPTIONS_KEPT` labels: the first ones, or, when the pick lies past
 * them, the window that ends on it, so the card always has its picked row.
 */
export function optionsWindow(labels: string[], index: number): string[] {
  if (labels.length <= OPTIONS_KEPT || index < OPTIONS_KEPT)
    return labels.slice(0, OPTIONS_KEPT);
  return labels.slice(index - OPTIONS_KEPT + 1, index + 1);
}
