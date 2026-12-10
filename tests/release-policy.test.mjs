import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
	assert.ok("pull_request" in workflow.on);
	assert.equal(workflow.on.pull_request ?? null, null, "no filter: the required check must report on every pull request");
	assert.ok("workflow_dispatch" in workflow.on);
	assert.equal(workflow.on.workflow_dispatch ?? null, null, "a manual run takes no inputs and cannot ask to publish");
	assert.doesNotMatch(source, /inputs\./);
	assert.doesNotMatch(source, /pull_request_target/);
	assert.deepEqual(publishers.sort(), ["publish-binaries", "publish-homebrew", "publish-image", "publish-winget"]);
});

test("RP02 only the publish jobs publish, and each needs the validation and the protected environment", () => {
	for (const [name, job] of Object.entries(jobs)) {
		if (!publishers.includes(name)) {
			assert.equal(job.environment, undefined, `${name} must not use the release environment`);
			assert.ok(!job.steps.some(pushing), `${name} must not push`);
			assert.doesNotMatch(runs(job), /npm publish|gh release (upload|create)|docker (push|login)|--push/, `${name} must not publish`);
			assert.ok(!job.steps.some((step) => step.uses?.startsWith("docker/login-action@")), `${name} must not log in to a registry`);
			continue;
		}

		assert.equal(job.environment, "release");
		assert.equal(job.if, "github.event_name == 'release'");
		assert.ok([job.needs].flat().includes("validate"), `${name} needs validate`);
	}

	assert.equal(jobs.validate.if, "github.event_name == 'release'");
	assert.deepEqual([jobs["publish-binaries"].needs].flat().sort(), ["binaries", "packages", "smoke-binaries", "validate"]);
	assert.deepEqual([jobs["publish-image"].needs].flat().sort(), ["binaries", "image", "validate"]);
	assert.deepEqual([jobs["publish-homebrew"].needs].flat().sort(), ["publish-binaries", "validate"], "the formula points at assets that are already uploaded");
	assert.deepEqual([jobs["publish-winget"].needs].flat().sort(), ["validate", "winget-install"], "winget gets a release only after it was installed from the same manifests");
	assert.deepEqual([jobs["winget-install"].needs].flat().sort(), ["publish-binaries", "validate", "winget"]);
	assert.equal(jobs["winget-install"].if, "github.event_name == 'release'");
	assert.equal(jobs["publish-image"].steps.filter(pushing).length, 2);
	assert.equal(Object.values(jobs).flatMap((job) => job.steps).filter(pushing).length, 2);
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
	for (const name of ["binaries", "smoke-binaries", "packages", "image", "winget", "winget-install", "publish-winget"]) assert.deepEqual(jobs[name].permissions, { contents: "read" }, name);
	assert.deepEqual(jobs.validate.permissions, { contents: "read", checks: "read" });
	assert.deepEqual(jobs["publish-binaries"].permissions, { contents: "write", "id-token": "write", attestations: "write" });
	assert.deepEqual(jobs["publish-image"].permissions, { contents: "read", packages: "write", "id-token": "write", attestations: "write" });
	assert.deepEqual(jobs["publish-homebrew"].permissions, { contents: "read" });
	assert.equal([...source.matchAll(/packages: write/g)].length, 1);
	assert.equal([...source.matchAll(/contents: write/g)].length, 1);
	assert.equal([...source.matchAll(/id-token: write/g)].length, 2);
	assert.equal([...source.matchAll(/attestations: write/g)].length, 2);
	for (const job of Object.values(jobs))
		for (const step of job.steps)
			if (step.uses?.startsWith("actions/checkout@") && step.with?.repository !== "payloadbay/homebrew-tap") assert.equal(step.with?.["persist-credentials"], false);
});

