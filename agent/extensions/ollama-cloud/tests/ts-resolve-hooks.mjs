import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Map the `./x.js` sibling imports to `./x.ts` for Node's type stripping. */
export async function resolve(specifier, context, next) {
	if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
		const asTs = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
		try {
			if (existsSync(fileURLToPath(asTs))) return next(asTs.href, context);
		} catch {
			// leave it
		}
	}
	return next(specifier, context);
}
