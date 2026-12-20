import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { CompactionCancelledError, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionBeforeCompactEvent } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { cfgCompactionEnabled, cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	ContextNotesTool,
	GrepTool,
	NewContextTool,
	ReadTool,
	type Tool,
	type ToolSession,
} from "@oh-my-pi/pi-coding-agent/tools";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "./helpers/agent-session-8";
import { createExtensionSession, disposeTestSessions, harnessDir, type TestSession } from "./helpers/t-agent-session-7";

const PERSON = { origin: "outside" } as const;
const REFUSAL = new RangeError("memory refused the custom request before dispatch");
const HELD = "Original custom request withheld after dispatch refusal";
const PENDING = "Queued extension input still waiting for its explicit carrier";
const NEXT_TURN = "Next-turn context still waiting for its explicit carrier";
const PEER_ANCHOR = "Later peer request that provides a valid existing cutoff";
const PEER_PROBE = "Peer request checking the withheld history after compaction";
const SIDE_PROBE = "Side request checking the withheld history after compaction";
const AUTOMATIC = "Automatic request that must not release held input";
const EXPLICIT = "Next explicit request carrying the original held input";
const AUTO_CARRIER = "Explicit request stopped after its automatic compaction attempt";
const SUMMARY = "Earlier completed work summarized by the extension";
const originalSchedulerWait = scheduler.wait.bind(scheduler);

beforeEach(() => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
});

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

function answer(stream: AssistantMessageEventStream, model: Model): void {
	const message = assistantMessage("Acknowledged", { api: model.api, provider: model.provider, model: model.id });
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: "stop", message });
}

class Provider {
	readonly requests: string[] = [];
	readonly sideRequests: string[] = [];
	refuseNext = false;
	refusalGate?: { reached: PromiseWithResolvers<void>; release: Promise<void> };

	readonly stream: StreamFn = (model, context, options) => {
		this.requests.push(JSON.stringify(context.messages));
		const refused = this.refuseNext;
		this.refuseNext = false;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(async () => {
			if (refused) {
				if (this.refusalGate) {
					this.refusalGate.reached.resolve();
					await this.refusalGate.release;
				}
				options?.onDispatchRefusal?.(REFUSAL);
				stream.fail(REFUSAL);
			} else answer(stream, model);
		});
		return stream;
	};

	readonly side: StreamFn = (model, context) => {
		this.sideRequests.push(JSON.stringify(context.messages));
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => answer(stream, model));
		return stream;
	};
}

type Boundary = "discard" | "retain" | "absorb" | "replay-prefix";
type Route = "manual" | "automatic";

interface Harness extends TestSession {
	provider: Provider;
	hookCalls: SessionBeforeCompactEvent[];
	proposals: CompactionResult[];
	heldEntryId: string;
}

async function peerRun(h: Harness, body: string): Promise<string[]> {
	const from = h.provider.requests.length;
	await h.session.deliverIrcMessage({ id: body, from: "peer", to: "main", body, ts: Date.now() });
	await h.session.waitForIdle();
	const requests = h.provider.requests.slice(from);
	expect(requests.some(request => request.includes(body))).toBe(true);
	return requests;
}

