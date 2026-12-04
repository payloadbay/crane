import test from "node:test";
import assert from "node:assert/strict";
import { runOnce } from "../src/agent.mjs";
import { runLoop } from "../src/loop.mjs";
import { core, receiver, settings, token, until, wait } from "./support.mjs";

/** Core-side lease expiry (the lease ran out, or the execution was superseded) while the Runner is mid-delivery. */
const expireLeases = (server) => server.state.leases.forEach((lease) => (lease.expires = 0));

/** Start a contract Core and a receiver, run the body, always tear both down. */
async function withRunner(body, { coreOptions, handler, config } = {}) {
	const server = await core(coreOptions);
	const local = await receiver((request, response, count) => (handler ?? ((_request, reply) => reply.writeHead(200, { "content-type": "text/plain" }).end("ok")))(request, response, count, server));
	try {
		await body({ server, local, config: settings(server.port(), local.port(), config) });
	} finally {
		await Promise.all([server.close().catch(() => {}), local.close()]);
	}
}

/** Run the loop in the background; returns controls to stop it and observe events. */
function startLoop(config, options = {}) {
	const stop = new AbortController();
	const events = [];
	const done = runLoop(config, stop.signal, { log: (event) => events.push(event), ...options }).then(
		() => ({ ok: true }),
		(error) => ({ error }),
	);

	return { stop: () => stop.abort(), events, done };
}

test("claim, deliver and acknowledge follow the Core contract end to end", async () => {
	await withRunner(async ({ server, local, config }) => {
		const delivery = server.enqueue({ method: "PUT", headers: { "content-type": "application/octet-stream", host: "evil.example" }, bodyBase64: Buffer.from([0, 255, 1]).toString("base64") });
		assert.deepEqual(await runOnce(config), { state: "reported", deliveryId: delivery.id, status: 200 });
		assert.equal(local.calls.length, 1);
		assert.equal(local.calls[0].method, "PUT");
		assert.equal(local.calls[0].url, "/webhook");
		assert.deepEqual(local.calls[0].body, Buffer.from([0, 255, 1]));
		assert.equal(local.calls[0].headers["x-payloadbay-delivery-id"], delivery.idempotencyKey);
		assert.notEqual(local.calls[0].headers.host, "evil.example");
		assert.deepEqual(server.state.acks, [{ id: delivery.id, result: { status: 200, bodyBase64: Buffer.from("ok").toString("base64"), contentType: "text/plain" } }]);
		assert.deepEqual(await runOnce(config), { state: "idle" });
		assert.ok(Date.now() - server.state.seenAt < 2000, "an idle claim is what keeps the Runner connected");
	});
});

test("a receiver that is down is acknowledged as local_delivery_failed", async () => {
	await withRunner(async ({ server, local, config }) => {
		await local.close();
		const delivery = server.enqueue();
		assert.equal((await runOnce(config)).state, "reported");
		assert.deepEqual(server.state.acks, [{ id: delivery.id, result: { networkError: "local_delivery_failed" } }]);
	});
});

test("a receiver error status is reported verbatim for Core to classify", async () => {
	await withRunner(
		async ({ server, config }) => {
			server.enqueue();
			assert.equal((await runOnce(config)).status, 429);
			assert.equal(server.state.acks[0].result.status, 429);
		},
		{ handler: (_request, response) => response.writeHead(429).end() },
	);
});

test("a dropped connection mid-acknowledgement is retried with the identical report and recorded once", async () => {
	await withRunner(async ({ server, local, config }) => {
		// Core commits the report, then the connection dies before the 204 reaches the Runner.
		for (let drops = 0; drops < 2; drops++) server.state.faults.push({ phase: "complete", run: () => "commit-then-drop" });
		const delivery = server.enqueue();
		assert.equal((await runOnce(config)).state, "reported");
		assert.equal(local.calls.length, 1, "the receiver is invoked once; only the acknowledgement is retried");
		assert.equal(server.state.acks.length, 3, "Core saw the same report repeatedly and accepted it");
		assert.equal(new Set(server.state.acks.map((ack) => JSON.stringify(ack.result))).size, 1);
		assert.equal(server.state.acks[0].id, delivery.id);
	});
});

test("a connection lost before Core reads the acknowledgement is retried and then committed", async () => {
	await withRunner(async ({ server, local, config }) => {
		for (let drops = 0; drops < 2; drops++) server.state.faults.push({ phase: "complete", run: (request) => (request.socket.destroy(), true) });
		server.enqueue();
		assert.equal((await runOnce(config)).state, "reported");
		assert.equal(local.calls.length, 1);
		assert.equal(server.state.acks.length, 1);
	});
});

