import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import type { ChatUsageEvent } from "@oh-my-pi/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	ChoiceQuestion,
	Context,
	ImageContent,
	Model,
	NoulQuestion,
	ScoreQuestion,
} from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	cfgJudgmentAttemptTimeoutMs,
	cfgJudgmentHedgeAfterMs,
	cfgModelRoles,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ChainJudge,
	hasNativeJudge,
	type JudgeDeps,
	JudgmentCache,
	journalJudgmentUsage,
	nativeJudgeRejection,
	onJudgeRejection,
	warnIfHedgeShadowed,
} from "@oh-my-pi/pi-coding-agent/judgment";
import type { ModelUsageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { FindTool, isFindEnabled } from "@oh-my-pi/pi-coding-agent/tools/jfind";
import * as imageResize from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";

const JEV_PREVIEW = {
	id: "jev-preview",
	name: "JEV Preview",
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "https://judge.example.test/",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
} as Model<Api>;
const TYPESAFE_URL = "https://judge.example.test/v1/systemone";
const OPENROUTER_DECISIONS_URL = "https://decisions.example.test/decisions";
const OPENROUTER_JEV = {
	...JEV_PREVIEW,
	id: "~typesafe/jev-latest",
	api: "openrouter-decisions",
	provider: "openrouter",
	baseUrl: "https://decisions.example.test",
	input: ["text", "image"],
} as Model<Api>;
const OPENROUTER_TEXT_ONLY = { ...OPENROUTER_JEV, id: "text-only-openrouter", input: ["text"] } as Model<Api>;

const LOCAL = getBundledModel("local", "qwen2.5-1.5b");
const ONLINE = getBundledModel("anthropic", "claude-sonnet-4-6");
if (!LOCAL || !ONLINE) throw new Error("Expected bundled local and online judge models");
const ONLINE_BACKUP = { ...ONLINE, id: "claude-sonnet-judge-backup" } as Model<Api>;
const TEXT_ONLY = { ...ONLINE, id: "text-only-judge", input: ["text"] } as Model<Api>;
const VISION_CHAT = { ...ONLINE, id: "vision-chat-judge", input: ["text", "image"] } as Model<Api>;
const OPENAI_DECISIONS = {
	...JEV_PREVIEW,
	id: "gpt-6-luna-decisions",
	requestModelId: "gpt-6-luna",
	api: "openai-decisions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	input: ["text", "image"],
} as Model<Api>;
const OPENAI_DECISIONS_BACKUP = {
	...OPENAI_DECISIONS,
	id: "gpt-6-luna-decisions-backup",
	requestModelId: "gpt-6-luna-decisions-backup",
} as Model<Api>;
const LIQUID_D1 = {
	...JEV_PREVIEW,
	id: "d1.1",
	api: "liquid-systemone",
	provider: "liquid",
	baseUrl: "https://api.liquid.ai",
	input: ["text", "image"],
} as Model<Api>;

const IMAGE_ONE: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	mimeType: "image/png",
};
const IMAGE_TWO: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	mimeType: "image/png",
};
/** 320x320 grayscale PNG: inside Jev's 280–1568 px per-side bounds, unlike the 1x1 fixtures above. */
const JEV_IMAGE: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAUAAAAFACAAAAADo+/p2AAAAeklEQVR42u3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMA3kU8AAamZiz8AAAAASUVORK5CYII=",
	mimeType: "image/png",
};

const BUCKET_QUESTION: ChoiceQuestion<"trivial" | "moderate" | "hard"> = {
	type: "choice",
	instructions: "Choose a coarse task bucket.",
	criteria: { trivial: "mechanical", moderate: "localized", hard: "deep" },
};
const TIER_QUESTION: ChoiceQuestion<"low" | "high"> = {
	type: "choice",
	instructions: "Choose the reasoning tier.",
	criteria: { low: "simple", high: "complex" },
};
const LEVEL_REQUEST = { state: "redesign the scheduler", questions: { level: TIER_QUESTION } };
const VISIBLE = { visible: { type: "noul" as const, instructions: "Is an object visible?" } };
const imageRequest = (images: ImageContent[]) => ({ state: "look at this", questions: VISIBLE, images });

const ref = (model: Model) => `${model.provider}/${model.id}`;
const KEYS = { typesafe: "ts-key", openrouter: "or-key", anthropic: "online-key", openai: "openai-key", liquid: "key" };

function makeRegistry(models: readonly Model<Api>[], keys: Record<string, string> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const registry = new ModelRegistry(authStorage, "/nonexistent/judgment-chain-models.yml");
	// Return the supplied fixtures directly; getAvailable's normal auth filtering is intentionally bypassed.
	vi.spyOn(registry, "getAvailable").mockReturnValue([...models]);
	return registry;
}

/** Judge role `chain[0]` with fallbacks `chain[1..]`; the registry offers `models` (default: the chain). */
function setup(chain: readonly Model[], models: readonly Model[] = chain, keys: Record<string, string> = KEYS) {
	const settings = Settings.isolated({
		modelRoles: { judge: ref(chain[0]!) },
		...(chain.length > 1 ? { "retry.fallbackChains": { judge: chain.slice(1).map(ref) } } : {}),
	});
	const registry = makeRegistry(models, keys);
	const judge = (options: Partial<JudgeDeps> = {}) =>
		new ChainJudge({ settings, registry, purpose: "test", ...options });
	return { settings, registry, judge };
}

const decision = (answers: unknown = { level: { type: "choice", choice: "high" } }, model = "jev-1.13.0") =>
	Response.json({ model, answers, usage: { input_tokens: 8, output_tokens: 2 } });
const noulDecision = (model: string, noul = 0.75) => decision({ visible: { type: "noul", noul } }, model);
const predicate = (probability = 0.75, model = "gpt-6-luna") =>
	decision([{ type: "predicate", name: "visible", probability }], model);

/** Records every native request; `respond` may return a response, else a "high" decision is sent. */
function mockFetch(respond?: (url: string, body: string) => Response | undefined) {
	const urls: string[] = [];
	const bodies: string[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (url, init) => {
			urls.push(String(url));
			bodies.push(String(init?.body));
			return respond?.(String(url), String(init?.body)) ?? decision();
		}),
	);
	return { urls, bodies, spy };
}

function reply(model: Model<Api>, text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 3,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 4,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

/** Prompted judges answer `text(model, context)` and report the attempt. */
const mockChat = (text: (model: Model<Api>, context: Context) => string) =>
	vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context) => {
		const response = reply(model, text(model, context));
		return response;
	});

const imagesOf = (content: unknown) =>
	Array.isArray(content) ? content.filter((block): block is ImageContent => block.type === "image") : [];
const metadataOf = (data: string) => new Bun.Image(Buffer.from(data, "base64")).metadata();

/** Native judges on a loopback server; the primary hangs until `recover()`. Attempts get a 200 ms deadline. */
function nativeLoopback({
	hangBody = false,
	delayPrimaryMs = 0,
	configuredFallback = true,
}: { hangBody?: boolean; delayPrimaryMs?: number; configuredFallback?: boolean } = {}) {
	const attempted: string[] = [];
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<Response>();
	let healthy = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const { model } = (await request.json()) as { model: string };
			attempted.push(model);
			if (model === "loopback-primary" && !healthy) {
				started.resolve();
				return hangBody
					? new Response(new ReadableStream(), { headers: { "Content-Type": "application/json" } })
					: pending.promise;
			}
			// Exercise the real HTTP/platform deadline, not a simulated timer.
			if (model === "loopback-primary" && delayPrimaryMs > 0) await Bun.sleep(delayPrimaryMs);
			return decision(
				{ level: { type: "choice", choice: "high", probabilities: { low: 0, high: 1 }, confidence: 1 } },
				model,
			);
		},
	});
	const [primary, backup] = ["loopback-primary", "loopback-backup"].map(
		id => ({ ...OPENROUTER_JEV, id, name: id, baseUrl: `http://127.0.0.1:${server.port}` }) as Model,
	);
	const settings = Settings.isolated({
		modelRoles: { judge: ref(primary!) },
		...(configuredFallback ? { "retry.fallbackChains": { judge: [ref(backup!)] } } : {}),
	});
	cfgJudgmentAttemptTimeoutMs.override(settings, 200);
	const registry = makeRegistry([primary!, backup!], { openrouter: "loopback-key" });
	return {
		deps: { settings, registry, purpose: "test", sessionId: "loopback-session" },
		attempted,
		started: started.promise,
		recover: () => {
			healthy = true;
		},
		[Symbol.dispose]() {
			pending.resolve(new Response("fixture stopped", { status: 503 }));
			server.stop(true);
		},
	};
}

