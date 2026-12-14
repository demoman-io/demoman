// apps/runner/src/studio-entry.ts
//
// What the local studio (`apps/studio`) takes from the runner: the take
// library, the export, and the seams the CLI shares. A subpath of its own so
// the studio never reaches pipeline.ts or the film:compare harness.
export { PAGE_ENTRIES, usePrebuiltPages } from "./bundle-js.js";
export {
  type Addable,
  checkAddable,
  checkoutOf,
  isDir,
  notInRepo,
} from "./executor/addable.js";
export {
  type BrowserFailure,
  classifyLaunchError,
  createBrowserSession,
  fullChromiumPath,
} from "./executor/browser.js";
export { expireOld, expiryStatus, skippedOf } from "./executor/expiry.js";
export {
  type ExportDeps,
  type Exporting,
  exportTake,
  type PinnedScene,
} from "./executor/export.js";
export {
  type KeepAnswer,
  keepVideo,
  type RemoveAnswer,
  removeRepoFlow,
  renameKept,
} from "./executor/keep.js";
export { keyKeptMarks } from "./executor/kept-keys.js";
export { judgeKitsText, readKits } from "./executor/kits.js";
export {
  createLibrary,
  type Library,
  LibraryError,
  ownHome,
  readLeases,
} from "./executor/library.js";
export { readLogo } from "./executor/logo-ref.js";
export { ensureVideos } from "./executor/migrate-videos.js";
export { pidAlive, takePidLock } from "./executor/pid-lock.js";
export { couldNotCheck, postToolUseAnswer } from "./executor/pr-hook.js";
export { execGit, hasCommit, readRepo } from "./executor/repo.js";
export { followCheckouts } from "./executor/repo-aliases.js";
export {
  defaultExportFolder,
  exportFolderOf,
  isExportFolder,
  readUserSettings,
  type UserSettings,
} from "./executor/user-settings.js";
export {
  createVideoStore,
  VideoError,
  type VideoStore,
} from "./executor/videos.js";
export {
  describeVideo,
  keptOf,
  summarise,
  type VideoSummary,
} from "./executor/videos-op.js";
export { writeWallpaperAsset } from "./executor/wallpaper-own.js";
export { readWallpaper } from "./executor/wallpaper-read.js";
export {
  chromiumInstallCommand,
  loadedPlaywrightVersion,
} from "./install-advice.js";
export { listenOnLoopback } from "./loopback.js";
export {
  PLATFORM_OVERRIDE_SAID,
  recorderPlatform,
  visibleWindowRefusal,
  windowsGate,
} from "./platform.js";
export { endTree } from "./processes.js";