test("RP06 nothing is published to npm, and the two stored secrets are used only in their own protected jobs", () => {
	assert.doesNotMatch(source, /NPM_TOKEN|NODE_AUTH_TOKEN|_authToken/);
	assert.doesNotMatch(source, /npm (publish|pack)|registry\.npmjs\.org/);
	assert.equal(pkg.private, true, "package.json holds development tooling only and must never be published");
	assert.deepEqual([...new Set(source.match(/secrets\.[A-Z_]+/g))], ["secrets.HOMEBREW_TAP_DEPLOY_KEY", "secrets.WINGET_PKGS_TOKEN"]);
	const owners = { "publish-homebrew": "secrets.HOMEBREW_TAP_DEPLOY_KEY", "publish-winget": "secrets.WINGET_PKGS_TOKEN" };
	for (const [name, job] of Object.entries(jobs)) assert.deepEqual([...new Set(JSON.stringify(job).match(/secrets\.[A-Z_]+/g) ?? [])], owners[name] ? [owners[name]] : [], name);
	const homebrew = jobs["publish-homebrew"];
	const checkout = homebrew.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
	assert.equal(checkout.with.repository, "payloadbay/homebrew-tap");
	assert.equal(checkout.with["ssh-key"], "${{ secrets.HOMEBREW_TAP_DEPLOY_KEY }}");
	assert.match(runs(homebrew), /gh attestation verify "\$RUNNER_TEMP\/release\/SHA256SUMS"/, "the formula's checksums come from the attested release");
	assert.match(runs(homebrew), /scripts\/render-crane\.sh "\$TAG"/);
	assert.match(runs(homebrew), /grep -qx latest <<< "\$SUFFIXES"/, "a stable release updates the formula only when it is the newest");
	assert.match(runs(homebrew), /git push origin HEAD:master/);
});

test("RP07 both images are multi-architecture with SBOM, provenance, attestation and OCI labels, and never an unconditional latest", () => {
	const publish = jobs["publish-image"];
	const pushes = publish.steps.filter(pushing);
	assert.deepEqual(pushes.map((push) => [push.with.file, push.with.tags]), [
		["deploy/Dockerfile", "${{ steps.tags.outputs.app }}"],
		["deploy/Dockerfile.bin", "${{ steps.tags.outputs.bin }}"],
	]);
	for (const push of pushes) {
		assert.equal(push.with.context, "dist", "the images are built from the verified release binaries only");
		assert.equal(push.with.platforms, "linux/amd64,linux/arm64");
		assert.equal(push.with.sbom, true);
		assert.equal(push.with.provenance, "mode=max");
		for (const label of ["source", "version", "revision", "licenses"]) assert.match(push.with.labels, new RegExp(`org\\.opencontainers\\.image\\.${label}=`));
		assert.match(push.with.labels, /licenses=AGPL-3\.0-only/);
		assert.match(push.with.labels, /version=\$\{\{ needs\.validate\.outputs\.version \}\}/);
	}
	const attestations = publish.steps.filter((step) => step.uses?.startsWith("actions/attest-build-provenance@") && step.with?.["push-to-registry"] === true);
	assert.deepEqual(attestations.map((step) => [step.with["subject-name"], step.with["subject-digest"]]), [
		["${{ env.IMAGE }}", "${{ steps.push.outputs.digest }}"],
		["${{ env.BIN_IMAGE }}", "${{ steps.push-bin.outputs.digest }}"],
	]);
	assert.match(runs(publish), /sha256sum -c SHA256SUMS/);
	assert.match(runs(publish), /stage-images\.sh dist/);
	assert.match(source, /IMAGE: ghcr\.io\/payloadbay\/crane\n/);
	assert.match(source, /BIN_IMAGE: ghcr\.io\/payloadbay\/crane-bin\n/);
	assert.doesNotMatch(source.replaceAll('grep -qx latest <<< "$SUFFIXES"', ""), /latest/, "latest is decided only by resolve-release.sh; the Homebrew and winget jobs only read it");
	assert.match(runs(publish), /for image in "\$IMAGE" "\$BIN_IMAGE".*already exists/s);
	const build = jobs.image;
	assert.deepEqual(build.steps.filter((step) => step.with?.load === true && !pushing(step)).map((step) => step.with.file), ["deploy/Dockerfile", "deploy/Dockerfile.bin"]);
	assert.ok(build.steps.some((step) => step.if === "github.event_name != 'pull_request'" && /--platform linux\/amd64,linux\/arm64/.test(step.run ?? "") && !/--push/.test(step.run)));
	assert.match(runs(build), /smoke\.mjs/);
	assert.match(runs(build), /COPY --from=crane \/crane/, "the binary-only image is checked the way it is meant to be used");
});

