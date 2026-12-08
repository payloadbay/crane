import test from "node:test";
import assert from "node:assert/strict";
import { configuration, runOnce } from "../src/agent.mjs";
import { runLoop } from "../src/loop.mjs";
import { core, receiver, settings, token, until, wait } from "./support.mjs";

/** A Core stand-in and a local application; deliveries name the application's URL as a target in Payload Bay would. */
async function withCore(body, { handler, extra } = {}) {
	const server = await core();
	const local = await receiver(handler);
	const url = (path) => "http://127.0.0.1:" + local.port() + path;
	try {
		await body({ server, local, url, config: settings(server.port(), local.port(), extra) });
	} finally {
		await Promise.all([server.close().catch(() => {}), local.close()]);
	}
}

test("LU01 PAYLOADBAY_RUNNER_TARGET is optional, PAYLOADBAY_RUNNER_ALLOW takes origins, and concurrency is bounded", () => {
	const env = { PAYLOADBAY_URL: "https://payloadbay.example", PAYLOADBAY_RUNNER_TOKEN: token };
	assert.equal(configuration(env).target, undefined);
	assert.equal(configuration(env).allow, undefined);
	assert.equal(configuration(env).concurrency, 4);
	assert.deepEqual(configuration({ ...env, PAYLOADBAY_RUNNER_ALLOW: " http://app:3000 , https://localhost:8443/ ,," }).allow, ["http://app:3000", "https://localhost:8443"]);
	assert.equal(configuration({ ...env, PAYLOADBAY_RUNNER_ALLOW: " " }).allow, undefined);
	for (const allow of ["ftp://app", "http://app:3000/hooks", "http://app?x=1", "not a url", ",", Array.from({ length: 65 }, (_, index) => "http://app" + index).join(",")]) assert.throws(() => configuration({ ...env, PAYLOADBAY_RUNNER_ALLOW: allow }), /allow_origin_invalid/, allow);
	assert.throws(() => configuration({ ...env, PAYLOADBAY_RUNNER_ALLOW: "http://user:secret@app" }), /url_credentials_or_fragment_not_allowed/);
	assert.throws(() => configuration({ ...env, PAYLOADBAY_RUNNER_TARGET: "not a url" }), /target_http_required/);
	assert.equal(configuration({ ...env, PAYLOADBAY_RUNNER_CONCURRENCY: "16" }).concurrency, 16);
});

test("LU02 a delivery goes to the local URL of its target and reports only the status; the Runner's own target keeps the body", async () => {
	await withCore(
		async ({ server, local, url, config }) => {
			server.enqueue({ url: url("/payment/stripe") });
			assert.equal((await runOnce(config)).state, "reported");
			assert.equal(local.calls[0].url, "/payment/stripe");
			assert.deepEqual(server.state.acks[0].result, { status: 201, bodyBase64: "", contentType: "" }, "a URL from Payload Bay never gets the response body back");

			server.enqueue();
			assert.equal((await runOnce(config)).state, "reported");
			assert.equal(local.calls[1].url, "/webhook");
			assert.deepEqual(server.state.acks[1].result, { status: 201, bodyBase64: Buffer.from("private answer").toString("base64"), contentType: "text/plain" });
		},
		{ handler: (_request, response) => response.writeHead(201, { "content-type": "text/plain" }).end("private answer") },
	);
});

test("LU03 a local URL outside PAYLOADBAY_RUNNER_ALLOW is refused and never called", async () => {
	const server = await core();
	const local = await receiver();
	try {
		const config = settings(server.port(), local.port(), { PAYLOADBAY_RUNNER_ALLOW: "http://127.0.0.1:" + local.port() });
		server.enqueue({ url: "http://127.0.0.1:" + local.port() + "/allowed" });
		assert.equal((await runOnce(config)).state, "reported");
		server.enqueue({ url: "http://localhost:" + local.port() + "/other-origin" });
		await assert.rejects(runOnce(config), /target_not_allowed/);
		assert.deepEqual(
			local.calls.map((call) => call.url),
			["/allowed"],
		);
		assert.deepEqual(server.state.acks[1].result, { networkError: "local_delivery_failed" });
	} finally {
		await Promise.all([server.close(), local.close()]);
	}
});

test("LU04 cloud metadata addresses are refused, by literal address and by what a name resolves to", async () => {
	await withCore(async ({ server, local, url, config }) => {
		for (const address of ["169.254.169.254", "[fe80::1]", "[fd00:ec2::254]"]) {
			server.enqueue({ url: "http://" + address + "/latest/meta-data" });
			await assert.rejects(runOnce(config), /target_blocked/, address);
		}
		for (const address of ["169.254.169.254", "::ffff:169.254.169.254", "fe80::1", "FD00:EC2::254"]) {
			server.enqueue({ url: url("/looks-local") });
			await assert.rejects(runOnce(config, undefined, { resolve: async () => [{ address }] }), /target_blocked/, address);
		}
		// A name that does not resolve is not blocked here; the delivery itself fails like any unreachable receiver.
		server.enqueue({ url: url("/unresolved") });
		assert.equal((await runOnce(config, undefined, { resolve: async () => Promise.reject(Error("ENOTFOUND")) })).state, "reported");
		assert.equal(local.calls.length, 1);
		assert.ok(server.state.acks.slice(0, 7).every((ack) => ack.result.networkError === "local_delivery_failed"));
	});
});

test("LU05 a delivery without a local URL needs the Runner's own target, and a malformed URL is refused", async () => {
	const server = await core();
	const local = await receiver();
	try {
		const config = configuration({ PAYLOADBAY_URL: "http://127.0.0.1:" + server.port(), PAYLOADBAY_RUNNER_TOKEN: token });
		server.enqueue();
		await assert.rejects(runOnce(config), /no_local_target/);
		for (const url of ["file:///etc/passwd", "http://user:secret@127.0.0.1:" + local.port() + "/", "http://127.0.0.1/#fragment", 42, "x".repeat(2049)]) {
			server.enqueue({ url });
			await assert.rejects(runOnce(config));
		}
		assert.equal(local.calls.length, 0);
		assert.equal(server.state.acks.length, 6);
		assert.ok(server.state.acks.every((ack) => ack.result.networkError === "local_delivery_failed"));
	} finally {
		await Promise.all([server.close(), local.close()]);
	}
});

test("LU06 concurrent loops: a slow receiver holds up one loop while another delivers to the next target", async () => {
	await withCore(
		async ({ server, local, url, config }) => {
			server.enqueue({ url: url("/slow") });
			server.enqueue({ url: url("/fast") });
			const stop = new AbortController();
			const loop = runLoop({ ...config, concurrency: 2 }, stop.signal);
			await until(() => local.calls.some((call) => call.url === "/fast") && server.state.acks.length >= 1);
			assert.equal(server.state.acks.length, 1, "the fast target is reported while the slow one is still running");
			await until(() => server.state.acks.length === 2);
			stop.abort();
			await loop;
			assert.ok(server.state.acks.every((ack) => ack.result.status === 200));
		},
		{ handler: async (request, response) => (request.url === "/slow" && (await wait(1500)), response.writeHead(200).end("ok")) },
	);
});

test("LU07 a redirect from a local URL is reported as its status and never followed", async () => {
	await withCore(
		async ({ server, local, url, config }) => {
			server.enqueue({ url: url("/moved") });
			assert.equal((await runOnce(config)).status, 302);
			assert.equal(local.calls.length, 1);
		},
		{ handler: (_request, response) => response.writeHead(302, { location: "http://169.254.169.254/" }).end() },
	);
});
