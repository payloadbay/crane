// Smoke test for a built Crane (binary, npm tarball install or container image) against the local Core stand-in.
//
// Usage: node scripts/release/smoke.mjs [--version <expected>] -- <command> [arguments...]
//
// The command is started with the Crane environment pointing at the local Core stand-in and receiver. The test passes
// when the command prints the expected version, delivers one request to the receiver, reports its result to the
// stand-in and, where the platform has graceful signals, exits 0 after SIGTERM. Nothing leaves the loopback interface.
import { spawn } from "node:child_process";
import { core, receiver, token, until } from "../../tests/support.mjs";

const args = process.argv.slice(2);
const separator = args.indexOf("--");
const options = separator < 0 ? [] : args.slice(0, separator);
const command = separator < 0 ? [] : args.slice(separator + 1);
const expected = options[options.indexOf("--version") + 1];
if (!command.length || (options.includes("--version") && !expected)) {
	console.error("Usage: smoke.mjs [--version <expected>] -- <command> [arguments...]");
	process.exit(2);
}

const run = (extra, environment = {}) => {
	const child = spawn(command[0], [...command.slice(1), ...extra], { env: { ...process.env, ...environment }, stdio: ["ignore", "pipe", "pipe"] });
	const result = { child, output: "" };
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (result.output += chunk));
	result.done = new Promise((resolve) => {
		child.on("error", (error) => {
			result.output += String(error);
			resolve(127);
		});
		child.on("close", resolve);
	});

	return result;
};

if (expected) {
	const probe = await run(["--version"]);
	const code = await probe.done;
	// `docker run` may print pull progress first, so only the last line is the version.
	const printed = probe.output.trim().split("\n").at(-1).trim();
	if (code !== 0 || printed !== expected) {
		console.error(`smoke: --version printed ${JSON.stringify(printed)}, expected ${JSON.stringify(expected)}`);
		process.exit(1);
	}
	console.log(`smoke: --version ${expected}`);
}

const help = await run(["--help"]);
if ((await help.done) !== 0 || !/PAYLOADBAY_CRANE_TOKEN/.test(help.output)) {
	console.error("smoke: --help failed");
	process.exit(1);
}

const server = await core();
const local = await receiver();
let failed = false;
try {
	const delivery = server.enqueue({ method: "PUT", headers: { "content-type": "application/octet-stream" }, bodyBase64: Buffer.from([0, 255, 1, 2]).toString("base64") });
	const crane = await run([], {
		PAYLOADBAY_URL: `http://127.0.0.1:${server.port()}`,
		PAYLOADBAY_CRANE_TARGET: `http://127.0.0.1:${local.port()}/webhook`,
		PAYLOADBAY_CRANE_TOKEN: token,
		PAYLOADBAY_CRANE_POLL_INTERVAL_MS: "250",
		PAYLOADBAY_CRANE_GRACE_MS: "2000",
	});
	await Promise.race([until(() => server.state.acks.length > 0, 30000), crane.done.then((code) => Promise.reject(new Error(`the Crane exited early with code ${code}: ${crane.output}`)))]);
	const [ack] = server.state.acks;
	const [call] = local.calls;
	if (ack.id !== delivery.id || ack.result.status !== 200) throw new Error("the delivery was not acknowledged with the receiver status");
	if (!call || call.method !== "PUT" || call.url !== "/webhook" || !call.body.equals(Buffer.from([0, 255, 1, 2]))) throw new Error("the receiver did not get the original request bytes");
	console.log("smoke: delivered and acknowledged");
	if (crane.output.includes(token) || crane.output.includes(String(local.port()))) throw new Error("the Crane printed the token or the target");
	crane.child.kill("SIGTERM");
	const code = await Promise.race([crane.done, new Promise((resolve) => setTimeout(resolve, 15000, "timeout"))]);
	if (process.platform === "win32") console.log("smoke: stopped (graceful signals are not available on Windows)");
	else if (code !== 0) throw new Error(`the Crane did not exit 0 after SIGTERM (got ${code})`);
	else console.log("smoke: exited 0 after SIGTERM");
	crane.child.kill("SIGKILL");
} catch (error) {
	console.error("smoke: " + error.message);
	failed = true;
} finally {
	await Promise.all([server.close().catch(() => {}), local.close()]);
}
process.exit(failed ? 1 : 0);
