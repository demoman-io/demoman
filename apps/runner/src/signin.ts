// apps/runner/src/signin.ts
//
// `demoman signin <url>` (launch C, spec 2026-10-15 §3.2): the author signs
// in to their own app in a real window; Demoman saves the session, never the
// password, and checks it before saying so.
import { stat } from "node:fs/promises";
import { isHttpUrl, landedElsewhere, messageOf } from "@demoman/run-core";
import type { BrowserContext } from "playwright";
import { signInAccount } from "./executor/account-signin.js";
import { findAccounts } from "./executor/accounts.js";
import { classifyLaunchError } from "./executor/browser.js";
import {
  landingVerdict,
  readLandingFacts,
  settle,
  signedInMarker,
} from "./executor/landing.js";
import { createSecretSweep } from "./executor/secrets-env.js";
import {
  restoreSessionStorage,
  withSessionStorage,
} from "./executor/session-storage.js";
import {
  createSessionStore,
  filesFor,
  mergeStates,
  SESSION_VERSION,
  type SessionFile,
  samePage,
  siteOf,
  sliceForSite,
} from "./executor/sessions.js";
import { type Launched, launch } from "./launch.js";
import {
  PLATFORM_OVERRIDE_SAID,
  visibleWindowRefusal,
  windowsGate,
} from "./platform.js";

export interface SigninDeps {
  home: string;
  out(line: string): void;
  /** Resolves when the author presses Enter. */
  enter(): { done: Promise<void>; cancel(): void };
  /** Tests only: the author's window is always visible. */
  headless?: boolean;
  executablePath?: string;
  installCommand?: string;
  launchFn?: typeof launch;
  now?: () => Date;
  /** The machine the window opens on; `process` unless a test stands in. */
  platform?: string;
  arch?: string;
  env?: NodeJS.ProcessEnv;
}

type StateArg = Parameters<BrowserContext["setStorageState"]>[0];

/** One line a terminal prints as text: accounts.json and the page reach
 *  these lines, and a control character in them could erase a line, forge a
 *  success or plant a link (audit run 1). The rule export/report.ts's
 *  `quoted` applies to a page's names. */
const printable = (line: string): string =>
  line.replace(/[\p{Cc}\p{Cf}]+/gu, " ");

