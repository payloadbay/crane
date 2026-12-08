import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { configuration, runOnce } from "../src/agent.mjs";
import { runLoop } from "../src/loop.mjs";

const token = "pabr_" + "0123456789abcdef".repeat(4);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errorBody = (code) => JSON.stringify({ error: { code, message: code, correlationId: randomUUID() } });

/**
 * A stand-in for Core's multi-target claim (payloadbay/payloadbay#118): the credential is bound to `bound` keys,
 * a claim names its keys in `{ targets }`, only those keys' deliveries are handed out, and the envelope names the
 * key. A keyless claim is accepted only when exactly one key is bound.
 */
async function core(bound) {
	const state = { queues: new Map(bound.map((key) => [key, []])), claims: [], acks: [], bodies: [] };
	const enqueue = (key, overrides = {}) => {
		const delivery = { id: randomUUID(), idempotencyKey: randomBytes(32).toString("hex"), method: "POST", headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(JSON.stringify({ key })).toString("base64"), target: key, ...overrides };
		state.queues.get(key).push(delivery);

		return delivery;
	};
	const server = createServer(async (request, response) => {
		const parts = [];
		for await (const chunk of request) parts.push(chunk);
		const text = Buffer.concat(parts).toString();
		const send = (status, body) => response.writeHead(status, { "content-type": "application/json" }).end(body);
		if (request.headers.authorization !== "Bearer " + token) return send(401, errorBody("unauthenticated"));
		if (request.url.endsWith("/claim")) {
			state.bodies.push(text);
			const keys = text ? JSON.parse(text).targets : bound.length === 1 ? bound : null;
			if (!keys) return send(400, errorBody("runner_targets_required"));
			if (keys.some((key) => !bound.includes(key))) return send(403, errorBody("runner_target_not_bound"));
			state.claims.push(...keys);
			const key = keys.find((candidate) => state.queues.get(candidate).length);
			if (!key) return response.writeHead(204).end();
			const delivery = state.queues.get(key).shift();

			return send(200, JSON.stringify({ ...delivery, leaseToken: randomBytes(32).toString("hex"), leaseExpiresAt: new Date(Date.now() + 30000).toISOString() }));
		}
		state.acks.push({ id: request.url.split("/")[5], result: JSON.parse(text).result });
		response.writeHead(204).end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");

	return {
		state,
		enqueue,
		url: "http://127.0.0.1:" + server.address().port,
		close: () => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))),
	};
}

/** A local application with one route per key; each route can be slow, failing or have a health endpoint. */
async function application(behaviour = {}) {
	const state = { received: [], healthy: new Map() };
	const server = createServer(async (request, response) => {
		const parts = [];
		for await (const chunk of request) parts.push(chunk);
		const [, kind, key] = request.url.split("/");
		if (kind === "health") return response.writeHead(state.healthy.get(key) === false ? 503 : 200).end();
		const route = behaviour[key] ?? {};
		if (route.delayMs) await wait(route.delayMs);
		state.received.push({ key, at: Date.now(), body: Buffer.concat(parts).toString() });
		response.writeHead(route.status ?? 200, { "content-type": "text/plain" }).end("ok");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");

	return { state, base: "http://127.0.0.1:" + server.address().port, close: () => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))) };
}

const base = (server) => ({ PAYLOADBAY_URL: server.url, PAYLOADBAY_RUNNER_TOKEN: token, PAYLOADBAY_RUNNER_POLL_INTERVAL_MS: "250", PAYLOADBAY_RUNNER_MAX_BACKOFF_MS: "1000", PAYLOADBAY_RUNNER_GRACE_MS: "2000" });

