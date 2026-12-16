/**
 * Child process for lease-probe backoff tests: prints `ready`, waits for one
 * stdin line (the parent's start barrier), runs `probeDaemon` for a capability
 * `upgrades` times with a child-unique capability key, and prints one JSON
 * line per probe: `{ probe: <i>, upgrades: <daemon upgrade request count> }`.
 * `upgrades` is negative: the child only prints `{ probe: <i>, ready: true }`
 * after probe `-upgrades` to signal the parent that the dial phase is done.
 */
import { probeDaemon } from "../../src/daemon/client";

const argIndex = process.argv.indexOf("--capability") + 1;
const capability = { kind: process.argv[argIndex] ?? "test-capability", version: 1 };
const upgrades = Number.parseInt(process.argv[process.argv.indexOf("--upgrades") + 1] ?? "1", 10);
const dialsOnly = upgrades < 0;

process.stdout.write("ready\n");
for await (const _line of console) break;
for (let probe = 1; probe <= Math.abs(upgrades); probe++) {
	const client = await probeDaemon({ strict: true, capability });
	process.stdout.write(
		JSON.stringify({ probe, upgrades: dialsOnly ? 0 : daemonUpgradeCount(), ready: dialsOnly && probe === Math.abs(upgrades) }) + "\n",
	);
}
process.exit(0);

// This file is executed standalone; the real count comes from the main-process harness.
declare function daemonUpgradeCount(): number;
