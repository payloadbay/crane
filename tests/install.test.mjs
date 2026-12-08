import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests for scripts/install.sh and scripts/install.ps1 against a real local HTTP "release server". The scripts only
// accept the PAYLOADBAY_INSTALL_BASE_URL and PAYLOADBAY_INSTALL_API_URL test overrides for http://127.0.0.1:<port>.
// Platform detection is exercised with stub `uname`, `ldd` and `gh` commands placed first on PATH.
const script = "scripts/install.sh";
const tag = "v0.1.0-alpha.1";
const sha = (body) => createHash("sha256").update(body).digest("hex");
const fakeBinary = (version = "0.1.0-alpha.1") => `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\necho fake crane\n`;
const sumsFor = (files) => Object.entries(files).map(([name, body]) => `${sha(body)}  ${name}\n`).join("");
const scratch = () => mkdtempSync(join(tmpdir(), "pb-install-test-"));

/** Serve `routes` (path -> body) and record every requested path. */
async function releaseServer(routes) {
	const requests = [];
	const server = createServer((request, response) => {
		requests.push(request.url);
		const body = routes[request.url];
		if (body === undefined) {
			response.writeHead(404).end("not found");
			return;
		}
		response.writeHead(200).end(body);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	return { base, requests, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

/** A release at `tag` with the given binary files and a matching SHA256SUMS (override with `sums`). */
const release = (files, sums = sumsFor(files)) => ({
	...Object.fromEntries(Object.entries(files).map(([name, body]) => [`/${tag}/${name}`, body])),
	[`/${tag}/SHA256SUMS`]: sums,
});

function stubs(dir, { uname = { s: "Linux", m: "x86_64" }, ldd, gh } = {}) {
	mkdirSync(dir, { recursive: true });
	const write = (name, content) => {
		writeFileSync(join(dir, name), `#!/bin/sh\n${content}\n`);
		chmodSync(join(dir, name), 0o755);
	};
	write("uname", `case "$1" in -s) echo '${uname.s}';; -m) echo '${uname.m}';; *) echo '${uname.s}';; esac`);
	write("ldd", ldd ?? "echo 'ldd (GNU libc) 2.36'");
	if (gh) write("gh", `echo "$@" >> "${gh.log}"\nexit ${gh.status}`);
	return dir;
}

/** Run a command asynchronously (the fake server lives in this process, so a synchronous spawn would deadlock). */
function run(command, args, env) {
	return new Promise((resolve) => {
		const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

/** Run install.sh with a fresh install dir and TMPDIR; returns the result plus the directories. */
async function install(args, { routes = {}, platform, extraEnv = {}, useBase = true, prepare } = {}) {
	const root = scratch();
	const dir = join(root, "bin");
	const tmp = join(root, "tmp");
	mkdirSync(dir);
	mkdirSync(tmp);
	const stubDir = stubs(join(root, "stubs"), platform);
	const server = await releaseServer(routes);
	prepare?.({ dir, root });
	const env = { PATH: `${stubDir}:${process.env.PATH}`, TMPDIR: tmp, HOME: root, ...(useBase ? { PAYLOADBAY_INSTALL_BASE_URL: server.base, PAYLOADBAY_INSTALL_API_URL: `${server.base}/latest.json` } : {}), ...extraEnv };
	const result = await run("sh", [script, "--dir", dir, ...args], env);
	await server.close();
	return { ...result, dir, tmp, root, requests: server.requests, installed: join(dir, "crane"), cleanup: () => { chmodSync(dir, 0o755); rmSync(root, { recursive: true, force: true }); } };
}

const noLeftovers = (result) => {
	assert.deepEqual(readdirSync(result.tmp), [], "the temporary download directory is removed");
	assert.deepEqual(readdirSync(result.dir).filter((name) => name !== "crane"), [], "no staging file is left in the install directory");
};

test("IN01 the script passes sh -n and, when shellcheck is installed, shellcheck", () => {
	assert.equal(spawnSync("sh", ["-n", script]).status, 0);
	assert.equal(spawnSync("dash", ["-n", script]).status ?? 0, 0);
	assert.ok(statSync(script).mode & 0o100, "the script is executable");
	assert.match(readFileSync(script, "utf8"), /^#!\/bin\/sh\n/);
	assert.match(readFileSync(script, "utf8"), /\nset -eu\n/);
	const shellcheck = spawnSync("shellcheck", ["--shell=sh", script], { encoding: "utf8" });
	if (shellcheck.error) return; // shellcheck is optional and not a dependency
	assert.equal(shellcheck.status, 0, shellcheck.stdout);
});

test("IN02 a verified binary is installed atomically with mode 0755 and its --version is printed", async () => {
	const asset = "crane-linux-x64";
	const r = await install(["--version", tag], { routes: release({ [asset]: fakeBinary(), "crane-linux-x64-musl": "other" }), prepare: ({ dir }) => writeFileSync(join(dir, "crane"), "old") });
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.equal(readFileSync(r.installed, "utf8"), fakeBinary());
		assert.equal(statSync(r.installed).mode & 0o777, 0o755);
		assert.match(r.stdout, /Checksum verified/);
		assert.match(r.stdout, /crane 0\.1\.0-alpha\.1/);
		assert.deepEqual(r.requests, [`/${tag}/SHA256SUMS`, `/${tag}/${asset}`]);
		assert.match(r.stderr, /PAYLOADBAY_INSTALL_BASE_URL is set/, "the test override is announced");
		noLeftovers(r);
	} finally {
		r.cleanup();
	}
});

test("IN03 a checksum mismatch aborts, installs nothing, keeps an existing binary and deletes the download", async () => {
	const asset = "crane-linux-x64";
	const r = await install(["--version", tag], { routes: release({ [asset]: fakeBinary() }, `${sha("something else")}  ${asset}\n`), prepare: ({ dir }) => writeFileSync(join(dir, "crane"), "old") });
	try {
		assert.equal(r.status, 1);
		assert.match(r.stderr, /checksum mismatch/);
		assert.equal(readFileSync(r.installed, "utf8"), "old");
		noLeftovers(r);
	} finally {
		r.cleanup();
	}
});

test("IN04 a missing checksum entry and a missing asset both abort without installing", async () => {
	const asset = "crane-linux-x64";
	const noEntry = await install(["--version", tag], { routes: release({ [asset]: fakeBinary() }, `${sha("x")}  crane-linux-x64-musl\n${sha("y")}  other-file\n`) });
	const noAsset = await install(["--version", tag], { routes: { [`/${tag}/SHA256SUMS`]: sumsFor({ [asset]: fakeBinary() }) } });
	try {
		assert.equal(noEntry.status, 1);
		assert.match(noEntry.stderr, /no entry for crane-linux-x64/);
		assert.equal(existsSync(noEntry.installed), false);
		noLeftovers(noEntry);
		assert.equal(noAsset.status, 1);
		assert.match(noAsset.stderr, /could not download/);
		assert.equal(existsSync(noAsset.installed), false);
		noLeftovers(noAsset);
	} finally {
		noEntry.cleanup();
		noAsset.cleanup();
	}
});

test("IN05 a bad or missing version and a bad repo are refused before any request", async () => {
	const cases = [
		[[], /a version is required/],
		[["--version", "0.1.0"], /must look like v1\.2\.3/],
		[["--version", "v1.2"], /must look like/],
		[["--version", "v1.2.3-Alpha.1"], /must look like/],
		[["--version", "v1.2.3\nv9.9.9"], /must look like/],
		[["--version", "v1.2.3/../x"], /must look like/],
		[["--version", tag, "--repo", "payloadbay"], /--repo must look like/],
		[["--version", tag, "--repo", "a/b/c"], /--repo must look like/],
		[["--version", tag, "--repo", "../.."], /--repo must look like/],
		[["--version", tag, "--repo", "owner/na me"], /--repo must look like/],
		[["--version", tag, "--repo", "owner/name\nevil/x"], /--repo must look like/],
		[["--version", tag, "--bogus"], /unknown argument/],
	];
	for (const [args, pattern] of cases) {
		const r = await install(args);
		try {
			assert.equal(r.status, 1, JSON.stringify(args));
			assert.match(r.stderr, pattern, JSON.stringify(args));
			assert.deepEqual(r.requests, []);
		} finally {
			r.cleanup();
		}
	}
});

test("IN06 unsupported systems are refused, and Windows points at the release asset", async () => {
	const freebsd = await install(["--version", tag], { platform: { uname: { s: "FreeBSD", m: "amd64" } } });
	const riscv = await install(["--version", tag], { platform: { uname: { s: "Linux", m: "riscv64" } } });
	const windows = await install(["--version", tag], { platform: { uname: { s: "MINGW64_NT-10.0", m: "x86_64" } } });
	try {
		assert.match(freebsd.stderr, /unsupported operating system: FreeBSD/);
		assert.match(riscv.stderr, /unsupported CPU architecture: riscv64/);
		assert.match(windows.stderr, /Windows is not supported by this script.*crane-windows-x64\.exe.*releases/);
		for (const r of [freebsd, riscv, windows]) {
			assert.equal(r.status, 1);
			assert.deepEqual(r.requests, []);
		}
	} finally {
		for (const r of [freebsd, riscv, windows]) r.cleanup();
	}
});

test("IN07 the asset follows the detected OS, CPU and libc (musl via a stubbed ldd, arm64, macOS)", async () => {
	const hostIsMusl = existsSync("/lib") && readdirSync("/lib").some((name) => name.startsWith("ld-musl-"));
	const cases = [
		[{ uname: { s: "Linux", m: "x86_64" }, ldd: "echo 'musl libc (x86_64)' >&2; exit 1" }, "crane-linux-x64-musl"],
		[{ uname: { s: "Linux", m: "aarch64" }, ldd: "echo 'musl libc (aarch64)' >&2; exit 1" }, "crane-linux-arm64-musl"],
		[{ uname: { s: "Linux", m: "aarch64" } }, hostIsMusl ? "crane-linux-arm64-musl" : "crane-linux-arm64"],
		[{ uname: { s: "Darwin", m: "arm64" } }, "crane-darwin-arm64"],
		[{ uname: { s: "Darwin", m: "x86_64" } }, "crane-darwin-x64"],
	];
	for (const [platform, asset] of cases) {
		// Serve every platform's file so that a wrong pick is caught by the requested path, not by a 404.
		const files = Object.fromEntries(["linux-x64", "linux-x64-musl", "linux-arm64", "linux-arm64-musl", "darwin-arm64", "darwin-x64"].map((name) => [`crane-${name}`, fakeBinary()]));
		const r = await install(["--version", tag], { platform, routes: release(files) });
		try {
			assert.equal(r.status, 0, r.stderr);
			assert.deepEqual(r.requests, [`/${tag}/SHA256SUMS`, `/${tag}/${asset}`], asset);
		} finally {
			r.cleanup();
		}
	}
});

test("IN08 --dry-run prints the plan and downloads and installs nothing", async () => {
	const r = await install(["--version", tag, "--dry-run", "--verify-attestation"], { routes: release({ "crane-linux-x64": fakeBinary() }) });
	try {
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /Dry run/);
		assert.match(r.stdout, new RegExp(`/${tag}/crane-linux-x64`));
		assert.match(r.stdout, /SHA256SUMS/);
		assert.match(r.stdout, /gh attestation verify would run/);
		assert.deepEqual(r.requests, []);
		assert.deepEqual(readdirSync(r.dir), []);
		assert.deepEqual(readdirSync(r.tmp), []);
	} finally {
		r.cleanup();
	}
});

test("IN09 a missing or non-writable install directory fails clearly before downloading", async (t) => {
	const missing = await install(["--version", tag, "--dir", "/nonexistent-payloadbay-dir"], { routes: release({ "crane-linux-x64": fakeBinary() }) });
	try {
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /does not exist/);
		assert.deepEqual(missing.requests, []);
	} finally {
		missing.cleanup();
	}
	if (process.getuid?.() === 0) return t.diagnostic("running as root: directory permissions cannot be tested");
	const readonly = await install(["--version", tag], { routes: release({ "crane-linux-x64": fakeBinary() }), prepare: ({ dir }) => chmodSync(dir, 0o555) });
	try {
		assert.equal(readonly.status, 1);
		assert.match(readonly.stderr, /is not writable.*never uses sudo/);
		assert.deepEqual(readonly.requests, []);
		assert.deepEqual(readdirSync(readonly.tmp), []);
	} finally {
		readonly.cleanup();
	}
});

test("IN10 --version latest resolves the newest stable tag and refuses a prerelease answer", async () => {
	const asset = "crane-linux-x64";
	const stable = await install(["--version", "latest"], { routes: { "/latest.json": JSON.stringify({ tag_name: "v1.2.3" }, null, 2), "/v1.2.3/SHA256SUMS": sumsFor({ [asset]: fakeBinary("1.2.3") }), [`/v1.2.3/${asset}`]: fakeBinary("1.2.3") } });
	const pre = await install(["--version", "latest"], { routes: { "/latest.json": JSON.stringify({ tag_name: "v1.2.3-alpha.1" }) } });
	try {
		assert.equal(stable.status, 0, stable.stderr);
		assert.match(stable.stdout, /Installing crane v1\.2\.3/);
		assert.equal(pre.status, 1);
		assert.match(pre.stderr, /not a stable version tag/);
		assert.equal(existsSync(pre.installed), false);
	} finally {
		stable.cleanup();
		pre.cleanup();
	}
});

test("IN11 the test-only URL overrides accept only http://127.0.0.1:<port> and nothing else", async () => {
	for (const value of ["http://example.com", "https://127.0.0.1:1", "http://127.0.0.1", "http://127.0.0.1:80@evil.example/", "http://127.0.0.1:80.evil.example", "http://localhost:80", "http://127.0.0.1:80/a?b", "http://127.0.0.1:80\nhttp://x"]) {
		for (const name of ["PAYLOADBAY_INSTALL_BASE_URL", "PAYLOADBAY_INSTALL_API_URL"]) {
			const r = await install(["--version", tag], { useBase: false, extraEnv: { [name]: value } });
			try {
				assert.equal(r.status, 1, `${name}=${value}`);
				assert.match(r.stderr, /test-only override and must be http:\/\/127\.0\.0\.1/, `${name}=${value}`);
			} finally {
				r.cleanup();
			}
		}
	}
	assert.match(readFileSync(script, "utf8"), /test-only/i);
});

test("IN12 --verify-attestation runs gh attestation verify before installing and aborts when it fails", async () => {
	const asset = "crane-linux-x64";
	const routes = release({ [asset]: fakeBinary() });
	const root = scratch();
	const log = join(root, "gh.log");
	const ok = await install(["--version", tag, "--verify-attestation"], { routes, platform: { gh: { log, status: 0 } } });
	const failLog = join(root, "gh-fail.log");
	const bad = await install(["--version", tag, "--verify-attestation"], { routes, platform: { gh: { log: failLog, status: 1 } } });
	try {
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(readFileSync(log, "utf8"), /^attestation verify .*crane-linux-x64 --repo payloadbay\/runner$/m);
		assert.equal(bad.status, 1);
		assert.match(bad.stderr, /attestation verification failed/);
		assert.equal(existsSync(bad.installed), false);
		noLeftovers(bad);
	} finally {
		ok.cleanup();
		bad.cleanup();
		rmSync(root, { recursive: true, force: true });
	}
});

test("IN13 a binary whose --version fails is reported, and --help works without a version", async () => {
	const asset = "crane-linux-x64";
	const broken = await install(["--version", tag], { routes: release({ [asset]: "#!/bin/sh\nexit 3\n" }) });
	const help = await install(["--help"]);
	try {
		assert.equal(broken.status, 1);
		assert.match(broken.stderr, /'--version' failed/);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /Usage: install\.sh --version/);
	} finally {
		broken.cleanup();
		help.cleanup();
	}
});

// ---- install.ps1: run only where PowerShell is installed (the GitHub-hosted runners have pwsh) ----
const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" });
const havePwsh = !pwsh.error && pwsh.status === 0;
const ps1Asset = "crane-windows-x64.exe";

async function installPs(args, routes = {}) {
	const root = scratch();
	const dir = join(root, "bin");
	const server = await releaseServer(routes);
	const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, PAYLOADBAY_INSTALL_BASE_URL: server.base, PAYLOADBAY_INSTALL_API_URL: `${server.base}/latest.json` };
	const result = await run("pwsh", ["-NoProfile", "-NonInteractive", "-File", "scripts/install.ps1", "-Dir", dir, ...args], env);
	await server.close();
	return { ...result, dir, root, requests: server.requests, installed: join(dir, "crane.exe"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("IN14 --name installs under another file name next to an existing crane, and refuses a path or an empty name", async () => {
	const asset = "crane-linux-x64";
	const named = await install(["--version", tag, "--name", "payloadbay-crane"], { routes: release({ [asset]: fakeBinary() }), prepare: ({ dir }) => writeFileSync(join(dir, "crane"), "another crane") });
	const refused = await Promise.all(["../crane", "a/b", "", ".hidden", "-x"].map((name) => install(["--version", tag, "--name=" + name], { routes: release({ [asset]: fakeBinary() }) })));
	try {
		assert.equal(named.status, 0, named.stderr);
		assert.equal(readFileSync(join(named.dir, "payloadbay-crane"), "utf8"), fakeBinary());
		assert.equal(readFileSync(join(named.dir, "crane"), "utf8"), "another crane", "the other crane is left alone");
		assert.match(named.stdout, /payloadbay-crane 0\.1\.0-alpha\.1/);
		assert.deepEqual(readdirSync(named.dir).sort(), ["crane", "payloadbay-crane"]);
		for (const result of refused) {
			assert.equal(result.status, 1);
			assert.match(result.stderr, /--name must be a plain file name/);
			assert.deepEqual(result.requests, []);
		}
	} finally {
		named.cleanup();
		for (const result of refused) result.cleanup();
	}
});

test("IN20 install.ps1 is present and, without pwsh, only checked for the parts a text check can see", { skip: havePwsh }, () => {
	const source = readFileSync("scripts/install.ps1", "utf8");
	assert.match(source, /Set-StrictMode/);
	assert.match(source, /\$ErrorActionPreference = 'Stop'/);
	assert.ok(source.includes("^v[0-9]+\\.[0-9]+\\.[0-9]+(-[a-z]+\\.[0-9]+)?$"));
	assert.ok(source.includes("^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$"));
	assert.ok(source.includes("$target = Join-Path $Dir ($Name + '.exe')"));
});

test("IN21 install.ps1 installs a verified binary and prints its version", { skip: !havePwsh && "pwsh is not installed" }, async () => {
	const r = await installPs(["-Version", tag], release({ [ps1Asset]: fakeBinary() }));
	try {
		assert.equal(r.status, 0, r.stderr + r.stdout);
		assert.equal(readFileSync(r.installed, "utf8"), fakeBinary());
		assert.match(r.stdout, /Checksum verified/);
		assert.match(r.stdout, /crane 0\.1\.0-alpha\.1/);
		assert.match(r.stdout, /not on PATH/);
		assert.deepEqual(r.requests, [`/${tag}/SHA256SUMS`, `/${tag}/${ps1Asset}`]);
		assert.deepEqual(readdirSync(r.dir), ["crane.exe"]);
	} finally {
		r.cleanup();
	}
});

test("IN22 install.ps1 aborts on a mismatch, a missing entry and a missing asset without installing", { skip: !havePwsh && "pwsh is not installed" }, async () => {
	const mismatch = await installPs(["-Version", tag], release({ [ps1Asset]: fakeBinary() }, `${sha("nope")}  ${ps1Asset}\n`));
	const noEntry = await installPs(["-Version", tag], release({ [ps1Asset]: fakeBinary() }, `${sha("x")}  other.exe\n`));
	const noAsset = await installPs(["-Version", tag], { [`/${tag}/SHA256SUMS`]: sumsFor({ [ps1Asset]: "x" }) });
	try {
		assert.equal(mismatch.status, 1);
		assert.match(mismatch.stderr, /checksum mismatch/);
		assert.equal(noEntry.status, 1);
		assert.match(noEntry.stderr, /no entry for/);
		assert.equal(noAsset.status, 1);
		assert.match(noAsset.stderr, /could not download/);
		for (const r of [mismatch, noEntry, noAsset]) assert.equal(existsSync(r.installed), false);
	} finally {
		for (const r of [mismatch, noEntry, noAsset]) r.cleanup();
	}
});

test("IN23 install.ps1 refuses a bad or missing version and a bad repo, and -DryRun does nothing", { skip: !havePwsh && "pwsh is not installed" }, async () => {
	for (const [args, pattern] of [
		[[], /a version is required/],
		[["-Version", "1.0.0"], /must look like v1\.2\.3/],
		[["-Version", tag, "-Repo", "a/b/c"], /-Repo must look like/],
		[["-Version", tag, "-Repo", "../.."], /-Repo must look like/],
		[["-Version", tag, "-Name", "..\\crane"], /-Name must be a plain file name/],
	]) {
		const r = await installPs(args);
		try {
			assert.equal(r.status, 1, JSON.stringify(args));
			assert.match(r.stderr, pattern);
			assert.deepEqual(r.requests, []);
		} finally {
			r.cleanup();
		}
	}
	const dry = await installPs(["-Version", tag, "-DryRun"], release({ [ps1Asset]: fakeBinary() }));
	try {
		assert.equal(dry.status, 0, dry.stderr);
		assert.match(dry.stdout, /Dry run/);
		assert.deepEqual(dry.requests, []);
		assert.equal(existsSync(dry.dir), false);
	} finally {
		dry.cleanup();
	}
});

test("IN24 install.ps1 -Name installs under another file name", { skip: !havePwsh && "pwsh is not installed" }, async () => {
	const r = await installPs(["-Version", tag, "-Name", "payloadbay-crane"], release({ [ps1Asset]: fakeBinary() }));
	try {
		assert.equal(r.status, 0, r.stderr + r.stdout);
		assert.match(r.stdout, /payloadbay-crane 0\.1\.0-alpha\.1/);
		assert.deepEqual(readdirSync(r.dir), ["payloadbay-crane.exe"]);
	} finally {
		r.cleanup();
	}
});
