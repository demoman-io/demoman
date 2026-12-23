import type { HeldVideo } from "@demoman/compositor";
import type { NetworkWatch } from "./network-watch.js";
import type { CdpSession, Clock } from "./types.js";

/** One video frame of page time at 30 fps, the default: a clock takes its
 *  own (`HeldClock.frameMs`), and a repo may record at 60. */
export const HELD_FRAME_MS = 1000 / 30;

/** A grant expires once the page has run what falls due in it (milliseconds in
 *  the spike); Chrome that never says so, a crashed or detached renderer, would
 *  hold the recording for good. 15 s is the spike's watchdog: room for a page's
 *  own long task, short enough to say what happened. */
export const GRANT_EXPIRY_TIMEOUT_MS = 15_000;

/** Tasks a page may run back to back in a grant before Chrome moves its
 *  clock on regardless. Under `advance` page time moves only once the page
 *  has nothing left to run, so work that repeats until time passes never
 *  ends: React restarts a navigation's render until about 270 ms have gone,
 *  and 4 of 5 recordings of one app's form stopped there (2026-12-21).
 *  Above ordinary work, whose task count can differ between machines (at
 *  most 379 in 50 ms, measured on that app); low enough that a page of 2 ms
 *  tasks is moved on in about 1 s, well inside `GRANT_EXPIRY_TIMEOUT_MS`.
 *  Chrome starts the count again at every timer of the page's that falls due,
 *  so one grant can cost several caps. */
export const GRANT_TASK_CAP = 500;

/** The cap for a grant that follows one the page ran past its cap
 *  (`starved` in `pinAnimationsScript`): work repeating until time passes
 *  goes on doing so, at the full cap for 1.6 to 4.7 s a frame (React's 300 ms
 *  of it, 22 s of a 46 s recording, measured 2026-12-22). React reads its
 *  clock so often that `CLOCK_READ_CAP` now ends that loop first; this is for
 *  tasks that read it less. Still more tasks a frame than such a page gets on
 *  a real clock (about 20 of 1.6 ms). Below ordinary work, so how many tasks a
 *  machine runs can decide which frame that work shows in: only while the page
 *  has more than it can finish, and for `STARVED_MS`. */
export const STARVED_TASK_CAP = 50;

/** Held time the small cap holds for; the whole one is back after it, until
 *  the page has been idle. Past React's 300 ms, so its loop is over by then,
 *  and a page behind only because the cap is small catches up. A page whose
 *  clock was moved on (`CLOCK_READ_CAP`) is past its wait sooner, never later.
 *  shortcut: a loop that runs longer costs whole caps from there on; upgrade
 *  if an app shows one. */
export const STARVED_MS = 330;

/** Reads of its clock a page may make at one held instant before each further
 *  one moves that page's clock on (`heldFramesScript`). Page time stands
 *  still while a script runs, so one that loops until time passes
 *  (`while (Date.now() < end);`) never ends, and the task cap above never
 *  sees its one task end. Counted, not timed, so the page reads the same times
 *  on any machine. Real Chrome makes at least 8 million such reads a second
 *  (measured 2026-12-22): far more than a page's own work makes at one instant,
 *  and under a tenth of a second of a loop's. */
export const CLOCK_READ_CAP = 100_000;

/** Page ms the first reads past `CLOCK_READ_CAP` move the clock on, each:
 *  about the time a read takes, so a script that only reads a little too often
 *  drifts by what it would have cost. */
const CLOCK_READ_MS = 0.001;
/** Every so many reads past the cap the step doubles, `CLOCK_READ_DOUBLINGS`
 *  times at most: a loop that works on each pass makes few passes a second,
 *  and must end inside `GRANT_EXPIRY_TIMEOUT_MS`. A 700 ms loop ends in
 *  162,000 passes, a 5 s one in 190,000. */
const CLOCK_READ_DOUBLE = 10_000;
const CLOCK_READ_DOUBLINGS = 9;

/** Real time a second read of the page is given once a frame's read went
 *  unanswered: a page whose script is not running answers in milliseconds. */
export const SECOND_READ_MS = 1000;

/** Real time a held video's seek is given to show its frame, from the end
 *  of the frame's grant, before the video is let go (spec §5, §6). A
 *  budget, not a decision boundary: a seek landed at most 110 ms after its
 *  grant on the Mac and 58 ms on Linux (measured 2026-11-30), and CI is
 *  about 5x slower. */
export const VIDEO_SEEK_WAIT_MS = 2000;

/** Real time, from the end of the frame's grant, a held video that landed
 *  where a superseded seek's frame could stand is looked at again for its
 *  own seek's frame, which comes after the stale one: 21 ms after the grant
 *  at most, and 17 to 18 ms after the stale frame, on the Mac (measured
 *  2026-12-01, apps/runner/compare/held-probe-video-superseded.mjs with
 *  TIMES=1, 180 seeks), and a seek's frame at most 110 ms after its grant
 *  (`VIDEO_SEEK_WAIT_MS`). A few frames of real time: past it the frame is
 *  taken unconfirmed, so a seek whose own frame never comes costs this
 *  much, not the whole budget. 250 ms holds on CI: the Mac's worst stale
 *  then own landing was 21 ms, about 105 ms at CI's 5x slower. One slower
 *  than that is taken unconfirmed, and said. */
const STALE_WAIT_MS = 250;

/** Real time between two looks at whether a held video landed. */
const VIDEO_POLL_MS = 2;

/** Page scripts of the held frames script's video hold (`heldFramesScript`). */
const SEEK_VIDEOS = "(v) => window.__demomanSeekVideos?.(v) ?? 0";
const VIDEOS_LANDED = "(v) => window.__demomanVideosLanded?.(v) ?? null";
const releaseVideo = (key: string, why: string) =>
  `(v) => window.__demomanReleaseVideos?.(${JSON.stringify([key])}, v, ${JSON.stringify(why)})`;
const standVideos = (keys: string[]) =>
  `(v) => window.__demomanStandVideos?.(${JSON.stringify(keys)}, v) ?? null`;

/** Each video the clock saw, and what holding it cost (spec §7): the take's
 *  record, owned by the bundle schema. */
export type { HeldVideo };

/** Page script: where the page is and how far its document loaded, for the
 *  sentence of a read it did not answer. */
const PAGE_FACTS = `() => [location.href, document.readyState]`;

const SILENT = Symbol("silent");

/** A frame's read that went unanswered on a page that answered a second
 *  read: no script holds it, so the frame is taken again a frame of page
 *  time later (`shoot`). */
class Retake extends Error {
  constructor(
    message: string,
    /** How the first read ended, in words ("answered 16012 ms after it was
     *  asked", "failed … (why)", "was refused (why)"); null while it is
     *  still pending. */
    readonly ended: () => string | null,
    /** The read, as the sentence names it ("its screenshot"). */
    readonly what: string,
    /** The first read's answer once it came: how long after it was asked,
     *  and the held time when it came, which is the time its picture
     *  shows (a screenshot waits for the next frame drawn); null until
     *  then. */
    readonly late: () => { value: unknown; ms: number; heldAt: number } | null,
  ) {
    super(message);
  }
}

/** The screenshot read, as the sentence names it: `shoot` stands its late
 *  answer in for a hung retake, and no other read's. */
const SCREENSHOT = "its screenshot";

/** Chrome's refusal of one capture, which a slow machine gives now and
 *  then: taken again once, not given way to. */
const REFUSED = /Unable to capture screenshot/;

/** A retake's screenshot that went unanswered where its caller can go on
 *  past it (`answered`'s `spare`): with the first read's late picture in
 *  its place, or with no frame there. The run is not given up, and the
 *  caller says which. */
class Spared extends Error {
  /** Counts the held videos of the frame not confirmed, once a picture
   *  stands in for it: the first's picture is of another held time. */
  videos: () => void = () => undefined;
}

/** `p`'s answer or its error, or SILENT after SECOND_READ_MS. */
const bounded = (p: Promise<unknown>): Promise<unknown> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
    new Promise((r) => {
      timer = setTimeout(() => r(SILENT), SECOND_READ_MS);
    }),
  ]).finally(() => clearTimeout(timer));
};

/** Real time the walk itself spends between two frames of a stretch that
 *  counts as the server's: its own work there (a condition read, a few page
 *  calls) is milliseconds; past this it is a call of the walk's that stuck,
 *  which the server did not take (a 30 s stretch on CI ubuntu, 2026-11-15).
 *  shortcut: a fixed bound, not the walk telling the clock; upgrade if a
 *  walk's honest work between frames comes near it. */
export const WALK_GAP_CREDIT_MS = 2000;

/** 30 · (1000/30) is 1000.0000000000001, as 60 · (1000/60) is: held times
 *  are compared this loosely, so a sleep of no more than this moves no page
 *  time, and a caller looping until a held time is reached must stop within
 *  it. */
export const HELD_EPS_MS = 1e-6;
const EPS = HELD_EPS_MS;

/** Page time a playing video's `currentTime` may stand still across before
 *  it is said to have stopped: a video frozen on one picture reads as a
 *  still in the recording. Counted in captured frames of the
 *  clock's length. */
const VIDEO_STALL_MS = 500;

/** Page time a video may wait to start playing before it is said:
 *  `compare/held-push.sh`'s clip, at about 80 KB/s, started 1.7 s in, paced
 *  (measured 2026-11-19). Counted in captured frames. */
const VIDEO_WAIT_MS = 3000;

/** Page script: pins every animation in the document to the held time (ms),
 *  and answers the ones it could not pin, each named once.
 *  An animation's own currentTime runs on Chrome's real clock, so it starts at
 *  the held time it is first seen at; it is finished at its end, so a library
 *  waiting for `animationend` still hears it, and pinned again from the frame
 *  the page is seen playing it again. A scroll-driven animation follows the
 *  scroll, which the walk moves, so it is left alone.
 *  An animation the page itself holds paused is the page's picture, and is left
 *  where it is: one first seen paused, until the page plays it, and a CSS
 *  animation whose element says `animation-play-state: paused`, for as long as
 *  it does (a progress ring scrubbed by a negative delay swept from 0 to full
 *  under the pin; review of 2026-11-16). It goes on from where it stood.
 *  A script's `pause()` of an animation the pin already holds cannot be told
 *  from the pin's own, so it plays on; `heldFramesScript` marks the page's
 *  call, and the animation is answered by name, once.
 *  shortcut: said, not held; upgrade if an app shows it.
 *  An animation at a playbackRate other than 1 is not pinned (played at
 *  rate 1, a reversed one ran forward and snapped back): it is answered by
 *  name and runs on Chrome's clock.
 *  A playing <video> runs on Chrome's real clock too, and is not held: it is
 *  answered once, so the report says it (measured 2026-11-15: every frame of
 *  one apart between two held recordings).
 *  shortcut: said, not held, and only a video of this document (none in a
 *  shadow root or a frame); holding one means seeking it every frame.
 *  One whose `currentTime` stands still while playing (its data stalled)
 *  is said too, once per video (`VIDEO_STALL_MS`).
 *  One waiting to start (autoplay, nothing played yet, still fetching short
 *  of the data to play through), and one the hold waits on for its data
 *  ("wait": a play() of the page's), is said once it has waited
 *  `VIDEO_WAIT_MS` of frames.
 *  Answers `{ said, video }`: what it could not pin, and whether a video
 *  plays or waits to, which the clock paces to real time; with the held
 *  frames script, `holding`, the `videos` it recorded, and the held videos
 *  it leaves `unjudged` for the capture (heldFramesScript).
 *  A video in a same-origin frame (an embedded player) or a shadow root is
 *  not seen here: `heldFramesScript` says it (a frame of another origin is
 *  said as one on its own clock, play.ts).
 *  Its picture is Chrome's real-time playback, not `currentTime`, which
 *  follows the page's clock: it starts ahead, and gains on every frame the
 *  machine falls behind, until it stands on the clip's last frame while
 *  `currentTime` plays on, and a loop restarts only once `currentTime`
 *  reaches the end (1.3 s ahead from the start, and a loaded Mac's
 *  stood on 3.97 s of 4 while `currentTime` went 1.97 to 2.57). So the
 *  frames it presents are counted too (`requestVideoFrameCallback`), and a
 *  picture that stands on the clip's last frame, ahead of `currentTime`,
 *  for `VIDEO_STALL_MS` of frames is said, once per source.
 *  Built for a frame length: its waits are times, so at 60 fps it counts
 *  twice the frames. */
