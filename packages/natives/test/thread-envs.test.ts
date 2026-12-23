import { describe, expect, test } from "bun:test";
import * as path from "node:path";
// Side-effect import: loads the addon, so `nativeAddonStatus()` names the file this process opened.
import "../native/index.js";
import { nativeAddonStatus } from "../native/loader-state.js";
import { spawnText } from "./helpers/tnatives1";

const PROBE = path.join(import.meta.dir, "fixtures", "thread-envs-probe.ts");
const TIMEOUT_MS = 30_000;

/** The JSON line `thread-envs-probe.ts` prints for `scenario`, run in its own process over this process's addon. */
async function probe(scenario: "interned" | "flush"): Promise<unknown> {
	const addon = nativeAddonStatus()?.path;
	if (!addon) throw new Error("the addon did not load");
	const { stdout, stderr, exitCode } = await spawnText([process.execPath, PROBE, addon, scenario], {
		killAfterMs: TIMEOUT_MS - 5_000,
	});
	if (exitCode !== 0) throw new Error(`probe exited with ${exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
	return JSON.parse(stdout);
}

// Needs this PR's rust; PR CI loads main's newest or the published natives build.
describe.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")("three envs of the addon on one thread", () => {
	test(
		"a count builds its env's interned keys without running JS, so no count in another env can cut in",
		async () => {
			// Were the build to run the setter, the third env's count would replace the cached table mid-build, and
			// the process could crash on a table reference deleted twice.
			expect(await probe("interned")).toEqual({ outer: 2, setterCalls: 0 });
		},
		TIMEOUT_MS,
	);

	test(
		"a send survives a queueMicrotask getter that installs another env's flush functions meanwhile",
		async () => {
			// Two getter reads, the third env's inside the second's. An install that keeps the cache borrowed across
			// the getter aborts the process; one that reads the old entry before it deletes its references twice.
			expect(await probe("flush")).toEqual({ received: ["first", "second", "third"], getterCalls: 2 });
		},
		TIMEOUT_MS,
	);
});
