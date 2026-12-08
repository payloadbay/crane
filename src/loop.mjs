import { setTimeout as delay } from "node:timers/promises";
import { runOnce } from "./agent.mjs";

/** Exponential backoff with full jitter, capped. Attempt 1 waits up to base, attempt 2 up to 2x base, and so on. */
export function backoff(attempt, base, maximum, random = Math.random) {
	return Math.floor(random() * Math.min(maximum, base * 2 ** Math.max(0, attempt - 1)));
}

const pause = (ms, signal) => delay(ms, undefined, { signal }).catch(() => {});

/** Failures that end the Runner instead of being retried: the operator has to change the credential or the configuration. */
const permanent = new Set(["runner_authorization_denied"]);

/**
 * Poll Core until `stop` fires. Polling is the connection: every claim, idle or not, tells Core this Runner is
 * connected, so an idle result waits `pollIntervalMs` and a failure backs off before trying again.
 *
 * `concurrency` loops poll side by side with the same token, so a slow local receiver holds up one loop and the
 * others keep claiming deliveries for the other targets.
 *
 * Stopping is graceful. `stop` ends the loop after the delivery in flight (if any) has been reported; if that
 * takes longer than `graceMs`, the delivery is cancelled without claiming success and its lease is left to expire.
 * A rejected credential is permanent and ends every loop with an error instead of retrying.
 */
export async function runLoop(config, stop, { log = () => {}, run = runOnce, sleep = pause } = {}) {
	const hard = new AbortController();
	let timer;
	const begin = () => {
		timer = setTimeout(() => hard.abort(), config.graceMs);
		timer.unref();
	};
	if (stop.aborted) return;
	// One loop failing permanently stops the others too.
	const halt = new AbortController();
	const stopping = AbortSignal.any([stop, halt.signal]);
	stop.addEventListener("abort", begin, { once: true });
	try {
		await Promise.all(
			Array.from({ length: config.concurrency ?? 1 }, () =>
				poll(config, stopping, hard.signal, { log, run, sleep }).catch((error) => {
					halt.abort();
					throw error;
				}),
			),
		);
	} finally {
		clearTimeout(timer);
		stop.removeEventListener("abort", begin);
	}
}

async function poll(config, stop, hard, { log, run, sleep }) {
	let failures = 0;
	while (!stop.aborted) {
		let wait = config.pollIntervalMs;
		try {
			const result = await run(config, hard);
			failures = 0;
			if (result.state === "reported" || result.state === "lease_lost") {
				log(result.state === "reported" ? "delivery_reported" : "delivery_lease_lost");
				wait = 0;
			}
		} catch (error) {
			if (permanent.has(error.message)) throw error;
			if (hard.aborted) break;
			failures++;
			wait = backoff(failures, config.pollIntervalMs, config.maxBackoffMs);
			log("transport_unavailable");
		}
		if (wait && !stop.aborted) await sleep(wait, stop);
	}
}
