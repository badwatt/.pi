#!/usr/bin/env node
/**
 * Run every extension's test suite with its own loader convention.
 *
 * Usage: node agent/scripts/test-extensions.mjs [--coverage] [--extension=<name>]
 *
 * Extensions with tests/ts-resolve.mjs run with that loader; the rest run plain
 * node --test. Exits non-zero if any suite fails.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const extensionsDir = join(root, "agent", "extensions");

const isTestFile = (name) => /\.test\.(?:ts|mjs|js)$/.test(name);
const testFilesIn = (dir) => {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => isTestFile(name) && statSync(join(dir, name)).isFile())
		.map((name) => relative(dir, join(dir, name)))
		.sort();
};

export const discoverExtensions = (base = extensionsDir) =>
	readdirSync(base)
		.filter((name) => statSync(join(base, name)).isDirectory())
		.map((name) => {
			const dir = join(base, name);
			const tests = [...testFilesIn(dir), ...testFilesIn(join(dir, "tests")).map((file) => `tests/${file}`)];
			return { name, dir, tests, loader: existsSync(join(dir, "tests", "ts-resolve.mjs")) };
		})
		.filter((entry) => entry.tests.length > 0);

const main = () => {
	const args = process.argv.slice(2);
	const coverage = args.includes("--coverage");
	const only = args.find((arg) => arg.startsWith("--extension="))?.slice("--extension=".length);
	const extensions = discoverExtensions().filter((entry) => !only || entry.name === only);
	let failed = 0;
	for (const entry of extensions) {
		const nodeArgs = [];
		if (entry.loader) nodeArgs.push("--import", "./tests/ts-resolve.mjs");
		if (coverage) {
			nodeArgs.push(
				"--experimental-test-coverage",
				"--test-coverage-exclude=**/*.test.ts",
				"--test-coverage-exclude=**/tests/*.mjs",
			);
			// extension-settings has its own suite that covers it fully; other suites
			// import it as a shared dependency and would report partial coverage for it.
			if (entry.name !== "extension-settings") {
				nodeArgs.push("--test-coverage-exclude=**/extension-settings/**");
			}
		}
		nodeArgs.push("--test", ...entry.tests);
		console.log(`\n=== ${entry.name} (${entry.tests.length} test file${entry.tests.length === 1 ? "" : "s"}) ===`);
		const result = spawnSync(process.execPath, nodeArgs, { cwd: entry.dir, stdio: "inherit" });
		if (result.status !== 0) failed += 1;
	}
	if (extensions.length === 0) {
		console.error("No extension test suites found.");
		process.exitCode = 1;
		return;
	}
	console.log(`\n${extensions.length - failed}/${extensions.length} extension suites passed.`);
	if (failed > 0) process.exitCode = 1;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
