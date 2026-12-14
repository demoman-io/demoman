import { isBuiltin } from "node:module";
import path from "node:path";

// A bare specifier outside @demoman/* and node builtins stays external. Paths
// absolute on either platform are not specifiers: a Windows drive-letter entry
// matched the plugin's filter and esbuild refused "entry point ... cannot be
// marked as external" (run 42521551719).
export function isThirdParty(specifier) {
  if (path.win32.isAbsolute(specifier) || path.posix.isAbsolute(specifier)) {
    return false;
  }
  return !(
    specifier.startsWith(".") ||
    specifier.startsWith("@demoman/") ||
    isBuiltin(specifier)
  );
}
