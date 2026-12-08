import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { configuration } from "../src/agent.mjs";
import { backoff, runLoop } from "../src/loop.mjs";

const token = "synthetic-runner-token-32-characters";
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fake Core that hands out `count` deliveries, then idles, and a private receiver that can be slow. */
async function fixture(run, { count = 1, receiverDelay = 0, claimStatus = 200 } = {}) {
	const state = { claims: 0, reports: [], received: 0, handed: 0 };
	const receiver = createServer(async (request, response) => {
		for await (const chunk of request) void chunk;
		state.received++;
		await wait(receiverDelay);
		if (!response.destroyed) response.writeHead(200, { "content-type": "text/plain" }).end("ok");
	});
	const core = createServer(async (request, response) => {
		assert.equal(request.headers.authorization, "Bearer " + token);
		const parts = [];
		for await (const chunk of request) parts.push(chunk);
		if (request.url === "/api/v1/runner/claim") {
			state.claims++;
			if (claimStatus !== 200) return response.writeHead(claimStatus).end();
			if (state.handed >= count) return response.writeHead(204).end();
			state.handed++;
			const id = randomUUID();

			return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, idempotencyKey: "b".repeat(64), leaseToken: "synthetic-durable-lease-token", leaseExpiresAt: new Date(Date.now() + 60000).toISOString(), method: "POST", bodyBase64: Buffer.from("hello").toString("base64"), headers: {} }));
		}
		state.reports.push(JSON.parse(Buffer.concat(parts).toString()));
		response.writeHead(204).end();
	});
	receiver.listen(0, "127.0.0.1");
	core.listen(0, "127.0.0.1");
	await Promise.all([once(receiver, "listening"), once(core, "listening")]);
	const environment = { PAYLOADBAY_URL: "http://127.0.0.1:" + core.address().port, PAYLOADBAY_RUNNER_TARGET: "http://127.0.0.1:" + receiver.address().port + "/hook", PAYLOADBAY_RUNNER_TOKEN: token, PAYLOADBAY_RUNNER_POLL_INTERVAL_MS: "250", PAYLOADBAY_RUNNER_CONCURRENCY: "1" };
	try {
		await run({ environment, config: configuration(environment), state });
	} finally {
		for (const service of [receiver, core]) service.closeAllConnections();
		await Promise.all([new Promise((resolve) => receiver.close(resolve)), new Promise((resolve) => core.close(resolve))]);
	}
}

test("configuration defaults and bounds the loop settings", () => {
	const env = { PAYLOADBAY_URL: "https://payloadbay.example", PAYLOADBAY_RUNNER_TARGET: "http://localhost:3000/hook", PAYLOADBAY_RUNNER_TOKEN: token };
	assert.deepEqual(
		{ ...configuration(env), server: undefined, target: undefined, token: undefined },
		{
			server: undefined,
			target: undefined,
			allow: undefined,
			token: undefined,
			concurrency: 4,
			timeoutMs: 15000,
			pollIntervalMs: 2000,
			maxBackoffMs: 10000,
			graceMs: 10000,
		},
	);
	assert.equal(configuration({ ...env, PAYLOADBAY_RUNNER_POLL_INTERVAL_MS: "500" }).pollIntervalMs, 500);
	assert.equal(configuration({ ...env, PAYLOADBAY_RUNNER_POLL_INTERVAL_MS: "10000", PAYLOADBAY_RUNNER_MAX_BACKOFF_MS: "10000" }).pollIntervalMs, 10000);
	for (const bad of [{ PAYLOADBAY_RUNNER_POLL_INTERVAL_MS: "10" }, { PAYLOADBAY_RUNNER_POLL_INTERVAL_MS: "10001" }, { PAYLOADBAY_RUNNER_POLL_INTERVAL_MS: "60000" }, { PAYLOADBAY_RUNNER_MAX_BACKOFF_MS: "10001" }, { PAYLOADBAY_RUNNER_TIMEOUT_MS: "abc" }, { PAYLOADBAY_RUNNER_MAX_BACKOFF_MS: "-1" }, { PAYLOADBAY_RUNNER_GRACE_MS: "999999999" }, { PAYLOADBAY_RUNNER_TIMEOUT_MS: "1.5e3" }, { PAYLOADBAY_RUNNER_CONCURRENCY: "0" }, { PAYLOADBAY_RUNNER_CONCURRENCY: "17" }]) assert.throws(() => configuration({ ...env, ...bad }), /out_of_range/);
});

test("backoff grows exponentially, is jittered and never exceeds the cap", () => {
	assert.equal(backoff(1, 1000, 30000, () => 0.999), 999);
	assert.equal(backoff(3, 1000, 30000, () => 0.999), 3996);
	assert.equal(backoff(20, 1000, 30000, () => 0.999), 29970);
	assert.equal(backoff(5, 1000, 30000, () => 0), 0);
	assert.ok(backoff(0, 1000, 30000) < 1000);
});

