import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clearBypassCookies,
  fileForLanding,
  fileIsForLanding,
  isDeploymentProtection,
  landingVerdict,
  readLandingFacts,
  sendProtectionBypass,
} from "../src/executor/landing.js";
import type { SessionFile } from "../src/executor/sessions.js";
import { launch } from "../src/launch.js";
import { type LoginApp, serveLoginApp } from "./login-app.js";
import {
  type ProtectedDeployment,
  serveProtectedDeployment,
} from "./vercel-deployment.js";

const CMD = "npx demoman signin";
const kl = (over: Partial<SessionFile> = {}): SessionFile => ({
  sessionVersion: 1,
  site: "kitchenlink.com",
  savedAt: "2026-10-14T09:00:00.000Z",
  refreshedAt: null,
  startUrl: "https://app.kitchenlink.com/",
  signInUrl: "https://app.kitchenlink.com/users/log-in?return_to=%2F",
  state: { cookies: [], origins: [] },
  ...over,
});

describe("landingVerdict", () => {
  it("stops on the recorded sign-in page, query and all, as an expired session", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://app.kitchenlink.com/orders",
        landedUrl:
          "https://app.kitchenlink.com/users/log-in?return_to=%2Forders",
        passwordFieldVisible: false,
        protectionPage: false,
      },
      [kl()],
      CMD,
    );
    expect(v.kind).toBe("signedOut");
    if (v.kind !== "signedOut") return;
    expect(v.detail).toContain(
      "app.kitchenlink.com sent this browser to /users/log-in",
    );
    expect(v.detail).toContain(
      "the session saved 2026-10-14 for kitchenlink.com has expired",
    );
    expect(v.detail).toContain(
      "Run `npx demoman signin https://app.kitchenlink.com/orders`",
    );
  });

  it("names a sign-in page without a token in its path", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://app.kitchenlink.com/orders",
        landedUrl:
          "https://app.kitchenlink.com/auth/verify/q3Xv9_Lk2mP-wR7tYb4NcA",
        passwordFieldVisible: true,
        protectionPage: false,
      },
      [kl()],
      CMD,
    );
    expect(v.kind).toBe("signedOut");
    if (v.kind !== "signedOut") return;
    expect(v.detail).toContain(
      "app.kitchenlink.com sent this browser to /auth/verify/redacted,",
    );
    expect(v.detail).not.toContain("q3Xv9");
  });

  it("counts an identity provider's recorded sign-in page, on another site, as an expired session", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://app.kitchenlink.com/orders",
        landedUrl: "https://accounts.google.com/v3/signin/identifier?y=2",
        passwordFieldVisible: false,
        protectionPage: false,
      },
      [
        kl({
          signInUrl: "https://accounts.google.com/v3/signin/identifier?x=1",
        }),
      ],
      CMD,
    );
    expect(v.kind).toBe("signedOut");
    if (v.kind !== "signedOut") return;
    expect(v.detail).toContain("has expired");
    expect(v.detail).toContain("for kitchenlink.com");
  });

  it("stops on a redirect to a password form for a site never signed in, and says so", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://shop.example.com/admin",
        landedUrl: "https://shop.example.com/login",
        passwordFieldVisible: true,
        protectionPage: false,
      },
      [kl()],
      CMD,
    );
    expect(v.kind).toBe("signedOut");
    if (v.kind !== "signedOut") return;
    expect(v.detail).toContain("no session was ever saved for example.com");
  });

  it("does not stop on a sign-up page asked for directly, password field and all", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://shop.example.com/signup",
        landedUrl: "https://shop.example.com/signup",
        passwordFieldVisible: true,
        protectionPage: false,
      },
      [],
      CMD,
    );
    expect(v).toEqual({
      kind: "go",
      site: "example.com",
      saved: false,
      startedElsewhere: false,
    });
  });

  it("films on, noting it, after a redirect to a page that is not a sign-in page", () => {
    const v = landingVerdict(
      {
        askedUrl: "http://app.kitchenlink.com/",
        landedUrl: "https://app.kitchenlink.com/en/",
        passwordFieldVisible: false,
        protectionPage: false,
      },
      [kl()],
      CMD,
    );
    expect(v).toEqual({
      kind: "go",
      site: "kitchenlink.com",
      saved: true,
      startedElsewhere: true,
    });
  });

  it("does not stop on the recorded sign-in page when the script asked for it", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://app.kitchenlink.com/users/log-in",
        landedUrl: "https://app.kitchenlink.com/users/log-in",
        passwordFieldVisible: true,
        protectionPage: false,
      },
      [kl()],
      CMD,
    );
    expect(v.kind).toBe("go");
  });

  // Review focus 1: a localhost session saved on one port does not vouch for
  // another app on another port.
  it("still stops a second local app's sign-in redirect when a session was saved for another port", () => {
    const v = landingVerdict(
      {
        askedUrl: "http://localhost:5173/app",
        landedUrl: "http://localhost:5173/login",
        passwordFieldVisible: true,
        protectionPage: false,
      },
      [
        kl({
          site: "localhost",
          startUrl: "http://localhost:4000/",
          signInUrl: "http://localhost:4000/users/log-in",
        }),
      ],
      CMD,
    );
    expect(v.kind).toBe("signedOut");
    if (v.kind !== "signedOut") return;
    expect(v.detail).toContain("does not sign it in");
    expect(v.detail).toContain("(at http://localhost:4000/)");
    expect(v.detail).not.toContain("has expired");
  });

  // Final review residual 2: an app that shows its sign-in form at the page
  // asked for, with no redirect.
  describe("a session whose sign-in form was shown in place", () => {
    const inPlace = kl({
      startUrl: "https://app.kitchenlink.com/",
      signInUrl: null,
    });
    const at = (url: string, passwordFieldVisible: boolean) => ({
      askedUrl: url,
      landedUrl: url,
      passwordFieldVisible,
      protectionPage: false,
    });

    it("stops its start page showing a password field as an expired session", () => {
      const v = landingVerdict(
        at("https://app.kitchenlink.com/", true),
        [inPlace],
        CMD,
      );
      if (v.kind !== "signedOut")
        throw new Error(`expected signedOut, got ${v.kind}`);
      expect(v.detail).toBe(
        "app.kitchenlink.com shows its sign-in form at /: the session saved 2026-10-14 for kitchenlink.com has expired. Run `npx demoman signin https://app.kitchenlink.com/`, then run again.",
      );
    });

    it("films its start page showing no password field", () => {
      expect(
        landingVerdict(
          at("https://app.kitchenlink.com/", false),
          [inPlace],
          CMD,
        ).kind,
      ).toBe("go");
    });

    // The rule is the page `signin` checked, and no other: an in-app page
    // with a password field (change password) is asked for directly too.
    it("films another of its pages showing a password field", () => {
      expect(
        landingVerdict(
          at("https://app.kitchenlink.com/account/password", true),
          [inPlace],
          CMD,
        ).kind,
      ).toBe("go");
    });

    it("films the same page on another port, which the session never checked", () => {
      const local = kl({
        site: "localhost",
        startUrl: "http://localhost:4000/",
        signInUrl: null,
      });
      expect(
        landingVerdict(at("http://localhost:5173/", true), [local], CMD).kind,
      ).toBe("go");
      // Premise: the same page on the session's own port does stop.
      expect(
        landingVerdict(at("http://localhost:4000/", true), [local], CMD).kind,
      ).toBe("signedOut");
    });

    it("films the start page of a session that recorded a sign-in page", () => {
      expect(
        landingVerdict(at("https://app.kitchenlink.com/", true), [kl()], CMD)
          .kind,
      ).toBe("go");
    });
  });

  it("single-quotes an asked URL a shell would split or glob", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://shop.example.com/admin?a=1&b=2",
        landedUrl: "https://shop.example.com/login",
        passwordFieldVisible: true,
        protectionPage: false,
      },
      [],
      CMD,
    );
    if (v.kind !== "signedOut")
      throw new Error(`expected signedOut, got ${v.kind}`);
    expect(v.detail).toContain(
      "`npx demoman signin 'https://shop.example.com/admin?a=1&b=2'`",
    );
  });

  it("answers, rather than throws, for an unparseable landed URL", () => {
    const v = landingVerdict(
      {
        askedUrl: "https://a.example.com/",
        landedUrl: "not a url",
        passwordFieldVisible: true,
        protectionPage: false,
      },
      [],
      CMD,
    );
    expect(v.kind).toBe("signedOut");
  });
});

