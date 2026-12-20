import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentEvent, AgentMessage, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core";
import { cfgCompactionMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	type TestSession,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

const PERSON = { origin: "outside" } as const;
const REFUSAL = new RangeError("memory refused the original request before dispatch");
const HELD = "Original request still withheld after its dispatch refusal";
const PENDING = "Extension input still waiting for an explicit carrier";
const OWN = "Outside caller checking its own checkpoint without releasing held input";
const AUTOMATIC = "Automatic follow-up without an input owner";
const EXPLICIT = "Person explicitly continuing with the held input";
const HANDOFF = "## Goal\nContinue from the completed checkpoint.";
const THRESHOLD = 25_000;
const OWN_CONTEXT_TOKENS = 30_000;
const LENGTH_RETRY_NOTE = "output limit while still reasoning";

type OwnStop = "stop" | "toolUse" | "length";
type ProviderEvent = "agent_start" | "agent_end" | "primary_start" | "side_start";

interface SideStart {
	input: string;
	liveRuns: number;
	events: ProviderEvent[];
}

function reply(model: Model, contextTokens = 100): AssistantMessage {
	const message = createAssistantMessage("Checkpoint acknowledged");
	return {
		...message,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...message.usage, input: contextTokens, output: 20, totalTokens: contextTokens + 20 },
	};
}

class Provider {
	readonly requests: string[] = [];
	readonly sideStarts: SideStart[] = [];
	readonly events: ProviderEvent[] = [];
	refuseNext = false;
	/** The next request starts its stream, resolves this, and ends only when its run is aborted. */
	streamUntilAbortedNext: PromiseWithResolvers<void> | undefined;
	readonly #ownStop: OwnStop;
	#ownAnswered = false;
	#liveRuns = 0;

	constructor(ownStop: OwnStop) {
		this.#ownStop = ownStop;
	}

	observe(event: AgentEvent): void {
		if (event.type === "agent_start") {
			this.#liveRuns++;
			this.events.push("agent_start");
		} else if (event.type === "agent_end") {
			this.#liveRuns--;
			this.events.push("agent_end");
		}
	}

	readonly stream: StreamFn = (model, context, options) => {
		const input = JSON.stringify(context.messages);
		this.requests.push(input);
		const refused = this.refuseNext;
		this.refuseNext = false;
		const streaming = this.streamUntilAbortedNext;
		this.streamUntilAbortedNext = undefined;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (refused) {
				options?.onDispatchRefusal?.(REFUSAL);
				stream.fail(REFUSAL);
				return;
			}
			if (streaming) {
				const message = reply(model);
				stream.push({ type: "start", partial: message });
				options?.signal?.addEventListener(
					"abort",
					() => stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } }),
					{ once: true },
				);
				streaming.resolve();
				return;
			}
			const own = !this.#ownAnswered && input.includes(OWN);
			if (own) this.#ownAnswered = true;
			// A length stop far below the threshold leaves the window open, so its recovery is a retry, not a compaction.
			const message = reply(model, own && this.#ownStop !== "length" ? OWN_CONTEXT_TOKENS : 100);
			if (own && this.#ownStop === "toolUse") {
				message.content = [{ type: "toolCall", id: "checkpoint-call", name: "owner_probe", arguments: {} }];
				message.stopReason = "toolUse";
			}
			// Reasoning alone delivers nothing, so the cut turn is recovered rather than kept as a truncated answer.
			if (own && this.#ownStop === "length") {
				message.content = [{ type: "thinking", thinking: "Planning how to read the checkpoint" }];
				message.stopReason = "length";
			}
			this.events.push("primary_start");
			stream.push({ type: "start", partial: message });
			const reason =
				message.stopReason === "toolUse" || message.stopReason === "length" ? message.stopReason : "stop";
			stream.push({ type: "done", reason, message });
		});
		return stream;
	};

	readonly side: StreamFn = (model, context) => {
		const input = JSON.stringify(context.messages);
		this.events.push("side_start");
		this.sideStarts.push({ input, liveRuns: this.#liveRuns, events: [...this.events] });
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			const message = { ...reply(model), content: [{ type: "text" as const, text: HANDOFF }] };
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
}

interface Harness extends TestSession {
	provider: Provider;
	heldEntryId: string;
}

beforeEach(() => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
});

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

async function createHarness(ownStop: OwnStop, extension?: ExtensionFactory): Promise<Harness> {
	const provider = new Provider(ownStop);
	const checkpoint: AgentTool = {
		name: "owner_probe",
		label: "Checkpoint",
		description: "Read the current checkpoint",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text: "Checkpoint received" }] }),
	};
	const options: TestSessionOptions = {
		sessionManager: "persisted",
		tools: [checkpoint],
		settings: {
			"compaction.enabled": true,
			"compaction.methodOrder": ["handoff"],
			// Blocking handoff uses the side transport and leaves no detached speculation outside waitForIdle().
			"compaction.asyncEnabled": false,
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.thresholdTokens": THRESHOLD,
			"contextPromotion.enabled": false,
		},
		agent: { streamFn: provider.stream, convertToLlm },
		config: { sideStreamFn: provider.side, toolRegistry: new Map([[checkpoint.name, checkpoint]]) },
	};
	const test = extension ? await createExtensionSession(extension, options) : createTestSession(options);
	// Session-level agent_end waits for maintenance; the core event marks the end of the provider-owning run.
	test.agent.subscribe(event => provider.observe(event));

	// The held tail must leave completed history available for a real compaction.
	await test.session.prompt(`Earlier completed work: ${"completed checkpoint detail ".repeat(400)}`, PERSON);
	await test.session.waitForIdle();
	await test.session.prompt("Second completed request before the refusal", PERSON);
	await test.session.waitForIdle();
	provider.refuseNext = true;
	await test.session.prompt(HELD, PERSON);
	await test.session.waitForIdle();
	expect(test.session.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });
	const held = test.sessionManager
		.getBranch()
		.find(
			entry =>
				entry.type === "message" &&
				entry.message.role === "user" &&
				JSON.stringify(entry.message.content).includes(HELD),
		);
	if (!held) throw new Error("Expected the refused original request in the session journal");
	await test.session.sendUserMessage(PENDING);
	expect(test.session.getQueuedMessages().followUp.filter(value => value.includes(PENDING))).toHaveLength(1);
	expect(test.session.getContextUsage()?.tokens).toBeLessThan(THRESHOLD / 2);
	expect(provider.sideStarts).toHaveLength(0);
	expect(test.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
	return { ...test, provider, heldEntryId: held.id };
}

