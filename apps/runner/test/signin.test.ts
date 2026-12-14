// apps/runner/test/signin.test.ts
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createSessionStore,
  type SessionFile,
} from "../src/executor/sessions.js";
import { signin } from "../src/signin.js";
import { type LoginApp, serveLoginApp, sessionFor } from "./login-app.js";

let app: LoginApp;
let home: string;
beforeAll(async () => {
  app = await serveLoginApp();
}, 30_000);
beforeEach(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true });
  home = await mkdtemp(join(tmpdir(), "demoman-signin-"));
});
afterAll(async () => {
  await app.close();
  await rm(home, { recursive: true, force: true });
});

/** signin's output, collected; a line asking for the sign-in releases the
 *  fixture's `?auto=1` form, so it submits only after signin read the page. */
function collect(lines: string[]) {
  return (l: string) => {
    lines.push(l);
    if (l.includes("press Enter here")) app.releaseSignIn();
  };
}

/** Enter, pressed once `ready` says so: never a fixed sleep. */
function enterWhen(ready: () => boolean) {
  let stop = false;
  return () => ({
    done: (async () => {
      const giveUp = Date.now() + 30_000;
      while (!stop && !ready()) {
        if (Date.now() > giveUp) throw new Error("the fixture never signed in");
        await new Promise((r) => setTimeout(r, 50));
      }
    })(),
    cancel: () => {
      stop = true;
    },
  });
}

it("records the sign-in page, saves the session, verifies it, and exits 0", async () => {
  const lines: string[] = [];
  const before = app.signIns();
  const code = await signin(`${app.url}/app?auto=1`, {
    home,
    headless: true,
    out: collect(lines),
    // The fixture's /login?auto=1 submits itself; Enter once it has.
    enter: enterWhen(() => app.signIns() > before),
  });
  expect(code, lines.join("\n")).toBe(0);
  const path = createSessionStore(home).pathOf("localhost");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const file = JSON.parse(await readFile(path, "utf8"));
  expect(file.signInUrl).toBe(`${app.url}/login`);
  // The marker is the dashboard's, none of the sign-in page's.
  expect(file.signedInMarker).toEqual(
    expect.arrayContaining(["Dashboard", "Next", "Sign out"]),
  );
  expect(file.signedInMarker).not.toContain("Sign in");
  expect(file.state.cookies.map((c: { value: string }) => c.value)).toContain(
    app.validCookie(),
  );
  expect(lines.at(-1)).toBe(`Signed in to localhost; saved ${path}`);
}, 120_000);

