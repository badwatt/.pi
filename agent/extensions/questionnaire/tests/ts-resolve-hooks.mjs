/**
 * Test-only resolver for this extension.
 *
 * Sibling imports are written `./x.js` because pi's bundler maps them to the
 * `.ts` source; node's type stripping does not. The Pi packages are replaced by
 * tiny stand-ins so the suite does not depend on how the Pi packages are laid
 * out on disk (pnpm store vs flat node_modules).
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const TUI_STUB = new URL("./pi-tui-stub.mjs", import.meta.url).href;
const CODING_STUB = new URL("./pi-coding-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
	if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
		const asTs = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
		try {
			if (existsSync(fileURLToPath(asTs))) return next(asTs.href, context);
		} catch {
			// A non-file parentURL: leave the specifier alone.
		}
	}
	if (specifier === "@earendil-works/pi-tui" || specifier === "@mariozechner/pi-tui") {
		return next(TUI_STUB, context);
	}
	if (specifier === "@earendil-works/pi-coding-agent" || specifier === "@mariozechner/pi-coding-agent") {
		return next(CODING_STUB, context);
	}
	return next(specifier, context);
}

export { pathToFileURL };
