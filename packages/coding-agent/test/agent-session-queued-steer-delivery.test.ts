/**
 * Contract: input queued into a streaming session (steers, follow-ups, collab and
 * skill custom messages) is always delivered exactly once — never stranded in the
 * agent's queues — unless the user removes it first. Collab regressions ("guest
 * messages just disappear"): a steer landing at the run's yield boundary must force
 * another turn, and one landing while the prompt unwinds must drain on settle.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoPrewalkClassifier from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { tryRunRpcSkillCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { cfgMagicKeyword, cfgMagicKeywordsEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgPrewalkAuto } from "@oh-my-pi/pi-coding-agent/session/settings";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { AUTO_THINKING, resolveProvisionalAutoLevel } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { withTimeout } from "@oh-my-pi/pi-utils";
import manualContinuePrompt from "../src/prompts/system/manual-continue.md" with { type: "text" };
import { useSessionHarness } from "./helpers/agent-session-9";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const COLLAB_PROMPT_TYPE = "collab-prompt";
const IMAGE_SOURCE_PATH = "/tmp/private-project/screenshot.png";
const IMAGE = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
};
/** A path-pasted image: its source path rides in a hidden `image-attachment` companion. */
const PATH_PASTED_IMAGE = tagImageAttachmentSource(IMAGE, IMAGE_SOURCE_PATH, "image");
const IMAGE_PROMPT = "What is in [Image #1]?";
const PAUSE_CALL = { type: "toolCall", id: "pause", name: "pause", arguments: {} } as const;
const SKILL_INVOCATION = "/skill:reviewer  focus on risks\nand correctness";
type Queue = "steering" | "followUp";

const kinds = (messages: readonly AgentMessage[]) =>
	messages.map(message => (message.role === "custom" ? message.customType : message.role));
const texts = (...values: string[]) => values.map(text => [{ type: "text" as const, text }]);
const sent = (mock: MockModel, call: number) => JSON.stringify(mock.calls[call].context.messages);
const userContents = (session: AgentSession) =>
	session.messages.filter(message => message.role === "user").map(message => message.content);
/** A user-attributed custom message; hidden unless `extra` says otherwise. */
function hidden(kind: string, content: string, timestamp: number, extra: Partial<CustomMessage> = {}): CustomMessage {
	return { role: "custom", customType: kind, content, attribution: "user", display: false, timestamp, ...extra };
}
const collabEntries = (sessionManager: SessionManager) =>
	sessionManager.getEntries().filter(e => e.type === "custom_message" && e.customType === COLLAB_PROMPT_TYPE);

function userText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	const { content } = message;
	return typeof content === "string"
		? content
		: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

/** Prompts "start", runs `fn` once at its first yield boundary (still streaming), and settles. */
async function runWithYield<T>(session: AgentSession, fn: () => T | Promise<T>): Promise<T> {
	let ran = false;
	let result: T | undefined;
	session.agent.setOnBeforeYield(async () => {
		if (ran) return;
		ran = true;
		result = await fn();
	});
	await session.prompt("start");
	await session.waitForIdle();
	return result as T;
}

/**
 * Installs a `pause` tool whose calls run one at a time (each gives up when aborted while waiting on the calls
 * before it) and whose first execution blocks until released or aborted.
 */
async function pauseTool(session: AgentSession, options: { interruptible?: boolean } = {}) {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const aborted = Promise.withResolvers<void>();
	const executed: string[] = [];
	const schema = type({ "value?": "string" });
	const tool: AgentTool<typeof schema> = {
		name: "pause",
		label: "Pause",
		description: "Wait for release",
		parameters: schema,
		...options,
		async execute(_id, params, signal, _onUpdate, context) {
			await context!.toolCall!.earlierSettled!(() => true);
			signal?.throwIfAborted();
			executed.push(params.value ?? "pause");
			if (executed.length === 1) {
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				started.resolve();
				await Promise.race([released.promise, aborted.promise]);
			}
			return { content: [{ type: "text", text: "released" }], details: {} };
		},
	};
	session.agent.setTools([tool]);
	// Out-of-band tools reach the wire at the next fold; the empty transcript allows one now.
	await session.proposeHeadRefresh();
	return {
		started: () => withTimeout(started.promise, 2_000, "tool did not start"),
		release: () => released.resolve(),
		aborted: aborted.promise,
		executed,
	};
}

/** A first model call that stays in flight until aborted; resolves `started` once requested. */
const slowTurn =
	(started: PromiseWithResolvers<void>): MockHandler =>
	() => {
		started.resolve();
		return { content: ["slow response"], delayMs: 60_000 };
	};

function nextUserMessage(session: AgentSession, expected: string): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type !== "message_end" || userText(event.message) !== expected) return;
		unsubscribe();
		resolve();
	});
	return promise;
}

