import { expect, it } from "bun:test";
import { startCpuProfile } from "@oh-my-pi/pi-coding-agent/debug/profiler";

// Regression (oven-sh/bun#1702): `node:v8` `setFlagsFromString` throws on Bun; the profiler must not call it.
it("starts and stops a CPU profile under Bun", async () => {
	const session = await startCpuProfile();
	let acc = 0;
	for (let i = 0; i < 10_000; i++) acc += i;
	expect(acc).toBeGreaterThan(0);

	const profile = await session.stop();
	expect((JSON.parse(profile.data) as { nodes: unknown[] }).nodes.length).toBeGreaterThan(0);
	expect(profile.markdown.length).toBeGreaterThan(0);
});
