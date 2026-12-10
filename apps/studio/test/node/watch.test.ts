import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathFor, type StudioEvent } from "@demoman/studio-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventHub } from "../../src/events.js";
import { ABSENT_REVISION } from "../../src/kits.js";
import {
  type HomeFeeds,
  isTakesChange,
  type WatchFn,
  watchHome,
} from "../../src/watch.js";
import { type Harness, startStudio } from "./harness.js";
import { seedTake } from "./seed.js";

// Two kinds of case. Every exact count — "one event", "nothing" — runs on an
// injected watch the test drives with chosen filenames, and is judged after
// the feed says its settle's work has finished (`onSettled`), or, where
// nothing should settle at all, by the settle timers it armed. Neither is a
// race with the file system, so neither can flake under load. Only the
// smoke cases at the end use the real `fs.watch`, and they assert facts that
// only grow ("at least one event since"), which a slow machine delays but
// cannot falsify.

/** The feeds' settle, kept short: the injected cases wait for `onSettled`,
 *  never for a duration. */
const SETTLE = 10;
/** How long a real watch may take to report a take that landed. Measured
 *  here (2026-10-17, M-series Mac, FSEvents, settle 250 ms): 277-335 ms
 *  from the write to the event over ten runs, six of them with the
 *  compositor's suite running beside the lane. CI is about 5x slower and
 *  Ubuntu's inotify is a different backend; 25 s is room for both. */
const SMOKE_MS = 25_000;

const count = (sent: readonly StudioEvent[], type: StudioEvent["type"]) =>
  sent.filter((e) => e.type === type).length;

let home: string;
let h: Harness | null = null;
let feeds: HomeFeeds | null = null;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "studio-watch-"));
});
afterEach(async () => {
  vi.useRealTimers();
  feeds?.close();
  feeds = null;
  await h?.close();
  h = null;
  await rm(home, { recursive: true, force: true });
});

/** A WatchFn the test drives: `fire(path, ...names)` is fs.watch reporting
 *  a change to each name under the watched `path`. */
function drivenWatch() {
  const listeners = new Map<
    string,
    (event: string, filename: string | null) => void
  >();
  const watch: WatchFn = (path, _options, listener) => {
    listeners.set(path, listener);
    return { on: () => {}, close: () => {} };
  };
  return {
    watch,
    fire(path: string, ...names: (string | null)[]) {
      const listener = listeners.get(path);
      if (listener === undefined) {
        throw new Error(
          `no watch on ${path}; watched: ${[...listeners.keys()].join(", ")}`,
        );
      }
      for (const name of names) listener("rename", name);
    },
  };
}

/** Counts each feed's finished settles; `settled(feed, n)` resolves at the
 *  n-th, and fails naming what settled and what was sent if it never comes. */
function settles(sent: () => readonly StudioEvent[]) {
  const done: ("takes" | "kits")[] = [];
  const waiters = new Set<() => void>();
  return {
    onSettled: (feed: "takes" | "kits") => {
      done.push(feed);
      for (const w of waiters) w();
    },
    settled: (feed: "takes" | "kits", n: number) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          if (done.filter((f) => f === feed).length < n) return;
          waiters.delete(check);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `${feed} never settled ${n} times; settled: [${done.join(", ")}], sent: ${JSON.stringify(sent())}`,
            ),
          );
        }, 5_000);
        waiters.add(check);
        check();
      }),
  };
}

/** The feeds alone, on a driven watch and a hub that only records. */
async function drivenFeeds() {
  const sent: StudioEvent[] = [];
  const logs: string[] = [];
  const events: EventHub = {
    send: (e) => sent.push(e),
    handler: async () => ({ status: 200, json: {} }),
    size: () => 0,
    close: () => {},
  };
  const driven = drivenWatch();
  const s = settles(() => sent);
  feeds = await watchHome({
    home,
    events,
    log: (line) => logs.push(line),
    watch: driven.watch,
    settleMs: SETTLE,
    onSettled: s.onSettled,
  });
  return {
    sent,
    logs,
    fire: driven.fire,
    settled: s.settled,
    takes: join(home, "takes"),
  };
}

describe("isTakesChange", () => {
  it.each([
    ["t1", true],
    [".trash-1", true],
    ["t1/scene.json", true],
    ["t1/scene.json.tmp-1", true],
    // A run's last writes, after the scene: the take completes, then joins
    // its video. Each can land after the settle, and must announce again.
    ["t1/status.json", true],
    ["t1/status.json.4242.1765000000000.0f8c.tmp", true],
    ["t1/video.json", true],
    ["t1/video.json.4242.1765000000000.0f8c.tmp", true],
    ["t1/report.json", false],
    ["t1/thumbs/x.jpg", false],
    ["t1/frames/kf.jpg", false],
    ["t1/outputs.json", false],
    ["t1/.busy/lock", false],
    [null, true],
  ])("%s -> %s", (name, expected) => {
    expect(isTakesChange(name)).toBe(expected);
  });
});