function expectNoHeldInput(requests: readonly string[]): void {
	for (const request of requests) {
		for (const marker of [HELD, PENDING]) expect(request).not.toContain(marker);
	}
}

async function expectHoldThenExplicitCarry(h: Harness): Promise<void> {
	const beforeAutomatic = h.provider.requests.length;
	expect(await h.session.prompt(AUTOMATIC)).toBe(false);
	await h.session.waitForIdle();
	expect(h.provider.requests).toHaveLength(beforeAutomatic);
	expect(h.sessionManager.getBranch().filter(entry => entry.id === h.heldEntryId)).toHaveLength(1);
	expect(h.session.getQueuedMessages().followUp.filter(value => value.includes(PENDING))).toHaveLength(1);

	const beforeExplicit = h.provider.requests.length;
	await h.session.prompt(EXPLICIT, PERSON);
	await h.session.waitForIdle();
	const carriers = h.provider.requests.slice(beforeExplicit).filter(request => request.includes(EXPLICIT));
	expect(carriers).toHaveLength(1);
	for (const marker of [HELD, PENDING]) expect(carriers[0]!.split(marker).length - 1).toBe(1);
	expect(h.session.getQueuedMessages().followUp.filter(value => value.includes(PENDING))).toHaveLength(0);
	expectNoHeldInput(h.provider.sideStarts.map(start => start.input));
}

