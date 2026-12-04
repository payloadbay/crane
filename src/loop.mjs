import { setTimeout as delay } from "node:timers/promises";
import { runOnce } from "./agent.mjs";

/** Exponential backoff with full jitter, capped. Attempt 1 waits up to base, attempt 2 up to 2x base, and so on. */
export function backoff(attempt, base, maximum, random = Math.random) {
	return Math.floor(random() * Math.min(maximum, base * 2 ** Math.max(0, attempt - 1)));
}

const pause = (ms, signal) => delay(ms, undefined, { signal }).catch(() => {});

/**
 * Poll Core until `stop` fires. Polling is the connection: every claim, idle or not, tells Core this Runner is
 * connected, so an idle result waits `pollIntervalMs` and a failure backs off before trying again.
 *
 * Stopping is graceful. `stop` ends the loop after the delivery in flight (if any) has been reported; if that
 * takes longer than `graceMs`, the delivery is cancelled without claiming success and its lease is left to expire.
 * A rejected credential is permanent and ends the loop with an error instead of retrying.
 */
export async function runLoop(config, stop, { log = () => {}, run = runOnce, sleep = pause } = {}) {
	const hard = new AbortController();
	let timer;
	const begin = () => {
		timer = setTimeout(() => hard.abort(), config.graceMs);
		timer.unref();
	};
	if (stop.aborted) return;
	stop.addEventListener("abort", begin, { once: true });
	let failures = 0;
	try {
		while (!stop.aborted) {
			let wait = config.pollIntervalMs;
			try {
				const result = await run(config, hard.signal);
				failures = 0;
				if (result.state === "reported" || result.state === "lease_lost") {
					log(result.state === "reported" ? "delivery_reported" : "delivery_lease_lost");
					wait = 0;
				}
			} catch (error) {
				if (error.message === "runner_authorization_denied") throw error;
				if (hard.signal.aborted) break;
				failures++;
				wait = backoff(failures, config.pollIntervalMs, config.maxBackoffMs);
				log("transport_unavailable");
			}
			if (wait && !stop.aborted) await sleep(wait, stop);
		}
	} finally {
		clearTimeout(timer);
		stop.removeEventListener("abort", begin);
	}
}
