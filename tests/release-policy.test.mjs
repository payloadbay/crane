import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

// Policy tests for the release workflow, modelled on Core's single-container image policy. They read the workflow as
// data so a change that weakens the release gate, the permissions or the pinning fails here, not at release time.
const yaml = (file) => JSON.parse(execFileSync("bun", ["-e", `console.log(JSON.stringify(Bun.YAML.parse(await Bun.file("${file}").text())))`], { encoding: "utf8" }));

const path = ".github/workflows/release.yml";
const source = readFileSync(path, "utf8");
const workflow = yaml(path);
const jobs = workflow.jobs;
const publishers = Object.keys(jobs).filter((name) => name.startsWith("publish-"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const runs = (job) => job.steps.map((step) => step.run ?? "").join("\n");
const pushing = (step) => step.with?.push === true || step.with?.push === "true";

test("RP01 the workflow builds on pull requests, publishes only on a published release and keeps manual runs as a dry run", () => {
	assert.deepEqual(workflow.on.release.types, ["published"]);
	assert.equal(workflow.on.push, undefined);
	assert.ok(workflow.on.pull_request.paths.includes("deploy/**"));
	assert.ok(workflow.on.pull_request.paths.includes("scripts/release/**"));
	assert.ok(workflow.on.pull_request.paths.includes(path));
	assert.ok("workflow_dispatch" in workflow.on);
	assert.equal(workflow.on.workflow_dispatch ?? null, null, "a manual run takes no inputs and cannot ask to publish");
	assert.doesNotMatch(source, /inputs\./);
	assert.doesNotMatch(source, /pull_request_target/);
	assert.deepEqual(publishers.sort(), ["publish-binaries", "publish-image"]);
});

test("RP02 only the publish jobs publish, and each needs the validation and the protected environment", () => {
	for (const [name, job] of Object.entries(jobs)) {
		if (!publishers.includes(name)) {
			assert.equal(job.environment, undefined, `${name} must not use the release environment`);
			assert.ok(!job.steps.some(pushing), `${name} must not push`);
			assert.doesNotMatch(runs(job), /gh release (upload|create)|docker (push|login)|--push/, `${name} must not publish`);
			assert.ok(!job.steps.some((step) => step.uses?.startsWith("docker/login-action@")), `${name} must not log in to a registry`);
			continue;
		}

		assert.equal(job.environment, "release");
		assert.equal(job.if, "github.event_name == 'release'");
		assert.ok([job.needs].flat().includes("validate"), `${name} needs validate`);
	}

	assert.equal(jobs.validate.if, "github.event_name == 'release'");
	assert.deepEqual([jobs["publish-binaries"].needs].flat().sort(), ["binaries", "smoke-binaries", "validate"]);
	assert.deepEqual([jobs["publish-image"].needs].flat().sort(), ["image", "validate"]);
	assert.equal(jobs["publish-image"].steps.filter(pushing).length, 1);
	assert.equal(Object.values(jobs).flatMap((job) => job.steps).filter(pushing).length, 1);
});

test("RP03 validation checks the tag, the prerelease flag, master history and the CI result", () => {
	const validate = jobs.validate;
	assert.match(runs(validate), /resolve-release\.sh/);
	assert.match(runs(validate), /merge-base --is-ancestor "\$tagged" origin\/master/);
	assert.match(runs(validate), /select\(\.name == "test" and \.conclusion == "success"\)/);
	assert.match(runs(validate), /GITHUB_SHA/);
	assert.ok(validate.steps.some((step) => step.env?.TAG === "${{ github.event.release.tag_name }}"));
	assert.ok(validate.steps.some((step) => step.env?.PRERELEASE === "${{ github.event.release.prerelease }}"));
	const ci = yaml(".github/workflows/ci.yml");
	assert.ok(ci.jobs.test, "the CI job the release requires is named test");
	assert.equal(ci.jobs.test.name, undefined);
});

test("RP04 every action is pinned to a full commit SHA with a version comment", () => {
	const uses = source.split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
	assert.ok(uses.length >= 20);
	for (const line of uses) assert.match(line, /uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
	for (const file of ["ci"]) for (const line of readFileSync(`.github/workflows/${file}.yml`, "utf8").split("\n").filter((entry) => /uses:/.test(entry))) assert.match(line, /@[0-9a-f]{40} # v\d+/);
});

test("RP05 permissions are minimal and elevated scopes exist only where needed", () => {
	assert.deepEqual(workflow.permissions, { contents: "read" });
	for (const name of ["binaries", "smoke-binaries", "image"]) assert.deepEqual(jobs[name].permissions, { contents: "read" }, name);
	assert.deepEqual(jobs.validate.permissions, { contents: "read", checks: "read" });
	assert.deepEqual(jobs["publish-binaries"].permissions, { contents: "write", "id-token": "write", attestations: "write" });
	assert.deepEqual(jobs["publish-image"].permissions, { contents: "read", packages: "write", "id-token": "write", attestations: "write" });
	assert.equal([...source.matchAll(/packages: write/g)].length, 1);
	assert.equal([...source.matchAll(/contents: write/g)].length, 1);
	assert.equal([...source.matchAll(/id-token: write/g)].length, 2);
	assert.equal([...source.matchAll(/attestations: write/g)].length, 2);
	for (const job of Object.values(jobs)) for (const step of job.steps) if (step.uses?.startsWith("actions/checkout@")) assert.equal(step.with?.["persist-credentials"], false);
});

test("RP06 nothing is published to npm or any package registry, and no registry token or secret exists", () => {
	for (const file of readdirSync(".github/workflows")) {
		const text = readFileSync(`.github/workflows/${file}`, "utf8");
		assert.doesNotMatch(text, /npm publish|yarn publish|bun publish|pnpm publish/, file);
		assert.doesNotMatch(text, /NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url|registry\.npmjs\.org|npm\.pkg\.github\.com/, file);
		assert.doesNotMatch(text, /secrets\.(?!GITHUB_TOKEN)/, `${file} must not use repository secrets`);
	}
	assert.doesNotMatch(source, /secrets\./);
	assert.doesNotMatch(source, /npm_tag|dist-tag|npm pack|bunx|npx/);
	assert.ok(!pkg.publishConfig && !pkg.bin && !pkg.files, "no package metadata exists only for publishing");
	assert.equal(pkg.scripts.publish, undefined);
	assert.ok(!pkg.scripts.prepublishOnly && !pkg.scripts.postinstall && !pkg.scripts.install && !pkg.scripts.preinstall);
	assert.ok(!jobs["npm-package"] && !jobs["publish-npm"]);
	assert.doesNotMatch(readFileSync("scripts/release/resolve-release.sh", "utf8"), /npm_tag/);
});

test("RP07 the image is multi-architecture with SBOM, provenance, attestation and OCI labels, and never an unconditional latest", () => {
	const publish = jobs["publish-image"];
	const [push] = publish.steps.filter(pushing);
	assert.equal(push.with.file, "deploy/Dockerfile");
	assert.equal(push.with.tags, "${{ steps.tags.outputs.app }}");
	assert.equal(push.with.platforms, "linux/amd64,linux/arm64");
	assert.equal(push.with.sbom, true);
	assert.equal(push.with.provenance, "mode=max");
	for (const label of ["source", "version", "revision", "licenses"]) assert.match(push.with.labels, new RegExp(`org\\.opencontainers\\.image\\.${label}=`));
	assert.match(push.with.labels, /licenses=AGPL-3\.0-only/);
	assert.match(push.with.labels, /version=\$\{\{ needs\.validate\.outputs\.version \}\}/);
	assert.equal(publish.steps.filter((step) => step.uses?.startsWith("actions/attest-build-provenance@") && step.with?.["push-to-registry"] === true).length, 1);
	assert.match(source, /IMAGE: ghcr\.io\/payloadbay\/runner\n/);
	assert.doesNotMatch(source, /latest/, "latest is decided only by resolve-release.sh");
	assert.match(runs(publish), /imagetools inspect .* already exists/s);
	const build = jobs.image;
	assert.ok(build.steps.some((step) => step.with?.load === true && !pushing(step)));
	assert.ok(build.steps.some((step) => step.if === "github.event_name != 'pull_request'" && step.with?.platforms === "linux/amd64,linux/arm64" && !pushing(step)));
	assert.match(runs(build), /smoke\.mjs/);
});

test("RP08 the binaries cover every platform, are checksummed, attested and never replace published assets", () => {
	const script = readFileSync("scripts/release/build-binaries.sh", "utf8");
	for (const target of ["linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "darwin-arm64", "darwin-x64", "windows-x64"]) assert.match(script, new RegExp(`\\b${target}\\b`));
	assert.match(script, /--no-compile-autoload-dotenv/);
	assert.match(script, /--no-compile-autoload-bunfig/);
	assert.match(script, /sha256sum payloadbay-runner-\* > SHA256SUMS/);
	assert.ok(statSync("scripts/release/build-binaries.sh").mode & 0o100, "the build script is executable");
	assert.match(runs(jobs.binaries), /build-binaries\.sh dist/);
	assert.ok(jobs.binaries.steps.some((step) => step.uses?.startsWith("oven-sh/setup-bun@") && step.with?.["bun-version"] === pkg.packageManager.replace("bun@", "")));
	assert.deepEqual(
		jobs["smoke-binaries"].strategy.matrix.include.map((entry) => entry.target),
		["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64"],
	);
	const publish = jobs["publish-binaries"];
	assert.ok(publish.steps.some((step) => step.uses?.startsWith("actions/attest-build-provenance@") && step.with?.["subject-path"] === "dist/*"));
	assert.match(runs(publish), /sha256sum -c SHA256SUMS/);
	assert.match(runs(publish), /already has its binaries/);
	assert.doesNotMatch(runs(publish), /--clobber/);
	assert.ok(runs(publish).indexOf("! -name SHA256SUMS") < runs(publish).indexOf("dist/SHA256SUMS"), "the checksums are uploaded last");
});

test("RP09 the package stays private, is never published and has its version set at release time only", () => {
	assert.equal(pkg.name, "@payloadbay/runner");
	assert.equal(pkg.private, true, "the package is never published, so it stays private");
	assert.equal(pkg.version, undefined, "the version is stamped from the release tag and never committed");
	assert.equal(pkg.engines.node, ">=22.23.5");
	assert.equal(pkg.license, "AGPL-3.0-only");
	assert.equal(pkg.dependencies, undefined, "the Runner has no runtime dependencies");
	assert.equal(pkg.scripts.prepare, "husky");
	assert.match(runs(jobs.binaries), /p\.version = process\.argv\[1\]/);
	assert.match(runs(jobs.binaries), /"\$\{RELEASE_TAG#v\}"/);
	assert.match(readFileSync("src/cli.mjs", "utf8"), /^#!\/usr\/bin\/env node\n/);
});

test("RP10 the image is a pinned non-root Node image that runs the CLI directly as PID 1 and exposes nothing", () => {
	const dockerfile = readFileSync("deploy/Dockerfile", "utf8");
	assert.match(dockerfile, /^FROM node:22\.23\.5-alpine@sha256:[0-9a-f]{64}$/m);
	assert.match(dockerfile, /^USER node$/m);
	assert.match(dockerfile, /^ENTRYPOINT \["node", "\/opt\/payloadbay-runner\/src\/cli\.mjs"\]$/m);
	assert.doesNotMatch(dockerfile, /^(EXPOSE|CMD|RUN|ADD)\b/m);
	assert.doesNotMatch(dockerfile, /latest/);
	assert.match(readFileSync("deploy/Dockerfile.dockerignore", "utf8"), /^\*$/m);
	assert.match(source, /node:22\.23\.5-alpine@sha256:[0-9a-f]{64}/);
});

function resolve(tag, prerelease, existing = []) {
	const result = spawnSync("bash", ["scripts/release/resolve-release.sh"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", TAG: tag, PRERELEASE: String(prerelease), EXISTING_TAGS: existing.join("\n") } });
	const text = result.stdout;

	return {
		status: result.status,
		stderr: result.stderr,
		version: text.match(/^version=(.*)$/m)?.[1] ?? "",
		channel: text.match(/^channel=(.*)$/m)?.[1] ?? "",
		suffixes: (text.match(/suffixes<<EOF_SUFFIXES\n([\s\S]*?)\nEOF_SUFFIXES/)?.[1] ?? "").split("\n").filter(Boolean),
	};
}

test("RP11 the first alpha is the exact version plus the alpha channel and never latest or a major tag", () => {
	const first = resolve("v0.1.0-alpha.1", true, ["v0.1.0-alpha.1"]);
	assert.equal(first.status, 0);
	assert.equal(first.version, "0.1.0-alpha.1");
	assert.equal(first.channel, "alpha");
	assert.deepEqual(first.suffixes, ["0.1.0-alpha.1", "alpha"]);
	assert.deepEqual(resolve("v1.0.0-beta.2", true).suffixes, ["1.0.0-beta.2", "beta"]);
	assert.deepEqual(resolve("v1.0.0-rc.1", true).suffixes, ["1.0.0-rc.1", "rc"]);
});

test("RP12 a stable release moves minor, major and latest only when it is the newest in that line", () => {
	const stable = resolve("v1.2.3", false, ["v1.2.3", "v1.2.2", "v1.1.9", "v0.9.0"]);
	assert.deepEqual(stable.suffixes, ["1.2.3", "1.2", "1", "latest"]);
	assert.deepEqual(resolve("v1.2.3", false, ["v1.2.3", "v1.2.4"]).suffixes, ["1.2.3"]);
	assert.deepEqual(resolve("v1.1.9", false, ["v1.1.9", "v1.2.0"]).suffixes, ["1.1.9", "1.1"]);
	assert.deepEqual(resolve("v1.9.9", false, ["v1.9.9", "v2.0.0"]).suffixes, ["1.9.9", "1.9", "1"]);
	assert.deepEqual(resolve("v2.0.0", false, ["v2.0.0", "v1.9.9", "v2.0.0-rc.1"]).suffixes, ["2.0.0", "2.0", "2", "latest"]);
	assert.deepEqual(resolve("v1.0.0", false).suffixes, ["1.0.0", "1.0", "1", "latest"]);
});

test("RP13 an older prerelease does not take over its channel, and no prerelease ever gets latest or a floating tag", () => {
	assert.deepEqual(resolve("v0.1.0-alpha.1", true, ["v0.1.0-alpha.1", "v0.1.0-alpha.2"]).suffixes, ["0.1.0-alpha.1"]);
	assert.deepEqual(resolve("v0.2.0-alpha.1", true, ["v0.1.0-alpha.9", "v0.2.0-alpha.1", "v1.0.0"]).suffixes, ["0.2.0-alpha.1", "alpha"]);
	for (const tag of ["v0.1.0-alpha.1", "v1.0.0-beta.1", "v1.0.0-rc.3"]) {
		const result = resolve(tag, true, [tag, "v0.0.1"]);
		assert.ok(!result.suffixes.some((suffix) => suffix === "latest" || /^\d+(\.\d+)?$/.test(suffix)));
	}
});

test("RP14 malformed tags and a prerelease flag that disagrees with the suffix are refused", () => {
	for (const tag of ["0.1.0", "v0.1", "v1.2.3.4", "v1.2.3-alpha", "v1.2.3-alpha.1.2", "v1.2.3-Alpha.1", "v1.2.3-alpha-1", "v1.2.3+build", "v1.2.3-1", "vv1.2.3", "v1.2.3\nv1.2.4", "v1.2.3-nightly.1", "latest", ""]) {
		const result = resolve(tag, tag.includes("-"));
		assert.equal(result.status, 1, `${JSON.stringify(tag)} should be refused`);
		assert.deepEqual(result.suffixes, []);
	}

	assert.match(resolve("v1.2.3", true).stderr, /must not be marked as a prerelease/);
	assert.match(resolve("v1.2.3-beta.1", false).stderr, /must be marked as a prerelease/);
	assert.equal(resolve("v1.2.3", "maybe").status, 1);
});
