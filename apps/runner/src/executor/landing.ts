// Whether a page a run or snapshot landed on is a sign-in page (launch C,
// spec 2026-10-15 §3.3). The facts are read off the page; the verdict is
// pure, so every rule is a unit test.
import { seenNow } from "@demoman/replay-engine/page";
import { landedElsewhere, messageOf, scrubUrl } from "@demoman/run-core";
import type { BrowserContext, Page } from "playwright";
import { withinDeadline } from "../page-deadline.js";
import { REFUSED_GLOBAL } from "./session-storage.js";
import { type SessionFile, samePage, siteOf } from "./sessions.js";

/** How long a read waits for the page to stop loading first. */
export const SETTLE_MS = 5000;

/**
 * Waits, bounded, for the page to go quiet before it is read: an app that
 * sends a signed-out browser to its sign-in page from script does so after
 * `load`, and a read straight after `load` would see the page it left
 * (final review 4). A page that never goes quiet (a poll, a stream) is read
 * as it is — that is expected, not a fault, and costs at most SETTLE_MS. A
 * page that closed meanwhile is not forgiven here: the read that follows
 * throws, and its caller says so.
 */
export async function settle(page: Page): Promise<void> {
  try {
    await page.waitForLoadState("networkidle", { timeout: SETTLE_MS });
  } catch {
    // Said by the read that follows when it is a fault (above).
  }
}

export const DEFAULT_SIGNIN_COMMAND = "npx --prefix ~/ demoman signin";

export interface LandingFacts {
  askedUrl: string;
  landedUrl: string;
  passwordFieldVisible: boolean;
  /** The page carries Vercel's deployment-protection markers: its password
   *  form's field or its "Log in with Vercel" link (`PROTECTION_MARKERS`). */
  protectionPage: boolean;
  /** The text and label of every heading, link and button in the page,
   *  once each, in page order: what a signed-in marker is made of and looked
   *  for in. Seen or not, and with no limit on how many: a phone's folded
   *  nav or a footer after 400 rows still counts, at any viewport. */
  features: string[];
  /** The page refused the session's saved sessionStorage, and why
   *  (`restoreSessionStorage`); absent when it took it or there was none. */
  sessionStorageRefused?: string;
}

export type LandingVerdict =
  | {
      kind: "go";
      site: string | null;
      saved: boolean;
      startedElsewhere: boolean;
      /** `startVerdict` only: why this landing was not checked against a
       *  signed-in marker — its session has none. */
      unmarked?: string;
      /** `startVerdict` only: a page other than the one the marker was
       *  taken on showed none of it, so it was let go and said. */
      markerMissed?: string;
      /** The page refused the session's saved sessionStorage, said: it
       *  went on, and may be signed in only in part. */
      sessionStorageRefused?: string;
    }
  | {
      kind: "signedOut";
      site: string | null;
      detail: string;
      /** The wall is Vercel's deployment protection, not the app's sign-in:
       *  signing in again cannot pass it. */
      protection?: true;
      /** Refused by the signed-in marker alone, which a page still drawing
       *  can lack for a moment: `readStart` reads it again before it stands. */
      byMarker?: true;
    };

/** What a protected deployment serves in place of the app (a recorded copy:
 *  test/fixtures/vercel-protection-page.html). */
const PROTECTION_MARKERS =
  'input[name="_vercel_password"], a[href^="https://vercel.com/sso-api"]';

/** The header Vercel reads the bypass secret from, and the env var that
 *  carries it (Vercel's own name for it). Sent only to `--base-url`'s
 *  origin. */
export const BYPASS_HEADER = "x-vercel-protection-bypass";
export const BYPASS_ENV = "VERCEL_AUTOMATION_BYPASS_SECRET";

/** What became of Vercel's bypass secret before the page was opened:
 *  this door never sends one (only refresh's --base-url does), it was empty,
 *  the deployment answered it with `sent` and set `cookies`, or the request
 *  could not be made. */
export type BypassSent =
  | "notOffered"
  | "noSecret"
  | { sent: number; cookies: { name: string; domain: string }[] }
  | { failed: string };

