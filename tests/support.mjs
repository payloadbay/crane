import { createServer } from "node:http";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";

export const token = "pabc_" + "0123456789abcdef".repeat(4);
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const errorBody = (code, message) => JSON.stringify({ error: { code, message, correlationId: randomUUID() } });

/**
 * A local stand-in for the Core Crane transport, used by the release smoke test (scripts/release/smoke.mjs); the Go tests
 * have their own in internal/agent/support_test.go.
 * It mirrors the Core Crane transport (payloadbay/payloadbay packages/domain/src/crane.ts and the two
 * /api/v1/crane routes), spoken over a real HTTP socket:
 *
 * - bearer `pabc_` + 64 hex only, otherwise 401 with the `{ error: { code, message, correlationId } }` envelope;
 * - connect: 200 with an NDJSON stream: hello, then every queued delivery as an `http` line with a fresh single-use
 *   lease the moment it is queued, and a ping each heartbeat; a pushed delivery is never handed out again, its lease
 *   just expires;
 * - complete: 204 for a live lease; an identical repeat is accepted, a different report is 409 delivery_result_changed,
 *   an expired, unknown or wrong lease is 409 stale_delivery, an invalid body is 400 invalid_input.
 *
 * `faults` is a list of one-shot `{ phase, run }` entries consulted before the normal handling; `run` returns true when
 * it answered the request itself, "commit-then-drop" to process a completion normally and then kill the connection
 * before the response is sent, or "lease-then-truncate" to lease the next delivery on the stream, cut its line in half and
 * drop the connection.
 */
export async function core({ leaseMs = 30000, port = 0 } = {}) {
	const state = { queue: [], leases: new Map(), connects: 0, acks: [], seenAt: 0, closed: false, faults: [] };
	const streams = new Set();
	const lease = () => {
		const delivery = state.queue.shift();
		if (!delivery) return undefined;
		const leaseToken = randomBytes(32).toString("hex");
		const expires = Date.now() + (delivery.leaseMs ?? leaseMs);
		state.leases.set(delivery.id, { leaseToken, expires, result: undefined });
		const { leaseMs: _unused, ...envelope } = delivery;

		return JSON.stringify({ type: "http", ...envelope, leaseToken, leaseExpiresAt: new Date(expires).toISOString() }) + "\n";
	};
	const pump = () => {
		for (const stream of streams) for (let line = lease(); line; line = lease()) stream.write(line);
	};
	const enqueue = (overrides = {}) => {
		const delivery = { id: randomUUID(), idempotencyKey: createHash("sha256").update(randomBytes(8)).digest("hex"), method: "POST", headers: { "content-type": "application/json", "x-payloadbay-event-id": randomUUID(), "x-payloadbay-attempt": "1" }, bodyBase64: Buffer.from('{"synthetic":true}').toString("base64"), ...overrides };
		state.queue.push(delivery);
		pump();

		return delivery;
	};
	const server = createServer(async (request, response) => {
		const parts = [];
		for await (const chunk of request) parts.push(chunk);
		const text = Buffer.concat(parts).toString();
		const send = (status, body) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
		let dropAfter = false;
		const phase = request.url.endsWith("/connect") ? "connect" : "complete";
		const fault = state.faults.findIndex((candidate) => candidate.phase === phase);
		if (fault >= 0) {
			const [{ run }] = state.faults.splice(fault, 1);
			const outcome = await run(request, response, { text, state });
			if (outcome === true) return;
			dropAfter = outcome === "commit-then-drop" || outcome === "lease-then-truncate";
		}
		if (request.method !== (phase === "connect" ? "GET" : "POST") || request.headers.authorization !== "Bearer " + token) return send(401, errorBody("unauthenticated", "Crane authentication required"));
		state.seenAt = Date.now();
		if (phase === "connect") {
			state.connects++;
			response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
			response.write(JSON.stringify({ type: "hello", heartbeatMs: 1000 }) + "\n");
			if (dropAfter) {
				const line = lease();
				response.write(line.slice(0, Math.floor(line.length / 2)));
				await wait(30);

				return response.socket.destroy();
			}
			streams.add(response);
			const heartbeat = setInterval(() => {
				state.seenAt = Date.now();
				response.write(JSON.stringify({ type: "ping" }) + "\n");
			}, 1000);
			response.on("close", () => {
				clearInterval(heartbeat);
				streams.delete(response);
			});
			pump();

			return;
		}
		const id = /^\/api\/v1\/crane\/deliveries\/([0-9a-f-]{36})\/complete$/.exec(request.url)?.[1];
		let input;
		try {
			input = JSON.parse(text);
		} catch {}
		const valid = input && /^[a-f0-9]{64}$/.test(input.leaseToken ?? "") && input.result && (typeof input.result.status === "number" || input.result.networkError === "local_delivery_failed");
		if (!valid || !id) return send(400, errorBody("invalid_input", "Check the delivery result"));
		const lease = state.leases.get(id);
		if (!lease || lease.leaseToken !== input.leaseToken || lease.expires <= Date.now()) return send(409, errorBody("stale_delivery", "Delivery lease is no longer active"));
		const serialized = JSON.stringify(input.result);
		if (lease.result !== undefined && lease.result !== serialized) return send(409, errorBody("delivery_result_changed", "Delivery result was already reported"));
		lease.result = serialized;
		state.acks.push({ id, result: input.result });
		if (dropAfter) return request.socket.destroy();
		response.writeHead(204, { "cache-control": "no-store" }).end();
	});
	const open = async (listenPort) => {
		server.listen(listenPort, "127.0.0.1");
		await once(server, "listening");
	};
	await open(port);
	const close = async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	};

	return { state, enqueue, port: () => server.address().port, close, reopen: (listenPort) => open(listenPort), server };
}

/** A private receiver the Crane delivers to. `handler` may delay or fail; every request is recorded. */
export async function receiver(handler = (_request, response) => response.writeHead(200, { "content-type": "text/plain" }).end("ok")) {
	const calls = [];
	const server = createServer(async (request, response) => {
		const parts = [];
		for await (const chunk of request) parts.push(chunk);
		calls.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(parts) });
		await handler(request, response, calls.length);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");

	return {
		calls,
		port: () => server.address().port,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

export async function until(condition, timeout = 8000) {
	const limit = Date.now() + timeout;
	while (!(await condition())) {
		if (Date.now() > limit) throw Error("timed out waiting for condition");
		await wait(15);
	}
}
