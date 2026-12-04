import { configuration } from "./agent.mjs";
import { runLoop } from "./loop.mjs";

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
