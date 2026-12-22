import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { patchBundle, syncLicense, syncSkills, updateVendor } from "../scripts/update-vendor.mjs";

const UPSTREAM = `const getBaseUrl = () => (process.env.AGENTMEMORY_URL || "http://localhost:3111").replace(/\\/+$/, "");\n`;
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const makePackage = (options = {}) => {
	const dir = mkdtempSync(join(tmpdir(), "agentmemory-pkg-"));
	mkdirSync(join(dir, "dist"));
	writeFileSync(join(dir, "dist", "index.mjs"), options.bundle ?? UPSTREAM);
	if (options.license !== false) writeFileSync(join(dir, "LICENSE"), "license");
	if (options.skills !== false) {
		mkdirSync(join(dir, "skills", "demo"), { recursive: true });
		writeFileSync(join(dir, "skills", "demo", "SKILL.md"), "skill");
	}
	if (options.pkg !== undefined) writeFileSync(join(dir, "package.json"), options.pkg);
	return dir;
};

test("patchBundle applies the documented patch once and rejects unknown bundles", () => {
	const patched = patchBundle(UPSTREAM);
	assert.equal(patched.applied, true);
	assert.match(patched.text, /function envFileUrl\(\)/);
	assert.match(patched.text, /process\.env\.AGENTMEMORY_URL \|\| envFileUrl\(\) \|\| "http:\/\/localhost:3111"/);
	const again = patchBundle(patched.text);
	assert.equal(again.applied, false);
	assert.equal(again.text, patched.text);
	assert.throws(() => patchBundle("const other = 1;\n"), /getBaseUrl line not found/);
});

test("updateVendor copies bundle, license, skills and reads version", () => {
	const pkg = makePackage({ pkg: JSON.stringify({ version: "1.2.3" }) });
	const target = mkdtempSync(join(tmpdir(), "agentmemory-out-"));
	try {
		const result = updateVendor(pkg, target);
		assert.deepEqual(result, { version: "1.2.3", applied: true, license: true, skills: true });
		assert.match(readFileSync(join(target, "agentmemory.mjs"), "utf8"), /function envFileUrl/);
		assert.equal(readFileSync(join(target, "LICENSE"), "utf8"), "license");
		assert.equal(readFileSync(join(target, "skills", "demo", "SKILL.md"), "utf8"), "skill");
		// A second run still copies the unpatched upstream source and honours options.skills=false.
		const second = updateVendor(pkg, target, { skills: false });
		assert.equal(second.applied, true);
		assert.equal(second.skills, false);
		// A package whose bundle is already patched is copied without re-patching.
		const patchedPkg = makePackage({ bundle: patchBundle(UPSTREAM).text });
		try {
			assert.equal(updateVendor(patchedPkg, target).applied, false);
		} finally {
			rmSync(patchedPkg, { recursive: true, force: true });
		}
	} finally {
		rmSync(pkg, { recursive: true, force: true });
		rmSync(target, { recursive: true, force: true });
	}
});

test("updateVendor tolerates missing metadata and rejects missing bundles", () => {
	const pkg = makePackage({ license: false, skills: false, pkg: "not json" });
	const target = mkdtempSync(join(tmpdir(), "agentmemory-out-"));
	try {
		const result = updateVendor(pkg, target);
		assert.deepEqual(result, { version: "unknown", applied: true, license: false, skills: false });
		assert.equal(syncLicense(pkg, target), false);
		assert.equal(syncSkills(pkg, target), false);
	} finally {
		rmSync(pkg, { recursive: true, force: true });
		rmSync(target, { recursive: true, force: true });
	}
	const empty = mkdtempSync(join(tmpdir(), "agentmemory-empty-"));
	try {
		assert.throws(() => updateVendor(empty, empty), /Missing bundle/);
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});

test("CLI prints usage, updates a target and reports failures", () => {
	const script = join(ROOT, "scripts", "update-vendor.mjs");
	const pkg = makePackage({ pkg: JSON.stringify({ version: "2.0.0" }) });
	const target = mkdtempSync(join(tmpdir(), "agentmemory-cli-"));
	try {
		const output = execFileSync(process.execPath, [script, pkg, `--target=${target}`, "--no-skills"], {
			encoding: "utf8",
		});
		assert.match(output, /Updated agentmemory 2\.0\.0 \(patch applied\)/);
		assert.equal(existsSync(join(target, "agentmemory.mjs")), true);
		const patchedPkg = makePackage({ bundle: patchBundle(UPSTREAM).text, pkg: JSON.stringify({ version: "2.0.0" }) });
		try {
			const second = execFileSync(process.execPath, [script, patchedPkg, `--target=${target}`, "--no-skills"], {
				encoding: "utf8",
			});
			assert.match(second, /patch already present/);
		} finally {
			rmSync(patchedPkg, { recursive: true, force: true });
		}
		const failure = spawnSync(process.execPath, [script, join(target, "missing"), `--target=${target}`], { encoding: "utf8" });
		assert.notEqual(failure.status, 0);
		assert.match(failure.stderr, /Missing bundle/);
		const usage = spawnSync(process.execPath, [script], { encoding: "utf8" });
		assert.match(usage.stderr, /Usage: node scripts\/update-vendor\.mjs/);
		assert.notEqual(usage.status, 0);
	} finally {
		rmSync(pkg, { recursive: true, force: true });
		rmSync(target, { recursive: true, force: true });
	}
});