/**
 * Asks the deployment for Vercel's bypass cookie: one request to `origin`,
 * with the secret and `x-vercel-set-bypass-cookie`, whose redirect sets the
 * cookie in this context. Not followed: a redirect elsewhere would carry the
 * secret with it. Every later request to the deployment carries the cookie,
 * and no request to any other origin carries the secret. Never throws: the
 * failure is returned for the landing check to say.
 */
export async function sendProtectionBypass(
  context: BrowserContext,
  bypass: { origin: string; secret: string },
): Promise<BypassSent> {
  if (bypass.secret === "") return "noSecret";
  try {
    const key = (c: { name: string; domain: string; value: string }) =>
      `${c.name}\t${c.domain}\t${c.value}`;
    const before = new Set((await context.cookies(bypass.origin)).map(key));
    const r = await context.request.get(bypass.origin, {
      headers: {
        [BYPASS_HEADER]: bypass.secret,
        "x-vercel-set-bypass-cookie": "true",
      },
      maxRedirects: 0,
      timeout: SETTLE_MS * 2,
    });
    const sent = r.status();
    await r.dispose();
    const cookies = (await context.cookies(bypass.origin))
      .filter((c) => !before.has(key(c)))
      .map((c) => ({ name: c.name, domain: c.domain }));
    return { sent, cookies };
  } catch (error) {
    // Playwright's call log lists the request's headers: the secret is
    // never in what is said, whoever says it.
    return { failed: messageOf(error).split(bypass.secret).join("{secret}") };
  }
}

/** Takes the cookies the bypass set back out of the context, before its
 *  storage is saved: a saved session never holds a credential the secret
 *  bought, which would pass protection after the secret is rotated. Throws
 *  what the browser throws; the caller then saves nothing. */
export async function clearBypassCookies(
  context: BrowserContext,
  bypass: BypassSent,
): Promise<void> {
  if (typeof bypass !== "object" || !("sent" in bypass)) return;
  for (const { name, domain } of bypass.cookies) {
    await context.clearCookies({ name, domain });
  }
}

/** Longer text is content, not chrome; a signed-in marker keeps at most
 *  MARKER_MAX of what is left. */
const FEATURE_CHARS_MAX = 80;
export const MARKER_MAX = 50;

/** What the page shows. Throws when it cannot be read: the caller says so,
 *  never answers "no password field" in place of "could not look". */
export async function readLandingFacts(
  page: Page,
  askedUrl: string,
): Promise<LandingFacts> {
  // The URL is read in the same evaluate as the field, so both describe one
  // document: `page.url()` after it could already name the next page.
  const {
    landedUrl,
    passwordFieldVisible,
    protectionPage,
    features,
    sessionStorageRefused,
  } = await withinDeadline(
    // A string, not a function: `seenNow` is sent as source (it is
    // self-contained for that), and a string runs where a page's CSP would
    // refuse an `eval` of it.
    page.evaluate<{
      landedUrl: string;
      passwordFieldVisible: boolean;
      protectionPage: boolean;
      features: string[];
      sessionStorageRefused: string | null;
    }>(`(() => {
      const seenNow = ${seenNow.toString()};
      const features = new Set();
      for (const el of document.querySelectorAll(
        'h1, h2, h3, a, button, [role="button"], [role="link"], [role="tab"], [role="menuitem"]',
      )) {
        // textContent, not innerText: the same words whatever the layout
        // and CSS (a hidden element, text-transform).
        for (const raw of [el.textContent, el.getAttribute("aria-label")]) {
          const t = (raw ?? "").replace(/\\s+/g, " ").trim();
          if (t.length > 0 && t.length <= ${FEATURE_CHARS_MAX}) features.add(t);
        }
      }
      return {
        landedUrl: location.href,
        protectionPage: document.querySelector(${JSON.stringify(PROTECTION_MARKERS)}) !== null,
        features: [...features],
        sessionStorageRefused: typeof window[${JSON.stringify(REFUSED_GLOBAL)}] === "string" ? window[${JSON.stringify(REFUSED_GLOBAL)}] : null,
        passwordFieldVisible: [
          ...document.querySelectorAll('input[type="password" i]'),
        ].some((el) => {
          if (!seenNow(el)) return false;
          const r = el.getBoundingClientRect();
          return (
            r.bottom > 0 &&
            r.right > 0 &&
            r.top < innerHeight &&
            r.left < innerWidth
          );
        }),
      };
    })()`),
    "checking the page for a sign-in form",
  );
  return {
    askedUrl,
    landedUrl,
    passwordFieldVisible,
    protectionPage,
    features,
    ...(sessionStorageRefused === null ? {} : { sessionStorageRefused }),
  };
}

