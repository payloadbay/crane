// Fail when the statement coverage of a Go cover profile is below a minimum.
// Usage: node scripts/release/coverage.mjs <coverage.out> <minimum percent> [package prefix]
//
// cmd/crane is tested by running the built binary (signals, exit codes), which a cover profile cannot see, so CI
// measures the agent package itself with the prefix github.com/payloadbay/crane/internal/.
import { readFileSync } from "node:fs";

const [file, minimum, prefix = ""] = process.argv.slice(2);
let total = 0;
let covered = 0;
for (const line of readFileSync(file, "utf8").split("\n").slice(1)) {
	const match = /^(\S+):\S+ (\d+) (\d+)$/.exec(line);
	if (!match || !match[1].startsWith(prefix)) continue;
	total += Number(match[2]);
	if (Number(match[3]) > 0) covered += Number(match[2]);
}
const percent = total ? (covered / total) * 100 : 0;
console.log(`coverage: ${percent.toFixed(1)}% of statements${prefix ? " in " + prefix : ""} (minimum ${minimum}%)`);
if (percent < Number(minimum)) process.exit(1);
