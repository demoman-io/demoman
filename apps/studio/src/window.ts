import { join } from "node:path";
import {
  type BrowserFailure,
  classifyLaunchError,
  PLATFORM_OVERRIDE_SAID,
  recorderPlatform,
  visibleWindowRefusal,
} from "@demoman/runner/studio";
import type { Refusal } from "@demoman/studio-protocol";
import { type BrowserContext, chromium, type Page } from "playwright";
import type { EventHub } from "./events.js";
import { messageOf } from "./files.js";
import { pagePathFor } from "./paths.js";

export interface StudioWindow {
  /** Opens the studio on `takeId`'s editor (the library without one), or
   *  sends a live window there. Answers the page's path; a window that could
   *  not be opened, moved there or brought forward is refused. */
  open(target: {
    takeId?: string;
    project?: string;
  }): Promise<{ ok: true; path: string } | Refusal>;
  /** Called each time the last page the person can see closes. */
  onAllClosed(fn: () => void): void;
  close(): Promise<void>;
}

/** The profile the studio's browser keeps between starts. */
export const studioProfileDir = (home: string): string =>
  join(home, "profiles", "studio");

export type LaunchOptions = NonNullable<
  Parameters<typeof chromium.launchPersistentContext>[1]
>;
/** `chromium.launchPersistentContext`, or a test's stand-in. */
export type LaunchContext = (
  userDataDir: string,
  options: LaunchOptions,
) => Promise<BrowserContext>;

/** How long a window Demoman asked for may take to appear. */
const PAGE_WAIT_MS = 10_000;

/** A failure to open the Studio's window: the browser is missing, did not
 *  come up, or `recorderPlatform` refused this machine before any launch. */
type WindowFailure = BrowserFailure & {
  reason: "browserMissing" | "windowDidNotOpen" | "unsupportedPlatform";
};

const STOPPING: WindowFailure = {
  ok: false,
  reason: "windowDidNotOpen",
  detail: "the Studio is stopping, so no window opens",
};

type Started =
  | { ok: true; context: BrowserContext; launched: boolean }
  | WindowFailure;

/**
 * The studio's browser: a persistent Chromium context launched on the first
 * `open`, whose first window is an app window (`--app=`) sent to an entry link.
 * Every page in it is the person's: exports render in a headless browser of
 * their own (serve.ts), so nothing Demoman works in appears on screen.
 */
