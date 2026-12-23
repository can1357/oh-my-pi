// Run: bun test ./packages/coding-agent/bench/task-policy.bench.ts
import { afterEach, test, vi } from "bun:test";
import { resolveEffectiveSubagentPolicy, type StructuredSubagentRequest } from "../src/task/structured-subagent";
import { mockDiscovery, taskSession, testAgent } from "../test/helpers/Ucodingagen10";

afterEach(() => {
	vi.restoreAllMocks();
});

for (const width of [20, 100]) {
	for (const configured of [false, true]) {
		test(`policy preflight: ${width} spawns, ${configured ? width : 0} configured agents`, async () => {
			const agents = Array.from({ length: width }, (_, index) => testAgent(`worker-${index}`));
			mockDiscovery(agents);
			const entries = (value: unknown) => Object.fromEntries(agents.map(agent => [agent.name, value]));
			const config = configured
				? {
						"task.agentServiceTierOverrides": entries("priority"),
						"task.agentCompactionThresholdOverrides": entries("80%"),
						"task.agentCacheRetentionOverrides": entries("short"),
						"task.agentAccountPools": entries({ mock: ["alpha", "beta"] }),
					}
				: {};
			const times: number[] = [];
			// Include the first lookup on fresh settings, but exclude session construction and disk discovery.
			for (let sample = -3; sample < 15; sample++) {
				const session = taskSession(config);
				const calls: StructuredSubagentRequest[] = agents.map(({ name }) => ({
					session,
					invocationKind: "task",
					agent: name,
					assignment: "Inspect the target.",
				}));
				const start = Bun.nanoseconds();
				const policies = await Promise.all(calls.map(resolveEffectiveSubagentPolicy));
				const elapsed = (Bun.nanoseconds() - start) / 1e6;
				if (sample >= 0) times.push(elapsed);
				for (const [index, policy] of policies.entries()) {
					if (
						policy.agentName !== agents[index].name ||
						policy.serviceTierOverride !== (configured ? "priority" : undefined) ||
						policy.cacheRetentionOverride !== (configured ? "short" : undefined) ||
						policy.compactionThresholdOverride?.thresholdPercent !== (configured ? 80 : undefined) ||
						policy.oauthAccountPools?.mock?.[1] !== (configured ? "beta" : undefined)
					) {
						throw new Error(`Unexpected policy for ${policy.agentName}`);
					}
				}
			}
			times.sort((a, b) => a - b);
			const median = times[Math.floor(times.length / 2)];
			console.log(`width=${width} configured=${configured} median_ms=${median.toFixed(3)}`);
		});
	}
}