export const pinAnimationsScript = (frameMs: number): string => {
  const stallPins = Math.round(VIDEO_STALL_MS / frameMs);
  const waitPins = Math.round(VIDEO_WAIT_MS / frameMs);
  return `(v, server) => {
  const unpinned =
    typeof window.__demomanFlushFrames === "function" ? window.__demomanFlushFrames(v, server) : [];
  const cssPaused = (a) => {
    const el = a.animationName && a.effect && a.effect.target;
    if (!el) return false;
    const cs = getComputedStyle(el, a.effect.pseudoElement || null);
    const states = cs.animationPlayState.split(", ");
    const i = cs.animationName.split(", ").indexOf(a.animationName);
    return i !== -1 && states[i % states.length] === "paused";
  };
  const nameOf = (a) =>
    (a.animationName || a.transitionProperty || a.id || "an animation") + " on " +
    (a.effect?.target?.tagName?.toLowerCase() ?? "no element");
  const ownPause = window.__demomanPause;
  for (const a of document.getAnimations()) {
    if (a.__unpinned) continue;
    if (a.timeline && !(a.timeline instanceof DocumentTimeline)) continue;
    if ((a.playbackRate ?? 1) !== 1) {
      a.__unpinned = true;
      if (a.__v0 !== undefined) a.play();
      unpinned.push(nameOf(a) + ": plays at rate " + a.playbackRate + ", which the held clock does not play");
      continue;
    }
    // A script's pause() since the last frame (heldFramesScript marks it).
    const scripted = a.__pausedByPage === true;
    a.__pausedByPage = false;
    // The page's own pause: left where it is, and it goes on from there.
    a.__pagePaused = a.__v0 === undefined ? a.playState === "paused" || cssPaused(a) : cssPaused(a);
    if (a.__pagePaused) {
      if (a.__v0 === undefined) a.__waited = true;
      else a.__v0 = v - (a.currentTime ?? 0);
      continue;
    }
    // Only a pause that stuck: one the page played again, or finished, is
    // not one.
    if (scripted && a.playState === "paused" && a.__v0 !== undefined && !a.__done && !a.__pauseSaid) {
      a.__pauseSaid = true;
      unpinned.push(nameOf(a) + ": the page paused it, and it played on: the held clock does not see a script's pause");
    }
    if (a.__waited) {
      a.__waited = false;
      a.__v0 = v - (a.currentTime ?? 0);
    }
    if (a.__done) {
      if (a.playState !== "running") continue;
      a.__done = false;
      a.__v0 = v;
    }
    try {
      a.__v0 ??= v;
      const t = v - a.__v0;
      const end = a.effect?.getComputedTiming().endTime ?? Number.POSITIVE_INFINITY;
      if (Number.isFinite(end) && t >= end) {
        a.finish();
        a.__done = true;
      } else {
        if (ownPause) ownPause.call(a);
        else a.pause();
        a.currentTime = t;
      }
    } catch (e) {
      a.__unpinned = true;
      unpinned.push(nameOf(a) + ": " + (e && e.message ? e.message : String(e)));
    }
  }
  const stalls = (window.__demomanVideoStalls ??= new WeakMap());
  const query = window.__demomanQuery ?? ((s) => document.querySelectorAll(s));
  let video = false;
  let holding = false;
  // heldFramesScript's: holds what it can, says why not.
  const hold = window.__demomanHoldVideo;
  // A video waiting for its data: said once it has waited VIDEO_WAIT_MS of
  // frames, held one to come (its play() pending, or held for its data) or
  // not (autoplay).
  const waited = (m) => {
    const w = stalls.get(m) ?? { t: m.currentTime, n: 0, said: false };
    stalls.set(m, w);
    w.waited = (w.waited ?? 0) + 1;
    if (w.waited === ${waitPins})
      unpinned.push("a video waited ${Math.round((waitPins * frameMs) / 1000)} s for its data and had not started playing");
  };
  for (const m of query("video")) {
    const h = hold ? hold(m, v, unpinned) : undefined;
    if (h === "held") holding = true;
    if (h === "wait") {
      video = true;
      waited(m);
    }
    if (h !== undefined) continue;
    if (m.ended) continue;
    if (m.paused) {
      // The page's pause: a stall is counted from where it plays again.
      const was = stalls.get(m);
      if (was !== undefined) {
        was.n = 0;
        if (was.shown !== undefined) was.shown.n = 0;
      }
      // Autoplay starts once Chrome has the data to play through: on a
      // clock ahead of real time, never. Only one still fetching
      // waits for it (networkState 2, NETWORK_LOADING): a broken source, or
      // one Chrome stopped loading, is not paced or said as waiting.
      if (!m.autoplay || m.played.length > 0 || m.readyState >= 4) continue;
      if (m.error || m.networkState !== 2) continue;
      video = true;
      // A video that played and loads a new source waits again: its entry
      // may be the playing one's, with no count yet.
      waited(m);
      continue;
    }
    video = true;
    // A stream the hold said it does not hold is not said again.
    if (!window.__demomanVideoSaid && !(window.__demomanVideoTold && window.__demomanVideoTold(m))) {
      window.__demomanVideoSaid = true;
      unpinned.push("a playing video runs on its own clock: it was not held");
    }
    const s = stalls.get(m) ?? { t: m.currentTime, n: 0, said: false };
    stalls.set(m, s);
    if (s.shown === undefined && typeof m.requestVideoFrameCallback === "function") {
      s.shown = { src: m.currentSrc, frames: 0, at: 0, seen: 0, n: 0, said: false };
      const shown = s.shown;
      const count = (_, meta) => {
        shown.frames++;
        shown.at = meta.mediaTime;
        m.requestVideoFrameCallback(count);
      };
      m.requestVideoFrameCallback(count);
    }
    const shown = s.shown;
    // A new source starts its count, and its say, afresh.
    if (shown !== undefined && shown.src !== m.currentSrc)
      Object.assign(shown, { src: m.currentSrc, frames: 0, at: 0, seen: 0, n: 0, said: false });
    if (shown !== undefined && shown.frames > 0) {
      // Only on its last frame (a quarter second: a frame at 4 fps and up)
      // has a real-time picture nothing left to show: a held frame or a
      // stall elsewhere is not this.
      const ahead = shown.at > m.currentTime && m.duration - shown.at <= 0.25;
      if (shown.seen !== shown.frames || !ahead) {
        shown.seen = shown.frames;
        shown.n = 0;
      } else if (++shown.n === ${stallPins} && !shown.said) {
        shown.said = true;
        unpinned.push("a video's picture stood on its last frame while it played (its picture at " + shown.at.toFixed(2) + " s of " + m.duration.toFixed(2) + ", its currentTime at " + m.currentTime.toFixed(2) + " s): its picture plays in real time, ahead of the take");
      }
    }
    if (s.t !== m.currentTime) {
      s.t = m.currentTime;
      s.n = 0;
    } else if (++s.n === ${stallPins} && !s.said) {
      s.said = true;
      // Its state, so a stop on a machine nobody can watch says why.
      const b = m.buffered.length > 0 ? m.buffered.end(m.buffered.length - 1) : 0;
      unpinned.push("a video stopped on one frame while playing (at " + m.currentTime.toFixed(2) + " s of " + m.duration.toFixed(2) + ", readyState " + m.readyState + ", buffered to " + b.toFixed(2) + " s, networkState " + m.networkState + ")");
    }
  }
  // Whether the page still had tasks to run when its last grant ended: a
  // background task runs once they are done, so one that had to wait for the
  // end was behind work the cap moved the time past. Posted 1 ms into the
  // frame: work that starts with the frame can start after a task posted now
  // has run. From an ordinary task, which Chrome also holds back for a frame
  // after a click or a key: if that one was late too, this says nothing. Late
  // is less than 10 ms before the end: Chrome can start a background task that
  // long after its turn on an idle page, over half a frame at 60 fps. By
  // Chrome's page time, so the same on any machine; the page's own clock can
  // stand moved on past a loop since a task ran (\`__demomanMoved\`), and every
  // time before it reads as early. A frame taken again at one held time has
  // had no grant since.
  const last = window.__demomanIdle;
  const post = window.__demomanPostTask;
  if (post && last?.v !== v) {
    const now = window.__demomanNow;
    const end = now() - 1;
    const next = (window.__demomanIdle = {
      v,
      starved: last?.at < end - 10 && !(last.idleAt < end),
    });
    const idle = () => { next.idleAt = now(); };
    post(() => {
      next.at = now();
      post(idle, { priority: "background" });
    }, { delay: 1 });
  }
  return { said: unpinned, moved: window.__demomanMoved ? window.__demomanMoved.ms : 0, starved: window.__demomanIdle ? window.__demomanIdle.starved : false, video, holding, videos: hold ? window.__demomanHeldVideos() : [], unjudged: hold ? window.__demomanUnjudged(v) : [] };
}`;
};

/** `pinAnimationsScript` at 30 fps. */
export const PIN_ANIMATIONS = pinAnimationsScript(HELD_FRAME_MS);

/** Page script for every document of a held recording: Chrome runs
 *  animation frames on its real clock even while page time is held
 *  (measured 2026-11-15, apps/runner/compare/held-probe-matrix.mjs), so the
 *  page's `requestAnimationFrame` queues instead, and `pinAnimationsScript` runs
 *  the queue once per captured frame (`__demomanFlushFrames(heldMs, server)`),
 *  as a browser runs one frame's callbacks. A callback asked for inside a
 *  frame runs on the next. `server`: the frame was shot following the
 *  server, which a callback reads as `window.__demomanServerFrame` (a held
 *  settle counts no such frame).
 *
 *  The callbacks' timestamp is the held time on this document's clock, not a
 *  read of `performance.now()`, which Chrome clamps to 100 µs with a jitter
 *  of its own each run (measured 2026-11-15, compare/held-probe-timestamps.mjs):
 *  the document's start is read once against the held time and put on the
 *  frame grid, which the jitter cannot move it off. A document started on a
 *  frame (any the walk starts) reads its own clock to within that jitter.
 *
 *  A frame this document cannot reach (another origin kept in this renderer,
 *  a sandboxed one) is never run by it: such a frame, and every frame in it,
 *  keeps Chrome's own animation frames, and is answered once by name, with
 *  what the pin could not hold. Chrome's own stays at `__demomanRaf` for Demoman's probes that
 *  must not wait on a captured frame.
 *
 *  A held recording's browser plays no smooth scroll (Chrome runs one on its
 *  real clock), so a scroll the page asks to be smooth is a jump: the first
 *  one that moved anything is answered, once, with what the pin could not
 *  hold (the author's ruling, 2026-11-16).
 *  shortcut: only a scroll a script asks for (scrollTo, scrollBy,
 *  scrollIntoView), smooth by its own word or the root's `scroll-behavior`;
 *  a link to an anchor on a smooth-scrolling page is not seen. Upgrade if an
 *  app shows it.
 *
 *  Two things the pin cannot see are said from here, once each: an
 *  animation the page's script paused (`Animation.prototype.pause` marks
 *  it; the pin names it), and a playing video in this frame or in an open
 *  shadow root of the page, which no one holds or paces.
 *
 *  A script that loops until time passes has the page's clock moved on for it
 *  (`CLOCK_READ_CAP`), and it stays moved: `Date`, `performance.now()` and the
 *  frames' timestamps (animation and video) go on together, `moved.ms` ahead
 *  of held time, as after a wait. One count for a page and the frames it can
 *  reach, and the clock hands it to the next document (`createHeldClock`), so
 *  no page's `Date` is before the last one's. Said once a loop's own wait is
 *  1 ms: the wait is not in the video.
 *  shortcut: a loop in a worker still never ends, an event's `timeStamp` does
 *  not move with the rest, and a frame this script cannot say (below) moves on
 *  unsaid; upgrade if an app shows one.
 *
 *  Built for the clock's frame length, so the page's grid is the clock's. */