test("RP08 the binaries cover every platform, are checksummed, attested and never replace published assets", () => {
	const script = readFileSync("scripts/release/build-binaries.sh", "utf8");
	for (const target of ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64", "windows-arm64"]) assert.match(script, new RegExp(`\\b${target}\\b`));
	assert.match(script, /CGO_ENABLED=0 /, "the binaries are static, so one Linux build runs on glibc, musl and scratch");
	assert.match(script, /-trimpath -buildvcs=false/);
	assert.match(script, /-X main\.version=\$\{version\}/);
	assert.match(script, /sha256sum crane-\* install\.sh install\.ps1 > SHA256SUMS/);
	assert.match(script, /cp scripts\/install\.sh scripts\/install\.ps1 "\$out\/"/);
	assert.ok(statSync("scripts/release/build-binaries.sh").mode & 0o100, "the build script is executable");
	assert.match(runs(jobs.binaries), /build-binaries\.sh dist/);
	assert.match(runs(jobs.binaries), /go install github\.com\/goreleaser\/nfpm\/v2\/cmd\/nfpm@v\d+\.\d+\.\d+\n/, "nfpm is pinned to a release");
	assert.match(runs(jobs.binaries), /build-packages\.sh dist/);
	const packages = readFileSync("scripts/release/build-packages.sh", "utf8");
	assert.match(packages, /for packager in deb rpm/);
	assert.match(packages, />> SHA256SUMS/, "the packages are checksummed, attested and uploaded like the binaries");
	assert.ok(statSync("scripts/release/build-packages.sh").mode & 0o100, "the package script is executable");
	const nfpm = readFileSync("deploy/nfpm.yaml", "utf8");
	assert.match(nfpm, /dst: \/usr\/bin\/crane\n/);
	assert.match(nfpm, /license: AGPL-3\.0-only/);
	assert.match(nfpm, /version_schema: semver/, "a prerelease sorts before its release in apt and dnf");
	assert.match(runs(jobs.packages), /dpkg -i dist\/payloadbay-crane_\*_amd64\.deb/);
	assert.match(runs(jobs.packages), /fedora:\d+@sha256:[0-9a-f]{64}/);
	assert.ok(jobs.binaries.steps.some((step) => step.uses?.startsWith("actions/setup-go@") && step.with?.["go-version-file"] === "go.mod"));
	assert.deepEqual(
		jobs["smoke-binaries"].strategy.matrix.include.map((entry) => entry.target),
		["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64", "windows-arm64"],
	);
	assert.match(runs(jobs["smoke-binaries"]), /dist\/crane-linux-x64:\/crane:ro/, "the static Linux binary is also run on Alpine");
	const publish = jobs["publish-binaries"];
	assert.ok(publish.steps.some((step) => step.uses?.startsWith("actions/attest-build-provenance@") && step.with?.["subject-path"] === "dist/*"));
	assert.match(runs(publish), /sha256sum -c SHA256SUMS/);
	assert.match(runs(publish), /for script in install\.sh install\.ps1/, "the install scripts must be in dist, listed in SHA256SUMS, and so attested and uploaded with the binaries");
	for (const file of ["scripts/install.sh", "scripts/install.ps1"]) assert.ok(readFileSync(file, "utf8").length > 0, file);
	assert.match(runs(publish), /already has its binaries/);
	assert.doesNotMatch(runs(publish), /--clobber/);
	assert.ok(runs(publish).indexOf("! -name SHA256SUMS") < runs(publish).indexOf("dist/SHA256SUMS"), "the checksums are uploaded last");
});

test("RP09 package.json is private development tooling, and the version is set from the tag at build time and never committed", () => {
	assert.equal(pkg.private, true);
	assert.equal(pkg.version, undefined, "the version is stamped from the release tag and never committed");
	for (const field of ["bin", "files", "publishConfig", "dependencies"]) assert.equal(pkg[field], undefined, field);
	assert.equal(pkg.license, "AGPL-3.0-only");
	assert.match(pkg.scripts.prepare, /\|\| true$/, "prepare must not fail where the development hook is not installed");
	assert.match(runs(jobs["binaries"]), /VERSION="\$\{RELEASE_TAG#v\}" scripts\/release\/build-binaries\.sh dist/);
	assert.match(readFileSync("cmd/crane/main.go", "utf8"), /^var version = "development"$/m);
});

test("RP10 the runtime image is a pinned distroless non-root image, the binary-only image is scratch, and both hold only the release binary", () => {
	const runtime = readFileSync("deploy/Dockerfile", "utf8");
	assert.match(runtime, /^FROM gcr\.io\/distroless\/static-debian12:nonroot@sha256:[0-9a-f]{64}$/m);
	assert.match(runtime, /^USER nonroot$/m);
	assert.match(runtime, /^ENTRYPOINT \["\/usr\/local\/bin\/crane"\]$/m);
	const bin = readFileSync("deploy/Dockerfile.bin", "utf8");
	assert.match(bin, /^FROM scratch$/m);
	assert.match(bin, /^COPY --chmod=0755 image\/\$\{TARGETARCH\}\/crane \/crane$/m);
	for (const dockerfile of [runtime, bin]) {
		assert.doesNotMatch(dockerfile, /^(EXPOSE|CMD|RUN|ADD)\b/m);
		assert.doesNotMatch(dockerfile, /latest/);
		assert.equal([...dockerfile.matchAll(/^FROM /gm)].length, 1, "no build stage: the images reuse the attested release binaries");
	}
	for (const file of ["deploy/Dockerfile.dockerignore", "deploy/Dockerfile.bin.dockerignore"]) assert.deepEqual(readFileSync(file, "utf8").trim().split("\n"), ["*", "!image/"], file);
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

function renderWinget(tag, sums) {
	const directory = mkdtempSync(join(tmpdir(), "crane-winget-"));
	try {
		writeFileSync(join(directory, "SHA256SUMS"), sums);
		// Relative to the directory, so the paths also work in Git Bash on Windows.
		const result = spawnSync("bash", [join(process.cwd(), "scripts/release/render-winget.sh").replaceAll("\\", "/"), tag, "SHA256SUMS", "out"], { cwd: directory, encoding: "utf8" });
		const files = readdirSync(directory).includes("out") ? readdirSync(join(directory, "out")).sort() : [];

		return { status: result.status, stderr: result.stderr, files, text: Object.fromEntries(files.map((file) => [file, readFileSync(join(directory, "out", file), "utf8")])) };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("RP15 the winget manifests install the release binaries as crane with the checksums of SHA256SUMS", () => {
	const sums = `${"a".repeat(64)}  crane-windows-x64.exe\n${"b".repeat(64)}  crane-windows-arm64.exe\n${"c".repeat(64)}  crane-linux-x64\n`;
	const result = renderWinget("v1.2.3", sums);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.files, ["PayloadBay.Crane.installer.yaml", "PayloadBay.Crane.locale.en-US.yaml", "PayloadBay.Crane.yaml"]);
	for (const text of Object.values(result.text)) {
		assert.match(text, /^PackageIdentifier: PayloadBay\.Crane$/m);
		assert.match(text, /^PackageVersion: 1\.2\.3$/m);
	}
	const installer = result.text["PayloadBay.Crane.installer.yaml"];
	assert.match(installer, /InstallerType: portable\nCommands:\n- crane\n/);
	assert.match(installer, new RegExp(`Architecture: x64\\n  InstallerUrl: https://github\\.com/payloadbay/crane/releases/download/v1\\.2\\.3/crane-windows-x64\\.exe\\n  InstallerSha256: ${"A".repeat(64)}\\n`));
	assert.match(installer, new RegExp(`Architecture: arm64\\n  InstallerUrl: https://github\\.com/payloadbay/crane/releases/download/v1\\.2\\.3/crane-windows-arm64\\.exe\\n  InstallerSha256: ${"B".repeat(64)}\\n`));

	const incomplete = renderWinget("v1.2.3", `${"a".repeat(64)}  crane-windows-x64.exe\n`);
	assert.equal(incomplete.status, 1);
	assert.match(incomplete.stderr, /no checksum for crane-windows-arm64\.exe/);
	assert.deepEqual(incomplete.files, []);
	assert.equal(renderWinget("1.2.3", sums).status, 1);
});

test("RP16 winget gets only the newest stable release, rendered from the attested checksums and installed before it is proposed", () => {
	const publish = jobs["publish-winget"];
	assert.match(runs(publish), /grep -qx latest <<< "\$SUFFIXES"/);
	for (const step of publish.steps.slice(1)) assert.equal(step.if, "steps.eligible.outputs.submit == 'true'");
	assert.ok(runs(publish).indexOf("gh attestation verify") < runs(publish).indexOf("render-winget.sh"));
	assert.match(runs(publish), /submit-winget\.sh "\$TAG"/);
	for (const name of ["winget", "winget-install"]) assert.match(runs(jobs[name]), /render-winget\.sh[\s\S]*install-winget\.sh winget "\$\{RELEASE_TAG#v\}"/, name);
	assert.doesNotMatch(runs(jobs["winget-install"]), /127\.0\.0\.1/, "after publishing, the real release assets are installed");
	const install = readFileSync("scripts/release/install-winget.sh", "utf8");
	assert.match(install, /winget validate --manifest "\$manifests"/);
	assert.match(install, /winget install --manifest "\$manifests"/);
	for (const file of ["render-winget", "install-winget", "submit-winget"]) assert.ok(statSync(`scripts/release/${file}.sh`).mode & 0o100, file);
	for (const tag of ["v1.2.3-alpha.1", "1.2.3", "v1.2"]) {
		const refused = spawnSync("bash", ["scripts/release/submit-winget.sh", tag, "unused"], { encoding: "utf8" });
		assert.equal(refused.status, 1);
		assert.match(refused.stderr, /only stable releases/);
	}
});

test("RP17 one required check covers every build and smoke test of a pull request", () => {
	const gate = jobs.gate;
	assert.equal(gate.name, "Release validation", "the organization baseline requires this exact name");
	assert.equal(gate.if, "always() && github.event_name != 'release'", "it must also report when a test failed");
	assert.deepEqual(gate.permissions, {});
	const tests = Object.keys(jobs).filter((name) => name !== "gate" && jobs[name].if !== "github.event_name == 'release'");
	assert.deepEqual([...gate.needs].sort(), tests.sort());
	assert.equal(gate.steps[0].env.RESULTS, "${{ join(needs.*.result, ' ') }}");
	const run = (results) => spawnSync("bash", ["-c", gate.steps[0].run], { env: { ...process.env, RESULTS: results } }).status;
	assert.equal(run("success success success"), 0);
	for (const result of ["failure", "cancelled", "skipped"]) assert.notEqual(run(`success ${result} success`), 0, result);
});

test("RP18 the Linux packages are named and checksummed the way GitHub publishes them", () => {
	const directory = mkdtempSync(join(tmpdir(), "crane-packages-"));
	// A stand-in for nfpm that writes the same file names. The relative paths also work in Git Bash on Windows.
	const script = String.raw`
		set -euo pipefail
		mkdir dist
		touch dist/crane-linux-x64 dist/crane-linux-arm64 dist/SHA256SUMS
		nfpm() {
			local version
			version=$(echo "$VERSION" | tr '-' '~')
			case "$5" in
				deb) echo "$NFPM_ARCH" > "dist/payloadbay-crane_"$version"_$NFPM_ARCH.deb" ;;
				rpm) echo "$NFPM_ARCH" > "dist/payloadbay-crane-$version-1.$NFPM_ARCH.rpm" ;;
			esac
		}
		export -f nfpm
		bash build-packages.sh dist
		cd dist
		sha256sum -c SHA256SUMS > /dev/null
		ls payloadbay-crane*`;
	const build = (version) => {
		const result = spawnSync("bash", ["-c", script], { cwd: directory, encoding: "utf8", env: { ...process.env, VERSION: version } });
		assert.equal(result.status, 0, result.stderr);
		rmSync(join(directory, "dist"), { recursive: true });

		return result.stdout.trim().split("\n").sort();
	};

	try {
		writeFileSync(join(directory, "build-packages.sh"), readFileSync("scripts/release/build-packages.sh", "utf8"));
		for (const [version, name] of [["0.1.0-alpha.1", "0.1.0.alpha.1"], ["1.2.3", "1.2.3"]])
			assert.deepEqual(build(version), [`payloadbay-crane-${name}-1.amd64.rpm`, `payloadbay-crane-${name}-1.arm64.rpm`, `payloadbay-crane_${name}_amd64.deb`, `payloadbay-crane_${name}_arm64.deb`]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