it("saves and checks a sign-in an app keeps only in sessionStorage", async () => {
  // MSAL.js's default: the token lives in sessionStorage, and no cookie
  // says signed in. The sign-in page submits once signin has read it.
  let released = false;
  let shown = 0;
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/may") {
      res.end(released ? "yes" : "no");
      released = false;
      return;
    }
    if (path === "/shown") {
      shown += 1;
      res.end();
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(
      path === "/login"
        ? `<!doctype html><title>Sign in</title><main><h1>Sign in</h1><input type="password"><button>Sign in</button></main><script>
            const poll = async () => {
              if ((await (await fetch("/may")).text()) !== "yes") return setTimeout(poll, 50);
              sessionStorage.setItem("msal.token", "t");
              location.replace("/app");
            };
            poll();
          </script>`
        : `<!doctype html><title>App</title><body><script>
            if (sessionStorage.getItem("msal.token") !== "t") location.replace("/login");
            else { document.body.innerHTML = "<h1>Dashboard</h1><button>Sign out</button>"; fetch("/shown"); }
          </script></body>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const lines: string[] = [];
    const code = await signin(`${url}/app`, {
      home,
      headless: true,
      out: (l) => {
        lines.push(l);
        if (l.includes("press Enter here")) released = true;
      },
      enter: enterWhen(() => shown > 0),
    });
    expect(code, lines.join("\n")).toBe(0);
    const file = JSON.parse(
      await readFile(createSessionStore(home).pathOf("localhost"), "utf8"),
    );
    // The premise: nothing but sessionStorage could have signed it in.
    expect(file.state.cookies).toEqual([]);
    expect(file.state.origins).toEqual([
      {
        origin: url,
        localStorage: [],
        sessionStorage: [{ name: "msal.token", value: "t" }],
      },
    ]);
    expect(file.signedInMarker).toEqual(
      expect.arrayContaining(["Dashboard", "Sign out"]),
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
}, 120_000);

it("saves on the window closing, as on Enter", async () => {
  const lines: string[] = [];
  const before = app.signIns();
  let launches = 0;
  const code = await signin(`${app.url}/app?auto=1`, {
    home,
    headless: true,
    out: collect(lines),
    enter: () => ({
      done: new Promise<void>(() => undefined),
      cancel: () => undefined,
    }),
    launchFn: async (o) => {
      const { launch } = await import("../src/launch.js");
      const launched = await launch(o);
      launches += 1;
      // Only the first launch is the signing-in window; the second is the
      // verify browser, which must never be closed.
      if (launches === 1) {
        void (async () => {
          while (app.signIns() <= before)
            await new Promise((r) => setTimeout(r, 50));
          await launched.page.waitForURL(`${app.url}/app`);
          await launched.page.close();
        })();
      }
      return launched;
    },
  });
  expect(code, lines.join("\n")).toBe(0);
  expect(launches, "the window and the verify browser").toBe(2);
  expect(lines.join("\n")).not.toContain("could not be read");
}, 120_000);

it("says it is not signed in, and exits 1, when Enter comes before any sign-in", async () => {
  const lines: string[] = [];
  const code = await signin(`${app.url}/app`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(code).toBe(1);
  expect(lines.at(-1)).toBe(
    `demoman signin: saved ${createSessionStore(home).pathOf("localhost")}, but ${app.url}/app still lands on ${app.url}/login?return_to=%2Fapp: not signed in`,
  );
}, 120_000);

// Final review 3: an app that shows its sign-in form at the URL asked for,
// with no redirect, has no other page to recognise; the sign-in is verified
// by the password field going away there.
it("signs in to an app whose sign-in form is the page asked for", async () => {
  const lines: string[] = [];
  const before = app.signIns();
  const code = await signin(`${app.url}/inplace?auto=1`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => app.signIns() > before),
  });
  // Premise: it asked for a sign-in (the form was there) and one happened.
  expect(lines.join("\n")).toContain("Sign in to localhost in the window");
  expect(app.signIns()).toBeGreaterThan(before);
  expect(code, lines.join("\n")).toBe(0);
  const file = JSON.parse(
    await readFile(createSessionStore(home).pathOf("localhost"), "utf8"),
  );
  expect(file.signInUrl).toBeNull();
  expect(file.signedInMarker).toEqual(["Dashboard"]);
}, 120_000);

// A passwordless wall (SSO buttons) at the page asked for: no redirect and
// no password field, so only the marker signin keeps tells it apart.
it("keeps a signed-in marker that refuses an in-place passwordless wall", async () => {
  const lines: string[] = [];
  const before = app.signIns();
  const code = await signin(`${app.url}/sso?auto=1`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => app.signIns() > before),
  });
  // Premise: signin saw no sign-in page, and a sign-in happened.
  expect(lines.join("\n")).toContain("opened with no sign-in page");
  expect(app.signIns()).toBeGreaterThan(before);
  expect(code, lines.join("\n")).toBe(0);
  const saved = (await createSessionStore(home).read()).files;
  expect(saved.map((f) => f.signedInMarker)).toEqual([
    ["Acme", "Orders", "Sign out"],
  ]);
  const { launch } = await import("../src/launch.js");
  const { readLandingFacts, startVerdict, landingVerdict } = await import(
    "../src/executor/landing.js"
  );
  const browser = await launch({ headless: true });
  try {
    const at = `${app.url}/sso`;
    await browser.page.goto(at);
    const wall = await readLandingFacts(browser.page, at);
    // Premise: the wall is in place, with no password field, and the sign-in
    // page rules alone let it through.
    expect(wall.landedUrl).toBe(at);
    expect(wall.passwordFieldVisible).toBe(false);
    expect(landingVerdict(wall, saved, "demoman signin").kind).toBe("go");
    const refused = startVerdict(wall, saved, "demoman signin");
    expect(refused.kind, JSON.stringify(refused)).toBe("signedOut");
    expect(refused.kind === "signedOut" && refused.detail).toContain(
      "shows none of the 3 headings, links and buttons",
    );
    // Positive control: the same page signed in goes.
    await browser.context.setStorageState(
      saved[0]?.state as Parameters<typeof browser.context.setStorageState>[0],
    );
    await browser.page.goto(at);
    const app2 = await readLandingFacts(browser.page, at);
    expect(startVerdict(app2, saved, "demoman signin").kind).toBe("go");
  } finally {
    await browser.close();
  }
}, 120_000);

it("saves with no marker, saying why, when the page looks the same signed in and signed out", async () => {
  const lines: string[] = [];
  const code = await signin(`${app.url}/goodbye`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(code, lines.join("\n")).toBe(0);
  expect(lines.at(-1)).toBe(
    `Signed in to localhost; saved ${createSessionStore(home).pathOf("localhost")}, but with no signed-in marker: ${app.url}/goodbye shows the same headings, links and buttons signed in as in a signed-out browser, so a run cannot tell it from a sign-in wall; give signin a page only a signed-in browser shows (the app's home, say)`,
  );
  // Saved without a marker: a run says it was not checked for one.
  const [file] = (await createSessionStore(home).read()).files;
  expect(file?.signedInMarker).toBeUndefined();
}, 120_000);

// Final review 4: a sign-in page reached from script after `load`, not by
// an HTTP redirect, is still the sign-in page.
it("records a sign-in page the app sends the browser to from script", async () => {
  const lines: string[] = [];
  const before = app.signIns();
  const code = await signin(`${app.url}/late?auto=1`, {
    home,
    headless: true,
    out: collect(lines),
    // Enter at once if signin missed the sign-in page: the failure then
    // arrives as its own output rather than as a wait that never ends.
    enter: enterWhen(
      () =>
        app.signIns() > before ||
        lines.some((l) => l.includes("may already be signed in")),
    ),
  });
  expect(code, lines.join("\n")).toBe(0);
  expect(lines.join("\n")).not.toContain("may already be signed in");
  const file = JSON.parse(
    await readFile(createSessionStore(home).pathOf("localhost"), "utf8"),
  );
  expect(file.signInUrl).toBe(`${app.url}/login`);
}, 120_000);

it("does not say signed in when the app sends the check to sign-in from script", async () => {
  const lines: string[] = [];
  const code = await signin(`${app.url}/late`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(code, lines.join("\n")).toBe(1);
  expect(lines.at(-1)).toBe(
    `demoman signin: saved ${createSessionStore(home).pathOf("localhost")}, but ${app.url}/late still lands on ${app.url}/login?return_to=%2Flate: not signed in`,
  );
}, 120_000);

it("refuses what is not an http(s) URL with exit 2", async () => {
  const lines: string[] = [];
  expect(
    await signin("file:///etc/hosts", {
      home,
      out: collect(lines),
      enter: enterWhen(() => true),
    }),
  ).toBe(2);
  expect(lines[0]).toContain("not an http(s) URL");
});

it("names the install command when the browser is missing", async () => {
  const lines: string[] = [];
  const code = await signin(`${app.url}/app`, {
    home,
    headless: true,
    executablePath: "/nonexistent/chrome",
    installCommand: "npx demoman@9.9.9 setup",
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(code).toBe(1);
  expect(lines.join("\n")).toContain("npx demoman@9.9.9 setup");
});

it("keeps the session file when it says not signed in", async () => {
  const lines: string[] = [];
  await signin(`${app.url}/app`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  const path = createSessionStore(home).pathOf("localhost");
  expect((await stat(path)).isFile(), lines.join("\n")).toBe(true);
});

/** A manual session for localhost, saved before the sign-in under test. Its
 *  state is empty: these tests ask what happens to the file, not whether it
 *  was signed in. */
const earlierSession = (): SessionFile => ({
  sessionVersion: 1,
  site: "localhost",
  savedAt: "2026-11-01T00:00:00.000Z",
  refreshedAt: null,
  startUrl: `${app.url}/app`,
  signInUrl: `${app.url}/login`,
  state: { cookies: [], origins: [] },
});

// The check comes before the save, so a signed-out verdict never
// replaces the site's earlier session file.
it("leaves an earlier session file byte-for-byte when the new one is not signed in", async () => {
  const path = await createSessionStore(home).save(earlierSession());
  const before = await readFile(path, "utf8");
  const lines: string[] = [];
  const code = await signin(`${app.url}/app`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(code, lines.join("\n")).toBe(1);
  expect(await readFile(path, "utf8")).toBe(before);
  expect(lines.at(-1)).toBe(
    `demoman signin: not saved, so the earlier session in ${path} is kept: ${app.url}/app still lands on ${app.url}/login?return_to=%2Fapp: not signed in. To save this sign-in anyway, remove ${path} and run demoman signin again`,
  );
}, 120_000);

// A check that could not run is a failed check too: the earlier file stays,
// and the answer says why and how to save this sign-in anyway (found in
// review).
it("keeps an earlier session, naming the way past it, when the check browser will not start", async () => {
  const path = await createSessionStore(home).save(earlierSession());
  const before = await readFile(path, "utf8");
  const lines: string[] = [];
  let launches = 0;
  const code = await signin(`${app.url}/app`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
    launchFn: async (o) => {
      launches += 1;
      if (launches === 2) throw new Error("no browser for the check");
      const { launch } = await import("../src/launch.js");
      return launch(o);
    },
  });
  expect(code, lines.join("\n")).toBe(1);
  expect(launches, "the window, then the check that would not start").toBe(2);
  expect(await readFile(path, "utf8")).toBe(before);
  expect(lines.at(-1)).toBe(
    `demoman signin: not saved, so the earlier session in ${path} is kept: a browser to check it would not start. To save this sign-in anyway, remove ${path} and run demoman signin again`,
  );
}, 120_000);

it("fails, naming the sign-in page itself, when given the sign-in page", async () => {
  const lines: string[] = [];
  const code = await signin(`${app.url}/login`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(code, lines.join("\n")).toBe(1);
  expect(lines.at(-1)).toBe(
    `demoman signin: saved ${createSessionStore(home).pathOf("localhost")}, but ${app.url}/login still lands on ${app.url}/login: not signed in — give signin a page behind the login (the app's home, say), not the sign-in page itself`,
  );
}, 120_000);

it("says when the page could not be checked for a sign-in form", async () => {
  const lines: string[] = [];
  await signin(`${app.url}/hostile`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(lines.join("\n")).toContain("could not be checked for a sign-in form");
}, 120_000);

it("saves a good sign-in with no marker, saying why, when the signed-out page cannot be read", async () => {
  // Signed in already: the window loads this session, so Enter is enough.
  await createSessionStore(home).save({
    ...sessionFor(app, app.validCookie()),
    startUrl: `${app.url}/hostile-signed-out`,
    signInUrl: null,
  });
  const lines: string[] = [];
  const code = await signin(`${app.url}/hostile-signed-out`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  // Premise: the window found the page signed in.
  expect(lines.join("\n")).toContain("opened with no sign-in page");
  expect(code, lines.join("\n")).toBe(0);
  const path = createSessionStore(home).pathOf("localhost");
  const last = lines.at(-1) ?? "";
  expect(last).toMatch(
    `Signed in to localhost; saved ${path}, but with no signed-in marker: ${app.url}/hostile-signed-out could not be read in a signed-out browser (`,
  );
  expect(last.startsWith("Signed in to localhost;"), last).toBe(true);
  expect(last).toContain("hostile page");
  const [file] = (await createSessionStore(home).read()).files;
  expect(file?.signedInMarker).toBeUndefined();
}, 120_000);

it("carries on from a fresh browser when the saved sessions cannot be loaded", async () => {
  const bad: SessionFile = {
    sessionVersion: 1,
    site: "example.org",
    savedAt: "2026-10-15T10:00:00.000Z",
    refreshedAt: null,
    startUrl: "https://example.org/",
    signInUrl: null,
    state: {
      cookies: [
        {
          name: "a",
          value: "b",
          domain: "example.org",
          path: "/",
          expires: -1,
          httpOnly: false,
          secure: false,
          sameSite: "Sometimes" as unknown as "Lax",
        },
      ],
      origins: [],
    },
  };
  await createSessionStore(home).save(bad);
  const lines: string[] = [];
  const before = app.signIns();
  const code = await signin(`${app.url}/app?auto=1`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => app.signIns() > before),
  });
  expect(code, lines.join("\n")).toBe(0);
  expect(lines.join("\n")).toContain("could not be loaded");
}, 120_000);

it("never copies an account's signInUrl into the site's manual session", async () => {
  const store = createSessionStore(home);
  await store.save({
    sessionVersion: 1,
    site: "localhost",
    savedAt: "2026-10-15T10:00:00.000Z",
    refreshedAt: null,
    startUrl: "http://localhost:4000/app",
    signInUrl: "http://localhost:4000/account-login",
    account: { origin: "http://localhost:4000", name: "seller" },
    state: { cookies: [], origins: [] },
  });
  // Premise: the only saved file for the site is the account's, with a sign-in page.
  const premise = await store.read();
  expect(premise.files.map((f) => [f.account?.name, f.signInUrl])).toEqual([
    ["seller", "http://localhost:4000/account-login"],
  ]);
  const lines: string[] = [];
  // /hostile cannot be checked, so signin keeps an existing manual signInUrl:
  // there is none, so it must be null, not the account's.
  await signin(`${app.url}/hostile`, {
    home,
    headless: true,
    out: collect(lines),
    enter: enterWhen(() => true),
  });
  expect(lines.join("\n")).toContain("could not be checked for a sign-in form");
  const manual = JSON.parse(await readFile(store.pathOf("localhost"), "utf8"));
  expect(manual.signInUrl, lines.join("\n")).toBeNull();
}, 120_000);

it("refuses Windows x64 while it is being built, launching nothing", async () => {
  const lines: string[] = [];
  let launches = 0;
  const code = await signin(`${app.url}/app`, {
    home,
    out: (l) => lines.push(l),
    enter: () => ({
      done: new Promise(() => undefined),
      cancel: () => undefined,
    }),
    platform: "win32",
    arch: "x64",
    env: {},
    launchFn: async () => {
      launches += 1;
      throw new Error("launched");
    },
  });
  expect(code).toBe(1);
  // The premise: the launch stub is what a window would have used.
  expect(launches).toBe(0);
  expect(lines.join("\n")).toContain("Demoman does not record on Windows yet");
});

// SSH into a Linux box: a window cannot open, so signin says so at once,
// naming the way that needs none, and never waits on a window.
it("refuses on a Linux machine with no display, launching nothing", async () => {
  const lines: string[] = [];
  let launches = 0;
  const code = await signin(`${app.url}/app`, {
    home,
    out: (l) => lines.push(l),
    enter: () => ({
      done: new Promise(() => undefined),
      cancel: () => undefined,
    }),
    platform: "linux",
    arch: "x64",
    env: {},
    launchFn: async () => {
      launches += 1;
      throw new Error("launched");
    },
  });
  expect(code).toBe(1);
  expect(launches).toBe(0);
  expect(lines.join("\n")).toContain("DISPLAY and WAYLAND_DISPLAY are unset");
  expect(lines.join("\n")).toContain("demoman signin --account <name>");
});
