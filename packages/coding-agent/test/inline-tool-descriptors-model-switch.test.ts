import { afterAll, describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// `inlineToolDescriptors: auto` inlines descriptors (and strips them from the provider schemas) only for
// Gemini. Switching away mid-session must restore schema descriptions, or upstreams reject the request (#14200).
describe("inline tool descriptors across model switches", () => {
	const gemini = getBundledModel("google", "gemini-3-pro-preview");
	const glm = getBundledModel("opencode-go", "glm-5.3-flash");
	const kit = new LeanSessionKit("@pi-inline-descriptors-switch-", { keys: ["google", "opencode-go"] });
	afterAll(() => kit[Symbol.asyncDispose]());
	const start = (settings: Settings, options: Partial<CreateAgentSessionOptions> = {}) =>
		kit.start({ settings, model: gemini, toolNames: ["read"], ...options });

	async function providerView(session: AgentSession) {
		const context = await session.agent.buildSideRequestContext([]);
		const read = context.tools?.find(tool => tool.name === "read");
		if (!read) throw new Error("Missing provider read tool");
		return {
			readDescription: read.description,
			catalog: (context.systemPrompt ?? []).join("\n").includes("type read = ("),
		};
	}

	it.each([true, false])(
		"re-decides pruning and the prompt catalog per active model (includeModelInPrompt=%p)",
		async includeModelInPrompt => {
			const session = await start(Settings.isolated({ inlineToolDescriptors: "auto", includeModelInPrompt }));
			const views = [await providerView(session)];
			await session.setModel(glm);
			views.push(await providerView(session));
			await session.setModel(gemini);
			views.push(await providerView(session));
			expect(views.map(view => [view.readDescription === "", view.catalog])).toEqual([
				[true, true],
				[false, false],
				[true, true],
			]);
		},
	);

	it.each<string | string[]>(["Fixed agent instructions.", ["Fixed agent instructions."]])(
		"restores required descriptions after switching with a fixed prompt %j",
		async systemPrompt => {
			const session = await start(Settings.isolated({ inlineToolDescriptors: "auto" }), { systemPrompt });
			const descriptions = [(await providerView(session)).readDescription];
			await session.setModel(glm);
			descriptions.push((await providerView(session)).readDescription);
			await session.setModel(gemini);
			descriptions.push((await providerView(session)).readDescription);
			expect(descriptions.map(description => description === "")).toEqual([true, false, true]);
		},
	);

	// A retry fallback keeps the rendered prompt to protect the prompt cache, but a hop off Gemini must
	// still turn pruning off, or the fallback provider receives empty descriptions (#14200).
	it("sends the fallback model required tool descriptions after a retry fallback off Gemini", async () => {
		const settings = Settings.isolated({
			inlineToolDescriptors: "auto",
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.fallbackChains": { default: [`${glm.provider}/${glm.id}`] },
			// Same edit mode on both models, so the edit-mode re-sync (#11983) does not rebuild for us.
			"edit.modelVariants": { [gemini.id]: "replace", [glm.id]: "replace" },
		});
		settings.setModelRole("default", `${gemini.provider}/${gemini.id}`);
		const session = await start(settings);
		const mock = createMockModel();
		const sent: Array<[string, string | undefined]> = [];
		session.agent.streamFn = (model, context, options) => {
			sent.push([model.id, context.tools?.find(tool => tool.name === "read")?.description]);
			mock.push(
				model.id === gemini.id
					? { throw: "overloaded_error: provider returned error 503" }
					: { content: ["Recovered on the fallback"] },
			);
			return mock.stream(model, context, options);
		};
		await session.prompt("Force a fallback off Gemini");
		await session.waitForIdle();

		expect(session.model?.id).toBe(glm.id);
		expect(sent[0]).toEqual([gemini.id, ""]);
		expect(sent.at(-1)?.[0]).toBe(glm.id);
		expect(sent.at(-1)?.[1]).not.toBe("");
	});

	// A prewalk handoff switches models between turns of one run, without a new prompt. The request after the
	// switch must follow the new model's pruning, or Bedrock rejects the tools for empty descriptions.
	it("sends required tool descriptions to the model a prewalk handoff lands on mid-run", async () => {
		const session = await start(Settings.isolated({ inlineToolDescriptors: "auto", "compaction.enabled": false }), {
			toolNames: ["read", "write"],
		});
		const mock = createMockModel();
		const sent: Array<[string, string | undefined]> = [];
		session.agent.streamFn = (model, context, options) => {
			sent.push([model.id, context.tools?.find(tool => tool.name === "read")?.description]);
			mock.push(
				model.id === gemini.id
					? {
							content: [
								{ type: "toolCall", id: "w1", name: "write", arguments: { path: "note.txt", content: "x" } },
							],
						}
					: { content: ["Done on the handoff target"] },
			);
			return mock.stream(model, context, options);
		};

		expect(session.armPrewalk(glm)).toBe(true);
		await session.prompt("Write a note");
		await session.waitForIdle();

		expect(sent.map(([id, description]) => [id, description === ""])).toEqual([
			[gemini.id, true],
			[glm.id, false],
		]);
	});

	it.each<[string, Partial<CreateAgentSessionOptions>, boolean]>([
		["custom systemPromptTemplate omitting toolInventory", { systemPromptTemplate: "Minimal system prompt." }, false],
		[
			"custom systemPromptTemplate rendering toolInventory",
			{ systemPromptTemplate: "Minimal prompt.\n{{toolInventory}}" },
			true,
		],
		["customSystemPrompt (SYSTEM.md)", { customSystemPrompt: "Custom SYSTEM.md prompt." }, false],
		["systemPrompt callback replacing block 0", { systemPrompt: () => ["Replaced without catalog."] }, false],
		[
			"systemPrompt callback editing block 0 while keeping toolInventory",
			{ systemPrompt: blocks => [blocks[0]!.replace("Workstation", "Host"), ...blocks.slice(1)] },
			true,
		],
	])("gates wire description pruning on rendered inventory for %s", async (_label, extra, expectedPruned) => {
		const session = await start(Settings.isolated({ inlineToolDescriptors: "auto" }), extra);
		const view = await providerView(session);
		expect(view.catalog).toBe(expectedPruned);
		expect(view.readDescription === "").toBe(expectedPruned);
		expect(session.agent.pruneToolDescriptions).toBe(expectedPruned);
	});
});
