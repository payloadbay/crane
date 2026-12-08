#!/usr/bin/env node
import { configuration } from "./agent.mjs";
import { runLoop } from "./loop.mjs";
import manifest from "../package.json" with { type: "json" };

const [flag] = process.argv.slice(2);
if (flag === "--version" || flag === "-v") {
	// The release workflow stamps the version from the tag; a checkout reports "development".
	console.log(manifest.version ?? "development");
	process.exit(0);
}
if (flag === "--help" || flag === "-h") {
	console.log("payloadbay-runner: deliver Payload Bay webhooks to a private local receiver.\n\nConfiguration is environment only: PAYLOADBAY_URL and PAYLOADBAY_RUNNER_TOKEN are required. Each target's local URL\nis set in Payload Bay; PAYLOADBAY_RUNNER_TARGET is used for a target without one, and PAYLOADBAY_RUNNER_ALLOW\noptionally limits the origins Payload Bay may name. See https://github.com/payloadbay/runner#run\n\nUsage: payloadbay-runner [--help | --version]");
	process.exit(0);
}

const stop = new AbortController();
let signals = 0;
for (const event of ["SIGINT", "SIGTERM"])
	process.on(event, () => {
		// The first signal drains the delivery in flight; a second one exits at once.
		if (++signals > 1) process.exit(130);
		console.log("Runner stopping after the delivery in flight.");
		stop.abort();
	});

const log = (event) => console.log("runner: " + event.replaceAll("_", " "));
try {
	const config = configuration(process.env);
	console.log("Runner started. Target and credentials are omitted from logs.");
	await runLoop(config, stop.signal, { log });
	console.log("Runner stopped.");
} catch (error) {
	console.error(error.message === "runner_authorization_denied" ? "Runner stopped: Payload Bay rejected the credential." : "Runner stopped. Check configuration and destination authorization.");
	process.exitCode = 1;
}