export function createStudioWindow(o: {
  home: string;
  origin: string;
  /** A fresh entry URL with a single-use ticket (ruling R12). It reaches
   *  the browser only through Playwright's pipe, never its argv, which any
   *  local user can read and race the window to redeem. */
  entryUrl: (takeId?: string, project?: string) => string;
  events: Pick<EventHub, "send" | "size">;
  executablePath?: string;
  headless?: boolean;
  log: (line: string) => void;
  /** Tests: a context that is not a browser. */
  launchContext?: LaunchContext;
  /** Tests: how long a window may take to appear (10 s). */
  pageWaitMs?: number;
  /** The machine the window opens on; `process` unless a test stands in. */
  host?: { platform: string; arch: string; env: NodeJS.ProcessEnv };
}): StudioWindow {
  const { log } = o;
  const pageWaitMs = o.pageWaitMs ?? PAGE_WAIT_MS;
  const launchContext: LaunchContext =
    o.launchContext ??
    ((dir, options) => chromium.launchPersistentContext(dir, options));
  let context: BrowserContext | null = null;
  let starting: Promise<Started> | null = null;
  let closed = false;
  /** Whether the person had a page open at the last count. */
  let hadViewer = false;
  const listeners: (() => void)[] = [];

  const livePages = (): Page[] =>
    context === null ? [] : context.pages().filter((p) => !p.isClosed());

  /** Fires `onAllClosed` once per change from some window to none. */
  const count = (): void => {
    if (livePages().length > 0) {
      hadViewer = true;
      return;
    }
    if (!hadViewer) return;
    hadViewer = false;
    for (const fn of listeners) fn();
  };

  const watch = (ctx: BrowserContext): void => {
    const onPage = (page: Page) => {
      page.on("close", () => count());
      // The editor's preview line (what playback drew, at what bitmap, at
      // what cost) reaches studio.log, so a soft preview on the person's own
      // machine can be read without opening DevTools.
      page.on("console", (message) => {
        const text = message.text();
        if (text.startsWith("[demoman] preview:")) log(`studio: ${text}`);
      });
    };
    for (const page of ctx.pages()) onPage(page);
    ctx.on("page", (page) => {
      onPage(page);
      count();
    });
    ctx.on("close", () => {
      // The person quit the browser: every window is gone at once.
      if (context === ctx) context = null;
      count();
    });
  };

  /** The context, launched when there is none, with a blank app window. */
  function ensure(): Promise<Started> {
    if (closed) return Promise.resolve(STOPPING);
    if (context !== null) {
      return Promise.resolve({ ok: true, context, launched: false });
    }
    starting ??= launch().finally(() => {
      starting = null;
    });
    return starting;
  }

  async function launch(): Promise<Started> {
    let ctx: BrowserContext;
    try {
      ctx = await launchContext(studioProfileDir(o.home), {
        headless: o.headless ?? false,
        ...(o.executablePath === undefined
          ? {}
          : { executablePath: o.executablePath }),
        viewport: null,
        args: [
          // Blank: argv is readable by any local user, so the entry link
          // goes to the window afterwards, through the pipe (`enter`).
          "--app=about:blank",
          // A fresh macOS profile otherwise asks the login keychain for
          // "Chrome Safe Storage" in a modal prompt (CLAUDE.md).
          "--use-mock-keychain",
          "--password-store=basic",
        ],
        // Playwright opens a persistent context on about:blank; with an app
        // window that would be a second, blank window the person did not
        // ask for, and one that kept the studio alive after they closed it.
        ignoreDefaultArgs: ["about:blank"],
        // runServe's own SIGTERM/SIGINT handlers close the browser, after
        // telling the pages the studio is stopping.
        handleSIGTERM: false,
        handleSIGINT: false,
      });
    } catch (error) {
      return classifyLaunchError(error);
    }
    if (closed) {
      // close() ran while the browser was starting, and it is terminal.
      await ctx.close().catch((error: unknown) => {
        log(
          `studio: a browser started during shutdown would not close (${messageOf(error)})`,
        );
      });
      return STOPPING;
    }
    context = ctx;
    watch(ctx);
    return { ok: true, context: ctx, launched: true };
  }

  /** The app window a launch with `--app` opened: Chrome opens it itself. */
  async function appWindow(): Promise<Page | null> {
    const deadline = Date.now() + pageWaitMs;
    for (;;) {
      const page = livePages()[0];
      if (page !== undefined) return page;
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const didNotOpen = (detail: string): Refusal => ({
    reason: "windowDidNotOpen",
    detail,
  });

  /** Sends `page` through a fresh entry link. A door that refused it (a
   *  ticket spent by someone else) throws: the window shows "link expired". */
  async function enter(
    page: Page,
    takeId?: string,
    project?: string,
  ): Promise<void> {
    const response = await page.goto(o.entryUrl(takeId, project));
    if (response && !response.ok()) {
      throw new Error(`the Studio answered ${response.status()}`);
    }
  }

  // One open at a time: a second one's goto would interrupt the first's
  // entry into the same window, which then answers windowDidNotOpen.
  let opening: Promise<unknown> = Promise.resolve();

  return {
    open(target) {
      const next = opening.then(() => openNow(target));
      opening = next.catch(() => undefined);
      return next;
    },

    onAllClosed(fn) {
      listeners.push(fn);
    },

    async close() {
      closed = true;
      const pending = starting;
      if (pending !== null) await pending;
      const ctx = context;
      context = null;
      if (ctx !== null) await ctx.close();
    },
  };

  async function openNow(
    target: Parameters<StudioWindow["open"]>[0],
  ): ReturnType<StudioWindow["open"]> {
    const host = o.host ?? process;
    const recorder = recorderPlatform(host.platform, host.arch, host.env);
    if (!recorder.ok) {
      return { reason: recorder.reason, detail: recorder.detail };
    }
    if (recorder.overridden === true) log(`studio: ${PLATFORM_OVERRIDE_SAID}`);
    const noWindow =
      o.headless === true
        ? null
        : visibleWindowRefusal(host.platform, host.env);
    if (noWindow !== null)
      return { reason: "windowDidNotOpen", detail: noWindow };
    const path = pagePathFor(target.takeId, target.project);
    const got = await ensure();
    if (!got.ok) return { reason: got.reason, detail: got.detail };

    if (got.launched) {
      const page = await appWindow();
      if (page === null) {
        return didNotOpen(
          `the Studio's browser started, but its window did not appear within ${pageWaitMs / 1000} s`,
        );
      }
      try {
        await enter(page, target.takeId, target.project);
      } catch (error) {
        return didNotOpen(
          `the Studio's window opened but could not be sent to ${path} (${messageOf(error)})`,
        );
      }
      count();
      return { ok: true, path };
    }

    const live = livePages()[0];
    if (live !== undefined) {
      const listening = o.events.size() > 0;
      // Neither a take nor a project, and a page listening: the window
      // stays where it is. With nobody listening it is re-entered below,
      // which repairs an expired link or a dead stream.
      if (
        listening &&
        target.takeId === undefined &&
        target.project === undefined
      ) {
        // sends nothing
      } else if (listening) {
        // The page navigates itself after its owed writes (Task 12); a
        // server-side goto could drop an edit still being saved.
        o.events.send({ type: "open", path });
      } else {
        // No page is listening, so no editor holds a write this could
        // drop (one still loading has none yet): navigated from here,
        // through an entry link, so its cookie is set whatever it held.
        try {
          await enter(live, target.takeId, target.project);
        } catch (error) {
          return didNotOpen(
            `the Studio's window could not be sent to ${path} (${messageOf(error)})`,
          );
        }
      }
      try {
        await live.bringToFront();
      } catch (error) {
        return didNotOpen(
          `the Studio's window was sent to ${path} but could not be brought forward (${messageOf(error)})`,
        );
      }
      return { ok: true, path };
    }

    // The browser is running and the person closed every window (during
    // a drain). `--app` is a launch flag, so this is an ordinary window,
    // not an app window: it has an address bar and tabs.
    try {
      const page = await got.context.newPage();
      await enter(page, target.takeId, target.project);
    } catch (error) {
      return didNotOpen(
        `the Studio's window would not open: ${messageOf(error)}`,
      );
    }
    count();
    return { ok: true, path };
  }
}
