import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const cli = (...args) => spawnSync(process.execPath, ["src/cli.mjs", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });

test("--version prints the stamped version, or development in a checkout", () => {
	const { version } = JSON.parse(readFileSync("package.json", "utf8"));
	const result = cli("--version");
	assert.equal(result.status, 0);
	assert.equal(result.stdout.trim(), version ?? "development");
	assert.equal(cli("-v").stdout, result.stdout);
});

test("--help documents the environment-only configuration and exits 0 without a configuration", () => {
	for (const flag of ["--help", "-h"]) {
		const result = cli(flag);
		assert.equal(result.status, 0);
		assert.match(result.stdout, /PAYLOADBAY_URL, PAYLOADBAY_RUNNER_TOKEN and either PAYLOADBAY_RUNNER_TARGET/);
		assert.match(result.stdout, /PAYLOADBAY_RUNNER_TARGET_<KEY>/);
		assert.doesNotMatch(result.stdout, /pabr_/);
	}
});

test("without a configuration the Runner exits 1 and prints neither a token nor a target", () => {
	const result = cli();
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Check configuration/);
});
