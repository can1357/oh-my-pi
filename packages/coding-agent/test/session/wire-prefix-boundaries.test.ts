import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	buildCompactionV2Request,
	type CompactionPreparation,
	compact,
	remoteCompactionPolicyModel,
	requestCompactionV2Streaming,
} from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import { extractOpenAIWireCacheRoot, freezeOpenAIWirePrefix } from "@oh-my-pi/pi-ai/providers/openai-wire-prefix";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { cfgTextVerbosity } from "@oh-my-pi/pi-coding-agent/session/settings";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "../helpers/agent-session-9";

interface RecordedFrame {
	transport: "websocket" | "sse";
	socketIndex?: number;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

interface MockResponsesServer {
	url: string;
	frames: RecordedFrame[];
	setNextHttpStatus(status: number | undefined, body?: Record<string, unknown>): void;
	setDropNextCompactionWs(drop: boolean): void;
	stop(): Promise<void>;
}

function startMockResponsesServer(terminalEvent: "response.completed" | "response.done"): MockResponsesServer {
	const frames: RecordedFrame[] = [];
	let socketCount = 0;
	let nextHttpFailure: { status: number; body?: Record<string, unknown> } | undefined;
	let dropNextCompactionWs = false;

	const server = Bun.serve<{ index: number }>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, srv) {
			if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
				const index = socketCount++;
				return srv.upgrade(request, { data: { index } }) ? undefined : new Response("no upgrade", { status: 400 });
			}
			const body = (await request.json()) as Record<string, unknown>;
			frames.push({
				transport: "sse",
				headers: Object.fromEntries(request.headers.entries()),
				body,
			});
			if (nextHttpFailure) {
				const fail = nextHttpFailure;
				nextHttpFailure = undefined;
				return new Response(JSON.stringify(fail.body ?? { error: { message: "rejected" } }), {
					status: fail.status,
					headers: { "content-type": "application/json" },
				});
			}
			const isCompaction =
				Array.isArray(body.input) && body.input.some(item => isRecord(item) && item.type === "compaction_trigger");
			const item = isCompaction
				? { type: "compaction", encrypted_content: `enc-sse-${frames.length}` }
				: {
						type: "message",
						id: `msg_sse_${frames.length}`,
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "ok", annotations: [] }],
					};
			const sse =
				`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n` +
				`event: ${terminalEvent}\ndata: ${JSON.stringify({ type: terminalEvent, response: { id: `resp_sse_${frames.length}`, status: "completed", output: [item] } })}\n\n`;
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		},
		websocket: {
			message(socket, message) {
				const body = JSON.parse(String(message)) as Record<string, unknown>;
				frames.push({
					transport: "websocket",
					socketIndex: socket.data.index,
					headers: {},
					body,
				});
				const isCompaction =
					Array.isArray(body.input) &&
					body.input.some(item => isRecord(item) && item.type === "compaction_trigger");
				if (isCompaction && dropNextCompactionWs) {
					dropNextCompactionWs = false;
					socket.close(1006, "mid-stream drop");
					return;
				}
				const item = isCompaction
					? { type: "compaction", encrypted_content: `enc-ws-${frames.length}` }
					: {
							type: "message",
							id: `msg_ws_${frames.length}`,
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "ok", annotations: [] }],
						};
				socket.send(JSON.stringify({ type: "response.output_item.done", output_index: 0, item }));
				socket.send(
					JSON.stringify({
						type: terminalEvent,
						response: { id: `resp_ws_${frames.length}`, status: "completed", output: [item] },
					}),
				);
			},
		},
	});

	return {
		url: server.url.origin,
		frames,
		setNextHttpStatus(status, body) {
			nextHttpFailure = status === undefined ? undefined : { status, body };
		},
		setDropNextCompactionWs(drop) {
			dropNextCompactionWs = drop;
		},
		async stop() {
			await server.stop(true);
		},
	};
}