test("Core 5xx on the acknowledgement is retried; a 409 stale lease is final and not retried", async () => {
	await withRunner(async ({ server, config }) => {
		server.state.faults.push({ phase: "complete", run: (_request, response) => (response.writeHead(503).end(), true) });
		server.enqueue();
		assert.equal((await runOnce(config)).state, "reported");
		assert.equal(server.state.acks.length, 1);
	});
	await withRunner(
		async ({ server, config }) => {
			server.enqueue();
			assert.equal((await runOnce(config)).state, "lease_lost", "the lease expired while the receiver worked");
			assert.equal(server.state.acks.length, 0);
		},
		{ handler: (_request, response, _count, server) => (expireLeases(server), response.writeHead(200).end("late")) },
	);
});

test("lease expiry: the stale report is refused, the same logical delivery arrives again with the same identity and finishes", async () => {
	await withRunner(
		async ({ server, local, config }) => {
			const first = server.enqueue();
			const events = [];
			const loop = startLoop(config, { log: (event) => events.push(event) });
			await until(() => events.includes("delivery_lease_lost"));
			// Core's redelivery: a new execution of the same logical request, same idempotency key, fresh lease.
			const second = server.enqueue({ idempotencyKey: first.idempotencyKey, leaseMs: 30000 });
			await until(() => server.state.acks.length === 1);
			loop.stop();
			assert.ok((await loop.done).ok);
			assert.equal(server.state.acks[0].id, second.id);
			assert.equal(local.calls.length, 2);
			assert.equal(local.calls[0].headers["x-payloadbay-delivery-id"], local.calls[1].headers["x-payloadbay-delivery-id"]);
		},
		{
			handler: (_request, response, count, server) => {
				if (count === 1) expireLeases(server);
				response.writeHead(200).end("ok");
			},
		},
	);
});

