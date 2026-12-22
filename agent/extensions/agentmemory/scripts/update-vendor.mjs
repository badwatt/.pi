#!/usr/bin/env node
/**
 * Re-vendor @agentmemory/pi from a local package directory.
 *
 * Usage: node scripts/update-vendor.mjs <package-dir> [--no-skills]
 *
 * Copies dist/index.mjs into agentmemory.mjs, re-applies the documented
 * getBaseUrl patch (envFileUrl helper + one line), copies LICENSE and skills.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PATCH_MARKER = "function envFileUrl()";
const UPSTREAM_BASE = `const getBaseUrl = () => (process.env.AGENTMEMORY_URL || "http://localhost:3111").replace(/\\/+$/, "");`;

const PATCH_HELPER = `/**
 * The URL configured in ~/.agentmemory/.env, or "".
 *
 * The plugin already reads that file for AGENTMEMORY_SECRET; the URL had no file of its
 * own, so a non-default port meant an environment variable. Vendored change: same
 * parser, same rules (comments, optional quotes, trailing " # comment").
 */
function envFileUrl() {
	let found = "";
	for (const line of readAgentmemoryFile(".env").split("\\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq).replace(/^export\\s+/, "").trim() !== "AGENTMEMORY_URL") continue;
		let value = trimmed.slice(eq + 1).trim();
		const quote = value[0];
		const close = quote === '"' || quote === "'" ? value.indexOf(quote, 1) : -1;
		if (close > 0) value = value.slice(1, close);
		else if (value.includes(" #")) value = value.slice(0, value.indexOf(" #"));
		found = value.trim();
	}
	return found;
}
/** The environment still wins: a variable set on purpose outranks a file. */
const getBaseUrl = () => (process.env.AGENTMEMORY_URL || envFileUrl() || "http://localhost:3111").replace(/\\/+$/, "");`;

/** Apply the documented patch to an upstream dist/index.mjs source. */
export const patchBundle = (source) => {
	if (source.includes(PATCH_MARKER)) return { text: source, applied: false };
	if (!source.includes(UPSTREAM_BASE)) {
		throw new Error("Upstream getBaseUrl line not found; update scripts/update-vendor.mjs for the new bundle");
	}
	return { text: source.replace(UPSTREAM_BASE, PATCH_HELPER), applied: true };
};

/** Copy skills into the vendored tree. */
export const syncSkills = (packageDir, targetDir) => {
	const source = join(packageDir, "skills");
	if (!existsSync(source)) return false;
	cpSync(source, join(targetDir, "skills"), { recursive: true, force: true });
	return true;
};

/** Copy LICENSE if the package ships it. */
export const syncLicense = (packageDir, targetDir) => {
	const source = join(packageDir, "LICENSE");
	if (!existsSync(source)) return false;
	cpSync(source, join(targetDir, "LICENSE"), { force: true });
	return true;
};

/** Re-vendor one package directory into targetDir. */
export const updateVendor = (packageDir, targetDir, options = {}) => {
	const pkgDir = resolve(packageDir);
	const outDir = resolve(targetDir);
	const bundlePath = join(pkgDir, "dist", "index.mjs");
	if (!existsSync(bundlePath)) throw new Error(`Missing bundle: ${bundlePath}`);
	mkdirSync(outDir, { recursive: true });
	const patched = patchBundle(readFileSync(bundlePath, "utf8"));
	writeFileSync(join(outDir, "agentmemory.mjs"), patched.text);
	const license = syncLicense(pkgDir, outDir);
	const skills = options.skills === false ? false : syncSkills(pkgDir, outDir);
	let version = "unknown";
	const pkgJson = join(pkgDir, "package.json");
	if (existsSync(pkgJson)) {
		try {
			const parsed = JSON.parse(readFileSync(pkgJson, "utf8"));
			if (typeof parsed?.version === "string") version = parsed.version;
		} catch {
			// Keep "unknown" for a malformed package.json; the bundle copy still succeeds.
		}
	}
	return { version, applied: patched.applied, license, skills };
};

const isMain = () => {
	const entry = process.argv[1];
	return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
};

if (isMain()) {
	const args = process.argv.slice(2);
	const flags = new Set(args.filter((arg) => arg.startsWith("--") && !arg.startsWith("--target=")));
	const targetFlag = args.find((arg) => arg.startsWith("--target="));
	const targetDir = targetFlag
		? resolve(targetFlag.slice("--target=".length))
		: resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const packageArg = args.find((arg) => !arg.startsWith("--"));
	if (!packageArg) {
		console.error("Usage: node scripts/update-vendor.mjs <package-dir> [--target=<dir>] [--no-skills]");
		process.exitCode = 1;
	} else {
		try {
			const result = updateVendor(packageArg, targetDir, { skills: !flags.has("--no-skills") });
			console.log(
				`Updated agentmemory ${result.version} (${result.applied ? "patch applied" : "patch already present"})`,
			);
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	}
}
