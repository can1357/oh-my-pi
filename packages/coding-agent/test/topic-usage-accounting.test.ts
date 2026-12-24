import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	authStorage?.close();
	session = undefined;
	authStorage = undefined;
});

/** A session with seven prompts; the next turn makes enough for a grouping. The model gives `replies` in turn. */
async function createSession({
	signedIn = true,
	replies = [{ content: ["done"] }],
	settings = {},
}: {
	signedIn?: boolean;
	replies?: MockResponse[];
	settings?: Record<string, unknown>;
} = {}): Promise<AgentSession> {
	authStorage = await AuthStorage.create(":memory:");
	if (signedIn) authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const sessionManager = SessionManager.inMemory();
	for (let i = 1; i < 8; i++) {
		sessionManager.appendMessage({ role: "user", content: `prompt ${i}`, attribution: "user", timestamp: i });
	}
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: createMockModel({ responses: replies }).stream,
		}),
		sessionManager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			modelRoles: { tiny: `${model.provider}/${model.id}` },
			...settings,
		}),
		modelRegistry: new ModelRegistry(authStorage),
	});
	return session;
}

const USAGE: ai.Usage = {
	input: 900,
	output: 12,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 912,
	cost: { input: 0.0004, output: 0.0006, cacheRead: 0, cacheWrite: 0, total: 0.001 },
};

describe("chat topic requests", () => {
	it("groups at the end of a turn with the tiny role and books what it cost", async () => {
		const target = await createSession();
		const request = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue({ ...createAssistantMessage("1-8 Login page"), usage: USAGE });
		const grouped = Promise.withResolvers<void>();
		target.topics.subscribe(grouped.resolve);
		target.topics.setWanted(true);
		const spent = target.costGate.spent;

		await target.prompt("prompt 8");
		await grouped.promise;

		const names = target.topics.names();
		expect(
			target.sessionManager.getBranch().map(entry => entry.type === "message" && names.of(entry.message)),
		).toContain("Login page");
		expect(request).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(request.mock.calls[0]?.[1].messages)).toContain("[8] prompt 8");
		expect(target.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "model_usage", purpose: "topics", role: "tiny", usage: USAGE }),
		);
		expect(target.costGate.spent - spent).toBeGreaterThanOrEqual(USAGE.cost.total);
	});

	it("asks only once the turn has settled, and leaves the leaf where the turn left it", async () => {
		const target = await createSession({
			replies: [{ content: [], stopReason: "stop" }, { content: ["done after a retry"] }],
		});
		const pending = Promise.withResolvers<ai.AssistantMessage>();
		const request = vi.spyOn(ai, "completeSimple").mockReturnValue(pending.promise);
		const grouped = Promise.withResolvers<void>();
		target.topics.subscribe(grouped.resolve);
		target.topics.setWanted(true);

		const repliesWhenAsked: string[] = [];
		request.mockImplementation(() => {
			repliesWhenAsked.push(JSON.stringify(target.messages.at(-1)));
			return pending.promise;
		});
		await target.prompt("prompt 8");
		await target.waitForIdle();
		expect(repliesWhenAsked).toEqual([expect.stringContaining("done after a retry")]);
		const leaf = target.sessionManager.getLeafId();
		const spent = target.sessionManager.getUsageStatistics().cost;
		pending.resolve({ ...createAssistantMessage("1-8 Login page"), usage: USAGE });
		await grouped.promise;

		const usage = target.sessionManager
			.getEntries()
			.find(entry => entry.type === "model_usage" && entry.purpose === "topics");
		expect(usage).toMatchObject({ role: "tiny", usage: USAGE });
		// The reply is not kept: it can hold text the redaction of the names took out.
		expect(JSON.stringify(usage)).not.toContain("Login page");
		expect(target.sessionManager.getUsageStatistics().cost - spent).toBeCloseTo(USAGE.cost.total, 9);
		expect(target.sessionManager.getLeafId()).toBe(leaf);
	});

	it("books nothing in a new session for a request the previous one started", async () => {
		const target = await createSession();
		const pending = Promise.withResolvers<ai.AssistantMessage>();
		const request = vi.spyOn(ai, "completeSimple").mockReturnValue(pending.promise);
		target.topics.setWanted(true);
		await target.prompt("prompt 8");
		await target.waitForIdle();
		expect(request).toHaveBeenCalledTimes(1);

		await target.newSession();
		pending.resolve({ ...createAssistantMessage("1-8 Login page"), usage: USAGE });
		await target.topics.update();

		expect(target.sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toEqual([]);
	});

	it("leaves a provider with an in-flight limit to the conversation", async () => {
		const target = await createSession({ settings: { "providers.maxInFlightRequests": { anthropic: 1 } } });
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-8 Login page"));
		target.topics.setWanted(true);
		await target.prompt("prompt 8");
		await target.waitForIdle();
		await target.topics.update();

		expect(request).not.toHaveBeenCalled();
	});

	it("tries no further model once a failed one spent the rest of the cost cap", async () => {
		const target = await createSession({
			settings: {
				"session.maxCost": USAGE.cost.total,
				modelRoles: { tiny: "anthropic/claude-haiku-4-5" },
			},
		});
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			...createAssistantMessage(""),
			stopReason: "error",
			errorMessage: "400 invalid request",
			usage: USAGE,
		});
		target.topics.setWanted(true);
		await target.prompt("prompt 8");
		await target.waitForIdle();
		await target.topics.update();

		expect(request.mock.calls.map(([model]) => model.id)).toEqual(["claude-haiku-4-5"]);
	});

	it("makes no topics and shows no error when no model can be used", async () => {
		const target = await createSession({ signedIn: false });
		const request = vi.spyOn(ai, "completeSimple");
		const notices: string[] = [];
		target.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		target.sessionManager.appendMessage({
			role: "user",
			content: "prompt 8",
			attribution: "user",
			timestamp: 8,
		});
		target.topics.setWanted(true);
		await target.topics.update();

		expect(request).not.toHaveBeenCalled();
		expect(target.sessionManager.getEntries().some(entry => entry.type === "topics")).toBe(false);
		expect(notices).toEqual([]);
	});
});