async function createHarness(boundary: Boundary, experimental = false): Promise<Harness> {
	const provider = new Provider();
	const hookCalls: SessionBeforeCompactEvent[] = [];
	const proposals: CompactionResult[] = [];
	const native = boundary === "absorb" || boundary === "replay-prefix";
	const model = getBundledModel(native ? "openai" : "anthropic", native ? "gpt-5.4" : "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled compaction test model");
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().join("sessions"));
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"compaction.methodOrder": ["soft", "snapcompact"],
		"compaction.idleMethodOrder": ["soft"],
		"compaction.keepRecentTokens": 1,
		"compaction.autoContinue": false,
		"compaction.experimentalContextManagement": experimental,
	});
	const toolSession: ToolSession = {
		cwd: harnessDir().path(),
		hasUI: false,
		settings,
		sessionManager,
		getSessionId: () => sessionManager.getSessionId(),
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => null,
	};
	const tools: Tool[] = experimental
		? [
				new ReadTool(toolSession),
				new GrepTool(toolSession),
				new ContextNotesTool(toolSession),
				new NewContextTool(toolSession),
			]
		: [];
	const test = await createExtensionSession(
		pi => {
			pi.on("session_before_compact", event => {
				hookCalls.push(event);
				const heldAt = event.branchEntries.findIndex(
					entry => entry.type === "custom_message" && entry.content === HELD,
				);
				const laterAt = event.branchEntries.findIndex(
					entry => entry.type === "custom_message" && String(entry.content).includes(PEER_ANCHOR),
				);
				const held = event.branchEntries[heldAt];
				const later = event.branchEntries[laterAt];
				const prefix = event.branchEntries[heldAt - 1];
				if (!held || !later || !prefix || laterAt <= heldAt)
					throw new Error("Expected held input before a later existing cutoff");
				const compaction: CompactionResult = {
					summary: SUMMARY,
					shortSummary: "Extension summary",
					firstKeptEntryId: boundary === "discard" ? later.id : held.id,
					tokensBefore: event.preparation.tokensBefore,
					...(native
						? {
								preserveData: {
									openaiRemoteCompaction: {
										provider: "openai",
										replacementHistory: [{ type: "compaction", encrypted_content: "opaque-prefix" }],
									},
								},
								providerReplayThroughEntryId: boundary === "absorb" ? later.id : prefix.id,
							}
						: {}),
				};
				proposals.push(compaction);
				return { compaction };
			});
		},
		{
			model,
			tools,
			settings,
			sessionManager,
			agent: { streamFn: provider.stream, convertToLlm },
			config: {
				sideStreamFn: provider.side,
				builtInToolNames: tools.map(tool => tool.name),
				toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			},
		},
	);
	for (const tool of tools) {
		expect(test.session.getEnabledToolNames()).toContain(tool.name);
		expect(test.session.getToolByName(tool.name)).toBeDefined();
	}
	await test.session.prompt(`Earlier completed work: ${"earlier detail ".repeat(400)}`, PERSON);
	await test.session.waitForIdle();
	await test.session.prompt("Second completed request before the refusal", PERSON);
	await test.session.waitForIdle();
	provider.refuseNext = true;
	await test.session.promptCustomMessage(
		{ customType: "held-custom-request", content: HELD, display: true, attribution: "user" },
		PERSON,
	);
	await test.session.waitForIdle();
	expect(test.session.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });
	const held = sessionManager.getBranch().find(entry => entry.type === "custom_message" && entry.content === HELD);
	if (!held) throw new Error("Expected the refused custom request in the session journal");
	await test.session.sendUserMessage(PENDING);
	await test.session.sendCustomMessage(
		{ customType: "held-next-turn", content: NEXT_TURN, display: false },
		{ deliverAs: "nextTurn", triggerTurn: true },
	);
	const h: Harness = { ...test, provider, hookCalls, proposals, heldEntryId: held.id };
	await peerRun(h, PEER_ANCHOR);
	return h;
}

async function attemptCompaction(h: Harness, route: Route): Promise<unknown> {
	if (route === "manual") {
		try {
			await h.session.compact(undefined, { ...PERSON, suppressContinuation: true });
		} catch (error) {
			return error;
		}
		return undefined;
	}
	const removeStop = h.agent.addBeforeModelCall((context: Context) =>
		JSON.stringify(context.messages).includes(AUTO_CARRIER)
			? { stop: true, reason: "Stop before dispatch" }
			: undefined,
	);
	cfgCompactionEnabled.override(h.settings, true);
	cfgCompactionThresholdTokens.override(h.settings, 25_000);
	try {
		await h.session.prompt(`${AUTO_CARRIER}: ${"pending threshold input ".repeat(12_000)}`, PERSON);
		await h.session.waitForIdle();
	} catch (error) {
		return error;
	} finally {
		cfgCompactionEnabled.override(h.settings, false);
		removeStop();
	}
	return undefined;
}

function expectOriginalRetained(h: Harness): void {
	expect(
		h.session.messages.filter(message => message.role === "custom" && message.customType === "held-custom-request"),
	).toMatchObject([{ content: HELD, attribution: "user" }]);
	expect(
		h.sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.content === HELD),
	).toMatchObject([{ id: h.heldEntryId }]);
	expect(h.session.getQueuedMessages().followUp.filter(value => value.includes(PENDING))).toHaveLength(1);
}

