import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readLandingFacts } from "../src/executor/landing.js";
import { createSessionLoader } from "../src/executor/session-loader.js";
import { withSessionStorage } from "../src/executor/session-storage.js";
import {
  createSessionStore,
  type SessionFile,
} from "../src/executor/sessions.js";
import { launch } from "../src/launch.js";

let home: string;
let browser: Awaited<ReturnType<typeof launch>>;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "demoman-loader-"));
  browser = await launch({ headless: true });
}, 30_000);
afterAll(async () => {
  await browser.close();
  await rm(home, { recursive: true, force: true });
});

const file = (name: string, value: string): SessionFile => ({
  sessionVersion: 1,
  site: "localhost",
  savedAt: "2026-10-15T09:00:00.000Z",
  refreshedAt: null,
  startUrl: "http://localhost:4000/a",
  signInUrl: "http://localhost:4000/login",
  account: { origin: "http://localhost:4000", name },
  state: {
    cookies: [
      {
        name: "sid",
        value,
        domain: "localhost",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ],
    origins: [],
  },
});

it("loads the chosen account's cookie, and switches when the choice changes", async () => {
  const store = createSessionStore(home);
  await store.save(file("seller", "s1"));
  await store.save(file("customer", "c1"));
  const loader = createSessionLoader(store, () => {});
  const site = { site: "localhost", origin: "http://localhost:4000" };
  const sid = async () =>
    (await browser.context.cookies()).find((c) => c.name === "sid")?.value;
  expect(
    (await loader.load(browser.context, { ...site, name: "seller" })).ok,
  ).toBe(true);
  expect(await sid()).toBe("s1");
  // Same files, another choice: the stamp differs, so it loads again.
  await loader.load(browser.context, { ...site, name: "customer" });
  expect(await sid()).toBe("c1");
});

it("drops an IndexedDB database Playwright saved without a key, says so, and loads the rest", async () => {
  const store = createSessionStore(await mkdtemp(join(home, "idb-")));
  const saved = file("seller", "s2");
  // As Playwright 1.62.1 saves Actual Budget's file blocks: keys -1, 0, 1,
  // with the 0 lost. A variable, since Playwright's types leave IndexedDB out.
  const origin = {
    origin: "http://localhost:4001",
    localStorage: [{ name: "kept", value: "yes" }],
    indexedDB: [
      {
        name: "blocks",
        version: 1,
        stores: [
          {
            name: "data",
            autoIncrement: false,
            records: [
              { key: -1, value: "a" },
              { value: "b" },
              { key: 1, value: "c" },
            ],
            indexes: [],
          },
        ],
      },
    ],
  };
  saved.state.origins = [origin];
  // The premise: the browser refuses this state whole.
  await expect(browser.context.setStorageState(saved.state)).rejects.toThrow(
    /out-of-line keys/,
  );
  await store.save(saved);
  const lines: string[] = [];
  const loaded = await createSessionLoader(store, (l) => lines.push(l)).load(
    browser.context,
    { site: "localhost", origin: "http://localhost:4000", name: "seller" },
  );
  expect(loaded).toMatchObject({ ok: true });
  expect(
    (await browser.context.cookies()).find((c) => c.name === "sid")?.value,
  ).toBe("s2");
  expect(
    (await browser.context.storageState()).origins.find(
      (o) => o.origin === "http://localhost:4001",
    )?.localStorage,
  ).toEqual([{ name: "kept", value: "yes" }]);
  expect(lines).toEqual([
    expect.stringMatching(/http:\/\/localhost:4001.*"blocks"/),
  ]);
});

// An app whose own script reads its token as the page is parsed: the title
// says what sessionStorage held before any of the app's code ran.
const APP = "http://sessionstorage.test";
const withToken = (
  name: string,
  sessionStorage: { name: string; value: string }[],
): SessionFile => {
  const f = file(name, "s3");
  // A variable, since Playwright's types leave sessionStorage out.
  const origin = { origin: APP, localStorage: [], sessionStorage };
  f.state.origins = [origin];
  return f;
};

it("restores an origin's saved sessionStorage before the page's scripts, once per tab per load", async () => {
  await browser.context.route(`${APP}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>t</title><script>document.title = sessionStorage.getItem("token") ?? "none"</script>`,
    }),
  );
  const store = createSessionStore(await mkdtemp(join(home, "ss-")));
  await store.save(withToken("seller", [{ name: "token", value: "t1" }]));
  await store.save(file("customer", "c3"));
  const loader = createSessionLoader(store, () => {});
  const site = { site: "localhost", origin: "http://localhost:4000" };
  expect(
    await loader.load(browser.context, { ...site, name: "seller" }),
  ).toMatchObject({ ok: true });
  const page = await browser.context.newPage();
  await page.goto(`${APP}/a`);
  expect(await page.title()).toBe("t1");
  // What the app does to it stands for the rest of the load, as a cookie's
  // would: a sign-out that clears the token is not undone on the next page.
  await page.evaluate(() => sessionStorage.removeItem("token"));
  await page.goto(`${APP}/b`);
  expect(await page.title()).toBe("none");
  // The next load (the next run) starts from the saved session again.
  loader.forget();
  await loader.load(browser.context, { ...site, name: "seller" });
  await page.goto(`${APP}/c`);
  expect(await page.title()).toBe("t1");
  // What a save reads back is the app's own, never the restore's mark.
  const saved = await withSessionStorage(
    { cookies: [], origins: [] },
    browser.context.pages(),
  );
  expect(saved).toEqual({
    state: {
      cookies: [],
      origins: [
        {
          origin: APP,
          localStorage: [],
          sessionStorage: [{ name: "token", value: "t1" }],
        },
      ],
    },
    unread: [],
  });
  // Another choice holds none: a new tab gets nothing, and the tab kept
  // from the last load (as a run's stage tab is) is cleared, not left
  // signed in as the last choice.
  await loader.load(browser.context, { ...site, name: "customer" });
  const fresh = await browser.context.newPage();
  await fresh.goto(`${APP}/d`);
  expect(await fresh.title()).toBe("none");
  await page.goto(`${APP}/e`);
  expect(await page.title()).toBe("none");
  await page.close();
  await fresh.close();
  await browser.context.unroute(`${APP}/**`);
});

it("names a restore the page refuses, where the landing check reads it", async () => {
  await browser.context.route(`${APP}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  const store = createSessionStore(await mkdtemp(join(home, "ss-big-")));
  // Past Chrome's per-origin quota (10 MiB): setItem throws in the page.
  await store.save(
    withToken("seller", [{ name: "big", value: "x".repeat(11_000_000) }]),
  );
  const loaded = await createSessionLoader(store, () => {}).load(
    browser.context,
    { site: "localhost", origin: "http://localhost:4000", name: "seller" },
  );
  expect(loaded).toMatchObject({ ok: true });
  const page = await browser.context.newPage();
  await page.goto(`${APP}/`);
  // The premise: the page did refuse it.
  expect(await page.evaluate(() => sessionStorage.getItem("big"))).toBeNull();
  const facts = await readLandingFacts(page, `${APP}/`);
  expect(facts.sessionStorageRefused).toMatch(/quota/i);
  await page.close();
  await browser.context.unroute(`${APP}/**`);
}, 60_000);
