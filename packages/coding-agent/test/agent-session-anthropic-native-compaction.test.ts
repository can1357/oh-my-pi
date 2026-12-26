import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, userMessage } from "./helpers/agent-session-8";
import { asGlobalFetch } from "./helpers/fetch-mock";

interface MessagesRequest {
	system?: unknown;
	tools?: unknown[];
	messages: unknown[];
}

type Event = Record<string, unknown>;

/** A Messages API SSE stream; each block is `[content_block, ...deltas]`. */
function sse(id: string, blocks: Event[][], delta: Event): Response {
	const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const message = { id, type: "message", role: "assistant", content: [], model: "claude-opus-5-5", usage };
	const events: Event[] = [
		{ type: "message_start", message: { ...message, stop_reason: null, stop_sequence: null } },
		...blocks.flatMap(([block, ...deltas], index) => [
			{ type: "content_block_start", index, content_block: block },
			...deltas.map(inner => ({ type: "content_block_delta", index, delta: inner })),
			{ type: "content_block_stop", index },
		]),
		{ type: "message_delta", delta: { stop_sequence: null, ...delta }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const thinking = (text: string, signature?: string): Event[] => [
	{ type: "thinking", thinking: "", signature: "" },
	{ type: "thinking_delta", thinking: text },
	...(signature ? [{ type: "signature_delta", signature }] : []),
];

/** One signed-thinking answer; `readPath` ends it with a `read` call. */
function answer(turn: number, readPath?: string): Response {
	const blocks = [
		thinking(`plan ${turn}`, `sig-${turn}`),
		[
			{ type: "text", text: "" },
			{ type: "text_delta", text: `answer ${turn}` },
		],
	];
	if (readPath) {
		const input = { type: "input_json_delta", partial_json: JSON.stringify({ path: readPath }) };
		blocks.push([{ type: "tool_use", id: `toolu_${turn}`, name: "read", input: {} }, input]);
	}
	return sse(`msg_${turn}`, blocks, { stop_reason: readPath ? "tool_use" : "end_turn" });
}

const compactionAnswer = () =>
	sse("msg_compact", [[{ type: "compaction", content: "summary", signature: "sig-compact" }]], {
		stop_reason: "compaction",
	});

const captured = () =>
	new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }), {
		status: 400,
		headers: { "content-type": "application/json" },
	});

/** Cache breakpoints follow the end of each request, so they are left out of the comparison. */
function withoutCacheControl(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value), (key, inner) => (key === "cache_control" ? undefined : inner));
}

/** The compaction request replays exactly the first messages the live request sent. */
function expectPrefix(compaction: MessagesRequest, live: MessagesRequest): void {
	expect(compaction.messages.length).toBeGreaterThan(0);
	expect(withoutCacheControl(compaction.messages)).toEqual(
		withoutCacheControl(live.messages.slice(0, compaction.messages.length)),
	);
}

const ENV = {
	// A provider proxy moves first-party requests off the Cowork transport onto `globalThis.fetch`.
	PI_PROXY_ANTHROPIC: "http://proxy.example.test:8080",
	// A message-thread turn sends only its new messages; these compare full replays.
	PI_ANTHROPIC_MESSAGE_THREADS: "0",
};

interface Ctx {
	session: AgentSession;
	tempDir: TempDir;
	/** A reminder change is what a date rollover or a cwd move produces; the cwd is the deterministic one. */
	moveCwd(): void;
}