function hangNativeSetup(registry: ModelRegistry, stage: "credentials" | "headers") {
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<undefined>();
	const state: { signal?: AbortSignal } = {};
	const hang = (signal: AbortSignal | undefined) => {
		state.signal = signal;
		started.resolve();
		return pending.promise;
	};
	if (stage === "credentials") {
		const getApiKey = registry.getApiKey.bind(registry);
		vi.spyOn(registry, "getApiKey").mockImplementation((model, sessionId, options) =>
			model.id === "loopback-primary" ? hang(options?.signal) : getApiKey(model, sessionId, options),
		);
	} else {
		const resolveHeaders = registry.resolveModelHeaders.bind(registry);
		vi.spyOn(registry, "resolveModelHeaders").mockImplementation((model, signal) =>
			model.id === "loopback-primary" ? hang(signal) : resolveHeaders(model, signal),
		);
	}
	return {
		started: started.promise,
		state,
		[Symbol.dispose]() {
			pending.resolve(undefined);
		},
	};
}

const HEDGE_ANSWER = {
	answers: { level: { type: "choice", choice: "high", probabilities: { low: 0, high: 1 }, confidence: 1 } },
	usage: { input_tokens: 4, output_tokens: 1 },
};

/**
 * Native judges on a loopback server for hedging: each primary request stays open until `answerPrimary`
 * and records its cancellation; the backup answers at once. Attempt deadlines are far beyond the test.
 * Without a configured fallback the backup takes the id of a built-in judge default, so it stays in the
 * chain as an implicit candidate.
 */
function hedgeLoopback({
	hedgeAfterMs,
	configuredFallback = true,
	promptedPrimary = false,
}: {
	hedgeAfterMs: number;
	configuredFallback?: boolean;
	/** Lead with a prompted (chat-backed) judge instead of the native loopback primary. */
	promptedPrimary?: boolean;
}) {
	const backupId = configuredFallback ? "loopback-backup" : "typesafe/jev-1.14";
	const attempted: string[] = [];
	const credentialed: string[] = [];
	const usages: { model: string; stopReason: string }[] = [];
	let primaryStarted = Promise.withResolvers<void>();
	let primaryResponse = Promise.withResolvers<Response>();
	const primaryCancelled = Promise.withResolvers<void>();
	const primaryUsage = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const { model } = (await request.json()) as { model: string };
			attempted.push(model);
			if (model !== "loopback-primary") return Response.json({ model, ...HEDGE_ANSWER });
			request.signal.addEventListener("abort", () => primaryCancelled.resolve(), { once: true });
			primaryStarted.resolve();
			return primaryResponse.promise;
		},
	});
	const models = ["loopback-primary", backupId].map(
		id =>
			({
				...ONLINE,
				id,
				name: id,
				api: "openrouter-decisions",
				provider: "openrouter",
				baseUrl: `http://127.0.0.1:${server.port}`,
				kind: "judge",
				reasoning: false,
				input: ["text"],
			}) as Model,
	);
	const settings = Settings.isolated({
		modelRoles: { judge: promptedPrimary ? `${ONLINE.provider}/${ONLINE.id}` : "openrouter/loopback-primary" },
		...(configuredFallback ? { "retry.fallbackChains": { judge: ["openrouter/loopback-backup"] } } : {}),
	});
	cfgJudgmentAttemptTimeoutMs.override(settings, 600_000);
	cfgJudgmentHedgeAfterMs.override(settings, hedgeAfterMs);
	const registry = makeRegistry(promptedPrimary ? [ONLINE, ...models] : models, {
		openrouter: "loopback-key",
		[ONLINE.provider]: "online-key",
	});
	// Credentials resolve synchronously once a hedge fires, before any network reply can arrive.
	const getApiKey = registry.getApiKey.bind(registry);
	vi.spyOn(registry, "getApiKey").mockImplementation((model, sessionId, options) => {
		credentialed.push(model.id);
		return getApiKey(model, sessionId, options);
	});
	return {
		judge: new ChainJudge({
			settings,
			registry,
			purpose: "test",
			sessionId: "hedge-session",
			onUsage: usage => {
				usages.push({ model: usage.model, stopReason: usage.stopReason });
				if (usage.model === "loopback-primary") primaryUsage.resolve();
			},
		}),
		attempted,
		credentialed,
		usages,
		primaryStarted: () => primaryStarted.promise,
		primaryCancelled: primaryCancelled.promise,
		primaryUsage: primaryUsage.promise,
		/** Reply to the open primary request: an answer, or a failure that is not retried. */
		answerPrimary(ok: boolean) {
			primaryResponse.resolve(
				ok
					? Response.json({ model: "loopback-primary", ...HEDGE_ANSWER })
					: new Response("bad request", { status: 400 }),
			);
			primaryStarted = Promise.withResolvers<void>();
			primaryResponse = Promise.withResolvers<Response>();
		},
		[Symbol.dispose]() {
			vi.useRealTimers();
			primaryResponse.resolve(new Response("fixture stopped", { status: 400 }));
			server.stop(true);
		},
	};
}