// Final review minor c: two apps signed in through one identity provider
// record the same sign-in page.
describe("a sign-in page two files share", () => {
  const GOOGLE = "https://accounts.google.com/v3/signin/identifier";
  const other = kl({
    site: "otherapp.io",
    startUrl: "https://otherapp.io/",
    signInUrl: GOOGLE,
    savedAt: "2026-10-01T09:00:00.000Z",
  });
  const mine = kl({ signInUrl: GOOGLE });
  const landing = (askedUrl: string) => ({
    askedUrl,
    landedUrl: `${GOOGLE}?continue=x`,
    passwordFieldVisible: false,
    protectionPage: false,
  });

  it("belongs to the asked site's file, whichever is listed first", () => {
    const facts = landing("https://app.kitchenlink.com/orders");
    // Premise: both files record this page, and the other is listed first.
    expect([other, mine].every((f) => f.signInUrl === GOOGLE)).toBe(true);
    expect(fileForLanding(facts, [other, mine])?.site).toBe("kitchenlink.com");
    expect(fileForLanding(facts, [mine, other])?.site).toBe("kitchenlink.com");
    const v = landingVerdict(facts, [other, mine], CMD);
    if (v.kind !== "signedOut")
      throw new Error(`expected signedOut, got ${v.kind}`);
    expect(v.detail).toContain(
      "the session saved 2026-10-14 for kitchenlink.com has expired",
    );
  });

  it("does not make another app's file this site's session", () => {
    const facts = landing("https://shop.example.com/admin");
    // Premise: the only file that matches the page is another app's.
    expect(fileForLanding(facts, [other])?.site).toBe("otherapp.io");
    // So it does not speak for this site: run.ts's mid-run re-label asks
    // this, and never re-labels a site with no file through it.
    expect(fileIsForLanding(facts, other)).toBe(false);
    const v = landingVerdict(facts, [other], CMD);
    if (v.kind !== "signedOut")
      throw new Error(`expected signedOut, got ${v.kind}`);
    expect(v.detail).toContain("no session was ever saved for example.com");
    expect(v.detail).not.toContain("otherapp.io");
  });
});

