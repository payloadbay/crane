const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const forbiddenHeaders = new Set(["host", "connection", "content-length", "transfer-encoding", "upgrade", "proxy-authorization", "proxy-authenticate", "trailer", "te", "keep-alive", "x-payloadbay-delivery-id"]);
const maximumBody = 1048576;

const targetVariable = /^PAYLOADBAY_RUNNER_TARGET_([A-Za-z0-9_-]{1,64})$/;
const healthVariable = /^PAYLOADBAY_RUNNER_HEALTH_([A-Za-z0-9_-]{1,64})$/;

/** A local http(s) URL without credentials or fragment; a path is resolved against the base URL. */
function localUrl(value, base, error) {
	let url;
	try {
		if (value.startsWith("/")) {
			if (!base) throw Error("runner_base_url_required");
			url = new URL(value, base);
		} else url = new URL(value);
	} catch (cause) {
		if (cause.message === "runner_base_url_required") throw cause;
		throw Error(error);
	}
	if (!["http:", "https:"].includes(url.protocol)) throw Error(error);
	if (url.username || url.password || url.hash) throw Error("url_credentials_or_fragment_not_allowed");

	return url.href;
}

/**
 * The local routes, all chosen by the operator. `PAYLOADBAY_RUNNER_TARGET` alone serves a single-target credential;
 * `PAYLOADBAY_RUNNER_TARGET_<KEY>` serves the target whose Runner key is `<key>` (the suffix in lower case), each
 * an absolute URL or a path against `PAYLOADBAY_RUNNER_BASE_URL`. Core only ever names a key, never an address.
 */
function routes(environment) {
	const base = environment.PAYLOADBAY_RUNNER_BASE_URL ? localUrl(environment.PAYLOADBAY_RUNNER_BASE_URL, undefined, "base_url_http_required") : undefined;
	const keyed = new Map();
	for (const [name, value] of Object.entries(environment)) {
		const key = targetVariable.exec(name)?.[1]?.toLowerCase();
		if (!key || value === undefined || value === "") continue;
		if (keyed.has(key)) throw Error("duplicate_target_key");
		keyed.set(key, { key, target: localUrl(value, base, "target_http_required") });
	}
	for (const [name, value] of Object.entries(environment)) {
		const key = healthVariable.exec(name)?.[1]?.toLowerCase();
		if (!key || value === undefined || value === "") continue;
		if (!keyed.has(key)) throw Error("health_without_target");
		keyed.get(key).health = localUrl(value, base, "health_http_required");
	}
	if (keyed.size > 64) throw Error("too_many_targets");
	const fallback = environment.PAYLOADBAY_RUNNER_TARGET ? localUrl(environment.PAYLOADBAY_RUNNER_TARGET, base, "target_http_required") : undefined;
	if (!fallback && !keyed.size) throw Error("target_http_required");

	return { target: fallback, routes: [...keyed.values()].sort((a, b) => a.key.localeCompare(b.key)) };
}

export function configuration(environment) {
	const server = new URL(environment.PAYLOADBAY_URL);
	if (server.protocol !== "https:" && !(server.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(server.hostname))) throw Error("server_https_required");
	if (server.username || server.password || server.hash) throw Error("url_credentials_or_fragment_not_allowed");
	if (server.pathname !== "/" || server.search) throw Error("server_origin_required");
	const local = routes(environment);
	const token = environment.PAYLOADBAY_RUNNER_TOKEN;
	if (!token || token.length < 32 || token.length > 4096 || /[\r\n]/.test(token)) throw Error("runner_token_required");

	return {
		server: server.origin,
		...local,
		token,
		timeoutMs: integer(environment, "PAYLOADBAY_RUNNER_TIMEOUT_MS", 15000, 1000, 60000),
		pollIntervalMs: integer(environment, "PAYLOADBAY_RUNNER_POLL_INTERVAL_MS", 2000, 250, 10000),
		maxBackoffMs: integer(environment, "PAYLOADBAY_RUNNER_MAX_BACKOFF_MS", 10000, 1000, 10000),
		graceMs: integer(environment, "PAYLOADBAY_RUNNER_GRACE_MS", 10000, 0, 120000),
	};
}