describe("the takes feed", () => {
  it("a take's burst of writes sends one takes event", async () => {
    const f = await drivenFeeds();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.fire(
      f.takes,
      "t1",
      "t1/frames/k0.jpg",
      "t1/scene.json.tmp-1",
      "t1/scene.json",
    );
    // Red: arm a fresh timer per change without clearing the last one in
    // start()'s listener — three timers, three events.
    expect(vi.getTimerCount(), "one settle armed for the burst").toBe(1);
    vi.advanceTimersByTime(SETTLE);
    expect(f.sent).toEqual([{ type: "takes" }]);
  });

  it("writes under thumbs/, frames/, .busy/ and outputs.json arm nothing and send nothing", async () => {
    const f = await drivenFeeds();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.fire(
      f.takes,
      "t1/thumbs/x.jpg",
      "t1/frames/extra.jpg",
      "t1/.busy/lock",
      "t1/outputs.json",
    );
    // Red: isTakesChange = () => true — a settle is armed and a takes
    // event follows.
    expect(vi.getTimerCount(), "a settle was armed").toBe(0);
    vi.advanceTimersByTime(SETTLE * 10);
    expect(f.sent).toEqual([]);
    // The positive control: the same feed, live, arms for a scene.json.
    f.fire(f.takes, "t1/scene.json");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(SETTLE);
    expect(f.sent).toEqual([{ type: "takes" }]);
  });

  it("a run's frames, then its scene.json, are two events: the second is the one the page needs", async () => {
    // Review Focus 2: the runner writes frames first and scene.json last;
    // a page that read on the folder's event alone would not list the take.
    const f = await drivenFeeds();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.fire(f.takes, "t1", "t1/frames", "t1/frames/k0.jpg");
    vi.advanceTimersByTime(SETTLE);
    expect(count(f.sent, "takes")).toBe(1);
    f.fire(f.takes, "t1/frames/k1.jpg", "t1/bundle.json");
    expect(vi.getTimerCount(), "frames and the bundle arm nothing").toBe(0);
    f.fire(f.takes, "t1/scene.json");
    vi.advanceTimersByTime(SETTLE);
    expect(count(f.sent, "takes")).toBe(2);
  });
});

