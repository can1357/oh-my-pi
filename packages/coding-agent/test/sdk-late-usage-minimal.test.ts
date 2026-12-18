import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { kUsageLimitRequestProvider } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SOURCE = "sdk-late-usage-minimal-test";
const QUOTA_ERROR = "429 usage_limit_reached: You've reached your ChatGPT plan limit. Try again in ~9701 min.";
type TaggedMessage = AssistantMessage & { [kUsageLimitRequestProvider]?: string };

describe("SDK delayed quota error after a provider switch", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterCustomApis(SOURCE);
		await kit?.[Symbol.asyncDispose]();
	});

	/** Starts a session on `model` with Codex and Anthropic keys; `markReached` is stubbed and returned. */
	async function start(model: Model, retry: Record<string, unknown>) {
		registerMockApi(SOURCE);
		const settings = Settings.isolated({ ...retry, "compaction.enabled": false, "todo.enabled": false });
		kit = new LeanSessionKit("pi-sdk-late-usage-", {
			keys: ["openai-codex", "anthropic"],
			registry: (authStorage, modelsPath) =>
				new ModelRegistry(authStorage, modelsPath, { settings, cacheDbPath: ":memory:" }),
		});
		const session = await kit.start({ model, getApiKey: async () => "test-key", settings, cacheWarming: "off" });
		const mark = vi.spyOn(kit.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		return { session, mark };
	}

	it.each(["returned", "thrown"] as const)(
		"does not block the healthy fallback when the old request error is %s",
		async mode => {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const oldModel = createMockModel({
				provider: "openai-codex",
				id: `gpt-6.1-sol-sdk-late-${mode}`,
				handler: async () => {
					started.resolve();
					await release.promise;
					if (mode === "thrown") throw new Error(QUOTA_ERROR);
					return { stopReason: "error", errorMessage: QUOTA_ERROR };
				},
			});
			const { session, mark } = await start(oldModel, { "retry.enabled": false });
			const messages: AssistantMessage[] = [];
			session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "assistant") messages.push(event.message);
			});
			const prompting = session.prompt("hello");
			await started.promise;
			session.agent.setModel(getBundledModel("anthropic", "claude-sonnet-4-5"));
			release.resolve();
			await prompting;
			const failed = messages.find(message => message.stopReason === "error") as TaggedMessage | undefined;
			expect(failed?.provider).toBe("openai-codex");
			expect(failed?.model).toBe(oldModel.id);
			expect(failed?.[kUsageLimitRequestProvider]).toBe("openai-codex");
			expect(mark).not.toHaveBeenCalled();
		},
	);

	it("tries the selected provider after the old request exhausts its retry budget", async () => {
		const secondStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const calls: string[] = [];
		const oldModel = createMockModel({
			provider: "openai-codex",
			id: "gpt-6.1-sol-sdk-late-budget",
			handler: async () => {
				calls.push("old");
				if (calls.length === 1) return { stopReason: "error", errorMessage: "500 Internal Server Error" };
				secondStarted.resolve();
				await release.promise;
				return { stopReason: "error", errorMessage: QUOTA_ERROR };
			},
		});
		const selectedModel = createMockModel({
			provider: "anthropic",
			id: "claude-sdk-late-budget",
			handler: () => {
				calls.push("selected");
				return { content: ["recovered"], stopReason: "stop" };
			},
		});
		const { session, mark } = await start(oldModel, {
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 6,
			"retry.modelFallback": false,
		});
		const retryEvents: string[] = [];
		const retryDelays: number[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryDelays.push(event.delayMs);
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retryEvents.push(event.type);
		});
		const prompting = session.prompt("hello");
		try {
			await secondStarted.promise;
			session.agent.setModel(selectedModel);
		} finally {
			release.resolve();
		}
		await prompting;
		await session.waitForIdle();
		expect(calls).toEqual(["old", "old", "selected"]);
		expect(retryEvents).toEqual(["auto_retry_start", "auto_retry_start", "auto_retry_end"]);
		expect(retryDelays[0]).toBeGreaterThan(0);
		expect(retryDelays[1]).toBe(0);
		expect(mark).not.toHaveBeenCalled();
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});
});
