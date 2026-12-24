// apps/runner/src/executor/snapshot.ts
import { failure, type Outcome } from "@demoman/agent-bridge";
import {
  createNavigatingGuard,
  createOcclusionGuard,
} from "@demoman/replay-engine";
import {
  chooseRunSize,
  isHttpUrl,
  kitsForSnapshot,
  messageOf,
  snapshotOnStage,
} from "@demoman/run-core";
import {
  DEVICE_IDS,
  type DeviceId,
  DeviceIdSchema,
} from "@demoman/scene-schema";
import type { BrowserContext } from "playwright";
import type { BrowserSession } from "./browser.js";
import { readKits } from "./kits.js";
import { readStart } from "./landing.js";
import { measureViewport, pageSnapshotTargets } from "./page-ops.js";
import type { SessionsLoaded } from "./session-loader.js";
import type { SessionChoice } from "./sessions.js";

/**
 * The `snapshot` op: run-core's `snapshotOnStage`, run on the CLI's own
 * page, plus the sign-in verdict and the kits. Refuses before opening
 * anything for a url or a device it cannot use.
 */
export async function snapshotOp(
  args: Record<string, unknown>,
  deps: {
    session: BrowserSession;
    home: string;
    log: (line: string) => void;
    loadSessions: (
      context: BrowserContext,
      choice: SessionChoice | null,
    ) => Promise<SessionsLoaded>;
    signinCommand: string;
    /** The size of the flow the call names (`flowSizeOf`), or why it could
     *  not be read; both absent for a new flow. */
    flowSize?: { width: number; height: number };
    flowSizeUnread?: string;
  },
): Promise<Outcome> {
  const url = typeof args.url === "string" ? args.url : "";
  if (!isHttpUrl(url)) {
    return failure(
      "nonHttpTarget",
      `the url must be an http(s) URL — "${url}" is not one`,
    );
  }
  const contains =
    typeof args.contains === "string" && args.contains !== ""
      ? args.contains
      : null;
  let device: DeviceId | null = null;
  if (args.device !== undefined && args.device !== null) {
    const known = DeviceIdSchema.safeParse(args.device);
    if (!known.success) {
      const raw =
        typeof args.device === "string"
          ? args.device
          : JSON.stringify(args.device);
      return failure(
        "invalidDevice",
        `no device "${raw}" — use one of ${DEVICE_IDS.join(", ")}`,
      );
    }
    device = known.data;
  }

  // A page of its own: a phone snapshot's emulation and every call's
  // heartbeat stay on the page they were put on (`BrowserSession.stage`).
  const staged = await deps.session.stage();
  if (!staged.ok) return failure(staged.reason, staged.detail);
  const { page, cdp, clock } = staged.stage;
  const loaded = await deps.loadSessions(staged.stage.context, null);
  if (!loaded.ok) return failure(loaded.reason, loaded.detail);

  // As a run chooses it (run.ts), so the targets listed are the layout the
  // run films.
  const desktop = chooseRunSize({
    scriptViewport: undefined,
    device: undefined,
    flow: deps.flowSize,
    flowUnread: deps.flowSizeUnread,
    screen: deps.session.namedScreen(),
  });
  const occlusion = createNavigatingGuard({
    guard: createOcclusionGuard({ cdp, clock }),
    cdp,
    url,
    sleep: clock.sleep,
  });
  const outcome = await snapshotOnStage(
    {
      cdp,
      occlusion,
      sleep: clock.sleep,
      snapshotTargets: pageSnapshotTargets(page),
      measureViewport: () => measureViewport(page),
    },
    url,
    contains,
    device,
    desktop,
  );
  if (!outcome.ok) return outcome;
  let session: "saved" | "none" | "signedOut" | "unchecked";
  let sessionDetail: string | null = null;
  let protection: "vercel" | undefined;
  try {
    const { verdict } = await readStart(
      page,
      url,
      loaded.files,
      deps.signinCommand,
      clock.sleep,
    );
    if (verdict.kind === "signedOut") {
      session = "signedOut";
      sessionDetail = verdict.detail;
      if (verdict.protection === true) protection = "vercel";
    } else {
      session = verdict.saved ? "saved" : "none";
      sessionDetail =
        verdict.unmarked ??
        verdict.markerMissed ??
        verdict.sessionStorageRefused ??
        null;
    }
  } catch (error) {
    session = "unchecked";
    sessionDetail = `the page could not be checked for a sign-in page (${messageOf(error)})`;
  }
  return {
    ok: true,
    value: {
      ...outcome.value,
      session,
      sessionDetail,
      // No sign-in passes Vercel's protection: the account is not retried.
      ...(protection === undefined ? {} : { protection }),
      kits: kitsForSnapshot(await readKits(deps.home)),
    },
  };
}