describe("the kits feed", () => {
  it("a kits.json whose bytes change sends kits; the same bytes again sends nothing", async () => {
    const f = await drivenFeeds();
    const body = '{"kits":[],"default":null}';
    await writeFile(join(home, "kits.json"), body);
    f.fire(home, "kits.json");
    await f.settled("kits", 1);
    expect(f.sent).toEqual([{ type: "kits" }]);

    await writeFile(join(home, "kits.json"), body);
    f.fire(home, "kits.json");
    await f.settled("kits", 2);
    // Red: drop kitsMoved's `now === announced` return — the same bytes
    // send a second kits event.
    expect(f.sent, "after the settle that read the same bytes").toEqual([
      { type: "kits" },
    ]);
  });

  it("a reset's .bak- copy and the home's other files arm nothing", async () => {
    const f = await drivenFeeds();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.fire(home, "kits.json.bak-1", "settings.json", "studio.json", "takes");
    // Red: isKitsName = () => true — a settle is armed for them.
    expect(vi.getTimerCount(), "a settle was armed").toBe(0);
    // The positive control: the atomic write's temp file is kits.json's.
    f.fire(home, "kits.json.123.tmp");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("a hand edit sends kits; the Studio's own PUT sends exactly one", async () => {
    const driven = drivenWatch();
    const s = settles(() => h?.sent ?? []);
    h = await startStudio(home, {
      watch: driven.watch,
      onSettled: s.onSettled,
    });
    await writeFile(join(home, "kits.json"), '{"kits":[],"default":null}');
    driven.fire(home, "kits.json");
    await s.settled("kits", 1);
    expect(count(h.sent, "kits")).toBe(1);

    const read = (await h.call(pathFor("kitsGet"))).json() as {
      revision: string;
    };
    const put = await h.call(pathFor("kitsPut"), {
      method: "PUT",
      headers: { "If-Match": read.revision },
      body: JSON.stringify({
        kits: [{ id: "k1", name: "Acme", branding: {} }],
        default: "k1",
      }),
    });
    expect(put.status, put.text).toBe(200);
    // The route announced its own write before it answered.
    expect(count(h.sent, "kits")).toBe(2);
    // And the file system reports that write too, after the answer.
    driven.fire(home, "kits.json");
    await s.settled("kits", 2);
    // Red: keep a direct events.send({ type: "kits" }) in kitsPut beside
    // the feed's announcement — three; or drop the feed's same-sha check —
    // the reported write is a third.
    expect(count(h.sent, "kits"), JSON.stringify(h.sent)).toBe(2);
  });

  it("an answer carries no unwatched sentence while the watch runs", async () => {
    h = await startStudio(home, { settleMs: SETTLE });
    const r = (await h.call(pathFor("kitsGet"))).json() as {
      unwatched: string | null;
      revision: string;
    };
    expect(r.unwatched).toBeNull();
    expect(r.revision).toBe(ABSENT_REVISION);
  });
});

describe("a watch that fails", () => {
  it("at start: GET takes and GET kits name it, and the log says it", async () => {
    // Red: catch the throw and drop it.
    const watch: WatchFn = () => {
      throw new Error("EMFILE: too many open files");
    };
    h = await startStudio(home, { watch });
    const takes = (await h.call(pathFor("takes"))).json() as {
      unwatched: string | null;
    };
    const kits = (await h.call(pathFor("kitsGet"))).json() as {
      unwatched: string | null;
    };
    expect(takes.unwatched).toContain("EMFILE");
    expect(takes.unwatched).toContain(join(home, "takes"));
    expect(kits.unwatched).toContain("EMFILE");
    expect(
      h.logs.filter((l) => l.includes("EMFILE")).length,
      h.logs.join("\n"),
    ).toBe(2);
  });

  it("later: watchFailed is sent and the next GET says so", async () => {
    const errorListeners: ((e: Error) => void)[] = [];
    let closed = 0;
    const watch: WatchFn = () => ({
      on: (_event, fn) => {
        errorListeners.push(fn);
      },
      close: () => {
        closed += 1;
      },
    });
    h = await startStudio(home, { watch });
    expect(errorListeners.length, "one listener per feed").toBe(2);
    const before = (await h.call(pathFor("takes"))).json() as {
      unwatched: string | null;
    };
    expect(before.unwatched).toBeNull();
    const events = await h.stream();
    try {
      (errorListeners[0] as (e: Error) => void)(new Error("EIO: gone"));
      const text = await events.waitFor((t) => t.includes("watchFailed"));
      expect(text).toContain('"feed":"takes"');
      expect(text).toContain("EIO: gone");
      expect(closed).toBe(1);
      const after = (await h.call(pathFor("takes"))).json() as {
        unwatched: string | null;
      };
      expect(after.unwatched).toContain("EIO: gone");
      const kits = (await h.call(pathFor("kitsGet"))).json() as {
        unwatched: string | null;
      };
      expect(kits.unwatched, "the other feed still runs").toBeNull();
    } finally {
      events.close();
    }
  });
});

/** Takes events in the stream's text after `from` characters. */
const takesAfter = (text: string, from: number) =>
  text.slice(from).split("event: takes\n").length - 1;

/** Where a smoke wait counts from: the stream's text and the hub's sends,
 *  taken together before the change the wait is for. */
type Mark = { text: number; sent: number };
const markOf = (
  harness: Harness,
  events: Awaited<ReturnType<Harness["stream"]>>,
): Mark => ({ text: events.text().length, sent: harness.sent.length });

/**
 * A smoke wait for a takes event after `at`, named when it times out
 * ("the stream never matched in 25000 ms", about half the runs on
 * one day, and the message did not say which of three waits it was). It
 * says how long it waited, what the hub was asked to send and what the
 * stream got since `at`, whether a feed says it is down, and the server's
 * log: nothing sent is a watch that heard nothing; sent but not streamed
 * is the socket. On Linux a null `unwatched` proves nothing (Node swallows
 * a recursive watch's start errors there, watch.ts), so the platform is
 * said too.
 */
async function waitNamed(
  name: string,
  harness: Harness,
  events: Awaited<ReturnType<Harness["stream"]>>,
  at: Mark,
): Promise<void> {
  const started = Date.now();
  try {
    await events.waitFor((t) => takesAfter(t, at.text) >= 1, SMOKE_MS);
  } catch (error) {
    throw new Error(
      `${name}: no takes event after ${Date.now() - started} ms on ${process.platform}. Sent since: ${JSON.stringify(harness.sent.slice(at.sent))}. Streamed since: ${JSON.stringify(events.text().slice(at.text))}. Unwatched: ${JSON.stringify(harness.feeds.unwatched())}. Log: ${JSON.stringify(harness.logs)}.`,
      { cause: error },
    );
  }
}

/**
 * Resolves once the takes watch has heard a write. A recursive watch on
 * macOS starts its FSEvents stream asynchronously, and a change made before
 * the stream is live is never reported: the red runs (`Sent since:
 * []`, no watch error, nothing in 25 s) were the case's own writes landing
 * first, and a watch made to start 3 s late gives the same failure. So a
 * marker at the top of `takes/` (a listing change) is written until a takes
 * event is sent, each write given longer than the 250 ms settle; then it is
 * removed and its reports spent.
 */
async function watchLive(harness: Harness): Promise<void> {
  const marker = join(home, "takes", ".watch-live");
  const started = Date.now();
  const before = harness.sent.length;
  // A takes event, not any send: a kits event or a watchFailed is not this
  // watch saying it is live.
  const heard = () =>
    harness.sent.slice(before).some((e) => e.type === "takes");
  let writes = 0;
  while (!heard()) {
    if (Date.now() - started > SMOKE_MS)
      throw new Error(
        `the takes watch heard none of ${writes} marker writes in ${SMOKE_MS} ms on ${process.platform}. Unwatched: ${JSON.stringify(harness.feeds.unwatched())}. Log: ${JSON.stringify(harness.logs)}.`,
      );
    await writeFile(marker, String(writes++));
    const wrote = Date.now();
    while (!heard() && Date.now() - wrote < 500)
      await new Promise((done) => setTimeout(done, 25));
  }
  await rm(marker);
  await quiet(harness);
}

/** Resolves once the hub has sent nothing for `ms`: a late report of an
 *  earlier change (FSEvents can deliver one twice, apart) is spent before
 *  the next change is counted. */
async function quiet(harness: Harness, ms = 1_000): Promise<void> {
  const started = Date.now();
  let count = harness.sent.length;
  let since = Date.now();
  while (Date.now() - since < ms) {
    if (Date.now() - started > SMOKE_MS)
      throw new Error(
        `the hub never went quiet for ${ms} ms: ${JSON.stringify(harness.sent)}`,
      );
    await new Promise((done) => setTimeout(done, 50));
    if (harness.sent.length !== count) {
      count = harness.sent.length;
      since = Date.now();
    }
  }
}

describe("the real fs.watch (smoke: facts that only grow)", () => {
  it(
    "a take that lands sends at least one takes event",
    async () => {
      h = await startStudio(home, { settleMs: 250 });
      const events = await h.stream();
      try {
        await watchLive(h);
        const from = markOf(h, events);
        const started = Date.now();
        await seedTake(home, { id: "t1" });
        await waitNamed("a landed take", h, events, from);
        console.info(
          `watch smoke: a landed take's event in ${Date.now() - started} ms`,
        );
      } finally {
        events.close();
      }
    },
    // watchLive and its quiet, then one named wait: each bounded by
    // SMOKE_MS, so a slow one fails with its own words, not vitest's.
    SMOKE_MS * 4,
  );

  it(
    "a folder that already sent one sends another when scene.json lands, and another when it is deleted",
    async () => {
      h = await startStudio(home, { settleMs: 250 });
      const events = await h.stream();
      try {
        await watchLive(h);
        // The runner's order: the folder and its frames first.
        const frames = join(home, "takes", "t1", "frames");
        const folder = markOf(h, events);
        await mkdir(frames, { recursive: true });
        await writeFile(join(frames, "k0.jpg"), "pixels");
        await waitNamed("the folder and its frames", h, events, folder);

        // Then the rest of the take, scene.json last. Counted once the
        // folder's own reports are spent, so only scene.json can answer.
        await quiet(h);
        const landing = markOf(h, events);
        await seedTake(home, { id: "t1" });
        await waitNamed("scene.json landing", h, events, landing);
        const listed = (await h.call(pathFor("takes"))).json() as {
          scenes: { meta: { id: string } }[];
        };
        expect(listed.scenes.map((s) => s.meta.id)).toEqual(["t1"]);

        await quiet(h);
        const deleting = markOf(h, events);
        const r = await h.call(pathFor("takeDelete", { id: "t1" }), {
          method: "DELETE",
        });
        expect(r.status, r.text).toBe(200);
        await waitNamed("the delete", h, events, deleting);
      } finally {
        events.close();
      }
    },
    // watchLive and its quiet, then three named waits and two quiets.
    SMOKE_MS * 8,
  );
});