export async function signin(url: string, deps: SigninDeps): Promise<number> {
  const out = (line: string) => deps.out(printable(line));
  const say = (line: string) => out(`demoman signin: ${line}`);
  if (!isHttpUrl(url)) {
    say(`${url} is not an http(s) URL`);
    return 2;
  }
  const site = siteOf(url);
  if (site === null) {
    say(`${url} names no site`);
    return 2;
  }
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const recorder = windowsGate(platform, deps.arch ?? process.arch, env);
  if (!recorder.ok) {
    say(recorder.detail);
    return 1;
  }
  if (recorder.overridden === true) say(PLATFORM_OVERRIDE_SAID);
  const noWindow = visibleWindowRefusal(platform, env);
  if (noWindow !== null && deps.headless !== true) {
    say(
      `${noWindow}; sign in on a machine with a screen, or use a demo account (.demoman/accounts.json) with \`demoman signin --account <name>\``,
    );
    return 1;
  }
  const store = createSessionStore(deps.home);
  let saved: SessionFile[];
  try {
    saved = (await store.read()).files;
  } catch (error) {
    say(messageOf(error));
    return 1;
  }
  const launchFn = deps.launchFn ?? launch;
  const exe =
    deps.executablePath === undefined
      ? {}
      : { executablePath: deps.executablePath };
  const start = async (headless: boolean): Promise<Launched | null> => {
    try {
      return await launchFn({ headless, ...exe, log: say });
    } catch (error) {
      say(classifyLaunchError(error, undefined, deps.installCommand).detail);
      return null;
    }
  };

  // Manual sessions only: an account's file for this site carries its own
  // sign-in page, which is not this session's.
  const existing = filesFor(saved, null).find((f) => f.site === site);
  const window = await start(deps.headless ?? false);
  if (window === null) return 1;
  let file: SessionFile;
  // The URL given was itself the sign-in form: it showed a password field
  // where it was asked for, with no redirect. Verified by that field going
  // away, since there is no other page to recognise (final review 3).
  let inPlace = false;
  try {
    const merged = mergeStates(filesFor(saved, null));
    try {
      await window.context.setStorageState(merged as StateArg);
    } catch (error) {
      // Signing in again is the repair for a saved state that cannot load,
      // so carry on with an empty context, and say so.
      say(
        `the sessions already saved in ${store.dir} could not be loaded (${messageOf(error)}); signing in from a fresh browser instead`,
      );
    }
    try {
      await restoreSessionStorage(window.context, merged);
    } catch (error) {
      say(
        `the sessionStorage already saved in ${store.dir} could not be put back (${messageOf(error)}); sign in again in the window if it asks`,
      );
    }
    try {
      await window.page.goto(url, { waitUntil: "load" });
    } catch (error) {
      say(
        window.page.isClosed() || !window.browser.isConnected()
          ? `the window was closed before ${url} finished loading`
          : `${url} did not load (${messageOf(error)}) — check that the app is running at that address`,
      );
      return 1;
    }
    let facts: Awaited<ReturnType<typeof readLandingFacts>> | null = null;
    try {
      await settle(window.page);
      facts = await readLandingFacts(window.page, url);
    } catch (error) {
      out(
        `the page could not be checked for a sign-in form (${messageOf(error)}); sign in in the window if you need to, then press Enter here (or close the window).`,
      );
    }
    let signInUrl: string | null;
    if (facts === null) {
      signInUrl = existing?.signInUrl ?? null;
    } else if (
      landedElsewhere(url, facts.landedUrl) ||
      facts.passwordFieldVisible
    ) {
      inPlace = !landedElsewhere(url, facts.landedUrl);
      // Origin and path only: a sign-in redirect's query can carry an
      // identity provider's state, nonce or login hint. None for a form
      // shown in place: recording the page asked for as the sign-in page
      // would call that page signed out however the sign-in went.
      const landed = new URL(facts.landedUrl);
      signInUrl = inPlace ? null : `${landed.origin}${landed.pathname}`;
      out(
        `Sign in to ${site} in the window that opened, then press Enter here (or close the window).`,
      );
    } else {
      signInUrl = existing?.signInUrl ?? null;
      out(
        `${url} opened with no sign-in page, so this browser may already be signed in to ${site}. Sign in again in the window if you need to, then press Enter here (or close the window).`,
      );
    }
    const closed = new Promise<void>((resolve) => {
      window.page.once("close", () => resolve());
      window.browser.once("disconnected", () => resolve());
      if (window.page.isClosed() || !window.browser.isConnected()) resolve();
    });
    const enter = deps.enter();
    await Promise.race([enter.done, closed]);
    enter.cancel();
    let state: Awaited<ReturnType<BrowserContext["storageState"]>>;
    try {
      const read = await withSessionStorage(
        await window.context.storageState({ indexedDB: true }),
        window.context.pages(),
      );
      state = read.state;
      // The rest is saved: the check below says whether it signs in.
      for (const page of read.unread) {
        say(
          `the sessionStorage of ${page} could not be read, so it is not saved`,
        );
      }
    } catch (error) {
      say(
        `the session could not be read from the browser (${messageOf(error)}) — run this again, and press Enter here instead of quitting the browser`,
      );
      return 1;
    }
    file = {
      sessionVersion: SESSION_VERSION,
      site,
      savedAt: (deps.now?.() ?? new Date()).toISOString(),
      refreshedAt: null,
      startUrl: url,
      signInUrl,
      state: sliceForSite(state, site),
    };
  } finally {
    await window.close();
  }

  // Checked before it is saved: a sign-in that did not work must not read as
  // one that did, nor replace a session for this site that did.
  // Any failed check keeps the earlier file, a check that could not run
  // included; the answer names how to save this one anyway, for an earlier
  // session that has expired.
  const checked = await check(file, url, inPlace, start);
  const failure = "why" in checked ? checked : null;
  if ("marker" in checked) file.signedInMarker = checked.marker;
  if (failure !== null && existing !== undefined) {
    const earlier = store.pathOf(site);
    say(
      `not saved, so the earlier session in ${earlier} is kept: ${failure.why}. To save this sign-in anyway, remove ${earlier} and run demoman signin again`,
    );
    return 1;
  }
  // With nothing to keep, a signed-out file is still saved: its signInUrl
  // lets a run say signed out rather than record the sign-in page.
  let path: string;
  try {
    path = await store.save(file);
  } catch (error) {
    say(messageOf(error));
    return 1;
  }
  if (failure !== null) {
    say(`saved ${path}, but ${failure.why}`);
    return 1;
  }
  // Signed in, so saved and 0; without a marker its runs say they were not
  // checked for one, and so does this line.
  out(
    "noMarker" in checked
      ? `Signed in to ${site}; saved ${path}, but with no signed-in marker: ${checked.noMarker}`
      : `Signed in to ${site}; saved ${path}`,
  );
  return 0;
}

/** Whether `file` is signed in, in a fresh headless browser: when it is,
 *  its signed-in marker or why none could be taken; else why not, or why it
 *  could not be told. */