describe("AgentSession queued steer delivery", () => {
	const harness = useSessionHarness();

	afterEach(() => vi.restoreAllMocks());

	/** Strings are shorthand for a single-text-block response. */
	function createSession(
		responses: Array<MockHandler | string>,
		promptTemplates: PromptTemplate[] = [],
		modelId = "claude-sonnet-4-5",
		thinkingLevelCeiling?: Effort,
	) {
		const mock = { responses: responses.map(r => (typeof r === "string" ? { content: [r] } : r)) };
		const model = getBundledModel("anthropic", modelId)!;
		const { session, mock: mockModel } = harness.create({
			mock,
			promptTemplates,
			model,
			thinkingLevelCeiling,
			agent: { getToolContext: toolCall => ({ toolCall }) as AgentToolContext },
		});
		return { session, sessionManager: session.sessionManager, mock: mockModel };
	}

	/** Runs the `reviewer` skill through the RPC skill-command path. */
	async function runRpcSkill(target: AgentSession, invocation: string, behavior?: "followUp") {
		const filePath = harness.dir.join("SKILL.md");
		await Bun.write(filePath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
		const skill = { name: "reviewer", description: "Review code", filePath, baseDir: harness.dir.path() };
		return tryRunRpcSkillCommand(
			{
				buildUserSkillPrompt: target.buildUserSkillPrompt.bind(target),
				renderUserSkillPrompt: target.renderUserSkillPrompt.bind(target),
				skillsSettings: { enableSkillCommands: true },
				skills: [{ ...skill, source: "project" }],
				promptCustomMessage: target.promptCustomMessage.bind(target),
			},
			invocation,
			behavior,
		);
	}

	function queueCollabPrompt(
		target: AgentSession,
		text: string,
		streamingBehavior: "steer" | "followUp" = "steer",
		attribution: "user" | "agent" = "user",
	): Promise<boolean> {
		return target.promptCustomMessage(
			{
				customType: COLLAB_PROMPT_TYPE,
				content: text,
				display: true,
				details: { from: "guest" },
				attribution,
			},
			{ streamingBehavior },
		);
	}

	it("only attaches a delivery callback when queued input needs thinking changes", async () => {
		const { session } = createSession([]);
		cfgMagicKeywordsEnabled.set(session.settings, true);
		cfgMagicKeyword.chillax.set(session.settings, true);
		const prepare = session.agent.prepareQueuedMessages!;
		const signal = new AbortController().signal;
		const message = (content: string): AgentMessage => ({
			role: "custom",
			customType: COLLAB_PROMPT_TYPE,
			content,
			display: true,
			attribution: "user",
			timestamp: Date.now(),
		});

		const ordinary = await prepare([message("continue")], signal, "steering");
		expect(ordinary?.onDelivered).toBeUndefined();
		const chillax = await prepare([message("chillax")], signal, "steering");
		expect(chillax?.onDelivered).toBeDefined();
		cfgMagicKeyword.chillax.set(session.settings, false);
		const disabled = await prepare([message("chillax")], signal, "steering");
		expect(disabled?.onDelivered).toBeUndefined();
	});

	function pauseCollabPreparation(target: AgentSession, text: string) {
		const prepare = target.agent.prepareQueuedMessages;
		if (!prepare) throw new Error("Expected queued message preparation");
		const staged = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		target.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			const preparation = await prepare(messages, signal, queue);
			if (
				!paused &&
				messages.some(
					message =>
						message.role === "custom" && message.customType === COLLAB_PROMPT_TYPE && message.content === text,
				)
			) {
				paused = true;
				staged.resolve();
				await release.promise;
			}
			return preparation;
		};
		return { staged: staged.promise, release: release.resolve };
	}

	function controlLiveSteering(target: AgentSession, mock: MockModel) {
		const started = Promise.withResolvers<void>();
		const claimed = Promise.withResolvers<void>();
		const accepted = Promise.withResolvers<void>();
		const allowAccept = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let firstEffort: Effort | undefined;
		let claimedMessages = "";
		let calls = 0;
		target.agent.streamFn = async (model, context, options) => {
			if (calls++ > 0) return mock.stream(model, context, options);
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("Expected live steering");
			firstEffort = options?.reasoning;
			started.resolve();
			await live.wait(signal);
			const claim = await live.claim(signal);
			if (!claim) throw new Error("Expected a live steering claim");
			claimedMessages = JSON.stringify(claim.messages);
			claimed.resolve();
			await allowAccept.promise;
			claim.accept();
			accepted.resolve();
			await finish.promise;
			return mock.stream(model, context, options);
		};
		return {
			started: started.promise,
			claimed: claimed.promise,
			accepted: accepted.promise,
			accept: allowAccept.resolve,
			finish: finish.resolve,
			get firstEffort() {
				return firstEffort;
			},
			get claimedMessages() {
				return claimedMessages;
			},
		};
	}

	async function queueLiveUltrathink(target: AgentSession, origin: "typed" | "Collab", text: string): Promise<void> {
		if (origin === "typed") {
			await target.steer(text);
			return;
		}
		target.agent.steer({
			role: "custom",
			customType: COLLAB_PROMPT_TYPE,
			content: text,
			display: true,
			details: { from: "guest" },
			attribution: "user",
			timestamp: Date.now(),
		});
	}

	it("delivers a collab steer that lands at the run's yield boundary", async () => {
		const { session, sessionManager, mock } = createSession(["host answer", "ack guest"]);
		const streamingAtInject = await runWithYield(session, async () => {
			// The session is still mid-prompt here, so this takes the steer path.
			const streaming = session.isStreaming;
			const message = { customType: COLLAB_PROMPT_TYPE, content: "guest steer", display: true };
			await session.promptCustomMessage({ ...message, attribution: "user" }, { streamingBehavior: "steer" });
			return streaming;
		});

		expect(streamingAtInject).toBe(true);
		expect(collabEntries(sessionManager)).toMatchObject([{ content: "guest steer" }]);
		expect(mock.calls.length).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	describe("queued Collab auto thinking", () => {
		for (const { modelId, expected } of [
			{ modelId: "claude-sonnet-4-5", expected: Effort.XHigh },
			{ modelId: "claude-opus-4-7", expected: Effort.Max },
		]) {
			for (const streamingBehavior of ["steer", "followUp"] as const) {
				it(`sends queued Collab ${streamingBehavior} ultrathink at ${expected} on ${modelId} under auto`, async () => {
					const { session, mock } = await createSession(
						[{ content: ["initial"] }, { content: ["guest response"] }],
						[],
						modelId,
					);
					cfgMagicKeywordsEnabled.set(session.settings, true);
					cfgMagicKeyword.ultrathink.set(session.settings, true);
					const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
					session.setThinkingLevel(AUTO_THINKING);
					session.setSteeringMode("one-at-a-time");
					session.agent.setFollowUpMode("one-at-a-time");

					const text = "guest asks to ultrathink about the problem";
					let levelWhenQueued: string | undefined;
					let injected = false;
					session.agent.setOnBeforeYield(async () => {
						if (injected) return;
						injected = true;
						await queueCollabPrompt(session, text, streamingBehavior);
						levelWhenQueued = session.thinkingLevel;
					});

					await session.prompt("initial request");
					await session.waitForIdle();

					expect(levelWhenQueued).toBe(Effort.Low);
					expect(mock.calls).toHaveLength(2);
					expect(mock.calls[0].options?.reasoning).toBe(Effort.Low);
					expect(JSON.stringify(mock.calls[1].context.messages)).toContain(text);
					expect(mock.calls[1].options?.reasoning).toBe(expected);
					expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
					expect(session.autoResolvedThinkingLevel()).toBe(expected);
					expect(classifier).toHaveBeenCalledTimes(1);
				});
			}
		}

		for (const origin of ["typed", "Collab"] as const) {
			it(`applies an accepted live ${origin} ultrathink to the next model request`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["steered"] }]);
				cfgMagicKeywordsEnabled.set(session.settings, true);
				cfgMagicKeyword.ultrathink.set(session.settings, true);
				const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
				session.setThinkingLevel(AUTO_THINKING);
				const live = controlLiveSteering(session, mock);
				const text = "live ultrathink request";
				const run = session.prompt("initial request");
				try {
					await withTimeout(live.started, 2_000, "first model request did not start");
					expect(live.firstEffort).toBe(Effort.Low);
					await queueLiveUltrathink(session, origin, text);
					await withTimeout(live.claimed, 2_000, "provider did not claim the steer");
					expect(live.claimedMessages).toContain(text);
					expect(session.getQueuedMessages().liveSteered).toBe(1);
					expect(session.agent.state.thinkingLevel).toBe(Effort.Low);
					live.accept();
					await withTimeout(live.accepted, 2_000, "provider did not accept the steer");
					expect(live.firstEffort).toBe(Effort.Low);
					live.finish();
					await run;
					await session.waitForIdle();

					expect(mock.calls).toHaveLength(2);
					expect(mock.calls[0].options?.reasoning).toBe(Effort.Low);
					expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
					expect(JSON.stringify(mock.calls[1].context.messages)).toContain(text);
					expect(classifier).toHaveBeenCalledTimes(1);
				} finally {
					live.accept();
					live.finish();
					if (session.agent.state.isStreaming) await session.abort({ reason: USER_INTERRUPT_LABEL });
					await run;
				}
			});

			it(`does not retain auto effort after an aborted live ${origin} ultrathink is restored and removed`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["ordinary"] }]);
				cfgMagicKeywordsEnabled.set(session.settings, true);
				cfgMagicKeyword.ultrathink.set(session.settings, true);
				const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
				session.setThinkingLevel(AUTO_THINKING);
				const live = controlLiveSteering(session, mock);
				const text = "live ultrathink to remove";
				const run = session.prompt("initial request");
				let restored = false;
				let removed = false;
				let unsubscribe: (() => void) | undefined;
				let interrupt: Promise<void> | undefined;
				try {
					await withTimeout(live.started, 2_000, "first model request did not start");
					await queueLiveUltrathink(session, origin, text);
					await withTimeout(live.claimed, 2_000, "provider did not claim the steer");
					expect(live.firstEffort).toBe(Effort.Low);
					expect(session.agent.state.thinkingLevel).toBe(Effort.Low);
					live.accept();
					await withTimeout(live.accepted, 2_000, "provider did not accept the steer");
					unsubscribe = session.agent.onQueueChange(() => {
						const queued = session.getQueuedMessages();
						if (restored || queued.liveSteered !== 0 || !queued.steering.includes(text)) return;
						restored = true;
						removed = session.removeQueuedMessage(text, "steering");
					});
					interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
					live.finish();
					await interrupt;
					await run;
					await session.waitForIdle();

					expect(restored).toBe(true);
					expect(removed).toBe(true);
					expect(session.agent.hasQueuedMessages()).toBe(false);
					expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
					expect(session.agent.state.thinkingLevel).toBe(Effort.Low);
					await session.prompt("ordinary request");
					expect(mock.calls).toHaveLength(2);
					expect(mock.calls[0].options?.reasoning).toBe(Effort.Low);
					expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
					expect(JSON.stringify(mock.calls[1].context.messages)).not.toContain(text);
					expect(classifier).toHaveBeenCalledTimes(2);
				} finally {
					live.accept();
					live.finish();
					if (!interrupt && session.agent.state.isStreaming) {
						interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
					}
					if (interrupt) await interrupt;
					await run;
					unsubscribe?.();
				}
			});
		}

		it("raises auto effort for a Collab ultrathink delivered at a tool boundary", async () => {
			const { session, mock } = await createSession([
				{ content: [{ type: "toolCall", id: "call-1", name: "pause", arguments: { value: "work" } }] },
				{ content: ["steered"] },
			]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			session.setInterruptMode("wait");
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const schema = type({ value: "string" });
			const tool: AgentTool<typeof schema> = {
				name: "pause",
				label: "Pause",
				description: "Wait for the queued steer",
				parameters: schema,
				interruptible: false,
				async execute(_id, params) {
					started.resolve();
					await release.promise;
					return { content: [{ type: "text", text: params.value }], details: {} };
				},
			};
			session.agent.setTools([tool]);
			const text = "guest asks to ultrathink at the tool boundary";
			const run = session.prompt("initial request");
			try {
				await withTimeout(started.promise, 2_000, "tool did not start");
				expect(mock.calls[0].options?.reasoning).toBe(Effort.Low);
				await queueCollabPrompt(session, text);
				expect(session.agent.state.thinkingLevel).toBe(Effort.Low);
			} finally {
				release.resolve();
				await run;
			}
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain(text);
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		for (const streamingBehavior of ["steer", "followUp"] as const) {
			it(`uses maximum auto effort for a typed queued ${streamingBehavior} ultrathink`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["typed response"] }]);
				cfgMagicKeywordsEnabled.set(session.settings, true);
				cfgMagicKeyword.ultrathink.set(session.settings, true);
				const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
				session.setThinkingLevel(AUTO_THINKING);
				session.setSteeringMode("one-at-a-time");
				session.agent.setFollowUpMode("one-at-a-time");
				let injected = false;
				session.agent.setOnBeforeYield(async () => {
					if (injected) return;
					injected = true;
					await session.prompt("typed ultrathink request", { streamingBehavior });
				});

				await session.prompt("initial request");
				await session.waitForIdle();

				expect(mock.calls).toHaveLength(2);
				expect(JSON.stringify(mock.calls[1].context.messages)).toContain("typed ultrathink request");
				expect(mock.calls[0].options?.reasoning).toBe(Effort.Low);
				expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
				expect(classifier).toHaveBeenCalledTimes(1);
			});
		}

		for (const origin of ["typed", "Collab"] as const) {
			it(`keeps the current auto effort without classifying an ordinary ${origin} steer`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["steered"] }]);
				const classifier = vi
					.spyOn(autoThinkingClassifier, "classifyDifficulty")
					.mockResolvedValueOnce(Effort.High)
					.mockResolvedValue(Effort.Low);
				session.setThinkingLevel(AUTO_THINKING);
				let injected = false;
				session.agent.setOnBeforeYield(async () => {
					if (injected) return;
					injected = true;
					if (origin === "typed") {
						await session.prompt("ordinary correction", { streamingBehavior: "steer" });
					} else {
						await queueCollabPrompt(session, "ordinary correction");
					}
				});

				await session.prompt("initial request");
				await session.waitForIdle();

				expect(mock.calls).toHaveLength(2);
				expect(JSON.stringify(mock.calls[1].context.messages)).toContain("ordinary correction");
				expect(mock.calls[0].options?.reasoning).toBe(Effort.High);
				expect(mock.calls[1].options?.reasoning).toBe(Effort.High);
				expect(session.autoResolvedThinkingLevel()).toBe(Effort.High);
				expect(classifier).toHaveBeenCalledTimes(1);
			});
		}

		for (const origin of ["synthetic user", "visible non-turn custom"] as const) {
			for (const streamingBehavior of ["steer", "followUp"] as const) {
				it(`ignores ${origin} ultrathink in a mixed queued ${streamingBehavior} batch`, async () => {
					const { session, mock } = await createSession([
						{ content: ["initial"] },
						{ content: ["queued response"] },
					]);
					cfgMagicKeywordsEnabled.set(session.settings, true);
					cfgMagicKeyword.ultrathink.set(session.settings, true);
					const classifier = vi
						.spyOn(autoThinkingClassifier, "classifyDifficulty")
						.mockResolvedValueOnce(Effort.High)
						.mockResolvedValue(Effort.Low);
					session.setThinkingLevel(AUTO_THINKING);
					session.setSteeringMode("all");
					session.agent.setFollowUpMode("all");
					const ignoredText = "injected ultrathink context";
					let injected = false;
					session.agent.setOnBeforeYield(async () => {
						if (injected) return;
						injected = true;
						if (origin === "synthetic user") {
							const message: AgentMessage = {
								role: "user",
								content: ignoredText,
								synthetic: true,
								attribution: "user",
								timestamp: Date.now(),
							};
							if (streamingBehavior === "steer") session.agent.steer(message);
							else session.agent.followUp(message);
						} else {
							await session.promptCustomMessage(
								{
									customType: "visible-non-turn",
									content: ignoredText,
									display: true,
									attribution: "user",
								},
								{ streamingBehavior },
							);
						}
						await queueCollabPrompt(session, "ordinary guest request", streamingBehavior);
					});

					await session.prompt("initial request");
					await session.waitForIdle();

					expect(mock.calls).toHaveLength(2);
					const delivered = JSON.stringify(mock.calls[1].context.messages);
					expect(delivered).toContain(ignoredText);
					expect(delivered).toContain("ordinary guest request");
					expect(mock.calls[1].options?.reasoning).toBe(streamingBehavior === "steer" ? Effort.High : Effort.Low);
					expect(classifier).toHaveBeenCalledTimes(streamingBehavior === "steer" ? 1 : 2);
				});
			}
		}

		it("uses maximum auto effort for ultrathink split across queued Collab text parts", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["guest response"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await session.promptCustomMessage(
					{
						customType: COLLAB_PROMPT_TYPE,
						content: [
							{ type: "text", text: "guest requests ultra" },
							{ type: "text", text: "think about the fix" },
						],
						display: true,
						details: { from: "guest" },
						attribution: "user",
					},
					{ streamingBehavior: "steer" },
				);
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			const delivered = JSON.stringify(mock.calls[1].context.messages);
			expect(delivered).toContain("guest requests ultra");
			expect(delivered).toContain("think about the fix");
			expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		it("respects the session effort ceiling for queued Collab ultrathink", async () => {
			const { session, mock } = await createSession(
				[{ content: ["initial"] }, { content: ["guest response"] }],
				[],
				"claude-opus-4-7",
				Effort.Medium,
			);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "guest ultrathink request");
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("guest ultrathink request");
			expect(mock.calls[1].options?.reasoning).toBe(Effort.Medium);
			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Medium);
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		for (const level of [Effort.Low, "off"] as const) {
			it(`keeps ${level} when queued Collab ultrathink is delivered with auto disabled`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["guest response"] }]);
				cfgMagicKeywordsEnabled.set(session.settings, true);
				cfgMagicKeyword.ultrathink.set(session.settings, true);
				const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
				session.setThinkingLevel(level);
				let injected = false;
				session.agent.setOnBeforeYield(async () => {
					if (injected) return;
					injected = true;
					await queueCollabPrompt(session, "guest ultrathink request");
				});

				await session.prompt("initial request");
				await session.waitForIdle();

				expect(mock.calls).toHaveLength(2);
				expect(JSON.stringify(mock.calls[1].context.messages)).toContain("guest ultrathink request");
				expect(mock.calls[1].options?.reasoning).toBe(level === "off" ? undefined : level);
				if (level === "off") expect(mock.calls[1].options?.disableReasoning).toBe(true);
				expect(session.configuredThinkingLevel()).toBe(level);
				expect(classifier).not.toHaveBeenCalled();
			});
		}

		it("does not raise auto effort for an agent-attributed Collab ultrathink", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["guest response"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "agent ultrathink request", "steer", "agent");
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("agent ultrathink request");
			expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		it("ignores agent-attributed ultrathink in a mixed queued Collab batch", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["guest response"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			session.setSteeringMode("all");
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "agent ultrathink request", "steer", "agent");
				await queueCollabPrompt(session, "ordinary guest request");
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			const delivered = JSON.stringify(mock.calls[1].context.messages);
			expect(delivered).toContain("agent ultrathink request");
			expect(delivered).toContain("ordinary guest request");
			expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		it("classifies queued Collab ultrathink normally when the keyword is disabled", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["guest response"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, false);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "guest ultrathink request", "followUp");
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("guest ultrathink request");
			expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
			expect(classifier).toHaveBeenCalledTimes(2);
		});

		it("does not classify a Collab ultrathink steer when the keyword is disabled", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["steered"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, false);
			const classifier = vi
				.spyOn(autoThinkingClassifier, "classifyDifficulty")
				.mockResolvedValueOnce(Effort.High)
				.mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "guest ultrathink request");
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("guest ultrathink request");
			expect(mock.calls[1].options?.reasoning).toBe(Effort.High);
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		it("reclassifies the next queued Collab follow-up after ultrathink", async () => {
			const { session, mock } = await createSession([
				{ content: ["initial"] },
				{ content: ["ultrathink response"] },
				{ content: ["ordinary response"] },
			]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi
				.spyOn(autoThinkingClassifier, "classifyDifficulty")
				.mockResolvedValueOnce(Effort.Low)
				.mockResolvedValueOnce(Effort.Medium);
			session.setThinkingLevel(AUTO_THINKING);
			session.agent.setFollowUpMode("one-at-a-time");
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "first guest asks ultrathink", "followUp");
				await queueCollabPrompt(session, "second guest asks a routine question", "followUp");
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			expect(mock.calls[0].options?.reasoning).toBe(Effort.Low);
			expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
			expect(mock.calls[2].options?.reasoning).toBe(Effort.Medium);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("first guest asks ultrathink");
			expect(JSON.stringify(mock.calls[2].context.messages)).toContain("second guest asks a routine question");
			expect(classifier).toHaveBeenCalledTimes(2);
		});

		for (const origin of ["typed", "Collab"] as const) {
			for (const order of ["steer first", "follow-up first"] as const) {
				it(`keeps ${origin} ultrathink over a combined ordinary follow-up when queued ${order}`, async () => {
					const { session, mock } = await createSession([
						{ content: ["initial"] },
						{ content: ["combined"] },
						{ content: ["later"] },
					]);
					cfgMagicKeywordsEnabled.set(session.settings, true);
					cfgMagicKeyword.ultrathink.set(session.settings, true);
					const classifier = vi
						.spyOn(autoThinkingClassifier, "classifyDifficulty")
						.mockResolvedValueOnce(Effort.Low)
						.mockResolvedValueOnce(Effort.Low)
						.mockResolvedValueOnce(Effort.Medium);
					session.setThinkingLevel(AUTO_THINKING);
					session.setSteeringMode("one-at-a-time");
					session.agent.setFollowUpMode("one-at-a-time");
					const steerText = "ultrathink about the combined request";
					const firstFollowUp = "first ordinary follow-up";
					const laterFollowUp = "later ordinary follow-up";
					let yields = 0;
					session.agent.setOnBeforeYield(async () => {
						yields++;
						if (yields === 1) {
							const operations: Array<"steer" | "followUp"> =
								order === "steer first" ? ["steer", "followUp"] : ["followUp", "steer"];
							for (const operation of operations) {
								if (operation === "followUp") {
									await session.prompt(firstFollowUp, { streamingBehavior: "followUp" });
								} else if (origin === "typed") {
									await session.prompt(steerText, { streamingBehavior: "steer" });
								} else {
									await queueCollabPrompt(session, steerText);
								}
							}
						} else if (yields === 2) {
							await session.prompt(laterFollowUp, { streamingBehavior: "followUp" });
						}
					});

					await session.prompt("initial request");
					await session.waitForIdle();

					expect(mock.calls).toHaveLength(3);
					expect(mock.calls[0].options?.reasoning).toBe(Effort.Low);
					expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
					expect(mock.calls[2].options?.reasoning).toBe(Effort.Medium);
					const combined = JSON.stringify(mock.calls[1].context.messages);
					expect(combined).toContain(steerText);
					expect(combined).toContain(firstFollowUp);
					expect(combined).not.toContain(laterFollowUp);
					expect(JSON.stringify(mock.calls[2].context.messages)).toContain(laterFollowUp);
					expect(classifier).toHaveBeenCalledTimes(3);
					expect(classifier.mock.calls[1][0].request).toBe(firstFollowUp);
					expect(classifier.mock.calls[2][0].request).toBe(laterFollowUp);
				});
			}
		}

		for (const origin of ["typed", "Collab"] as const) {
			it(`retains ${origin} ultrathink across a gate-stopped combined request and resume`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["resumed"] }]);
				cfgMagicKeywordsEnabled.set(session.settings, true);
				cfgMagicKeyword.ultrathink.set(session.settings, true);
				const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
				session.setThinkingLevel(AUTO_THINKING);
				let gateCalls = 0;
				session.agent.setBeforeModelCall(() => {
					if (++gateCalls === 2) return { stop: true, reason: "test gate" };
				});
				const steerText = "ultrathink about the gated request";
				const followUpText = "ordinary follow-up";
				let injected = false;
				session.agent.setOnBeforeYield(async () => {
					if (injected) return;
					injected = true;
					if (origin === "typed") {
						await session.prompt(steerText, { streamingBehavior: "steer" });
					} else {
						await queueCollabPrompt(session, steerText);
					}
					await session.prompt(followUpText, { streamingBehavior: "followUp" });
				});

				await session.prompt("initial request");
				await session.waitForIdle();

				expect(gateCalls).toBe(2);
				expect(mock.calls).toHaveLength(1);
				const recorded = JSON.stringify(session.messages);
				expect(recorded).toContain(steerText);
				expect(recorded).toContain(followUpText);
				expect(session.autoResolvedThinkingLevel()).toBe(Effort.XHigh);

				await session.resume();
				await session.waitForIdle();

				expect(mock.calls).toHaveLength(2);
				expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
				const resumed = JSON.stringify(mock.calls[1].context.messages);
				expect(resumed).toContain(steerText);
				expect(resumed).toContain(followUpText);
				expect(classifier).toHaveBeenCalledTimes(2);
				expect(classifier.mock.calls[1][0].request).toBe(followUpText);
			});
		}

		it("classifies a combined ordinary follow-up when Collab ultrathink is disabled", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["combined"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, false);
			const classifier = vi
				.spyOn(autoThinkingClassifier, "classifyDifficulty")
				.mockResolvedValueOnce(Effort.High)
				.mockResolvedValueOnce(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "guest asks to ultrathink");
				await session.prompt("ordinary follow-up", { streamingBehavior: "followUp" });
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(mock.calls[0].options?.reasoning).toBe(Effort.High);
			expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
			const combined = JSON.stringify(mock.calls[1].context.messages);
			expect(combined).toContain("guest asks to ultrathink");
			expect(combined).toContain("ordinary follow-up");
			expect(classifier).toHaveBeenCalledTimes(2);
		});

		it("uses maximum Collab effort for a mixed follow-up prepared with auto prewalk", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["follow-up response"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			cfgPrewalkAuto.set(session.settings, "suggest");
			const prewalk = vi.spyOn(autoPrewalkClassifier, "classifyAutoPrewalk").mockResolvedValue(undefined);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			session.agent.setFollowUpMode("all");
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, "guest asks to ultrathink", "followUp");
				await session.prompt("ordinary typed follow-up", { streamingBehavior: "followUp" });
			});

			await session.prompt("initial request");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			const delivered = JSON.stringify(mock.calls[1].context.messages);
			expect(delivered).toContain("guest asks to ultrathink");
			expect(delivered).toContain("ordinary typed follow-up");
			expect(mock.calls[1].options?.reasoning).toBe(Effort.XHigh);
			expect(prewalk).toHaveBeenCalledTimes(2);
			expect(prewalk.mock.calls[1][0].request).toContain("ordinary typed follow-up");
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		for (const streamingBehavior of ["steer", "followUp"] as const) {
			it(`does not commit auto effort for a cancelled claimed Collab ${streamingBehavior} ultrathink`, async () => {
				const { session, sessionManager, mock } = await createSession([
					{ content: ["initial"] },
					{ content: ["ordinary response"] },
				]);
				cfgMagicKeywordsEnabled.set(session.settings, true);
				cfgMagicKeyword.ultrathink.set(session.settings, true);
				const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
				let thinkingEventCount = 0;
				session.subscribe(event => {
					if (event.type === "thinking_level_changed") thinkingEventCount++;
				});
				session.setThinkingLevel(AUTO_THINKING);
				const text = "cancel guest ultrathink request";
				const pause = pauseCollabPreparation(session, text);
				let priorThinkingEvents = -1;
				let priorThinkingEntries = -1;
				let injected = false;
				session.agent.setOnBeforeYield(async () => {
					if (injected) return;
					injected = true;
					priorThinkingEvents = thinkingEventCount;
					priorThinkingEntries = sessionManager
						.getEntries()
						.filter(entry => entry.type === "thinking_level_change").length;
					await queueCollabPrompt(session, text, streamingBehavior);
				});

				const run = session.prompt("initial request");
				try {
					await withTimeout(pause.staged, 2_000, "queued Collab preparation did not finish");
					expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
					expect(session.agent.state.thinkingLevel).toBe(Effort.Low);
					expect(session.removeQueuedMessage(text, streamingBehavior === "steer" ? "steering" : "followUp")).toBe(
						true,
					);
				} finally {
					pause.release();
					await run;
				}
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(1);
				expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
				expect(priorThinkingEvents).toBeGreaterThan(0);
				expect(priorThinkingEntries).toBeGreaterThan(0);
				expect(thinkingEventCount).toBe(priorThinkingEvents);
				expect(sessionManager.getEntries().filter(entry => entry.type === "thinking_level_change")).toHaveLength(
					priorThinkingEntries,
				);

				await session.prompt("ordinary request");
				expect(mock.calls).toHaveLength(2);
				expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
				expect(JSON.stringify(mock.calls[1].context.messages)).not.toContain(text);
				expect(classifier).toHaveBeenCalledTimes(2);
			});
		}

		it("cancels a queued Collab classification without applying its late result", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["ordinary response"] }]);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const text = "cancel the ordinary guest request";
			let classifierSignal: AbortSignal | undefined;
			const classifier = vi
				.spyOn(autoThinkingClassifier, "classifyDifficulty")
				.mockImplementation(async (input, deps) => {
					if (input.request === text) {
						classifierSignal = deps.signal;
						started.resolve();
						await release.promise;
						return Effort.XHigh;
					}
					return Effort.Low;
				});
			session.setThinkingLevel(AUTO_THINKING);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, text, "followUp");
			});

			const run = session.prompt("initial request");
			try {
				await withTimeout(started.promise, 2_000, "queued Collab classification did not start");
				expect(session.removeQueuedMessage(text, "followUp")).toBe(true);
				expect(classifierSignal?.aborted).toBe(true);
			} finally {
				release.resolve();
				await run;
			}
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);

			await session.prompt("ordinary request");
			expect(mock.calls).toHaveLength(2);
			expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
			expect(JSON.stringify(mock.calls[1].context.messages)).not.toContain(text);
			expect(classifier).toHaveBeenCalledTimes(3);
		});

		it("keeps a pinned effort when auto is disabled during claimed Collab preparation", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["guest response"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			const text = "guest ultrathink request";
			const pause = pauseCollabPreparation(session, text);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, text);
			});

			const run = session.prompt("initial request");
			try {
				await withTimeout(pause.staged, 2_000, "queued Collab preparation did not finish");
				expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
				session.setThinkingLevel(Effort.Low);
			} finally {
				pause.release();
				await run;
			}
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain(text);
			expect(mock.calls[1].options?.reasoning).toBe(Effort.Low);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		it("does not apply a stale Collab effort after auto is disabled and re-enabled during preparation", async () => {
			const { session, mock } = await createSession(
				[{ content: ["initial"] }, { content: ["guest response"] }],
				[],
				"claude-opus-4-7",
			);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			const text = "guest ultrathink request";
			const pause = pauseCollabPreparation(session, text);
			const expected = resolveProvisionalAutoLevel(session.model);
			expect(expected).toBeDefined();
			expect(expected).not.toBe(Effort.Max);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, text);
			});

			const run = session.prompt("initial request");
			try {
				await withTimeout(pause.staged, 2_000, "queued Collab preparation did not finish");
				expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
				session.setThinkingLevel(Effort.Low);
				session.setThinkingLevel(AUTO_THINKING);
				expect(session.agent.state.thinkingLevel).toBe(expected);
			} finally {
				pause.release();
				await run;
			}
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain(text);
			expect(mock.calls[1].options?.reasoning).toBe(expected);
			expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(classifier).toHaveBeenCalledTimes(1);
		});

		it("does not apply a stale model effort to a claimed Collab ultrathink", async () => {
			const { session, mock } = await createSession(
				[{ content: ["initial"] }, { content: ["guest response"] }],
				[],
				"claude-opus-4-7",
			);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
			session.setThinkingLevel(AUTO_THINKING);
			const text = "guest ultrathink request";
			const pause = pauseCollabPreparation(session, text);
			const replacement = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const expected = resolveProvisionalAutoLevel(replacement);
			expect(expected).toBeDefined();
			expect(expected).not.toBe(Effort.Max);
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await queueCollabPrompt(session, text);
			});

			const run = session.prompt("initial request");
			try {
				await withTimeout(pause.staged, 2_000, "queued Collab preparation did not finish");
				await session.setModelTemporary(replacement, AUTO_THINKING);
				expect(session.agent.state.thinkingLevel).toBe(expected);
			} finally {
				pause.release();
				await run;
			}
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain(text);
			expect(session.model?.id).toBe(replacement.id);
			expect(mock.calls[1].options?.reasoning).toBe(expected);
			expect(session.autoResolvedThinkingLevel()).toBeUndefined();
			expect(classifier).toHaveBeenCalledTimes(1);
		});
	});

	// `.`/`c` on a running turn interrupts it and continues. A host driving the
	// session to a result (the subagent executor) awaits the interrupted prompt,
	// then waitForIdle(): reporting idle between the interrupt and the
	// continuation would end its run on the interrupted turn.
	it("resume interrupts a streaming request and reruns the unanswered prompt without an idle gap", async () => {
		const turnStarted = Promise.withResolvers<void>();
		const { session, mock } = await createSession([
			() => {
				turnStarted.resolve();
				return { content: ["slow response"], delayMs: 60_000 };
			},
			{ content: ["resumed"] },
		]);

		const run = session.prompt("hello");
		await turnStarted.promise;
		const resumed = session.resume();
		await run;
		await session.waitForIdle();

		expect(mock.calls.length).toBe(2);
		expect(JSON.stringify(mock.calls[1].context.messages)).not.toContain("<system-notice>");
		expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "resumed" }]);
		await resumed;
	});

	it("resume interrupts a running tool and continues with the hidden directive without an idle gap", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const { session, mock } = await createSession([
			{ content: ["checking", { type: "toolCall", id: "pause", name: "pause", arguments: {} }] },
			{ content: ["resumed"] },
		]);
		const schema = type({});
		const tool: AgentTool<typeof schema> = {
			name: "pause",
			label: "Pause",
			description: "Wait for interruption",
			parameters: schema,
			async execute(_id, _params, signal) {
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				toolStarted.resolve();
				await aborted.promise;
				return { content: [{ type: "text", text: "interrupted" }], details: {} };
			},
		};
		session.agent.setTools([tool]);

		const run = session.prompt("hello");
		await withTimeout(toolStarted.promise, 2_000, "tool did not start");
		const resumed = session.resume();
		await run;
		await withTimeout(session.waitForIdle(), 2_000, "continuation did not finish");

		expect(mock.calls.length).toBe(2);
		expect(JSON.stringify(mock.calls[1].context.messages)).toContain(
			JSON.stringify(manualContinuePrompt).slice(1, -1),
		);
		expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "resumed" }]);
		await resumed;
	});

	it("persists an agent-authored steer with its steering marker", async () => {
		const { session, sessionManager } = await createSession([
			{ content: ["host answer"] },
			{ content: ["ack parent"] },
		]);
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			await session.sendUserMessage("parent budget notice", {
				deliverAs: "steer",
				attribution: "agent",
			});
		});

		await session.prompt("hello");

		const entry = sessionManager.getEntries().find(candidate => {
			if (candidate.type !== "message" || candidate.message.role !== "user") return false;
			const content = candidate.message.content;
			return (
				Array.isArray(content) && content.some(part => part.type === "text" && part.text === "parent budget notice")
			);
		});
		if (entry?.type !== "message" || entry.message.role !== "user") {
			throw new Error("Expected persisted parent steer");
		}
		expect(entry.message.attribution).toBe("agent");
		expect(entry.message.steering).toBe(true);
	});

	it("defaults direct user steers and idle prompts to user attribution", async () => {
		const { session } = await createSession([{ content: ["ack user"] }]);

		await session.sendUserMessage("typed normally");
		const promptMessage = session.state.messages.find(candidate => {
			if (candidate.role !== "user") return false;
			const content = candidate.content;
			return (
				content === "typed normally" ||
				(Array.isArray(content) && content.some(part => part.type === "text" && part.text === "typed normally"))
			);
		});
		if (promptMessage?.role !== "user") {
			throw new Error("Expected user prompt in session state");
		}
		expect(promptMessage.attribution).toBe("user");

		await session.steer("user steer");
		const steer = session.agent.popLastSteer();
		if (steer?.role !== "user") throw new Error("Expected queued user steer");
		expect(steer.attribution).toBe("user");
		expect(steer.steering).toBe(true);
	});

	it("preserves explicit agent attribution across queued text-message APIs", async () => {
		const { session } = await createSession([]);

		await session.steer("parent steer", undefined, { attribution: "agent" });
		const steer = session.agent.popLastSteer();
		if (steer?.role !== "user") throw new Error("Expected queued agent-attributed steer");
		expect(steer.attribution).toBe("agent");
		expect(steer.steering).toBe(true);

		await session.followUp("parent follow-up", undefined, { attribution: "agent" });
		const followUp = session.agent.popLastFollowUp();
		if (followUp?.role !== "user") throw new Error("Expected queued agent-attributed follow-up");
		expect(followUp.attribution).toBe("agent");

		await session.sendUserMessage("host steer", { deliverAs: "steer", attribution: "agent" });
		const hostSteer = session.agent.popLastSteer();
		if (hostSteer?.role !== "user") throw new Error("Expected queued host steer");
		expect(hostSteer.attribution).toBe("agent");
	});

	it("drains a steer stranded in the agent queue when the session settles", async () => {
		const { session, sessionManager, mock } = createSession(["host answer", "ack guest"]);
		// Inject from the wire agent_end subscriber: it fires synchronously while
		// the session settles (#promptInFlightCount just hit 0), after the agent
		// loop's final queue poll — a message queued here is invisible to the run
		// and must be picked up by the settle-time drain.
		const secondRunDone = Promise.withResolvers<void>();
		let agentEnds = 0;
		session.subscribe(event => {
			if (event.type !== "agent_end") return;
			if (++agentEnds === 2) return secondRunDone.resolve();
			session.agent.steer(hidden(COLLAB_PROMPT_TYPE, "guest steer at settle", Date.now(), { display: true }));
		});

		await session.prompt("hello");
		await secondRunDone.promise;

		expect(collabEntries(sessionManager)).toMatchObject([{ content: "guest steer at settle" }]);
		expect(mock.calls.length).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	/** Sends an idle follow-up and asserts it ran as the next turn, right after `previous`. */
	async function expectIdleFollowUpAfter(session: AgentSession, mock: MockModel, previous: object): Promise<void> {
		const calls = mock.calls.length;
		await session.sendUserMessage("WAKE", { deliverAs: "followUp" });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(calls + 1);
		const wake = { role: "user", content: [{ type: "text", text: "WAKE" }] };
		expect(mock.calls[calls].context.messages.slice(-2)).toMatchObject([previous, wake]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
	}

	it("delivers an extension follow-up as the first idle turn after a custom message", async () => {
		const { session, mock } = createSession(["ready", "awake"]);
		await session.prompt("Warm up");
		await session.sendCustomMessage({ customType: "digest", content: "DIGEST", display: true });
		await expectIdleFollowUpAfter(session, mock, { role: "developer", content: [{ type: "text", text: "DIGEST" }] });
	});

	it("delivers an idle follow-up when compaction left only its summary in context", async () => {
		const { session, sessionManager, mock } = createSession(["awake"]);
		sessionManager.appendCompaction("The build is ready.", undefined, "", 1_000);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const summary = { type: "text", text: expect.stringContaining("The build is ready.") };
		await expectIdleFollowUpAfter(session, mock, { role: "user", content: [summary] });
	});

	// `.`/`c` on a running turn interrupts it and continues. A host driving the
	// session to a result (the subagent executor) awaits the interrupted prompt,
	// then waitForIdle(): reporting idle between the interrupt and the
	// continuation would end its run on the interrupted turn.
	for (const during of ["request", "tool"] as const) {
		it(`resume interrupts a running ${during} and continues without an idle gap`, async () => {
			const requested = Promise.withResolvers<void>();
			const first = during === "request" ? slowTurn(requested) : { content: ["checking", PAUSE_CALL] };
			const { session, mock } = createSession([first, "resumed"]);
			const tool = await pauseTool(session);

			const run = session.prompt("hello");
			await (during === "request" ? requested.promise : tool.started());
			const resumed = session.resume();
			await run;
			await withTimeout(session.waitForIdle(), 2_000, "continuation did not finish");

			expect(mock.calls.length).toBe(2);
			// A rerun request carries no notice; a tool interrupt continues with the hidden directive.
			if (during === "request") expect(sent(mock, 1)).not.toContain("<system-notice>");
			else expect(sent(mock, 1)).toContain(JSON.stringify(manualContinuePrompt).slice(1, -1));
			expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "resumed" }]);
			await resumed;
		});
	}

	it("persists an agent-authored steer with its steering marker", async () => {
		const { session, sessionManager } = createSession(["host answer", "ack parent"]);
		await runWithYield(session, () =>
			session.sendUserMessage("parent notice", { deliverAs: "steer", attribution: "agent" }),
		);

		const entry = sessionManager
			.getEntries()
			.find(candidate => candidate.type === "message" && userText(candidate.message) === "parent notice");
		expect(entry).toMatchObject({ message: { attribution: "agent", steering: true } });
	});

	it("attributes text messages to the user by default and to the agent when explicit", async () => {
		const { session } = createSession(["ack user"]);
		await session.sendUserMessage("typed normally");
		expect(session.state.messages.find(message => userText(message) === "typed normally")).toMatchObject({
			attribution: "user",
		});

		await session.steer("user steer");
		expect(session.agent.popLastSteer()).toMatchObject({ role: "user", attribution: "user", steering: true });
		await session.steer("parent steer", undefined, { attribution: "agent" });
		expect(session.agent.popLastSteer()).toMatchObject({ role: "user", attribution: "agent", steering: true });
		await session.followUp("parent follow-up", undefined, { attribution: "agent" });
		expect(session.agent.popLastFollowUp()).toMatchObject({ role: "user", attribution: "agent" });
		await session.sendUserMessage("host steer", { deliverAs: "steer", attribution: "agent" });
		expect(session.agent.popLastSteer()).toMatchObject({ role: "user", attribution: "agent" });
	});

	it("rewinds a streaming prompt without delivering its queued input to the edited turn", async () => {
		const started = Promise.withResolvers<void>();
		const { session, sessionManager, mock } = createSession([slowTurn(started), "new answer"]);
		const pending = { text: "original", submittedAt: Date.now() - 100, started: true, cancelled: false };
		const ctx = createInteractiveModeContext({
			session,
			sessionManager,
			eventController: { resetTranscriptAnchors: () => {} },
			cancelPendingSubmission: () => false,
			cancelGoalContinuation: () => {},
		});
		const run = session.prompt(pending.text, { submittedAt: pending.submittedAt });
		await withTimeout(started.promise, 2_000, "original request did not start");
		await session.steer("abandoned steer");
		await session.followUp("abandoned follow-up");

		await withTimeout(
			new SelectorController(ctx).runTurnAction("edit", { role: "user", at: pending.submittedAt }, pending),
			2_000,
			"rewind did not finish",
		);
		await withTimeout(run, 2_000, "original prompt did not settle");
		expect(ctx.composer.text()).toBe("original");
		expect(sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "user")).toEqual([]);
		expect(mock.calls).toHaveLength(1);

		await withTimeout(session.prompt("replacement"), 2_000, "replacement prompt did not finish");
		expect(mock.calls).toHaveLength(2);
		expect(mock.calls[1].context.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(
			texts("replacement"),
		);
	});

	// Interrupt-and-send (empty Enter with a queued steer): the abort's own drain
	// resumes the run, so the interrupted loop only pauses it — otherwise the UI
	// flips to idle (title, OSC 7501, loader) for one frame before the steer runs.
	// A host awaiting the interrupted prompt then waitForIdle() (the subagent
	// executor) must not see idle before the steer's turn, scheduled only as
	// abort() finishes unwinding, is answered.
	for (const queued of [true, false]) {
		it(`${queued ? "pauses the run on an interrupt until the queued steer is answered" : "ends the run on an interrupt with nothing queued"}`, async () => {
			const requested = Promise.withResolvers<void>();
			const { session, mock } = createSession([slowTurn(requested), "steered response"]);
			const settles: string[] = [];
			const runStates: string[] = [];
			session.subscribeRunState(state => runStates.push(state));
			session.subscribe(event => {
				if (event.type === "agent_end" || event.type === "agent_pause") settles.push(event.type);
			});

			const run = session.prompt("hello");
			await requested.promise;
			if (queued) await session.steer("change course");
			const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
			await run;
			await session.waitForIdle();

			expect(mock.calls.length).toBe(queued ? 2 : 1);
			expect(session.getLastAssistantMessage()?.stopReason).toBe(queued ? "stop" : "aborted");
			expect(settles).toEqual(queued ? ["agent_pause", "agent_end"] : ["agent_end"]);
			expect(runStates).toEqual(["running", "idle"]);
			await interrupt;
		});
	}

	type ToolInterrupt = [string, (session: AgentSession, releaseTool: () => void) => Promise<unknown>];
	const toolInterrupts: ToolInterrupt[] = [
		[
			"a message submitted and forced with Enter while a tool runs",
			async session => {
				const ctx = createInteractiveModeContext({
					session,
					sessionManager: session.sessionManager,
					withLocalSubmission: async (_text, submit) => submit(),
					hasActiveBtw: () => false,
					hasActiveOmfg: () => false,
					isGuidedGoalInterviewActive: () => false,
				});
				new InputController(ctx).setupEditorSubmitHandler();
				await ctx.composer.onSubmit?.("change direction", ["change direction"]);
				await ctx.composer.onSubmit?.("", []);
			},
		],
		[
			"a queued follow-up when an empty submit interrupts a running tool",
			async session => {
				await session.followUp("change direction");
				const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
				await withTimeout(interrupt, 2_000, "interrupt did not finish");
			},
		],
		...[false, true].map((throwOnAbort): ToolInterrupt => [
			`a steer interrupted during model preparation (${throwOnAbort ? "abort error" : "gate stop"})`,
			async (session, releaseTool) => {
				const preparing = Promise.withResolvers<void>();
				const releasePreparation = Promise.withResolvers<void>();
				let held = false;
				session.agent.addBeforeModelCallHook(async signal => {
					if (held) return;
					held = true;
					preparing.resolve();
					await releasePreparation.promise;
					if (throwOnAbort) signal?.throwIfAborted();
				});
				await session.steer("change direction");
				releaseTool();
				await withTimeout(preparing.promise, 2_000, "steered call was not prepared");
				// On its way into the prepared request: an empty Enter leaves it, a plain abort still answers it.
				expect(session.hasInterruptibleInput).toBe(false);
				const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
				releasePreparation.resolve();
				await withTimeout(interrupt, 2_000, "interrupt did not finish");
			},
		]),
	];
	for (const [name, interrupt] of toolInterrupts) {
		it(`answers ${name}`, async () => {
			const { session, mock } = createSession([{ content: [PAUSE_CALL] }, "answered"]);
			const tool = await pauseTool(session);
			const run = session.prompt("start");
			await tool.started();
			await interrupt(session, tool.release);
			await withTimeout(session.waitForIdle(), 2_000, "queued input did not finish");
			await run;

			expect(mock.calls).toHaveLength(2);
			expect(sent(mock, 1)).toContain("change direction");
			expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		});
	}

	it("a second empty Enter while the interrupt's continuation prepares its request does not interrupt it again", async () => {
		const { session, mock } = createSession([{ content: [PAUSE_CALL] }, "answered"]);
		const tool = await pauseTool(session);
		const ctx = createInteractiveModeContext({
			session,
			sessionManager: session.sessionManager,
			withLocalSubmission: async (_text, submit) => submit(),
			hasActiveBtw: () => false,
			hasActiveOmfg: () => false,
			isGuidedGoalInterviewActive: () => false,
		});
		new InputController(ctx).setupEditorSubmitHandler();
		const preparing = Promise.withResolvers<void>();
		const releasePreparation = Promise.withResolvers<void>();
		let held = false;
		const run = session.prompt("start");
		await tool.started();
		// A gate runs once the continuation has taken the steer off the queue, before its request opens.
		session.agent.addBeforeModelCall(async () => {
			if (held) return undefined;
			held = true;
			preparing.resolve();
			await releasePreparation.promise;
			return undefined;
		});
		try {
			await ctx.composer.onSubmit?.("change direction", ["change direction"]);
			const first = ctx.composer.onSubmit?.("", []);
			await withTimeout(preparing.promise, 2_000, "the continuation was not prepared");
			// The steer is already on its way into this request: interrupting would only restart it.
			const second = ctx.composer.onSubmit?.("", []);
			releasePreparation.resolve();
			await withTimeout(Promise.all([first, second]), 2_000, "the Enters did not settle");
			await withTimeout(session.waitForIdle(), 2_000, "queued input did not finish");
			await run;
		} finally {
			releasePreparation.resolve();
		}

		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("change direction");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		// The first Enter's interrupt marker only: a second interrupt would add another and restart the request.
		const interrupted = session.agent.state.messages.filter(
			message => message.role === "assistant" && message.stopReason === "aborted" && message.content.length === 0,
		);
		expect(interrupted).toHaveLength(1);
	});

	it("dequeuing an ultrathink prompt mid-stream restores the text and drops its companion notice", async () => {
		const { session } = createSession(["host answer"]);
		const { queuedShape, cleared, hasQueuedAfterClear } = await runWithYield(session, async () => {
			// Real path: a magic-keyword prompt steered mid-stream enqueues the hidden
			// notice immediately before the user message.
			await session.prompt("ultrathink fix it", { streamingBehavior: "steer" });
			const queuedShape = kinds(session.agent.peekSteeringQueue());
			// Alt+Up restore mid-flight: only the user's text returns; the companion
			// notice must not be left orphaned in the queue.
			const cleared = session.clearQueue();
			return { queuedShape, cleared, hasQueuedAfterClear: session.agent.hasQueuedMessages() };
		});

		expect(queuedShape).toEqual(["ultrathink-notice", "user"]);
		expect(cleared.steering).toEqual([
			{ text: "ultrathink fix it", richText: ["ultrathink fix it"], images: undefined },
		]);
		expect(hasQueuedAfterClear).toBe(false);
	});

	const imageDeliveries: Array<[string, (session: AgentSession) => Promise<unknown>]> = [
		["a queued one-at-a-time follow-up", s => s.followUp(IMAGE_PROMPT, [PATH_PASTED_IMAGE])],
		[
			"an aside sent mid-stream",
			s => s.prompt(IMAGE_PROMPT, { images: [PATH_PASTED_IMAGE], streamingBehavior: "aside" }),
		],
	];
	for (const [name, submit] of imageDeliveries) {
		it(`delivers a path-pasted image's source path in the same turn as ${name}`, async () => {
			const { session, mock } = createSession(["initial", "image answer"]);
			session.agent.setFollowUpMode("one-at-a-time");
			await runWithYield(session, () => submit(session));

			expect(mock.calls).toHaveLength(2);
			expect(sent(mock, 1)).toContain(IMAGE_SOURCE_PATH);
			expect(sent(mock, 1)).toContain("What is in [Image #1]?");
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});
	}

	it("a fresh user prompt delivers queued steer and follow-up work", async () => {
		const { session } = createSession(["one", "two", "three"]);
		const timestamp = Date.now();
		session.agent.steer({ role: "user", content: "queued steer", steering: true, attribution: "user", timestamp });
		session.agent.followUp({ role: "user", content: "queued follow-up", attribution: "user", timestamp });

		await session.prompt("hello");
		await session.waitForIdle();

		// Sending a fresh prompt is the opportunity to drain everything: the steer folds
		// into the new turn and the follow-up runs as its continuation — nothing stranded.
		expect(session.agent.state.messages.map(userText)).toEqual(
			expect.arrayContaining(["hello", "queued steer", "queued follow-up"]),
		);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("resumes a queued steer left behind a non-advisor custom transcript tail", async () => {
		const { session } = createSession(["first answer", "resumed"]);
		await session.prompt("first");
		// A non-advisor custom (e.g. a flushed irc:incoming aside) is the literal transcript tail.
		// A queued steer must resume regardless of tail role — Agent.continue injects it via the
		// initial steering poll — so the old advisor-only look-back can no longer strand it.
		const aside = hidden("irc:incoming", "peer pinged you", Date.now(), { attribution: "agent", display: true });
		session.agent.emitExternalEvent({ type: "message_start", message: aside });
		session.agent.emitExternalEvent({ type: "message_end", message: aside });

		const delivered = nextUserMessage(session, "resume me");
		await session.steer("resume me");
		await delivered;
		await session.waitForIdle();

		expect(session.agent.peekSteeringQueue()).toEqual([]);
	});

	it("delivers an RPC skill through the default steering queue with its invocation intact", async () => {
		const { session, mock } = createSession(["initial", "skill response"]);
		const queued = await runWithYield(session, async () => {
			await runRpcSkill(session, SKILL_INVOCATION);
			return session.getQueuedMessages();
		});

		expect(queued).toMatchObject({ steering: [SKILL_INVOCATION], followUp: [], liveSteered: 0 });
		expect(session.messages.filter(m => m.role === "custom" && m.customType === "skill-prompt")).toMatchObject([
			{ content: expect.stringContaining("focus on risks\nand correctness") },
		]);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("Review the supplied code.");
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	describe("removeQueuedMessage", () => {
		for (const kind of ["prompt", "skill"] as const) {
			it(`claims concurrent ${kind} companions atomically in one-at-a-time mode`, async () => {
				const { session, mock } = createSession(["initial", "kept B"]);
				const queue: Queue = kind === "prompt" ? "steering" : "followUp";
				const peek = () => [
					...(queue === "steering" ? session.agent.peekSteeringQueue() : session.agent.peekFollowUpQueue()),
				];
				session.agent.setSteeringMode("one-at-a-time");
				session.agent.setFollowUpMode("one-at-a-time");
				const chip = (name: string) => `${kind === "prompt" ? "" : "/skill:reviewer "}ultrathink ${name}`;
				const submit = (name: string) =>
					kind === "prompt"
						? session.prompt(chip(name), { streamingBehavior: "steer" })
						: session.promptCustomMessage(
								{
									customType: "skill-prompt",
									content: `Expanded review context for ${name}`,
									display: true,
									attribution: "user",
									details: { name: "reviewer", args: `ultrathink ${name}` },
								},
								{ streamingBehavior: "followUp", queueChipText: chip(name) },
							);
				let remaining: readonly AgentMessage[] = [];
				let pendingAtFirstRecord: readonly string[] | undefined;
				let removedAfterClaim: boolean | undefined;
				session.agent.subscribe(event => {
					if (event.type !== "message_start" || event.message !== remaining[0]) return;
					pendingAtFirstRecord = session.getQueuedMessages()[queue];
					removedAfterClaim = session.removeQueuedMessage(chip("keep B"), queue);
				});
				const { queued, removed } = await runWithYield(session, async () => {
					// Hold the running turn while both real submissions cross their async
					// preprocessing from the same barrier, without serializing either call.
					const release = Promise.withResolvers<void>();
					const both = Promise.all([
						release.promise.then(() => submit("cancel A")),
						release.promise.then(() => submit("keep B")),
					]);
					release.resolve();
					await both;
					const queued = peek();
					const removed = session.removeQueuedMessage(chip("cancel A"), queue);
					remaining = peek();
					return { queued, removed };
				});

				const userRole = kind === "prompt" ? "user" : "skill-prompt";
				expect(kinds(queued)).toEqual(["ultrathink-notice", userRole, "ultrathink-notice", userRole]);
				expect(removed).toBe(true);
				expect(remaining).toEqual(queued.slice(2));
				// The claimed message stays listed until the transcript records it (its companion
				// comes first), but removal can no longer reach it.
				expect(pendingAtFirstRecord).toEqual([chip("keep B")]);
				expect(removedAfterClaim).toBe(false);
				const notices = session.messages.filter(
					(message): message is CustomMessage =>
						message.role === "custom" && message.customType === "ultrathink-notice",
				);
				expect<readonly AgentMessage[]>(notices).toEqual([queued[2]]);
				expect(mock.calls).toHaveLength(2);
				expect(sent(mock, 1)).toContain("keep B");
				expect(sent(mock, 1)).not.toContain("cancel A");
				expect(sent(mock, 1)).toContain(JSON.stringify(notices[0].content).slice(1, -1));
				expect(session.agent.hasQueuedMessages()).toBe(false);
			});
		}

		const keyword = "cancel this ultrathink";
		const skill = "/skill:reviewer  ultrathink focus\non risks";
		const cancellations: Array<[Queue, string, (session: AgentSession) => Promise<unknown>]> = [
			["steering", keyword, s => s.prompt(keyword, { streamingBehavior: "steer" })],
			["followUp", keyword, s => s.prompt(keyword, { streamingBehavior: "followUp" })],
			["followUp", IMAGE_PROMPT, s => s.followUp(IMAGE_PROMPT, [PATH_PASTED_IMAGE])],
			["followUp", skill, s => runRpcSkill(s, skill, "followUp")],
		];
		for (const [queue, chip, submit] of cancellations) {
			it(`prevents delivery of a queued ${queue} ${JSON.stringify(chip)} and its hidden companions`, async () => {
				const { session, mock } = createSession(["initial"]);
				const { queued, removed } = await runWithYield(session, async () => {
					await submit(session);
					const queued = session.getQueuedMessages()[queue];
					return { queued, removed: session.removeQueuedMessage(chip, queue) };
				});

				expect(queued).toEqual([chip]);
				expect(removed).toBe(true);
				expect(session.removeQueuedMessage(chip, queue)).toBe(false);
				expect(session.agent.hasQueuedMessages()).toBe(false);
				expect(mock.calls).toHaveLength(1);
				expect(kinds(session.messages)).toEqual(["user", "assistant"]);
			});
		}

		for (const queue of ["steering", "followUp"] as const) {
			it(`removes only the first user match and its companions from ${queue}`, async () => {
				const { session } = createSession([]);
				const advisor = hidden("advisor", "duplicate", 1, { attribution: "agent", display: true });
				const handoff: AgentMessage = { role: "user", content: "duplicate", attribution: "agent", timestamp: 1 };
				const first: AgentMessage = { role: "user", content: "duplicate", timestamp: 3 };
				const keptCompanion = hidden("image-attachment-description", "hidden", 4);
				const duplicate: AgentMessage = { ...first, timestamp: 5 };
				const companions = ["ultrathink-notice", "video-attachment", "image-attachment-description"].map(type =>
					hidden(type, "hidden", 2),
				);
				const selected = [advisor, handoff, ...companions, first, keptCompanion, duplicate];
				const other = [hidden("image-attachment-description", "hidden", 6), { ...first, timestamp: 7 }];
				const expectQueues = (remaining: AgentMessage[]) => {
					expect(session.agent.peekSteeringQueue()).toEqual(queue === "steering" ? remaining : other);
					expect(session.agent.peekFollowUpQueue()).toEqual(queue === "followUp" ? remaining : other);
				};
				session.agent.replaceQueues(
					queue === "steering" ? selected : other,
					queue === "followUp" ? selected : other,
				);

				expect(session.getQueuedMessages()[queue]).toEqual(["duplicate", "duplicate"]);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(true);
				expectQueues([advisor, handoff, keptCompanion, duplicate]);
				// Hidden companions, agent-authored messages, and unknown text never match.
				expect(session.removeQueuedMessage("hidden", queue)).toBe(false);
				expect(session.removeQueuedMessage("absent", queue)).toBe(false);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(true);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(false);
				expectQueues([advisor, handoff]);
				expect(session.getQueuedMessages()[queue]).toEqual([]);
			});
		}
	});

	describe("promoteQueuedMessage", () => {
		it("moves the first duplicate behind existing steering and delivers every queued occurrence once", async () => {
			const { session } = createSession(["initial", "steered", "followed up"]);
			session.setSteeringMode("all");
			session.setFollowUpMode("all");
			let first: AgentMessage | undefined;
			let second: AgentMessage | undefined;
			const { promoted, queued } = await runWithYield(session, async () => {
				await session.steer("existing");
				await session.followUp("duplicate");
				await session.followUp("unrelated");
				await session.followUp("duplicate");
				[first, , second] = session.agent.peekFollowUpQueue();
				first!.timestamp = 1_000;
				second!.timestamp = 2_000;
				return { promoted: session.promoteQueuedMessage("duplicate"), queued: session.getQueuedMessages() };
			});

			expect(promoted).toBe(true);
			expect(queued).toMatchObject({
				steering: ["existing", "duplicate"],
				followUp: ["unrelated", "duplicate"],
				liveSteered: 0,
			});
			const delivered = session.messages.filter(message => message.role === "user");
			expect(delivered.map(message => message.content)).toEqual(
				texts("start", "existing", "duplicate", "unrelated", "duplicate"),
			);
			expect(delivered[2]).toMatchObject({ timestamp: first!.timestamp, steering: true });
			expect<AgentMessage | undefined>(delivered[4]).toEqual(second);
			expect(delivered[4]).not.toHaveProperty("steering");
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("matches raw and expanded template chips without expanding a queued prompt again", async () => {
			const { session } = createSession(
				["initial", "steered"],
				[{ name: "review", description: "Review", content: "Review $1", source: "(test)" }],
			);
			session.setSteeringMode("all");
			const promoted = await runWithYield(session, async () => {
				await session.followUp("/review raw", undefined, { expandPromptTemplates: false });
				await session.followUp("/review expanded");
				await session.followUp("/review chip");
				return ["/review raw", "/review expanded", "Review chip"].map(chip => session.promoteQueuedMessage(chip));
			});

			expect(promoted).toEqual([true, true, true]);
			expect(userContents(session)).toEqual(texts("start", "/review raw", "Review expanded", "Review chip"));
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("promotes a queued file-based slash command by its raw invocation, then removes it from steering", async () => {
			const { session } = createSession([]);
			session.setSlashCommands([{ name: "cmd", description: "Test", content: "Expanded $1", source: "(test)" }]);
			// #dispatchPrompt's slash-command rewrite only runs on prompt(); force
			// the busy-session queueing branch without a real turn.
			session.agent.state.isStreaming = true;
			try {
				expect(await session.prompt("/cmd args", { streamingBehavior: "followUp" })).toBe(true);
				expect(session.getQueuedMessages().followUp).toEqual(["Expanded args"]);
				// Promotion moves the same message object into the steering queue; its
				// raw-text record must follow so the caller can still remove it by the
				// exact "/cmd args" it originally submitted.
				expect(session.promoteQueuedMessage("/cmd args")).toBe(true);
				expect(session.getQueuedMessages()).toMatchObject({
					steering: ["Expanded args"],
					followUp: [],
					liveSteered: 0,
				});
				expect(session.removeQueuedMessage("/cmd args", "steering")).toBe(true);
				expect(session.getQueuedMessages().steering).toEqual([]);
			} finally {
				session.agent.state.isStreaming = false;
			}
		});

		it("delivers each promoted companion group in one model turn in one-at-a-time mode", async () => {
			const { session, sessionManager, mock } = createSession(["initial", "steered", "custom", "followed up"]);
			session.setSteeringMode("one-at-a-time");
			session.setFollowUpMode("one-at-a-time");
			const videoNotice = hidden("video-attachment", "Video source: /tmp/clip.mp4", 8);
			const keywordNotice = hidden("ultrathink-notice", "Use extended reasoning for this request.", 9);
			const companion = hidden("image-attachment-description", "The attached image contains a diagram.", 10);
			const imagePrompt: AgentMessage = { role: "user", content: [IMAGE], attribution: "user", timestamp: 11 };
			const guest = "Expanded guest request";
			const details = { from: "guest", __queueChipText: "/guest request", nested: { preserve: true } };
			const customPrompt = hidden(COLLAB_PROMPT_TYPE, guest, 12, { display: true, details });
			const otherCompanion = hidden("image-attachment-description", "Other image description", 13);
			const otherPrompt: AgentMessage = { role: "user", content: "Other request", timestamp: 14 };
			const queued = [videoNotice, keywordNotice, companion, imagePrompt, customPrompt, otherCompanion, otherPrompt];
			let promoted: boolean[] = [];
			session.subscribe(event => {
				if (event.type !== "turn_end" || promoted.length) return;
				session.agent.replaceQueues([], queued);
				promoted = [session.promoteQueuedMessage("[Image]"), session.promoteQueuedMessage("/guest request")];
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toEqual([true, true]);
			const delivered = session.messages.filter(message => message.role === "custom" || message.role === "user");
			expect(delivered.slice(1)).toEqual([
				...queued.slice(0, 3),
				{ ...imagePrompt, steering: true },
				...queued.slice(4),
			]);
			expect(mock.calls).toHaveLength(4);
			expect(mock.calls[1].context.messages).toContainEqual(
				expect.objectContaining({ role: "user", content: [expect.objectContaining(IMAGE)] }),
			);
			const [firstSteered, secondSteered] = [sent(mock, 1), sent(mock, 2)];
			for (const notice of [companion, keywordNotice, videoNotice]) {
				expect(firstSteered).toContain(notice.content as string);
			}
			expect(firstSteered).not.toContain(guest);
			expect(firstSteered).not.toContain("Other request");
			expect(secondSteered).toContain(guest);
			expect(secondSteered).not.toContain("Other image description");
			expect(collabEntries(sessionManager)).toMatchObject([
				{ content: guest, details: { from: "guest", nested: { preserve: true } }, display: true },
			]);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("enqueues live keyword companion groups synchronously during streaming in one-at-a-time mode", async () => {
			const { session, mock } = createSession(["initial", "steered"]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			session.setSteeringMode("one-at-a-time");
			// Not awaited inside the yield hook: the steer must reach the queue before the hook returns.
			const { steer } = await runWithYield(session, () => ({
				steer: session.prompt("review this ?ultrathink", { images: [IMAGE], streamingBehavior: "steer" }),
			}));
			await steer;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(sent(mock, 1)).toContain("Multi-step reasoning");
			// The early streaming branch queues before normalization runs; its
			// notice-only metadata must not be mistaken for prepared attachments,
			// or the attachment never reaches the model.
			const steered = mock.calls[1].context.messages.find(m => JSON.stringify(m).includes("review this"));
			expect(steered?.content).toContainEqual(expect.objectContaining({ type: "image" }));
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(kinds(session.messages)).toContain("ultrathink-notice");
		});

		it("wakes an idle follow-up with one queue_update and rejects a stale promotion without replaying it", async () => {
			const { session, mock } = createSession(["delivered"]);
			await session.followUp("wake me");
			expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: ["wake me"], liveSteered: 0 });
			const delivered = nextUserMessage(session, "wake me");
			const updates: object[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "queue_update")
					updates.push({ steering: event.steering, followUp: event.followUp, liveSteered: event.liveSteered });
			});

			expect(session.promoteQueuedMessage("wake me")).toBe(true);
			// Synchronous snapshot: the idle drain has not dequeued it yet, so it never shows missing.
			expect(updates).toEqual([{ steering: ["wake me"], followUp: [], liveSteered: 0 }]);
			unsubscribe();
			await delivered;
			await session.waitForIdle();

			expect(session.promoteQueuedMessage("wake me")).toBe(false);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(mock.calls).toHaveLength(1);
			expect(userContents(session)).toHaveLength(1);
		});

		for (const mode of ["immediate", "wait"] as const) {
			it(`honors ${mode} interruption when promoting during an interruptible tool`, async () => {
				const calls = ["first", "second"].map(value => ({ ...PAUSE_CALL, id: value, arguments: { value } }));
				const { session } = createSession([{ content: calls }, "steered"]);
				// "wait" mode spares only side-effecting work; interruptible waits are cut short in either mode.
				const tool = await pauseTool(session, { interruptible: mode === "immediate" });
				session.setInterruptMode(mode);
				session.setSteeringMode("one-at-a-time");
				session.setFollowUpMode("one-at-a-time");
				const prompt = session.prompt("start");
				try {
					await tool.started();
					await session.followUp("change direction");
					expect(session.promoteQueuedMessage("change direction")).toBe(true);
					if (mode === "immediate")
						await withTimeout(tool.aborted, 2_000, "Promotion did not wake the tool interrupt");
				} finally {
					tool.release();
					await prompt;
				}
				await session.waitForIdle();

				expect(tool.executed).toEqual(mode === "immediate" ? ["first"] : ["first", "second"]);
				const modes = [session.interruptMode, session.steeringMode, session.followUpMode];
				expect(modes).toEqual([mode, "one-at-a-time", "one-at-a-time"]);
				expect(userContents(session)).toEqual(texts("start", "change direction"));
				expect(session.agent.hasQueuedMessages()).toBe(false);
			});
		}
	});
});