/**
 * The signed-in marker `signin` keeps: what the signed-in page shows and the
 * same URL in a fresh, signed-out browser does not. Empty when the two look
 * alike — nothing then tells a signed-in page from a sign-in wall.
 */
export function signedInMarker(
  signedIn: LandingFacts,
  signedOut: LandingFacts,
): string[] {
  const out = new Set(signedOut.features);
  return signedIn.features.filter((f) => !out.has(f)).slice(0, MARKER_MAX);
}

/** The page an address names, without query or hash; the address itself
 *  when it does not parse. Raw: scrub it first where it is written out. */
export const originAndPath = (raw: string): string => {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw;
  }
};

const where = (raw: string): { host: string; path: string } => {
  try {
    const u = new URL(raw);
    // The path reaches the run report: a token in it does not.
    return { host: u.host, path: new URL(scrubUrl(raw)).pathname };
  } catch {
    // An unparseable landed URL still gets a sentence: its raw text is the host.
    return { host: raw, path: "/" };
  }
};

/** Quoted only when a shell would read it as more than one word or a glob. */
const forShell = (url: string): string =>
  /^[A-Za-z0-9:/._~%-]*$/.test(url) ? url : `'${url.replaceAll("'", "'\\''")}'`;

/** The file a landing belongs to: one whose recorded sign-in page this is
 *  (any site: an identity provider's page lives on another site than the
 *  app) — the asked site's own first, since several apps can share one
 *  provider's page — else the file for the landed page's own site. */
export function fileForLanding(
  facts: LandingFacts,
  files: readonly SessionFile[],
): SessionFile | undefined {
  const recorded = files.filter(
    (f) => f.signInUrl !== null && samePage(facts.landedUrl, f.signInUrl),
  );
  const asked = siteOf(facts.askedUrl);
  const own = recorded.find((f) => f.site === asked) ?? recorded[0];
  if (own !== undefined) return own;
  const site = siteOf(facts.landedUrl);
  return site === null ? undefined : files.find((f) => f.site === site);
}

/** Whether `file` speaks for this landing's site: the site asked for or the
 *  one landed on. A file reached only through a shared sign-in page belongs
 *  to another app, and says nothing about whether this one was signed in. */
export function fileIsForLanding(
  facts: LandingFacts,
  file: SessionFile,
): boolean {
  return (
    file.site === siteOf(facts.askedUrl) ||
    file.site === siteOf(facts.landedUrl)
  );
}

/** Whether this landing is Vercel's deployment protection: its page served
 *  in place of the app, or Vercel's own sign-in, sent there by the
 *  deployment (`/sso-api`, or `/login` on the way back to it). */
export function isDeploymentProtection(facts: LandingFacts): boolean {
  if (facts.protectionPage) return true;
  if (!landedElsewhere(facts.askedUrl, facts.landedUrl)) return false;
  try {
    const u = new URL(facts.landedUrl);
    if (u.hostname !== "vercel.com") return false;
    return (
      u.pathname === "/sso-api" ||
      (u.pathname === "/login" &&
        (u.searchParams.get("next") ?? "").startsWith("/sso-api"))
    );
  } catch {
    return false;
  }
}

const protectionDetail = (facts: LandingFacts, bypass: BypassSent): string => {
  const { host } = where(facts.askedUrl);
  const what = `${host} is behind Vercel's deployment protection: this browser was shown Vercel's ${facts.protectionPage ? "protection page" : "sign-in"} instead of the app`;
  const set = `Set it to the project's Protection Bypass for Automation secret (Vercel: Settings → Deployment Protection), then run again.`;
  if (bypass === "notOffered") {
    return `${what}. Only \`demoman refresh --base-url <origin>\` sends ${BYPASS_ENV}, to that origin alone: record the deployment that way, or record one that is not protected.`;
  }
  if (bypass === "noSecret") {
    return `${what}, and ${BYPASS_ENV} was empty, so no bypass secret was sent. ${set} GitHub gives no secrets to a pull request from a fork.`;
  }
  if ("sent" in bypass) {
    return `${what}, though ${BYPASS_ENV} was sent and the deployment answered it with ${bypass.sent}: it is not this project's secret, or it was regenerated since. ${set}`;
  }
  return `${what}: the request that sends ${BYPASS_ENV} failed (${bypass.failed}).`;
};

