import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import { DEFAULT_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core/compaction";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import type { Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { assistantMessage, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const NATIVE_REPLAY_BULK = "NATIVE_REPLAY_BULK_SENTINEL ".repeat(1000);
const BODY_READ_TIMEOUT = "Timed out reading request body. Try again, or use a smaller request size.";
const ARTIFACT_REF = /local:\/\/(\d+)\.log/;
// Each harness points a copy at its local server; a plain-http base URL derives the same model either way.
const MODEL = buildModel({
	api: "openai-responses",
	provider: "openai",
	id: "local-responses-test",
	name: "Local Responses Test",
	baseUrl: "http://127.0.0.1",
	contextWindow: 200_000,
	maxTokens: 8192,
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies ModelSpec<"openai-responses">);

/** Completed Responses turn carrying optional assistant text and an optional `probe` call. */
function turnResponse(responseId: string, { text, callId }: { text?: string; callId?: string }): Response {
	const items: object[] = [];
	if (text !== undefined) {
		items.push({ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
	}
	if (callId !== undefined) {
		items.push({ type: "function_call", status: "completed", call_id: callId, name: "probe", arguments: "{}" });
	}
	const events = [
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		...items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
		{ type: "response.completed", response: { id: responseId, status: "completed", usage: { total_tokens: 2 } } },
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

// "timeout": the exact request-body 408. "error": a 400 the session retries (model-side NaN
// decode fault) but the provider-level stream retry declines as terminal 4xx, so it spends
// exactly one session retry. Requests past the script complete with "Recovered".
type Reply = "timeout" | "error" | Response;
const ERROR_THEN_408: Reply[] = ["error", "timeout"];
const RECOVERED = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Recovered" }] };

function replyResponse(reply: Reply | undefined): Response {
	if (reply === "timeout") {
		return Response.json({ error: { code: "user_request_timeout", message: BODY_READ_TIMEOUT } }, { status: 408 });
	}
	if (reply === "error") {
		return Response.json({ error: { message: "Floating point NaN detected in generation" } }, { status: 400 });
	}
	return reply ?? turnResponse("resp_recovered", { text: "Recovered" });
}

function toolTurn(callId: string, result: string): AgentMessage[] {
	return [
		assistantMessage(MODEL, [{ type: "toolCall", id: callId, name: "read", arguments: { path: "large.log" } }]),
		{
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text", text: result }],
			isError: false,
			timestamp: Date.now(),
		},
	];
}

function defaultMessages(tail = "recent protected tail ".repeat(20_000)): AgentMessage[] {
	const context = `<context>\n${"historical fenced context ".repeat(200)}\n</context>`;
	return [
		{ role: "user", content: context, timestamp: Date.now() },
		{ role: "user", content: "before tool history", timestamp: Date.now() },
		...toolTurn("call_historical", "historical tool result ".repeat(5000)),
		{ role: "user", content: tail, timestamp: Date.now() },
	];
}

interface HarnessOptions {
	settings?: Record<string, unknown>;
	messages?: AgentMessage[];
	replies?: Reply[];
	tools?: AgentTool[];
	storage?: SessionStorage;
}

interface Harness {
	requests: string[];
	sessionManager: SessionManager;
	session: AgentSession;
	prompt: (text?: string) => Promise<void>;
}

/** File storage whose next appended line containing `failNextAppendContaining` throws, as a full disk refuses a write. */
class FailingAppendFileSessionStorage extends FileSessionStorage {
	failNextAppendContaining: string | undefined;

	override openWriter(
		filePath: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(filePath, options);
		const admit = (line: string): void => {
			const marker = this.failNextAppendContaining;
			if (marker === undefined || !line.includes(marker)) return;
			this.failNextAppendContaining = undefined;
			throw new Error("injected append failure");
		};
		return {
			append: line => {
				admit(line);
				return writer.append(line);
			},
			appendSync: line => {
				admit(line);
				if (!writer.appendSync) throw new Error("file writer lost appendSync");
				writer.appendSync(line);
			},
			flush: () => writer.flush(),
			flushSync: () => writer.flushSync?.(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	}
}

/** Per request: whether it carried a shaken-history artifact reference. */
function shaken(harness: Harness): boolean[] {
	return harness.requests.map(request => ARTIFACT_REF.test(request));
}

describe("AgentSession Responses request-body timeout recovery", () => {
	const base = useSessionHarness({ openai: "local-test-key" });
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** A shake-enabled session against a local Responses server answering per `replies` (default: one 408). */
	async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
		const requests: string[] = [];
		const replies = options.replies ?? ["timeout"];
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				requests.push(await request.text());
				return replyResponse(replies[requests.length - 1]);
			},
		});
		base.defer(() => server.stop(true));
		const sessionManager = SessionManager.create(base.dir.path(), base.dir.path(), options.storage);
		const messages = options.messages ?? defaultMessages();
		for (const message of messages) sessionManager.appendMessage(message as never);
		await sessionManager.ensureOnDisk();
		const { session } = base.create({
			model: { ...MODEL, baseUrl: server.url.toString().replace(/\/$/, "") },
			messages,
			tools: options.tools,
			streamFn: streamSimple,
			sessionManager,
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["shake"],
				"retry.maxRetries": 10,
				"retry.baseDelayMs": 1,
				...options.settings,
			},
		});
		const prompt = async (text = "continue") => {
			await session.prompt(text);
			await session.waitForIdle();
		};
		return { requests, sessionManager, session, prompt };
	}

	/** Appends a tool turn plus user tail to the persisted branch and syncs the agent to it. */
	function appendToolTurn(harness: Harness, callId: string, result: string, tail: string): void {
		const appended = [...toolTurn(callId, result), { role: "user", content: tail, timestamp: Date.now() }];
		for (const message of appended) harness.sessionManager.appendMessage(message as never);
		harness.session.agent.replaceMessages(harness.sessionManager.buildSessionContext().messages);
	}

	async function expectHistoryArtifact(harness: Harness, request: string | undefined): Promise<void> {
		const artifactId = ARTIFACT_REF.exec(request ?? "")?.[1];
		expect(artifactId).toBeDefined();
		const artifactPath = await harness.sessionManager.getArtifactPath(artifactId!);
		expect(await Bun.file(artifactPath!).text()).toContain("historical tool result");
	}

	function expectRecovered(harness: Harness): void {
		expect(harness.session.agent.state.messages.at(-1)).toMatchObject(RECOVERED);
	}

	/** The error is persisted but no errored assistant message stays in the active context. */
	function expectTerminalError(harness: Harness): void {
		const isError = (message: AgentMessage) => message.role === "assistant" && message.stopReason === "error";
		const branch = harness.sessionManager.getBranch();
		expect(branch.some(entry => entry.type === "message" && isError(entry.message))).toBe(true);
		expect(harness.session.agent.state.messages.some(isError)).toBe(false);
	}

	it("retries once with a mechanically smaller artifact-backed Responses request", async () => {
		const harness = await createHarness({ settings: { "retry.maxRetries": 1 } });
		await harness.prompt();
		expect(shaken(harness)).toEqual([false, true]);
		expect(Buffer.byteLength(harness.requests[1]!)).toBeLessThan(Buffer.byteLength(harness.requests[0]!));
		await expectHistoryArtifact(harness, harness.requests[1]);
		expect(harness.requests[1]).toContain("historical fenced context");
		expect(harness.requests[1]).not.toContain("historical tool result");
		expectRecovered(harness);
	}, 30_000);

	it("preserves native Responses replay payloads while eliding tool-result text", async () => {
		const messages = defaultMessages();
		const providerPayload = createOpenAIResponsesHistoryPayload("openai", [
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: NATIVE_REPLAY_BULK }] },
		]);
		messages.splice(2, 0, assistantMessage(MODEL, [{ type: "text", text: "native assistant" }], { providerPayload }));
		const harness = await createHarness({ messages, replies: [replyResponse(undefined), "timeout"] });
		const { session } = harness;
		await streamOpenAIResponses(
			session.agent.state.model as Model<"openai-responses">,
			{ messages: messages as Context["messages"] },
			{ apiKey: "local-test-key", providerSessionState: session.providerSessionState, sessionId: session.sessionId },
		).result();
		await harness.prompt();
		expect(harness.requests).toHaveLength(3);
		expect(harness.requests[1]).toContain(NATIVE_REPLAY_BULK);
		expect(harness.requests[2]).toContain(NATIVE_REPLAY_BULK);
		expect(harness.requests[2]).not.toContain("historical tool result");
		await expectHistoryArtifact(harness, harness.requests[2]);
	}, 30_000);

	it("spends a remaining retry on the shaken request after an ordinary retry", async () => {
		const harness = await createHarness({ settings: { "retry.maxRetries": 2 }, replies: ERROR_THEN_408 });
		await harness.prompt();
		expect(shaken(harness)).toEqual([false, false, true]);
		expectRecovered(harness);
	});

	// Partial visible/tool output safety is covered by the dedicated full-replay
	// timeout cases in turn-recovery-replay-unsafe.test.ts; an HTTP request-body 408
	// arrives before a response stream exists, so one provider attempt cannot carry both.
	it.each<[string, HarnessOptions, boolean[]]>([
		["compaction is disabled", { settings: { "compaction.enabled": false } }, [false]],
		["the method order excludes shake", { settings: { "compaction.methodOrder": ["soft"] } }, [false]],
		["retry is disabled", { settings: { "retry.enabled": false } }, [false]],
		["the retry budget is zero", { settings: { "retry.maxRetries": 0 } }, [false]],
		["shake has no eligible regions", { messages: [{ role: "user", content: "small", timestamp: 1 }] }, [false]],
		[
			"an ordinary retry spent the budget",
			{ settings: { "retry.maxRetries": 1 }, replies: ERROR_THEN_408 },
			[false, false],
		],
		["the exact 408 repeats after the one changed retry", { replies: ["timeout", "timeout"] }, [false, true]],
	])("terminates when %s", async (_label, options, expectedShaken) => {
		const harness = await createHarness(options);
		await harness.prompt();
		expect(shaken(harness)).toEqual(expectedShaken);
		expectTerminalError(harness);
	});

	it("does not retry when the actual artifact placeholder misses minimum savings", async () => {
		const harness = await createHarness({ messages: [] });
		const artifactsDir = harness.sessionManager.getArtifactsDir()!;
		const artifactId = "artifact-segment-".repeat(20);
		// Reserve like `ArtifactManager.allocatePath`: an empty file claims the id.
		const reservedPath = path.join(artifactsDir, "reserved-shake.log");
		vi.spyOn(harness.sessionManager, "allocateArtifactPath").mockImplementation(async () => {
			await Bun.write(reservedPath, "");
			return { id: artifactId, path: reservedPath };
		});
		// Grow the tool result until a 16-token legacy placeholder estimate clears
		// minSavings while the real placeholder does not.
		const { tokenizer } = harness.session.agent;
		const { minSavings } = DEFAULT_SHAKE_CONFIG;
		let toolResultText = "";
		let withinBoundary = false;
		for (let index = 0; index < minSavings + 128 && !withinBoundary; index++) {
			toolResultText += ` item-${index}`;
			const tokens = tokenizer.countTokens([toolResultText]);
			const placeholder = `[shaken ~${tokens} tokens — recover: local://${artifactId}.log (region 1)]`;
			withinBoundary = tokens - 16 >= minSavings && tokens - tokenizer.countTokens(placeholder) < minSavings;
		}
		expect(withinBoundary).toBe(true);
		appendToolTurn(harness, "call_near_threshold", toolResultText, "near threshold tail ".repeat(8_000));
		await harness.prompt();
		expect(harness.requests).toHaveLength(1);
		expect(await fs.readdir(artifactsDir).catch(() => [])).toEqual([]);
		expectTerminalError(harness);
	});

	it("allows a later independent prompt to recover its own full-replay timeout", async () => {
		const harness = await createHarness({
			messages: defaultMessages("first protected tail ".repeat(8_000)),
			replies: ["timeout", replyResponse(undefined), "timeout"],
		});
		await harness.prompt();
		const bulk = "independent historical tool result ".repeat(5000);
		appendToolTurn(harness, "call_independent_prompt", bulk, "next protected tail ".repeat(8_000));
		await harness.prompt("next independent prompt");
		expect(shaken(harness)).toEqual([false, true, true, true]);
		expect(harness.requests[2]).toContain("independent historical tool result");
		expect(harness.requests[3]).not.toContain("independent historical tool result");
		expectRecovered(harness);
	});

	it("recovers a second full-replay timeout in the same prompt after an intervening successful turn", async () => {
		const midPromptBulk = "MIDPROMPT_BULK_SENTINEL ".repeat(5_000);
		// Distinct chunks: verbatim repetition would trip the thinking-loop guard
		// and turn this turn into an unrelated retry.
		const progressText = Array.from({ length: 3_000 }, (_, i) => `ASSISTANT_PROGRESS_SENTINEL_${i}`).join(" ");
		let probeCalls = 0;
		const probe = stubTool("probe", async () => {
			probeCalls++;
			return { content: [{ type: "text", text: probeCalls === 1 ? midPromptBulk : "small follow-up result" }] };
		});
		// Two exact full-replay timeouts separated by successful turns. The progress text pushes
		// the fresh tool-result bulk out of shake's protected recent window, so the second
		// recovery has real material.
		const harness = await createHarness({
			tools: [probe],
			replies: [
				"timeout",
				turnResponse("resp_bulk", { callId: "call_bulk" }),
				turnResponse("resp_progress", { callId: "call_small", text: progressText }),
				"timeout",
			],
		});
		await harness.prompt();
		expect(probeCalls).toBe(2);
		expect(shaken(harness)).toEqual([false, true, true, true, true]);
		// First recovery elided the seeded history; the mid-prompt bulk did not exist yet.
		expect(harness.requests[1]).not.toContain("historical tool result");
		expect(harness.requests[3]).toContain("MIDPROMPT_BULK_SENTINEL");
		// Second recovery elided only the new tool-result bulk.
		expect(harness.requests[4]).not.toContain("MIDPROMPT_BULK_SENTINEL");
		expect(harness.requests[4]).toContain("ASSISTANT_PROGRESS_SENTINEL");
		expectRecovered(harness);
	}, 30_000);

	it.each<[string, (harness: Harness) => void]>([
		[
			"the recovery artifact cannot be saved",
			({ sessionManager }) =>
				vi.spyOn(sessionManager, "allocateArtifactPath").mockResolvedValue({ id: "x", path: base.dir.path() }),
		],
		[
			"cancelled while artifact reservation is pending",
			({ sessionManager, session }) =>
				vi.spyOn(sessionManager, "allocateArtifactPath").mockImplementation(async () => {
					const abort = session.abort({ reason: "negative-test-cancel" });
					base.defer(() => abort);
					return {};
				}),
		],
	])("does not rewrite or retry when %s", async (_label, sabotage) => {
		const harness = await createHarness();
		sabotage(harness);
		await harness.prompt();
		expect(harness.requests).toHaveLength(1);
		expect(JSON.stringify(harness.sessionManager.getBranch())).toContain("historical tool result");
		expectTerminalError(harness);
	});

	it("keeps the elision live and lands it in the session file after its record fails to write", async () => {
		const storage = new FailingAppendFileSessionStorage();
		const harness = await createHarness({ storage });
		storage.failNextAppendContaining = "entry_patch";
		const persistenceErrors: string[] = [];
		base.defer(harness.sessionManager.onPersistenceError(error => persistenceErrors.push(error.message)));
		await harness.prompt();
		// The failed write reaches the persistence-error surface; the elision
		// stays applied, so the retried request carries the placeholder.
		expect(persistenceErrors).toEqual(["injected append failure"]);
		expect(harness.requests).toHaveLength(2);
		const artifactId = ARTIFACT_REF.exec(harness.requests[1]!)?.[1];
		expect(artifactId).toBeDefined();
		const recoveryLink = `local://${artifactId}.log`;
		expect(harness.requests[1]).not.toContain("historical tool result");

		// A later successful save lands the elision in the file.
		await harness.sessionManager.flush();
		const reloaded = await SessionManager.open(harness.sessionManager.getSessionFile()!, base.dir.path());
		base.defer(() => reloaded.close());
		const branchMessages = JSON.stringify(
			reloaded.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
		);
		expect(branchMessages).toContain(recoveryLink);
		expect(branchMessages).not.toContain("historical tool result");
	});

	it("keeps the committed rewrite authoritative after abort during the durable write", async () => {
		const harness = await createHarness();
		const recordStarted = Promise.withResolvers<void>();
		const releaseRecord = Promise.withResolvers<void>();
		// A failure before the release below must not leave the write blocked through teardown.
		base.defer(() => releaseRecord.resolve());
		const originalPatch = harness.sessionManager.patchEntries.bind(harness.sessionManager);
		vi.spyOn(harness.sessionManager, "patchEntries")
			.mockImplementationOnce(async patches => {
				recordStarted.resolve();
				await releaseRecord.promise;
				await originalPatch(patches);
			})
			.mockImplementation(originalPatch);
		const firstPrompt = harness.prompt();
		// Below the test's timeout, so a write that never starts fails here and names itself.
		await withTimeout(recordStarted.promise, 10_000, "the elision's record write never started");
		const abort = harness.session.abort({ reason: "negative-test-abort-during-rewrite" });
		releaseRecord.resolve();
		await abort;
		await firstPrompt;

		const active = JSON.stringify(harness.session.agent.state.messages);
		expect(active).toMatch(ARTIFACT_REF);
		expect(active).not.toContain("historical tool result");
		expect(active).toContain("historical fenced context");
		const reloaded = await SessionManager.open(harness.sessionManager.getSessionFile()!, base.dir.path());
		base.defer(() => reloaded.close());
		expect(JSON.stringify(reloaded.getBranch())).toMatch(ARTIFACT_REF);

		await harness.prompt("next");
		expect(shaken(harness)).toEqual([false, true]);
		expect(harness.requests[1]).toContain("historical fenced context");
		expect(harness.requests[1]).not.toContain("historical tool result");
		expectRecovered(harness);
	}, 30_000);
});
