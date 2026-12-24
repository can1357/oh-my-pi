/**
 * `task.agentPrewalkAuto`: at spawn the native judge decides once whether the subagent
 * hands off at its first edit. The judge is the real TypeSafe client against a stubbed
 * `fetch`; the child is a real session on mock models.
 */
import { describe, expect, it, type Mock, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import {
	mockPrewalkModels,
	prewalkPlanner,
	prewalkTarget,
	quietWorkerSettings,
	useMockWorkspace,
} from "../helpers/Ucodingagen10";

const MOCK_API_SOURCE = "test/executor-prewalk-auto";
const ASSIGNMENT = "trace the sync engine, then fix the stale cursor";
const workspace = useMockWorkspace("omp-prewalk-auto-spawn-", MOCK_API_SOURCE, { headless: true });

type Route = "prewalk" | "primary" | "direct";

/** Answer System One with `choice` at its calibrated probabilities, recording each judged state. */
function stubJudge(choice: Route, probabilities: Record<Route, number>): Array<Record<string, string>> {
	const states: Array<Record<string, string>> = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			if (!String(input).endsWith("/v1/systemone") && !String(input).endsWith("/decisions"))
				throw new Error(`unexpected request: ${String(input)}`);
			const { state } = JSON.parse(String(init?.body)) as { state: Record<string, string> };
			states.push(state);
			const answer = { type: "choice", choice, probabilities, confidence: probabilities[choice] };
			const usage = { input_tokens: 8, output_tokens: 2 };
			return Response.json({ model: "jev", answers: { route: answer }, usage });
		}),
	);
	return states;
}

/** Ledger rows the auto-prewalk judgment billed, whichever outcome it chose. */
function autoPrewalkBills(ledger: Mock<SessionManager["appendModelUsage"]>): number {
	return ledger.mock.calls.filter(([usage]) => usage.purpose === "auto-prewalk").length;
}

/** Spawn the `task` agent on the planner and record which model served each child turn. */
async function spawn(routeOnly = false): Promise<{ exitCode: number; requests: string[] }> {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	authStorage.keys.setRuntime("typesafe", "ts-key");
	if (routeOnly) authStorage.keys.setRuntime("openrouter", "test-key");
	// Ambient provider keys must neither conjure another judge nor give the chain a candidate that reaches the network.
	const source = authStorage.keys.source.bind(authStorage.keys);
	vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
		provider === "mock" || provider === "typesafe" || (routeOnly && provider === "openrouter")
			? source(provider, sourceOptions)
			: undefined,
	);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	const { requests, sourceSelector, targetSelector } = mockPrewalkModels(modelRegistry, cwd, routeOnly, "auto");

	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: {
				name: "task",
				description: "test",
				systemPrompt: "test",
				tools: ["read", "write", "todo"],
				source: "bundled",
			},
			task: ASSIGNMENT,
			assignment: ASSIGNMENT,
			index: 0,
			id: "Judged",
			outputSchema: {},
			modelOverride: `${sourceSelector}:medium`,
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"task.agentPrewalkAuto": { task: `${targetSelector}:${routeOnly ? "medium" : "high"}` },
				modelRoles: { default: sourceSelector, judge: "typesafe/jev-1.14.0" },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode, JSON.stringify(result)).toBe(0);
		return {
			exitCode: result.exitCode,
			requests: requests.map(model => (routeOnly ? formatModelStringWithRouting(model) : model.id)),
		};
	} finally {
		authStorage.close();
	}
}

describe("runSubprocess auto-prewalk through a real child session", () => {
	it("hands off to the target after the first write when the judge picks prewalk", async () => {
		const judged = stubJudge("prewalk", { prewalk: 0.9, primary: 0.07, direct: 0.03 });
		const ledger = vi.spyOn(SessionManager.prototype, "appendModelUsage");
		const { exitCode, requests } = await spawn();
		expect(exitCode).toBe(0);
		expect(requests).toEqual([prewalkPlanner, prewalkPlanner, prewalkTarget]);
		expect(judged).toHaveLength(1);
		expect(judged[0]!.request).toContain(ASSIGNMENT);
		expect(autoPrewalkBills(ledger)).toBe(1);
	}, 30_000);

	it("hands off a route-only subagent when the automatic judge picks prewalk", async () => {
		const judged = stubJudge("prewalk", { prewalk: 0.9, primary: 0.07, direct: 0.03 });
		const journal = vi.spyOn(SessionManager.prototype, "appendModelChange");

		const { exitCode, requests } = await spawn(true);

		expect(exitCode).toBe(0);
		expect(judged).toHaveLength(1);
		expect(requests).toEqual([
			"openrouter/z-ai/glm-4.7@cerebras",
			"openrouter/z-ai/glm-4.7@cerebras",
			"openrouter/z-ai/glm-4.7@sambanova",
		]);
		expect(
			journal.mock.calls.some(
				([model, role]) => model === "openrouter/z-ai/glm-4.7@sambanova" && role === "prewalk",
			),
		).toBe(true);
	}, 30_000);

	it("stays on the planning model when the judge picks primary", async () => {
		const judged = stubJudge("primary", { prewalk: 0.1, primary: 0.8, direct: 0.1 });
		const ledger = vi.spyOn(SessionManager.prototype, "appendModelUsage");
		const effortWrites = vi.spyOn(SessionManager.prototype, "appendThinkingLevelChange");
		const { exitCode, requests } = await spawn();
		expect(exitCode).toBe(0);
		expect(judged).toHaveLength(1);
		expect(requests.length).toBeGreaterThan(0);
		expect(requests.every(model => model === prewalkPlanner)).toBe(true);
		// An unarmed judgment is still a billed judgment.
		expect(autoPrewalkBills(ledger)).toBe(1);
		// The billed judgment must not make the fresh child look resumed: the SDK still persists its starting effort.
		expect(effortWrites).toHaveBeenCalled();
	}, 30_000);
});
