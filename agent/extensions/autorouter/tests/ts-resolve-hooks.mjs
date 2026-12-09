import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Resolve a relative `.js` specifier to the `.ts` file beside it, when there is one. */
export async function resolve(specifier, context, next) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
    const asTs = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
    try {
      if (existsSync(fileURLToPath(asTs))) return next(asTs.href, context);
    } catch {
      // A non-file parentURL (a data: or node: module): leave the specifier alone.
    }
  }
  return next(specifier, context);
}