async function expectHeldThenCarried(h: Harness): Promise<void> {
	const sideFrom = h.provider.sideRequests.length;
	const requests = await peerRun(h, PEER_PROBE);
	await h.session.runEphemeralTurn({ promptText: SIDE_PROBE, tools: false, origin: "outside" });
	const sideRequests = h.provider.sideRequests.slice(sideFrom);
	expect(sideRequests.some(request => request.includes(SIDE_PROBE))).toBe(true);
	for (const request of [...requests, ...sideRequests]) {
		for (const value of [HELD, PENDING, NEXT_TURN]) expect(request).not.toContain(value);
	}
	const beforeAutomatic = h.provider.requests.length;
	expect(await h.session.prompt(AUTOMATIC)).toBe(false);
	expect(h.provider.requests).toHaveLength(beforeAutomatic);
	expectOriginalRetained(h);
	const beforeExplicit = h.provider.requests.length;
	await h.session.prompt(EXPLICIT, PERSON);
	await h.session.waitForIdle();
	const carriers = h.provider.requests.slice(beforeExplicit).filter(request => request.includes(EXPLICIT));
	expect(carriers).toHaveLength(1);
	for (const value of [HELD, PENDING, NEXT_TURN]) expect(carriers[0]!.split(value).length - 1).toBe(1);
	expect(carriers[0]!.indexOf(HELD)).toBeLessThan(carriers[0]!.indexOf(EXPLICIT));
	expect(carriers[0]!.indexOf(PENDING)).toBeGreaterThan(carriers[0]!.indexOf(EXPLICIT));
	expect(carriers[0]!.indexOf(NEXT_TURN)).toBeGreaterThan(carriers[0]!.indexOf(EXPLICIT));
	expect(
		h.session.messages.filter(message => message.role === "custom" && message.customType === "held-custom-request"),
	).toHaveLength(1);
	expect(h.session.getQueuedMessages().followUp.filter(value => value.includes(PENDING))).toHaveLength(0);
}

function expectHookStartedWithSafePreparation(h: Harness): void {
	expect(h.hookCalls).toHaveLength(1);
	const event = h.hookCalls[0]!;
	const heldAt = event.branchEntries.findIndex(entry => entry.id === h.heldEntryId);
	const preparedCutoff = event.branchEntries.findIndex(entry => entry.id === event.preparation.firstKeptEntryId);
	expect(heldAt).toBeGreaterThanOrEqual(0);
	expect(preparedCutoff).toBeGreaterThanOrEqual(0);
	expect(preparedCutoff).toBeLessThanOrEqual(heldAt);
	expect(
		JSON.stringify([...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages]),
	).not.toContain(HELD);
}

