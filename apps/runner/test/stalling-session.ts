// apps/runner/test/stalling-session.ts
import type { BrowserContext, Page } from "playwright";
import type { BrowserSession } from "../src/executor/browser.js";

/** `session` whose nth stage's nth screenshot (both from 1) does as `shot`
 *  says: Chrome's own unanswered screenshot cannot be asked for. */
export function stallingSession(
  session: BrowserSession,
  shot: (stage: number, n: number) => "answer" | "hang" | "refuse",
) {
  const contexts: BrowserContext[] = [];
  const pages: Page[] = [];
  /** The stage of each screenshot left unanswered. */
  const hung: number[] = [];
  const stage: BrowserSession["stage"] = async () => {
    const got = await session.stage();
    if (!got.ok) return got;
    const nth = contexts.push(got.stage.context);
    pages.push(got.stage.page);
    const { cdp } = got.stage;
    let shots = 0;
    return {
      ok: true,
      stage: {
        ...got.stage,
        cdp: {
          ...cdp,
          on: cdp.on.bind(cdp),
          detach: cdp.detach.bind(cdp),
          send: (method, params, options) => {
            const does =
              method === "Page.captureScreenshot"
                ? shot(nth, ++shots)
                : "answer";
            if (does === "hang") {
              hung.push(nth);
              return new Promise(() => undefined);
            }
            if (does === "refuse")
              return Promise.reject(new Error("the second browser refused"));
            return cdp.send(method, params, options);
          },
        },
      },
    };
  };
  return { session: { ...session, stage }, contexts, pages, hung };
}
