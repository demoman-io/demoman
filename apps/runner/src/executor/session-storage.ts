// apps/runner/src/executor/session-storage.ts
//
// sessionStorage in a saved session. Playwright's `storageState` leaves it
// out, and MSAL.js (a work Microsoft account's sign-in) keeps its tokens
// there by default, so such an app restored signed out on every run. Each
// saved origin carries it beside its localStorage (`sessionStorage`), read
// from the open pages; a run puts it back with an init script.
import { randomBytes } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import { messageOf } from "../report.js";
import type { StorageState } from "./sessions.js";

type Item = { name: string; value: string };
type WithItems = StorageState["origins"][number] & { sessionStorage?: Item[] };

/** The key a restore marks a tab's origin with, so it runs once per tab and
 *  load: what the app does to the store after that stands, as with a
 *  cookie. Never saved: a read leaves it out. */
const MARK = "__demoman_session_restored";
/** Where a restore the page refused leaves its error, for `readLandingFacts`. */
export const REFUSED_GLOBAL = "__demomanSessionStorageRefused";

/** The saved sessionStorage of each origin in `state`, as `[origin, items]`. */
export const sessionStorageOf = (state: StorageState): [string, Item[]][] =>
  (state.origins as WithItems[]).flatMap((o) =>
    o.sessionStorage === undefined ? [] : [[o.origin, o.sessionStorage]],
  );

/**
 * `state` with each open page's sessionStorage on its origin (an origin with
 * none saved yet is added). A page that cannot be read is named in `unread`,
 * so its caller can say so; its origin keeps whatever `state` held.
 * Top frames only: a tab's sessionStorage is its top-level page's.
 */
export async function withSessionStorage(
  state: StorageState,
  pages: readonly Page[],
): Promise<{ state: StorageState; unread: string[] }> {
  const origins = (state.origins as WithItems[]).map((o) => ({ ...o }));
  const unread: string[] = [];
  for (const page of pages) {
    if (page.isClosed() || !/^https?:/.test(page.url())) continue;
    let read: { origin: string; items: [string, string][] };
    try {
      read = await page.evaluate(
        `({ origin: location.origin, items: Object.entries(sessionStorage) })`,
      );
    } catch (error) {
      unread.push(`${page.url()} (${messageOf(error)})`);
      continue;
    }
    const items = read.items
      .filter(([name]) => name !== MARK)
      .map(([name, value]) => ({ name, value }));
    const held = origins.find((o) => o.origin === read.origin);
    if (held !== undefined) held.sessionStorage = items;
    else
      origins.push({
        origin: read.origin,
        localStorage: [],
        sessionStorage: items,
      });
  }
  return { state: { ...state, origins }, unread };
}

/**
 * Puts `state`'s saved sessionStorage back in every tab of `context`, before
 * the page's own scripts, on the first page of each saved origin the tab
 * shows after this call: that origin's store is cleared and filled from the
 * save. Answers the script, to dispose before the next restore, or null when
 * `state` holds none. A page that refuses it (a full quota) keeps the error
 * on `window[REFUSED_GLOBAL]`. Throws what `addInitScript` throws.
 */
export async function restoreSessionStorage(
  context: BrowserContext,
  state: StorageState,
): Promise<{ dispose(): Promise<void> } | null> {
  const saved = sessionStorageOf(state);
  if (saved.length === 0) return null;
  const byOrigin = Object.fromEntries(
    saved.map(([origin, items]) => [
      origin,
      items.map((i) => [i.name, i.value]),
    ]),
  );
  const load = randomBytes(8).toString("hex");
  return context.addInitScript({
    content: `(() => {
  if (window !== window.top) return;
  const items = ${JSON.stringify(byOrigin)}[location.origin];
  if (items === undefined) return;
  try {
    if (sessionStorage.getItem(${JSON.stringify(MARK)}) === ${JSON.stringify(load)}) return;
    sessionStorage.clear();
    for (const [name, value] of items) sessionStorage.setItem(name, value);
    sessionStorage.setItem(${JSON.stringify(MARK)}, ${JSON.stringify(load)});
  } catch (error) {
    window[${JSON.stringify(REFUSED_GLOBAL)}] = String(error && error.name ? error.name + ": " + error.message : error);
  }
})();`,
  });
}
