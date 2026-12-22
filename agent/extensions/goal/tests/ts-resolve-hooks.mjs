import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STUB = new URL("./pi-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
	// The startup test triggers the lazy RPC import; keep it from pulling in
	// the whole command/tool/dialog graph just to test a no-op handler.
	if (specifier === "./goal-rpc.ts" && context.parentURL?.endsWith("/goal-startup.ts")) {
		return {
			url: "data:text/javascript,export async function handleGoalRpcRequest(){}",
			shortCircuit: true,
		};
	}
	if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
		const asTs = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
		try {
			if (existsSync(fileURLToPath(asTs))) return next(asTs.href, context);
		} catch { /* leave it */ }
	}
	if (
		specifier === "@earendil-works/pi-coding-agent" || specifier === "@earendil-works/pi-tui"
		|| specifier === "@earendil-works/pi-ai" || specifier === "@mariozechner/pi-coding-agent"
		|| specifier === "@mariozechner/pi-tui" || specifier === "@mariozechner/pi-ai"
		|| specifier === "typebox"
	) {
		return next(STUB, context);
	}
	return next(specifier, context);
}
