import { describe, expect, it } from "vitest";
import { chooseRunSize, DEFAULT_RUN_SIZE } from "../../src/replay/run-size.js";

const none = { scriptViewport: undefined, device: undefined };
const SCREEN = { width: 1512, height: 982, scale: 2 };
const unread = { failed: 'DEMOMAN_DISPLAY is "wide", not one' };

describe("chooseRunSize", () => {
  // Red if a new flow's size is read off anything of this machine's again.
  it("records a flow nothing names a size for at 1280x720", () => {
    expect(chooseRunSize({ ...none, screen: undefined })).toEqual({
      width: 1280,
      height: 720,
      from: "default",
      error: null,
    });
  });

  it("takes the screen DEMOMAN_DISPLAY names, without its scale", () => {
    expect(chooseRunSize({ ...none, screen: SCREEN })).toEqual({
      width: 1512,
      height: 982,
      from: "screen",
      error: null,
    });
  });

  // A size someone asked for and did not get is said, never passed off as
  // the default.
  it("records at the default, and says why, when the setting does not read", () => {
    expect(chooseRunSize({ ...none, screen: unread })).toEqual({
      ...DEFAULT_RUN_SIZE,
      from: "default",
      error: 'DEMOMAN_DISPLAY is "wide", not one, so 1280x720 was used.',
    });
  });

  it("says a flow's size that could not be read, and the size used instead", () => {
    expect(
      chooseRunSize({
        ...none,
        flowUnread: "its report is missing",
        screen: SCREEN,
      }),
    ).toEqual({
      width: 1512,
      height: 982,
      from: "screen",
      error:
        "The flow's recorded size could not be read (its report is missing), so 1512x982 was used.",
    });
  });

  // Turns red when any branch above another is dropped or reordered.
  it("reads the script, then its device, then the flow, then the setting", () => {
    const script = { width: 1000, height: 700 };
    const device = { width: 393, height: 852 };
    const flow = { width: 1710, height: 1107 };
    const all = { scriptViewport: script, device, flow, screen: SCREEN };
    expect(chooseRunSize(all)).toEqual({
      ...script,
      from: "script",
      error: null,
    });
    expect(chooseRunSize({ ...all, scriptViewport: undefined })).toEqual({
      ...device,
      from: "device",
      error: null,
    });
    expect(chooseRunSize({ ...all, ...none })).toEqual({
      ...flow,
      from: "flow",
      error: null,
    });
    // A size that is not the setting's has nothing to say about it.
    expect(chooseRunSize({ ...all, ...none, screen: unread }).error).toBeNull();
  });
});