/** Said after a signed-out detail when the page refused the saved
 *  sessionStorage: signing in again saves the same, and it may be refused
 *  the same way. */
const refusedNote = (facts: LandingFacts): string =>
  facts.sessionStorageRefused === undefined
    ? ""
    : ` But the page refused its saved sessionStorage (${facts.sessionStorageRefused}), so the session may not have expired.`;

/**
 * Signed out when the app sent the browser somewhere other than where it was
 * asked (a page asked for directly is never a sign-in wall) AND that
 * somewhere is the site's recorded sign-in page, or shows a visible password
 * field. The second rule is what catches a site never signed in, and a
 * second local app on another port.
 *
 * One page asked for directly is a sign-in wall: the start page of a session
 * whose sign-in form was shown in place (`signInUrl` null), when it shows a
 * password field again. `signin` checked that page showed none once signed
 * in, so the form means that session no longer signs it in.
 */
export function landingVerdict(
  facts: LandingFacts,
  files: readonly SessionFile[],
  signinCommand: string,
  bypass: BypassSent = "notOffered",
): LandingVerdict {
  const site = siteOf(facts.landedUrl);
  // First: the protection page shows a password field, and no session file
  // can sign a browser past it.
  if (isDeploymentProtection(facts)) {
    return {
      kind: "signedOut",
      site,
      detail: protectionDetail(facts, bypass),
      protection: true,
    };
  }
  const file = fileForLanding(facts, files);
  const elsewhere = landedElsewhere(facts.askedUrl, facts.landedUrl);
  const onRecorded =
    file?.signInUrl != null && samePage(facts.landedUrl, file.signInUrl);
  const formInPlace =
    !elsewhere &&
    facts.passwordFieldVisible &&
    file !== undefined &&
    file.signInUrl === null &&
    fileIsForLanding(facts, file) &&
    samePage(facts.landedUrl, file.startUrl);
  if (formInPlace) {
    const { host, path } = where(facts.landedUrl);
    return {
      kind: "signedOut",
      site,
      detail: `${host} shows its sign-in form at ${path}: the session saved ${file.savedAt.slice(0, 10)} for ${file.site} has expired. Run \`${signinCommand} ${forShell(facts.askedUrl)}\`, then run again.${refusedNote(facts)}`,
    };
  }
  if (elsewhere && (onRecorded || facts.passwordFieldVisible)) {
    const { host, path } = where(facts.landedUrl);
    const run = `Run \`${signinCommand} ${forShell(facts.askedUrl)}\`, then run again.`;
    const saved = file?.savedAt.slice(0, 10);
    // A file reached only through a sign-in page another app shares (one
    // identity provider) is not this site's session: the site has none.
    const unsaved = file === undefined || !fileIsForLanding(facts, file);
    const detail = unsaved
      ? `${host} sent this browser to ${path}, a sign-in page, and no session was ever saved for ${siteOf(facts.askedUrl) ?? site ?? host}. ${run}`
      : onRecorded
        ? `${host} sent this browser to ${path}, its sign-in page: the session saved ${saved} for ${file.site} has expired. ${run}`
        : `${host} sent this browser to ${path}, a sign-in page, and the session saved ${saved} for ${file.site} (at ${file.startUrl}) does not sign it in. ${run}`;
    return { kind: "signedOut", site, detail: detail + refusedNote(facts) };
  }
  return {
    kind: "go",
    site,
    saved: file !== undefined && fileIsForLanding(facts, file),
    startedElsewhere: elsewhere,
    ...(facts.sessionStorageRefused === undefined
      ? {}
      : {
          sessionStorageRefused: `the page refused the saved sessionStorage (${facts.sessionStorageRefused}), so it may be signed in only in part`,
        }),
  };
}

