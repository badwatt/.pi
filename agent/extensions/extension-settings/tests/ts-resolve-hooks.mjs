const STUB = new URL("./pi-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
	if (specifier === "@mariozechner/pi-coding-agent" || specifier === "@earendil-works/pi-coding-agent") {
		return next(STUB, context);
	}
	return next(specifier, context);
}