describe("readLandingFacts", () => {
  let app: LoginApp;
  let browser: Awaited<ReturnType<typeof launch>>;
  beforeAll(async () => {
    app = await serveLoginApp();
    browser = await launch({ headless: true });
  }, 30_000);
  afterAll(async () => {
    await browser.close();
    await app.close();
  });

  it("reads the landed URL and a visible password field off the sign-in redirect", async () => {
    await browser.page.goto(`${app.url}/app`);
    const facts = await readLandingFacts(browser.page, `${app.url}/app`);
    expect(facts).toEqual({
      askedUrl: `${app.url}/app`,
      landedUrl: `${app.url}/login?return_to=%2Fapp`,
      passwordFieldVisible: true,
      protectionPage: false,
    });
  });

  it("sees no password field on a page with a hidden one", async () => {
    await browser.page.setContent(
      `<input type="password" style="visibility:hidden"><input type="password" style="opacity:0"><input type="password" style="display:none"><input type="password" style="position:absolute;top:-500px">`,
    );
    const facts = await readLandingFacts(browser.page, "about:blank");
    expect(facts.passwordFieldVisible).toBe(false);
  });

  it("throws, rather than answering no field, when the page is gone", async () => {
    const gone = await browser.context.newPage();
    await gone.close();
    await expect(readLandingFacts(gone, `${app.url}/app`)).rejects.toThrow();
  });
});