test("MR01 keyed routes come from the environment: absolute URLs or paths against the base URL, validated at start-up", () => {
	const env = { PAYLOADBAY_URL: "https://payloadbay.example", PAYLOADBAY_RUNNER_TOKEN: token, PAYLOADBAY_RUNNER_BASE_URL: "http://app:3000" };
	const config = configuration({ ...env, PAYLOADBAY_RUNNER_TARGET_STRIPE: "/payment/stripe/webhook", PAYLOADBAY_RUNNER_TARGET_CREEM_V2: "http://other:4000/creem", PAYLOADBAY_RUNNER_HEALTH_STRIPE: "/health" });
	assert.equal(config.target, undefined);
	assert.deepEqual(config.routes, [
		{ key: "creem_v2", target: "http://other:4000/creem" },
		{ key: "stripe", target: "http://app:3000/payment/stripe/webhook", health: "http://app:3000/health" },
	]);
	assert.equal(configuration({ ...env, PAYLOADBAY_RUNNER_TARGET: "http://app:3000/legacy", PAYLOADBAY_RUNNER_TARGET_STRIPE: "/s" }).target, "http://app:3000/legacy", "a default route may sit next to keyed ones");

	for (const [change, error] of [
		[{}, /target_http_required/],
		[{ PAYLOADBAY_RUNNER_BASE_URL: undefined, PAYLOADBAY_RUNNER_TARGET_STRIPE: "/payment" }, /runner_base_url_required/],
		[{ PAYLOADBAY_RUNNER_TARGET_STRIPE: "file:///etc/passwd" }, /target_http_required/],
		[{ PAYLOADBAY_RUNNER_TARGET_STRIPE: "http://user:secret@app/x" }, /url_credentials_or_fragment_not_allowed/],
		[{ PAYLOADBAY_RUNNER_TARGET_STRIPE: "payment" }, /target_http_required/],
		[{ PAYLOADBAY_RUNNER_TARGET_STRIPE: "/s", PAYLOADBAY_RUNNER_HEALTH_CREEM: "/health" }, /health_without_target/],
		[{ PAYLOADBAY_RUNNER_TARGET_STRIPE: "/s", PAYLOADBAY_RUNNER_TARGET_stripe: "/t" }, /duplicate_target_key/],
		[{ PAYLOADBAY_RUNNER_BASE_URL: "ftp://app", PAYLOADBAY_RUNNER_TARGET_STRIPE: "/s" }, /base_url_http_required/],
	])
		assert.throws(() => configuration({ ...env, ...change }), error);
});

test("MR02 one Runner delivers each key to its own route, and every claim names exactly one key", async () => {
	const server = await core(["creem", "stripe", "eventsub"]);
	const app = await application();
	const stop = new AbortController();
	try {
		const config = configuration({ ...base(server), PAYLOADBAY_RUNNER_BASE_URL: app.base, PAYLOADBAY_RUNNER_TARGET_CREEM: "/route/creem", PAYLOADBAY_RUNNER_TARGET_STRIPE: "/route/stripe", PAYLOADBAY_RUNNER_TARGET_EVENTSUB: "/route/eventsub" });
		for (const key of ["creem", "stripe", "eventsub"]) server.enqueue(key);
		const loop = runLoop(config, stop.signal);
		while (server.state.acks.length < 3) await wait(20);
		stop.abort();
		await loop;
		assert.deepEqual(app.state.received.map((item) => item.key).sort(), ["creem", "eventsub", "stripe"]);
		for (const item of app.state.received) assert.equal(JSON.parse(item.body).key, item.key, "each delivery reached the route of its own key");
		for (const body of server.state.bodies) assert.equal(JSON.parse(body).targets.length, 1);
		assert.ok(server.state.acks.every((ack) => ack.result.status === 200));
	} finally {
		await app.close();
		await server.close();
	}
});

test("MR03 an envelope for another key, or with a URL as its key, is refused and never reaches a route", async () => {
	const server = await core(["stripe", "creem"]);
	const app = await application();
	try {
		const config = configuration({ ...base(server), PAYLOADBAY_RUNNER_BASE_URL: app.base, PAYLOADBAY_RUNNER_TARGET_STRIPE: "/route/stripe", PAYLOADBAY_RUNNER_TARGET_CREEM: "/route/creem" });
		const stripe = config.routes.find((route) => route.key === "stripe");
		server.enqueue("stripe", { target: "creem" });
		await assert.rejects(runOnce(config, undefined, stripe), /unknown_target_key/);
		server.enqueue("stripe", { target: "http://attacker.example/" });
		await assert.rejects(runOnce(config, undefined, stripe), /unknown_target_key/);
		assert.equal(app.state.received.length, 0);
		assert.deepEqual(
			server.state.acks.map((ack) => ack.result),
			[{ networkError: "local_delivery_failed" }, { networkError: "local_delivery_failed" }],
		);
	} finally {
		await app.close();
		await server.close();
	}
});

test("MR04 a slow route does not delay the other keys", async () => {
	const server = await core(["slow", "fast"]);
	const app = await application({ slow: { delayMs: 1500 } });
	const stop = new AbortController();
	try {
		const config = configuration({ ...base(server), PAYLOADBAY_RUNNER_BASE_URL: app.base, PAYLOADBAY_RUNNER_TARGET_SLOW: "/route/slow", PAYLOADBAY_RUNNER_TARGET_FAST: "/route/fast" });
		const started = Date.now();
		server.enqueue("slow");
		server.enqueue("fast");
		const loop = runLoop(config, stop.signal);
		while (server.state.acks.length < 2) await wait(20);
		stop.abort();
		await loop;
		const fast = app.state.received.find((item) => item.key === "fast");
		const slow = app.state.received.find((item) => item.key === "slow");
		assert.ok(fast.at - started < 1000, "the fast key was delivered while the slow route was still answering");
		assert.ok(slow.at > fast.at);
	} finally {
		await app.close();
		await server.close();
	}
});

