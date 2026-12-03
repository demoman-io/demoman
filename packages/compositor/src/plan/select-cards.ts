/**
 * A native select's pick in the video. The walk sets the value in the page
 * and records `SELECT_BEAT_MS` on the action as the popup card's hold, so the
 * render reads the beat rather than deciding it again (as `dialogs.ts`).
 */

/** How long the select card holds on screen, in output ms. */
export const SELECT_BEAT_MS = 1200;