describe("compaction ownership under a standing refusal hold", () => {
	it("starts no side provider after the own run has ended while held input still waits", async () => {
		const h = await createHarness("stop");
		const beforeOwn = h.provider.requests.length;
		const eventsBeforeOwn = h.provider.events.length;

		await h.session.sendUserMessage(OWN, PERSON);
		await h.session.waitForIdle();

		const ownRequests = h.provider.requests.slice(beforeOwn);
		const postturnStarts = [...h.provider.sideStarts];
		const postturnCompactions = h.sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(ownRequests).toHaveLength(1);
		expect(ownRequests[0]).toContain(OWN);
		expectNoHeldInput(ownRequests);
		expect(h.session.getLastAssistantMessage()).toMatchObject({
			stopReason: "stop",
			usage: { input: OWN_CONTEXT_TOKENS },
		});
		expect(h.provider.events.slice(eventsBeforeOwn).filter(event => event === "agent_end")).toHaveLength(1);
		for (const start of postturnStarts) {
			expect(start.liveRuns).toBe(0);
			expect(start.events.lastIndexOf("agent_end")).toBeGreaterThan(start.events.lastIndexOf("primary_start"));
			expect(start.events.lastIndexOf("side_start")).toBeGreaterThan(start.events.lastIndexOf("agent_end"));
		}
		await expectHoldThenExplicitCarry(h);

		expect(postturnStarts).toHaveLength(0);
		expect(postturnCompactions).toHaveLength(0);
	});

	it("keeps an own run's length-stopped turn while the hold stands, then recovers it once with the explicit request", async () => {
		const h = await createHarness("length");
		const beforeOwn = h.provider.requests.length;

		await h.session.sendUserMessage(OWN, PERSON);
		await h.session.waitForIdle();

		const ownRequests = h.provider.requests.slice(beforeOwn);
		expect(ownRequests).toHaveLength(1);
		expectNoHeldInput(ownRequests);
		const isLengthStop = (message: AgentMessage) => message.role === "assistant" && message.stopReason === "length";
		const persistedLengthStops = () =>
			h.sessionManager.getBranch().filter(entry => entry.type === "message" && isLengthStop(entry.message));
		expect(persistedLengthStops()).toHaveLength(1);
		expect(h.session.messages.filter(isLengthStop)).toHaveLength(1);
		expect(h.provider.sideStarts).toHaveLength(0);
		expect(h.session.getQueuedMessages().followUp.filter(value => value.includes(PENDING))).toHaveLength(1);

		const beforeExplicit = h.provider.requests.length;
		await expectHoldThenExplicitCarry(h);
		// The explicit request's setup finds the kept turn and recovers it: the turn is dropped and its retry note
		// rides that request, so the retry it schedules finds nothing left to send.
		const recovered = h.provider.requests.slice(beforeExplicit);
		expect(recovered).toHaveLength(1);
		expect(recovered[0]!.split(LENGTH_RETRY_NOTE).length - 1).toBe(1);
		expect(recovered[0]).toContain("Attempt #1/");
		expect(persistedLengthStops()).toHaveLength(0);
		expect(h.session.messages.filter(isLengthStop)).toHaveLength(0);
	});

	it("allows the current own run to compact without carrying held input or releasing its hold", async () => {
		const h = await createHarness("toolUse");
		const beforeOwn = h.provider.requests.length;

		await h.session.sendUserMessage(OWN, PERSON);
		await h.session.waitForIdle();

		const ownRequests = h.provider.requests.slice(beforeOwn);
		expect(ownRequests).toHaveLength(2);
		for (const request of ownRequests) expect(request).toContain(OWN);
		expectNoHeldInput(ownRequests);
		expect(h.provider.sideStarts).toHaveLength(1);
		const start = h.provider.sideStarts[0]!;
		expect(start.liveRuns).toBe(1);
		expect(start.events.lastIndexOf("agent_start")).toBeGreaterThan(start.events.lastIndexOf("agent_end"));
		expect(start.events.lastIndexOf("side_start")).toBeGreaterThan(start.events.lastIndexOf("primary_start"));
		expectNoHeldInput([start.input]);
		expect(ownRequests[1]).toContain(HANDOFF.replaceAll("\n", "\\n"));
		const compactions = h.sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]).toMatchObject({
			method: "handoff",
			fromExtension: false,
			summary: expect.stringContaining(HANDOFF),
		});
		await expectHoldThenExplicitCarry(h);
	});
	it.each(["hook", "memory", "context"] as const)(
		"starts no side request or fallback when its live owner is refused during awaited %s preparation",
		async point => {
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const h = await createHarness(
				"toolUse",
				point === "hook"
					? pi => {
							pi.on("session_before_compact", async () => {
								reached.resolve();
								await release.promise;
							});
						}
					: undefined,
			);
			cfgCompactionMethodOrder.override(h.settings, ["handoff", "soft"]);
			let refuseRun: ((error: unknown) => void) | undefined;
			const removeCapture = h.agent.addBeforeModelCallHook((_signal, context, onRefusal) => {
				if (JSON.stringify(context.messages).includes(OWN)) refuseRun = onRefusal;
			});
			if (point === "memory") {
				const original = SessionMemory.prototype.prepareMemoryRequest;
				let gated = false;
				vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest").mockImplementation(async function (
					this: SessionMemory,
					...args
				) {
					// The handoff admits the live prompt as the run's own requests do, so the first preparation after the
					// own request reached the provider is its compaction's.
					if (!gated && h.provider.requests.some(request => request.includes(OWN))) {
						gated = true;
						reached.resolve();
						await release.promise;
					}
					return original.apply(this, args);
				});
			} else if (point === "context") {
				const original = h.agent.buildSideRequestContext.bind(h.agent);
				vi.spyOn(h.agent, "buildSideRequestContext").mockImplementation(async (...args) => {
					reached.resolve();
					await release.promise;
					return original(...args);
				});
			}
			const running = h.session.sendUserMessage(OWN, PERSON);
			try {
				await withTimeout(
					reached.promise,
					2_000,
					"The live owner's compaction did not reach its preparation boundary",
				);
				expect(h.session.agent.state.isStreaming).toBe(true);
				if (!refuseRun) throw new Error("Expected the current own request's refusal callback");
				refuseRun(REFUSAL);
			} finally {
				release.resolve();
				removeCapture();
				await running;
				await h.session.waitForIdle();
			}
			expect(h.provider.sideStarts).toHaveLength(0);
			expect(h.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
			expect(h.session.getLastAssistantMessage()).toMatchObject({ errorDispatchRefused: true });
			vi.restoreAllMocks();
			await expectHoldThenExplicitCarry(h);
		},
	);

	it("allows explicit prompt setup to compact while a standing hold still withholds its input", async () => {
		const h = await createHarness("stop");
		const before = h.provider.requests.length;
		await h.session.prompt(`${EXPLICIT}: ${"pending setup budget ".repeat(12_000)}`, PERSON);
		await h.session.waitForIdle();
		const requests = h.provider.requests.slice(before).filter(request => request.includes(EXPLICIT));
		expect(requests).toHaveLength(1);
		for (const marker of [HELD, PENDING]) expect(requests[0]!.split(marker).length - 1).toBe(1);
		expect(h.provider.sideStarts.some(start => start.liveRuns === 0 && !start.input.includes(EXPLICIT))).toBe(true);
		expectNoHeldInput(
			h.provider.sideStarts.filter(start => !start.input.includes(EXPLICIT)).map(start => start.input),
		);
		expect(requests[0]).toContain(HANDOFF.replaceAll("\n", "\\n"));
	});

	it("allows manual compaction without releasing the standing hold", async () => {
		const h = await createHarness("stop");
		await h.session.compact(undefined, { ...PERSON, mode: "handoff", suppressContinuation: true });
		expect(h.provider.sideStarts).toHaveLength(1);
		expectNoHeldInput(h.provider.sideStarts.map(start => start.input));
		expect(h.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		await expectHoldThenExplicitCarry(h);
	});

	// Failure mode: the pass a queued explicit submission owes before its request (the pre-prompt maintenance a typed
	// prompt gets) runs under the queue drain's maintenance owner, which a standing hold denies, so the oversized
	// submission goes out uncompacted although its own authority allows the pass.
	it("lets a queued explicit submission's pre-prompt pass compact while a standing hold stands", async () => {
		const h = await createHarness("stop");
		const streaming = Promise.withResolvers<void>();
		h.provider.streamUntilAbortedNext = streaming;
		const own = h.session.sendUserMessage(OWN, PERSON);
		await streaming.promise;
		// The person types while the own run works, then stops it: the queue drain delivers the submission.
		await h.session.followUp(`${EXPLICIT}: ${"queued setup budget ".repeat(12_000)}`, undefined, PERSON);
		const before = h.provider.requests.length;
		await h.session.abort();
		await own;
		await h.session.waitForIdle();

		const requests = h.provider.requests.slice(before).filter(request => request.includes(EXPLICIT));
		expect(requests).toHaveLength(1);
		const passes = h.provider.sideStarts.filter(start => start.liveRuns === 0 && !start.input.includes(EXPLICIT));
		expect(passes).toHaveLength(1);
		expectNoHeldInput(passes.map(start => start.input));
		expect(requests[0]).toContain(HANDOFF.replaceAll("\n", "\\n"));
	});
});
