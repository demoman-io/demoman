// apps/runner/src/executor/session-storage.ts
//
// sessionStorage in a saved session. Playwright's `storageState` leaves it
// out, and MSAL.js (a work Microsoft account's sign-in) keeps its tokens
// there by default, so such an app restored signed out on every run. Each
// saved origin carries it beside its localStorage (`sessionStorage`), read
// from the open pages; a run puts it back with an init script.
import { randomBytes } from "node:crypto";
import { scrubUrl } from "@demoman/run-core";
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

/** Each sessionStorage key `saved` holds that `now` lacks, as
 *  `name (origin)`: what a sign-out takes away. */
export const sessionKeysGone = (
  saved: StorageState,
  now: StorageState,
): string[] => {
  const kept = new Map(sessionStorageOf(now));
  return sessionStorageOf(saved).flatMap(([origin, items]) =>
    items
      .filter((i) => !kept.get(origin)?.some((n) => n.name === i.name))
      .map((i) => `${i.name} (${origin})`),
  );
};

/**
 * `state` with each open page's sessionStorage on its origin (an origin with
 * none saved yet is added). A page that cannot be read is named in `unread`,
 * so its caller can say so; its origin keeps whatever `state` held.
 * Top frames only: a tab's sessionStorage is its top-level page's. Of two
 * tabs on one origin the first opened speaks for it: a later one (a
 * `target=_blank` link) was filled from the save, and can hold a token the
 * first has since rotated.
 */
export async function withSessionStorage(
  state: StorageState,
  pages: readonly Page[],
): Promise<{ state: StorageState; unread: string[] }> {
  const origins = (state.origins as WithItems[]).map((o) => ({ ...o }));
  const unread: string[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    if (page.isClosed() || !/^https?:/.test(page.url())) continue;
    let read: { origin: string; items: [string, string][] };
    try {
      read = await page.evaluate(
        `({ origin: location.origin, items: Object.entries(sessionStorage) })`,
      );
    } catch (error) {
      // Scrubbed: the address and Playwright's error can carry a token.
      unread.push(
        `${scrubUrl(page.url())} (${messageOf(error).replace(/https?:\/\/\S+/g, (u) => scrubUrl(u))})`,
      );
      continue;
    }
    if (seen.has(read.origin)) continue;
    seen.add(read.origin);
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
 * save. `cleared` names origins an earlier restore in this context filled
 * and this one has nothing for: a tab kept between runs still holds what it
 * was given, so they are cleared the same way. Answers the script, to dispose
 * before the next restore, or null when there is nothing to put back or
 * clear. A page that refuses it (a full quota) keeps the error on
 * `window[REFUSED_GLOBAL]`. Throws what `addInitScript` throws.
 */
export async function restoreSessionStorage(
  context: BrowserContext,
  state: StorageState,
  cleared: Iterable<string> = [],
): Promise<{ dispose(): Promise<void> } | null> {
  const byOrigin: Record<string, [string, string][]> = {};
  for (const origin of cleared) byOrigin[origin] = [];
  for (const [origin, items] of sessionStorageOf(state)) {
    byOrigin[origin] = items.map((i) => [i.name, i.value]);
  }
  if (Object.keys(byOrigin).length === 0) return null;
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
