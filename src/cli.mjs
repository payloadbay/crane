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
	console.log("payloadbay-runner: deliver Payload Bay webhooks to a private local receiver.\n\nConfiguration is environment only: PAYLOADBAY_URL, PAYLOADBAY_RUNNER_TOKEN and either PAYLOADBAY_RUNNER_TARGET\nor one PAYLOADBAY_RUNNER_TARGET_<KEY> per Runner key (with PAYLOADBAY_RUNNER_BASE_URL for paths) are required. See https://github.com/payloadbay/runner#run\n\nUsage: payloadbay-runner [--help | --version]");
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
	const reasons = {
		runner_authorization_denied: "Runner stopped: Payload Bay rejected the credential.",
		runner_targets_required: "Runner stopped: this credential serves several targets. Set PAYLOADBAY_RUNNER_TARGET_<KEY> for each Runner key.",
	};
	console.error(reasons[error.message] ?? "Runner stopped. Check configuration and destination authorization.");
	process.exitCode = 1;
}