test("the loop drains queued deliveries without pausing, then keeps polling while idle", async () => {
	await fixture(
		async ({ config, state }) => {
			const stop = new AbortController();
			const events = [];
			const loop = runLoop(config, stop.signal, { log: (event) => events.push(event) });
			while (state.claims < 5) await wait(20);
			stop.abort();
			await loop;
			assert.equal(state.reports.length, 3);
			assert.equal(state.received, 3);
			assert.deepEqual(events.filter((event) => event === "delivery_reported").length, 3);
			assert.ok(state.claims >= 5, "idle polling keeps the Runner connected");
		},
		{ count: 3 },
	);
});

test("the loop reconnects with backoff after transport failures and recovers", async () => {
	const delays = [];
	let calls = 0;
	const controller = new AbortController();
	const run = async () => {
		if (++calls <= 3) throw Error("claim_unavailable");
		controller.abort();

		return { state: "idle" };
	};
	await runLoop({ pollIntervalMs: 1000, maxBackoffMs: 4000, graceMs: 1 }, controller.signal, {
		run,
		sleep: async (ms) => delays.push(ms),
		log: () => {},
	});
	assert.equal(calls, 4);
	assert.equal(delays.length, 3);
	assert.ok(delays[0] < 1000 && delays[1] < 2000 && delays[2] < 4000);
});

test("a rejected credential ends the loop instead of retrying", async () => {
	await fixture(
		async ({ config, state }) => {
			await assert.rejects(runLoop(config, new AbortController().signal), { message: "runner_authorization_denied" });
			assert.equal(state.claims, 1);
		},
		{ claimStatus: 403 },
	);
});

test("an unreachable Core is retried until stopped", async () => {
	const controller = new AbortController();
	const config = { server: "http://127.0.0.1:9", target: "http://127.0.0.1:9/", token, timeoutMs: 1000, pollIntervalMs: 250, maxBackoffMs: 1000, graceMs: 100 };
	const events = [];
	const loop = runLoop(config, controller.signal, { log: (event) => events.push(event) });
	await wait(700);
	controller.abort();
	await loop;
	assert.ok(events.includes("transport_unavailable"));
});

test("stopping lets the delivery in flight finish and report before the loop ends", async () => {
	await fixture(
		async ({ config, state }) => {
			const stop = new AbortController();
			const loop = runLoop({ ...config, graceMs: 5000 }, stop.signal);
			while (!state.received) await wait(10);
			stop.abort();
			await loop;
			assert.equal(state.reports.length, 1);
			assert.equal(state.reports[0].result.status, 200);
		},
		{ receiverDelay: 400 },
	);
});

test("a delivery that outlasts the grace period is cancelled and never reported as a success", async () => {
	await fixture(
		async ({ config, state }) => {
			const stop = new AbortController();
			const started = Date.now();
			const loop = runLoop({ ...config, graceMs: 100 }, stop.signal);
			while (!state.received) await wait(10);
			stop.abort();
			await loop;
			assert.ok(Date.now() - started < 3000);
			assert.equal(state.reports.length, 0);
		},
		{ receiverDelay: 2500 },
	);
});

test("a stop requested before the loop starts returns without polling", async () => {
	await fixture(async ({ config, state }) => {
		const stop = new AbortController();
		stop.abort();
		await runLoop(config, stop.signal);
		assert.equal(state.claims, 0);
	});
});

test("the command line delivers, drains on SIGTERM and exits cleanly; a second signal exits at once", async () => {
	await fixture(
		async ({ environment, state }) => {
			const child = spawn(process.execPath, [cli], { env: { ...process.env, ...environment }, stdio: ["ignore", "pipe", "pipe"] });
			let output = "";
			child.stdout.on("data", (chunk) => (output += chunk));
			child.stderr.on("data", (chunk) => (output += chunk));
			while (!state.reports.length) await wait(20);
			child.kill("SIGTERM");
			const [code] = await once(child, "exit");
			assert.equal(code, 0);
			assert.match(output, /Runner stopping/);
			assert.match(output, /Runner stopped\./);
			assert.ok(!output.includes(token) && !output.includes(environment.PAYLOADBAY_RUNNER_TARGET), "logs never carry credentials or the local URL");
		},
		{ count: 1 },
	);
	await fixture(
		async ({ environment, state }) => {
			const child = spawn(process.execPath, [cli], { env: { ...process.env, ...environment, PAYLOADBAY_RUNNER_GRACE_MS: "60000" }, stdio: "ignore" });
			while (!state.received) await wait(20);
			child.kill("SIGTERM");
			await wait(100);
			child.kill("SIGTERM");
			const [code] = await once(child, "exit");
			assert.equal(code, 130);
		},
		{ receiverDelay: 5000 },
	);
});

test("the command line refuses bad configuration and revoked credentials with a non-zero exit", async () => {
	const bad = spawn(process.execPath, [cli], { env: { PATH: process.env.PATH }, stdio: "ignore" });
	assert.equal((await once(bad, "exit"))[0], 1);
	await fixture(
		async ({ environment }) => {
			const child = spawn(process.execPath, [cli], { env: { ...process.env, ...environment }, stdio: ["ignore", "ignore", "pipe"] });
			let error = "";
			child.stderr.on("data", (chunk) => (error += chunk));
			assert.equal((await once(child, "exit"))[0], 1);
			assert.match(error, /rejected the credential/);
		},
		{ claimStatus: 403 },
	);
});
