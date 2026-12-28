import { describe, expect, it } from "bun:test";
import type { Api, completeSimple, Model } from "@oh-my-pi/pi-ai";
import type { ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	askImageQuestion,
	type ResolvedMediaModel,
	resolveImageQuestionModel,
	resolveMediaModel,
} from "@oh-my-pi/pi-coding-agent/utils/image-question";
import { rejectionOf } from "../helpers/rejection";
import { assistantMessage } from "../helpers/ucodingagen14";

function makeProxyModel(id: string, compat?: ModelSpec["compat"]): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: "myproxy",
		baseUrl: "https://proxy.example.com/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		compat,
	} as ModelSpec);
}

function makeSession(active: Model<Api>, available: Model<Api>[], settings = Settings.isolated()): ToolSession {
	return {
		settings,
		modelRegistry: {
			getAvailable: () => {
				if (cfgOffline.get(settings)) throw new Error("Offline mode read every provider's catalog");
				return available;
			},
			getAll: () => available,
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				available.filter(model => providers.has(model.provider)),
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
		getModelString: () => `${active.provider}/${active.id}`,
		getActiveModelString: () => `${active.provider}/${active.id}`,
		getActiveModel: () => active,
	} as unknown as ToolSession;
}

describe("resolveImageQuestionModel wire truth (#9697)", () => {
	it("skips a wire-stripped model that declares image input, throwing when nothing else can see", () => {
		const stripped = makeProxyModel("deepseek-v4-flash", { stripImageInput: true });
		const vision = makeProxyModel("qwen-vl", { stripImageInput: false });
		expect(resolveImageQuestionModel(makeSession(stripped, [stripped, vision])).model.id).toBe("qwen-vl");
		expect(() => resolveImageQuestionModel(makeSession(stripped, [stripped]))).toThrow(
			"Resolved model myproxy/deepseek-v4-flash does not support image input.",
		);
	});
});

describe("resolveImageQuestionModel offline mode", () => {
	const textOnly = makeProxyModel("deepseek-v4-flash", { stripImageInput: true });
	const elsewhere = { ...makeProxyModel("elsewhere-vl"), provider: "elsewhere" };

	it("keeps the question on the active model's provider, over the vision role", () => {
		const sameProvider = makeProxyModel("qwen-vl");
		const settings = Settings.isolated({ "models.offline": true, modelRoles: { vision: "elsewhere/elsewhere-vl" } });
		const resolved = resolveImageQuestionModel(makeSession(textOnly, [textOnly, elsewhere, sameProvider], settings));
		expect(`${resolved.model.provider}/${resolved.model.id}`).toBe("myproxy/qwen-vl");
	});

	it("refuses with the offline error when only another provider can see images", () => {
		const settings = Settings.isolated({ "models.offline": true });
		expect(() => resolveImageQuestionModel(makeSession(textOnly, [textOnly, elsewhere], settings))).toThrow(
			/models\.offline/,
		);
		// An aggregator lists the active model under its own provider; its name still matches the active model string.
		const active = { ...makeProxyModel("claude-v"), provider: "anthropic" };
		const aggregated = { ...makeProxyModel("anthropic/claude-v"), provider: "openrouter" };
		expect(() => resolveImageQuestionModel(makeSession(active, [aggregated], settings))).toThrow(/models\.offline/);
		// No active model and nothing available: still the offline error, not the generic empty-catalog one.
		const empty = makeSession(textOnly, [], settings);
		empty.getActiveModel = () => undefined;
		expect(() => resolveImageQuestionModel(empty)).toThrow(/models\.offline/);
	});
});

describe("askImageQuestion", () => {
	const model = makeProxyModel("vision");
	const image = { resolvedPath: "/x.png", mimeType: "image/png", data: "AAAA", textNote: "", bytes: 3 };
	/** Asks "what?" on a keyed session extended with `extra`, answering through `completeImpl`. */
	function ask(extra: object, completeImpl: typeof completeSimple) {
		const base = makeSession(model, [model]);
		const session = {
			...base,
			...extra,
			modelRegistry: {
				...base.modelRegistry,
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			},
		} as unknown as ToolSession;
		const resolved = { model, selectedPattern: "myproxy/vision" } as ResolvedMediaModel;
		return askImageQuestion(session, resolved, image, "what?", undefined, completeImpl);
	}

	it.each([
		{ roles: { vision: "myproxy/seer:high,myproxy/other:low" }, reasoning: "high" },
		{ roles: { vision: "@slow", slow: "myproxy/seer:high,myproxy/other" }, reasoning: "high" },
		{ roles: { vision: "myproxy/seer,myproxy/other:low" }, reasoning: undefined },
		// The id of a model that is known but not available, not a level.
		{ roles: { vision: "myproxy/seer:high" }, known: "seer:high", reasoning: undefined },
	])("asks at the level of the entry in use of $roles (known: $known)", async ({ roles, known, reasoning }) => {
		const seer = buildModel({
			...makeProxyModel("seer"),
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
			compat: undefined,
		} as unknown as ModelSpec);
		const settings = Settings.isolated({ modelRoles: roles });
		const base = makeSession(seer, [seer], settings);
		const session = {
			...base,
			modelRegistry: {
				...base.modelRegistry,
				getAll: () => (known ? [seer, { ...seer, id: known }] : [seer]),
				getApiKey: async () => "k",
				resolver: () => async () => "k",
			},
		} as unknown as ToolSession;
		const asked: unknown[] = [];
		const complete = (async (_model: unknown, _context: unknown, options?: { reasoning?: unknown }) => {
			asked.push(options?.reasoning);
			throw new Error("stop");
		}) as unknown as typeof completeSimple;
		await rejectionOf(
			askImageQuestion(session, resolveImageQuestionModel(session), image, "what?", undefined, complete),
		);
		expect(asked).toEqual([reasoning]);
	});

	it.each([
		{ vision: "seer:high", known: undefined, pattern: "myproxy/seer:high" },
		// `:inherit` names no level; a role keeps its own.
		{ vision: "@slow:inherit", known: undefined, pattern: "myproxy/seer:high" },
		// The id of another provider's known model, not a level.
		{ vision: "seer:high", known: "seer:high", pattern: undefined },
	])("sends a recording at the level $vision names (known: $known)", ({ vision, known, pattern }) => {
		const seer = buildModel({
			...makeProxyModel("seer"),
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
			compat: undefined,
		} as unknown as ModelSpec);
		const session = makeSession(
			model,
			[model, seer],
			Settings.isolated({ modelRoles: { vision, slow: "seer:high" } }),
		);
		const catalog = known ? [model, seer, { ...seer, provider: "elsewhere", id: known }] : [model, seer];
		session.modelRegistry!.getAll = () => catalog;
		const resolved = resolveMediaModel(session, {
			accepts: candidate => candidate.id === "seer",
			label: "Transcript",
			input: "audio",
			capable: "audio-capable",
			remedy: "",
			declaredOnly: true,
		});
		expect([resolved.model.id, resolved.selectedPattern]).toEqual(["seer", pattern]);
	});

	it("sends no image question once the session is at its cost cap", async () => {
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 1.2, () => {});
		let calls = 0;
		const refused = await rejectionOf(ask({ costGate }, (async () => calls++) as unknown as typeof completeSimple));
		expect(refused).toBeInstanceOf(CostCapError);
		expect(calls).toBe(0);
	});

	it("journals an answered question once as `image-question`, with the question and no image data", async () => {
		const sessionManager = SessionManager.inMemory();
		const usage = { ...assistantMessage().usage, input: 12, output: 3, totalTokens: 15 };
		usage.cost = { ...usage.cost, total: 0.02 };
		const reply = assistantMessage([{ type: "text", text: "A cat." }], { usage });
		await ask({ sessionManager }, (async () => reply) as unknown as typeof completeSimple);

		const journaled = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(journaled).toHaveLength(1);
		expect(journaled[0]).toMatchObject({
			purpose: "image-question",
			usage,
			completion: { prompt: "what?", reply: "A cat." },
		});
		expect(sessionManager.getUsageStatistics().cost).toBe(0.02);
	});
});