describe("AgentSession Anthropic native compaction", () => {
	const previous = Object.fromEntries(Object.keys(ENV).map(key => [key, Bun.env[key]]));

	beforeEach(() => {
		Object.assign(Bun.env, ENV);
		__resetProxyCache();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		__resetProxyCache();
	});

	/** Runs `drive` on a real session whose Messages API requests are recorded and answered by `respond`. */
	async function record(
		respond: (request: number, ctx: Ctx) => Response,
		drive: (ctx: Ctx) => Promise<void>,
		options: { extensions?: ExtensionFactory[]; keepRecentTokens?: number; saved?: boolean } = {},
	): Promise<MessagesRequest[]> {
		using tempDir = TempDir.createSync("pi-anthropic-native-compaction-");
		const model = getBundledModel("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected bundled claude-opus-5-5");
		const requests: MessagesRequest[] = [];
		const ctx = { tempDir } as Ctx;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (!String(input).startsWith("https://api.anthropic.com/v1/messages")) {
					throw new Error(`Unexpected request to ${String(input)}`);
				}
				requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return respond(requests.length, ctx);
			}),
		);
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		const sessionManager = options.saved
			? SessionManager.create(tempDir.path(), tempDir.path())
			: SessionManager.inMemory(tempDir.path());
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			// Intent tracing is off by default outside the interactive TUI; the prefix check needs its field.
			settings: Settings.isolated({
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": options.keepRecentTokens ?? 1,
				"tools.intentTracing": true,
			}),
			model,
			disableExtensionDiscovery: true,
			extensions: options.extensions,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		ctx.session = session;
		ctx.moveCwd = () => vi.spyOn(sessionManager, "getCwd").mockReturnValue(tempDir.join("moved"));
		try {
			await drive(ctx);
		} finally {
			await session.dispose();
			authStorage.close();
		}
		return requests;
	}

	async function prompt(session: AgentSession, count: number): Promise<void> {
		for (let i = 1; i <= count; i++) await session.prompt(`question ${i}`);
	}

	it("sends the summarized prefix with the live turn's system prompt, tools and message bytes", async () => {
		// Two live turns answer; the native compaction request and its soft fallback are only captured.
		const [, live, compaction] = await record(
			request => (request <= 2 ? answer(request) : captured()),
			async ({ session }) => {
				await prompt(session, 2);
				await expect(session.compact()).rejects.toThrow("captured");
			},
		);
		// The live turn carries the injected intent field and the first-turn date/cwd reminder; so must compaction.
		expect(JSON.stringify(live.tools)).toContain('"i"');
		expect(JSON.stringify(live.messages[0])).toContain("<system-reminder>");
		expect(compaction.system).toEqual(live.system);
		expect(compaction.tools).toEqual(live.tools);
		expectPrefix(compaction, live);
	});

	it("keeps every summarized message when a reminder change mid tool loop inserted a control turn", async () => {
		const [, , , live, compaction] = await record(
			(request, { tempDir, moveCwd }) => {
				if (request !== 2) return request <= 4 ? answer(request) : captured();
				// The reminder changes while the tool runs: its continuation has no new user turn.
				moveCwd();
				return answer(request, tempDir.join("notes.txt"));
			},
			async ({ session, tempDir }) => {
				await Bun.write(tempDir.join("notes.txt"), "notes\n");
				await prompt(session, 3);
				await expect(session.compact()).rejects.toThrow("captured");
			},
		);
		// The cut keeps only the last answer: the request is exactly the third turn's, the inserted control included.
		expect(JSON.stringify(compaction.messages)).not.toContain("answer 4");
		expect(withoutCacheControl(compaction.messages)).toEqual(withoutCacheControl(live.messages));
	});

	it("replays a later compaction's prefix as sent, without disturbing the live reminder state", async () => {
		// The second compaction (native request, then its soft fallback) is only captured.
		let capturing = false;
		const requests = await record(
			request => (request === 3 ? compactionAnswer() : capturing ? captured() : answer(request)),
			async ({ session, moveCwd }) => {
				await prompt(session, 2);
				await session.compact();
				await session.prompt("third question");
				moveCwd();
				await session.prompt("fourth question");
				capturing = true;
				await expect(session.compact()).rejects.toThrow("captured");
				capturing = false;
				await session.prompt("fifth question");
			},
		);
		const [live, compaction, next] = [requests[4]!, requests[5]!, requests.at(-1)!];
		expectPrefix(compaction, live);
		// The next live turn still sends every earlier message unchanged.
		expect(withoutCacheControl(next.messages.slice(0, live.messages.length))).toEqual(
			withoutCacheControl(live.messages),
		);
	});

	it("keeps foreign reasoning out of live retries and native compaction", async () => {
		const kimiPlan = "- `src/index.ts:44`: `dropLegacyIndex()` runs after copy";
		const refusal = sse("msg_refused", [thinking("Considering")], {
			stop_reason: "refusal",
			stop_details: { type: "refusal", category: "reasoning_extraction", explanation: null },
		});
		const [refused, live, compaction] = await record(
			request => (request === 1 ? refusal : request === 2 ? answer(request) : captured()),
			async ({ session }) => {
				const kimiTurn = assistantMessage(
					[
						{ type: "thinking", thinking: kimiPlan, thinkingSignature: "sig-kimi" },
						{ type: "text", text: "Kimi answer" },
						{ type: "toolCall", id: "toolu_kimi", name: "read", arguments: {} },
					],
					{ provider: "kimi-code", model: "k3", stopReason: "toolUse" },
				);
				const result = {
					role: "toolResult" as const,
					toolCallId: "toolu_kimi",
					toolName: "read",
					content: [{ type: "text" as const, text: "index.ts contents" }],
					isError: false,
					timestamp: Date.now(),
				};
				for (const message of [userMessage("Plan the migration"), kimiTurn, result]) {
					session.sessionManager.appendMessage(message);
					session.agent.appendMessage(message);
				}
				await session.prompt("Continue");
				await expect(session.compact()).rejects.toThrow("captured");
			},
		);
		expect(JSON.stringify(refused.messages)).not.toContain(kimiPlan);
		expect(JSON.stringify(live.messages)).toContain("index.ts contents");
		expect(JSON.stringify(live.messages)).not.toContain(kimiPlan);
		expectPrefix(compaction, live);
		expect(JSON.stringify(compaction.messages)).not.toContain(kimiPlan);
	});

	it("summarizes no kept tool calls when a context hook appends a message to every request", async () => {
		const reminder: ExtensionFactory = pi => {
			pi.on("context", event => ({
				messages: [
					...event.messages,
					{
						role: "custom",
						customType: "reminder",
						content: "check the plan",
						display: false,
						timestamp: Date.now(),
					},
				],
			}));
		};
		const [, compaction] = await record(
			request => (request === 1 ? answer(request) : captured()),
			async ({ session }) => {
				await session.prompt("question 1");
				// The kept tail opens on a parallel tool batch, as when compaction lands mid tool loop.
				const ids = ["toolu_batch_1", "toolu_batch_2"];
				const batch = assistantMessage(
					ids.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: "notes.txt" } })),
					{ stopReason: "toolUse" },
				);
				const results = ids.map(id => ({
					role: "toolResult" as const,
					toolCallId: id,
					toolName: "read",
					content: [{ type: "text" as const, text: "notes" }],
					isError: false,
					timestamp: Date.now(),
				}));
				for (const message of [userMessage("question 2"), batch, ...results]) {
					session.sessionManager.appendMessage(message);
					session.agent.appendMessage(message);
				}
				await expect(session.compact()).rejects.toThrow("captured");
			},
			{ extensions: [reminder] },
		);
		const summarized = JSON.stringify(compaction.messages);
		expect(summarized).toContain("question 2");
		expect(summarized).not.toContain("toolu_batch");
		expect(summarized).not.toContain("No result provided");
	});

	it("keeps the icon notice behind a kept interrupted reply, live and after a reload", async () => {
		const requests = await record(
			request => (request === 3 ? compactionAnswer() : answer(request)),
			async ({ session }) => {
				await prompt(session, 2);
				const { sessionManager } = session;
				const answered = session.messages.findLast(message => message.role === "assistant");
				if (answered?.role !== "assistant") throw new Error("Expected an answer");
				const now = Date.now();
				// The long turn takes the kept budget, so the cut falls before the icon.
				sessionManager.appendMessage({ role: "user", content: "word ".repeat(2000), timestamp: now });
				sessionManager.appendMessage({ ...answered, timestamp: now, completedAt: now });
				sessionManager.appendMessage({ role: "user", content: "kept \ue0a0", timestamp: now });
				sessionManager.appendMessage({
					...answered,
					content: [
						{ type: "thinking", thinking: "plan", thinkingSignature: "sig-interrupted" },
						{ type: "text", text: "partial" },
					],
					stopReason: "aborted",
					timestamp: now,
					completedAt: now,
				});
				// A rebuilt history keeps an interrupted reply only together with this note.
				sessionManager.appendCustomMessageEntry("interrupted-thinking", "note", false, undefined, "agent");
				await session.reload();
				await session.compact();
				await session.prompt("question 3");
				await session.reload();
				await session.prompt("question 4");
			},
			{ keepRecentTokens: 1000, saved: true },
		);
		const [live, reloaded] = requests.slice(3).map(request => withoutCacheControl(request.messages) as unknown[]);
		const indexOf = (messages: unknown[], text: string) =>
			messages.findIndex(message => JSON.stringify(message).includes(text));
		expect(indexOf(live!, "kept ")).toBeGreaterThan(-1);
		expect(indexOf(live!, "sig-interrupted")).toBeGreaterThan(indexOf(live!, "kept "));
		expect(indexOf(live!, "<glyph-tokens>")).toBe(indexOf(live!, "question 3"));
		expect(reloaded!.slice(0, live!.length)).toEqual(live!);
	});
});