test("authentication failure: a wrong, revoked or malformed credential stops the loop and never reaches the receiver", async () => {
	for (const status of [401, 403]) {
		await withRunner(async ({ server, local, config }) => {
			server.state.faults.push({ phase: "claim", run: (_request, response) => (response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unauthenticated", message: "Runner authentication required", correlationId: "x" } })), true) });
			server.enqueue();
			const loop = startLoop(config);
			const outcome = await loop.done;
			assert.equal(outcome.error.message, "runner_authorization_denied");
			assert.equal(local.calls.length, 0);
		});
	}
	await withRunner(async ({ server, config }) => {
		server.enqueue();
		const wrong = { ...config, token: "pabr_" + "f".repeat(64) };
		await assert.rejects(runOnce(wrong), { message: "runner_authorization_denied" });
		assert.notEqual(wrong.token, token);
	});
});

test("authentication lost during the acknowledgement stops the Runner instead of retrying forever", async () => {
	await withRunner(async ({ server, config }) => {
		server.state.faults.push({ phase: "complete", run: (_request, response) => (response.writeHead(401).end(), true) });
		server.enqueue();
		await assert.rejects(runOnce(config), { message: "runner_authorization_denied" });
	});
});

test("server 5xx backs off with growing, capped delays and recovers without losing the queued delivery", async () => {
	await withRunner(async ({ server, local, config }) => {
		const times = [];
		for (let failures = 0; failures < 4; failures++) server.state.faults.push({ phase: "claim", run: (_request, response) => (times.push(Date.now()), response.writeHead(503, { "content-type": "application/json" }).end('{"error":{"code":"internal_error","message":"x","correlationId":"y"}}'), true) });
		const delivery = server.enqueue();
		const loop = startLoop(config);
		await until(() => server.state.acks.length === 1, 20000);
		loop.stop();
		assert.ok((await loop.done).ok);
		assert.equal(times.length, 4);
		assert.equal(server.state.acks[0].id, delivery.id);
		assert.equal(local.calls.length, 1);
		assert.ok(loop.events.filter((event) => event === "transport_unavailable").length >= 4);
		for (let index = 1; index < times.length; index++) assert.ok(times[index] - times[index - 1] <= 1000 + 400, "no gap exceeds the configured cap");
	});
});

test("a connection dropped mid-claim loses nothing the Runner can act on, and the Runner reconnects", async () => {
	await withRunner(async ({ server, local, config }) => {
		// Core leases the delivery, starts the response, then the connection dies: the Runner cannot know the lease token.
		server.enqueue();
		server.state.faults.push({ phase: "claim", run: () => "lease-then-truncate" });
		const next = server.enqueue();
		const loop = startLoop(config);
		await until(() => server.state.acks.length === 1);
		loop.stop();
		assert.ok((await loop.done).ok);
		assert.equal(server.state.acks[0].id, next.id);
		assert.equal(local.calls.length, 1, "the truncated delivery never reached the receiver");
		assert.ok(loop.events.includes("transport_unavailable"));
		assert.equal(local.calls[0].headers["x-payloadbay-delivery-id"], next.idempotencyKey);
	});
});

test("Core going away entirely and coming back on the same address: the Runner reconnects and delivers", async () => {
	const server = await core();
	const local = await receiver();
	const port = server.port();
	const config = settings(port, local.port());
	const loop = startLoop(config);
	try {
		await until(() => server.state.claims >= 2);
		await server.close();
		await wait(900);
		assert.ok(loop.events.includes("transport_unavailable"));
		await server.reopen(port);
		const delivery = server.enqueue();
		await until(() => server.state.acks.length === 1, 15000);
		assert.equal(server.state.acks[0].id, delivery.id);
	} finally {
		loop.stop();
		await loop.done;
		await Promise.all([server.close().catch(() => {}), local.close()]);
	}
});

test("shutdown with a delivery in flight and a flaky acknowledgement still reports it before exiting", async () => {
	await withRunner(
		async ({ server, local, config }) => {
			server.state.faults.push({ phase: "complete", run: (request) => (request.socket.destroy(), true) });
			const delivery = server.enqueue();
			const loop = startLoop({ ...config, graceMs: 8000 });
			await until(() => local.calls.length === 1);
			loop.stop();
			const outcome = await loop.done;
			assert.ok(outcome.ok);
			assert.deepEqual(
				server.state.acks.map((ack) => ack.id),
				[delivery.id],
				"no acknowledgement is lost when stopping",
			);
			const claimsAtExit = server.state.claims;
			await wait(600);
			assert.equal(server.state.claims, claimsAtExit, "no new work is claimed after the stop");
		},
		{ handler: async (_request, response) => (await wait(300), response.writeHead(200).end("ok")) },
	);
});

test("shutdown: queued deliveries are not claimed once stopping, and an idle Runner exits promptly", async () => {
	await withRunner(
		async ({ server, local, config }) => {
			server.enqueue();
			server.enqueue();
			const loop = startLoop({ ...config, graceMs: 5000 });
			await until(() => local.calls.length === 1);
			loop.stop();
			assert.ok((await loop.done).ok);
			assert.equal(server.state.acks.length, 1);
			assert.equal(server.state.queue.length, 1, "the second delivery stays queued for another Runner");
		},
		{ handler: async (_request, response) => (await wait(300), response.writeHead(200).end("ok")) },
	);
	await withRunner(async ({ config }) => {
		const loop = startLoop(config);
		await wait(400);
		const started = Date.now();
		loop.stop();
		await loop.done;
		assert.ok(Date.now() - started < 500);
	});
});

test("invalid and oversized deliveries are acknowledged as local_delivery_failed within the lease and never reach the receiver", async () => {
	const cases = [
		{ method: "CONNECT" },
		{ method: "GET" },
		{ bodyBase64: "not base64!" },
		{ headers: { test: "a".repeat(16385) } },
		{ bodyBase64: Buffer.alloc(1048577, 1).toString("base64") },
		{ idempotencyKey: "short" },
	];
	for (const invalid of cases) {
		await withRunner(async ({ server, local, config }) => {
			const delivery = server.enqueue(invalid);
			await assert.rejects(runOnce(config));
			assert.equal(local.calls.length, 0);
			assert.deepEqual(server.state.acks, [{ id: delivery.id, result: { networkError: "local_delivery_failed" } }]);
		});
	}
});

test("the loop fails an invalid delivery fast, keeps running and delivers the next one", async () => {
	await withRunner(async ({ server, local, config }) => {
		const bad = server.enqueue({ method: "CONNECT" });
		const good = server.enqueue();
		const loop = startLoop(config);
		await until(() => server.state.acks.length === 2);
		loop.stop();
		assert.ok((await loop.done).ok);
		assert.deepEqual(server.state.acks.map((ack) => [ack.id, "networkError" in ack.result]), [[bad.id, true], [good.id, false]]);
		assert.equal(local.calls.length, 1);
	});
});

test("an envelope without a usable lease cannot be acknowledged and is only dropped", async () => {
	await withRunner(async ({ server, local, config }) => {
		server.state.faults.push({ phase: "claim", run: (_request, response) => (response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "not-a-uuid", method: "POST" })), true) });
		await assert.rejects(runOnce(config), { message: "invalid_delivery" });
		assert.equal(server.state.acks.length, 0);
		assert.equal(local.calls.length, 0);
	});
});
