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
	console.log("crane: deliver Payload Bay webhooks to a private local receiver.\n\nConfiguration is environment only: PAYLOADBAY_URL, PAYLOADBAY_CRANE_TARGET and PAYLOADBAY_CRANE_TOKEN\nare required. See https://github.com/payloadbay/runner#run\n\nUsage: crane [--help | --version]");
	process.exit(0);
}

const stop = new AbortController();
let signals = 0;
for (const event of ["SIGINT", "SIGTERM"])
	process.on(event, () => {
		// The first signal drains the delivery in flight; a second one exits at once.
		if (++signals > 1) process.exit(130);
		console.log("Crane stopping after the delivery in flight.");
		stop.abort();
	});

const log = (event) => console.log("crane: " + event.replaceAll("_", " "));
try {
	const config = configuration(process.env);
	console.log("Crane started. Target and credentials are omitted from logs.");
	await runLoop(config, stop.signal, { log });
	console.log("Crane stopped.");
} catch (error) {
	console.error(error.message === "crane_authorization_denied" ? "Crane stopped: Payload Bay rejected the credential." : "Crane stopped. Check configuration and destination authorization.");
	process.exitCode = 1;
}
