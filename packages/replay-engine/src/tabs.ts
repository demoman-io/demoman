import type { CdpSession } from "./types.js";

/**
 * New tabs. Every window the recorded page opens while the walk runs (a
 * `target=_blank` link, a form aimed at one, `window.open`) is heard here,
 * on the recorded page's own session, and recorded with the step that
 * opened it. The walk plays the first a step opens in the recorded tab;
 * the runner closes the tab itself (`play.ts`).
 *
 * `Page.windowOpen` measured on 2026-12-07 against Playwright's Chromium,
 * headless and in a visible window: it fires on the opener's session for a
 * `target=_blank` link (whose features carry `noopener`, Chrome's default),
 * a form posted to `_blank` and a `window.open` from a timer with no user
 * gesture (Playwright launches with popups unblocked), and for a link it
 * arrived before the click's release was acknowledged in 20 of 20 clicks
 * each way. So the step's verb has heard its opens by the time it returns.
 */

/** A tab the run saw open: the action it opened during, or null for one
 *  that opened with no step acting (a timer, a page load); whether the walk
 *  played it in the recorded tab; and, for a step's first tab the walk tried
 *  and did not follow, why. */
export interface OpenedTab {
  actionId: string | null;
  url: string;
  playedInPlace: boolean;
  notFollowed?: string;
}

export interface TabWatcher {
  /** Before a step's verb: what opens is that action's until `disarm`. */
  arm(actionId: string): void;
  /** After the verb: the tabs it opened, in order, as records the walk may
   *  mark played. */
  disarm(): OpenedTab[];
  /** Every tab that opened, in order. */
  opened(): OpenedTab[];
  /** Stops listening. */
  stop(): void;
}

export function createTabWatcher(cdp: CdpSession): TabWatcher {
  const opened: OpenedTab[] = [];
  let armed: { actionId: string; from: number } | null = null;
  const off = cdp.on("Page.windowOpen", (params) => {
    opened.push({
      actionId: armed?.actionId ?? null,
      url: String(params.url ?? ""),
      playedInPlace: false,
    });
  });
  return {
    arm(actionId) {
      armed = { actionId, from: opened.length };
    },
    disarm() {
      const step = armed;
      armed = null;
      return step === null ? [] : opened.slice(step.from);
    },
    opened: () => opened.map((tab) => ({ ...tab })),
    stop: off,
  };
}

/** An address without its query or fragment, which can carry a token: how
 *  a stop's note names a page. */
export function pageOf(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url);
    return `${protocol}//${host}${pathname}`;
  } catch {
    // Not an address: named as the page gave it.
    return url;
  }
}

/** The `twoTabsOpened` note: the tabs a step opened at once, by address. */
export function twoTabsNote(urls: readonly string[]): string {
  return `a step opened ${urls.length} tabs at once (${urls.map(pageOf).join(", ")}); the first played in the recorded tab, and the next target is not on its page`;
}