function integer(environment, name, fallback, minimum, maximum) {
	const raw = environment[name];
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	if (!/^[0-9]+$/.test(raw) || value < minimum || value > maximum) throw Error(name.toLowerCase() + "_out_of_range");

	return value;
}

async function boundedBody(response, maximum, signal) {
	const reader = response.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const parts = [];
	let size = 0;
	try {
		for (;;) {
			if (signal.aborted) throw Error("cancelled");
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maximum) throw Error("response_too_large");
			parts.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
	}

	return Buffer.concat(parts);
}

function deliveryEnvelope(input) {
	if (!input || typeof input !== "object" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id ?? "") || typeof input.leaseToken !== "string" || input.leaseToken.length < 16 || input.leaseToken.length > 4096) throw Error("invalid_delivery");
	if (!methods.has(input.method) || typeof input.bodyBase64 !== "string" || input.bodyBase64.length > Math.ceil(maximumBody / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.bodyBase64)) throw Error("invalid_request");
	if (!/^[a-f0-9]{64}$/.test(input.idempotencyKey ?? "")) throw Error("invalid_idempotency_key");
	const body = Buffer.from(input.bodyBase64, "base64");
	if (body.length > maximumBody || (["GET", "HEAD"].includes(input.method) && body.length)) throw Error("invalid_body");
	if (!input.headers || typeof input.headers !== "object" || Array.isArray(input.headers)) throw Error("invalid_headers");
	const headers = new Headers();
	let headerBytes = 0;
	for (const [name, value] of Object.entries(input.headers)) {
		if (typeof value !== "string") throw Error("invalid_headers");
		headerBytes += Buffer.byteLength(name) + Buffer.byteLength(value);
		if (headerBytes > 16384) throw Error("headers_too_large");
		if (!forbiddenHeaders.has(name.toLowerCase())) headers.set(name, value);
	}
	headers.set("x-payloadbay-delivery-id", input.idempotencyKey);
	const remaining = Date.parse(input.leaseExpiresAt) - Date.now();
	if (!Number.isFinite(remaining) || remaining < 1000) throw Error("lease_expired");

	// `target` is a Runner key, never an address: anything else is ignored, so an envelope can never pick a URL.
	const key = typeof input.target === "string" && /^[a-z0-9_-]{1,64}$/.test(input.target) ? input.target : undefined;

	return { id: input.id, leaseToken: input.leaseToken, key, method: input.method, body, headers, remaining, deadline: Date.now() + remaining };
}

/**
 * The local URL for a delivery. A keyed claim only accepts deliveries for its own key; a keyless claim (a
 * single-target credential) sends to `PAYLOADBAY_RUNNER_TARGET`, or to the route of the key the envelope names.
 */
function localTarget(config, route, delivery) {
	if (route) {
		if (delivery.key !== route.key) throw Error("unknown_target_key");

		return route.target;
	}
	if (delivery.key) {
		const keyed = config.routes?.find((candidate) => candidate.key === delivery.key);
		if (keyed) return keyed.target;
	}
	if (config.target) return config.target;
	throw Error("unknown_target_key");
}