test("MR05 a failing route reports only its own deliveries as failed; the other keys keep delivering", async () => {
	const server = await core(["down", "up"]);
	const app = await application({ up: { status: 200 } });
	const stop = new AbortController();
	try {
		const config = configuration({ ...base(server), PAYLOADBAY_RUNNER_BASE_URL: app.base, PAYLOADBAY_RUNNER_TARGET_DOWN: "http://127.0.0.1:9/unreachable", PAYLOADBAY_RUNNER_TARGET_UP: "/route/up" });
		const down = server.enqueue("down");
		const up = server.enqueue("up");
		const loop = runLoop(config, stop.signal);
		while (server.state.acks.length < 2) await wait(20);
		stop.abort();
		await loop;
		assert.deepEqual(server.state.acks.find((ack) => ack.id === down.id).result, { networkError: "local_delivery_failed" });
		assert.equal(server.state.acks.find((ack) => ack.id === up.id).result.status, 200);
	} finally {
		await app.close();
		await server.close();
	}
});

test("MR06 a key whose local health check fails is left out of claims until it recovers", async () => {
	const server = await core(["stripe", "creem"]);
	const app = await application();
	const stop = new AbortController();
	const events = [];
	try {
		app.state.healthy.set("stripe", false);
		const config = configuration({ ...base(server), PAYLOADBAY_RUNNER_BASE_URL: app.base, PAYLOADBAY_RUNNER_TARGET_STRIPE: "/route/stripe", PAYLOADBAY_RUNNER_HEALTH_STRIPE: "/health/stripe", PAYLOADBAY_RUNNER_TARGET_CREEM: "/route/creem" });
		server.enqueue("stripe");
		const loop = runLoop(config, stop.signal, { log: (event) => events.push(event) });
		await wait(700);
		assert.equal(server.state.claims.includes("stripe"), false, "an unhealthy key is not claimed, so Core sees it as disconnected");
		assert.ok(server.state.claims.includes("creem"));
		assert.ok(events.includes("local_health_failed"));
		app.state.healthy.set("stripe", true);
		while (!server.state.acks.length) await wait(20);
		stop.abort();
		await loop;
		assert.deepEqual(
			app.state.received.map((item) => item.key),
			["stripe"],
		);
	} finally {
		await app.close();
		await server.close();
	}
});

test("MR07 a key the credential is not bound to keeps retrying while bound keys deliver; a keyless claim on a shared credential stops the Runner", async () => {
	const server = await core(["stripe"]);
	const app = await application();
	const stop = new AbortController();
	const events = [];
	try {
		const config = configuration({ ...base(server), PAYLOADBAY_RUNNER_BASE_URL: app.base, PAYLOADBAY_RUNNER_TARGET_STRIPE: "/route/stripe", PAYLOADBAY_RUNNER_TARGET_LATER: "/route/later" });
		server.enqueue("stripe");
		const loop = runLoop(config, stop.signal, { log: (event) => events.push(event) });
		while (!server.state.acks.length) await wait(20);
		await wait(100);
		stop.abort();
		await loop;
		assert.ok(events.includes("target_key_not_bound"));
		assert.deepEqual(
			app.state.received.map((item) => item.key),
			["stripe"],
		);
	} finally {
		await app.close();
		await server.close();
	}

	const shared = await core(["stripe", "creem"]);
	try {
		const legacy = configuration({ ...base(shared), PAYLOADBAY_RUNNER_TARGET: "http://127.0.0.1:9/hook" });
		await assert.rejects(runLoop(legacy, new AbortController().signal), /runner_targets_required/);
	} finally {
		await shared.close();
	}
});

test("MR08 a single-target Runner claims without a body and delivers to its fixed route, whatever key the envelope names", async () => {
	const server = await core(["laptop"]);
	const app = await application();
	try {
		const config = configuration({ ...base(server), PAYLOADBAY_RUNNER_TARGET: app.base + "/route/fixed" });
		server.enqueue("laptop");
		assert.equal((await runOnce(config)).state, "reported");
		assert.deepEqual(server.state.bodies, [""]);
		assert.deepEqual(
			app.state.received.map((item) => item.key),
			["fixed"],
		);
	} finally {
		await app.close();
		await server.close();
	}
});
