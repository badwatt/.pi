import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STUB = new URL("./typebox-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
	if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
		const asTs = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
		try {
			if (existsSync(fileURLToPath(asTs))) return next(asTs.href, context);
		} catch { /* leave */ }
	}
	if (specifier === "typebox") return next(STUB, context);
	return next(specifier, context);
}