// Vercel's deployment protection, from its own pages recorded 2026-11-28
// off two protected previews (host and nonce replaced): one served its
// protection page in place with a 401 (test/fixtures), the other sent the
// browser to Vercel's sign-in.
const PREVIEW = "https://myapp-git-feature-team.vercel.app/";
const NONCE = "0".repeat(64);
const VERCEL_SIGN_IN = `https://vercel.com/login?next=%2Fsso-api%3Furl%3D${encodeURIComponent(encodeURIComponent(PREVIEW))}%26nonce%3D${NONCE}`;
const SECRET = "bypass-secret-0123456789abcdef";

describe("Vercel's deployment protection", () => {
  const sentTo = (landedUrl: string, protectionPage = false) => ({
    askedUrl: PREVIEW,
    landedUrl,
    passwordFieldVisible: false,
    protectionPage,
  });

  it("names Vercel's sign-in, which the deployment sent the browser to", () => {
    const facts = sentTo(VERCEL_SIGN_IN);
    expect(isDeploymentProtection(facts)).toBe(true);
    const v = landingVerdict(facts, [], CMD);
    if (v.kind !== "signedOut")
      throw new Error(`expected signedOut, got ${v.kind}`);
    expect(v.protection).toBe(true);
    expect(v.detail).toContain(
      "myapp-git-feature-team.vercel.app is behind Vercel's deployment protection",
    );
    // Asked from a door that never sends the secret: it names the one
    // that does, rather than to set what this door would not send.
    expect(v.detail).toContain(
      "Only `demoman refresh --base-url <origin>` sends VERCEL_AUTOMATION_BYPASS_SECRET",
    );
    // Not the app's sign-in: no signin command can pass it.
    expect(v.detail).not.toContain(CMD);
  });

  it("says the secret was empty where refresh would have sent it", () => {
    const v = landingVerdict(sentTo(VERCEL_SIGN_IN), [], CMD, "noSecret");
    if (v.kind !== "signedOut") throw new Error(v.kind);
    expect(v.detail).toContain(
      "VERCEL_AUTOMATION_BYPASS_SECRET was empty, so no bypass secret was sent",
    );
    expect(v.detail).toContain("a pull request from a fork");
  });

  it("says a secret that was sent did not pass, and one that could not be sent", () => {
    const facts = sentTo(VERCEL_SIGN_IN);
    const sent = landingVerdict(facts, [], CMD, { sent: 401, cookies: [] });
    if (sent.kind !== "signedOut") throw new Error(sent.kind);
    expect(sent.detail).toContain(
      "though VERCEL_AUTOMATION_BYPASS_SECRET was sent and the deployment answered it with 401",
    );
    const failed = landingVerdict(facts, [], CMD, { failed: "ECONNRESET" });
    if (failed.kind !== "signedOut") throw new Error(failed.kind);
    expect(failed.detail).toContain("failed (ECONNRESET)");
  });

  it("is not Vercel's own sign-in asked for, or reached on the way to anything but a deployment", () => {
    expect(
      isDeploymentProtection({
        ...sentTo("https://vercel.com/login?next=%2Fdashboard"),
        askedUrl: "https://vercel.com/dashboard",
      }),
    ).toBe(false);
    expect(
      isDeploymentProtection(
        sentTo("https://vercel.com/login?next=%2Fdashboard"),
      ),
    ).toBe(false);
    expect(
      landingVerdict(
        sentTo("https://vercel.com/login?next=%2Fdashboard"),
        [],
        CMD,
      ).kind,
    ).toBe("go");
  });

  describe("on a page", () => {
    let browser: Awaited<ReturnType<typeof launch>>;
    let deployment: ProtectedDeployment;
    let origin = "";
    beforeAll(async () => {
      deployment = await serveProtectedDeployment(SECRET);
      origin = deployment.origin;
      browser = await launch({ headless: true });
    }, 30_000);
    afterAll(async () => {
      await browser?.close();
      await deployment?.close();
    });
    const seen = () => deployment.seen;

    it("reads the recorded protection page as protection, password field and all", async () => {
      await browser.context.clearCookies();
      await browser.page.goto(`${origin}/app`);
      const facts = await readLandingFacts(browser.page, `${origin}/app`);
      expect(facts.protectionPage).toBe(true);
      // Premise: the page is served in place, with a password field, so the
      // sign-in rules alone would read it as the app's own start page.
      expect(facts.landedUrl).toBe(`${origin}/app`);
      expect(facts.passwordFieldVisible).toBe(true);
      const v = landingVerdict(facts, [], CMD);
      if (v.kind !== "signedOut") throw new Error(v.kind);
      expect(v.protection).toBe(true);
      expect(v.detail).toContain(
        "shown Vercel's protection page instead of the app",
      );
    });

    it("sends the secret once, to the deployment alone, and the cookie lets the app through", async () => {
      await browser.context.clearCookies();
      seen().length = 0;
      const sent = await sendProtectionBypass(browser.context, {
        origin,
        secret: SECRET,
      });
      expect(sent).toEqual({
        sent: 307,
        cookies: [{ name: "_vercel_jwt", domain: "127.0.0.1" }],
      });
      await browser.page.goto(`${origin}/app`);
      await browser.page.waitForLoadState("networkidle");
      const facts = await readLandingFacts(browser.page, `${origin}/app`);
      expect(facts.protectionPage, await browser.page.content()).toBe(false);
      expect(landingVerdict(facts, [], CMD, sent).kind).toBe("go");
      expect(
        seen().filter((s) => s.bypass !== null),
        JSON.stringify(seen()),
      ).toEqual([{ at: "deployment", path: "/", bypass: SECRET }]);
      // Premise: the app's page did reach another origin, which was not
      // sent the secret.
      expect(
        seen().some((s) => s.at === "other"),
        JSON.stringify(seen()),
      ).toBe(true);
    });

    it("takes the bypass cookie back out, and only it, before storage is saved", async () => {
      await browser.context.clearCookies();
      await browser.context.addCookies([
        { name: "app_session", value: "keep", url: origin },
      ]);
      const sent = await sendProtectionBypass(browser.context, {
        origin,
        secret: SECRET,
      });
      // Premise: the bypass set its cookie beside the app's own.
      expect(
        (await browser.context.cookies(origin)).map((c) => c.name).sort(),
      ).toEqual(["_vercel_jwt", "app_session"]);
      await clearBypassCookies(browser.context, sent);
      expect(
        (await browser.context.cookies(origin)).map((c) => c.name),
      ).toEqual(["app_session"]);
    });

    it("leaves a wrong secret at the protection page, said as sent", async () => {
      await browser.context.clearCookies();
      const sent = await sendProtectionBypass(browser.context, {
        origin,
        secret: "not-it",
      });
      expect(sent).toEqual({ sent: 401, cookies: [] });
      await browser.page.goto(`${origin}/app`);
      const v = landingVerdict(
        await readLandingFacts(browser.page, `${origin}/app`),
        [],
        CMD,
        sent,
      );
      if (v.kind !== "signedOut") throw new Error(v.kind);
      expect(v.detail).toContain("the deployment answered it with 401");
    });

    it("returns why it could not send, never the secret", async () => {
      const closed = createServer();
      await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
      const { port } = closed.address() as AddressInfo;
      await new Promise((r) => closed.close(r));
      const out = await sendProtectionBypass(browser.context, {
        origin: `http://127.0.0.1:${port}`,
        secret: SECRET,
      });
      if (typeof out !== "object" || !("failed" in out))
        throw new Error(`expected a failure, got ${JSON.stringify(out)}`);
      expect(out.failed).toMatch(/ECONNREFUSED/);
      expect(out.failed).not.toContain(SECRET);
    });
  });
});