/** Whether a key's local health URL answers 2xx. A key without one is always ready. */
export async function routeReady(route, signal = new AbortController().signal) {
	if (!route?.health) return true;
	try {
		const response = await fetch(route.health, { method: "GET", redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
		await response.body?.cancel();

		return response.status >= 200 && response.status < 300;
	} catch {
		return false;
	}
}

/**
 * Claim and deliver one request. With a `route`, the claim names only that key, so Core hands out only its
 * deliveries and refreshes only its target's presence; a key whose local health check fails is not claimed at all.
 */
export async function runOnce(config, signal = new AbortController().signal, route = undefined) {
	if (route && !(await routeReady(route, signal))) return { state: "unready" };
	const transportSignal = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
	const claim = await fetch(config.server + "/api/v1/runner/claim", {
		method: "POST",
		headers: { authorization: "Bearer " + config.token, ...(route ? { "content-type": "application/json" } : {}) },
		...(route ? { body: JSON.stringify({ targets: [route.key] }) } : {}),
		redirect: "error",
		signal: transportSignal,
	});
	if (claim.status === 204) return { state: "idle" };
	if (claim.status === 400 || claim.status === 403) {
		const code = await errorCode(claim, transportSignal);
		// A key that is not (yet) bound only stops that key; a binding can be added later without a new token.
		if (code === "runner_target_not_bound") throw Error("runner_target_not_bound");
		if (code === "runner_targets_required") throw Error("runner_targets_required");
	}
	if (claim.status === 401 || claim.status === 403) throw Error("runner_authorization_denied");
	if (!claim.ok) throw Error("claim_unavailable");
	const envelope = JSON.parse((await boundedBody(claim, 1500000, transportSignal)).toString("utf8"));
	let delivery;
	let target;
	try {
		delivery = deliveryEnvelope(envelope);
		target = localTarget(config, route, delivery);
	} catch (error) {
		await refuse(config, envelope, signal);
		throw error;
	}

	const localSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(config.timeoutMs, delivery.remaining - 500)))]);
	let result;
	try {
		const response = await fetch(target, { method: delivery.method, headers: delivery.headers, ...(delivery.body.length ? { body: delivery.body } : {}), redirect: "manual", signal: localSignal });
		const body = await boundedBody(response, 65536, localSignal);
		result = { status: response.status, bodyBase64: body.toString("base64"), contentType: (response.headers.get("content-type") ?? "").slice(0, 1024) };
	} catch {
		if (signal.aborted) throw Error("cancelled");
		result = { networkError: "local_delivery_failed" };
	}
	const outcome = await acknowledge(config, delivery, result, signal);

	return outcome === "committed" ? { state: "reported", deliveryId: delivery.id, status: result.status } : { state: "lease_lost", deliveryId: delivery.id };
}

async function errorCode(response, signal) {
	try {
		return JSON.parse((await boundedBody(response, 16384, signal)).toString("utf8"))?.error?.code;
	} catch {
		return undefined;
	}
}

/**
 * A delivery the Runner will not hand to the receiver (malformed, oversized, expired lease) is reported as
 * local_delivery_failed within its lease, so Core fails over at once instead of waiting for the lease to expire.
 * Only possible when the envelope carries a usable id and lease token; best effort, never throws.
 */
async function refuse(config, envelope, signal) {
	const id = envelope?.id;
	const leaseToken = envelope?.leaseToken;
	if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || typeof leaseToken !== "string" || leaseToken.length < 16 || leaseToken.length > 4096) return;
	const left = Date.parse(envelope.leaseExpiresAt) - Date.now();
	const deadline = Date.now() + (Number.isFinite(left) ? Math.min(left, 30000) : 2000);
	try {
		await acknowledge(config, { id, leaseToken, deadline }, { networkError: "local_delivery_failed" }, signal);
	} catch {}
}

const retryable = new Set([408, 425, 429]);

function pauseFor(ms, signal) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
	});
}

/**
 * Report the result, retrying the identical report until the lease ends. Core accepts a repeat of the same report
 * (HTTP 204) and refuses anything else with 409 once the lease is stale, so a retry after a dropped connection can
 * never record a different outcome. Returns "committed" or "lease_lost" (Core refused: stale lease or invalid report);
 * throws when the lease ran out while Core stayed unreachable, or on a rejected credential.
 */
async function acknowledge(config, delivery, result, signal) {
	const url = config.server + "/api/v1/runner/deliveries/" + encodeURIComponent(delivery.id) + "/complete";
	const body = JSON.stringify({ leaseToken: delivery.leaseToken, result });
	for (let attempt = 1; ; attempt++) {
		const left = delivery.deadline - Date.now();
		if (left < 250) throw Error("acknowledgement_not_committed");
		try {
			const ack = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + config.token, "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(10000, left))]) });
			await ack.body?.cancel();
			if (ack.ok) return "committed";
			if (ack.status === 401 || ack.status === 403) throw Error("runner_authorization_denied");
			if (ack.status < 500 && !retryable.has(ack.status)) return "lease_lost";
		} catch (error) {
			if (error.message === "runner_authorization_denied") throw error;
			if (signal.aborted) throw Error("cancelled");
		}
		await pauseFor(Math.min(2000, 100 * 2 ** (attempt - 1), Math.max(0, delivery.deadline - Date.now() - 250)), signal);
		if (signal.aborted) throw Error("cancelled");
	}
}