describe("held session records at hook compaction commit", () => {
	it.each<{ route: Route; experimental: boolean }>([
		{ route: "manual", experimental: false },
		{ route: "automatic", experimental: false },
		{ route: "manual", experimental: true },
		{ route: "automatic", experimental: true },
	])("rejects a later hook cutoff without losing held input ($route, experimental=$experimental)", async row => {
		const h = await createHarness("discard", row.experimental);
		const error = await attemptCompaction(h, row.route);

		expect(h.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		expectHookStartedWithSafePreparation(h);
		const event = h.hookCalls[0]!;
		expect(event.branchEntries.findIndex(entry => entry.id === h.proposals[0]!.firstKeptEntryId)).toBeGreaterThan(
			event.branchEntries.findIndex(entry => entry.id === h.heldEntryId),
		);
		expectOriginalRetained(h);
		await expectHeldThenCarried(h);
		if (row.route === "manual" || row.experimental) expect(error).toBeInstanceOf(CompactionCancelledError);
		else expect(error).toBeUndefined();
	});

	it("rejects native replay that absorbs held input despite a compatible display cutoff", async () => {
		const h = await createHarness("absorb");
		const error = await attemptCompaction(h, "manual");

		expect(h.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		expectHookStartedWithSafePreparation(h);
		expect(h.proposals[0]!.firstKeptEntryId).toBe(h.heldEntryId);
		const event = h.hookCalls[0]!;
		expect(
			event.branchEntries.findIndex(entry => entry.id === h.proposals[0]!.providerReplayThroughEntryId),
		).toBeGreaterThan(event.branchEntries.findIndex(entry => entry.id === h.heldEntryId));
		expectOriginalRetained(h);
		await expectHeldThenCarried(h);
		expect(error).toBeInstanceOf(CompactionCancelledError);
	});

	it("rejects a background hook cutoff when its earlier recorded request becomes held during the hook", async () => {
		const provider = new Provider();
		const hookStarted = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		const refusalReached = Promise.withResolvers<void>();
		const refusalRelease = Promise.withResolvers<void>();
		const hookCalls: SessionBeforeCompactEvent[] = [];
		const proposals: CompactionResult[] = [];
		let cutoff = "";
		const test = await createExtensionSession(
			pi => {
				pi.on("session_before_compact", async event => {
					hookCalls.push(event);
					hookStarted.resolve();
					await hookRelease.promise;
					const compaction = {
						summary: SUMMARY,
						firstKeptEntryId: cutoff,
						tokensBefore: event.preparation.tokensBefore,
					};
					proposals.push(compaction);
					return { compaction };
				});
			},
			{
				sessionManager: "persisted",
				settings: { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false },
				agent: { streamFn: provider.stream, convertToLlm },
				config: { sideStreamFn: provider.side },
			},
		);
		await test.session.prompt(`Earlier completed work: ${"earlier detail ".repeat(400)}`, PERSON);
		await test.session.waitForIdle();
		const recorded = Promise.withResolvers<void>();
		const unsubscribe = test.session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.customType === "held-custom-request" &&
				event.message.content === HELD
			) {
				recorded.resolve();
			}
		});
		const removeOrderGuard = test.agent.addBeforeModelCallHook((_signal, context) => {
			const previousReply = context.messages.findLastIndex(message => message.role === "assistant");
			expect(context.messages[previousReply + 1]).toMatchObject({
				role: "custom",
				customType: "held-custom-request",
				content: HELD,
			});
		});
		provider.refuseNext = true;
		provider.refusalGate = { reached: refusalReached, release: refusalRelease.promise };
		const refusing = test.session.promptCustomMessage(
			{ customType: "held-custom-request", content: HELD, display: true, attribution: "user" },
			PERSON,
		);
		let heldEntryId = "";
		let compaction: Promise<unknown> | undefined;
		let error: unknown;
		try {
			await withTimeout(refusalReached.promise, 2_000, "The unaccepted custom request did not reach its provider");
			await withTimeout(recorded.promise, 2_000, "The unaccepted direct custom request was not recorded");
			await withTimeout(
				test.session.settleInFlightMessagePersistence(),
				2_000,
				"The custom entry was not persisted",
			);
			removeOrderGuard();
			const held = test.sessionManager
				.getBranch()
				.filter(entry => entry.type === "custom_message" && entry.content === HELD);
			expect(held).toHaveLength(1);
			heldEntryId = held[0]!.id;
			const beforeRefusalSide = provider.sideRequests.length;
			await test.session.runEphemeralTurn({ promptText: SIDE_PROBE, tools: false, origin: "outside" });
			expect(provider.sideRequests.slice(beforeRefusalSide).some(request => request.includes(HELD))).toBe(true);
			cutoff = test.sessionManager.appendCustomEntry("test:later-compaction-cutoff");
			compaction = test.session.compact(undefined, { ...PERSON, mode: "handoff", suppressContinuation: true }).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			await withTimeout(hookStarted.promise, 2_000, "The background compaction hook did not start");
			expect(hookCalls[0]!.branchEntries.some(entry => entry.id === heldEntryId)).toBe(true);
			expect(hookCalls[0]!.signal.aborted).toBe(false);
			refusalRelease.resolve();
			await refusing;
			await test.session.waitForIdle();
			expect(test.session.getLastAssistantMessage()).toMatchObject({ errorDispatchRefused: true });
			expect(test.sessionManager.getBranch().filter(entry => entry.id === heldEntryId)).toHaveLength(1);
			const afterRefusalSide = provider.sideRequests.length;
			await test.session.runEphemeralTurn({ promptText: SIDE_PROBE, tools: false, origin: "outside" });
			const withheldProbe = provider.sideRequests.slice(afterRefusalSide);
			expect(withheldProbe.some(request => request.includes(SIDE_PROBE))).toBe(true);
			for (const request of withheldProbe) expect(request).not.toContain(HELD);
			expect(hookCalls[0]!.signal.aborted).toBe(false);
			await test.session.sendUserMessage(PENDING);
			await test.session.sendCustomMessage(
				{ customType: "held-next-turn", content: NEXT_TURN, display: false },
				{ deliverAs: "nextTurn", triggerTurn: true },
			);
			hookRelease.resolve();
			error = await compaction;
		} finally {
			refusalRelease.resolve();
			hookRelease.resolve();
			removeOrderGuard();
			unsubscribe();
			await Promise.allSettled([refusing, ...(compaction ? [compaction] : [])]);
		}

		expect(test.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		const h: Harness = { ...test, provider, hookCalls, proposals, heldEntryId };
		expectHookStartedWithSafePreparation(h);
		expectOriginalRetained(h);
		await expectHeldThenCarried(h);
		expect(error).toBeInstanceOf(CompactionCancelledError);
	});

	it.each<Boundary>(["retain", "replay-prefix"])(
		"commits a compatible hook boundary verbatim (%s)",
		async boundary => {
			const h = await createHarness(boundary);
			const result = await h.session.compact(undefined, { ...PERSON, suppressContinuation: true });

			expectHookStartedWithSafePreparation(h);
			expect(result).toMatchObject(h.proposals[0]!);
			const compactions = h.sessionManager.getEntries().filter(entry => entry.type === "compaction");
			expect(compactions).toHaveLength(1);
			expect(compactions[0]).toMatchObject({ ...h.proposals[0]!, fromExtension: true });
			expect(result.firstKeptEntryId).toBe(h.heldEntryId);
			expectOriginalRetained(h);
			await expectHeldThenCarried(h);
		},
	);
});
