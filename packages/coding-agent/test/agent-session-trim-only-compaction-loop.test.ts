import { describe, expect, it, vi } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction";
import {
	cfgCompactionMethodOrder,
	cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { type CompactionCheckResult, SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as spotlightAccess from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { SpotlightClient, SpotlightError } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { assistantMessage, stubTool, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

const TRIGGER = 230_000;
const BAND = TRIGGER * 0.8;
const WARNING = "Compaction freed too little context to make progress";
const FAILED_WARNING = "Compaction failed repeatedly";
const OVERFLOW = "prompt is too long: 450000 tokens > 400000 maximum";

/** A 1440x900 PNG header; the counter reads its size, `id` makes the data unique. */
function screenshot(id: number): ImageContent {
	const bytes = Buffer.alloc(64);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	bytes.writeUInt32BE(1440, 16);
	bytes.writeUInt32BE(900, 20);
	bytes.set([8, 6, 0, 0, 0], 24);
	bytes.writeUInt32BE(id, 40);
	return { type: "image", data: bytes.toString("base64"), mimeType: "image/png" };
}

const pasted = (lines: number) => Array.from({ length: lines }, (_, i) => `page ${i * 7919}`).join("\n");

function imagesIn(messages: readonly AgentMessage[]): string[] {
	const images: string[] = [];
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "toolResult" && message.role !== "assistant") continue;
		if (typeof message.content === "string") continue;
		for (const block of message.content) if (block.type === "image") images.push(block.data);
	}
	return images;
}

interface Scenario {
	methodOrder: CompactionMethod[];
	/**
	 * What the model does per request, in order; then a final answer. The user stops an `abort` before any output, an
	 * `empty` stop holds none, and a `length` stop is cut off.
	 */
	calls: ("look" | "read" | "recover" | "checkpoint" | "rewind" | "answer" | "empty" | "length" | "abort" | "fail")[];
	/** What the seeded screenshots cost together, just over the trigger by default. */
	imageTokens?: number;
	/** Screenshots before a `/clear`, no longer sent. */
	clearedImages?: number;
	/** Seeded text results before the screenshots, about 7,400 tokens each. */
	seededReads?: number;
	/** Frames of a snapcompact archive the history starts with. */
	archiveFrames?: number;
	/** The request that took the screenshots. */
	prompt?: string;
	/** A finished turn before the one that took the screenshots. */
	earlierTurn?: boolean;
	/** `@smol` has a model to run on. */
	smol?: boolean;
	/** All seeded screenshots come from one tool call instead of one each, with `run` from the first `look` of the run. */
	singleStep?: boolean | "run";
	/** Lines of text beside the screenshots of a `singleStep`, about 5 tokens each. */
	stepLines?: number;
	readLines?: number;
	/** What the provider bills for a request the local counter puts at `local`. */
	bill?: (local: number) => number;
	/** Hidden reasoning in every reply from request `from` to `to`; only a `signed` one is sent back and billed again. */
	reasoning?: { from: number; to?: number; tokens: number; signed: boolean };
	/** Requests (0-based) the provider rejects as too long. */
	overflowAt?: number;
	/** The model's window; the provider rejects what it bills above it. */
	window?: number;
	trigger?: number;
	/** `compaction.midTurnEnabled` as the user set it. */
	midTurn?: boolean;
	/** `compaction.asyncEnabled` as the user set it. */
	async?: boolean;
	/** Retries per summary request; none by default. */
	retries?: number;
	/** Runs on the settings a subagent derives from the user's. */
	subagent?: boolean;
	/** Lines of the system prompt, about 3 tokens each. */
	systemLines?: number;
	/** The provider holds the context and reports its size. */
	serverContext?: boolean;
	/** The provider reports the context the reply leaves, as Cursor does, but does not hold it. */
	reportsOccupancy?: boolean;
	/** Messages queued at request `at`: steering during its tool call, others during the reply; `live` is accepted there. */
	queued?: { at: number; queue: "steering" | "live" | "followUp" | "aside"; text: string }[];
}

describe("trim-only compaction that cannot free enough", () => {
	const harness = useSessionHarness();

	function start(scenario: Scenario) {
		// Replies are matched by timestamp, and a scripted provider can answer twice within one millisecond.
		let clock = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => ++clock);
		harness.authStorage.keys.setRuntime("mock", "test-key");
		harness.authStorage.keys.setRuntime("stencil", "test-key");
		vi.spyOn(spotlightAccess, "spotlightSessionAccess").mockReturnValue("granted");
		vi.spyOn(SpotlightClient.prototype, "rank").mockImplementation(async request => ({
			scores: Object.fromEntries(Object.keys(request.questions).map(key => [key, request.items.map(() => 0.1)])),
			inputTokens: 1,
			costUsd: 0,
			ms: 1,
			requestId: null,
		}));

		const requests: { hashes: string[]; images: string[]; input: number; newest: string; text: string }[] = [];
		const lines = scenario.readLines ?? 60;
		const window = scenario.window ?? 400_000;
		const trigger = scenario.trigger ?? TRIGGER;
		const systemPrompt = [Array.from({ length: scenario.systemLines ?? 0 }, (_, i) => `rule ${i * 7919}`).join("\n")];
		const { reasoning } = scenario;
		const mock = createMockModel({
			// Claude bills signed reasoning again at the size of the turn's output.
			...(reasoning && { id: "claude-sonnet-4-5", reasoning: true }),
			contextWindow: window,
			handler: async ({ messages }, options): Promise<MockResponse> => {
				const index = requests.length;
				const local = tokenizer.countMessages(messages as AgentMessage[]) + tokenizer.countTokens(systemPrompt[0]!);
				const input = scenario.bill?.(local) ?? local;
				requests.push({
					hashes: messages.map(({ role, content }) => Bun.hash(JSON.stringify([role, content])).toString()),
					images: imagesIn(messages),
					input,
					newest: JSON.stringify(messages.at(-1)!.content),
					text: JSON.stringify(messages),
				});
				if (index === scenario.overflowAt || input > window) {
					state.overflows.push(index);
					return { stopReason: "error", errorMessage: OVERFLOW };
				}
				await queueDuring("followUp", index);
				await queueDuring("aside", index);
				if (await queueDuring("live", index)) {
					(await options?.liveSteering?.claim(new AbortController().signal))?.accept();
				}
				const call = scenario.calls[index];
				if (call === "fail") return { stopReason: "error", errorMessage: "400 invalid request" };
				if (call === "abort") {
					void state.session.abort();
					return { delayMs: 60_000 };
				}
				const hidden =
					reasoning && index >= reasoning.from && index <= (reasoning.to ?? index) ? reasoning : undefined;
				const thinking = hidden
					? [{ type: "thinking" as const, thinking: "hm", ...(hidden.signed && { thinkingSignature: "c2ln" }) }]
					: [];
				const usage = {
					input,
					output: 20 + (hidden?.tokens ?? 0),
					...(hidden && { reasoningTokens: hidden.tokens }),
					...((scenario.serverContext || scenario.reportsOccupancy) && {
						contextTokens: input + 20 + (hidden?.tokens ?? 0),
						contextTokensSource: "server" as const,
					}),
				};
				if (call === "empty") return { content: [], usage: { input, output: 0 } };
				if (call === "length") return { content: ["The pages sh"], stopReason: "length", usage };
				if (!call || call === "answer") return { content: [...thinking, "done"], usage };
				const spill = [...JSON.stringify(messages).matchAll(/local:\/\/\d+\.log/g)].at(-1)?.[0];
				const path = call === "recover" && spill ? spill : `src/file-${index}.ts`;
				const name = call === "recover" ? "read" : call;
				const response = toolCallResponse(name, name === "read" ? { path } : {}, `run-${index}`);
				return { ...response, content: [...thinking, ...(response.content ?? [])], usage };
			},
		});
		// Only a model that takes images can have its archive rendered again.
		if (scenario.archiveFrames) mock.input.push("image");
		const tokenizer = new Tokenizer(mock);

		const sessionManager = SessionManager.inMemory(harness.cwd);
		const seeded: string[] = [];
		const seedStep = (id: number, images: ImageContent[], text = `screenshot ${id}`) => {
			seeded.push(...images.map(image => image.data));
			const call = assistantMessage("", {
				api: "mock",
				provider: "mock",
				model: mock.id,
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: `seed-${id}`, name: "look", arguments: {} }],
			});
			sessionManager.appendMessage(call);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: `seed-${id}`,
				toolName: "look",
				isError: false,
				content: [{ type: "text", text }, ...images],
				timestamp: Date.now(),
			});
		};
		const perImage = tokenizer.imageTokens({ width: 1440, height: 900 });
		if (scenario.clearedImages) {
			sessionManager.appendMessage({ role: "user", content: "An older task", timestamp: Date.now() });
			for (let i = 0; i < scenario.clearedImages; i++) seedStep(20_000 + i, [screenshot(20_000 + i)]);
			seeded.length = 0;
			sessionManager.appendResetBoundary();
		}
		if (scenario.earlierTurn) {
			sessionManager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
			sessionManager.appendMessage(assistantMessage("Hi", { api: "mock", provider: "mock", model: mock.id }));
		}
		const task = sessionManager.appendMessage({
			role: "user",
			content: scenario.prompt ?? "Check every page",
			timestamp: Date.now(),
		});
		if (scenario.archiveFrames) {
			const text = Array.from({ length: 40 }, (_, i) => `¶user: turn ${i}\n¶ai: reply ${i}`).join("\n");
			const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8, variant: "bw" };
			sessionManager.appendCompaction("archived", "archived", task, TRIGGER, {
				method: "snapcompact",
				preserveData: {
					snapcompact: {
						frames: Array(scenario.archiveFrames).fill(frame),
						text,
						totalChars: text.length,
						truncatedChars: 0,
					},
				},
			});
		}
		for (let i = 0; i < (scenario.seededReads ?? 0); i++) {
			seedStep(30_000 + i, [], Array.from({ length: 1_400 }, (_, n) => `${i}.${n}: value ${n * 7919}`).join("\n"));
		}
		const count = Math.ceil((scenario.imageTokens ?? trigger + 3_000) / perImage);
		const shots = Array.from({ length: count }, (_, id) => screenshot(id));
		const stepText = Array.from({ length: scenario.stepLines ?? 1 }, (_, n) => `screenshot ${n * 7919}`).join("\n");
		if (scenario.singleStep === "run") seeded.push(...shots.map(shot => shot.data));
		else if (scenario.singleStep) seedStep(0, shots, stepText);
		else for (const [id, shot] of shots.entries()) seedStep(id, [shot]);

		const look = stubTool("look", async () => ({
			content:
				scenario.singleStep === "run" && requests.length === 1
					? [{ type: "text", text: stepText }, ...shots]
					: [{ type: "text", text: "page" }, screenshot(10_000 + requests.length)],
		}));
		const read = stubTool("read", async () => {
			await queueDuring("steering", requests.length - 1);
			return {
				content: [
					{
						type: "text",
						text: Array.from(
							{ length: lines },
							(_, i) => `${requests.length}.${i}: value ${i * 7919} of the page`,
						).join("\n"),
					},
				],
			};
		});
		const checkpoint = stubTool("checkpoint", async () => ({
			content: [{ type: "text", text: "checkpoint" }],
			details: { startedAt: "2026-01-01T00:00:00.000Z" },
		}));
		const rewind = stubTool("rewind", async () => ({
			content: [{ type: "text", text: "rewind requested" }],
			details: { report: "nothing found", rewound: true },
		}));
		const tools = [look, read, checkpoint, rewind];
		const userSettings = {
			"compaction.enabled": true,
			"compaction.methodOrder": scenario.methodOrder,
			"compaction.thresholdTokens": trigger,
			"compaction.midTurnEnabled": scenario.midTurn ?? true,
			"compaction.idleEnabled": false,
			"compaction.asyncEnabled": scenario.async ?? true,
			...(scenario.retries && {
				"retry.enabled": true,
				"retry.maxRetries": scenario.retries,
				"retry.baseDelayMs": 1,
			}),
			"compaction.autoContinue": false,
			"spotlight.experiment.enabled": true,
			"todo.enabled": false,
			...(scenario.smol && { modelRoles: { smol: "anthropic/claude-haiku-4-5" } }),
		};
		const { session, settings } = harness.create({
			mock,
			model: mock,
			sessionManager,
			tools,
			agent: {
				convertToLlm,
				initialState: {
					model: mock,
					systemPrompt,
					tools,
					messages: sessionManager.buildSessionContext().messages,
				},
			},
			settings: userSettings,
			...(scenario.subagent && {
				config: { agentKind: "sub", settings: createSubagentSettings(Settings.isolated(userSettings)) },
			}),
		});
		if (scenario.serverContext) {
			session.providerSessionState.set("server", { close: () => {}, managesServerContext: () => true });
		}
		const queueDuring = async (queue: "steering" | "live" | "followUp" | "aside", at: number) => {
			const entries = scenario.queued?.filter(entry => entry.queue === queue && entry.at === at) ?? [];
			for (const { text } of entries) {
				const message: AgentMessage = { role: "user", content: text, timestamp: Date.now() };
				if (queue === "followUp") session.agent.followUp(message);
				else if (queue !== "aside") session.agent.steer(message);
				else {
					const aside = { customType: "job-result", content: text, display: false, attribution: "agent" } as const;
					await session.sendCustomMessage(aside, { deliverAs: "aside" });
				}
			}
			return entries.length > 0;
		};
		const state = {
			session,
			sessionManager,
			settings,
			task,
			requests,
			seeded,
			/** Request index each automatic pass ran before. */
			passes: [] as number[],
			overflows: [] as number[],
			warnings: [] as string[],
			/** Requests whose prefix differs from the request before, so the provider's cache cannot serve it. */
			rewrites: () =>
				requests.flatMap(({ hashes }, i) =>
					i > 0 && requests[i - 1]!.hashes.some((hash, j) => hashes[j] !== hash) ? [i] : [],
				),
		};
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") {
				// The rescue after the last method announces itself too, but belongs to the same pass.
				const methods: readonly string[] = cfgCompactionMethodOrder.get(settings);
				if (methods.includes(event.action)) state.passes.push(requests.length);
			} else if (event.type === "notice" && event.level === "warning") state.warnings.push(event.message);
		});
		return state;
	}

	const repeat = (call: Scenario["calls"][number], times: number) => Array<typeof call>(times).fill(call);

	it.each([
		{ methodOrder: ["spotlight"], call: "read" },
		{ methodOrder: ["spotlight"], call: "recover" },
		{ methodOrder: ["spotlight", "smolscan", "shake"], call: "read" },
	] as const)("keeps the prompt prefix across tool steps: $methodOrder, $call", async scenario => {
		const state = start({ ...scenario, methodOrder: [...scenario.methodOrder], calls: repeat(scenario.call, 12) });
		await state.session.prompt("go on");
		expect(state.requests).toHaveLength(13);
		expect(state.rewrites()).toEqual([]);
		expect(new Set(state.passes)).toEqual(new Set([0]));
	});

	it("keeps the prompt prefix across separate short turns", async () => {
		const state = start({ methodOrder: ["spotlight"], calls: [] });
		for (let turn = 0; turn < 6; turn++) await state.session.prompt(`question ${turn}`);
		expect(state.rewrites()).toEqual([]);
		expect(state.passes).toEqual([0]);
	});

	it.each([false, true])("does not rewrite or pause when @smol lacks a model or key: configured %p", async smol => {
		const state = start({ methodOrder: ["smolscan"], smol, seededReads: 3, calls: [] });
		if (smol) {
			vi.spyOn(harness.modelRegistry, "getApiKey").mockImplementation(async model =>
				model.provider === "anthropic" ? undefined : "test-key",
			);
		}
		await state.session.prompt("first");
		await state.session.prompt("second");
		expect(state.requests.map(({ images }) => images)).toEqual([state.seeded, state.seeded]);
		expect(state.requests[0]!.text).toContain("0.1399: value");
		expect(state.warnings).toEqual([]);
		expect(state.passes).toContain(1);
	});

	it("does not publish image removal when cancelled while the append waits", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({ methodOrder: ["spotlight", "smolscan"], earlierTurn: true, smol: true, calls: [] });
		const manager = state.sessionManager;
		const append = manager.appendShakeDelta.bind(manager);
		const waiting = Promise.withResolvers<void>();
		const replay = Promise.withResolvers<string[]>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(manager, "appendShakeDelta").mockImplementation(async (delta, assertCurrent) => {
			if (!delta.ops.some(op => op.kind === "images")) return append(delta, assertCurrent);
			waiting.resolve();
			await release.promise;
			try {
				return await append(delta, assertCurrent);
			} finally {
				// Check this append, not a later pass triggered by the reply.
				replay.resolve(imagesIn(manager.buildSessionContext().messages));
			}
		});
		const ended = Promise.withResolvers<{ committed: boolean; aborted: boolean }>();
		state.session.subscribe(event => {
			if (event.type !== "auto_compaction_end" || event.action !== "smolscan") return;
			ended.resolve({ committed: event.result !== undefined, aborted: event.aborted });
		});
		const prompt = state.session.prompt("go on");
		await waiting.promise;
		state.session.abortCompaction();
		release.resolve();
		// The summary stays committed, so the transcript has to be rebuilt.
		expect(await ended.promise).toEqual({ committed: true, aborted: false });
		await prompt;
		expect(await replay.promise).toEqual(state.seeded);
		// Nor does the cancelled rescue claim a pause it did not start.
		expect(state.sessionManager.getLatestCompaction()?.warning).toBeUndefined();
	});

	it.each([
		{ ending: "recovers", action: "shake", seededReads: 11, imageTokens: 0 },
		{ ending: "dead end", action: "shake", seededReads: 6, imageTokens: 100_000 },
		{ ending: "cancel", action: "shake", seededReads: 11, imageTokens: 0 },
		{ ending: "recovers", action: "snapcompact", archiveFrames: 45, imageTokens: 20_000 },
	] as const)("releases input held by the final rescue: $action, $ending", async ({ ending, action, ...history }) => {
		const elides = action === "shake";
		const state = start({
			...history,
			methodOrder: [elides ? "smolscan" : "spotlight"],
			smol: elides,
			...(elides && { trigger: 100_000 }),
			calls: ["read", "read", "read"],
			readLines: 1_000,
		});
		const { session, sessionManager: manager } = state;
		let running = 0;
		// The composer queues input while `isCompacting` is set, and sends it on the next end event.
		const held: { compacting: boolean; running: number }[] = [];
		const released: { action: string; aborted: boolean; rebuilds: boolean }[] = [];
		const hold = () => {
			held.push({ compacting: session.isCompacting, running });
			if (ending === "cancel") session.abortCompaction();
		};
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") running++;
			if (event.type !== "auto_compaction_end") return;
			running--;
			if (held.length > released.length) {
				released.push({ action: event.action, aborted: event.aborted, rebuilds: event.result !== undefined });
			}
		});
		if (elides) {
			const append = manager.appendShakeDelta.bind(manager);
			vi.spyOn(manager, "appendShakeDelta").mockImplementation(async (delta, assertCurrent) => {
				hold();
				return append(delta, assertCurrent);
			});
		} else {
			const append = manager.appendCompaction.bind(manager);
			vi.spyOn(manager, "appendCompaction").mockImplementation((...args) => {
				hold();
				return append(...args);
			});
		}
		// No new prompt, which would open a second turn for smolscan.
		if (elides) await session.agent.continue();
		else await session.prompt("go on");
		await session.waitForIdle();
		expect(held[0]).toEqual({ compacting: true, running: 1 });
		expect(running).toBe(0);
		expect(released).toHaveLength(held.length);
		expect(released[0]).toEqual({ action, aborted: ending === "cancel", rebuilds: !elides });
		expect(state.warnings).toHaveLength(ending === "dead end" ? 1 : 0);
	});

	it("starts no pause when the model changes during the final rescue", async () => {
		const state = start({
			methodOrder: ["smolscan"],
			smol: true,
			trigger: 100_000,
			seededReads: 6,
			imageTokens: 100_000,
			calls: ["read", "read"],
			readLines: 1_000,
		});
		const { session, sessionManager: manager } = state;
		const next = createMockModel({ id: "next-model", contextWindow: 400_000 });
		const append = manager.appendShakeDelta.bind(manager);
		const rescue = vi.spyOn(manager, "appendShakeDelta").mockImplementationOnce(async (delta, assertCurrent) => {
			await session.setModelTemporary(next);
			return append(delta, assertCurrent);
		});
		// No new prompt, which would open a second turn for smolscan.
		await session.agent.continue();
		await session.waitForIdle();
		expect(session.model?.id).toBe("next-model");
		// The new model gets a pass of its own, whose dead end is the only one reported.
		expect(rescue.mock.calls.length).toBeGreaterThan(1);
		expect(state.warnings).toHaveLength(1);
	});

	it("keeps the pause when an empty stop is dropped and retried", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			calls: ["read", "read", "empty", "read", "read"],
			readLines: 300,
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(state.requests).toHaveLength(6);
		expect(state.passes).toEqual([0]);
		expect(state.rewrites()).toEqual([]);
		expect(state.warnings).toHaveLength(1);
	});

	it("ends the pause when a rewind moves to the checkpoint", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			calls: ["checkpoint", "read", "rewind"],
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(state.requests).toHaveLength(4);
		expect(state.passes).toEqual([0, 3]);
	});

	it("does not carry a pause to a sibling above the band", async () => {
		const state = start({ methodOrder: ["spotlight"], singleStep: true, calls: [] });
		const manager = state.sessionManager;
		const parent = manager.getLeafId()!;
		const sibling = manager.appendMessage(assistantMessage("other", { api: "mock", provider: "mock" }));
		manager.branch(parent);
		await state.session.prompt("first");
		expect(state.warnings).toHaveLength(1);
		await state.session.navigateTree(sibling);
		await state.session.prompt("second");
		expect(state.requests[1]!.input).toBeGreaterThan(TRIGGER);
		expect(state.passes).toEqual([0, 1]);
	});

	it("keeps every screenshot when only Spotlight is available", async () => {
		const state = start({ methodOrder: ["spotlight"], calls: repeat("look", 40) });
		await state.session.prompt("go on");
		expect(state.requests[0]!.images).toEqual(state.seeded);
		expect(state.requests.at(-1)!.images).toEqual([
			...state.seeded,
			...Array.from({ length: 40 }, (_, i) => screenshot(10_001 + i).data),
		]);
		expect(state.passes).toEqual([0]);
		expect(state.warnings).toEqual([expect.stringContaining(WARNING)]);
	});

	it("keeps the newest step's images, warns once and resumes after growth", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			calls: repeat("recover", 24),
			readLines: 300,
		});
		await state.session.prompt("go on");
		expect(state.requests.at(-1)!.images).toEqual(state.seeded);
		const [first, resumed] = state.passes;
		expect(first).toBe(0);
		expect(state.requests[resumed! - 1]!.input - state.requests[0]!.input).toBeGreaterThan(TRIGGER * 0.15);
		expect(state.passes.length).toBeLessThanOrEqual(3);
		expect(state.warnings).toHaveLength(1);
		expect(state.warnings[0]).toContain(WARNING);
	});

	it("does not warn again after a pass during the pause is cancelled", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			calls: repeat("read", 30),
			readLines: 300,
		});
		const rank = vi.mocked(SpotlightClient.prototype.rank);
		rank.mockImplementationOnce(async () => {
			state.session.abortCompaction();
			throw new DOMException("Aborted", "AbortError");
		});
		await state.session.prompt("go on");
		expect(rank.mock.calls.length).toBeGreaterThan(1);
		expect(state.passes.length).toBeGreaterThan(2);
		expect(state.warnings).toHaveLength(1);
	});

	it("pauses even when the provider bills a different price for images", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			calls: repeat("look", 12),
			bill: local => Math.round(232_000 + local * 0.02),
		});
		await state.session.prompt("go on");
		expect(state.rewrites().length).toBeLessThanOrEqual(1);
		expect(state.warnings).toEqual([expect.stringContaining(WARNING)]);
	});

	it.each([88_000, 94_000])(
		"runs a pass before the window is full while paused: %d image tokens",
		async imageTokens => {
			const state = start({
				methodOrder: ["spotlight"],
				window: 128_000,
				trigger: 108_800,
				systemLines: 5_900,
				singleStep: true,
				imageTokens,
				calls: ["answer", "read", "answer", "read", "answer", "read", "read", "answer"],
				readLines: 757,
			});
			for (let turn = 1; turn <= 4; turn++) await state.session.prompt(`turn ${turn}`);
			await state.session.waitForIdle();
			expect(state.overflows).toEqual([]);
			expect(state.requests).toHaveLength(8);
			expect(state.requests.at(-1)!.images).toEqual(state.seeded);
		},
	);

	it("makes room for a pasted prompt instead of pausing", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			seededReads: 9,
			imageTokens: 0,
			calls: repeat("read", 2),
		});
		await state.session.prompt(pasted(13_000));
		expect(state.warnings).toEqual([]);
		expect(state.requests).toHaveLength(3);
		for (const { input } of state.requests) expect(input).toBeLessThan(80_000);
	});

	it("does not drop images just to fit a pending prompt after smolscan commits", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["smolscan"],
			earlierTurn: true,
			smol: true,
			window: 200_000,
			trigger: 100_000,
			imageTokens: 74_000,
			calls: [],
		});
		await state.session.prompt(pasted(17_000));
		await state.session.waitForIdle();
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		expect(state.overflows).toEqual([]);
		const [first] = state.requests;
		expect(first!.images).toEqual(state.seeded);
	});

	it("keeps Spotlight's configured target before a large pasted prompt that fits the band", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			seededReads: 27,
			imageTokens: 0,
			calls: [],
		});
		const prompt = pasted(18_500);
		await state.session.prompt(prompt);
		expect(state.passes).toEqual([0]);
		const history = state.requests[0]!.input - new Tokenizer().countTokens(prompt);
		expect(history).toBeGreaterThan(50_000);
		expect(history).toBeLessThan(70_000);
		expect(state.warnings).toEqual([]);
	});

	it("trims a pasted prompt once it is no longer the newest one", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			imageTokens: 0,
			calls: ["answer", "read", "read"],
			readLines: 700,
		});
		await state.session.prompt(pasted(29_500));
		expect(state.requests[0]!.input).toBeGreaterThan(100_000);
		expect(state.warnings).toHaveLength(1);
		await state.session.prompt("next");
		// At the first step where it lies outside the protected tail, not once the context has grown further.
		expect(state.requests[2]!.input).toBeLessThan(80_000);
		expect(state.warnings).toHaveLength(1);
	});

	it("lets the model read results of 12% of the trigger while paused", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			imageTokens: 0,
			calls: repeat("recover", 8),
			readLines: 1_420,
		});
		await state.session.prompt(pasted(29_500));
		expect(state.requests).toHaveLength(9);
		for (const { newest } of state.requests.slice(1)) expect(newest).toContain("of the page");
		expect(state.warnings).toHaveLength(1);
		// A pass waits for two results the model has read, so it never removes the one it was about to see.
		expect(state.passes).toEqual([0, 3, 5, 7, 9]);
		expect(state.overflows).toEqual([]);
	});

	it.each(["abort", "fail"] as const)(
		"keeps a result while paused when the request that carried it got no reply: %s",
		async ending => {
			const state = start({
				methodOrder: ["spotlight"],
				window: 200_000,
				trigger: 100_000,
				singleStep: true,
				imageTokens: 110_000,
				calls: ["read", ending],
				readLines: 2_800,
			});
			await state.session.prompt("first");
			await state.session.waitForIdle();
			expect(state.requests).toHaveLength(2);
			expect(state.requests[1]!.input - state.requests[0]!.input).toBeGreaterThan(20_000);
			await state.session.prompt("go on");
			expect(state.requests).toHaveLength(3);
			expect(state.rewrites()).toEqual([]);
			expect(state.passes.filter(request => request <= 2)).toEqual([0]);
			expect(state.warnings).toHaveLength(1);
		},
	);

	it.each([19_000, 26_000])("keeps unread images even under window pressure: %d lines", async lines => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			systemLines: 20_000,
			singleStep: true,
			imageTokens: 8_000,
			calls: ["answer", "abort", "abort", "abort"],
		});
		await state.session.prompt("first");
		const unread = Array.from({ length: 16 }, (_, i) => screenshot(5_000 + i));
		await state.session.prompt("second", { images: unread.slice(0, 8) });
		await state.session.waitForIdle();
		await state.session.prompt("second, more", { images: unread.slice(8) });
		await state.session.waitForIdle();
		const newest = screenshot(6_000);
		await state.session.prompt("third", { images: [newest] });
		await state.session.waitForIdle();
		expect(state.warnings).toHaveLength(1);
		await state.session.prompt(pasted(lines));
		expect(state.requests).toHaveLength(5);
		expect(state.overflows).toEqual(lines === 26_000 ? [4] : []);
		const { images } = state.requests[4]!;
		const sent = [...unread, newest].map(({ data }) => data);
		expect(images).toEqual([...state.seeded, ...sent]);
	});

	it("lets smolscan replace an unread turn when retained screenshots leave no room", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["smolscan"],
			smol: true,
			window: 200_000,
			trigger: 100_000,
			imageTokens: 90_000,
			calls: ["read", "abort", "abort"],
			readLines: 1_400,
		});
		// No new prompt, so the screenshots stay in the turn that gets the result.
		await state.session.agent.continue();
		await state.session.waitForIdle();
		await state.session.prompt(pasted(8_000));
		await state.session.waitForIdle();
		await state.session.prompt(pasted(34_000));
		expect(state.requests).toHaveLength(4);
		expect(state.overflows).toEqual([]);
		expect(state.passes).toContain(3);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		expect(state.requests[3]!.text).not.toContain("of the page");
	});

	it("does not let smolscan replace a result that two requests in a row carried without a reply", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["smolscan"],
			smol: true,
			window: 200_000,
			trigger: 100_000,
			singleStep: true,
			imageTokens: 110_000,
			calls: ["read", "abort", "abort"],
			readLines: 1_400,
		});
		// No new prompt, so the screenshots stay in the turn that gets the result.
		await state.session.agent.continue();
		await state.session.waitForIdle();
		expect(state.passes).toEqual([1]);
		await state.session.prompt("second");
		await state.session.waitForIdle();
		await state.session.prompt("third");
		expect(state.requests).toHaveLength(4);
		expect(state.rewrites()).toEqual([]);
		expect(state.passes.filter(request => request <= 3)).toEqual([1]);
	});

	it("runs smolscan once @smol becomes usable", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["spotlight", "smolscan"],
			singleStep: true,
			// Below the trigger until the second turn, so the pause starts with an earlier turn already there.
			imageTokens: 227_500,
			calls: ["answer", ...repeat("read", 3), "answer", "answer"],
			readLines: 200,
		});
		await state.session.prompt("first");
		expect(state.passes).toEqual([]);
		await state.session.prompt("second");
		expect(state.sessionManager.getLatestCompaction()).toBeNull();
		expect(state.warnings).toHaveLength(1);
		cfgModelRoles.override(state.settings, { smol: "anthropic/claude-haiku-4-5" });
		await state.session.prompt("third");
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		expect(state.requests.at(-1)!.input).toBeLessThan(BAND);
	});

	it("runs a pass while paused when the results since the last reply no longer fit", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 128_000,
			trigger: 108_800,
			singleStep: true,
			imageTokens: 106_000,
			calls: ["answer", "read"],
			readLines: 1_300,
			bill: local => Math.round(local * 1.1),
		});
		await state.session.prompt("first");
		expect(state.warnings).toHaveLength(1);
		await state.session.prompt("second");
		await state.session.waitForIdle();
		expect(state.passes.slice(0, 2)).toEqual([1, 2]);
		expect(state.overflows).toEqual([]);
		expect(state.requests).toHaveLength(3);
	});

	it.each([
		{ name: "would not fit with it", tokens: 22_500, signed: true, passes: [0, 2] },
		{ name: "still fits with it", tokens: 16_000, signed: true, passes: [0] },
		{ name: "never gets it back", tokens: 30_000, signed: false, passes: [0] },
	])("counts the last reply's reasoning between tool steps while paused: $name", async scenario => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 170_000,
			singleStep: true,
			imageTokens: 171_000,
			calls: ["read", "read"],
			readLines: 400,
			reasoning: { from: 1, tokens: scenario.tokens, signed: scenario.signed },
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes.filter(request => request <= 2)).toEqual([...scenario.passes]);
		expect(state.rewrites()).toEqual(scenario.passes.slice(1));
		expect(state.requests).toHaveLength(3);
		expect(state.warnings).toHaveLength(1);
	});

	it.each([
		{ name: "would not fit with it", tokens: 22_500, signed: true, passes: [0, 2] },
		{ name: "still fits with it", tokens: 16_000, signed: true, passes: [0] },
		{ name: "never gets it back", tokens: 30_000, signed: false, passes: [0] },
	])("counts the last reply's reasoning before a typed prompt while paused: $name", async scenario => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 170_000,
			singleStep: true,
			imageTokens: 171_000,
			calls: ["read", "answer", "answer"],
			readLines: 400,
			reasoning: { from: 1, tokens: scenario.tokens, signed: scenario.signed },
		});
		await state.session.prompt("go on");
		await state.session.prompt(pasted(1_600));
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes.filter(request => request <= 2)).toEqual([...scenario.passes]);
		expect(state.rewrites()).toEqual(scenario.passes.slice(1));
		expect(state.requests).toHaveLength(3);
		expect(state.warnings).toHaveLength(1);
	});

	it.each([
		{ name: "would not fit with it", tokens: 22_500, passes: [0, 2] },
		{ name: "still fits with it", tokens: 16_000, passes: [0] },
	])("counts the last reply's reasoning before a queued follow-up while paused: $name", async ({ tokens, passes }) => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 170_000,
			singleStep: true,
			imageTokens: 171_000,
			calls: ["read", "answer", "answer"],
			readLines: 400,
			reasoning: { from: 1, tokens, signed: true },
			queued: [{ at: 1, queue: "followUp", text: pasted(1_600) }],
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes.filter(request => request <= 2)).toEqual([...passes]);
		expect(state.requests).toHaveLength(3);
	});

	it("does not count a reply twice that the reported context already holds", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 170_000,
			singleStep: true,
			imageTokens: 171_000,
			calls: ["read", "read"],
			readLines: 400,
			reasoning: { from: 1, tokens: 12_000, signed: true },
			reportsOccupancy: true,
		});
		await state.session.prompt("go on");
		expect(state.requests).toHaveLength(3);
		expect(state.passes.filter(request => request <= 2)).toEqual([0]);
	});

	it("counts the last reply's reasoning when steering joins a typed prompt while paused", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 170_000,
			singleStep: true,
			imageTokens: 171_000,
			calls: ["read", "answer", "answer"],
			readLines: 400,
			reasoning: { from: 1, tokens: 20_000, signed: true },
		});
		await state.session.prompt("go on");
		state.session.agent.steer({ role: "user", content: pasted(2_200), timestamp: Date.now() });
		await state.session.prompt(pasted(10));
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes.filter(request => request <= 2)).toEqual([0, 2]);
		expect(state.requests).toHaveLength(3);
	});

	it("runs a pass between tool steps when only the billed size of a result lifts the request over the trigger", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 190_000,
			singleStep: true,
			imageTokens: 163_000,
			calls: ["answer", "read"],
			readLines: 2_700,
			bill: local => Math.round(local * 1.1),
			reasoning: { from: 0, to: 0, tokens: 14_000, signed: false },
		});
		await state.session.prompt("first");
		await state.session.waitForIdle();
		expect(state.passes).toEqual([1]);
		await state.session.prompt("second");
		await state.session.waitForIdle();
		expect(state.passes.slice(0, 2)).toEqual([1, 2]);
		expect(state.overflows).toEqual([]);
	});

	it("runs a pass for a typed prompt that only the last reply's reasoning lifts over the trigger", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 190_000,
			singleStep: true,
			imageTokens: 180_000,
			calls: ["answer", "answer"],
			reasoning: { from: 0, tokens: 12_000, signed: true },
		});
		await state.session.prompt("first");
		await state.session.waitForIdle();
		// The whole reply counts at the end of its turn, so the pause starts there.
		expect(state.passes).toEqual([1]);
		expect(state.warnings).toHaveLength(1);
		const prompt = pasted(2_000);
		expect(state.requests[0]!.input + new Tokenizer().countTokens(prompt)).toBeLessThan(190_000);
		await state.session.prompt(prompt);
		expect(state.passes.slice(0, 2)).toEqual([1, 1]);
	});

	it.each([true, false])("keeps the prompt prefix while every reply reasons: sent back %p", async signed => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			calls: repeat("read", 12),
			reasoning: { from: 0, tokens: 3_000, signed },
		});
		await state.session.prompt("go on");
		expect(state.requests).toHaveLength(13);
		expect(state.rewrites()).toEqual([]);
		expect(state.passes).toEqual([0]);
		expect(state.warnings).toHaveLength(1);
	});

	it("runs a pass while paused when the provider would bill a typed prompt past the window", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 128_000,
			trigger: 108_800,
			singleStep: true,
			imageTokens: 100_000,
			calls: ["answer", "read", "answer", "answer"],
			readLines: 300,
			bill: local => Math.round(local * 1.1),
		});
		await state.session.prompt("first");
		await state.session.prompt("second");
		expect(state.warnings).toHaveLength(1);
		expect(state.passes).toEqual([1]);
		const stored = state.requests.at(-1)!.input;
		// Fits by the local count of the prompt, not by what the provider bills for it.
		const prompt = pasted(4_150);
		const local = new Tokenizer().countTokens(prompt);
		expect(stored + local).toBeLessThan(128_000);
		expect(stored + local * 1.1).toBeGreaterThan(128_000);
		await state.session.prompt(prompt);
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes[1]).toBe(3);
		expect(state.requests).toHaveLength(4);
	});

	it.each([false, true])(
		"runs a pass while paused when a queued follow-up would not fit: server context %p",
		async serverContext => {
			const state = start({
				methodOrder: ["spotlight"],
				window: 200_000,
				trigger: 100_000,
				singleStep: true,
				imageTokens: 110_000,
				calls: ["read", "read", "answer"],
				readLines: 900,
				serverContext,
				queued: [{ at: 2, queue: "followUp", text: pasted(21_500) }],
			});
			await state.session.prompt("go on");
			await state.session.waitForIdle();
			expect(state.overflows).toEqual([]);
			expect(state.passes.slice(0, 2)).toEqual([0, 3]);
			expect(state.requests).toHaveLength(4);
			expect(state.requests[3]!.newest).toContain("page 7919");
			expect(state.requests[3]!.images).toEqual(state.seeded);
		},
	);

	it.each([
		{ boundary: "between tool steps", calls: ["read", "read", "read", "answer"] },
		{ boundary: "after the answer", calls: ["read", "read", "answer"] },
	] as const)("runs a pass while paused when an aside would not fit: $boundary", async ({ calls }) => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			singleStep: true,
			imageTokens: 110_000,
			calls: [...calls],
			readLines: 900,
			queued: [{ at: 2, queue: "aside", text: pasted(21_500) }],
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes.slice(0, 2)).toEqual([0, 3]);
		expect(state.requests).toHaveLength(4);
		expect(state.requests[3]!.newest).toContain("page 7919");
		expect(state.requests[3]!.images).toEqual(state.seeded);
	});

	it("runs a pass while paused and idle when an aside that starts a run would not fit", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			singleStep: true,
			imageTokens: 110_000,
			calls: ["read", "answer", "answer"],
			readLines: 900,
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(state.passes).toEqual([0]);
		const aside = {
			customType: "job-result",
			content: pasted(23_500),
			display: false,
			attribution: "agent",
		} as const;
		await state.session.sendCustomMessage(aside, { deliverAs: "aside" });
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes.slice(0, 2)).toEqual([0, 2]);
		expect(state.requests).toHaveLength(3);
		expect(state.requests[2]!.newest).toContain("page 7919");
		expect(state.requests[2]!.images).toEqual(state.seeded);
	});

	it.each([
		{ name: "would not fit", prompt: 10, steering: 23_500, passes: [0, 2] },
		{ name: "fits beside a large prompt", prompt: 14_500, steering: 10, passes: [0] },
	])("counts steering that joins a typed prompt while paused: $name", async ({ prompt, steering, passes }) => {
		const expected: number[] = [...passes];
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			singleStep: true,
			imageTokens: 110_000,
			calls: ["read", "answer", "answer"],
			readLines: 900,
		});
		await state.session.prompt("go on");
		state.session.agent.steer({ role: "user", content: pasted(steering), timestamp: Date.now() });
		await state.session.prompt(pasted(prompt));
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.passes.filter(request => request <= 2)).toEqual(expected);
		expect(state.requests).toHaveLength(3);
	});

	it("leaves steering queued behind accepted live steering out of the next request", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			singleStep: true,
			imageTokens: 110_000,
			calls: ["read", "read", "read", "answer", "answer"],
			readLines: 900,
			queued: [
				{ at: 2, queue: "live", text: "look at the header" },
				{ at: 2, queue: "steering", text: pasted(21_500) },
			],
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(state.overflows).toEqual([]);
		expect(state.requests[3]!.newest).toContain("look at the header");
		// The paste goes out one request later, and only that one needs a pass.
		expect(state.passes.slice(0, 2)).toEqual([0, 4]);
		expect(state.rewrites()).toEqual([4]);
		expect(state.requests[4]!.newest).toContain("page 7919");
	});

	it.each([
		{ name: "steering that fits", queued: [{ at: 2, queue: "steering", text: pasted(12_000) }] },
		{
			name: "two follow-ups that fit one at a time",
			queued: [
				{ at: 3, queue: "followUp", text: pasted(14_000) },
				{ at: 3, queue: "followUp", text: pasted(14_000) },
			],
		},
	] as const)("stays paused before $name", async ({ queued }) => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 200_000,
			trigger: 100_000,
			singleStep: true,
			imageTokens: 105_000,
			calls: ["read", "read", "read", "answer"],
			readLines: 600,
			queued: [...queued],
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		// The request that carries the first queued message follows the one it was queued at.
		const carrier = queued[0].at + 1;
		expect(state.overflows).not.toContain(carrier);
		expect(state.requests[carrier]!.newest).toContain("page 7919");
		expect(state.passes.filter(request => request <= carrier)).toEqual([0]);
		expect(state.rewrites().filter(request => request <= carrier)).toEqual([]);
	});

	it.each([121_000, 124_500])(
		"lets the model read results when the trigger is close to the window: %d image tokens",
		async imageTokens => {
			const state = start({
				methodOrder: ["spotlight"],
				window: 128_000,
				trigger: 121_600,
				singleStep: true,
				imageTokens,
				calls: repeat("read", 5),
				readLines: 15,
			});
			await state.session.prompt("go on");
			expect(state.requests).toHaveLength(6);
			expect(state.passes.filter(request => request < 6)).toEqual([0]);
			for (const { newest } of state.requests.slice(1)) expect(newest).toContain("of the page");
		},
	);

	it("compacts at the next trigger after a pass near the window freed enough", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 128_000,
			trigger: 108_800,
			singleStep: true,
			imageTokens: 60_000,
			calls: ["read", "read", "answer", ...repeat("read", 24)],
			readLines: 380,
		});
		await state.session.prompt(Array.from({ length: 13_800 }, (_, i) => `page ${i * 7919}`).join("\n"));
		expect(state.warnings).toHaveLength(1);
		await state.session.prompt("next");
		const freed = state.requests.findIndex(({ input }, i) => i > 0 && input < 108_800 * 0.8);
		expect(state.passes).toContain(freed);
		// Each request after it stays below the trigger, because a pass ran before the one that would not.
		expect(state.passes.at(-1)).toBeGreaterThan(freed);
		expect(Math.max(...state.requests.slice(freed).map(({ input }) => input))).toBeLessThan(108_800);
	});

	it("runs smolscan once a new turn lets it replace the one that caused the pause", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["spotlight", "smolscan"],
			smol: true,
			singleStep: true,
			calls: repeat("read", 4),
		});
		await state.session.prompt("go on");
		// The pass before the prompt was stored had only one turn to work with.
		expect(state.requests[0]!.images).toEqual(state.seeded);
		expect(state.warnings).toHaveLength(1);
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		expect(Math.max(...state.requests.slice(1).map(({ input }) => input))).toBeLessThan(BAND);
		expect(new Set(state.passes)).toEqual(new Set([0, 1]));
	});

	it("does not count the prompt that caused the pause as growth", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			imageTokens: 205_000,
			calls: repeat("read", 4),
		});
		await state.session.prompt(Array.from({ length: 9_500 }, (_, i) => `page ${i * 7919}`).join("\n"));
		expect(state.requests[0]!.input).toBeGreaterThan(TRIGGER);
		expect(state.passes).toEqual([0]);
		expect(state.warnings).toHaveLength(1);
	});

	it("keeps the dead-end guard once the order gains a summarizing method", async () => {
		const handoff = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("");
		const state = start({ methodOrder: ["spotlight"], singleStep: true, calls: ["answer", ...repeat("read", 6)] });
		await state.session.prompt("first");
		expect(state.warnings).toEqual([expect.stringContaining(WARNING)]);
		cfgCompactionMethodOrder.override(state.settings, ["spotlight", "handoff"]);
		await state.session.prompt("second");
		// Before the prompt and at the first tool step; the second failure in a row pauses.
		expect(state.requests).toHaveLength(8);
		expect(handoff).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ subagent: false, midTurn: true, pauses: true },
		{ subagent: false, midTurn: false, pauses: false },
		{ subagent: true, midTurn: true, pauses: true },
		{ subagent: true, midTurn: false, pauses: true },
	])(
		"pauses only where a mid-turn check runs: subagent $subagent, setting $midTurn",
		async ({ pauses, ...scenario }) => {
			const state = start({ ...scenario, methodOrder: ["spotlight"], singleStep: true, calls: [] });
			for (let turn = 0; turn < 4; turn++) await state.session.prompt(`question ${turn}`);
			// Without the check, before and after every turn, as without a pause.
			expect(state.passes).toEqual(pauses ? [0] : [0, 1, 1, 2, 2, 3, 3, 4]);
			expect(state.warnings).toHaveLength(pauses ? 1 : 0);
			expect(state.requests.at(-1)!.images).toEqual(state.seeded);
		},
	);

	it("does not remove images from either side of /clear", async () => {
		const state = start({ methodOrder: ["spotlight"], clearedImages: 60, calls: [] });
		await state.session.prompt("go on");
		const [first] = state.requests;
		expect(first!.images).toEqual(state.seeded);
		expect(state.warnings).toEqual([expect.stringContaining(WARNING)]);
	});

	it("keeps images and does not pause when one ranking request fails", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			seededReads: 19,
			imageTokens: 90_000,
			calls: ["read"],
		});
		vi.mocked(SpotlightClient.prototype.rank).mockRejectedValueOnce(new SpotlightError("timed out", 0, "timeout"));
		await state.session.prompt("go on");
		expect(state.requests.map(({ images }) => images)).toEqual([state.seeded, state.seeded]);
		expect(state.requests[0]!.input).toBeGreaterThan(TRIGGER);
		expect(state.requests[1]!.input).toBeLessThanOrEqual(BAND);
		expect(state.warnings).toEqual([]);
	});

	it("keeps images when one @smol request fails after Spotlight freed something", async () => {
		vi.spyOn(ai, "completeSimple")
			.mockRejectedValueOnce(new Error("503 overloaded"))
			.mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["spotlight", "smolscan"],
			earlierTurn: true,
			smol: true,
			seededReads: 1,
			imageTokens: 226_000,
			calls: ["read"],
		});
		await state.session.prompt("go on");
		expect(state.requests[0]!.input).toBeLessThan(TRIGGER);
		expect(state.requests[0]!.images).toEqual(state.seeded);
		expect(state.warnings).toEqual([]);
	});

	it("keeps images when Spotlight fails and smolscan alone does not free enough", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["spotlight", "smolscan"],
			earlierTurn: true,
			smol: true,
			seededReads: 6,
			imageTokens: 186_000,
			calls: [],
		});
		vi.mocked(SpotlightClient.prototype.rank).mockRejectedValueOnce(new SpotlightError("timed out", 0, "timeout"));
		await state.session.prompt("go on");
		expect(state.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
		expect(state.requests[0]!.images).toEqual(state.seeded);
		expect(state.warnings).toEqual([]);
	});

	it("does not count a failed Spotlight request against a model selected while smolscan runs", async () => {
		const state = start({
			methodOrder: ["spotlight", "smolscan"],
			earlierTurn: true,
			smol: true,
			seededReads: 6,
			imageTokens: 186_000,
			calls: [],
		});
		vi.mocked(SpotlightClient.prototype.rank).mockRejectedValue(new SpotlightError("timed out", 0, "timeout"));
		const next = createMockModel({ id: "next-model", contextWindow: 400_000, handler: () => ({ content: ["ok"] }) });
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			if (state.session.model?.id === next.id) throw new Error("400 bad");
			await state.session.setModelTemporary(next);
			return assistantMessage("nothing to keep");
		});
		await state.session.prompt("go on");
		expect(state.session.model?.id).toBe("next-model");
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		// The new model had one failed pass of its own, after its reply.
		expect(state.passes).toHaveLength(4);
		expect(state.warnings).toEqual([]);
	});

	it("keeps an unread result on the first rescue when smolscan has only one turn", async () => {
		const state = start({
			methodOrder: ["smolscan"],
			smol: true,
			trigger: 100_000,
			seededReads: 11,
			imageTokens: 0,
			calls: repeat("read", 3),
			readLines: 1_000,
		});
		// No new prompt, which would open a second turn.
		await state.session.agent.continue();
		const [rescued] = state.passes;
		expect(rescued).toBeGreaterThan(0);
		expect(state.sessionManager.getLatestCompaction()).toBeNull();
		expect(state.requests[rescued!]!.input).toBeLessThanOrEqual(80_000);
		expect(state.requests[rescued!]!.newest).toContain("of the page");
		expect(state.warnings).toEqual([]);
	});

	it("trims an unread result on the first rescue when the request would not fit", async () => {
		const state = start({
			methodOrder: ["smolscan"],
			smol: true,
			window: 128_000,
			trigger: 100_000,
			prompt: pasted(26_000),
			imageTokens: 0,
			calls: ["read"],
			readLines: 4_700,
		});
		await state.session.agent.continue();
		expect(state.passes[0]).toBe(1);
		expect(state.overflows).toEqual([]);
		expect(state.requests).toHaveLength(2);
		expect(state.requests[1]!.newest).not.toContain("of the page");
	});

	it.each([
		{ methodOrder: ["spotlight", "smolscan"], failing: "smol", seededReads: 6 },
		{ methodOrder: ["spotlight", "smolscan"], failing: "smol", seededReads: 0 },
		{ methodOrder: ["spotlight"], failing: "spotlight", seededReads: 6 },
	] as const)(
		"pauses when $failing fails every time: $methodOrder, $seededReads older reads",
		async ({ methodOrder, failing, seededReads }) => {
			const smol = vi.spyOn(ai, "completeSimple").mockRejectedValue(new Error("401 invalid api key"));
			const state = start({
				methodOrder: [...methodOrder],
				earlierTurn: true,
				smol: true,
				seededReads,
				imageTokens: seededReads > 0 ? 224_000 : 233_000,
				calls: repeat("read", 24),
				readLines: 300,
			});
			const rank = vi.mocked(SpotlightClient.prototype.rank);
			if (failing === "spotlight") rank.mockRejectedValue(new SpotlightError("no route", 0, "transport"));
			await state.session.prompt("go on");
			expect(state.requests).toHaveLength(25);
			expect(state.requests.at(-1)!.images).toEqual(state.seeded);
			expect(state.warnings).toEqual([expect.stringContaining(WARNING)]);
			// Two failures start the pause; 24 results of about 4,000 tokens then allow at most two more passes.
			const failures = failing === "smol" ? smol : rank;
			expect(failures.mock.calls.length).toBeGreaterThanOrEqual(2);
			expect(failures.mock.calls.length).toBeLessThanOrEqual(4);
			expect(state.rewrites().length).toBeLessThanOrEqual(4);
		},
	);

	it("runs a pass after one failure when the next request would not fit", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			window: 128_000,
			trigger: 112_000,
			seededReads: 10,
			// One step above `keepRecentTokens`: the cut point stays the same at the next tool step.
			singleStep: true,
			imageTokens: 35_500,
			calls: ["read", "read"],
			readLines: 1_150,
		});
		vi.mocked(SpotlightClient.prototype.rank).mockRejectedValueOnce(new SpotlightError("timed out", 0, "timeout"));
		await state.session.prompt("go on");
		expect(state.passes).toEqual([1, 2]);
		expect(state.overflows).toEqual([]);
		expect(state.requests).toHaveLength(3);
		expect(state.requests[2]!.images).toEqual(state.seeded);
	});

	it.each([{ methodOrder: ["spotlight", "smolscan"] }, { methodOrder: ["smolscan"] }] as const)(
		"keeps an unread result when smolscan stays over the band: $methodOrder",
		async ({ methodOrder }) => {
			vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
			const state = start({
				methodOrder: [...methodOrder],
				smol: true,
				trigger: 100_000,
				imageTokens: 0,
				calls: ["answer", "read"],
				readLines: 1_000,
			});
			await state.session.prompt(pasted(31_000));
			expect(state.warnings).toHaveLength(1);
			await state.session.prompt(pasted(31_000));
			expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
			expect(state.requests).toHaveLength(3);
			expect(state.requests[2]!.input).toBeGreaterThan(80_000);
			expect(state.requests[2]!.newest).toContain("of the page");
		},
	);

	it.each([
		{ imageTokens: 15_000, seededReads: 5 },
		{ imageTokens: 0, seededReads: 7 },
	])(
		"trims read text to the band when Spotlight's target is above it: $imageTokens image tokens",
		async ({ imageTokens, seededReads }) => {
			const state = start({
				methodOrder: ["spotlight"],
				trigger: 60_000,
				systemLines: 3_100,
				seededReads,
				imageTokens,
				calls: [],
			});
			await state.session.prompt("go on");
			expect(state.requests[0]!.input).toBeLessThanOrEqual(48_000);
			expect(state.requests[0]!.images).toEqual(state.seeded);
			expect(state.warnings).toEqual([]);
		},
	);

	it("sizes a smolscan summary for the band instead of dropping images", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["smolscan"],
			smol: true,
			trigger: 60_000,
			systemLines: 3_100,
			seededReads: 6,
			imageTokens: 0,
			calls: repeat("look", 6),
		});
		await state.session.prompt("go on");
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		expect(state.requests.at(-1)!.images).toHaveLength(6);
		expect(state.requests.at(-1)!.input).toBeLessThanOrEqual(48_000);
		expect(state.warnings).toEqual([]);
	});

	it("shrinks a smolscan summary for a current turn that takes most of the band", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({
			methodOrder: ["smolscan"],
			smol: true,
			trigger: 60_000,
			systemLines: 3_100,
			seededReads: 2,
			imageTokens: 0,
			calls: repeat("look", 24),
		});
		await state.session.prompt("go on");
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		const [compacted] = state.passes;
		// The turn is above 40% of the room under the band.
		expect(compacted).toBeGreaterThan(9);
		expect(state.requests[compacted!]!.input).toBeLessThanOrEqual(48_000);
		expect(state.requests.map(({ images }) => images.length)).toEqual(state.requests.map((_, i) => i));
		expect(state.warnings).toEqual([]);
	});

	it("trims read text for the band before a result the model has not read", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			trigger: 60_000,
			systemLines: 3_100,
			seededReads: 5,
			imageTokens: 0,
			calls: ["read"],
			readLines: 1_900,
		});
		await state.session.prompt("go on");
		expect(state.passes).toEqual([1]);
		expect(state.requests[1]!.input).toBeLessThanOrEqual(48_000);
		expect(state.requests[1]!.newest).toContain("of the page");
	});

	it("keeps the existing image rescue after smolscan commits without freeing enough", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(assistantMessage("nothing to keep"));
		const state = start({ methodOrder: ["spotlight", "smolscan"], earlierTurn: true, smol: true, calls: [] });
		await state.session.prompt("go on");
		expect(state.sessionManager.getLatestCompaction()?.method).toBe("smolscan");
		const [first] = state.requests;
		expect(first!.input).toBeLessThanOrEqual(BAND);
		expect(first!.images).toEqual([]);
		expect(state.warnings).toEqual([]);
	});

	it("keeps images when a smaller snapcompact archive already frees enough", async () => {
		const state = start({ methodOrder: ["spotlight"], archiveFrames: 45, imageTokens: 20_000, calls: [] });
		await state.session.prompt("go on");
		expect(state.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(2);
		expect(imagesIn(state.session.messages)).toEqual(expect.arrayContaining(state.seeded));
		expect(state.warnings).toEqual([]);
	});

	it("leaves images alone when an overflow has nothing to trim", async () => {
		const state = start({ methodOrder: ["spotlight"], imageTokens: 200_000, calls: [], overflowAt: 0 });
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		expect(imagesIn(state.session.messages)).toEqual(state.seeded);
	});

	it("leaves images alone when an overflow trims enough for the window but not for the trigger", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			prompt: "Check every page listed in local://9.log",
			calls: repeat("recover", 3),
			readLines: 900,
			overflowAt: 3,
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		// One pass paused before the run, one trimmed the spill reads after the overflow.
		expect(state.passes).toEqual([0, 4]);
		expect(new Tokenizer().countMessages(state.session.messages)).toBeLessThan(state.requests[3]!.input);
		expect(imagesIn(state.session.messages)).toEqual(state.seeded);
	});

	it("recovers an overflow while paused, then compacts at the next trigger", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			imageTokens: 223_000,
			calls: repeat("read", 12),
			readLines: 1_000,
			overflowAt: 3,
		});
		await state.session.prompt("go on");
		await state.session.waitForIdle();
		// Paused at the first step, trimmed by the overflow, then again once enough was read.
		expect(state.passes.slice(0, 2)).toEqual([1, 4]);
		expect(state.passes.length).toBeGreaterThan(2);
		expect(state.overflows).toEqual([3]);
		expect(state.requests[4]!.input).toBeLessThan(TRIGGER);
		expect(state.requests.at(-1)!.images).toEqual(state.seeded);
		expect(state.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("ends the pause when /tree moves to a smaller branch", async () => {
		const state = start({
			methodOrder: ["spotlight"],
			singleStep: true,
			calls: ["answer", ...repeat("read", 15)],
			readLines: 2_000,
		});
		await state.session.prompt("first");
		expect(state.warnings).toHaveLength(1);
		await state.session.navigateTree(state.task);
		await state.session.prompt("start over");
		expect(state.passes).toHaveLength(2);
		expect(Math.max(...state.requests.slice(1).map(({ input }) => input))).toBeLessThanOrEqual(TRIGGER);
		expect(state.warnings).toHaveLength(1);
	});

	it("ends the pause after a manual /shake or a changed method order", async () => {
		const state = start({ methodOrder: ["spotlight"], singleStep: true, calls: ["read", "read"], readLines: 900 });
		await state.session.prompt("first");
		await state.session.prompt("still paused");
		expect(state.passes).toEqual([0]);
		expect((await state.session.shake("elide")).toolResultsDropped).toBeGreaterThan(0);
		await state.session.prompt("after /shake");
		expect(state.passes).toEqual([0, 4]);
		cfgCompactionMethodOrder.override(state.settings, ["shake"]);
		await state.session.prompt("after the change");
		expect(state.passes).toEqual([0, 4, 5]);
	});

	it("leaves a method order with a working summarizer alone", async () => {
		const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pages checked",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const state = start({ methodOrder: ["spotlight", "soft"], calls: repeat("read", 6) });
		await state.session.prompt("go on");
		expect(compact).toHaveBeenCalledTimes(1);
		expect(state.rewrites()).toEqual([]);
		expect(state.requests[0]!.input).toBeLessThan(BAND);
		expect(state.warnings).toEqual([]);
	});

	describe("with a summarizer that fails", () => {
		/** Start a session whose summary requests in automatic pass `n` (from 1) fail if `fails(n)`. */
		function startFailing(scenario: Scenario, fails: (pass: number) => boolean = () => true, message = "400 bad") {
			const summarizer = { passes: 0, committed: 0, manual: false };
			const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				if (!summarizer.manual && fails(summarizer.passes)) throw new Error(message);
				return {
					summary: "pages checked",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});
			const state = start({ async: false, earlierTurn: true, ...scenario });
			state.session.subscribe(event => {
				if (event.type === "auto_compaction_start") summarizer.passes++;
				if (event.type === "auto_compaction_end" && event.result) summarizer.committed++;
			});
			return { state, compact, summarizer };
		}

		it.each(
			[false, true].flatMap(subagent =>
				[false, true].flatMap(async => (["steps", "turns"] as const).map(across => ({ subagent, async, across }))),
			),
		)("warns once and pauses across $across: subagent $subagent, async $async", async ({ across, ...scenario }) => {
			const { state, compact } = startFailing({
				...scenario,
				methodOrder: ["spotlight", "soft"],
				calls:
					across === "steps"
						? repeat("read", 12)
						: Array.from({ length: 12 }, (_, i) => (i % 2 ? "answer" : "read")),
				readLines: 300,
			});
			if (across === "steps") await state.session.prompt("go on");
			else for (let turn = 0; turn < 6; turn++) await state.session.prompt(`question ${turn}`);
			expect(state.requests).toHaveLength(across === "steps" ? 13 : 12);
			expect(state.passes).toHaveLength(2);
			// Two passes, each with the session's model and one fallback.
			expect(compact).toHaveBeenCalledTimes(4);
			expect(state.rewrites()).toEqual([]);
			expect(state.warnings).toEqual([expect.stringContaining(FAILED_WARNING)]);
		});

		it.each([{ midTurn: true }, { midTurn: false }])(
			"summarizes when Spotlight throws an unexpected error: midTurn $midTurn",
			async ({ midTurn }) => {
				const { state, summarizer } = startFailing(
					{ methodOrder: ["spotlight", "soft"], midTurn, seededReads: 6, imageTokens: 224_000, calls: ["read"] },
					() => false,
				);
				vi.mocked(SpotlightClient.prototype.rank).mockRejectedValue(new Error("socket closed"));
				await state.session.prompt("go on");
				expect(summarizer.committed).toBe(1);
				expect(state.requests[0]!.input).toBeLessThan(BAND);
				expect(state.warnings).toEqual([]);
			},
		);

		it("summarizes and retries a cut-off reply when Spotlight throws an unexpected error", async () => {
			const { state, summarizer } = startFailing(
				{
					methodOrder: ["spotlight", "soft"],
					// The read passes the trigger and nothing checks before the next request, which is then cut off.
					midTurn: false,
					seededReads: 2,
					imageTokens: 200_000,
					calls: ["read", "length"],
					readLines: 3_000,
				},
				() => false,
			);
			const rank = vi.mocked(SpotlightClient.prototype.rank).mockRejectedValue(new Error("socket closed"));
			await state.session.prompt("go on");
			await state.session.waitForIdle();
			expect(state.requests[1]!.input).toBeGreaterThan(TRIGGER);
			expect(rank).toHaveBeenCalledTimes(1);
			expect(summarizer.committed).toBe(1);
			expect(state.requests).toHaveLength(3);
			expect(state.requests[2]!.input).toBeLessThan(BAND);
			expect(state.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		});

		it("summarizes an idle session when Spotlight throws an unexpected error", async () => {
			const { state, summarizer } = startFailing(
				{ methodOrder: ["spotlight", "soft"], seededReads: 2, imageTokens: 100_000, calls: [] },
				() => false,
			);
			const rank = vi.mocked(SpotlightClient.prototype.rank).mockRejectedValue(new Error("socket closed"));
			await state.session.prompt("go on");
			await state.session.runIdleCompaction({ methods: ["spotlight", "soft"] });
			expect(rank).toHaveBeenCalledTimes(1);
			expect(summarizer.committed).toBe(1);
		});

		it.each([{ methodOrder: ["spotlight", "soft"] }, { methodOrder: ["soft", "spotlight"] }] as const)(
			"pauses when Spotlight throws an unexpected error and the summarizer fails: $methodOrder",
			async ({ methodOrder }) => {
				const { state, compact } = startFailing({
					methodOrder: [...methodOrder],
					seededReads: 6,
					imageTokens: 224_000,
					calls: repeat("read", 6),
				});
				const rank = vi.mocked(SpotlightClient.prototype.rank).mockRejectedValue(new Error("socket closed"));
				await state.session.prompt("go on");
				expect(state.requests).toHaveLength(7);
				expect(rank).toHaveBeenCalledTimes(2);
				// Two passes, each with the session's model and one fallback.
				expect(compact).toHaveBeenCalledTimes(4);
				expect(state.warnings).toEqual([expect.stringContaining(FAILED_WARNING)]);
			},
		);

		it.each([
			{ methodOrder: ["spotlight", "soft"], failure: "throws", overflow: false },
			{ methodOrder: ["spotlight", "soft"], failure: "times out", overflow: false },
			{ methodOrder: ["spotlight", "soft"], failure: "throws", overflow: true },
			// A `shake` that ran leaves the newest results alone, so it does not show that no text is left to elide.
			{ methodOrder: ["spotlight", "shake", "soft"], failure: "times out", overflow: false },
			{ methodOrder: ["shake", "spotlight", "soft"], failure: "throws", overflow: false },
		] as const)(
			"elides text before it drops images when Spotlight $failure: $methodOrder, overflow $overflow",
			async ({ methodOrder, failure, overflow }) => {
				const error =
					failure === "throws" ? new Error("socket closed") : new SpotlightError("timed out", 0, "timeout");
				const { state, summarizer } = startFailing(
					{
						methodOrder: [...methodOrder],
						// Over the trigger, or below it and too much for a retry.
						...(overflow ? { trigger: 390_000, overflowAt: 1 } : {}),
						seededReads: 2,
						singleStep: "run",
						stepLines: 20_000,
						imageTokens: overflow ? 250_000 : 150_000,
						calls: ["look"],
					},
					() => false,
				);
				vi.mocked(SpotlightClient.prototype.rank).mockRejectedValue(error);
				await state.session.prompt("go on");
				expect(state.overflows).toEqual(overflow ? [1] : []);
				expect(summarizer.committed).toBe(1);
				const { images, text } = state.requests.at(-1)!;
				expect(images).toEqual(state.seeded);
				expect(text).not.toContain("screenshot 7919");
				expect(state.warnings).toEqual([]);
			},
		);

		it.each([
			{ methodOrder: ["soft"], blocked: false },
			{ methodOrder: ["soft", "shake"], blocked: false },
			{ methodOrder: ["shake"], blocked: true },
		] as const)(
			"decides on automatic continuation the same before and during a pause: $methodOrder",
			async ({ methodOrder, blocked }) => {
				const check = vi.spyOn(SessionMaintenance.prototype, "checkCompaction");
				const { state } = startFailing({ methodOrder: [...methodOrder], calls: [] });
				const warnings: number[] = [];
				// The pass before the first reply is the first failure, the one after it starts the pause.
				for (let turn = 0; turn < 3; turn++) {
					await state.session.prompt(`question ${turn}`);
					warnings.push(state.warnings.length);
				}
				expect(warnings).toEqual([1, 1, 1]);
				const results = await Promise.all(
					check.mock.results.map(({ value }) => value as Promise<CompactionCheckResult>),
				);
				expect(results.map(result => result.automaticContinuationBlocked === true)).toEqual([
					blocked,
					blocked,
					blocked,
				]);
			},
		);

		it("counts failed background runs towards the pause", async () => {
			const { state, compact } = startFailing({
				methodOrder: ["soft"],
				async: true,
				calls: repeat("read", 12),
				readLines: 300,
			});
			await state.session.prompt("go on");
			expect(state.requests).toHaveLength(13);
			expect(compact.mock.calls.length).toBeLessThanOrEqual(4);
			expect(state.warnings).toEqual([expect.stringContaining(FAILED_WARNING)]);
		});

		it.each([
			{ methodOrder: ["soft"], across: "turns" },
			{ methodOrder: ["soft", "shake"], across: "turns" },
			{ methodOrder: ["soft"], across: "steps" },
			{ methodOrder: ["soft", "shake"], across: "steps" },
		] as const)(
			"does not count a pass that a model switch overtook against the new model: $methodOrder across $across",
			async ({ methodOrder, across }) => {
				const steps = across === "steps";
				const { state, compact, summarizer } = startFailing({
					methodOrder: [...methodOrder],
					calls: steps ? repeat("read", 6) : [],
					// Too little to move the cut point, so a dead end recorded for the new model would hold.
					readLines: 1,
				});
				const perPass = methodOrder.length;
				const next = createMockModel({ id: "next-model", contextWindow: 400_000 });
				compact.mockImplementation(async () => {
					// The second pass is waiting for its summary when the user switches.
					if (summarizer.passes === perPass + 1 && state.session.model?.id !== next.id) {
						await state.session.setModelTemporary(next);
					}
					throw new Error("400 bad");
				});
				await state.session.prompt("first");
				expect(state.session.model?.id).toBe("next-model");
				if (!steps) {
					expect(summarizer.passes).toBe(2 * perPass);
					expect(state.warnings).toEqual([]);
					await state.session.prompt("second");
					await state.session.prompt("third");
				}
				// The new model pauses only after two failed passes of its own.
				expect(summarizer.passes).toBe(4 * perPass);
				expect(state.warnings).toEqual([expect.stringContaining(FAILED_WARNING)]);
			},
		);

		it.each(["methods", "trigger"] as const)(
			"does not count a pass against settings changed during its request: %s",
			async change => {
				const { state, compact, summarizer } = startFailing({ methodOrder: ["soft"], calls: [] });
				compact.mockImplementation(async () => {
					if (summarizer.passes === 2) {
						if (change === "methods") cfgCompactionMethodOrder.override(state.settings, ["soft", "handoff"]);
						else cfgCompactionThresholdTokens.override(state.settings, TRIGGER - 5_000);
					}
					throw new Error("400 bad");
				});
				vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("");
				await state.session.prompt("first");
				expect(summarizer.passes).toBeGreaterThanOrEqual(2);
				expect(state.warnings).toEqual([]);
				const before = compact.mock.calls.length;
				// The new settings get two failed passes of their own.
				await state.session.prompt("second");
				expect(compact.mock.calls.length).toBe(2 * before);
				expect(state.warnings).toEqual([expect.stringContaining(FAILED_WARNING)]);
				await state.session.prompt("third");
				expect(compact.mock.calls.length).toBe(2 * before);
			},
		);

		it("does not pause for one failure, however often its request was retried", async () => {
			const { state, compact, summarizer } = startFailing(
				{ methodOrder: ["soft"], retries: 3, calls: repeat("read", 3) },
				pass => pass === 1,
				"503 overloaded",
			);
			await state.session.prompt("go on");
			expect(compact.mock.calls.length).toBeGreaterThan(3);
			expect(summarizer).toMatchObject({ passes: 2, committed: 1 });
			expect(state.warnings).toEqual([]);
		});

		it("counts a pass in which two methods fail once", async () => {
			const handoff = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("");
			// Each method announces itself, so the first pass is 1 and 2.
			const { state, summarizer } = startFailing(
				{ methodOrder: ["handoff", "soft"], calls: repeat("read", 3) },
				pass => pass <= 2,
			);
			await state.session.prompt("go on");
			expect(handoff).toHaveBeenCalledTimes(2);
			expect(summarizer.committed).toBe(1);
			expect(state.warnings).toEqual([]);
		});

		it("starts counting again after a success", async () => {
			const { state, summarizer } = startFailing(
				{
					methodOrder: ["soft"],
					trigger: 60_000,
					imageTokens: 0,
					seededReads: 9,
					calls: repeat("read", 24),
					readLines: 900,
				},
				pass => pass % 2 === 1,
			);
			await state.session.prompt("go on");
			expect(summarizer.committed).toBeGreaterThanOrEqual(2);
			expect(state.warnings).toEqual([]);
		});

		it("still runs a pass while paused when the next request would not fit", async () => {
			const { state, summarizer } = startFailing(
				{ methodOrder: ["soft"], window: 128_000, trigger: 100_000, calls: repeat("read", 8), readLines: 600 },
				pass => pass <= 2,
			);
			await state.session.prompt("go on");
			expect(state.warnings).toEqual([expect.stringContaining(FAILED_WARNING)]);
			expect(summarizer.committed).toBe(1);
			expect(state.overflows).toEqual([]);
		});

		it("keeps running a later method that frees enough", async () => {
			const { state, summarizer } = startFailing({
				methodOrder: ["soft", "spotlight"],
				imageTokens: 0,
				seededReads: 32,
				calls: repeat("read", 24),
				readLines: 3_000,
			});
			await state.session.prompt("go on");
			expect(state.passes.length).toBeGreaterThanOrEqual(3);
			expect(summarizer.passes).toBe(state.passes.length * 2);
			expect(state.warnings).toEqual([]);
		});

		it("does not count a pass the user cancels", async () => {
			const { state, compact, summarizer } = startFailing({ methodOrder: ["soft"], calls: [] });
			compact.mockImplementation(async () => {
				state.session.abortCompaction();
				throw new Error("aborted");
			});
			for (let turn = 0; turn < 3; turn++) await state.session.prompt(`question ${turn}`);
			// Before and after every turn, as without failures.
			expect(summarizer.passes).toBe(6);
			expect(state.warnings).toEqual([]);
		});

		it.each(["soft", "handoff"] as const)("does not count %s without a key", async method => {
			const { state, compact, summarizer } = startFailing({ methodOrder: [method], calls: [] });
			// Only the compaction finds no key; the turns themselves run.
			vi.spyOn(harness.modelRegistry, "getApiKey").mockImplementation(async () =>
				state.session.isCompacting ? undefined : "test-key",
			);
			for (let turn = 0; turn < 3; turn++) await state.session.prompt(`question ${turn}`);
			expect(compact).not.toHaveBeenCalled();
			expect(summarizer.passes).toBe(6);
			expect(state.warnings).toEqual([]);
		});

		it("lets /compact run during a pause and compacts automatically again afterwards", async () => {
			const { state, summarizer } = startFailing(
				{ methodOrder: ["soft"], calls: ["answer", ...repeat("look", 3)], trigger: 100_000 },
				pass => pass <= 2,
			);
			await state.session.prompt("first");
			expect(state.warnings).toHaveLength(1);
			summarizer.manual = true;
			await state.session.compact();
			summarizer.manual = false;
			expect(state.sessionManager.getLatestCompaction()).not.toBeNull();
			await state.session.prompt(pasted(34_000));
			expect(summarizer.passes).toBeGreaterThan(2);
			expect(state.warnings.filter(warning => warning.includes(FAILED_WARNING))).toHaveLength(1);
		});

		it.each(["tree", "shake", "methods", "trigger", "model"] as const)("ends the pause: %s", async change => {
			const { state, summarizer } = startFailing({ methodOrder: ["soft"], seededReads: 6, calls: [] });
			await state.session.prompt("first");
			await state.session.prompt("second");
			expect(summarizer.passes).toBe(2);
			if (change === "tree") {
				const users = state.sessionManager
					.getBranch()
					.filter(entry => entry.type === "message" && entry.message.role === "user");
				await state.session.navigateTree(users.at(-1)!.id);
			} else if (change === "shake") {
				expect((await state.session.shake("elide")).toolResultsDropped).toBeGreaterThan(0);
			} else if (change === "methods") cfgCompactionMethodOrder.override(state.settings, ["shake", "soft"]);
			else if (change === "trigger") cfgCompactionThresholdTokens.override(state.settings, TRIGGER - 5_000);
			else state.session.agent.setModel({ ...state.session.model!, id: "other" });
			await state.session.prompt("third");
			expect(summarizer.passes).toBeGreaterThan(2);
		});
	});
});