export const heldFramesScript = (frameMs: number): string => `(() => {
  if (window.__demomanFlushFrames) return;
  // The page's clocks, moved on past a loop that waits on them. Before the
  // return below: a loop in such a frame holds the page's renderer too.
  const perf = performance;
  const ownNow = perf.now;
  let readAt = -1;
  let reads = 0;
  let moved = { ms: 0 };
  try { moved = window.parent.__demomanMoved || moved; } catch (e) {} // another origin's parent: its own count
  Object.defineProperty(window, "__demomanMoved", { value: moved });
  let waited = 0; // by this document's own reads
  const movedOn = () => {
    const t = ownNow.call(perf);
    if (t !== readAt) {
      readAt = t;
      reads = 0;
    } else if (++reads > ${CLOCK_READ_CAP}) {
      const step = ${CLOCK_READ_MS} * 2 ** Math.min(${CLOCK_READ_DOUBLINGS}, Math.floor((reads - ${CLOCK_READ_CAP}) / ${CLOCK_READ_DOUBLE}));
      waited += step;
      moved.ms += step;
    }
    return moved.ms;
  };
  // A callback Chrome runs with its own time, given the page's.
  const onPageTime = (cb) => typeof cb !== "function" ? cb : (at, meta) =>
    meta === undefined ? cb(at + moved.ms) : cb(at + moved.ms, {
      ...meta,
      presentationTime: meta.presentationTime + moved.ms,
      expectedDisplayTime: meta.expectedDisplayTime + moved.ms,
    });
  if (window.Performance && window.Date) {
    const Own = window.Date;
    const ownDateNow = Own.now;
    const dateNow = () => Math.floor(ownDateNow() + movedOn());
    window.Performance.prototype.now = function now() {
      return ownNow.call(this) + movedOn();
    };
    Own.now = function now() { return dateNow(); };
    window.Date = new Proxy(Own, {
      construct: (own, args, as) => Reflect.construct(own, args.length ? args : [dateNow()], as),
      apply: (own) => new own(dateNow()).toString(),
    });
    Own.prototype.constructor = window.Date;
  }
  if (window !== window.parent) {
    // Queued only for a parent that runs the queue (its script ran before
    // this frame existed); one that cannot be reached, or itself kept
    // Chrome's frames, runs none: Chrome's own frames.
    let run = false;
    try { run = !!window.parent.__demomanFlushFrames; } catch (e) {}
    if (!run) {
      const own = window.requestAnimationFrame;
      window.requestAnimationFrame = function requestAnimationFrame(callback) {
        return own.call(window, onPageTime(callback));
      };
      const video = window.HTMLVideoElement && window.HTMLVideoElement.prototype;
      const ownFrame = video && video.requestVideoFrameCallback;
      if (ownFrame)
        video.requestVideoFrameCallback = function requestVideoFrameCallback(callback) {
          return ownFrame.call(this, onPageTime(callback));
        };
      return;
    }
  }
  const request = window.requestAnimationFrame.bind(window);
  // Read before the page's own scripts run: a page that replaces it (a hostile
  // one) would otherwise stop the pin on every frame.
  const all = document.querySelectorAll;
  const query = (s) => all.call(document, s);
  const FRAME = ${frameMs};
  // Held ms a video may go without a source before it is said (holdVideo).
  const SOURCELESS_MS = 1000;
  const queue = new Map();
  const said = new Set();
  let last = 0;
  let origin = null;
  window.requestAnimationFrame = function requestAnimationFrame(callback) {
    if (typeof callback !== "function") return request(callback);
    queue.set(++last, callback);
    return last;
  };
  window.cancelAnimationFrame = function cancelAnimationFrame(id) {
    queue.delete(id);
  };
  // The page's pause() of an animation is marked for the pin, which cannot
  // tell it from its own; Demoman's own pauses call __demomanPause.
  const proto = window.Animation && window.Animation.prototype;
  const ownPause = proto && proto.pause;
  if (typeof ownPause === "function")
    proto.pause = function pause() {
      this.__pausedByPage = true;
      return ownPause.apply(this, arguments);
    };
  // A video the pin does not see, playing or waiting to start (as the pin
  // counts one): in a frame, or in an open shadow root of the page. A frame
  // says its own: Chrome runs this script in an iframe with no src that the
  // page fills, too (measured 2026-11-28).
  // shortcut: said, not held, nor the take paced to it as the pin's videos
  // are; a closed shadow root is not looked in. Upgrade if an app's embed
  // shows frozen.
  const framed = window !== window.parent;
  const UNSEEN = "a video in " + (framed ? "a frame" : "a shadow root") +
    " plays, or waits to start, on its own clock: it was not held, nor the take kept to real time for it";
  const plays = (el) => el.tagName === "VIDEO" && !el.ended && (!el.paused ||
    (el.autoplay && el.played.length === 0 && el.readyState < 4 && !el.error && el.networkState === 2));
  const unseenPlays = () => {
    const roots = [];
    for (const el of query("*")) {
      if (framed && plays(el)) return true;
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
    for (let i = 0; i < roots.length; i++)
      for (const el of roots[i].querySelectorAll("*")) {
        if (plays(el)) return true;
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    return false;
  };
  // The look walks the whole document, so it is taken every 15th frame
  // (half a second at 30 fps), the first frame first.
  let looks = 0;
  const named = (el) => {
    let o = "null";
    try { o = new URL(el.getAttribute("src") || "about:srcdoc", location.href).origin; } catch (e) {} // an address it never named: said as sandboxed
    return o === "null" ? "a sandboxed frame" : "a frame from " + o;
  };
  const SMOOTH = "the page asked for a smooth scroll, which the held clock does not play: it showed as a jump";
  const LOOPED = "a script on the page waited in a loop for time to pass: the page's clock was moved on for it, and the wait is not in the video";
  let jumped = false;
  let asked = [];
  // Where everything el scrolls in stands: its own scroll, each box around it, the window.
  const where = (el) => {
    let s = "" + window.scrollX + "," + window.scrollY;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) s += "," + n.scrollLeft + "," + n.scrollTop;
    return s;
  };
  const watched = (own) => function (...args) {
    const el = this === window || this == null ? null : this;
    try {
      const b = args[0] && typeof args[0] === "object" ? args[0].behavior : undefined;
      const smooth = b === "smooth" ||
        (b !== "instant" && getComputedStyle(document.documentElement).scrollBehavior === "smooth");
      // Looked at on the next frame: Chrome moves the page after the call.
      if (smooth && !jumped && asked.length < 8) asked.push({ el, before: where(el) });
    } catch (e) {} // a page this cannot read is not said
    return own.apply(this, args);
  };
  for (const [on, names] of [
    [window, ["scroll", "scrollTo", "scrollBy"]],
    [window.Element && window.Element.prototype, ["scroll", "scrollTo", "scrollBy", "scrollIntoView"]],
  ])
    for (const name of on ? names : [])
      if (typeof on[name] === "function") on[name] = watched(on[name]);
  // Held videos: a plain-file video of this document that plays, or is set
  // to, is paused and has a media clock here, decided once; the clock seeks
  // it to that clock's time each frame (__demomanSeekVideos) and waits for
  // the frame (__demomanVideosLanded). Demoman's own pause and seeks go
  // through Chrome's calls, saved before the page runs. The page's play(),
  // pause(), currentTime and playbackRate move the clock from \`now\`, the
  // latest held time told: the frame whose seek may already be written.
  // The page cannot tell (spec §3): a held video's paused, currentTime,
  // ended and seeking read the page's clock, its play()/pause()/seeks fire
  // their events on held time, Chrome's events from Demoman's pause, seeks
  // and plays are stopped before any page listener, and its frame callbacks
  // run once per held frame with a new picture.
  const media = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  const videoProto = window.HTMLVideoElement && window.HTMLVideoElement.prototype;
  const desc = (on, name) => (on && Object.getOwnPropertyDescriptor(on, name)) || {};
  const own = media && {
    pause: media.pause,
    play: media.play,
    load: media.load,
    time: desc(media, "currentTime"),
    rate: desc(media, "playbackRate"),
    paused: desc(media, "paused").get,
    ended: desc(media, "ended").get,
    seeking: desc(media, "seeking").get,
    ready: desc(media, "readyState").get,
    src: desc(media, "src"),
    frame: videoProto && videoProto.requestVideoFrameCallback,
    unframe: videoProto && videoProto.cancelVideoFrameCallback,
  };
  // Saved before the page runs, as the calls above.
  const later = setTimeout;
  const Ev = Event;
  // shortcut: these events read isTrusted false, which a page that checks
  // can tell from Chrome's. Upgrade if a player checks it.
  const fire = (m, ...types) => { for (const type of types) m.dispatchEvent(new Ev(type)); };
  // Above Chrome's per-element ids (from 1), so a page's cancel of one of
  // these never cancels one of Chrome's.
  // shortcut: a page's cancel, after the release, of an id it got while
  // held does nothing (the callback went to Chrome under Chrome's id), so
  // it runs once more. Upgrade if a page cancels across a release.
  let frameIds = 1 << 30;
  const clocks = new WeakMap();
  // Held in the page's play(), not yet seen by the pin: its clock stands at
  // its start until the pin's held time (tell), which its first frame is.
  const fresh = new Set();
  const byKey = new Map();
  const records = [];
  const late = [];
  const streamed = new Set();
  // Paused by the page before it played: Chrome will not autoplay it.
  const stopped = new WeakSet();
  let now = 0;
  let keys = 0;
  // The held time of this document's first look at a video: a new
  // document counts its keys from 1 again, and the clock keeps every
  // document's records of one take apart by it.
  let doc = null;
  // The clock before a loop wraps: the clock's start plus held time. One
  // standing short of data (stand) is stopped where it is.
  const runAt = (e, v) => e.t0 + (e.run && !e.stood ? ((v - e.v0) * e.rate) / 1000 : 0);
  // Where the page's clock stands: what its currentTime reads.
  const clockAt = (e, v) => {
    const t = Math.max(0, runAt(e, v));
    const d = e.el.duration;
    // A loop wraps where its seek's target (t + 0.001) passes the end: 180
    // frames of held time sum to 5.9999999 s, which is frame 0 of a 6 s
    // loop. Short of the end it reads t itself (a page's seek to 1 reads 1).
    return Math.max(0, e.el.loop && t + 0.001 >= d ? ((t + 0.001) % d) - 0.001 : Math.min(t, d));
  };
  // At the end, the seek stays a millisecond inside the clip, on its last
  // frame: a seek to the end itself is the clip ended.
  const mediaAt = (e, v) => Math.max(0, Math.min(clockAt(e, v), e.el.duration - 0.002));
  const anchor = (e, to) => Object.assign(e, { t0: clockAt(e, now), v0: now, wraps: 0 }, to);
  const atEnd = (e) => !e.el.loop && clockAt(e, now) >= e.el.duration;
  // The page's seek on a held video: seeking now, its seeked on the next
  // held frame (tick), as a seek's frame lands there.
  const pageSeek = (e) => {
    e.seekStage = 1;
    later(() => {
      if (e.seekStage === 1) e.seekStage = 2;
      fire(e.el, "seeking");
    });
  };
  // Held, and still on the source it was held on: src and srcObject move
  // at once when the page sets them, currentSrc only once Chrome selects
  // the resource, and a page's play() after a new src is the new clip's.
  // A load (a src attribute set to the same address too) drops Chrome's
  // readyState to nothing at once; Demoman's seeks never take it below 1.
  const heldOf = (el) => {
    const e = clocks.get(el);
    return e && e.state === 1 && el.src === e.attr && !el.srcObject && own.ready.call(el) > 0 ? e : null;
  };
  // Out of the hold: the page's frame callbacks asked for while held go to
  // Chrome.
  const leave = (e, state) => {
    if (e.state === 1) for (const cb of e.cbs.values()) own.frame.call(e.el, onPageTime(cb));
    if (e.cbs) e.cbs.clear();
    e.state = state;
    e.fresh = false;
    fresh.delete(e);
  };
  // The latest held time told (a frame's seek, check, pin).
  const tell = (v) => {
    now = Math.max(now, v);
    for (const e of fresh) Object.assign(e, { v0: now, tu: now });
  };
  // Chrome's events that Demoman's own pause, seeks and play cause. While
  // held, the page's calls never reach Chrome, so every such event Chrome
  // fires is Demoman's, from the hold's own pause on (events queued before
  // it, by the page's play, are the page's). Those this script fires are
  // not trusted, and pass. Demoman's seeks finish (seeked) during later
  // grants, so this stops them whenever they come.
  // canplay and canplaythrough a page hears once a source, as data arrives
  // (a playing video fires them again only after a waiting); Demoman's
  // seeks drop readyState and bring them back every held frame.
  const can = new WeakMap();
  const hush = (ev) => {
    if (!ev.isTrusted) return;
    const m = ev.target;
    const t = ev.type;
    // Every load (src, load(), a src attribute) starts with loadstart.
    if (t === "loadstart") return void can.delete(m);
    if (t === "canplay" || t === "canplaythrough") {
      const heard = can.get(m) ?? new Set();
      can.set(m, heard);
      // A held video's canplay after it stood short of data is fired by
      // this script (stand), on held time.
      if (!heard.has(t) || !heldOf(m)) return void heard.add(t);
      return ev.stopImmediatePropagation();
    }
    const e = clocks.get(m);
    if (!e) return;
    // A video handed to Chrome: its trusted play repeats the one the page heard.
    if (e.handedPlay && t === "play") {
      e.handedPlay = false;
      return ev.stopImmediatePropagation();
    }
    if (heldOf(m)) {
      if (!e.hush && t !== "pause") return;
      e.hush = true;
    } else if (e.state !== 3) return;
    // Let go: its release seek, and the seeks still in flight, end on a
    // seeked with no seek left; its release play on playing; the hold's
    // own pause if it had not come by then.
    // shortcut: until that seeked, the page's own trusted seeking and
    // timeupdate are stopped too (about a frame), and a second seeked of
    // Demoman's after it passes. Upgrade if a page acts on either.
    else if (e.seekOut && t !== "play" && t !== "playing" && t !== "pause") {
      if (t === "seeked" && !m.seeking) e.seekOut = false;
    } else if (e.playOut && (t === "play" || t === "playing")) {
      if (t === "playing") e.playOut = false;
    } else if (e.pauseOut && t === "pause") e.pauseOut = false;
    else return;
    ev.stopImmediatePropagation();
  };
  let unhooked = media ? null : "the page has no HTMLMediaElement";
  try {
    const swap = (name, part, fn, on = media) =>
      Object.defineProperty(on, name, { ...Object.getOwnPropertyDescriptor(on, name), [part]: fn });
    // shortcut: a play() promise the page's pause() would reject with an
    // AbortError resolves, and \`played\` reads Chrome's (a TimeRanges cannot
    // be made). Upgrade if a player shows it.
    swap("pause", "value", function pause() {
      const e = heldOf(this);
      if (!e) {
        stopped.add(this);
        // A play() held for its data (unask): Chrome never played it, so its
        // own pause fires nothing.
        const c = clocks.get(this);
        if (c && c.asked) {
          // Chrome fires timeupdate and pause, then rejects, in one task.
          later(() => {
            fire(this, "timeupdate", "pause");
            unask(c, "AbortError", "The play() request was interrupted by a call to pause().");
          });
        }
        return own.pause.apply(this, arguments);
      }
      if (!e.run) return;
      anchor(e, { run: false });
      later(() => fire(this, "timeupdate", "pause"));
    });
    swap("play", "value", function play() {
      const e = heldOf(this);
      if (!e) {
        stopped.delete(this);
        // Already asked for, its data still coming: one more promise.
        const was = clocks.get(this);
        if (was && was.asked) return new Promise((ok, no) => void was.asked.push({ ok, no }));
        // Held here, so Chrome never plays it: one Chrome played first is
        // held from Chrome's real-time picture, not its clock's start
        // (measured 2026-12-01, apps/runner/compare/held-probe-video-start.mjs:
        // a play() at load showed frame 0 where its clock read frame 1,
        // 10 of 10). Only a video the pin looks at (this document's, not a
        // frame's or a shadow root's, which no pin seeks), not mid-seek (its
        // picture is not yet the time its clock would start at).
        const looked = !framed && this.paused && !this.ended && !this.error && [...query("video")].includes(this);
        const c = looked && this.currentSrc && this.readyState >= 2 && !this.seeking ? entryOf(this) : null;
        if (c !== null && c.state === 0 && unholdable(this) === null) {
          take(c, this, now, this.played.length === 0);
          c.fresh = true;
          fresh.add(c);
          return new Promise((ok) => later(() => {
            fire(this, "play", "playing");
            ok();
          }));
        }
        // No data for a picture yet (a play() at load, on mount, or on a
        // click at preload none): handed to Chrome it played on its own
        // clock until the pin held it, and that frame was unconfirmed on
        // every take (measured 2026-12-01,
        // apps/runner/compare/held-probe-video-play-early.mjs: 1 frame in
        // each run of each). Held here instead: it reads as playing, hears
        // play and waiting now, as Chrome fires them, and playing, its
        // promise resolved, once its data comes and the hold begins (take).
        // Chrome is made to load it: one at preload none would not.
        // shortcut: preload reads "auto" until then, and \`played\` reads
        // none; upgrade if a page reads either.
        const d = looked && own.ready.call(this) < 2 ? entryOf(this) : null;
        if (d !== null && d.state === 0 && soon(this)) {
          d.asked = [];
          if (this.preload !== "auto") {
            d.preloadWas = this.getAttribute("preload");
            this.preload = "auto";
          }
          later(() => fire(this, "play", "waiting"));
          return new Promise((ok, no) => void d.asked.push({ ok, no }));
        }
        return own.play.apply(this, arguments);
      }
      if (e.run) return new Promise((ok) => later(ok));
      // From its end a clip plays from its start: a seek.
      if (atEnd(e)) {
        anchor(e, { t0: 0 });
        pageSeek(e);
      }
      anchor(e, { run: true, tu: now });
      return new Promise((ok) => later(() => {
        fire(this, "play", "playing");
        ok();
      }));
    });
    swap("currentTime", "set", function (x) {
      const e = heldOf(this);
      if (!e || !Number.isFinite(Number(x))) return own.time.set.call(this, x);
      // A page's seek moves a clock that stood short of data too, and ends
      // its stand as data arriving would (stand): a player that showed a
      // spinner on waiting hears canplay, after the seek's seeked (tick),
      // as Chrome orders them.
      if (e.stood) e.unstood = true;
      anchor(e, { t0: Number(x), stood: false });
      pageSeek(e);
    });
    swap("currentTime", "get", function () {
      const e = heldOf(this);
      return e ? clockAt(e, now) : own.time.get.call(this);
    });
    swap("paused", "get", function () {
      const e = heldOf(this);
      return e ? !e.run : askedOf(this) ? false : own.paused.call(this);
    });
    swap("ended", "get", function () {
      const e = heldOf(this);
      return e ? atEnd(e) : own.ended.call(this);
    });
    // Demoman's seek leaves Chrome's at 1 through most grants: a page that
    // draws only with a current frame (2) would skip held frames. It reads
    // the most Chrome has had since the hold: Chrome's dips only during
    // those seeks, and rises as data arrives (canplaythrough reads 4).
    swap("readyState", "get", function () {
      const e = heldOf(this);
      return e ? (e.ready = Math.max(e.ready, own.ready.call(this))) : own.ready.call(this);
    });
    swap("seeking", "get", function () {
      const e = heldOf(this);
      return e ? e.seekStage > 0 : own.seeking.call(this);
    });
    // A load() (a new <source>, a playlist) or any src set, the same one
    // too (a reload), starts the source afresh, as Chrome does.
    // A play() held for its data is rejected by a new load, as Chrome's.
    const reload = (m) => {
      const e = heldOf(m);
      if (e) leave(e, 0);
      const c = clocks.get(m);
      if (c && c.asked) unask(c, "AbortError", "The play() request was interrupted by a new load request.");
    };
    swap("load", "value", function load() {
      reload(this);
      return own.load.apply(this, arguments);
    });
    swap("src", "set", function (x) {
      reload(this);
      return own.src.set.call(this, x);
    });
    swap("requestVideoFrameCallback", "value", function requestVideoFrameCallback(cb) {
      const e = heldOf(this);
      if (!e || typeof cb !== "function") return own.frame.call(this, onPageTime(cb));
      e.cbs.set(++frameIds, cb);
      return frameIds;
    }, videoProto);
    swap("cancelVideoFrameCallback", "value", function cancelVideoFrameCallback(id) {
      const e = heldOf(this);
      if (e && e.cbs.delete(id)) return;
      return own.unframe.apply(this, arguments);
    }, videoProto);
    for (const type of ["pause", "play", "playing", "seeking", "seeked", "waiting", "timeupdate", "canplay", "canplaythrough", "loadstart"])
      window.addEventListener(type, hush, true);
    // A paused video's first picture, arriving while page time is paused,
    // left the next screenshot unanswered until more page time was granted,
    // on Linux under --run-all-compositor-stages-before-draw (a video at
    // the default preload; none at preload auto, none on the Mac; measured
    // 2026-12-01, apps/runner/compare/held-probe-video-first-frame.mjs):
    // the clock's capture then waited out its whole budget and retook the
    // frame. A frame callback asked for before the picture arrives keeps it
    // from doing so (none after it in the same measure, a page's seeks
    // included), so every load asks Chrome for one, which does nothing.
    // shortcut: a video loading while out of the document is not reached
    // (its loadstart does not come here). Upgrade if one shows the hang.
    window.addEventListener("loadstart", (ev) => {
      const m = ev.target;
      if (ev.isTrusted && m && m.tagName === "VIDEO" && own.frame) own.frame.call(m, () => undefined);
    }, true);
    // A muted autoplay video is held as the data for its first picture
    // arrives, before Chrome can begin it: Chrome begins one only after a
    // capture and more page time (measured 2026-12-01,
    // apps/runner/compare/held-probe-video-start.mjs), which a page screen of
    // the walk's and a grant with no frame (a sleep's last) give before the
    // pin's next look, and it was then held from Chrome's real-time picture
    // (frame 0 for a clock at frame 1, 4 of 4). Its first frame is the pin's,
    // as one held in the page's play().
    // A play() held for its data (the page's play()) is held here too.
    window.addEventListener("loadeddata", (ev) => {
      const m = ev.target;
      if (!ev.isTrusted || framed || !m || m.tagName !== "VIDEO" || heldOf(m)) return;
      const was = askedOf(m);
      if (!was && (!m.autoplay || !m.muted || !m.paused || m.played.length > 0 || stopped.has(m))) return;
      if (m.ended || m.error || !m.currentSrc) return;
      if (![...query("video")].includes(m) || unholdable(m) !== null) {
        // Its source turned out one the hold cannot take: Chrome plays it.
        if (was) handOver(clocks.get(m));
        return;
      }
      const c = entryOf(m);
      if (c.state !== 0) {
        if (was) handOver(c);
        return;
      }
      take(c, m, now, true);
      c.fresh = true;
      fresh.add(c);
      if (!was) later(() => fire(m, "play", "playing"));
    }, true);
    swap("playbackRate", "set", function (x) {
      own.rate.set.call(this, x);
      const e = heldOf(this);
      if (e) anchor(e, { rate: own.rate.get.call(this) });
    });
    // A blob: address made of a MediaSource is a stream, not a file.
    const objectUrl = window.URL.createObjectURL;
    window.URL.createObjectURL = function createObjectURL(o) {
      const u = objectUrl.apply(this, arguments);
      if (window.MediaSource && o instanceof window.MediaSource) streamed.add(u);
      return u;
    };
  } catch (e) {
    unhooked ??= e && e.message ? e.message : String(e);
  }
  const STREAMS = "a video streams its data: it was not held";
  // Why a video cannot be held (spec §1), or null.
  const unholdable = (m) =>
    m.controls ? "a video has the browser's own controls, which would show it paused: it was not held"
    : m.srcObject || streamed.has(m.currentSrc) ? STREAMS
    : m.mediaKeys ? "a video is protected (DRM): it was not held"
    : !/^(https?|data|blob):/.test(m.currentSrc) ? "a video's source is not a file (" + (String(m.currentSrc).split(":")[0] || "none") + "): it was not held"
    : unhooked !== null ? "the held clock could not hide the hold from the page (" + unhooked + "): a video was not held"
    : m.readyState >= 1 && !Number.isFinite(m.duration) ? "a video has no known length: it was not held"
    : null;
  // Holdable by what a video without data shows: its address, before
  // Chrome picks it (currentSrc reads "" until then).
  const soon = (m) => {
    const s = m.currentSrc || m.src || (m.querySelector && m.querySelector("source[src]") ? m.querySelector("source[src]").src : "");
    return !m.controls && !m.srcObject && !m.mediaKeys && unhooked === null && /^(https?|data|blob):/.test(s) && !streamed.has(s);
  };
  // A play() of the page's held for its data: its promises, or null.
  const askedOf = (m) => {
    const c = clocks.get(m);
    return c && c.asked ? c.asked : null;
  };
  const unasked = (c) => {
    const a = c.asked;
    c.asked = null;
    if (c.preloadWas !== undefined) {
      if (c.preloadWas === null) c.el.removeAttribute("preload");
      else c.el.setAttribute("preload", c.preloadWas);
      delete c.preloadWas;
    }
    return a;
  };
  // Rejected, as Chrome rejects a play() a pause, a load or an error ends.
  const unask = (c, name, message) => {
    for (const p of unasked(c)) p.no(new DOMException(message, name));
  };
  // To Chrome's play, which settles the page's promises.
  const handOver = (c) => {
    // The page heard our play and waiting: Chrome's trusted play is dropped.
    c.handedPlay = true;
    const a = unasked(c);
    own.play.call(c.el).then(() => { for (const p of a) p.ok(); }, (err) => { for (const p of a) p.no(err); });
  };
  const nameOf = (m) => {
    const file = /^https?:/.test(m.currentSrc) ? m.currentSrc.split(/[?#]/)[0].split("/").pop() : "";
    if (file) return file;
    const r = m.getBoundingClientRect();
    return "a video at " + Math.round(r.left) + "," + Math.round(r.top);
  };
  const say = (e, what, out) => { if (!e.said.has(what)) { e.said.add(what); out.push(what); } };
  // The record says it from the first decision on; a later one that is not
  // held says from when.
  const decide = (e, why, v) => {
    if (e.rec === null) records.push((e.rec = why === null ? { key: e.key, name: nameOf(e.el), held: true } : { key: e.key, name: nameOf(e.el), held: false, why }));
    else if (why === null) {
      e.rec.held = true;
      delete e.rec.why;
      delete e.rec.fromMs;
    }
    else if (e.rec.held) Object.assign(e.rec, { held: false, fromMs: v, why });
  };
  const letGo = (e, v, why) => {
    leave(e, 3);
    decide(e, why, v);
    const m = e.el;
    // A page's seek not yet answered is answered: Chrome plays on from here.
    if (e.seekStage) later(() => fire(m, "timeupdate", "seeked"));
    const cannot = (err) => {
      e.playOut = false;
      late.push("a video let go from the hold could not play on (" + (err && err.message ? err.message : String(err)) + "): it stands where it was let go");
    };
    try {
      own.time.set.call(m, mediaAt(e, v));
      e.seekOut = true;
      e.playOut = e.run;
      e.pauseOut = !e.hush;
      if (e.run) own.play.call(m).catch(cannot);
    } catch (err) { cannot(err); }
  };
  // A held frame's events of a playing video, on held time: a page's seek
  // answered, timeupdate every 250 ms (Chrome's cadence), a loop's restart,
  // a clip's end.
  const tick = (e, v) => {
    const m = e.el;
    if (e.seekStage === 2) {
      e.seekStage = 0;
      fire(m, "timeupdate", "seeked");
      if (e.unstood) {
        e.unstood = false;
        fire(m, ...(e.run ? ["canplay", "playing"] : ["canplay"]));
      }
    }
    // Standing short of data, its position does not move: no timeupdate.
    if (!e.run || e.stood) return;
    const d = m.duration;
    const t = runAt(e, v);
    if (m.loop) {
      const wraps = Math.floor((t + 0.001) / d);
      if (wraps > e.wraps) {
        e.wraps = wraps;
        e.tu = v;
        fire(m, "seeking", "timeupdate", "seeked");
      }
    } else if (t >= d) {
      anchor(e, { run: false });
      fire(m, "timeupdate", "pause", "ended");
      return;
    }
    if (v - e.tu >= 250) {
      e.tu = v;
      fire(m, "timeupdate");
    }
  };
  // A video's clock entry; a new source starts it afresh. Keyed by the
  // pin's first look at it (holdVideo).
  const entryOf = (m) => {
    let e = clocks.get(m);
    if (!e) clocks.set(m, (e = { el: m, key: null, state: 0, src: m.currentSrc, attr: m.src, said: new Set(), rec: null }));
    else if (e.state !== 3 && (e.src !== m.currentSrc || e.attr !== m.src || (e.state === 1 && !heldOf(m)))) {
      leave(e, 0);
      Object.assign(e, { src: m.currentSrc, attr: m.src, said: new Set(), sourcelessFrom: null, streams: false }); // a new source starts afresh
      // Its record takes the new file's name.
      if (e.rec !== null) e.rec.name = nameOf(m);
    }
    return e;
  };
  // Held from here, from where it stands (spec §2), at held time v; the
  // frame it is first seen on was not sought, so it is not waited on.
  // \`clean\`: Chrome never played it, so its picture is its clock's start
  // (unjudged).
  const take = (e, m, v, clean) => {
    // A play() held for its data: the page hears it play now.
    if (e.asked) {
      const a = unasked(e);
      later(() => {
        fire(m, "playing");
        for (const p of a) p.ok();
      });
    }
    // A paused one's pause fires nothing, so from here every event is ours.
    Object.assign(e, { hush: m.paused, tu: v, wraps: 0, seekStage: 0, unstood: false, shown: -1, cbs: new Map(), due: 0, ready: m.readyState, clean, startAt: null });
    Object.assign(e, { state: 1, t0: m.currentTime, v0: v, rate: m.playbackRate, run: true, at: -1, target: null, landed: null, pf: 0, pfAt: 0, settled: false, last: null, sure: false, stale: [], stood: false, shownAt: null });
    own.pause.call(m);
    // A video playing until now may still have frames presented before this
    // pause whose callbacks have not run: its first seek waits for one of
    // Chrome's own animation frames, after which they have (a rendering
    // update runs frame callbacks before animation frames).
    request(() => {
      e.settled = true;
    });
    const loop = (e.loop = {});
    const seen = (at, meta) => {
      if (e.loop !== loop) return; // a later hold's loop counts now
      if (e.target !== null && meta.presentedFrames > e.pfAt && meta.mediaTime <= e.target) {
        e.landed = e.target;
        // The page's frame callbacks: once per held frame with a new
        // picture (a 25 fps clip on 30 held frames shows one twice), those
        // asked for before its seek was written. One asked for since may be
        // from a callback of the page's that Chrome runs for this very frame.
        if (meta.mediaTime !== e.shown) {
          e.shown = meta.mediaTime;
          for (const id of [...e.cbs.keys()]) {
            if (id > e.due) break;
            const cb = e.cbs.get(id);
            if (cb === undefined) continue;
            e.cbs.delete(id);
            try { onPageTime(cb)(at, meta); } catch (err) { reportError(err); }
          }
        }
      }
      e.pf = Math.max(e.pf, meta.presentedFrames);
      e.last = meta.mediaTime; // what it shows, for a seek let go
      if (e.state === 1) own.frame.call(m, seen);
    };
    own.frame.call(m, seen);
  };
  // The pin's first frame of a hold: recorded, and its frame is v.
  const adopt = (e, v, out) => {
    e.fresh = false;
    fresh.delete(e);
    e.startAt = v;
    byKey.set(e.key, e);
    decide(e, null, v);
    if (e.saidSourceless) {
      e.saidSourceless = false;
      say(e, "a video said to have no source got one (" + nameOf(e.el) + ") and was held", out);
    }
  };
  // The pin's look at one video: "held", "wait" (it waits to be held: pace
  // it), "skip" (nothing to do), or undefined (today's path).
  const holdVideo = (m, v, out) => {
    tell(v);
    doc ??= Math.round(v);
    const e = entryOf(m);
    if (e.key === null) e.key = "v" + ++keys + "@" + doc;
    // No error, only NO_SOURCE, when every <source> child failed: with a
    // currentSrc when Chrome tried one, without when it refused each one's
    // type. Without one it is also how a video just inserted with <source>
    // children reads, before Chrome picks one (it sets NO_SOURCE, then waits
    // for the task to end): given the sourceless video's grace.
    if ((m.error || (m.networkState === 3 && m.readyState === 0)) && (m.currentSrc || (m.querySelector && m.querySelector("source")))) {
      if (!m.error && !m.currentSrc) {
        e.sourcelessFrom ??= v;
        if (v - e.sourcelessFrom < SOURCELESS_MS - ${EPS}) return "skip";
        e.saidSourceless = true;
      }
      const what = "a video could not be played on this machine (" + (m.error ? m.error.message || "error " + m.error.code : "no source it can play") + "), so the video shows none of it";
      // Held: its frame callbacks go to Chrome, and the page hears the
      // pause it reads from here (Chrome's, the hold's own).
      if (e.state === 1) {
        if (e.run) later(() => fire(m, "pause"));
        leave(e, 2);
      } else if (e.state < 2) e.state = 2;
      // A play() held for its data is rejected, as Chrome rejects one.
      if (e.asked) unask(e, "NotSupportedError", "The element has no supported sources.");
      decide(e, what, v);
      say(e, what, out);
      return "skip";
    }
    if (e.state === 1) {
      // Held in the page's play() since the last pin.
      if (e.fresh) adopt(e, v, out);
      if (!m.controls) {
        tick(e, v);
        return "held";
      }
      const what = "a video's controls were turned on: it was let go";
      letGo(e, v, what);
      say(e, what, out);
      return undefined;
    }
    if (e.state !== 0) return undefined;
    // Playing, or muted autoplay (Chrome plays that unasked) not yet begun.
    if (m.ended || (m.paused && !(m.autoplay && m.muted && m.played.length === 0 && !stopped.has(m)))) return undefined;
    // No source chosen yet: Chrome picks one after the task that set it, so
    // a video the page just inserted reads "" (seen 2026-12-01: said not
    // held, then held). Nothing is decided until it has one; still without
    // one SOURCELESS_MS of held time on (held time, not pins: a retaken
    // frame pins its time twice), it is said as such. Judged on later
    // frames, not at the take's end: a page navigated away before then
    // would leave it unsaid. One that gets a source after that (a lazy
    // load) and is held says so in words of its own.
    if (!m.currentSrc && !m.srcObject && !m.error) {
      e.sourcelessFrom ??= v;
      if (v - e.sourcelessFrom < SOURCELESS_MS - ${EPS}) return "skip";
    }
    const why = unholdable(m);
    if (why !== null) {
      // A play() held for its data goes to Chrome after all.
      if (e.asked) handOver(e);
      e.state = 2;
      e.streams = why === STREAMS;
      if (!m.currentSrc) e.saidSourceless = true;
      decide(e, why, v);
      say(e, why, out);
      return undefined;
    }
    // One the page played waits for Chrome to play it (readyState 3): below
    // that its play() may still be pending, and the hold's pause would
    // reject it with an AbortError.
    // A play() held for its data (in play()) needs only the data for a
    // picture: Chrome has none to reject.
    if (m.readyState < (m.paused || e.asked ? 2 : 3)) return m.paused ? undefined : "wait";
    // Chrome had not begun it (muted autoplay): the page hears it begin.
    if (m.paused) later(() => fire(m, "play", "playing"));
    take(e, m, v, m.paused || !!e.asked);
    adopt(e, v, out);
    return "held";
  };
  // Short of data (spec §4): a held video stands on its last frame, as a
  // playing video stalls. Its clock stops at the time the seek it waits on
  // wants, which the page has read already (a page's own seek's time too),
  // as Chrome reads a seek waiting on data: currentTime never steps back.
  // The picture stays the last one landed, whose target (stoodAt) the
  // frame's judgment reads (standVideos). The seek it waits on is kept, a
  // stale target (it may show at any time), and when it lands the clock
  // goes on from its time. The page hears waiting, then canplay (and
  // playing) when it goes on, on held time.
  const stand = (e, on) => {
    if (e.stood === on) return;
    const m = e.el;
    if (on) {
      e.stoodAt = e.shownAt ?? e.target;
      e.stale.push(e.target);
      anchor(e, { stood: true, t0: e.target - 0.001 });
      if (e.run) later(() => fire(m, "waiting"));
    } else {
      anchor(e, { stood: false, t0: e.target - 0.001 });
      later(() => (e.run ? fire(m, "canplay", "playing") : fire(m, "canplay")));
    }
  };
  // Its file still downloading (NETWORK_LOADING).
  const loading = (m) => m.networkState === 2;
  const drawn = (m) => {
    if (!m.checkVisibility()) return false;
    const r = m.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
  };
  const seekVideos = (v) => {
    tell(v);
    // A grant that ends off the frame grid (a sleep's last, mid-frame) is
    // never captured: frames are taken only on the grid, and the page reads
    // currentTime from the hold's clock, not Chrome's. Its seek, superseded
    // by the next frame's, left that frame's capture a picture behind while
    // its frame callback and the decoder had the new one (measured
    // 2026-12-01, apps/runner/compare/held-probe-video-subframe.mjs: 24 of
    // 40 frames after such a grant, none without its seek). So none is
    // written, and nothing is judged landed for that time.
    if (Math.abs(v - Math.round(v / FRAME) * FRAME) > ${EPS}) return 0;
    let n = 0;
    for (const m of query("video")) {
      const e = heldOf(m);
      if (!e || e.fresh || !e.settled || !drawn(m)) continue;
      e.at = v;
      // Inside the frame: a hair before its start lands on the one before.
      const target = mediaAt(e, v) + 0.001;
      // The time it already shows (a stopped clock): a seek to the time
      // shown presents no frame at all (measured: seeking, seeked, no frame
      // callback), and the picture is already the one wanted. A microsecond
      // is under what Chrome's media time resolves.
      if (e.landed !== null && Math.abs(target - e.landed) < 1e-6) continue;
      // Standing: the seek it waits on is kept.
      if (e.stood) continue;
      // Written over a seek not confirmed (never landed: a frame taken
      // again, a video drawn at its seek and not at its check, one short of
      // data; or landed where a stale frame could stand): that seek's frame
      // may still come (\`videosLanded\`).
      if (e.target !== null && !e.sure) e.stale.push(e.target);
      Object.assign(e, { shownAt: e.landed ?? e.shownAt, target, landed: null, pfAt: e.pf, due: frameIds, sure: false, wrote: v });
      own.time.set.call(m, target);
      n++;
    }
    return n;
  };
  // Landed for a seek's target T: the first frame callback after the write
  // that presents a frame Chrome had not presented before it (presentedFrames
  // past the write's) at a media time at or before T. No window and no frame
  // length: a variable-rate clip, a 24 fps one, a rate of 2 or a start off
  // the frame grid each hold their frames' own lengths.
  // Measured (2026-11-30, apps/runner/compare/held-probe-seek-evidence.mjs,
  // 40 seeks each of a 30 fps clip with a keyframe every 2 s and every 5 s
  // and a 25 fps one, a frame's grant then page time paused): a frame
  // callback came after every seek, 10 ms after the grant at the median and
  // 20 ms at most, always the seek's frame (the element's current frame read
  // the same). The seek itself does not
  // finish there: 110 of 120 were still seeking after the grant and 300 ms
  // on, and seeked waits for more page time, which no frame would show.
  // A frame presented before the write is ruled out: a held video is paused
  // and presents only for these seeks, one frame each and none later, and
  // a write follows the last one's landing (or, at the hold's start, one of
  // Chrome's animation frames).
  // Answers, of the held videos drawn: \`waiting\` for this frame's seek
  // (\`short\` of them with too little data to show it, \`loading\` with
  // their file still downloading), \`landed\` on it, and \`unconfirmed\`:
  // not sought for this frame (its hold's first seek still waits on an
  // animation frame, or it was drawn only after the seek), or landed where
  // a stale seek's frame could stand, so its picture is not confirmed (spec
  // §7); \`stale\` of those, the ones whose own seek, written for this
  // frame, may show yet. \`seen\`: for each waiting one, the media time it
  // shows (null: none since the hold) and the held media time wanted.
  const videosLanded = (v) => {
    tell(v);
    const waiting = [];
    const short = [];
    const loads = [];
    const landed = [];
    const unconfirmed = [];
    const stale = [];
    const seen = {};
    for (const m of query("video")) {
      const e = heldOf(m);
      if (!e || e.fresh || !drawn(m)) continue;
      // Judged for this frame (unjudged).
      e.judgedAt = v;
      if (e.at !== v) unconfirmed.push(e.key);
      else if (e.landed !== null) {
        // A superseded seek's frame is presented after the next seek was
        // written, before that one's own (measured 2026-12-01,
        // apps/runner/compare/held-probe-video-superseded.mjs:
        // up to 6 of 30 seeks one, three or 45 frames from the next, with
        // none, 1 ms or a frame's grant between the writes; in all 33 shown,
        // before the next seek's own frame, never after). Judged from
        // the latest frame shown (the capture's picture), at media time m:
        // confirmed when it is at or before the target T and no stale
        // target S has m <= S < T. A stale frame starts at or before its S,
        // so one past every S below T is none of theirs, and a frame from m
        // to past S >= T holds T as well: the picture wanted either way.
        const m = e.last;
        e.sure = m <= e.target && !e.stale.some((s) => m <= s && s < e.target);
        if (e.sure) e.stale = [];
        (e.sure ? landed : unconfirmed).push(e.key);
        // Its own seek, written for this frame, may show yet: the stale
        // frame comes before it. With no seek written (a stopped clock: the
        // page's pause, a clip's end) nothing more will.
        if (!e.sure && e.wrote === v) stale.push(e.key);
        stand(e, false);
      }
      else {
        waiting.push(e.key);
        seen[e.key] = [e.last, e.target - 0.001];
        // Short of data: its file still downloads and Chrome's buffered
        // ranges do not reach the seek's target, or it stands already.
        // readyState cannot tell: every seek holds it at 1 until it lands,
        // the data there or not (measured 2026-12-01,
        // apps/runner/compare/held-probe-video-short.mjs). A
        // clip downloading ahead of where it plays has its target buffered,
        // and its seek lands as any other: neither held nor paced. buffered
        // is Chrome's estimate (bytes spread evenly over the length), so a
        // target it reads as there may not be: the clock's budget runs out
        // on that one, and a file still downloading stands then
        // (standVideos).
        if (loading(m)) {
          loads.push(e.key);
          let there = false;
          const b = m.buffered;
          for (let i = 0; i < b.length; i++) if (b.start(i) <= e.target && e.target <= b.end(i)) there = true;
          if (e.stood || !there) {
            short.push(e.key);
            stand(e, true);
          }
        }
      }
    }
    return { waiting, short, loading: loads, landed, unconfirmed, stale, seen };
  };
  // Stands each held video of keys (the clock's budget ran out on its seek
  // while its file still downloads: short of data where Chrome's buffered
  // estimate read it there), and answers those whose picture is the frame
  // it stood on, by the landing rule (videosLanded) against that picture's
  // time (stoodAt, the target of the seek that last landed; not the clock's,
  // which reads the time the kept seek wants): the latest frame shown m at
  // or before it, and no stale target S with m <= S < it. Asked again after the frame's capture: the seek it
  // waits on can show between the check and the capture (data arrived in
  // that grant), and then m is past the time it stands at. A stand before
  // any seek landed since the hold proves nothing.
  const standVideos = (keys) => keys.filter((k) => {
    const e = byKey.get(k);
    if (!e || e.state !== 1 || e.target === null) return false;
    stand(e, true);
    const m = e.last;
    const t = e.stoodAt;
    return e.shownAt !== null && m !== null && m <= t && !e.stale.some((s) => m <= s && s < t);
  });
  // After the pin's own work, the held videos drawn whose picture this
  // frame's check (videosLanded) did not judge, which the capture takes
  // unproven: one a page's animation frame revealed or scrolled in (not
  // drawn at the check, so not sought), and a hold begun on this frame on
  // a video Chrome had played, whose picture is Chrome's real-time one. A
  // hold begun here on a video Chrome never played shows its clock's start
  // (take), and is not one.
  const unjudged = (v) => {
    const out = [];
    for (const m of query("video")) {
      const e = heldOf(m);
      if (e && e.key !== null && drawn(m) && e.judgedAt !== v && !(e.startAt === v && e.clean)) out.push(e.key);
    }
    return out;
  };
  // Answers the keys it let go: one no longer held is not.
  const releaseVideos = (keys, v, why) => {
    const out = [];
    for (const k of keys) {
      const e = byKey.get(k);
      if (e && e.state === 1) {
        letGo(e, v, why);
        out.push(k);
      }
    }
    return out;
  };
  const flush = (v, server) => {
    tell(v);
    if (origin === null) origin = FRAME * Math.round((v - ownNow.call(perf)) / FRAME);
    window.__demomanServerFrame = !!server;
    const due = [...queue.keys()];
    const t = v - origin + moved.ms;
    for (const id of due) {
      const callback = queue.get(id);
      if (callback === undefined) continue;
      queue.delete(id);
      try { callback(t); } catch (e) { reportError(e); }
    }
    const out = [];
    try { if (asked.some((a) => where(a.el) !== a.before)) jumped = true; } catch (e) {}
    asked = [];
    if (jumped && !said.has(SMOOTH)) { said.add(SMOOTH); out.push(SMOOTH); }
    if (waited >= 1 && !said.has(LOOPED)) { said.add(LOOPED); out.push(LOOPED); }
    const look = looks++ % 15 === 0;
    if (look && !said.has(UNSEEN)) {
      let what = null;
      try { if (unseenPlays()) what = UNSEEN; } catch (e) {
        what = "the held clock could not look for a video in " + (framed ? "a frame" : "the page's shadow roots") +
          " (" + (e && e.message ? e.message : String(e)) + "): one playing there would not be said";
      }
      if (what !== null) { said.add(UNSEEN); out.push(what); }
    }
    for (let i = 0; i < window.frames.length; i++) {
      const w = window.frames[i];
      let run;
      try { run = w.__demomanFlushFrames; } catch (e) {
        const el = [...query("iframe, frame")].find((f) => f.contentWindow === w);
        const what = (el ? named(el) : "a frame from another origin") + " runs its animations on its own clock: they were not held";
        if (!said.has(what)) { said.add(what); out.push(what); }
        continue;
      }
      if (run) for (const what of run(v, server)) if (!said.has(what)) { said.add(what); out.push(what); }
    }
    out.push(...late.splice(0));
    return out;
  };
  Object.defineProperty(window, "__demomanRaf", { value: request });
  Object.defineProperty(window, "__demomanFlushFrames", { value: flush });
  Object.defineProperty(window, "__demomanQuery", { value: query });
  // Chrome's own, for the pin: a page may have a \`scheduler\` of its own, and
  // its clock may be moved on.
  Object.defineProperty(window, "__demomanNow", { value: () => ownNow.call(perf) });
  Object.defineProperty(window, "__demomanPostTask", { value: window.scheduler?.postTask?.bind(window.scheduler) });
  Object.defineProperty(window, "__demomanHoldVideo", { value: holdVideo });
  Object.defineProperty(window, "__demomanHeldVideos", { value: () => records });
  Object.defineProperty(window, "__demomanSeekVideos", { value: seekVideos });
  Object.defineProperty(window, "__demomanVideosLanded", { value: videosLanded });
  Object.defineProperty(window, "__demomanReleaseVideos", { value: releaseVideos });
  Object.defineProperty(window, "__demomanUnjudged", { value: unjudged });
  // A stream the hold said it does not hold: the pin says no more of it.
  // One with controls is still said as playing on its own clock (its
  // reason, said at the first look, does not say it played).
  Object.defineProperty(window, "__demomanVideoTold", { value: (m) => clocks.get(m)?.streams === true });
  Object.defineProperty(window, "__demomanStandVideos", { value: standVideos });
  if (typeof ownPause === "function") Object.defineProperty(window, "__demomanPause", { value: ownPause });
})()`;