async function check(
  file: SessionFile,
  url: string,
  inPlace: boolean,
  start: (headless: boolean) => Promise<Launched | null>,
): Promise<{ why: string } | { marker: string[] } | { noMarker: string }> {
  const browser = await start(true);
  if (browser === null) return { why: "a browser to check it would not start" };
  const read = async () => {
    await browser.page.goto(url, { waitUntil: "load" });
    await settle(browser.page);
    return readLandingFacts(browser.page, url);
  };
  try {
    // Signed out first, while the context is still empty; setting the
    // session's state then clears whatever that visit stored.
    // A signed-out page that cannot be read costs the marker, not the
    // sign-in: the signed-in check still runs.
    let signedOut: Awaited<ReturnType<typeof read>> | string;
    try {
      signedOut = await read();
    } catch (error) {
      signedOut = `${url} could not be read in a signed-out browser (${messageOf(error)}), so there was nothing to tell its signed-in page from; run signin again once it loads`;
    }
    await browser.context.setStorageState(file.state as StateArg);
    await restoreSessionStorage(browser.context, file.state);
    const facts = await read();
    const onSignIn =
      file.signInUrl !== null && samePage(facts.landedUrl, file.signInUrl);
    const stillInPlace =
      inPlace &&
      !landedElsewhere(url, facts.landedUrl) &&
      facts.passwordFieldVisible;
    if (
      onSignIn ||
      stillInPlace ||
      landingVerdict(facts, [file], "").kind === "signedOut"
    ) {
      return {
        why: `${url} still lands on ${facts.landedUrl}: not signed in${
          stillInPlace
            ? " — give signin a page behind the login (the app's home, say), not the sign-in page itself"
            : ""
        }${
          facts.sessionStorageRefused === undefined
            ? ""
            : `, and the page refused the sessionStorage it saved (${facts.sessionStorageRefused})`
        }`,
      };
    }
    if (typeof signedOut === "string") return { noMarker: signedOut };
    const marker = signedInMarker(facts, signedOut);
    if (marker.length === 0) {
      return {
        noMarker: `${url} shows the same headings, links and buttons signed in as in a signed-out browser, so a run cannot tell it from a sign-in wall; give signin a page only a signed-in browser shows (the app's home, say)`,
      };
    }
    return { marker };
  } catch (error) {
    return {
      why: `checking it failed (${messageOf(error)}), so it may not be signed in`,
    };
  } finally {
    await browser.close();
  }
}

export interface SigninAccountDeps {
  home: string;
  projectDir: string;
  /** Only needed when two sites in the file have an account of that name. */
  site?: string;
  env: NodeJS.ProcessEnv;
  out(line: string): void;
  executablePath?: string;
  installCommand?: string;
  /** The machine the browser starts on; `process` unless a test stands in. */
  platform?: string;
  arch?: string;
}

const originOf = (site: string): string => {
  try {
    return new URL(site).origin;
  } catch {
    return site;
  }
};

/**
 * `demoman signin --account <name>` (launch C2 §4.4): sign in as a repo demo
 * account in a hidden browser, always fresh (it is a check, not a cache), and
 * say where the session was saved. 0 signed in, 1 the sign-in failed, 2 the
 * request names nothing the repo holds.
 */
export async function signinAccount(
  name: string,
  deps: SigninAccountDeps,
): Promise<number> {
  const out = (line: string) => deps.out(printable(line));
  const say = (line: string) => out(`demoman signin: ${line}`);
  const gate = windowsGate(
    deps.platform ?? process.platform,
    deps.arch ?? process.arch,
    deps.env,
  );
  if (!gate.ok) {
    say(gate.detail);
    return 1;
  }
  if (gate.overridden === true) say(PLATFORM_OVERRIDE_SAID);
  // A --project that is not a folder is refused, never walked past to a
  // parent's accounts file (final review M7).
  const isFolder = await stat(deps.projectDir).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!isFolder) {
    say(
      `--project ${deps.projectDir} is not a folder: give the repo folder that holds .demoman/accounts.json`,
    );
    return 2;
  }
  const found = await findAccounts(deps.projectDir);
  if (found.kind === "none") {
    say(`no .demoman/accounts.json found from ${found.searchedFrom}`);
    return 2;
  }
  if (found.kind === "invalid") {
    say(found.detail);
    return 2;
  }
  const { file } = found;
  const wanted = deps.site === undefined ? null : originOf(deps.site);
  const holders = [...file.sites.values()].filter(
    (s) => (wanted === null || s.origin === wanted) && s.accounts.has(name),
  );
  if (holders.length === 0) {
    const have = [...file.sites.values()]
      .map((s) => `${s.origin}: ${[...s.accounts.keys()].join(", ")}`)
      .join("; ");
    say(
      `no site in ${file.path} has an account "${name}"${
        wanted === null ? "" : ` at ${wanted}`
      }; it has ${have}`,
    );
    return 2;
  }
  const [site, ...others] = holders;
  if (site === undefined || others.length > 0) {
    say(
      `"${name}" is an account on ${holders.map((s) => s.origin).join(", ")}; add --site <origin>`,
    );
    return 2;
  }
  const account = site.accounts.get(name);
  if (account === undefined) {
    say(`no site in ${file.path} has an account "${name}"`);
    return 2;
  }
  const result = await signInAccount(
    { file, site, account },
    {
      store: createSessionStore(deps.home),
      env: deps.env,
      sweep: createSecretSweep(),
      log: (l) => say(l),
      ...(deps.executablePath === undefined
        ? {}
        : { executablePath: deps.executablePath }),
      ...(deps.installCommand === undefined
        ? {}
        : { installCommand: deps.installCommand }),
    },
  );
  if (!result.ok) {
    say(result.detail);
    return 1;
  }
  if (result.exposed !== undefined) say(result.exposed);
  out(`Signed in to ${site.origin} as ${name}; saved ${result.path}`);
  return 0;
}
