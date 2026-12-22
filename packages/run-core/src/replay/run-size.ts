interface Viewport {
  width: number;
  height: number;
}

/**
 * The size a new flow records at when nothing names one. Until 2026-12-21
 * that was the screen of whichever computer recorded it first, so one script
 * gave two machines two videos, and a wide screen gave small text: a page
 * laid out at 1280 shows its text 1.37x as large in the video as one at
 * 1710, and at 1920 smaller still (measured). This is the page's layout, not
 * the video's resolution, which the export chooses.
 */
export const DEFAULT_RUN_SIZE = { width: 1280, height: 720 } as const;

/**
 * What a run filmed at and why — in the run report and the snapshot answer,
 * so an agent can tell which layout its targets and its video describe.
 * `screen` is the one `DEMOMAN_DISPLAY` names, and in a report from before
 * 2026-12-21 the computer's own. `error` is set for `window`, a snapshot
 * whose browser refused the size asked for; for a scale that is not the
 * flow's (a visible window records at its screen's, `screenScaleNote`); and
 * for a flow's size or scale, or a `DEMOMAN_DISPLAY`, that could not be read.
 */
export interface RunSize extends Viewport {
  from: "script" | "device" | "flow" | "screen" | "default" | "window";
  error: string | null;
}

/**
 * Which size a run films at: the script's own `viewport`, else its device's,
 * else the size its flow's latest video was recorded at (decided on the first
 * run, then read), else the screen `DEMOMAN_DISPLAY` names, else the default.
 * `screen` is `{ failed }` for a setting that does not read: the run records
 * at the default and says why.
 */
export function chooseRunSize(input: {
  scriptViewport: Viewport | undefined;
  device: Viewport | undefined;
  flow?: Viewport | undefined;
  /** Why the flow's recorded size could not be read: the size is a new
   *  flow's, and says so, or it would read as a flow's first run. */
  flowUnread?: string | undefined;
  screen: Viewport | { failed: string } | undefined;
}): RunSize {
  const at = ({ width, height }: Viewport, from: RunSize["from"]): RunSize => ({
    width,
    height,
    from,
    error: null,
  });
  if (input.scriptViewport !== undefined)
    return at(input.scriptViewport, "script");
  if (input.device !== undefined) return at(input.device, "device");
  if (input.flow !== undefined) return at(input.flow, "flow");
  const { screen, flowUnread } = input;
  const size =
    screen === undefined || "failed" in screen
      ? at(DEFAULT_RUN_SIZE, "default")
      : at(screen, "screen");
  const why = [
    ...(flowUnread === undefined
      ? []
      : [`The flow's recorded size could not be read (${flowUnread})`]),
    ...(screen !== undefined && "failed" in screen ? [screen.failed] : []),
  ];
  return why.length === 0
    ? size
    : {
        ...size,
        error: `${why.join("; ")}, so ${size.width}x${size.height} was used.`,
      };
}
