import type { SceneWriter } from "@demoman/studio-protocol";
import type { WriterSaid } from "./session";

/**
 * Who wrote the revision a read answered, in the editor's words (spec
 * 2026-11-28 second writer, §3's table): every "Updated by <writer>" and
 * "<writer> changed this video" sentence names its writer through here.
 *
 * `self` is this page's own writer (`platform.scenes.self`). Only an editor
 * window with this window's id is this window; a read naming it for a
 * revision this page never adopted is a save whose answer was lost, and the
 * session says so in words of its own.
 */
export function writerWords(
  writtenBy: SceneWriter | null,
  self: SceneWriter,
): WriterSaid {
  if (writtenBy === null) return { by: "something outside the Studio" };
  switch (writtenBy.page) {
    case "editor":
      return self.page === "editor" && writtenBy.window === self.window
        ? { self: true }
        : { by: "another editor window" };
    case "library":
      return { by: "the Flows page" };
    case "unknown":
      return { by: "another Studio page" };
  }
}