function makePrep(messages: ai.Message[]): CompactionPreparation {
	return {
		messagesToSummarize: messages,
		turnPrefixMessages: [],
		recentMessages: [],
		isSplitTurn: false,
		tokensBefore: 1000,
		firstKeptEntryId: "1",
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
	};
}

/** Deterministic xorshift32 PRNG for reproducible state-machine sequences. */
function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
	};
}

describe("wire-prefix and cursor boundaries", () => {
	const harness = useSessionHarness({ openai: "test-key", "custom-proxy": "test-key", "openai-codex": "test-key" });

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("keeps chat and remote compaction on the same cache key when another writer forces a sibling file", async () => {
		const server = startMockResponsesServer("response.completed");
		harness.defer(() => server.stop());
		const model = buildModel({
			id: "gpt-6-luna",
			name: "gpt-6-luna",
			api: "openai-responses",
			provider: "custom-proxy",
			baseUrl: `${server.url}/v1`,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
			preferWebsockets: false,
			remoteCompaction: { enabled: true, v2StreamingEnabled: true },
		});
		const dir = harness.dir.path();
		const seed = SessionManager.create(dir, dir);
		await seed.ensureOnDisk();
		const original = seed.getSessionId();
		const originalFile = seed.getSessionFile()!;
		await seed.close();
		const storage = new FileSessionStorage();
		const claim = storage.claimSession.bind(storage);
		vi.spyOn(storage, "claimSession").mockImplementation((id, file, options) =>
			id === original ? null : claim(id, file, options),
		);
		const manager = await SessionManager.open(originalFile, dir, storage, { suppressBreadcrumb: true });
		const { session } = harness.create({
			model,
			sessionManager: manager,
			streamFn: ai.streamSimple,
			settings: { "compaction.methodOrder": ["remote"], "compaction.keepRecentTokens": 1 },
		});
		// Let the turn itself make the first write, after the agent loop has started.
		await session.prompt("Before compaction");
		const sibling = manager.getSessionId();
		expect(sibling).not.toBe(original);
		await session.compact();
		await session.prompt("After compaction");
		expect(server.frames[1]?.body.input).toContainEqual(expect.objectContaining({ type: "compaction_trigger" }));
		expect(server.frames.map(frame => [frame.body.prompt_cache_key, frame.headers["x-session-id"]])).toEqual([
			[original, sibling],
			[original, sibling],
			[original, sibling],
		]);
	});

	test("real AgentSession -> wire-frame parity matrix across proxy Responses, official-breakpoint Responses, and Codex", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const driftWarnings = () =>
			warnSpy.mock.calls.filter(call => call[0] === "Unsanctioned wire prefix root mutation within active epoch");

		const fullTools = [
			{ name: "read", description: "read", parameters: { type: "object", properties: {} } as never },
			{ name: "bash", description: "bash", parameters: { type: "object", properties: {} } as never },
		];
		const messages: ai.Message[] = [{ role: "user", content: "hello boundary", timestamp: 1 }];

		const variants = [
			{
				label: "proxy-responses",
				terminalEvent: "response.completed" as const,
				makeModel: (origin: string) =>
					buildModel({
						id: "gpt-6-luna",
						name: "gpt-6-luna",
						api: "openai-responses",
						provider: "openai",
						baseUrl: `${origin}/v1`,
						reasoning: true,
						input: ["text", "image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 400000,
						maxTokens: 128000,
						preferWebsockets: true,
						remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
					}),
				expectPromptCacheKey: true,
			},
			{
				label: "official-breakpoint-responses",
				terminalEvent: "response.completed" as const,
				makeModel: (origin: string) => {
					const base = buildModel({
						id: "gpt-6-luna",
						name: "gpt-6-luna",
						api: "openai-responses",
						provider: "openai",
						baseUrl: `${origin}/v1`,
						reasoning: true,
						input: ["text", "image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 400000,
						maxTokens: 128000,
						preferWebsockets: true,
						remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
					});
					// Exercise the official GPT-6 breakpoint compat contract against our local WS/HTTP server.
					return {
						...base,
						compat: { ...base.compat, officialEndpoint: true, supportsPromptCacheBreakpoints: true },
					};
				},
				expectPromptCacheKey: false,
			},
			{
				label: "codex",
				terminalEvent: "response.done" as const,
				makeModel: (origin: string) =>
					buildModel({
						id: "gpt-6-luna",
						name: "gpt-6-luna",
						api: "openai-codex-responses",
						provider: "openai-codex",
						baseUrl: `${origin}/backend-api`,
						reasoning: true,
						input: ["text", "image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 400000,
						maxTokens: 128000,
						preferWebsockets: true,
						remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
					}),
				expectPromptCacheKey: true,
			},
		];

		for (const variant of variants) {
			warnSpy.mockClear();
			const server = startMockResponsesServer(variant.terminalEvent);
			const model = variant.makeModel(server.url);
			const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
			cfgTextVerbosity.set(settings, "low");

			const { session } = harness.create({
				model,
				systemPrompt: ["live prompt"],
				settings,
			});

			try {
				// 1. Main Turn 1 through prepareConversationRequest: explicit cursorRole="main", pins verbosity="low".
				const turn1 = session.prepareConversationRequest(
					model,
					{ systemPrompt: ["live prompt"], messages, tools: fullTools },
					{
						apiKey: "test-key",
						sessionId: session.sessionId,
						providerSessionState: session.providerSessionState,
						preferWebsockets: true,
					},
				);
				expect(turn1.options.cursorRole).toBe("main");
				const reply1 = await ai.streamSimple(model, turn1.context, turn1.options).result();
				expect(reply1.stopReason).toBe("stop");
				const mainFrame = server.frames[0]!;
				expect(mainFrame.transport).toBe("websocket");
				const mainSocketIndex = mainFrame.socketIndex;
				expect(mainFrame.body.prompt_cache_key).toBe(variant.expectPromptCacheKey ? session.sessionId : undefined);

				// 2. Flip textVerbosity mid-epoch (must stay pinned at "low").
				cfgTextVerbosity.set(session.settings, "high");

				// 3. Same-session WS fork (cache warming / local summary): explicit cursorRole="fork" stays isolated.
				const warmPrep = session.prepareConversationRequest(
					model,
					{ systemPrompt: ["live prompt"], messages, tools: fullTools },
					{
						apiKey: "test-key",
						sessionId: session.sessionId,
						providerSessionState: session.providerSessionState,
						preferWebsockets: true,
						cursorRole: "fork",
					},
				);
				expect(warmPrep.options.cursorRole).toBe("fork");
				const warmReply = await ai.streamSimple(model, warmPrep.context, warmPrep.options).result();
				expect(warmReply.stopReason).toBe("stop");
				const warmFrame = server.frames.at(-1)!;
				expect(warmFrame.transport).toBe("websocket");
				expect(warmFrame.socketIndex).not.toBe(mainSocketIndex);

				// 4. Side turn with >64-char sessionId through sideRequestOptions -> prepareConversationRequest,
				// followed by releaseSideSession (must normalize and clean up without touching main socket).
				const longSideSessionId = `${session.sessionId}:side:conversation:${"x".repeat(80)}`;
				const sideReq = session.prepareConversationRequest(
					model,
					{ systemPrompt: ["live prompt"], messages, tools: fullTools },
					session.sideRequestOptions(model, longSideSessionId, {
						apiKey: "test-key",
						preferWebsockets: true,
					}),
				);
				expect(sideReq.options.cursorRole).toBe("fork");
				const sideReply = await ai.streamSimple(model, sideReq.context, sideReq.options).result();
				expect(sideReply.stopReason).toBe("stop");
				const sideFrame = server.frames.at(-1)!;
				expect(sideFrame.socketIndex).not.toBe(mainSocketIndex);
				session.releaseSideSession(longSideSessionId);

				// 5. Forced-tool main turn via onPayload (must not clobber full-roster liveRoot / livePrefixes).
				const forcedTurn = session.prepareConversationRequest(
					model,
					{ systemPrompt: ["live prompt"], messages, tools: [fullTools[1]!] },
					{
						apiKey: "test-key",
						sessionId: session.sessionId,
						providerSessionState: session.providerSessionState,
						preferWebsockets: true,
						onPayload: payload => ({
							...(payload as Record<string, unknown>),
							tool_choice: { type: "function", name: "bash" },
						}),
					},
				);
				const forcedReply = await ai.streamSimple(model, forcedTurn.context, forcedTurn.options).result();
				expect(forcedReply.stopReason).toBe("stop");
				// Main socket 0 was still reused after the same-session fork and side turn!
				expect(server.frames.at(-1)!.socketIndex).toBe(mainSocketIndex);

				expect(driftWarnings()).toHaveLength(0);

				// 6. Failed SSE main turn (HTTP 400) must not flip activeTransport from websocket to sse.
				// Use raw streamSimple with cursorRole="main" and a distinct systemPrompt so we also prove
				// a failed turn never overwrites liveRoot (without tripping PrefixEpochGuard on a synthetic prompt).
				server.setNextHttpStatus(400);
				const failedReply = await ai
					.streamSimple(
						model,
						{ systemPrompt: ["rejected sse prompt"], messages, tools: fullTools },
						{
							apiKey: "test-key",
							sessionId: session.sessionId,
							providerSessionState: session.providerSessionState,
							preferWebsockets: false,
							cursorRole: "main",
						},
					)
					.result();
				expect(failedReply.stopReason).toBe("error");

				// 7. V2 compaction using the EXACT option tuple SessionMaintenance.#sessionSummaryOptions passes
				// (notably: explicit undefined for promptCacheKey and remotePromptCacheKey on normal sessions!).
				await compact(makePrep(messages), model, "test-key", undefined, undefined, {
					sessionId: session.sessionId,
					promptCacheKey: session.getPromptCacheKeyForModel(model),
					remotePromptCacheKey: session.getPromptCacheKeyForModel(remoteCompactionPolicyModel(model)),
					providerSessionState: session.providerSessionState,
					preferWebsockets: true,
					isolateCompactionTransport: true,
					textVerbosity: session.conversationTextVerbosity(model),
					remoteSystemPrompt: ["mismatched cold prompt"],
					tools: fullTools,
				});

				const v2Frame = server.frames.at(-1)!;
				// Full cache-root equality (every key — prompt_cache_key, instructions, tools, text, reasoning, include).
				expect(extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(v2Frame.body).root)).toEqual(
					extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(mainFrame.body).root),
				);
				// Still ran over WebSocket on an isolated socket (never flipped to SSE by failed SSE turn).
				expect(v2Frame.transport).toBe("websocket");
				expect(v2Frame.socketIndex).not.toBe(mainSocketIndex);
				expect(driftWarnings()).toHaveLength(0);
			} finally {
				for (const state of session.providerSessionState.values()) state.close?.();
				await server.stop();
			}
		}
	});

	test("AgentSession #16988 boundary: shared family key on live turn never leaks when remotePromptCacheKey is undefined", async () => {
		const server = startMockResponsesServer("response.completed");
		const model = buildModel({
			id: "gpt-6-luna",
			name: "gpt-6-luna",
			api: "openai-responses",
			provider: "openai",
			baseUrl: `${server.url}/v1`,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
			preferWebsockets: true,
			remoteCompaction: { enabled: true, api: "openai-responses", v2StreamingEnabled: true },
		});
		const messages: ai.Message[] = [{ role: "user", content: "subagent hello", timestamp: 1 }];
		const { session } = harness.create({
			model,
			systemPrompt: ["subagent prompt"],
			settings: { "compaction.enabled": false, "todo.enabled": false },
		});
		try {
			const turn = session.prepareConversationRequest(
				model,
				{ systemPrompt: ["subagent prompt"], messages },
				{
					apiKey: "test-key",
					sessionId: session.sessionId,
					promptCacheKey: "parent:task",
					providerSessionState: session.providerSessionState,
					preferWebsockets: true,
				},
			);
			const reply = await ai.streamSimple(model, turn.context, turn.options).result();
			expect(reply.stopReason).toBe("stop");

			await compact(makePrep(messages), model, "test-key", undefined, undefined, {
				sessionId: session.sessionId,
				promptCacheKey: "parent:task",
				remotePromptCacheKey: undefined,
				providerSessionState: session.providerSessionState,
				preferWebsockets: true,
				isolateCompactionTransport: true,
				remoteSystemPrompt: ["mismatched prompt"],
			});

			const mainRoot = extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(server.frames[0]!.body).root);
			const v2Root = extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(server.frames[1]!.body).root);
			expect(mainRoot.prompt_cache_key).toBe("parent:task");
			expect(v2Root.prompt_cache_key).toBe(session.sessionId);
			// Every other cache-root key must still match the live turn verbatim.
			const { prompt_cache_key: _m, ...mainRest } = mainRoot;
			const { prompt_cache_key: _v, ...v2Rest } = v2Root;
			expect(v2Rest).toEqual(mainRest);
		} finally {
			for (const state of session.providerSessionState.values()) state.close?.();
			await server.stop();
		}
	});

	test("AgentSession startCacheWarming re-wraps PrefixEpochGuard with role=fork", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const driftWarnings = () =>
			warnSpy.mock.calls.filter(call => call[0] === "Unsanctioned wire prefix root mutation within active epoch");

		const model = buildModel({
			id: "gpt-6-luna",
			name: "gpt-6-luna",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://proxy.example/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
			contextWindow: 400000,
			maxTokens: 128000,
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		const warmer = new CacheWarmer({
			getMode: () => "idle",
			getPromptTokens: () => 100_000,
			stream: () => {
				const s = ai.createAssistantMessageEventStream();
				s.end();
				return s;
			},
		});
		const startSpy = vi.spyOn(warmer, "start");
		const { session } = harness.create({ model, systemPrompt: ["real main prompt"], settings, cacheWarmer: warmer });

		try {
			const mainReq = session.prepareConversationRequest(
				model,
				{ systemPrompt: ["real main prompt"], messages: [] },
				{ sessionId: session.sessionId, cacheRetention: "short" },
			);
			expect(mainReq.options.cursorRole).toBe("main");
			// Commit the main epoch baseline first.
			await mainReq.options.onPayload?.(
				{ model: model.id, instructions: "real main prompt", prompt_cache_key: session.sessionId, input: [] },
				model,
			);
			expect(driftWarnings()).toHaveLength(0);

			// Arm the warmer with mainReq.options (whose onPayload had role="main" closed over).
			session.startCacheWarming(model, mainReq.context, mainReq.options);
			expect(startSpy).toHaveBeenCalledTimes(1);
			const warmOptions = startSpy.mock.calls[0]![0].options;
			expect(warmOptions.cursorRole).toBe("fork");

			// Invoking the warming options' onPayload with a drifted prompt must report role="fork"
			// (NOT "main") and must NOT overwrite the main epoch baseline.
			await warmOptions.onPayload?.(
				{ model: model.id, instructions: "drifted warm prompt", prompt_cache_key: session.sessionId, input: [] },
				model,
			);
			expect(driftWarnings()).toHaveLength(1);
			expect(driftWarnings()[0]?.[1]).toMatchObject({ role: "fork", changedKeys: ["instructions"] });

			// Next real main turn with "real main prompt" still matches the untouched main baseline cleanly.
			await mainReq.options.onPayload?.(
				{ model: model.id, instructions: "real main prompt", prompt_cache_key: session.sessionId, input: [] },
				model,
			);
			expect(driftWarnings()).toHaveLength(1);
		} finally {
			warmer.cancel();
		}
	});

	test("seeded randomized state machine over Responses and Codex transport/lineage invariants", async () => {
		const messages: ai.Message[] = [{ role: "user", content: "state machine", timestamp: 1 }];
		const fullTools = [
			{ name: "read", description: "read", parameters: { type: "object", properties: {} } as never },
			{ name: "bash", description: "bash", parameters: { type: "object", properties: {} } as never },
		];

		for (const api of ["openai-responses", "openai-codex-responses"] as const) {
			const server = startMockResponsesServer(
				api === "openai-codex-responses" ? "response.done" : "response.completed",
			);
			const providerSessionState = new Map<string, ai.ProviderSessionState>();
			const sessionId = `fsm-${api}`;
			const model = buildModel({
				id: "gpt-6-luna",
				name: "gpt-6-luna",
				api,
				provider: api === "openai-codex-responses" ? "openai-codex" : "openai",
				baseUrl: api === "openai-codex-responses" ? `${server.url}/backend-api` : `${server.url}/v1`,
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400000,
				maxTokens: 128000,
				preferWebsockets: true,
				remoteCompaction: { enabled: true, api, v2StreamingEnabled: true },
			});
			const rand = mulberry32(api === "openai-responses" ? 0xdecafbad : 0xfeedface);

			// Reference oracle for the invariants under test.
			let expectedRoot: Record<string, unknown> | undefined;
			let expectedTransport: "websocket" | "sse" | undefined;
			let activeMainSocket: number | undefined;
			let promptRev = 0;

			try {
				// Seed with one accepted WS main turn so the lineage is initialized.
				const seedReply = await ai
					.streamSimple(
						model,
						{ systemPrompt: ["prompt-0"], messages, tools: fullTools },
						{ apiKey: "test-key", sessionId, providerSessionState, preferWebsockets: true, cursorRole: "main" },
					)
					.result();
				expect(seedReply.stopReason).toBe("stop");
				const seedFrame = server.frames.at(-1)!;
				expectedRoot = extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(seedFrame.body).root);
				expectedTransport = seedFrame.transport;
				activeMainSocket = seedFrame.socketIndex;

				for (let step = 0; step < 30; step++) {
					const roll = rand();
					const framesBefore = server.frames.length;

					if (roll < 0.22) {
						// Accepted main turn (WS or SSE).
						const useWs = rand() < 0.65;
						promptRev++;
						const reply = await ai
							.streamSimple(
								model,
								{ systemPrompt: [`prompt-${promptRev}`], messages, tools: fullTools },
								{
									apiKey: "test-key",
									sessionId,
									providerSessionState,
									preferWebsockets: useWs,
									cursorRole: "main",
								},
							)
							.result();
						expect(reply.stopReason).toBe("stop");
						const frame = server.frames.at(-1)!;
						expectedRoot = extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(frame.body).root);
						expectedTransport = frame.transport;
						if (frame.transport === "websocket") {
							if (activeMainSocket !== undefined) expect(frame.socketIndex).toBe(activeMainSocket);
							activeMainSocket = frame.socketIndex;
						} else if (api === "openai-codex-responses") {
							// Codex intentionally releases its idle pooled WS when an explicit SSE turn runs.
							activeMainSocket = undefined;
						}
					} else if (roll < 0.38) {
						// Failed SSE main turn (HTTP 400): must NEVER mutate expectedRoot or expectedTransport.
						server.setNextHttpStatus(400);
						const reply = await ai
							.streamSimple(
								model,
								{ systemPrompt: [`failed-${step}`], messages, tools: fullTools },
								{
									apiKey: "test-key",
									sessionId,
									providerSessionState,
									preferWebsockets: false,
									cursorRole: "main",
								},
							)
							.result();
						expect(reply.stopReason).toBe("error");
						if (api === "openai-codex-responses") {
							// Explicit preferWebsockets=false releases Codex's idle pooled WS before dialing SSE.
							activeMainSocket = undefined;
						}
					} else if (roll < 0.52) {
						// Forced-tool main turn via onPayload: must NEVER clobber expectedRoot.
						const reply = await ai
							.streamSimple(
								model,
								{ systemPrompt: [`forced-${step}`], messages, tools: [fullTools[1]!] },
								{
									apiKey: "test-key",
									sessionId,
									providerSessionState,
									preferWebsockets: expectedTransport === "websocket",
									cursorRole: "main",
									onPayload: payload => ({
										...(payload as Record<string, unknown>),
										tool_choice: { type: "function", name: "bash" },
									}),
								},
							)
							.result();
						expect(reply.stopReason).toBe("stop");
					} else if (roll < 0.68) {
						// Same-session WS/SSE fork (cache warming / local summary): must NEVER hijack activeMainSocket.
						const useWs = rand() < 0.7;
						const reply = await ai
							.streamSimple(
								model,
								{ systemPrompt: [`fork-${step}`], messages, tools: fullTools },
								{
									apiKey: "test-key",
									sessionId,
									providerSessionState,
									preferWebsockets: useWs,
									cursorRole: "fork",
								},
							)
							.result();
						expect(reply.stopReason).toBe("stop");
						const frame = server.frames.at(-1)!;
						if (frame.transport === "websocket" && activeMainSocket !== undefined) {
							expect(frame.socketIndex).not.toBe(activeMainSocket);
						}
					} else if (roll < 0.8) {
						// Side session with >64-char id + release: must stay isolated and never disturb main.
						const longSideId = `${sessionId}:side:${step}:${"z".repeat(70)}`;
						const reply = await ai
							.streamSimple(
								model,
								{ systemPrompt: [`side-${step}`], messages, tools: fullTools },
								{
									apiKey: "test-key",
									sessionId: longSideId,
									parentSessionId: sessionId,
									promptCacheKey: sessionId,
									providerSessionState,
									preferWebsockets: true,
									cursorRole: "fork",
								},
							)
							.result();
						expect(reply.stopReason).toBe("stop");
						const frame = server.frames.at(-1)!;
						if (activeMainSocket !== undefined) expect(frame.socketIndex).not.toBe(activeMainSocket);
						for (const state of providerSessionState.values()) state.releaseSession?.(longSideId);
					} else {
						// V2 compaction: MUST match expectedRoot exactly (including prompt_cache_key) and respect transport.
						await compact(makePrep(messages), model, "test-key", undefined, undefined, {
							sessionId,
							promptCacheKey: undefined,
							remotePromptCacheKey: undefined,
							providerSessionState,
							preferWebsockets: true,
							isolateCompactionTransport: true,
							remoteSystemPrompt: [`cold-mismatch-${step}`],
							tools: fullTools,
						});
						expect(server.frames.length).toBeGreaterThan(framesBefore);
						const v2Frame = server.frames.at(-1)!;
						const v2Root = extractOpenAIWireCacheRoot(freezeOpenAIWirePrefix(v2Frame.body).root);
						expect(v2Root).toEqual(expectedRoot);
						if (api === "openai-responses") {
							expect(v2Frame.transport).toBe(expectedTransport);
						}
						if (v2Frame.transport === "websocket" && activeMainSocket !== undefined) {
							expect(v2Frame.socketIndex).not.toBe(activeMainSocket);
						}
					}
				}

				// Post-send WS drop with computer_screenshot (object output) must NOT replay over HTTP on Responses.
				if (api === "openai-responses") {
					server.setDropNextCompactionWs(true);
					const screenshotReq = buildCompactionV2Request(
						model,
						{
							model: model.id,
							instructions: "sys",
							input: [
								{
									type: "computer_call_output",
									call_id: "comp_1",
									output: { type: "computer_screenshot", image_url: "data:image/png;base64,AA==" },
								},
							],
						},
						{ sessionId: `${sessionId}-screenshot` },
					);
					const sseCountBefore = server.frames.filter(f => f.transport === "sse").length;
					await expect(
						requestCompactionV2Streaming(model, "test-key", screenshotReq, undefined, {
							preferWebsockets: true,
							providerSessionState: new Map(),
						}),
					).rejects.toThrow(/websocket closed/i);
					expect(server.frames.filter(f => f.transport === "sse")).toHaveLength(sseCountBefore);
				}
			} finally {
				for (const state of providerSessionState.values()) state.close?.();
				await server.stop();
			}
		}
	});
});