/** `heldFramesScript` at 30 fps. */
export const HELD_FRAMES_SCRIPT = heldFramesScript(HELD_FRAME_MS);

export interface HeldFrame {
  sourceTimeMs: number;
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface HeldClock extends Clock {
  /** Page time one captured frame moves: the recording's frame length. */
  readonly frameMs: number;
  /** The scale the page is rendered and every frame captured at: the
   *  recording's, not the stills' 3x. Every held frame is a screenshot, and
   *  one of a 3x page took 97 ms on a CI runner against 16 ms at 1x
   *  (measured 2026-11-16, apps/runner/compare/held-probe-capture.mjs).
   *  shortcut: a zoom into a held still is no sharper than this scale;
   *  upgrade if zooms on 1x recordings read soft. */
  readonly scale: number;
  /** Holds the page's clock at `startEpochMs` (the pinned now, or the real time). */
  hold(startEpochMs: number): Promise<void>;
  /** Every frame captured so far is handed here, in order. */
  onFrame(listener: (frame: HeldFrame) => Promise<void>): void;
  /** Source-ms stretches spent waiting on the server, a held video's data
   *  too (`GET <its name>`, spec §4). */
  networkSpans(): { startMs: number; endMs: number; label: string }[];
  /** Page animations the pin could not hold, at the held time first seen. */
  unpinned(): { atMs: number; what: string }[];
  /** Frames taken again a frame of page time later, at the held time of the
   *  one that went unanswered, each with why. */
  retaken(): { atMs: number; what: string }[];
  /** Connections that stopped counting as waiting on the server (`NetworkWatch.ignored`). */
  ignoredConnections(): string[];
  /** Whether a document's request is open (`NetworkWatch.loading`). */
  loading(): boolean;
  /** Whether a sleep begun now would begin in the server's time: a document's
   *  request is open, a wait heard of since the last look is still open, or
   *  one that is over is owed frames its stretch has not played (what
   *  `owedPaid` would play, never just that it was heard of late). The walk plays frames until it is not before it
   *  asks the page a timed question: a settle's quiet window ran inside the
   *  owed frames by as much as the machine made it (246 against 248 on a
   *  slowed one, traced 2026-11-16). */
  owing(): boolean;
  /** Runs `run` as a wait on the page: only a sleep inside one follows the
   *  server while a connection is open. Any other sleep is designed time (a
   *  pause, a rest, a journey) and is held frames whatever is open: read off
   *  the connection alone, a page with a channel that kept answering made a
   *  5 s video 76 s, a pause cut short on every step (measured 2026-11-16,
   *  compare/held-push.sh; the author's ruling). Nests. Frames a wait
   *  heard over is still owed when the wait on the page ends are not played
   *  on the way out (a wait that follows at once plays them, inside its own
   *  reported stretch), a connection still open is left, and real time that
   *  passes outside a wait is not credited to one. `since`: the wait's
   *  window on the page's clock (`now()` ms; none: no lower bound), whose
   *  requests alone it follows; data on an older one during it is unpaced.
   *  Nested waits follow the earliest window among them: an inner wait is
   *  part of the outer. */
  waiting<T>(run: () => Promise<T>, since?: number | null): Promise<T>;
  /** A page's `wallTime` (ms, its held clock) as `now()` ms. */
  pageOf(wallMs: number): number;
  /** The recording's time starts now, at its opening still: a
   *  stop says its time from here, and one before it says it was in the
   *  opening, whose page time the video leaves out. */
  startTake(): void;
  /** The held time data first arrived at, outside a wait or on a request
   *  older than its window, on a connection the recording had followed: an
   *  answer that landed where the machine put it. Null when none did. */
  unpaced(): number | null;
  /** Re-applies the hold to a new document, continuing the same time. */
  rehold(): Promise<void>;
  /** Lets the page run, a frame of page time at a go and capturing none,
   *  until `read` settles: for a read after the recording that a paused page
   *  never answers (its storage). */
  through<T>(read: Promise<T>): Promise<T>;
  /** Lets the page go, after the recording's last read of it: it is put on
   *  a blank document with its clock stopped, so nothing of the app runs on.
   *  An app left paused slows every other page of its browser: the final
   *  still rendered in 7.2 s beside one against 0.5 s (measured 2026-11-16,
   *  compare/held-probe-two-runs.mjs). */
  release(): Promise<void>;
  /** Why the clock gave up on the page, once a frame's read of it went
   *  unanswered (`abandon` has closed it); the run's stop. Else null. */
  failed(): Error | null;
  /** Each video the pin saw, one per document's video, in first-seen order. */
  videos(): HeldVideo[];
  /** Held videos let go because a seek did not show its frame within
   *  `VIDEO_SEEK_WAIT_MS`, this machine's reason (spec §6), at the held time
   *  of the frame. */
  released(): { atMs: number; what: string }[];
  /** Real time the frames waited, page time held, for their held videos'
   *  pictures (spec §7): each frame's wait once, however many videos it
   *  waited on together (each video's `waitedMs` overlaps the others'). */
  videoWaitMs(): number;
  /** Real time since `hold`. */
  realMs(): number;
}

export function createHeldClock(deps: {
  cdp: CdpSession;
  network: NetworkWatch;
  /** `HeldClock.scale`. */
  scale: number;
  /** `HeldClock.frameMs` (default `HELD_FRAME_MS`, 30 fps). */
  frameMs?: number;
  realNow: () => number;
  capture: () => Promise<{ bytes: Uint8Array; width: number; height: number }>;
  /** Runs `source`, a page function, with the held time and whether the
   *  frame follows the server (`pinAnimationsScript`). */
  evaluate: (source: string, arg: number, server: boolean) => Promise<unknown>;
  /** Waits real time (default: a timer). */
  wait?: (ms: number) => Promise<void>;
  /** Closes the page from the browser's side, where a page whose script
   *  never ends still closes: every call waiting on it answers at once. */
  abandon?: () => Promise<void>;
  /** Takes secrets out of an address the clock says (the network watch's
   *  `scrubUrl`). Default: kept. */
  scrubUrl?: (url: string) => string;
}): HeldClock {
  const { cdp, network, realNow } = deps;
  const frameMs = deps.frameMs ?? HELD_FRAME_MS;
  // Zero or less never moves the page, and every sleep would loop for good.
  if (!(frameMs > 0 && Number.isFinite(frameMs)))
    throw new Error(
      `a held clock needs a frame of page time longer than 0 ms, not ${frameMs}`,
    );
  /** The pin, counting its waits in this clock's frames. */
  const pinScript = pinAnimationsScript(frameMs);
  /** An address as the clock says it, scrubbed: its scheme, host and path,
   *  so Chrome's error page or another site's sign-in reads as itself. */
  const where = (url: string) => {
    const scrubbed = (deps.scrubUrl ?? ((u) => u))(url);
    try {
      const u = new URL(scrubbed);
      if (u.host !== "") return `${u.protocol}//${u.host}${u.pathname}`;
      // about:blank as it is; a data: address is the whole document.
      return u.protocol === "data:" ? "a data: address" : scrubbed;
    } catch {
      return scrubbed;
    }
  };
  const wait =
    deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** The frame of the grid at or after `ms`, or at or before it. */
  const frameFrom = (ms: number) => Math.ceil(ms / frameMs - EPS) * frameMs;
  const frameTo = (ms: number) => Math.floor(ms / frameMs + EPS) * frameMs;
  let startEpochMs: number | null = null;
  let held = 0;
  /** `HeldClock.startTake`'s held time; null before it. */
  let takeFrom: number | null = null;
  /** A held time, in the video's time: as `whenSaid` says the clock's. */
  const heldSaid = (t: number): string =>
    takeFrom === null
      ? `during the opening, ${Math.round(t)} ms into its load`
      : `at ${Math.round(t - takeFrom)} ms of the recording`;
  /** When a stop happened, in the video's time. */
  const whenSaid = (): string => heldSaid(held);
  /** `HeldClock.failed`. */
  let fatal: Error | null = null;
  const listeners: ((frame: HeldFrame) => Promise<void>)[] = [];
  const spans: { startMs: number; endMs: number; labels: Set<string> }[] = [];
  let span: (typeof spans)[number] | null = null;
  /** Where the open stretch began, in real and in held time: by its end it
   *  has followed all the real time between. */
  let stretchFrom = { real: 0, held: 0 };
  /** When the page last stopped at `held`, in real time. */
  let pausedAt = 0;
  /** The last look at the network, in real and held time. */
  let lookedAt = { real: 0, held: 0 };
  /** When the latest grant began, and the real time from a grant's start to
   *  its frame's capture, as last measured. */
  let grantAt = 0;
  let shotLatency = 0;
  /** When the latest frame was taken, in real time. */
  let shotAt = 0;
  /** A held grant's frame not taken because the page was waiting by its
   *  end: a stretch replaces it, or, if none comes of the wait, it is taken
   *  after all, at its time. */
  let unshot = false;
  /** Where a wait that began at real `from` (null: now) began in page time:
   *  where the page stood then, so `held` if it began after the page last
   *  stopped, or the look before if it began inside that grant. Never
   *  before that look: a wait heard after it is not credited from earlier.
   *  One rule, whichever branch of the sleep sees the wait. A page's own
   *  request says which by its `page` clock time; a document's, by real
   *  time. Nylon's click sent its fetch at the start of the next grant or
   *  10 ms into it, as Chrome had it, and heard 1 ms either side of the
   *  grant's end: the stretch began at the click or a frame later, and
   *  the rest of the video stood a frame apart. */
  const dated = (
    wait: { from: number; page?: number } | null,
    looked: { real: number; held: number },
  ) =>
    wait === null
      ? { real: realNow(), held }
      : {
          real: Math.max(wait.from, looked.real),
          held:
            wait.page !== undefined
              ? wait.page < held - pageSlack()
                ? looked.held
                : held
              : wait.from > pausedAt
                ? held
                : looked.held,
        };
  /** How far the page's clock may read behind `held`: Chrome counts each
   *  grant in whole µs, so it falls behind per grant, about 8e-6 ms per ms
   *  at 30 fps (measured 2026-11-17, 0.03 ms at 4 s on Nylon); 2.5 times
   *  that. The term scales with grants per ms, so 60 fps keeps the same
   *  margin. */
  const pageSlack = () => 0.05 + held * 2e-5 * (HELD_FRAME_MS / frameMs);
  /** The waits since a look: heard after it, or sent by the page since it
   *  stood there. */
  const waitsSinceLook = (looked: { real: number; held: number }) =>
    network.waitsSince(looked.real, looked.held - pageSlack());
  const unpinned: { atMs: number; what: string }[] = [];
  /** `HeldClock.retaken`; `retaking` while the retake's reads run: the
   *  first read's, which says how it ended. */
  const retaken: { atMs: number; what: string }[] = [];
  let retaking: Retake | null = null;
  /** A hung retake has been gone past (`shoot`), the first's late picture
   *  in its place or no frame there: once a run, so a page whose
   *  screenshots keep hanging still stops. */
  let spared = false;
  /** Page time retakes took past a designed sleep's end, owed back. */
  let behind = 0;
  /** The windows of the waits on the page running (`waiting`). */
  const windows: number[] = [];
  const narrow = () => {
    const from = Math.min(...windows);
    network.window(Number.isFinite(from) ? from : null);
  };
  /** Real ms the last wait on the page ended at: data after it is unpaced. */
  let leftWaitAt = Number.NEGATIVE_INFINITY;
  let unpacedAt: number | null = null;
  /** Where the pin first saw a video playing or waiting to, in real and
   *  held time; null while none is (`grant`). */
  let videoFrom: { real: number; held: number } | null = null;
  /** The last pin held a video: each grant seeks the held videos, and each
   *  frame waits for their pictures (`landVideos`). */
  let holding = false;
  /** The held time from which every grant has left the page tasks still to
   *  run, as the pin found it; null while the page keeps up. */
  let starvedFrom: number | null = null;
  // A new document is not what starved, and can come with no pin before its
  // first grant. For the session's life, as the clock.
  cdp.on("Page.frameNavigated", (p) => {
    if ((p.frame as { parentId?: string } | undefined)?.parentId === undefined)
      starvedFrom = null;
  });
  /** When `hold` held the page, and when the latest grant ended, in real time. */
  let heldAtReal = 0;
  let grantEnd = 0;
  const videos = new Map<
    string,
    Omit<HeldVideo, "seekMs" | "waitedMs"> & { seeks: number[] }
  >();
  const released: { atMs: number; what: string }[] = [];
  /** `HeldClock.videoWaitMs`. */
  let videoWaited = 0;
  /** The stretch a held video short of data stands in (spec §4), from the
   *  first frame it was short on; null while none is. */
  let stand: (typeof spans)[number] | null = null;
  /** The held videos standing short of data in this frame. */
  let standing: string[] = [];
  /** Each frame's held videos short of data: waited for as the server is,
   *  the grants paced to real time (`grant`) and the held time a network
   *  span naming each one's request, from the first short frame to the
   *  first that is not. One open at this frame (a server's stretch) takes
   *  their names, as `owedPaid` merges; one of their own is the stretch
   *  from here, so a server's wait that begins during it goes on in it. */
  const standFor = (keys: string[]) => {
    standing = keys;
    if (keys.length === 0) {
      if (stand !== null) stand.endMs = Math.max(stand.endMs, held);
      stand = null;
      return;
    }
    if (stand === null) {
      if (span?.endMs === held) stand = span;
      else {
        stand = span = { startMs: held, endMs: held, labels: new Set() };
        spans.push(stand);
        stretchFrom = { real: realNow(), held };
      }
    }
    stand.endMs = held;
    for (const k of keys) stand.labels.add(`GET ${videoOf(k).name}`);
  };
  const videoOf = (key: string) => {
    const v = videos.get(key) ?? {
      name: "a video",
      held: true,
      frames: 0,
      unconfirmed: 0,
      seeks: [],
    };
    videos.set(key, v);
    return v;
  };

  const pause = async (initialVirtualTime: number) => {
    try {
      await cdp.send("Emulation.setVirtualTimePolicy", {
        policy: "pause",
        initialVirtualTime,
      });
    } catch (e) {
      throw new Error(
        `could not hold the page's clock: Emulation.setVirtualTimePolicy was refused (${(e as Error).message})`,
      );
    }
  };

  /** Grants the page time up to `to` (source ms), then pauses it there:
   *  Chrome refuses a budget on `pause`, and a renderer a navigation starts
   *  takes the last policy sent, so it must be the pause at the held time
   *  (measured 2026-11-15, apps/runner/compare/held-probe-navigation.mjs). */
  const grant = async (to: number) => {
    if (startEpochMs === null) throw new Error("grant before hold");
    // A video plays on Chrome's real clock, and autoplay starts only once its
    // download keeps up with page time: ahead of real time, one stood on its
    // first frame. While the pin sees one playing or waiting to, or a held
    // one stands short of data (`standFor`), no grant ends ahead of real
    // time, as Chrome paces a page without the held switches.
    // Real time the clock fell behind (a slow capture, the walk's own work)
    // is skipped once, not caught up: grants with no wait would play the
    // video in slow motion until held time caught up.
    if (videoFrom !== null) {
      const ahead = to - videoFrom.held - (realNow() - videoFrom.real);
      if (ahead > 0) await wait(ahead);
      else videoFrom = { real: realNow(), held: to };
    }
    grantAt = realNow();
    const epochMs = startEpochMs;
    // Written before the grant, which presents its frame (spec §5).
    if (holding && fatal === null)
      await pageCall(
        SEEK_VIDEOS,
        to,
        "its video seek",
        "could not seek the page's held videos",
      );
    await advance(to);
    await pause((epochMs + to) / 1000);
    grantEnd = realNow();
  };
  /** A page call of the video hold, bounded as a frame's read is: one of a
   *  frame's reads (`retake`) is taken again once, as the pin is. */
  const pageCall = async (
    source: string,
    arg: number,
    what: string,
    failed: string,
    retake = false,
  ): Promise<unknown> => {
    try {
      return await answered(deps.evaluate(source, arg, false), what, retake);
    } catch (e) {
      if (e instanceof Retake) throw e;
      throw new Error(`${failed} ${whenSaid()} (${(e as Error).message})`);
    }
  };
  /** A held time as the video's: as `heldSaid`, without its "at". */
  const takeTime = (t: number): string =>
    takeFrom === null
      ? `${Math.round(t)} ms into the opening's load`
      : `${Math.round(t - takeFrom)} ms of the recording`;
  /** Waits, page time held, for each held video sought for this frame to
   *  show it, and lets go one that has not within `VIDEO_SEEK_WAIT_MS`
   *  (spec §5, §6), unless its download still runs: that one is short of
   *  data, as is one the page reads short at once (spec §4), and stands
   *  (`standFor`). Polled on real time: every read answers at once, so
   *  none comes near `answered`'s bound, and no grant is open. Answers
   *  what the frame confirmed, counted once the frame is filed: a frame
   *  taken again is not in the video. A standing one counts as held only
   *  where its captured picture proves the time it stands at (`proven`,
   *  `shootOnce`). */
  const landVideos = async (
    retake: boolean,
  ): Promise<(sure: boolean, proven?: ReadonlySet<string>) => void> => {
    const landedAt = new Map<string, number>();
    const unsure = new Set<string>();
    /** This check's videos standing short of data. */
    let still: string[] = [];
    /** `sure`: the frame filed is the one the check looked at. */
    const commit = (sure: boolean, proven: ReadonlySet<string> = new Set()) => {
      for (const k of still) {
        const v = videoOf(k);
        if (sure && proven.has(k)) v.frames++;
        else v.unconfirmed++;
      }
      for (const [k, ms] of landedAt) {
        const v = videoOf(k);
        if (!sure) v.unconfirmed++;
        else {
          v.frames++;
          v.seeks.push(ms);
        }
      }
      for (const k of unsure) videoOf(k).unconfirmed++;
    };
    /** The last look's real time: the frame waited until it, once,
     *  however many videos it waited on (`videoWaitMs`). */
    let lastAt = grantEnd;
    const done = () => {
      videoWaited += lastAt - grantEnd;
      return commit;
    };
    for (;;) {
      const a = (await pageCall(
        VIDEOS_LANDED,
        held,
        "its video check",
        "could not check the page's held videos",
        retake,
      )) as {
        waiting?: unknown;
        short?: unknown;
        loading?: unknown;
        landed?: unknown;
        unconfirmed?: unknown;
        stale?: unknown;
        seen?: unknown;
      } | null;
      // A document with no hold: the page navigated since its pin, and
      // the videos it held went with it.
      if (a === null) {
        standFor([]);
        return done();
      }
      const { waiting, short, loading, landed, unconfirmed, stale, seen } = a;
      if (
        !Array.isArray(waiting) ||
        !Array.isArray(short) ||
        !Array.isArray(loading) ||
        !Array.isArray(landed) ||
        !Array.isArray(unconfirmed) ||
        !Array.isArray(stale) ||
        typeof seen !== "object" ||
        seen === null
      )
        throw new Error(
          `the video check ${whenSaid()} answered ${JSON.stringify(a)}, not the held videos waiting`,
        );
      const shows = seen as Record<string, unknown>;
      for (const k of waiting.map(String)) {
        const s = shows[k];
        if (!Array.isArray(s) || typeof s[1] !== "number")
          throw new Error(
            `the video check ${whenSaid()} answered no picture for a waiting video (${k}): ${JSON.stringify(a)}`,
          );
      }
      const at = realNow();
      lastAt = at;
      // Each video judged once, by its latest look: one unsure on a look
      // and confirmed on a later one is confirmed, and counted once.
      for (const k of unconfirmed.map(String)) {
        unsure.add(k);
        landedAt.delete(k);
      }
      for (const k of landed.map(String)) {
        unsure.delete(k);
        if (!landedAt.has(k)) landedAt.set(k, at - grantEnd);
      }
      const keys = waiting.map(String);
      // A stale frame landed on: its own seek's frame comes after it, so
      // the check looks again, within STALE_WAIT_MS of the grant.
      const staleWait = stale.length > 0 && at - grantEnd < STALE_WAIT_MS;
      if (waiting.length === 0 || keys.every((k) => short.includes(k))) {
        if (staleWait) {
          await wait(VIDEO_POLL_MS);
          continue;
        }
        // Every one still waiting is short of data: it stands on its last
        // frame, and its data is waited for on real time, as the server's is.
        still = keys;
        standFor(keys);
        return done();
      }
      if (at - grantEnd < VIDEO_SEEK_WAIT_MS) {
        await wait(VIDEO_POLL_MS);
        continue;
      }
      const stood: string[] = [];
      for (const k of keys) {
        // Its download still runs: short of data where Chrome's estimate
        // read it there, which is the server's, not this machine's to let
        // go. It stands from here.
        if (loading.includes(k)) {
          stood.push(k);
          continue;
        }
        unsure.add(k);
        const v = videoOf(k);
        const [showed, wanted] = shows[k] as [unknown, number];
        const late = `a video (${v.name}) did not show the frame for ${takeTime(held)} within ${VIDEO_SEEK_WAIT_MS / 1000} s of its seek (it showed ${typeof showed === "number" ? `${showed.toFixed(3)} s` : "no frame"}, wanted ${wanted.toFixed(3)} s)`;
        const what = `${late}, so it was let go and plays on its own clock from there`;
        const out = await pageCall(
          releaseVideo(k, what),
          held,
          "its video release",
          "could not let go of a held video",
          retake,
        );
        if (Array.isArray(out) && out.includes(k)) {
          released.push({ atMs: held, what });
          Object.assign(v, { held: false, why: what, fromMs: held });
        } else
          unpinned.push({
            atMs: held,
            what: `${late}, and was no longer held when it was to be let go`,
          });
      }
      if (stood.length > 0)
        await pageCall(
          standVideos(stood),
          held,
          "its video stand",
          "could not stand the page's held videos",
          retake,
        );
      still = stood;
      standFor(stood);
      return done();
    }
  };
  const advance = (to: number) =>
    new Promise<void>((resolve, reject) => {
      if (fatal !== null) return reject(fatal);
      const budget = to - held;
      const settle = (error?: Error) => {
        clearTimeout(timer);
        off();
        if (error) reject(error);
        else {
          held = to;
          pausedAt = realNow();
          resolve();
        }
      };
      // A grant does not expire while a navigation waits on its server
      // (measured, Task 6), so a slow server is not Chrome's failure: while
      // the page is waiting the grant is waited on, and a wait that went
      // quiet is said as the server's (review of 2026-11-16). Only a
      // document's request re-arms it: any open connection did, and one that
      // kept sending (a fetch stream) waited on a hung navigation for good.
      // shortcut: a server silent for the whole of the bound still stops the
      // run, where a real clock goes on; upgrade if a cold route does it.
      const expired = () => {
        if (network.loading()) {
          timer = setTimeout(expired, GRANT_EXPIRY_TIMEOUT_MS);
          return;
        }
        const waits = network.waitsSince(grantAt - 1);
        settle(
          new Error(
            waits === null
              ? `the page's clock did not move: Chrome sent no Emulation.virtualTimeBudgetExpired for a ${budget} ms grant ${whenSaid()} within ${GRANT_EXPIRY_TIMEOUT_MS} ms`
              : `the page's clock did not move: the page was waiting on its server (${waits.labels.join(", ")}), which had not answered ${GRANT_EXPIRY_TIMEOUT_MS / 1000} s on`,
          ),
        );
      };
      let timer = setTimeout(expired, GRANT_EXPIRY_TIMEOUT_MS);
      // Never while a document loads, nor (`Page.frameNavigated`) after.
      const cap =
        starvedFrom !== null &&
        held - starvedFrom < STARVED_MS &&
        !network.loading()
          ? STARVED_TASK_CAP
          : GRANT_TASK_CAP;
      // Listening before the send: the event can come before the answer.
      const off = cdp.on("Emulation.virtualTimeBudgetExpired", () => settle());
      cdp
        .send("Emulation.setVirtualTimePolicy", {
          policy: "advance",
          budget,
          maxVirtualTimeTaskStarvationCount: cap,
        })
        .catch((e: Error) =>
          settle(
            new Error(
              `could not move the page's clock: Emulation.setVirtualTimePolicy was refused (${e.message})`,
            ),
          ),
        );
    });

  /** A frame's read of the page, bounded: a script that never lets go of the
   *  page leaves it unanswered (one that loops until time passes is moved on,
   *  `CLOCK_READ_CAP`; a loop in a worker is not). `what`: the read,
   *  as the sentence names it. `retake`: a page that answers a second read
   *  rejects with a `Retake`, the page left open, for `shoot` to take the
   *  frame again. */
  const answered = <T>(
    read: Promise<T>,
    what: string,
    retake = false,
    spare?: () => boolean,
  ): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Set by the read itself, not the race: a race's settling reaches its
    // handlers a few microtasks after the read's.
    let over = false;
    const askedAt = realNow();
    let answer: { value: unknown; ms: number; heldAt: number } | null = null;
    /** How it ended, for a retake's sentence: a late failure leaves no
     *  picture, and the stop must say so rather than look answered. */
    let ended: string | null = null;
    read.then(
      (value) => {
        over = true;
        answer = { value, ms: realNow() - askedAt, heldAt: held };
        ended = `answered ${Math.round(answer.ms)} ms after it was asked`;
      },
      (e: unknown) => {
        over = true;
        ended = `failed ${Math.round(realNow() - askedAt)} ms after it was asked (${e instanceof Error ? e.message : String(e)})`;
      },
    );
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void unanswered(what)
          .catch((e: unknown) => ({
            error: new Error(
              `the page did not answer within ${GRANT_EXPIRY_TIMEOUT_MS / 1000} s ${whenSaid()}: ${what} went unanswered, and saying why failed (${e instanceof Error ? e.message : String(e)})`,
            ),
            answers: false,
          }))
          .then(({ error, answers }) => {
            // Answered while the page was asked again: the run goes on, and
            // its held time never moved, so the picture is the same.
            if (over) return;
            if (retake && answers)
              return reject(
                new Retake(
                  error.message,
                  () => ended,
                  what,
                  () => answer,
                ),
              );
            // Only a page that answers a second read: one that does not runs
            // a script, or is gone, and is not stood in for.
            if (answers && spare?.() === true)
              return reject(new Spared(error.message));
            fatal ??= error;
            void deps.abandon?.().catch(() => undefined); // its calls answer, closed
            reject(fatal);
          });
      }, GRANT_EXPIRY_TIMEOUT_MS);
    });
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
  };

  /** Why a frame's read went unanswered, in what the page and the browser
   *  say a moment later. A page that answers a second read runs no script
   *  now, so a loop is not what holds it (two CI refreshes blamed
   *  one on pages that have none, during the opening load). */
  const unanswered = async (
    what: string,
  ): Promise<{ error: Error; answers: boolean }> => {
    const at = whenSaid();
    // As the read went unanswered, not a second later.
    const labels = network.labels();
    const net = network.loading()
      ? "its document's request was open"
      : labels.length > 0
        ? `it was waiting on ${labels.join(", ")}`
        : "no request the network watch counts was open";
    const [page, target] = await Promise.all([
      bounded(deps.evaluate(PAGE_FACTS, 0, false)),
      bounded(cdp.send("Target.getTargetInfo")),
    ]);
    const url = (target as { targetInfo?: { url?: unknown } } | undefined)
      ?.targetInfo?.url;
    const facts = [
      net,
      typeof url === "string"
        ? `the browser has it at ${where(url)}`
        : `the browser did not say where it is (${target instanceof Error ? target.message : target === SILENT ? `no answer within ${SECOND_READ_MS} ms` : "no address"})`,
    ].join("; ");
    /** The page's own answer: its address, and how far its document loaded. */
    const answer = (a: unknown) =>
      Array.isArray(a) && typeof a[0] === "string"
        ? `at ${where(a[0])}, document ${String(a[1])}`
        : "with no address";
    const first = retaking?.ended() ?? null;
    const head = `the page did not answer within ${GRANT_EXPIRY_TIMEOUT_MS / 1000} s ${at}: ${what} went unanswered${retaking === null ? "" : ` when the frame was taken again a frame of page time later${first === null ? ", the first read still unanswered" : `, after the first read (${retaking.what}) ${first}`}`}`;
    if (page instanceof Error)
      return {
        error: new Error(
          `${head}, and a second read failed (${page.message}); ${facts}`,
        ),
        answers: false,
      };
    if (page !== SILENT)
      return {
        error: new Error(
          `${head}, though the page answered a second read within ${SECOND_READ_MS} ms (${answer(page)}), so no script of it is running now; ${facts}`,
        ),
        answers: true,
      };
    return {
      error: new Error(
        `${head}, and a second read too: a script on it is still running and has not let go of the page (one that waits in a loop on performance.now() or Date.now() is moved on, unless each pass of it is slow), or a loop in a web worker is waiting for time to pass, which on a held clock never ends; ${facts}; record this page in real time with DEMOMAN_HELD_CLOCK=0`,
      ),
      answers: false,
    };
  };

  /** `server`: the frame was shot following the server (a stretch's).
   *  A read that went unanswered on a page that answers a second one is
   *  taken again, once, a frame of page time later: a CI runner's screenshot
   *  33 ms into a redirect's sign-in page went unanswered on a page whose
   *  document was complete with nothing open, and a held page draws
   *  only as its clock moves. The frame at the first time is not in the video,
   *  and the report says so (`retaken`). */
  const shoot = async (server = false) => {
    const hungFrom = realNow();
    try {
      await shootOnce(server, true);
    } catch (e) {
      if (!(e instanceof Retake)) throw e;
      const retake = { atMs: held, what: e.message };
      retaken.push(retake);
      const from = held;
      if (span?.endMs === from) {
        // A stretch this frame ended goes on to the retake's, and follows
        // none of the real time the read hung: that was not the server's.
        stretchFrom = {
          real: stretchFrom.real + (realNow() - hungFrom),
          held: stretchFrom.held,
        };
      }
      await grant(frameTo(held) + frameMs);
      if (span?.endMs === from) span.endMs = held;
      retaking = e;
      // The first screenshot, if it answered late, is a picture of the page
      // at the held time it answered.
      const first = () =>
        e.what === SCREENSHOT
          ? (e.late() as {
              value: { bytes: Uint8Array; width: number; height: number };
              ms: number;
              heldAt: number;
            } | null)
          : null;
      const retakeFrom = realNow();
      try {
        // Gone past once a run (`spared`), and only once the first read has
        // ended: a first still pending may hold the retake behind it.
        await shootOnce(server, false, () => !spared && e.ended() !== null);
      } catch (hung) {
        if (!(hung instanceof Spared)) throw hung;
        spared = true;
        const stood = first();
        // On nylon, 2026-11-24, the retake hung too, after the first had
        // answered: its picture is filed at the page time it shows. On the
        // packed sign-in test's CI, 2026-11-30, the first had ended with no
        // picture: the frame before holds on. Either way said on the
        // frame's one retake note.
        retake.what = `${retake.what}; then the retake's screenshot went unanswered too (${hung.message}), and ${
          stood === null
            ? `the first read (${e.what}) ${e.ended()}, with no picture to stand in, so the video has no frame of the page ${heldSaid(held)} and the one before it holds on`
            : `the first picture, answered ${Math.round(stood.ms)} ms after it was asked, stands for the frame ${heldSaid(stood.heldAt)}`
        }`;
        // The retake's hang was not the server's either: a stretch going on
        // follows none of it, as the first hang above.
        if (span?.endMs === held)
          stretchFrom = {
            real: stretchFrom.real + (realNow() - retakeFrom),
            held: stretchFrom.held,
          };
        // A capture's latency stays the last one measured: this frame's
        // took the hangs, and read as one would stamp the next frame of a
        // stretch tens of seconds ahead.
        shotAt = realNow();
        if (stood !== null) {
          if (listeners.length === 0)
            throw new Error(
              "a frame was captured with no frame listener to file it",
            );
          for (const listener of listeners)
            await listener({ sourceTimeMs: stood.heldAt, ...stood.value });
          hung.videos();
        }
      } finally {
        retaking = null;
      }
    }
  };
  /** `shoot`, for a frame of designed time: page time a retake took past
   *  `end` is owed back by the next sleep (`behind`), so the take after it
   *  keeps its plan. */
  const shootDesigned = async (end: number) => {
    const before = held;
    await shoot();
    behind += Math.max(0, held - Math.max(before, end));
  };
  /** How far the page's clock stands ahead of held time, past its loops
   *  (`CLOCK_READ_CAP`), and the script that gives it to every next document.
   *  shortcut: read once a frame, so a page left in the frame it looped in is
   *  not carried; upgrade if an app loops as it navigates. */
  let movedOn = 0;
  let movedScript: string | undefined;
  const carryMoved = async (ms: number) => {
    try {
      const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `if (window.__demomanMoved) window.__demomanMoved.ms = Math.max(window.__demomanMoved.ms, ${ms});`,
      });
      movedOn = ms;
      const last = movedScript;
      movedScript = added.identifier as string | undefined;
      // One left behind only says a smaller number.
      if (last !== undefined)
        await cdp
          .send("Page.removeScriptToEvaluateOnNewDocument", {
            identifier: last,
          })
          .catch(() => undefined);
    } catch (e) {
      movedOn = Number.POSITIVE_INFINITY; // said once
      unpinned.push({
        atMs: held,
        what: `the page's clock was moved on past a loop, and could not be for its next page (${e instanceof Error ? e.message : String(e)}): a date there may be before one on the page it left`,
      });
    }
  };

  const shootOnce = async (
    server: boolean,
    retake: boolean,
    spare?: () => boolean,
  ) => {
    if (fatal !== null) throw fatal;
    // Before the pin, as a browser runs a frame's video callbacks before its
    // animation frames: a page drawing the video in one sees this frame's.
    if (!holding) standFor([]);
    const confirmed = holding
      ? await landVideos(retake)
      : (_: boolean) => undefined;
    let failed: unknown;
    try {
      failed = await answered(
        deps.evaluate(pinScript, held, server),
        "the animation pin",
        retake,
      );
    } catch (e) {
      if (e instanceof Retake) throw e;
      throw new Error(
        `could not pin the page's animations ${whenSaid()} (${(e as Error).message})`,
      );
    }
    const pinned = failed as {
      said?: unknown;
      moved?: unknown;
      video?: unknown;
      starved?: unknown;
      holding?: unknown;
      videos?: unknown;
      unjudged?: unknown;
    } | null;
    if (!Array.isArray(pinned?.said))
      throw new Error(
        `the animation pin ${whenSaid()} answered ${JSON.stringify(failed)}, not the animations it could not pin`,
      );
    // Held videos the capture takes with no landing judged for this frame
    // (heldFramesScript's `unjudged`): unconfirmed, never held frames.
    if (pinned.unjudged !== undefined && !Array.isArray(pinned.unjudged))
      throw new Error(
        `the animation pin ${whenSaid()} answered ${JSON.stringify(failed)}, not the held videos its frame did not judge`,
      );
    const unjudged = ((pinned.unjudged ?? []) as unknown[]).map(String);
    const unproven = () => {
      for (const k of unjudged) videoOf(k).unconfirmed++;
    };
    for (const what of pinned.said)
      unpinned.push({ atMs: held, what: String(what) });
    if (typeof pinned.moved === "number" && pinned.moved > movedOn)
      await carryMoved(pinned.moved);
    holding = pinned.holding === true;
    starvedFrom = pinned.starved === true ? (starvedFrom ?? held) : null;
    if (Array.isArray(pinned.videos))
      for (const r of pinned.videos as {
        key: string;
        name: string;
        held: boolean;
        why?: string;
        fromMs?: number;
      }[])
        Object.assign(videoOf(r.key), {
          name: r.name,
          held: r.held,
          why: r.why,
          fromMs: r.fromMs,
        });
    // From where it was first seen: the pace is counted from there. A held
    // video standing short of data paces the take too, as the server does.
    if (pinned.video !== true && stand === null) videoFrom = null;
    else videoFrom ??= { real: realNow(), held };
    let shot: Awaited<ReturnType<typeof deps.capture>>;
    try {
      shot = await answered(deps.capture(), SCREENSHOT, retake, spare);
    } catch (e) {
      if (e instanceof Spared)
        e.videos = () => {
          confirmed(false);
          unproven();
        };
      // Chrome refused a capture outright on a slow runner, and the
      // run gave way at once. A refusal on a page that answers a second read
      // is taken again once, a frame of page time later, as an unanswered
      // one is, and said; a second refusal stops the run as before. A page
      // that does not answer (gone, crashed) is not retaken: the refusal is
      // what stops it, not a clock that could not move after it.
      if (
        retake &&
        fatal === null &&
        e instanceof Error &&
        REFUSED.test(e.message)
      ) {
        const page = await bounded(deps.evaluate(PAGE_FACTS, 0, false));
        if (!(page instanceof Error) && page !== SILENT)
          throw new Retake(
            `the page did not give a frame ${whenSaid()}: its screenshot was refused (${e.message}), though the page answered a second read`,
            () => `was refused (${e.message})`,
            SCREENSHOT,
            () => null,
          );
      }
      throw e;
    }
    shotAt = realNow();
    shotLatency = shotAt - grantAt;
    // A standing video's picture, judged once it is captured: the seek it
    // waits on can show between its check and the capture.
    const proven = new Set<string>();
    if (standing.length > 0) {
      const ok = await pageCall(
        standVideos(standing),
        held,
        "its video stand",
        "could not check the page's standing videos",
        retake,
      );
      if (Array.isArray(ok)) for (const k of ok) proven.add(String(k));
    }
    if (listeners.length === 0)
      throw new Error("a frame was captured with no frame listener to file it");
    for (const listener of listeners)
      await listener({ sourceTimeMs: held, ...shot });
    confirmed(true, proven);
    unproven();
  };

  /** What a wait that is over is still owed, or null when none can be: the
   *  stretch it ends (the one open up to now, or one of its own from where
   *  the page stood when it began), the waits heard since `looked`, and the
   *  page time owed (none unless past `EPS`). One count for `owedPaid`,
   *  which plays it, and `owing`, which asks it. */
  const owedSince = (looked: { real: number; held: number }) => {
    // A stretch ends having followed all the real time of its wait,
    // also what passed inside a grant or a frame: a navigation's old
    // page answers neither until the new one commits (measured
    // 2026-11-15: a 1 ms grant took 227 ms, the server's 200).
    const quiet = network.quietSince();
    // A wait can also begin and end between two looks, inside one
    // grant (a cross-site click's whole wait, 1 of 20 times on
    // 2026-11-15): one more connection of a stretch open up to now, or
    // a stretch of its own from where the page stood when it began,
    // kept only if it is owed time.
    const last = waitsSinceLook(looked);
    if (quiet === null) return null;
    const continues = span?.endMs === held;
    let from = stretchFrom;
    if (!continues) {
      if (last === null) return null;
      from = dated(last, looked);
    }
    return {
      last,
      continues,
      from,
      owed: from.held + (quiet - from.real) - held,
    };
  };
  /** Plays the frames a wait that is over is still owed, if any. */
  const owedPaid = async (looked: { real: number; held: number }) => {
    const owing = owedSince(looked);
    if (owing === null) return false;
    const { last, continues, from, owed } = owing;
    if (continues && span !== null)
      for (const l of last?.labels ?? []) span.labels.add(l);
    if (owed <= EPS) return false;
    // The stretch open up to now, or one of its own.
    const open =
      continues && span !== null
        ? span
        : { startMs: from.held, endMs: held, labels: new Set(last?.labels) };
    if (open !== span) {
      stretchFrom = from;
      span = open;
      spans.push(open);
    }
    await grant(frameFrom(held + owed));
    unshot = false;
    open.endMs = held;
    await shoot(true);
    return true;
  };

  return {
    scale: deps.scale,
    frameMs,
    now: () => held,
    async hold(epochMs) {
      await pause(epochMs / 1000);
      startEpochMs = epochMs;
      heldAtReal = realNow();
      held = 0;
      takeFrom = null;
      behind = 0;
      lookedAt = { real: realNow(), held };
      // A request already open at the hold: its real time before it is not
      // the page's.
      pausedAt = lookedAt.real;
    },
    async rehold() {
      if (startEpochMs === null) throw new Error("rehold before hold");
      await pause((startEpochMs + held) / 1000);
      // A new document holds no video, and starves nothing, until its pin
      // says so.
      holding = false;
      starvedFrom = null;
    },
    async through(read) {
      let settled = false;
      const done = read.finally(() => {
        settled = true;
      });
      done.catch(() => {}); // handed on below; a failed grant must not leave it unhandled
      // A frame of page time for a frame of real time: unpaced, a 2 s read
      // ran a minute of the page's timers and polls. Bounded, in words: a
      // read that never answers would hold the run for good.
      const by = realNow() + GRANT_EXPIRY_TIMEOUT_MS;
      while (!settled) {
        if (realNow() > by)
          throw new Error(
            `the page did not answer a read of it within ${GRANT_EXPIRY_TIMEOUT_MS / 1000} s of its clock running`,
          );
        try {
          await grant(held + frameMs);
        } catch (error) {
          // The page may be gone and the read still answer (its browser
          // holds the storage): given a moment before the grant's failure
          // is the answer.
          await wait(1000);
          if (settled) break;
          throw error;
        }
        if (!settled) await wait(frameMs);
      }
      return done;
    },
    async release() {
      // Blanked with its clock stopped, so no timer of the app's can fire and
      // send it back: one that redirected every 50 ms stayed on the app 10
      // times of 10 with its clock running. Left stopped: Chrome has no
      // policy for "the real clock", and an advance with no budget keeps a
      // whole core busy until the browser closes.
      await cdp.send("Emulation.setVirtualTimePolicy", { policy: "pause" });
      const { errorText } = (await cdp.send("Page.navigate", {
        url: "about:blank",
      })) as { errorText?: string };
      // A navigation Chrome gave up on is an answer, not a rejection.
      if (errorText) throw new Error(`it would not go blank: ${errorText}`);
    },
    onFrame(listener) {
      listeners.push(listener);
    },
    failed: () => fatal,
    loading: () => network.loading(),
    owing() {
      if (network.loading()) return true;
      // A wait heard of since the last look and still open: its stretch is
      // still to come.
      if (network.quietSince() === null)
        return network.waitsSince(lookedAt.real) !== null;
      // One that is over owes what its stretch has not played, as the next
      // sleep counts it. Heard of after the last look is not owed in itself:
      // a page's fetch or favicon whose end fell inside frames already taken
      // owed none, and the settle played a designed frame for it only when
      // Chrome's word of it came after the look (CI ubuntu, 2026-11-28:
      // 13 frames for 12).
      return (owedSince(lookedAt)?.owed ?? 0) > EPS;
    },
    networkSpans: () =>
      spans.map((s) => ({
        startMs: s.startMs,
        endMs: s.endMs,
        label: [...s.labels].join(", "),
      })),
    unpinned: () => [...unpinned],
    retaken: () => [...retaken],
    ignoredConnections: () => network.ignored(),
    async sleep(ms) {
      if (startEpochMs === null) throw new Error("sleep before hold");
      if (!(ms >= 0)) throw new Error(`cannot sleep ${ms} ms of page time`);
      // A retake's frame past an earlier sleep's end is paid back here.
      const owed = Math.min(ms, behind);
      behind -= owed;
      const end = held + ms - owed;
      // Not past a frame skipped at the sleep's last grant: the walk would
      // change the page before it was taken (review of Task 9 round 3).
      while (end - held > EPS || unshot) {
        const looked = lookedAt;
        lookedAt = { real: realNow(), held };
        // Only a wait on the page follows the server (`waiting`).
        const following = windows.length > 0;
        // Not only while the connection is open: a stream's last chunk and
        // its end can both land inside one designed frame (review, Session C).
        if (
          ((following ? network.outsideDataAt() : network.followedDataAt()) ??
            Number.NEGATIVE_INFINITY) > Math.max(looked.real, leftWaitAt)
        )
          unpacedAt ??= held;
        if (following && network.waiting()) {
          network.follow();
          // The server's pace: page time catches up with all the real time
          // since the stretch began, past the sleep's end if real time is
          // there, as a real clock's sleep overruns (cut at the end, a
          // 1800 ms stream played in 839 ms, then jumped; 2026-11-15). The
          // stretch begins when the page began waiting, or when it last
          // stopped at this held time if later: real time before either was
          // the walk's own work, or is in a frame already. Frames stay on
          // the grid, so the page's timers keep one phase however long the
          // server took (off it, the load's wait made "the same video
          // twice" differ): a frame of the grid at or before where real
          // time is expected at the frame's capture, and a machine that
          // captures faster than a frame waits for it.
          const continues = span?.endMs === held;
          // Waits since the last look, also one already over: a cross-site
          // click's whole wait can fall inside one grant, and the new
          // page's favicon be what the next look sees (CI ubuntu,
          // 2026-11-15).
          const since = waitsSinceLook(looked);
          if (!continues) stretchFrom = dated(since, looked);
          const walked = lookedAt.real - Math.max(shotAt, stretchFrom.real);
          if (walked > WALK_GAP_CREDIT_MS)
            stretchFrom = {
              real: stretchFrom.real + walked - WALK_GAP_CREDIT_MS,
              held: stretchFrom.held,
            };
          // Where real time will be when this frame is taken, a grant and a
          // capture from now, as the last one took: what the page shows then
          // is what the frame's time must say. A capture faster than the last
          // is stamped ahead of when it was taken by the difference, at most
          // the last one's length; one slower, behind. Stamped at the look
          // instead, every frame of a stream was one capture early on a slow
          // machine, where that is about 240 ms (2026-11-15).
          const due =
            stretchFrom.held + (realNow() + shotLatency - stretchFrom.real);
          const labels = [...(since?.labels ?? []), ...network.labels()];
          const to = Math.max(frameTo(held) + frameMs, frameTo(due));
          if (to > due) await wait(to - due);
          await grant(to);
          unshot = false;
          if (!continues || !span) {
            span = {
              startMs: stretchFrom.held,
              endMs: held,
              labels: new Set(),
            };
            spans.push(span);
          }
          span.endMs = held;
          for (const l of labels) span.labels.add(l);
          await shoot(true);
          continue;
        }
        if (following && (await owedPaid(looked))) continue;
        // A wait shorter than a frame left no stretch: the frame it skipped
        // is taken, at its time, as on a machine that never saw the wait
        // (review of Task 9 round 2, finding 3).
        if (unshot) {
          unshot = false;
          await shootDesigned(end);
          continue;
        }
        const next = (Math.floor(held / frameMs + EPS) + 1) * frameMs;
        if (next > end + EPS) {
          await grant(end);
          break;
        }
        await grant(next < end - EPS ? next : end);
        // The page began waiting during this grant: what it shows by the
        // capture is the server's, so the frame is the stretch's first, taken
        // where real time is (the next look), not here. Taken here, a
        // stream's first chunks showed a capture early on a slow machine.
        if (following && network.waiting()) {
          unshot = true;
          continue;
        }
        await shootDesigned(end);
      }
    },
    startTake() {
      takeFrom = held;
      // Data before it is not in the video, and only the first time is
      // kept: one there would hide a later one the video shows.
      unpacedAt = null;
    },
    pageOf(wallMs) {
      if (startEpochMs === null) throw new Error("pageOf before hold");
      return wallMs - startEpochMs;
    },
    async waiting(run, since) {
      const from = since ?? Number.NEGATIVE_INFINITY;
      windows.push(from);
      narrow();
      let out: Awaited<ReturnType<typeof run>>;
      try {
        out = await run();
      } finally {
        windows.splice(windows.lastIndexOf(from), 1);
        narrow();
        if (windows.length === 0) leftWaitAt = realNow();
      }
      // A frame skipped for a wait is still taken. Frames a wait heard over
      // is owed are not played here: they would be page time added by how
      // long the server took, after the page's own scripts began, and its
      // animations then stood a frame or more apart between two recordings
      // (the opening's load: the first frame at 633, 667 or 700 ms by the
      // machine, CI macOS and a slowed recording here, 2026-11-16). Only a
      // sleep inside a wait plays them, as part of its own time.
      if (windows.length === 0 && startEpochMs !== null && unshot) {
        unshot = false;
        await shootDesigned(held);
      }
      return out;
    },
    unpaced: () => unpacedAt,
    videos: () =>
      [...videos.values()].map(({ seeks, ...v }) => {
        const s = [...seeks].sort((a, b) => a - b);
        const mid = s.length >> 1;
        return {
          ...v,
          seekMs: {
            median:
              s.length === 0
                ? 0
                : s.length % 2 === 1
                  ? (s[mid] as number)
                  : ((s[mid - 1] as number) + (s[mid] as number)) / 2,
            max: s.at(-1) ?? 0,
          },
          waitedMs: seeks.reduce((a, b) => a + b, 0),
        };
      }),
    released: () => [...released],
    videoWaitMs: () => videoWaited,
    realMs: () => realNow() - heldAtReal,
  };
}