const HEDGE_REQUEST = { state: "locate the scheduler", questions: { level: TIER_QUESTION } };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("ChainJudge", () => {
	it.each(["models.noJudge", "models.offline"])(
		"%s prevents foreign judge requests and retains same-provider fallback",
		async key => {
			const settings = Settings.isolated({ [key]: true, modelRoles: { judge: ref(JEV_PREVIEW) } });
			const registry = makeRegistry([JEV_PREVIEW, ONLINE], KEYS);
			const { spy } = mockFetch();
			const complete = mockChat(() => "level: low");

			const result = await new ChainJudge({ settings, registry, purpose: "test", sessionModel: ONLINE }).judge({
				state: "rename a local",
				questions: { level: TIER_QUESTION },
			});

			expect(result.answers.level.choice).toBe("low");
			expect(spy).not.toHaveBeenCalled();
			expect(complete).toHaveBeenCalled();
		},
	);

	it.each([false, true])("tries the lead first and falls back on failure (%s)", async leadFails => {
		const { judge } = setup([JEV_PREVIEW], [JEV_PREVIEW, OPENROUTER_JEV]);
		const { urls } = mockFetch(url =>
			leadFails && url === OPENROUTER_DECISIONS_URL ? new Response("rejected", { status: 400 }) : undefined,
		);
		const onUsage = vi.fn();
		const chain = judge({ leadModel: ref(OPENROUTER_JEV), onUsage });

		expect(chain.primaryModel()?.id).toBe(OPENROUTER_JEV.id);
		const result = await chain.judge(LEVEL_REQUEST);

		expect(result.answers.level.choice).toBe("high");
		expect(urls).toEqual(leadFails ? [OPENROUTER_DECISIONS_URL, TYPESAFE_URL] : [OPENROUTER_DECISIONS_URL]);
		expect(onUsage.mock.calls.map(([usage]) => [usage.model, usage.stopReason])).toEqual(
			leadFails
				? [
						[OPENROUTER_JEV.id, "error"],
						[JEV_PREVIEW.id, "stop"],
					]
				: [[OPENROUTER_JEV.id, "stop"]],
		);
	});

	it("does not retry a lead that also appears in the role chain", async () => {
		const { judge } = setup([JEV_PREVIEW, OPENROUTER_JEV]);
		const { urls } = mockFetch(() => new Response("rejected", { status: 400 }));
		await expect(judge({ leadModel: ref(OPENROUTER_JEV) }).judge(LEVEL_REQUEST)).rejects.toThrow(
			"every judge candidate failed",
		);
		expect(urls).toEqual([OPENROUTER_DECISIONS_URL, TYPESAFE_URL]);
	});

	it("ignores a lead that matches no candidate", async () => {
		const { judge } = setup([JEV_PREVIEW]);
		const { urls } = mockFetch();
		const chain = judge({ leadModel: "nace/drex-max-v1.1" });
		const result = await chain.judge(LEVEL_REQUEST);
		expect(result.answers.level.choice).toBe("high");
		expect(chain.primaryModel()?.id).toBe(JEV_PREVIEW.id);
		expect(urls).toEqual([TYPESAFE_URL]);
	});

	it("never degrades a native lead to a prompted model, and keeps the native gate on the judge role", async () => {
		const { settings, registry, judge } = setup([LOCAL, ONLINE], [LOCAL, ONLINE, OPENROUTER_JEV]);
		const { urls } = mockFetch(() => new Response("rejected", { status: 400 }));
		const local = vi.spyOn(tinyModelClient, "complete").mockRejectedValue(new Error("prompted judge must not run"));
		const online = vi.spyOn(ai, "completeSimple").mockRejectedValue(new Error("prompted judge must not run"));

		await expect(
			judge({ leadModel: ref(OPENROUTER_JEV), sessionModel: ONLINE_BACKUP }).judge(LEVEL_REQUEST),
		).rejects.toThrow("400");
		expect(urls).toEqual([OPENROUTER_DECISIONS_URL]);
		expect(local).not.toHaveBeenCalled();
		expect(online).not.toHaveBeenCalled();
		expect(hasNativeJudge(settings, registry)).toBe(false);
	});

	it("falls from a coarse local question to a tiered online question", async () => {
		const { judge } = setup([LOCAL, ONLINE]);
		const kinds: string[] = [];
		let localPrompt = "";
		let onlinePrompt = "";
		vi.spyOn(tinyModelClient, "complete").mockImplementation(async (_model, promptText) => {
			localPrompt = promptText;
			return "not a bucket";
		});
		mockChat((_model, context) => {
			onlinePrompt = context.systemPrompt?.join("\n") ?? "";
			return "level: high";
		});
		const onUsage = vi.fn();
		const state = "refactor the scheduler";

		const answer = await judge({ onUsage }).withCandidate(async (candidate, kind) => {
			kinds.push(kind);
			if (kind === "local") {
				return (await candidate.judge({ state, questions: { bucket: BUCKET_QUESTION } })).answers.bucket.choice;
			}
			return (await candidate.judge({ state, questions: { level: TIER_QUESTION } })).answers.level.choice;
		});

		expect(answer).toBe("high");
		expect(kinds).toEqual(["local", "online"]);
		for (const word of ["trivial", "moderate", "hard"]) expect(localPrompt).toContain(word);
		for (const word of ["low", "high"]) expect(onlinePrompt).toContain(word);
		expect(onUsage).toHaveBeenCalledWith(
			expect.objectContaining({ role: "judge", provider: ONLINE.provider, model: ONLINE.id }),
		);
	});

	it("sends the selected TypeSafe model, journals its usage on the active branch, and stops once the session changes", async () => {
		const { judge } = setup([JEV_PREVIEW]);
		const { urls, bodies } = mockFetch();
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "locate the scheduler", timestamp: 1 });
		const leafBefore = manager.getLeafId();
		const chain = judge({ purpose: "find", onUsage: journalJudgmentUsage(manager) });
		const usageEntries = () => manager.getBranch().filter(entry => entry.type === "model_usage");

		const result = await chain.judge(LEVEL_REQUEST);
		expect(urls).toEqual([TYPESAFE_URL]);
		expect(JSON.parse(bodies[0]!).model).toBe("jev-preview");
		expect(result.model).toBe("jev-1.13.0");
		const usage = usageEntries();
		expect(usage).toHaveLength(1);
		expect(usage[0]).toMatchObject({
			parentId: leafBefore,
			purpose: "find",
			role: "typesafe",
			model: "jev-preview",
			usage: { input: 8, output: 2 },
		});
		expect(manager.getLeafId()).toBe(usage[0]!.id);

		await manager.newSession();
		await chain.judge(LEVEL_REQUEST);
		expect(usageEntries()).toHaveLength(0);
	});

	it("journals an answered on-device judgment once, with zero usage", async () => {
		const { judge } = setup([LOCAL], [LOCAL], {});
		vi.spyOn(tinyModelClient, "complete").mockResolvedValue("hard");
		const manager = SessionManager.inMemory();

		const result = await judge({ purpose: "auto-thinking", onUsage: journalJudgmentUsage(manager) }).judge({
			state: "refactor the scheduler",
			questions: { bucket: BUCKET_QUESTION },
		});

		expect(result.answers.bucket.choice).toBe("hard");
		const usage = manager.getBranch().filter(entry => entry.type === "model_usage");
		expect(usage).toHaveLength(1);
		expect(usage[0]).toMatchObject({
			purpose: "auto-thinking",
			role: "judge",
			api: "local-inference",
			model: LOCAL.id,
			usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "stop",
		});
		expect(usage[0]).not.toHaveProperty("judgment");
	});

	it("falls back from a failed native judge only to another native judge", async () => {
		const { judge } = setup([JEV_PREVIEW, LOCAL, OPENROUTER_JEV], [JEV_PREVIEW, LOCAL, OPENROUTER_JEV, ONLINE]);
		const { urls } = mockFetch(url => (url === TYPESAFE_URL ? new Response("rejected", { status: 400 }) : undefined));
		const local = vi.spyOn(tinyModelClient, "complete");
		const online = vi.spyOn(ai, "completeSimple");

		const result = await judge({ sessionModel: ONLINE_BACKUP }).judge(LEVEL_REQUEST);

		expect(result.answers.level.choice).toBe("high");
		expect(urls).toEqual([TYPESAFE_URL, OPENROUTER_DECISIONS_URL]);
		expect(local).not.toHaveBeenCalled();
		expect(online).not.toHaveBeenCalled();
	});

	it("fails instead of degrading to a prompted model, and skips a rejected account for the session", async () => {
		const { settings, registry, judge } = setup([JEV_PREVIEW, ONLINE]);
		const { spy } = mockFetch(() => Response.json({ detail: { error_type: "billing_error" } }, { status: 402 }));
		const online = vi.spyOn(ai, "completeSimple");
		const onUsage = vi.fn();
		const onRejection = vi.fn();
		onJudgeRejection(registry, onRejection);
		expect(hasNativeJudge(settings, registry)).toBe(true);

		await expect(judge({ sessionModel: ONLINE, onUsage }).judge(LEVEL_REQUEST)).rejects.toThrow("402");
		// Billing does not recover on a timer: hours later the route is still skipped, and judge-gated tools stay off.
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 60 * 1000);
		await expect(judge({ onUsage }).judge(LEVEL_REQUEST)).rejects.toThrow("rejected the account (402) recently");

		expect(onRejection).toHaveBeenCalledTimes(1);
		expect(hasNativeJudge(settings, registry)).toBe(false);
		expect(nativeJudgeRejection(settings, registry)).toBe("typesafe/jev-preview rejected the account (402)");
		const findSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			modelRegistry: registry,
		};
		expect(isFindEnabled(findSession)).toBe(false);
		await expect(new FindTool(findSession).execute("x", { query: "renames", grep_keywords: [] })).rejects.toThrow(
			"find is disabled for this session: judge typesafe/jev-preview rejected the account (402). Use grep.",
		);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(online).not.toHaveBeenCalled();
		expect(onUsage).toHaveBeenCalledTimes(1);
		expect(onUsage).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "typesafe", model: "jev-preview", stopReason: "error" }),
		);
	});

	it.each([
		{
			name: "a model-not-found 404",
			failure: () => Response.json({ error: { message: "This model is unavailable", code: 404 } }, { status: 404 }),
		},
		{
			name: "a 400 naming the model as unserved",
			failure: () =>
				Response.json({ error: { message: "jev-preview is not a model of Anker US" } }, { status: 400 }),
		},
		{
			name: "a gateway's credentials-exhausted 502",
			failure: () =>
				Response.json(
					{
						type: "upstream_credentials_exhausted",
						is_bifrost_error: false,
						status_code: 502,
						error: { type: "upstream_credentials_exhausted", message: "all keys failed" },
					},
					{ status: 502, headers: { "retry-after-ms": "1" } },
				),
		},
	])("sends a candidate failing with $name once and skips it on later calls", async ({ failure }) => {
		const { judge } = setup([JEV_PREVIEW, OPENROUTER_JEV]);
		const { urls } = mockFetch(url => (url === TYPESAFE_URL ? failure() : undefined));
		for (let call = 0; call < 2; call++) {
			expect((await judge().judge(LEVEL_REQUEST)).answers.level.choice).toBe("high");
		}
		expect(urls).toEqual([TYPESAFE_URL, OPENROUTER_DECISIONS_URL, OPENROUTER_DECISIONS_URL]);
	});

	it.each([
		{ name: "names no model", message: "questions: too many entries" },
		{ name: "names another model", message: "jev-preview-2 is not a model of Anker US" },
		{ name: "names a longer version of the model", message: "model jev-preview.1 not found" },
	])("keeps retrying a candidate whose 400 $name", async ({ message }) => {
		const { judge } = setup([JEV_PREVIEW, OPENROUTER_JEV]);
		const { urls } = mockFetch(url =>
			url === TYPESAFE_URL ? Response.json({ error: { message } }, { status: 400 }) : undefined,
		);
		for (let call = 0; call < 2; call++) {
			expect((await judge().judge(LEVEL_REQUEST)).answers.level.choice).toBe("high");
		}
		expect(urls).toEqual([TYPESAFE_URL, OPENROUTER_DECISIONS_URL, TYPESAFE_URL, OPENROUTER_DECISIONS_URL]);
	});

	it("skips text-only chat and local candidates for image judgments", async () => {
		const { judge } = setup([TEXT_ONLY, LOCAL, OPENAI_DECISIONS]);
		const chat = vi.spyOn(ai, "completeSimple");
		const local = vi.spyOn(tinyModelClient, "complete");
		const { bodies } = mockFetch(() => predicate());
		const nativeImage: ImageContent = { ...IMAGE_ONE, detail: "original" };

		const result = await judge().judge(imageRequest([nativeImage]));

		expect(result.answers.visible.noul).toBe(0.75);
		expect(chat).not.toHaveBeenCalled();
		expect(local).not.toHaveBeenCalled();
		const input = JSON.stringify(JSON.parse(bodies[0]!).input);
		expect(input).toContain('"type":"input_text"');
		expect(input).toContain('"type":"input_image"');
		expect(input).toContain(`data:image/png;base64,${nativeImage.data}`);
		expect(input).toContain('"detail":"original"');
	});

	it("selects OpenRouter Jev after filtering the text-only native candidate", async () => {
		const { judge } = setup([OPENROUTER_TEXT_ONLY, OPENROUTER_JEV, VISION_CHAT]);
		const { urls } = mockFetch(() => noulDecision(OPENROUTER_JEV.id));
		const chat = vi.spyOn(ai, "completeSimple");

		const result = await judge().judge(imageRequest([JEV_IMAGE]));

		expect(result.answers.visible.noul).toBe(0.75);
		expect(urls).toEqual([OPENROUTER_DECISIONS_URL]);
		expect(chat).not.toHaveBeenCalled();
	});

	it("fits an image outside the native judge's size bounds instead of falling back", async () => {
		const { judge } = setup([OPENROUTER_JEV, VISION_CHAT]);
		const { bodies } = mockFetch(() => noulDecision(OPENROUTER_JEV.id));
		const chat = vi.spyOn(ai, "completeSimple");

		// IMAGE_ONE is 1x1, below Jev's 280 px minimum side, which Jev rejects rather than resizes.
		const result = await judge().judge(imageRequest([IMAGE_ONE]));

		expect(result.answers.visible.noul).toBe(0.75);
		expect(chat).not.toHaveBeenCalled();
		const [, part] = JSON.parse(bodies[0]!).state as [string, { image_url: { url: string } }];
		const sent = await metadataOf(part.image_url.url.split(",")[1]!);
		expect([sent.width, sent.height]).toEqual([280, 280]);
	});

	it("splits a request-wide patch cap across images that each fit it alone", async () => {
		const { judge } = setup([LIQUID_D1]);
		const { bodies } = mockFetch(() => noulDecision(LIQUID_D1.id));
		// 2304x2304 covers 72x72 = 5184 patches: within Liquid's 10,000 alone, over it as a pair.
		const side = 2304;
		const large: ImageContent = {
			type: "image",
			data: encodeRawPng(new Uint8Array(side * side * 3), side, side, 3).toBase64(),
			mimeType: "image/png",
		};

		const result = await judge().judge({ state: "compare these", questions: VISIBLE, images: [large, large] });

		expect(result.answers.visible.noul).toBe(0.75);
		const images: string[] = JSON.parse(bodies[0]!).images;
		let patches = 0;
		for (const url of images) {
			const { width, height } = await metadataOf(url.split(",")[1]!);
			patches += Math.ceil(width / 32) * Math.ceil(height / 32);
		}
		expect(images).toHaveLength(2);
		expect(patches).toBeLessThanOrEqual(10_000);
	});

	it("re-encodes a GIF as PNG for Liquid, whose API answers GIFs with 422", async () => {
		const { judge } = setup([LIQUID_D1]);
		const { bodies } = mockFetch(() => noulDecision(LIQUID_D1.id));
		// 1x1 transparent GIF.
		const gif: ImageContent = {
			type: "image",
			data: "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
			mimeType: "image/gif",
		};

		const result = await judge().judge(imageRequest([gif]));

		expect(result.answers.visible.noul).toBe(0.75);
		const images: string[] = JSON.parse(bodies[0]!).images;
		expect(images).toHaveLength(1);
		const [header, data] = images[0]!.split(",");
		expect(header).toBe("data:image/png;base64");
		const sent = await metadataOf(data!);
		expect([sent.width, sent.height]).toEqual([1, 1]);
	});

	it("measures box answers on the source image its question names, not the padded fit sent", async () => {
		const { judge } = setup([OPENROUTER_JEV, VISION_CHAT]);
		const box = { top: 0.25, bottom: 0.9, left: 0.1, right: 0.5 };
		const { bodies } = mockFetch(() =>
			decision(
				{ toolbar: { type: "box", box, confidence: 0.8 }, photo: { type: "box", box, confidence: 0.7 } },
				OPENROUTER_JEV.id,
			),
		);
		const chat = vi.spyOn(ai, "completeSimple");
		// 401x41 fits as 1568x160 centered on a 1568x280 canvas: source rows span canvas 60–220.
		const strip: ImageContent = {
			type: "image",
			data: encodeRawPng(new Uint8Array(401 * 41 * 4).fill(255), 401, 41, 4).toBase64(),
			mimeType: "image/png",
		};

		const result = await judge().judge({
			state: "look at these",
			questions: {
				toolbar: { type: "box", instructions: "the save button in the first image", image: 0 },
				photo: { type: "box", instructions: "the save button in the second image", image: 1 },
			},
			images: [strip, JEV_IMAGE],
		});

		expect(chat).not.toHaveBeenCalled();
		// `image` is local: the wire carries System One's two Box fields only.
		expect(JSON.parse(bodies[0]!).questions).toEqual({
			toolbar: { type: "box", instructions: "the save button in the first image" },
			photo: { type: "box", instructions: "the save button in the second image" },
		});
		const toolbar = result.answers.toolbar;
		expect(toolbar.box.top).toBeCloseTo((70 - 60) / 160, 10);
		// Canvas row 252 lies in the bottom padding, so the edge clamps onto the source.
		expect(toolbar.box.bottom).toBe(1);
		expect(toolbar.box.left).toBeCloseTo(0.1, 10);
		expect(toolbar.box.right).toBeCloseTo(0.5, 10);
		expect(toolbar.confidence).toBe(0.8);
		// JEV_IMAGE was sent as is, so its box already measures the source.
		expect(result.answers.photo.box).toEqual(box);
	});

	it("routes box questions only to natives that forward them, and rejects a dangling image index first", async () => {
		const { judge } = setup([OPENAI_DECISIONS, VISION_CHAT]);
		const { spy } = mockFetch();
		const chat = vi.spyOn(ai, "completeSimple");
		const chain = judge();
		const ask = (image: number) =>
			chain.judge({
				state: "look at this",
				questions: { button: { type: "box", instructions: "the save button", image } },
				images: [JEV_IMAGE],
			});

		await expect(ask(1)).rejects.toThrow('box question "button" names image 1, but the request has 1 images');
		await expect(ask(0)).rejects.toThrow("judgment: no judge candidate answers box questions");
		expect(spy).not.toHaveBeenCalled();
		expect(chat).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "no candidate supports images", chain: [LOCAL], keys: {} as Record<string, string> },
		{
			name: "the session model cannot take images",
			chain: [JEV_PREVIEW, OPENROUTER_TEXT_ONLY],
			sessionModel: TEXT_ONLY,
			keys: { anthropic: "text-key" },
		},
	])("reports an explicit error when $name", async ({ chain, keys, sessionModel }) => {
		const { judge } = setup(chain, chain, keys);
		const { spy } = mockFetch();
		const local = vi.spyOn(tinyModelClient, "complete");
		const chat = vi.spyOn(ai, "completeSimple");

		await expect(judge({ sessionModel }).judge(imageRequest([IMAGE_ONE]))).rejects.toThrow(
			"judgment: no compatible judge candidate supports images",
		);
		expect(spy).not.toHaveBeenCalled();
		expect(local).not.toHaveBeenCalled();
		expect(chat).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "after filtering the text-only native candidate", chain: [OPENROUTER_TEXT_ONLY, VISION_CHAT] },
		{
			name: "from a capable session model when filtering removes every native",
			chain: [JEV_PREVIEW, OPENROUTER_TEXT_ONLY],
			sessionModel: VISION_CHAT,
		},
	])("uses vision chat $name", async ({ chain, sessionModel }) => {
		const { judge } = setup(chain);
		const { spy } = mockFetch();
		let userContent: unknown;
		const chat = mockChat((_model, context) => {
			userContent = context.messages.find(message => message.role === "user")?.content;
			return "visible: yes";
		});

		const result = await judge({ sessionModel }).judge(imageRequest([IMAGE_ONE]));

		expect(result.answers.visible.noul).toBe(1);
		expect(spy).not.toHaveBeenCalled();
		expect(chat).toHaveBeenCalledTimes(1);
		const imageBlocks = imagesOf(userContent);
		expect(imageBlocks).toHaveLength(1);
		const { width, height } = await metadataOf(imageBlocks[0]!.data);
		expect(Math.min(width, height)).toBeGreaterThanOrEqual(200);
		expect(imageBlocks[0]?.data).not.toBe(IMAGE_ONE.data);
	});

	it("normalizes prompted image inputs for each selected model without mutating originals", async () => {
		const stbModel = { ...VISION_CHAT, id: "stb-vision-chat-judge", imageInputDecoder: "stb" } as Model<Api>;
		const { judge } = setup([stbModel, VISION_CHAT]);
		const tinyImage: ImageContent = { ...IMAGE_ONE, detail: "original" };
		const webpBytes = await new Bun.Image(Buffer.from(IMAGE_ONE.data, "base64"))
			.resize(200, 200, { filter: "nearest" })
			.webp({ quality: 90 })
			.bytes();
		const webpImage: ImageContent = {
			type: "image",
			data: Buffer.from(webpBytes).toString("base64"),
			mimeType: "image/webp",
			detail: "high",
		};
		const attempts: Array<{ model: Model<Api>; images: ImageContent[] }> = [];
		mockChat((model, context) => {
			attempts.push({ model, images: imagesOf(context.messages.find(message => message.role === "user")?.content) });
			if (attempts.length === 1) throw new Error("first prompted candidate failed");
			return "visible: yes";
		});

		const result = await judge().judge(imageRequest([tinyImage, webpImage]));

		expect(result.answers.visible.noul).toBe(1);
		expect(attempts.map(({ model }) => model.id)).toEqual([stbModel.id, VISION_CHAT.id]);
		const [stbImages, fallbackImages] = attempts.map(attempt => attempt.images);
		expect(stbImages).toHaveLength(2);
		expect(stbImages![0]).toMatchObject({ detail: "original" });
		expect(stbImages![1]).toMatchObject({ detail: "high" });
		expect(stbImages![1]?.mimeType).not.toBe("image/webp");
		for (const [index, original] of [tinyImage, webpImage].entries()) {
			expect(stbImages![index]?.data).not.toBe(original.data);
			const { width, height } = await metadataOf(stbImages![index]!.data);
			expect(Math.min(width, height)).toBeGreaterThanOrEqual(200);
		}
		expect(fallbackImages?.[1]).toEqual(webpImage);
		expect(fallbackImages?.[0]?.detail).toBe("original");
		expect(fallbackImages?.[0]?.data).not.toBe(tinyImage.data);
		expect(tinyImage).toEqual({ ...IMAGE_ONE, detail: "original" });
		expect(webpImage.mimeType).toBe("image/webp");
	});

	it("falls from one image native to another without prompting", async () => {
		const { judge } = setup([OPENAI_DECISIONS, OPENAI_DECISIONS_BACKUP, VISION_CHAT]);
		const { bodies } = mockFetch((_url, body) =>
			JSON.parse(body).model === "gpt-6-luna"
				? new Response("native failed", { status: 400 })
				: predicate(0.75, "gpt-6-luna-decisions-backup"),
		);
		const chat = vi.spyOn(ai, "completeSimple");

		const result = await judge().judge(imageRequest([IMAGE_ONE]));

		expect(result.answers.visible.noul).toBe(0.75);
		expect(bodies.map(body => JSON.parse(body).model)).toEqual(["gpt-6-luna", "gpt-6-luna-decisions-backup"]);
		expect(chat).not.toHaveBeenCalled();
	});

	it("rejects a malformed image as caller error without trying any candidate", async () => {
		const { judge } = setup([OPENAI_DECISIONS, OPENAI_DECISIONS_BACKUP, VISION_CHAT]);
		const { spy } = mockFetch();
		const chat = vi.spyOn(ai, "completeSimple");
		await expect(judge().judge(imageRequest([{ ...IMAGE_ONE, data: "not base64!" }]))).rejects.toThrow(
			"judgment: images[0] must contain non-empty base64 data",
		);
		expect(spy).not.toHaveBeenCalled();
		expect(chat).not.toHaveBeenCalled();
	});

	describe("native attempt deadlines", () => {
		const request = { state: "locate the scheduler", questions: { level: TIER_QUESTION } };

		it("fails over within the native attempt bound and skips the timed-out route until its cooldown expires", async () => {
			using fixture = nativeLoopback();
			const result = await new ChainJudge(fixture.deps).judge(request, { signal: AbortSignal.timeout(4_500) });
			expect(result.model).toBe("loopback-backup");
			expect(fixture.attempted).toEqual(["loopback-primary", "loopback-backup"]);

			fixture.recover();
			await new ChainJudge(fixture.deps).judge(request);
			expect(fixture.attempted.at(-1)).toBe("loopback-backup");
			vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
			expect((await new ChainJudge(fixture.deps).judge(request)).model).toBe("loopback-primary");
		});

		it("never cuts off a slow native judge for an implicit candidate when no fallback is configured", async () => {
			using fixture = nativeLoopback({ configuredFallback: false, delayPrimaryMs: 400 });
			fixture.recover();
			expect((await new ChainJudge(fixture.deps).judge(request)).model).toBe("loopback-primary");
			expect(fixture.attempted).toEqual(["loopback-primary"]);
		});

		it("bounds native response bodies that stop arriving after the headers", async () => {
			using fixture = nativeLoopback({ hangBody: true });
			const result = await new ChainJudge(fixture.deps).judge(request, { signal: AbortSignal.timeout(4_500) });
			expect(result.answers.level.choice).toBe("high");
			expect(fixture.attempted).toEqual(["loopback-primary", "loopback-backup"]);
		}, 7_000);

		it("bounds native attempts through withCandidate even when the callback omits options", async () => {
			using fixture = nativeLoopback();
			const result = await new ChainJudge(fixture.deps).withCandidate(candidate => candidate.judge(request));
			expect(result.model).toBe("loopback-backup");
			expect(fixture.attempted).toEqual(["loopback-primary", "loopback-backup"]);
		}, 7_000);

		it("propagates caller cancellation of a hung native attempt without failover or a cooldown", async () => {
			using fixture = nativeLoopback();
			const controller = new AbortController();
			const pending = new ChainJudge(fixture.deps).withCandidate(candidate => candidate.judge(request), {
				signal: controller.signal,
			});
			await fixture.started;
			const reason = new Error("caller stopped");
			controller.abort(reason);
			await expect(pending).rejects.toBe(reason);
			expect(fixture.attempted).toEqual(["loopback-primary"]);
			fixture.recover();
			expect((await new ChainJudge(fixture.deps).judge(request)).model).toBe("loopback-primary");
			expect(fixture.attempted).toEqual(["loopback-primary", "loopback-primary"]);
		});

		it.each(["credentials", "headers"] as const)(
			"fails over when native %s resolution hangs and cancels that attempt",
			async stage => {
				using fixture = nativeLoopback();
				using setupHang = hangNativeSetup(fixture.deps.registry, stage);
				const result = await new ChainJudge(fixture.deps).judge(request, { signal: AbortSignal.timeout(4_500) });
				expect(result.model).toBe("loopback-backup");
				expect(setupHang.state.signal?.aborted).toBe(true);
				expect(fixture.attempted).toEqual(["loopback-backup"]);
			},
			7_000,
		);

		it("does not charge local image preparation to a native candidate's deadline", async () => {
			using fixture = nativeLoopback();
			fixture.recover();
			vi.spyOn(ai, "judgmentImagesWithin").mockReturnValue(false);
			vi.spyOn(imageResize, "fitImage").mockImplementation(async image => {
				// AbortSignal.timeout uses the platform clock; image work must outlast that real deadline.
				await Bun.sleep(400);
				return { image, content: { top: 0, left: 0, bottom: 1, right: 1 } };
			});
			const result = await new ChainJudge(fixture.deps).judge({ ...request, images: [IMAGE_ONE] });
			expect(result.model).toBe("loopback-primary");
			expect(fixture.attempted).toEqual(["loopback-primary"]);
		}, 7_000);

		it("cancels local image preparation without starting a native request", async () => {
			using fixture = nativeLoopback();
			const started = Promise.withResolvers<void>();
			const fitted = Promise.withResolvers<imageResize.FittedImage>();
			vi.spyOn(ai, "judgmentImagesWithin").mockReturnValue(false);
			vi.spyOn(imageResize, "fitImage").mockImplementation(() => {
				started.resolve();
				return fitted.promise;
			});
			const controller = new AbortController();
			const pending = new ChainJudge(fixture.deps).judge(
				{ ...request, images: [IMAGE_ONE] },
				{ signal: controller.signal },
			);
			await started.promise;
			const reason = new Error("caller stopped");
			controller.abort(reason);
			await expect(pending).rejects.toBe(reason);
			fitted.resolve({ image: IMAGE_ONE, content: { top: 0, left: 0, bottom: 1, right: 1 } });
			expect(fixture.attempted).toEqual([]);
		});
	});

	it("propagates caller abort without attempting a fallback", async () => {
		const { registry, judge } = setup([ONLINE, LOCAL]);
		const controller = new AbortController();
		vi.spyOn(registry, "getApiKey").mockImplementation(async () => {
			controller.abort(new Error("caller stopped"));
			throw new Error("credential refresh interrupted");
		});
		const local = vi.spyOn(tinyModelClient, "complete");

		await expect(
			judge().judge({ state: "x", questions: { level: TIER_QUESTION } }, { signal: controller.signal }),
		).rejects.toThrow("caller stopped");
		expect(local).not.toHaveBeenCalled();
	});

	it("does not append a session model already present in the configured chain", async () => {
		const { judge } = setup([ONLINE, ONLINE_BACKUP]);
		const attempted: string[] = [];
		mockChat(model => {
			attempted.push(model.id);
			return model.id === ONLINE.id ? "unparseable" : "level: low";
		});

		const result = await judge({ sessionModel: ONLINE }).judge(LEVEL_REQUEST);

		expect(result.answers.level.choice).toBe("low");
		// The primary's three entries are its initial completion plus two format
		// corrections. A duplicated session fallback would add another three.
		expect(attempted).toEqual([ONLINE.id, ONLINE.id, ONLINE.id, ONLINE_BACKUP.id]);
	});

	it("follows a judge role change inside the chain reuse window, agreeing with the native gate", () => {
		const { settings, registry, judge } = setup([ONLINE], [JEV_PREVIEW, ONLINE]);
		expect(judge().primaryModel()?.id).toBe(ONLINE.id);
		cfgModelRoles.override(settings, { judge: ref(JEV_PREVIEW) });
		// A gated feature (find, tab.goal) passes on a native judge, so its judge must route there too.
		expect(hasNativeJudge(settings, registry)).toBe(true);
		expect(judge().primaryModel()?.id).toBe(JEV_PREVIEW.id);
	});

	it("resolves and forwards configured headers to native judgment models", async () => {
		const nativeModel = {
			...OPENROUTER_JEV,
			id: "jev-custom-headers",
			provider: "custom-judge",
			baseUrl: "https://custom.example/v1",
			resolveHeaders: async () => ({ "x-custom-routing": "router-1", "x-custom-tenant": "tenant-abc" }),
		} as Model<Api>;
		const { judge } = setup([nativeModel], [nativeModel], { "custom-judge": "test-key" });
		const recordedHeaders: Array<Array<string | null>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((_url, init) => {
				const headers = new Headers(init?.headers);
				recordedHeaders.push(
					["authorization", "x-custom-routing", "x-custom-tenant"].map(name => headers.get(name)),
				);
				return decision({ level: { type: "choice", choice: "low" } });
			}),
		);

		const result = await judge().judge({ state: "mechanical task", questions: { level: TIER_QUESTION } });

		expect(result.answers.level.choice).toBe("low");
		expect(recordedHeaders).toEqual([["Bearer test-key", "router-1", "tenant-abc"]]);
	});

	describe("an unbilled Bifrost-routed answer", () => {
		const ROUTED_JUDGE = {
			...JEV_PREVIEW,
			id: "judge",
			provider: "bifrost",
			baseUrl: "https://bifrost.example.test/typesafe",
			cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
		} as Model<Api>;
		const servedBy = (served: string, route?: { provider: string; model: string }) =>
			mockFetch(() =>
				Response.json(
					{
						model: served,
						answers: { level: { type: "choice", choice: "high" } },
						usage: { input_tokens: 1_000_000, output_tokens: 0 },
					},
					{
						headers: route
							? {
									"x-bifrost-routing-info-requested-model": "judge",
									"x-bifrost-routing-info-provider": route.provider,
									"x-bifrost-routing-info-model": route.model,
								}
							: {},
					},
				),
			);
		const judgeRouted = async (options: Partial<JudgeDeps> = {}) => {
			const onUsage = vi.fn();
			const { judge } = setup([ROUTED_JUDGE], [ROUTED_JUDGE], { bifrost: "bifrost-key" });
			const result = await judge({ onUsage, ...options }).judge(LEVEL_REQUEST);
			expect(onUsage).toHaveBeenCalledWith(
				expect.objectContaining({ usage: expect.objectContaining({ cost: result.usage.cost }) }),
			);
			return result;
		};

		it("is priced at the served model's catalog rates", async () => {
			servedBy(ONLINE.id, { provider: ONLINE.provider, model: ONLINE.id });
			const result = await judgeRouted();
			expect(result.gatewayRoute).toEqual({ provider: ONLINE.provider, model: ONLINE.id });
			expect(ONLINE.cost.input).not.toBe(ROUTED_JUDGE.cost.input);
			expect(result.usage.cost.total).toBeCloseTo(ONLINE.cost.input);
		});

		it("is priced at the requested model's rates when the catalog does not price the served model", async () => {
			servedBy("unlisted-model", { provider: "unlisted", model: "unlisted-model" });
			const result = await judgeRouted();
			expect(result.gatewayRoute).toEqual({ provider: "unlisted", model: "unlisted-model" });
			expect(result.usage.cost.total).toBeCloseTo(ROUTED_JUDGE.cost.input);
		});

		it("is priced at the served model's declared free rates", async () => {
			const free = {
				...ONLINE,
				provider: "bifrost",
				id: "free/free-model",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				pricingStatus: "free",
			} as Model<Api>;
			const find = ModelRegistry.prototype.find;
			vi.spyOn(ModelRegistry.prototype, "find").mockImplementation(function (this: ModelRegistry, provider, id) {
				return provider === free.provider && id === free.id ? free : find.call(this, provider, id);
			});
			servedBy("free-model", { provider: "free", model: "free-model" });
			const result = await judgeRouted();
			expect(result.gatewayRoute).toEqual({ provider: "free", model: "free-model" });
			expect(result.usage.cost.total).toBe(0);
		});

		it("is priced at the requested model's rates when the gateway reports no route", async () => {
			servedBy("judge");
			const result = await judgeRouted();
			expect(result.gatewayRoute).toBeUndefined();
			expect(result.usage.cost.total).toBeCloseTo(ROUTED_JUDGE.cost.input);
		});

		it("is not cached", async () => {
			using tempDir = TempDir.createSync("omp-judgment-cache-");
			const cache = JudgmentCache.open(path.join(tempDir.path(), "judgment-cache.db"));
			try {
				const { spy } = servedBy(ONLINE.id, { provider: ONLINE.provider, model: ONLINE.id });
				await judgeRouted({ cache });
				await judgeRouted({ cache });
				expect(spy).toHaveBeenCalledTimes(2);
			} finally {
				cache.close();
			}
		});
	});

	describe("judgment cache", () => {
		const noul = (instructions: string): NoulQuestion => ({ type: "noul", instructions });
		const openCache = (tempDir: TempDir) => {
			const cache = JudgmentCache.open(path.join(tempDir.path(), "judgment-cache.db"));
			return Object.assign(cache, { [Symbol.dispose]: () => cache.close() });
		};

		it("answers repeated questions from the cache and sends only the unanswered ones", async () => {
			using tempDir = TempDir.createSync("omp-judgment-cache-");
			const dbPath = path.join(tempDir.path(), "judgment-cache.db");
			const cache = JudgmentCache.open(dbPath);
			// $1000/M input tokens: 10 tokens per question bill $0.01 each.
			const priced = { ...JEV_PREVIEW, cost: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
			const { judge } = setup([priced]);
			const sent: string[][] = [];
			mockFetch((_url, body) => {
				const ids = Object.keys(JSON.parse(body).questions as Record<string, NoulQuestion>);
				sent.push(ids);
				const answers = Object.fromEntries(ids.map(id => [id, { type: "noul", noul: id === "a" ? 0.9 : 0.2 }]));
				return Response.json({ model: "jev-1.13.0", answers, usage: { input_tokens: 10 * ids.length } });
			});
			const onUsage = vi.fn();
			const chain = judge({ onUsage, cache });
			const state = { file: "a.ts", body: "x" };

			await chain.judge({ state, questions: { a: noul("A?"), b: noul("B?") } });
			// Same state with reordered keys: only the new question reaches the provider.
			const second = await chain.judge({
				state: { body: "x", file: "a.ts" },
				questions: { b: noul("B?"), c: noul("C?") },
			});
			const third = await chain.judge({ state, questions: { a: noul("A?") } });
			// A changed instruction is a different question.
			await chain.judge({ state, questions: { a: noul("A, really?") } });

			expect(sent).toEqual([["a", "b"], ["c"], ["a"]]);
			expect(second.answers.b.noul).toBe(0.2);
			expect(second.usage.input).toBe(10);
			expect(third.answers.a.noul).toBe(0.9);
			expect(third.usage.cost.total).toBe(0);
			// The fully cached request never reaches the ledger.
			expect(onUsage.mock.calls.map(([usage]) => usage.usage.cost.total)).toEqual([0.02, 0.01, 0.01]);

			cache.close();
			using db = new Database(dbPath, { readonly: true });
			const rows = db
				.query<{ names: string; price: number }, []>(
					"SELECT (SELECT group_concat(q.name ORDER BY r.key) FROM json_each(u.results) r JOIN judgment_answer a ON a.id=r.value JOIN judgment_question q ON q.id=a.question) AS names, u.price FROM judgment_usage u ORDER BY u.id",
				)
				.all();
			expect(rows).toEqual([
				{ names: "a,b", price: 0.02 },
				{ names: "c", price: 0.01 },
				{ names: "a", price: 0.01 },
			]);
			expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM judgment_state").get()?.n).toBe(1);
		});

		it("keeps a __proto__ question id as an own answer through a cache miss and a cache hit", async () => {
			using tempDir = TempDir.createSync("omp-judgment-proto-");
			const cache = JudgmentCache.open(path.join(tempDir.path(), "judgment-cache.db"));
			const { judge } = setup([JEV_PREVIEW]);
			const sent: string[][] = [];
			mockFetch((_url, body) => {
				const ids = Object.keys(JSON.parse(body).questions as Record<string, NoulQuestion>);
				sent.push(ids);
				const answers = Object.fromEntries(ids.map(id => [id, { type: "noul", noul: 0.4 }]));
				return Response.json({ model: "jev-1.13.0", answers, usage: { input_tokens: 10 * ids.length } });
			});
			const chain = judge({ cache });
			const state = { file: "a.ts", body: "x" };
			const questions = JSON.parse(
				'{"__proto__":{"type":"noul","instructions":"P?"},"normal":{"type":"noul","instructions":"N?"}}',
			) as Record<string, NoulQuestion>;

			const miss = await chain.judge({ state, questions });
			const hit = await chain.judge({ state, questions });
			cache.close();

			expect(sent).toEqual([["__proto__", "normal"]]);
			expect(Object.keys(miss.answers).sort()).toEqual(["__proto__", "normal"]);
			expect(Object.keys(hit.answers).sort()).toEqual(["__proto__", "normal"]);
		});

		it("keeps a __proto__ question id as an own answer when the cache read throws", async () => {
			using tempDir = TempDir.createSync("omp-judgment-proto-read-");
			const dbPath = path.join(tempDir.path(), "judgment-cache.db");
			const cache = JudgmentCache.open(dbPath);
			// Dropping the table makes the prepared lookup read fail inside lookup()'s try block.
			using db = new Database(dbPath);
			db.run("DROP TABLE judgment_state");
			const { judge } = setup([JEV_PREVIEW]);
			const sent: string[][] = [];
			mockFetch((_url, body) => {
				const ids = Object.keys(JSON.parse(body).questions as Record<string, NoulQuestion>);
				sent.push(ids);
				const answers = Object.fromEntries(ids.map(id => [id, { type: "noul", noul: 0.4 }]));
				return Response.json({ model: "jev-1.13.0", answers, usage: { input_tokens: 10 * ids.length } });
			});
			const questions = JSON.parse(
				'{"__proto__":{"type":"noul","instructions":"P?"},"normal":{"type":"noul","instructions":"N?"}}',
			) as Record<string, NoulQuestion>;

			const result = await judge({ cache }).judge({ state: { file: "a.ts", body: "x" }, questions });
			cache.close();

			expect(sent).toEqual([["__proto__", "normal"]]);
			expect(Object.keys(result.answers).sort()).toEqual(["__proto__", "normal"]);
		});

		it("journals a native judgment by reference: state id, headline answers, and cached count", async () => {
			using tempDir = TempDir.createSync("omp-judgment-journal-");
			const dbPath = path.join(tempDir.path(), "judgment-cache.db");
			const cache = JudgmentCache.open(dbPath);
			const { judge } = setup([JEV_PREVIEW]);
			mockFetch((_url, raw) => {
				const body = JSON.parse(raw) as { state: unknown; questions: Record<string, { type: string }> };
				if (body.state === "rejected state") return new Response("rejected", { status: 400 });
				const answers: Record<string, unknown> = {};
				for (const id in body.questions) {
					const type = body.questions[id]!.type;
					if (type === "choice") {
						answers[id] = { type, choice: "high", probabilities: { low: 0.1, high: 0.9 }, confidence: 0.8 };
					} else if (type === "score") {
						// Jev echoes the criteria as a legend; the journal must not repeat that prompt text.
						answers[id] = {
							type,
							score: 1.7,
							confidence: 0.31,
							legend: { "0": "bad", "1": "ok", "2": "good" },
							probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 },
						};
					} else answers[id] = { type, noul: id === "a" ? 0.9 : 0.2 };
				}
				return Response.json({ model: "jev-1.13.0", answers, usage: { input_tokens: 10 } });
			});
			const manager = SessionManager.inMemory();
			const chain = judge({ purpose: "find", onUsage: journalJudgmentUsage(manager), cache });
			const grade: ScoreQuestion = { type: "score", instructions: "Grade it.", criteria: ["bad", "ok", "good"] };
			const state = { file: "a.ts", body: "x" };

			await chain.judge({ state, questions: { a: noul("A?"), level: TIER_QUESTION, grade } });
			// `a` is cached by now: only `c` is billed, so only `c` is journaled.
			await chain.judge({ state, questions: { a: noul("A?"), c: noul("C?") } });
			await expect(chain.judge({ state: "rejected state", questions: { a: noul("A?") } })).rejects.toThrow();

			const journal = manager.getBranch().filter((entry): entry is ModelUsageEntry => entry.type === "model_usage");
			expect(journal.map(entry => [entry.stopReason, entry.judgment?.answers, entry.judgment?.cached])).toEqual([
				["stop", { a: 0.9, level: ["high", 0.8], grade: [1.7, 0.31] }, undefined],
				["stop", { c: 0.2 }, 1],
				["error", {}, undefined],
			]);
			for (const entry of journal) expect(entry.duration).toBeGreaterThanOrEqual(0);

			// Both requests about one state carry the cache's `judgment_state.hash`, under which the
			// state text and every rendered question live exactly once.
			const stateId = journal[0]!.judgment!.state;
			expect(journal[1]!.judgment!.state).toBe(stateId);
			expect(journal[2]!.judgment!.state).not.toBe(stateId);
			cache.close();
			using db = new Database(dbPath, { readonly: true });
			expect(
				Bun.zstdDecompressSync(
					db
						.query<{ content: Uint8Array }, [string]>("SELECT content FROM judgment_state WHERE hash=unhex(?)")
						.get(stateId)!.content,
				).toString(),
			).toBe(JSON.stringify({ body: "x", file: "a.ts" }));
			expect(
				db
					.query<{ name: string; instruction: string }, [string]>(
						"SELECT q.name, q.instruction FROM judgment_answer a JOIN judgment_question q ON q.id=a.question JOIN judgment_state s ON s.id=a.state WHERE s.hash=unhex(?) ORDER BY q.name",
					)
					.all(stateId),
			).toEqual([
				{ name: "a", instruction: "A?" },
				{ name: "c", instruction: "C?" },
				{ name: "grade", instruction: "Grade it." },
				{ name: "level", instruction: TIER_QUESTION.instructions },
			]);
		});

		it("shares TypeSafe Jev image cache entries across ignored detail values", async () => {
			using tempDir = TempDir.createSync("omp-judgment-typesafe-image-cache-");
			using cache = openCache(tempDir);
			const model = {
				...JEV_PREVIEW,
				input: ["text", "image"],
				cost: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;
			const { judge } = setup([model]);
			const { spy } = mockFetch(() =>
				Response.json({
					model: "jev-1.13.0",
					answers: { visible: { type: "noul", noul: 0.75 } },
					usage: { input_tokens: 10 },
				}),
			);
			const onUsage = vi.fn();
			const chain = judge({ onUsage, cache });
			const request = { state: { file: "a.ts", body: "x" }, questions: VISIBLE };

			const low = await chain.judge({ ...request, images: [{ ...JEV_IMAGE, detail: "low" }] });
			const high = await chain.judge({ ...request, images: [{ ...JEV_IMAGE, detail: "high" }] });

			expect(low.answers.visible).toEqual({ type: "noul", noul: 0.75 });
			expect(high.answers.visible).toEqual(low.answers.visible);
			expect(low.usage.cost.total).toBe(0.01);
			expect(high.usage).toEqual({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			expect(spy).toHaveBeenCalledTimes(1);
			expect(onUsage).toHaveBeenCalledTimes(1);
		});

		it("keys native answer caching by ordered image digests and detail without persisting payloads", async () => {
			using tempDir = TempDir.createSync("omp-judgment-image-cache-");
			const dbPath = path.join(tempDir.path(), "judgment-cache.db");
			const cache = JudgmentCache.open(dbPath);
			const identity = (images: ImageContent[]) =>
				cache.lookup("identity", { state: "same", questions: VISIBLE, images }).stateId;
			const ids = [
				identity([IMAGE_ONE, IMAGE_TWO]),
				identity([IMAGE_TWO, IMAGE_ONE]),
				identity([{ ...IMAGE_ONE, mimeType: "image/jpeg" }, IMAGE_TWO]),
			];
			expect(new Set(ids).size).toBe(3);

			const { judge } = setup([OPENAI_DECISIONS]);
			let probability = 0.75;
			const { spy } = mockFetch(() => predicate(probability));
			const chain = judge({ cache });
			const request = { state: "same", questions: VISIBLE, images: [IMAGE_ONE] };
			const withDetail = (detail: ImageContent["detail"]) => ({ ...request, images: [{ ...IMAGE_ONE, detail }] });
			const visibleOf = async (req: typeof request, next?: number) => {
				if (next !== undefined) probability = next;
				return (await chain.judge(req)).answers.visible.noul;
			};
			await chain.judge(request);
			await chain.judge({ ...request, images: [IMAGE_TWO] });
			await chain.judge(request);
			expect(await visibleOf(withDetail("low"), 0.2)).toBe(0.2);
			expect(await visibleOf(withDetail("high"), 0.9)).toBe(0.9);
			expect(await visibleOf(withDetail("low"))).toBe(0.2);
			expect(await visibleOf(withDetail("auto"))).toBe(0.75);
			expect(spy).toHaveBeenCalledTimes(4);

			using db = new Database(dbPath, { readonly: true });
			const states = db.query<{ content: Uint8Array }, []>("SELECT content FROM judgment_state").all();
			expect(states).toHaveLength(4);
			for (const { content } of states) {
				const state = Bun.zstdDecompressSync(content).toString();
				expect(state).toStartWith("multimodal-judgment-cache-v1:");
				expect(state).toContain('"digest"');
				expect(state).not.toContain(IMAGE_ONE.data);
				expect(state).not.toContain(IMAGE_TWO.data);
			}
		});

		it("rejects malformed image aliases before serving native cached answers", async () => {
			using tempDir = TempDir.createSync("omp-judgment-image-cache-validation-");
			using cache = openCache(tempDir);
			const { judge } = setup([OPENAI_DECISIONS]);
			const request = { state: "same", questions: VISIBLE, images: [IMAGE_TWO] };
			const { spy } = mockFetch(() => predicate());
			const chain = judge({ cache });
			const withImage = (image: Partial<ImageContent>) => ({ ...request, images: [{ ...IMAGE_TWO, ...image }] });

			const cached = await chain.judge(request);
			expect(cached.answers.visible).toEqual({ type: "noul", noul: 0.75 });
			await expect(chain.judge(withImage({ data: `${IMAGE_TWO.data}=` }))).rejects.toThrow(
				"judgment: images[0] must contain non-empty base64 data",
			);
			const unpadded = await chain.judge(withImage({ data: IMAGE_TWO.data.replace(/=+$/, "") }));
			expect(unpadded.answers.visible).toEqual(cached.answers.visible);
			// The wire lowercases MIME types, so a case variant is the same image.
			const uppercase = await chain.judge(withImage({ mimeType: "IMAGE/PNG" }));
			expect(uppercase.answers.visible).toEqual(cached.answers.visible);
			expect(spy).toHaveBeenCalledTimes(1);
		});
	});

	it("bills a chat-backed judgment once per completion attempt on the ledger and in telemetry", async () => {
		const { judge } = setup([ONLINE]);
		const replies = ["no idea", "level: high"];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context) => {
			const response = reply(model, replies.shift() ?? "");
			response.usage.cost = { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 };
			return response;
		});
		const onUsage = vi.fn();
		const events: ChatUsageEvent[] = [];

		// Telemetry hooks fire synchronously inside the attempt report.
		const result = await judge({ onUsage, telemetry: { onChatUsage: event => void events.push(event) } }).judge(
			LEVEL_REQUEST,
		);

		expect(result.answers.level.choice).toBe("high");
		// Two attempts (initial + format correction): each billed once, never re-billed from the aggregate result.
		expect(onUsage.mock.calls.map(([usage]) => usage.usage.cost.total)).toEqual([0.01, 0.01]);
		const cost = { usd: 0.01, inputUsd: 0.01, outputUsd: 0 };
		expect(events.map(event => [event.operation, event.cost])).toEqual([
			["judgment", cost],
			["judgment", cost],
		]);
	});
});