/** The manual session whose signed-in marker speaks for a start at
 *  `askedUrl`: the asked site's, when the address is on its start page's
 *  origin. Another origin of that site (a second localhost port, another
 *  subdomain) is another app; an account's session has its `checkUrl`. */
export function markedSessionFor(
  askedUrl: string,
  files: readonly SessionFile[],
): SessionFile | undefined {
  const asked = siteOf(askedUrl);
  const own = files.find((f) => f.account === undefined && f.site === asked);
  return own !== undefined && originOf(own.startUrl) === originOf(askedUrl)
    ? own
    : undefined;
}

const originOf = (raw: string): string | null => {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
};

/**
 * `landingVerdict` for the page a run or snapshot starts on, plus the
 * session's signed-in marker (`signin` keeps it), which catches a sign-in
 * wall shown in place with no password field (SSO buttons, a magic-link
 * form). Asked for the page the marker was taken on, a page that shows none
 * of it is signed out, wherever it landed: a redirect to an identity
 * provider's passwordless page is signed out too. Any other page of that
 * origin can lack the start page's chrome, so there a miss is said
 * (`markerMissed`), not refused. Only at the start: a page a run stops or
 * ends on is left to the sign-in page rules. A session with no marker
 * (saved before markers, or by a signin that could not take one) goes on,
 * and says it was not checked for one (`unmarked`).
 */
export function startVerdict(
  facts: LandingFacts,
  files: readonly SessionFile[],
  signinCommand: string,
  bypass: BypassSent = "notOffered",
): LandingVerdict {
  const verdict = landingVerdict(facts, files, signinCommand, bypass);
  if (verdict.kind === "signedOut") return verdict;
  const own = markedSessionFor(facts.askedUrl, files);
  if (own === undefined) return verdict;
  const run = `\`${signinCommand} ${forShell(facts.askedUrl)}\``;
  const saved = own.savedAt.slice(0, 10);
  const marker = own.signedInMarker;
  if (marker === undefined) {
    return {
      ...verdict,
      unmarked: `the session saved ${saved} for ${own.site} has no signed-in marker, so this page was checked only for a sign-in redirect or password field, not for a sign-in wall shown in place. Run ${run} again to add one.`,
    };
  }
  if (marker.some((f) => facts.features.includes(f))) return verdict;
  // The count, never the words: they are the signed-in page's, and can be
  // the user's name or their data.
  const { host, path } = where(facts.landedUrl);
  const page = `${host}${path === "/" ? "" : path}`;
  const startPath = where(own.startUrl).path;
  if (!samePage(facts.askedUrl, own.startUrl)) {
    return {
      ...verdict,
      markerMissed: `${page} shows none of the ${marker.length} headings, links and buttons that only a signed-in ${startPath} showed when the session for ${own.site} was saved ${saved}. It was recorded on, since that marker was taken on ${startPath}; if this page is a sign-in wall, run ${run}.`,
    };
  }
  return {
    kind: "signedOut",
    site: verdict.site,
    byMarker: true,
    detail: `${page} shows none of the ${marker.length} headings, links and buttons it showed signed in when the session for ${own.site} was saved ${saved}, so it reads as signed out. Run ${run}, then run again.${refusedNote(facts)}`,
  };
}

/**
 * The start page's facts and `startVerdict`. A refusal by the marker alone
 * is read again until the marker shows or SETTLE_MS has passed: an app that
 * draws its nav after a fetch is not signed out while it draws (a read is
 * a few ms; `sleep` is the caller's clock).
 */
export async function readStart(
  page: Page,
  askedUrl: string,
  files: readonly SessionFile[],
  signinCommand: string,
  sleep: (ms: number) => Promise<void>,
  bypass: BypassSent = "notOffered",
): Promise<{ facts: LandingFacts; verdict: LandingVerdict }> {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const facts = await readLandingFacts(page, askedUrl);
    const verdict = startVerdict(facts, files, signinCommand, bypass);
    if (
      verdict.kind !== "signedOut" ||
      verdict.byMarker !== true ||
      Date.now() >= deadline
    ) {
      return { facts, verdict };
    }
    await sleep(MARKER_POLL_MS);
  }
}

const MARKER_POLL_MS = 250;
