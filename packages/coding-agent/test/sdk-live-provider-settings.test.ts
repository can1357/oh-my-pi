import { afterEach, describe, expect, it } from "bun:test";
import type { Api, Context, Model, ModelSpec, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgToolsFormat } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	cfgProvidersKimiApiFormat,
	cfgProvidersOpenaiWebsockets,
	cfgThinkingBudgetsLow,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("primary-agent provider settings changed mid-session", () => {
	const previousDialectEnv = Bun.env.PI_DIALECT;
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		clearCustomApis();
		await kit?.[Symbol.asyncDispose]();
		if (previousDialectEnv === undefined) delete Bun.env.PI_DIALECT;
		else Bun.env.PI_DIALECT = previousDialectEnv;
	});

	it("applies thinking budgets, Kimi format, and tool format on the next request without leaking Codex websocket policy", async () => {
		delete Bun.env.PI_DIALECT;
		const api = "test-live-provider-settings";
		const requests: Array<{ context: Context; options: SimpleStreamOptions | undefined }> = [];
		registerCustomApi(api, (_model, context, options) => {
			requests.push({ context, options });
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = createAssistantMessage("ok");
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		});
		const model = buildModel({
			id: "live-provider-settings",
			name: "Live provider settings",
			api,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		kit = new LeanSessionKit("pi-live-provider-settings-", { keys: [model.provider] });
		// A forced in-band dialect takes effect only with text tool calls allowed.
		const settings = Settings.isolated({ "compaction.enabled": false, "tools.textToolCalls": true });
		const session = await kit.start({ settings, model, taskDepth: 1, agentId: "SubAgent" });

		await session.sendUserMessage("first");
		const first = requests.at(-1)!;
		expect(first.options?.thinkingBudgets?.low).toBe(2048);
		expect(first.options?.kimiApiFormat).toBeUndefined();
		expect(first.options?.preferWebsockets).toBeUndefined();
		expect(first.context.tools?.length).toBeGreaterThan(0);

		cfgThinkingBudgetsLow.set(settings, 777);
		cfgProvidersKimiApiFormat.set(settings, "openai");
		cfgProvidersOpenaiWebsockets.set(settings, "off");
		cfgToolsFormat.set(settings, "glm");
		// Let the coalesced `tools.format` watcher republish the base prompt.
		await Promise.resolve();

		await session.sendUserMessage("second");
		const second = requests.at(-1)!;
		expect(second).not.toBe(first);
		expect(second.options?.thinkingBudgets?.low).toBe(777);
		expect(second.options?.kimiApiFormat).toBe("openai");
		// `providers.openaiWebsockets` governs Codex only; an unrelated API keeps its own transport.
		expect(second.options?.preferWebsockets).toBeUndefined();
		// Owned dialect: no native tool specs; the catalog rides in the system prompt.
		expect(second.context.tools).toBeUndefined();
		expect(second.context.systemPrompt!.join("").length).toBeGreaterThan(first.context.systemPrompt!.join("").length);
	});
});