describe("ChainJudge hedging", () => {
	it("races a pending native judge against the configured native fallback after the delay and aborts the loser", async () => {
		using fixture = hedgeLoopback({ hedgeAfterMs: 500 });
		vi.useFakeTimers();
		const pending = fixture.judge.judge(HEDGE_REQUEST);
		await fixture.primaryStarted();
		vi.advanceTimersByTime(500);
		const result = await pending;
		expect(result.model).toBe("loopback-backup");
		expect(fixture.attempted).toEqual(["loopback-primary", "loopback-backup"]);
		await fixture.primaryCancelled;
		await fixture.primaryUsage;
		expect(fixture.usages).toEqual([
			{ model: "loopback-backup", stopReason: "stop" },
			{ model: "loopback-primary", stopReason: "aborted" },
		]);
	});

	it("races a pending prompted judge against the configured native fallback and aborts the prompted request", async () => {
		using fixture = hedgeLoopback({ hedgeAfterMs: 500, promptedPrimary: true });
		const promptedStarted = Promise.withResolvers<void>();
		const promptedAborted = Promise.withResolvers<void>();
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context, options) => {
			options?.signal?.addEventListener("abort", () => promptedAborted.resolve(), { once: true });
			promptedStarted.resolve();
			await promptedAborted.promise;
			return reply(model, "", "aborted");
		});
		vi.useFakeTimers();
		const pending = fixture.judge.judge(HEDGE_REQUEST);
		await promptedStarted.promise;
		vi.advanceTimersByTime(500);
		const result = await pending;
		expect(result.model).toBe("loopback-backup");
		expect(fixture.attempted).toEqual(["loopback-backup"]);
		await promptedAborted.promise;
	});

	it("does not hedge when the setting is off", async () => {
		using fixture = hedgeLoopback({ hedgeAfterMs: 0 });
		vi.useFakeTimers();
		const pending = fixture.judge.judge(HEDGE_REQUEST);
		await fixture.primaryStarted();
		// Well past any hedge delay, within the native request's own 10-second deadline.
		vi.advanceTimersByTime(5_000);
		fixture.answerPrimary(true);
		expect((await pending).model).toBe("loopback-primary");
		expect(fixture.credentialed).toEqual(["loopback-primary"]);
		expect(fixture.attempted).toEqual(["loopback-primary"]);
	});

	it("never hedges to an implicit candidate, which still takes over after a failure", async () => {
		using fixture = hedgeLoopback({ hedgeAfterMs: 500, configuredFallback: false });
		vi.useFakeTimers();
		const slow = fixture.judge.judge(HEDGE_REQUEST);
		await fixture.primaryStarted();
		vi.advanceTimersByTime(5_000);
		fixture.answerPrimary(true);
		expect((await slow).model).toBe("loopback-primary");
		expect(fixture.credentialed).toEqual(["loopback-primary"]);

		const failed = fixture.judge.judge(HEDGE_REQUEST);
		await fixture.primaryStarted();
		fixture.answerPrimary(false);
		expect((await failed).model).toBe("typesafe/jev-1.14");
		expect(fixture.attempted).toEqual(["loopback-primary", "loopback-primary", "typesafe/jev-1.14"]);
	});

	it("warns once when the hedge delay is not below the attempt timeout", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		warnIfHedgeShadowed(0, 3_000);
		warnIfHedgeShadowed(2_999, 3_000);
		expect(warn).not.toHaveBeenCalled();
		warnIfHedgeShadowed(3_000, 3_000);
		warnIfHedgeShadowed(3_000, 3_000);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[1]).toEqual({ hedgeAfterMs: 3_000, attemptTimeoutMs: 3_000 });
		warnIfHedgeShadowed(5_000, 3_000);
		expect(warn).toHaveBeenCalledTimes(2);
	});
});
