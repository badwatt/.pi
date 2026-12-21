/**
 * Test-only resolver for this extension.
 *
 * Two gaps stand between these modules and plain `node --test`:
 *
 * - sibling imports are written `./x.js` because pi's bundler maps them to the `.ts`
 *   source, while node's type stripping does not (same hook as autorouter's tests);
 * - `@earendil-works/pi-tui` is installed under `agent/npm/node_modules/.pnpm`, which is
 *   not on the resolution path from `agent/extensions/<name>/`, so a bare import fails.
 *
 * Nothing here changes a specifier in the source; it only widens what the test process
 * can resolve.
 */
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** <agent>/extensions/ask-user-question/tests -> <agent> */
const AGENT_DIR = dirname(dirname(dirname(HERE)));
const PNPM = join(AGENT_DIR, "npm", "node_modules", ".pnpm");

/** The installed copy of a pi package, found through the pnpm store. */
const resolvePiPackage = (name) => {
  if (!existsSync(PNPM)) return null;
  const prefix = name.replace("/", "+");
  const match = readdirSync(PNPM).find((entry) => entry.startsWith(`${prefix}@`));
  if (!match) return null;
  const entry = join(PNPM, match, "node_modules", ...name.split("/"), "dist", "index.js");
  return existsSync(entry) ? entry : null;
};

export async function resolve(specifier, context, next) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
    const asTs = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
    try {
      if (existsSync(fileURLToPath(asTs))) return next(asTs.href, context);
    } catch {
      // A non-file parentURL: leave the specifier alone.
    }
  }
  if (specifier === "@earendil-works/pi-tui" || specifier === "@earendil-works/pi-coding-agent") {
    const found = resolvePiPackage(specifier);
    if (found) return next(pathToFileURL(found).href, context);
  }
  return next(specifier, context);
}
