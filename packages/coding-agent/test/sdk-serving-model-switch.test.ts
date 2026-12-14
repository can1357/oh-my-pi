/**
 * The Agent Hub labels a running agent with `session.servingModel`: the model
 * that produced its work. A reply that was already streaming when the user
 * changed the model or effort (`agent://<id>/model`, `agent://<id>/effort` or
 * the pickers) was written under the old selection, so it must not move that
 * label to the new one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SOURCE = "sdk-serving-model-switch-test";

describe("serving model after a change during a reply", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		unregisterCustomApis(SOURCE);
		await kit?.[Symbol.asyncDispose]();
	});

	/** Starts a session on model `id`, runs `change` while its first reply streams, then lets the reply settle. */
	async function changeDuringReply(id: string, change: (session: AgentSession) => unknown, reasoning = false) {
		registerMockApi(SOURCE);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		kit = new LeanSessionKit("pi-sdk-serving-switch-", {
			keys: ["anthropic", "openai"],
			registry: (authStorage, modelsPath) => new ModelRegistry(authStorage, modelsPath, { settings }),
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const model = createMockModel({
			provider: "anthropic",
			id,
			reasoning,
			handler: async () => {
				started.resolve();
				await release.promise;
				return { content: ["reply"], stopReason: "stop" };
			},
		});
		// Effort levels apply only to a model that declares them.
		if (reasoning) Object.assign(model, { thinking: { efforts: ["low", "high"], mode: "budget" } });
		const session = await kit.start({ model, getApiKey: async () => "test-key", settings, cacheWarming: "off" });
		if (reasoning) session.setThinkingLevel(Effort.Low);

		const prompting = session.prompt("first");
		await started.promise;
		await change(session);
		release.resolve();
		await prompting;
		await session.waitForIdle();
		return session;
	}

	it("credits the reply to the model that wrote it until the new model answers", async () => {
		const next = createMockModel({
			provider: "openai",
			id: "serving-switch-new",
			handler: () => ({ content: ["new model reply"], stopReason: "stop" }),
		});
		const session = await changeDuringReply("serving-switch-old", s => s.setModelTemporary(next));
		expect(session.servingModel?.modelIdentity).toBe("anthropic/serving-switch-old");

		await session.prompt("second");
		await session.waitForIdle();
		expect(session.servingModel?.modelIdentity).toBe("openai/serving-switch-new");
	});

	it("keeps the effort the reply was requested with", async () => {
		const session = await changeDuringReply("serving-switch-effort", s => s.setThinkingLevel(Effort.High), true);
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(session.servingModel?.thinkingLevel).toBe(Effort.Low);
	});

	it("reports the live model's context window when the model did not change", async () => {
		// A lazily loaded local model gets its runtime window this way once its first request goes out.
		const session = await changeDuringReply("serving-switch-same", s =>
			s.agent.setModel(Object.assign(Object.create(s.model!), { contextWindow: 32_000 })),
		);
		expect(session.servingModel).toMatchObject({
			modelIdentity: "anthropic/serving-switch-same",
			contextWindow: 32_000,
		});
	});
});
