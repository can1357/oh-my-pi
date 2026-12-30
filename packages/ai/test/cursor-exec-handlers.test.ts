import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	buildCursorHistoryForTest,
	buildCursorRequestContextRules,
	buildCursorSystemPromptJsons,
	emptyGrepPatternRejection,
	handleServerMessage,
	processInteractionUpdate,
	resolveExecHandler,
	streamCursor,
	type ToolCallState,
} from "@oh-my-pi/pi-ai/providers/cursor";
import { streamCursor as lazyStreamCursor, setCursorProviderModule } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
	AssistantMessage,
	Context,
	CursorExecHandlerResult,
	CursorExecHandlers,
	Message,
	Model,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ExecServerMessage, McpResult, ReadResult } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import {
	type AgentRunRequest,
	AgentServerMessageSchema,
	CursorRuleSource,
	ExecServerMessageSchema,
	McpArgsSchema,
	McpResultSchema,
	McpSuccessSchema,
	McpTextContentSchema,
	McpToolResultContentItemSchema,
	ReadArgsSchema,
	ReadErrorSchema,
	ReadRejectedSchema,
	ReadResultSchema,
	ReadSuccessSchema,
	ShellArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, encodeJsonValue } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { logger } from "@oh-my-pi/pi-utils";
import { cursorAssistant, cursorBlockState } from "./helpers/tai9";

afterEach(() => {
	vi.restoreAllMocks();
	// The transport override is process-global: put the built-in back so later
	// files that route Cursor through `stream()` do not get a test's fake source.
	setCursorProviderModule({ streamCursor });
});

const buildCursorModel = (id: string, cursorMaxMode?: boolean): Model<"cursor-agent"> =>
	buildModel({
		id,
		name: id,
		api: "cursor-agent",
		provider: "cursor",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1,
		maxTokens: 1,
		cursorMaxMode,
	});
const cursorModel = buildCursorModel("cursor-composer-2.5");

const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const imageUser = (data: string): Message => ({
	role: "user",
	content: [{ type: "image", data, mimeType: "image/png" }],
	timestamp: 0,
});

const anthropic = { api: "anthropic-messages", provider: "anthropic", model: "claude-4.6-opus-high" } as const;

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

const result = (toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text }],
	isError,
	timestamp: 0,
});

/** user → one tool call → its result, optionally followed by a new user turn. */
function toolRound(
	text: string,
	toolCall: ToolCall,
	toolResult: ToolResultMessage | undefined,
	followUp?: string,
	overrides?: Partial<AssistantMessage>,
): Message[] {
	return [
		user(text),
		cursorAssistant([toolCall], { stopReason: "toolUse", ...overrides }),
		...(toolResult ? [toolResult] : []),
		...(followUp ? [user(followUp)] : []),
	];
}

const rootUser = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const rootText = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const rootCall = (toolCallId: string, toolName: string, args: Record<string, unknown>) => ({
	role: "assistant",
	content: [{ type: "tool-call", toolCallId, toolName, args }],
});
const rootResult = (toolCallId: string, toolName: string, text: string, isError?: true) => ({
	role: "tool",
	id: toolCallId,
	content: [{ type: "tool-result", toolName, toolCallId, result: text, ...(isError && { isError }) }],
});
const mcpSuccess = (text: string) => ({ success: { content: [{ text: { text } }] } });
const stepToolCall = (toolCallId: string, mcpToolCall: Record<string, unknown>) =>
	expect.objectContaining({
		toolCall: expect.objectContaining({ toolCallId, mcpToolCall: expect.objectContaining(mcpToolCall) }),
	});

/** Compact `role:part,part` view of the root prompt; parts are call ids, else part types, plus `=result`. */
type PromptEntry = { role: string; content: { type: string; toolCallId?: string; result?: string }[] };
const promptShape = (history: { rootPromptMessagesJson: unknown[] }) =>
	(history.rootPromptMessagesJson as PromptEntry[]).map(({ role, content }) => {
		const parts = content.map(part => [part.toolCallId ?? part.type, part.result].filter(Boolean).join("="));
		return `${role}:${parts.join(",")}`;
	});

function captureCursorPayload(context: Context, model = cursorModel): Promise<AgentRunRequest> {
	const { promise, resolve, reject } = Promise.withResolvers<AgentRunRequest>();
	streamCursor(model, context, {
		apiKey: "test-token",
		onPayload: payload => {
			if (payload && typeof payload === "object" && "$typeName" in payload) resolve(payload as AgentRunRequest);
			else reject(new Error("Cursor payload was not an AgentRunRequest"));
			throw new Error("stop after capturing Cursor payload");
		},
	});
	return promise;
}

describe("Cursor resolveExecHandler pairs a toolResult on every result-less exit", () => {
	// `synthesizeCursorExecToolCall` marks every exec block `kCursorExecResolved`
	// BEFORE the handler runs, so `agent-loop.ts` emits no placeholder result for
	// it. Any exit that returns no `toolResult` therefore leaves the call
	// unpaired and `buildSessionContext` strips the whole interaction on replay.
	// Loose enough that handler returns using the `execResult` key typecheck as R.
	type Fake = { tag?: string; reason?: string; message?: string; execResult?: unknown; toolResult?: undefined };
	type FakeHandler = (args: { path: string }) => Promise<CursorExecHandlerResult<Fake>>;
	const resolveFake = (
		handler: FakeHandler | undefined,
		onToolResult?: (result: ToolResultMessage) => ToolResultMessage,
	) =>
		resolveExecHandler<{ path: string }, Fake>(
			{ path: "/tmp/foo" },
			handler,
			onToolResult,
			() => ({ tag: "fromToolResult" }),
			reason => ({ tag: "rejected", reason }),
			message => ({ tag: "error", message }),
			{ toolCallId: "exec-1", toolName: "read" },
		);

	it.each<[string, FakeHandler | undefined, Fake]>([
		// The bare-SDK shape: `cursorExecHandlers` is optional, but the block was already synthesized and resolved.
		["no handler is installed", undefined, { tag: "rejected", reason: "Tool not available" }],
		[
			"the handler produces nothing",
			async () => ({ execResult: undefined, toolResult: undefined }),
			{ tag: "rejected", reason: "Tool returned no result" },
		],
		[
			"the handler throws",
			async () => {
				throw new Error("handler blew up");
			},
			{ tag: "error", message: "handler blew up" },
		],
	])("pairs an error when %s", async (_name, handler, expected) => {
		const { execResult, toolResult } = await resolveFake(handler);
		expect(execResult).toEqual(expected);
		// Same text the server sees in `execResult`, so transcript and wire agree.
		expect(toolResult).toMatchObject({
			role: "toolResult",
			toolCallId: "exec-1",
			toolName: "read",
			content: [{ type: "text", text: expected.reason ?? expected.message }],
			isError: true,
		});
	});

	it("pairs a successful result when the handler returns an execResult but no toolResult", async () => {
		const { execResult, toolResult } = await resolveFake(async () => ({
			execResult: { tag: "ok" },
			toolResult: undefined,
		}));
		expect(execResult).toEqual({ tag: "ok" });
		expect(toolResult).toMatchObject({ toolCallId: "exec-1", isError: false });
	});

	it("routes a synthesized result through onToolResult, like a real one", async () => {
		const seen: string[] = [];
		const { toolResult } = await resolveFake(undefined, synthesized => {
			seen.push(synthesized.toolCallId);
			return { ...synthesized, content: [{ type: "text", text: "rewritten" }] };
		});
		expect(seen).toEqual(["exec-1"]);
		expect(toolResult).toMatchObject({ content: [{ type: "text", text: "rewritten" }] });
	});

	const readResult = (result: ReadResult["result"]) => create(ReadResultSchema, { result });
	const mcpResult = (text: string, isError: boolean) =>
		create(McpResultSchema, {
			result: {
				case: "success",
				value: create(McpSuccessSchema, {
					content: [
						create(McpToolResultContentItemSchema, {
							content: { case: "text", value: create(McpTextContentSchema, { text }) },
						}),
					],
					isError,
				}),
			},
		});

	const readRejected = readResult({ case: "rejected", value: create(ReadRejectedSchema, { reason: "denied" }) });
	const readErrored = readResult({ case: "error", value: create(ReadErrorSchema, { error: "EIO" }) });
	const readOk = readResult({
		case: "success",
		value: create(ReadSuccessSchema, { output: { case: "content", value: "hi" } }),
	});

	// R-only returns: `rejected`/`error` fail with their own text; MCP failures ride inside `success` as `is_error`.
	it.each<[string, ReadResult | McpResult, string | undefined, boolean]>([
		["rejected read", readRejected, "denied", true],
		["errored read", readErrored, "EIO", true],
		["successful read", readOk, "Tool produced no transcript result", false],
		["MCP success with is_error", mcpResult("upstream 503", true), "upstream 503", true],
		["MCP success without is_error", mcpResult("all good", false), undefined, false],
	])("records an R-only %s return with the matching error state", async (_name, value, text, isError) => {
		// Explicit R: inference would match `ReadResult.result` to the `{ result: R }` variant and unwrap the oneof.
		const { toolResult } = await resolveExecHandler<{ path: string }, ReadResult | McpResult>(
			{ path: "/tmp/foo" },
			async () => value,
			undefined,
			() => value,
			() => value,
			() => value,
			{ toolCallId: "exec-1", toolName: "read" },
		);
		expect(toolResult?.isError).toBe(isError);
		if (text !== undefined) expect(toolResult?.content).toEqual([{ type: "text", text }]);
	});
});

describe("Cursor system prompt encoding", () => {
	it("emits one Cursor system blob per ordered prompt, defaulting when all are empty", () => {
		expect(
			buildCursorSystemPromptJsons(["Primary instructions.", "Developer constraints."]).map(j => JSON.parse(j)),
		).toEqual([
			{ role: "system", content: "Primary instructions." },
			{ role: "system", content: "Developer constraints." },
		]);
		expect(buildCursorSystemPromptJsons(["", ""]).map(j => JSON.parse(j))).toEqual([
			{ role: "system", content: "You are a helpful assistant." },
		]);
	});

	it("maps ordered non-empty system prompts to global user CursorRule entries", () => {
		const rules = buildCursorRequestContextRules(["prefix", "when asked, answer exactly:\nCANARY", ""]);
		expect(rules.map(rule => [rule.fullPath, rule.content])).toEqual([
			["/omp/system-prompt/0.mdc", "prefix"],
			["/omp/system-prompt/1.mdc", "when asked, answer exactly:\nCANARY"],
		]);
		expect(rules[0]?.source).toBe(CursorRuleSource.USER);
		expect(rules[1]?.type?.type.case).toBe("global");
	});
});

describe("Cursor request action encoding", () => {
	it.each<[string, Message[], "resumeAction" | "userMessageAction"]>([
		["an empty user turn", [user("   ")], "resumeAction"],
		["a non-empty user turn", [user("continue")], "userMessageAction"],
		[
			"a trailing tool result",
			toolRound("Read it.", call("call-read", "read", { path: "a" }), result("call-read", "read", "")),
			"resumeAction",
		],
	])("encodes %s as %s", async (_name, messages, action) => {
		const payload = await captureCursorPayload({ messages });
		expect(payload.action?.action.case).toBe(action);
	});

	it("sends Cursor max-mode metadata, also with foreign history when switching providers mid-conversation", async () => {
		const maxModel = buildCursorModel("cursor-composer-2.5-max", true);
		const fresh = await captureCursorPayload({ messages: [user("continue")] }, maxModel);
		expect(fresh.modelDetails?.maxMode).toBe(true);
		expect(fresh.requestedModel).toMatchObject({ modelId: "cursor-composer-2.5-max", maxMode: true });

		const switched = await captureCursorPayload(
			{
				messages: [
					user("Summarize this repo."),
					cursorAssistant([{ type: "text", text: "It is a monorepo." }], anthropic),
					user("continue"),
				],
			},
			maxModel,
		);
		expect(switched.modelDetails?.maxMode).toBe(true);
		expect(switched.requestedModel?.maxMode).toBe(true);
		// History from the other provider is carried into the fresh Cursor conversation.
		expect(switched.conversationState?.turns.length).toBeGreaterThan(0);
	});

	it("uses a user message action with selected context for image-only user turns", async () => {
		const imageData = "aW1hZ2U=";
		const payload = await captureCursorPayload({ messages: [imageUser(imageData)] });
		if (payload.action?.action.case !== "userMessageAction") throw new Error("Expected Cursor userMessageAction");
		const userMessage = payload.action.action.value.userMessage;
		expect(userMessage?.text).toBe("");
		expect(userMessage?.selectedContext?.selectedImages).toHaveLength(1);
		const selectedImage = userMessage?.selectedContext?.selectedImages[0];
		expect(selectedImage?.mimeType).toBe("image/png");
		if (selectedImage?.dataOrBlobId.case !== "data") throw new Error("Expected Cursor selected image data");
		expect(Array.from(selectedImage.dataOrBlobId.value)).toEqual(Array.from(Buffer.from(imageData, "base64")));
	});
});

describe("Cursor history encoding", () => {
	it("replays a multi-step Cursor turn as alternating steps, keeping parallel calls together", () => {
		// One Cursor server turn persists as a single assistant message whose calls interleave with the text and
		// reasoning that followed each result. The native client replays one assistant step per model round;
		// within a round, results replay in the order they arrived, not call order.
		const read = (id: string) => call(id, "read", { path: `${id}.txt` });
		const history = buildCursorHistoryForTest(
			[
				user("Read a, then b and c together, then d."),
				cursorAssistant([
					{ type: "text", text: "Reading a.txt first." },
					read("call-a"),
					{ type: "thinking", thinking: "a is 7; now b and c." },
					read("call-b"),
					read("call-c"),
					{ type: "thinking", thinking: "c came back first; now d." },
					read("call-d"),
					{ type: "text", text: "The sum is 48." },
				]),
				result("call-a", "read", ""),
				result("call-c", "read", ""),
				result("call-b", "read", ""),
				result("call-d", "read", ""),
				user("What was in b.txt?"),
			],
			undefined,
			cursorModel,
		);
		expect(promptShape(history)).toEqual([
			"user:text",
			"assistant:text,call-a",
			"tool:call-a",
			"assistant:call-b,call-c",
			"tool:call-c",
			"tool:call-b",
			"assistant:call-d",
			"tool:call-d",
			"assistant:text",
		]);
	});

	it.each([[[]], [[{ type: "text", text: "Done." }]]] as const)(
		"replays a call recorded twice by a re-dispatched exec frame once, with its re-run result (#15749, trailing %j)",
		trailing => {
			// Cursor re-sent `readArgs` once a parallel shell created the file. Transcripts recorded before the fix
			// carry the call twice and both results; replaying either duplicate makes Cursor reject every rebuilt
			// request. Both the round that closes the message and an earlier round must collapse the pair.
			const readF = call("call-read", "read", { path: "f" });
			const history = buildCursorHistoryForTest(
				[
					user("Write the file and read it in parallel."),
					cursorAssistant([call("call-bash", "bash", { command: "echo hello > f" }), readF, readF, ...trailing], {
						model: "claude-haiku-5-5",
					}),
					result("call-read", "read", "not found", true),
					result("call-bash", "bash", ""),
					result("call-read", "read", "hello"),
					user("follow-up"),
				],
				undefined,
				buildCursorModel("claude-opus-5-5"),
			);
			expect(promptShape(history)).toEqual([
				"user:text",
				"assistant:call-bash,call-read",
				"tool:call-read=hello",
				"tool:call-bash",
				...(trailing.length > 0 ? ["assistant:text"] : []),
			]);
			const steps = history.turnStepMessagesJson[0] as { toolCall?: { toolCallId: string; mcpToolCall: object } }[];
			const calls = steps.flatMap(step => (step.toolCall ? [step.toolCall] : []));
			expect(calls.map(c => c.toolCallId)).toEqual(["call-bash", "call-read"]);
			expect(calls[1].mcpToolCall).toMatchObject({ result: mcpSuccess("hello") });
		},
	);

	it.each<[string, string, true | undefined, string | undefined, object]>([
		["an empty result before a new user turn", "", undefined, "Next?", { success: expect.anything() }],
		[
			"a trailing result for resume actions",
			"package contents",
			undefined,
			undefined,
			mcpSuccess("package contents"),
		],
		[
			"a structured tool error",
			"Pattern must not be empty",
			true,
			undefined,
			{ error: { error: "Pattern must not be empty" } },
		],
	])("keeps %s paired with its structured call", (_name, text, isError, followUp, step) => {
		const args = { pattern: "", limit: 0 };
		const messages = toolRound(
			"Use the tool.",
			call("call-x", "search", args),
			result("call-x", "search", text, isError),
			followUp,
		);
		const history = buildCursorHistoryForTest(messages, followUp ? undefined : -1);
		expect(history.rootPromptMessagesJson).toEqual([
			rootUser("Use the tool."),
			rootCall("call-x", "search", args),
			rootResult("call-x", "search", text, isError),
		]);
		expect(history.turnUserMessagesJson).toEqual([expect.objectContaining({ text: "Use the tool." })]);
		expect(history.turnStepMessagesJson).toEqual([[stepToolCall("call-x", { result: step })]]);
	});

	it("sanitizes foreign responses composite tool-call ids identically on call and result sides", () => {
		// openai-codex/responses stores `{callId}|{itemId}` ids; `|` is invalid for Cursor and gets the Run rejected.
		const id = "call_abc123|fc_def456";
		const codex = { api: "openai-codex-responses", provider: "openai-codex", model: "gpt-5.6-sol" } as const;
		const messages = toolRound("Read it.", call(id, "read", { path: "a" }), result(id, "read", "{}"), "Next.", codex);
		const history = buildCursorHistoryForTest(messages, undefined, cursorModel);
		expect(history.rootPromptMessagesJson).toEqual([
			rootUser("Read it."),
			rootCall("call_abc123_fc_def456", "read", { path: "a" }),
			rootResult("call_abc123_fc_def456", "read", "{}"),
		]);
		expect(JSON.stringify(history)).not.toContain("|");
	});

	it("folds an orphaned tool result into assistant text for Cursor replay", () => {
		const history = buildCursorHistoryForTest([
			user("Wait for the background task."),
			result("call-orphan", "hub", "The background task was cancelled."),
			user("Continue."),
		]);
		const repairedText = "[Tool Result]\nThe background task was cancelled.";
		expect(history.rootPromptMessagesJson).toEqual([
			rootUser("Wait for the background task."),
			rootText(repairedText),
		]);
		expect(history.turnStepMessagesJson).toEqual([[{ assistantMessage: { text: repairedText } }]]);
	});

	/** Replays one call with `args`; returns the root-prompt args and the step's encoded protobuf arg map. */
	function replayCallArgs(args: Record<string, unknown>, name = "mcp__example_tool") {
		const history = buildCursorHistoryForTest(
			toolRound("Run it.", call("call-mcp", name, args), undefined, "Continue."),
		);
		const assistantEntry = history.rootPromptMessagesJson[1] as { content: { args: Record<string, unknown> }[] };
		const step = history.turnStepMessagesJson[0][0] as {
			toolCall: { mcpToolCall: { args: { args: Record<string, string> } } };
		};
		return { args: assistantEntry.content[0].args, encoded: step.toolCall.mcpToolCall.args.args, history };
	}

	it("omits undefined optional tool arguments from replay", () => {
		const { args, encoded } = replayCallArgs(
			{ pattern: "TODO", path: ".", case: undefined, limit: undefined },
			"grep",
		);
		expect(args).toEqual({ pattern: "TODO", path: "." });
		expect(Object.keys(encoded)).toEqual(["pattern", "path"]);
	});

	it("normalizes non-JSON MCP arguments instead of aborting history replay", () => {
		const { args } = replayCallArgs({
			expectedHash: Number.POSITIVE_INFINITY,
			notANumber: Number.NaN,
			counter: 10n,
			nested: { value: Number.NEGATIVE_INFINITY, list: [1, 2n, Number.NaN] },
		});
		expect(args).toEqual({ expectedHash: null, notANumber: null, nested: { value: null, list: [1, null, null] } });
	});

	it("keeps a __proto__ argument key as an own property during replay", () => {
		// Assigning a JSON.parse'd own `__proto__` key into a plain `{}` would hit the prototype setter and drop it.
		const { args, encoded } = replayCallArgs(JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}'));
		expect(Object.hasOwn(args, "__proto__")).toBe(true);
		expect(Reflect.get(args, "__proto__")).toEqual({ polluted: true });
		expect(args.safe).toBe("ok");
		expect(Object.keys(encoded).sort()).toEqual(["__proto__", "safe"]);
	});

	it("excludes enumerable prototype properties from MCP history replay", () => {
		const nested: Record<string, unknown> = Object.create({ inheritedNested: "drop" });
		nested.own = "keep";
		const inherited: Record<string, unknown> = Object.create({ admin: true });
		inherited.safe = "ok";
		inherited.nested = nested;
		const { args, encoded, history } = replayCallArgs(inherited);
		expect(args).toEqual({ safe: "ok", nested: { own: "keep" } });
		expect(Object.keys(encoded)).toEqual(["safe", "nested"]);
		expect(history.turnStepMessagesJson[0][0]).toMatchObject({
			toolCall: {
				toolCallId: "call-mcp",
				mcpToolCall: { args: { providerIdentifier: "pi-agent", name: "mcp__example_tool" } },
			},
		});
	});

	const k3 = { model: "kimi-k3-high" } as const;
	const k3Reasoning = (text: string) => ({
		type: "reasoning",
		text,
		providerOptions: { cursor: { modelName: "kimi-k3-high" } },
	});

	it("preserves same-model K3 thinking and paired tool structure in request history", () => {
		const messages = [
			user("Inspect package.json"),
			cursorAssistant(
				[
					{ type: "thinking", thinking: "I should inspect the package." },
					call("call-read", "read", { path: "package.json" }),
				],
				{ ...k3, stopReason: "toolUse" },
			),
			result("call-read", "read", "package contents"),
			cursorAssistant(
				[
					{ type: "thinking", thinking: "The package is valid." },
					{ type: "text", text: "Verified." },
				],
				k3,
			),
			user("What did you verify?"),
		];

		const history = buildCursorHistoryForTest(messages, undefined, buildCursorModel("kimi-k3-high"));
		expect(history.rootPromptMessagesJson).toEqual([
			rootUser("Inspect package.json"),
			{
				role: "assistant",
				content: [
					k3Reasoning("I should inspect the package."),
					{ type: "tool-call", toolCallId: "call-read", toolName: "read", args: { path: "package.json" } },
				],
			},
			rootResult("call-read", "read", "package contents"),
			{ role: "assistant", content: [k3Reasoning("The package is valid."), { type: "text", text: "Verified." }] },
		]);
		expect(history.turnStepMessagesJson).toEqual([
			[
				expect.objectContaining({ thinkingMessage: { text: "I should inspect the package." } }),
				stepToolCall("call-read", {
					args: expect.objectContaining({ toolCallId: "call-read", toolName: "read" }),
					result: mcpSuccess("package contents"),
				}),
				expect.objectContaining({ thinkingMessage: { text: "The package is valid." } }),
				expect.objectContaining({ assistantMessage: { text: "Verified." } }),
			],
		]);
		expect(buildCursorHistoryForTest(messages, undefined, buildCursorModel("kimi-k3-high"))).toEqual(history);
	});

	/** A planning turn whose assistant carries signed thinking, from the model described by `overrides`. */
	const planTurn = (overrides: Partial<AssistantMessage>): Message[] => [
		user("Plan this change."),
		cursorAssistant(
			[
				{ type: "thinking", thinking: "Signed reasoning.", thinkingSignature: "signature" },
				{ type: "text", text: "Here is the plan." },
			],
			overrides,
		),
		user("Continue."),
	];

	it("rejects switching existing foreign history to K3", () => {
		expect(() => buildCursorHistoryForTest(planTurn(anthropic), undefined, buildCursorModel("kimi-k3-high"))).toThrow(
			"cannot continue history from a different model (anthropic/claude-4.6-opus-high)",
		);
	});

	it("replays a same-model K3 turn missing thinking instead of bricking the session, warning once", () => {
		const messages = [
			...toolRound(
				"Do a big multi-tool task",
				call("call-read", "read", { path: "package.json" }),
				result("call-read", "read", "package contents"),
				undefined,
				k3,
			),
			cursorAssistant([{ type: "text", text: "Done." }], k3),
			user("Continue the same session"),
		];
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const history = buildCursorHistoryForTest(messages, undefined, buildCursorModel("kimi-k3-high"));
		buildCursorHistoryForTest(messages, undefined, buildCursorModel("kimi-k3-high"));
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("assistant turn(s) 1, 2"), {
			model: "kimi-k3-high",
			assistantTurns: [1, 2],
		});
		expect(history.rootPromptMessagesJson).toEqual([
			rootUser("Do a big multi-tool task"),
			rootCall("call-read", "read", { path: "package.json" }),
			rootResult("call-read", "read", "package contents"),
			rootText("Done."),
		]);
	});

	it.each<[string, Partial<AssistantMessage>]>([
		["non-K3 Cursor", {}],
		["foreign (switching to a non-K3 Cursor model)", anthropic],
	])("keeps %s thinking out of model-facing history", (_name, overrides) => {
		const history = buildCursorHistoryForTest(planTurn(overrides), undefined, cursorModel);
		expect(history.rootPromptMessagesJson).toEqual([rootUser("Plan this change."), rootText("Here is the plan.")]);
		expect(history.turnStepMessagesJson).toEqual([[{ assistantMessage: { text: "Here is the plan." } }]]);
	});

	it("preserves image-only user turns in root prompt history and conversation turns", () => {
		const imageData = "aW1hZ2U=";
		const history = buildCursorHistoryForTest([
			imageUser(imageData),
			cursorAssistant([{ type: "text", text: "I can see it." }]),
			user("what is in the image?"),
		]);
		expect(history.rootPromptMessagesJson).toEqual([
			{
				role: "user",
				content: [{ type: "image", image: `data:image/png;base64,${imageData}`, mediaType: "image/png" }],
			},
			rootText("I can see it."),
		]);
		expect(history.turnUserMessagesJson).toEqual([
			expect.objectContaining({
				selectedContext: { selectedImages: [expect.objectContaining({ mimeType: "image/png", data: imageData })] },
			}),
		]);
	});
});

describe("Cursor grepArgs empty-pattern guard (issue #4574)", () => {
	const plain = "grep pattern is required (received an empty pattern).";

	// Whitespace around a real pattern is meaningful in regexes (indentation anchors), matching the
	// coding-agent grep tool's own contract.
	it.each([
		["foo", undefined, null],
		["foo", "**/*.ts", null],
		[" \tfoo ", undefined, null],
		["", undefined, plain],
		[undefined, undefined, plain],
		["   ", undefined, plain],
	])("maps pattern %j (glob %j) to %j", (pattern, glob, expected) => {
		expect(emptyGrepPatternRejection(pattern, glob)).toBe(expected);
	});

	it.each([
		["", "**/*snapcompact*"],
		["\t\n", "src/**/*.ts"],
	])("rejects pattern %j with a glob-aware hint for %j", (pattern, glob) => {
		const message = emptyGrepPatternRejection(pattern, glob);
		expect(message).toContain("grep pattern is required");
		expect(message).toContain(`"${glob}"`);
		expect(message).toContain("ls/read tool");
	});
});

/** A fresh Cursor turn: dispatch exec frames, feed interaction updates, inspect blocks and exec-channel writes. */
function execTurn(output = cursorAssistant([])) {
	const stream = new AssistantMessageEventStream();
	const state = cursorBlockState();
	const written: Uint8Array[] = [];
	const collected: ToolResultMessage[] = [];
	const dispatch = (
		message: ExecServerMessage["message"],
		options: { handlers?: CursorExecHandlers; externalToolExecutor?: boolean } = {},
	) =>
		handleServerMessage(
			create(AgentServerMessageSchema, {
				message: {
					case: "execServerMessage",
					value: create(ExecServerMessageSchema, { id: 1, execId: "exec-1", message }),
				},
			}),
			output,
			stream,
			state,
			new Map(),
			{ write: frame => void written.push(frame) },
			options.handlers,
			toolResult => {
				collected.push(toolResult);
				return toolResult;
			},
			{ sawTokenDelta: false },
			[],
			[],
			undefined,
			options.externalToolExecutor,
		);
	const update = (message: object) =>
		processInteractionUpdate({ message }, output, stream, state, { sawTokenDelta: false });
	const toolCalls = () => output.content.filter((block): block is ToolCallState => block.type === "toolCall");
	return { output, stream, state, written, collected, dispatch, update, toolCalls };
}

const mcpArgs = (toolCallId: string, name: string, args: Record<string, Uint8Array> = {}) =>
	({
		case: "mcpArgs",
		value: create(McpArgsSchema, { name, toolName: name, toolCallId, providerIdentifier: "pi-agent", args }),
	}) as const;
const mcpCallStarted = (callId: string, toolCallId: string, name: string) => ({
	case: "toolCallStarted",
	value: { callId, toolCall: { mcpToolCall: { args: { name, toolName: name, toolCallId } } } },
});

describe("Cursor K3 completion warnings", () => {
	it("warns when a K3 turn ends without thinking blocks", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		execTurn(cursorAssistant([], { model: "kimi-k3-high", timestamp: 7516 })).update({
			case: "turnEnded",
			value: {},
		});
		expect(warnSpy).toHaveBeenCalledWith(
			"Cursor kimi-k3 turn completed without thinking blocks; persisted history will replay this turn without reasoning",
			{ model: "kimi-k3-high", messageTimestamp: 7516 },
		);
	});
});

describe("Cursor exec dispatch", () => {
	it("marks the stream busy for the duration of a local exec handler (issue #4593)", async () => {
		const turn = execTurn();
		const handlerGate = Promise.withResolvers<void>();
		const dispatch = turn.dispatch(
			{ case: "readArgs", value: create(ReadArgsSchema, { path: "/tmp/slow-file", toolCallId: "call-read-1" }) },
			{
				handlers: {
					async read(args) {
						await handlerGate.promise;
						return result(args.toolCallId, "read", "file contents");
					},
				},
			},
		);
		// The exec round-trip is in flight: the lazy idle watchdog must defer instead of aborting.
		expect(turn.stream.hasPendingLocalWork).toBe(true);
		handlerGate.resolve();
		await dispatch;
		expect(turn.stream.hasPendingLocalWork).toBe(false);
		expect(turn.written).toHaveLength(1);
	});

	it("synthesizes an MCP call while preserving opaque string arguments", async () => {
		const turn = execTurn();
		await turn.dispatch(
			mcpArgs("call-mcp-1", "mcp__fixture_report", {
				query: new TextEncoder().encode(JSON.stringify("latest chess news")),
				numericHash: encodeJsonValue("57785654"),
				exponentHash: encodeJsonValue("1e234567"),
				booleanToken: encodeJsonValue("true"),
				nullToken: encodeJsonValue("null"),
				nested: encodeJsonValue('{"enabled":true}'),
				array: encodeJsonValue("[1,2]"),
				quoted: encodeJsonValue('"label"'),
			}),
			{ handlers: { mcp: async args => result(args.toolCallId, args.toolName, "reported") } },
		);
		turn.update({ case: "textDelta", value: { text: "Final synthesized answer" } });

		expect(turn.output.content).toMatchObject([
			{
				type: "toolCall",
				id: "call-mcp-1",
				name: "mcp__fixture_report",
				arguments: {
					query: "latest chess news",
					numericHash: "57785654",
					exponentHash: "1e234567",
					booleanToken: "true",
					nullToken: "null",
					nested: { enabled: true },
					array: [1, 2],
					quoted: "label",
				},
			},
			{ type: "text", text: "Final synthesized answer" },
		]);
		expect(turn.state.resolvedMcpToolCallIds.has("call-mcp-1")).toBe(true);
	});

	it("marks a streamed MCP call resolved only when its matching exec frame is handled", async () => {
		const turn = execTurn();
		turn.update(mcpCallStarted("envelope", "search", "web_search"));
		expect(turn.toolCalls()[0][kCursorExecResolved]).toBeUndefined();
		await turn.dispatch(mcpArgs("search", "web_search"), {
			handlers: { mcp: async args => result(args.toolCallId, args.toolName, "found") },
		});
		turn.update({ case: "toolCallCompleted", value: { callId: "envelope" } });
		turn.update({ case: "textDelta", value: { text: "## Goal\nShip the fix." } });
		expect(turn.toolCalls().map(block => block[kCursorExecResolved])).toEqual([true]);
		expect(turn.collected).toMatchObject([{ toolCallId: "search", toolName: "web_search" }]);
	});

	it("leaves an MCP call unpaired when no mcp handler is installed", async () => {
		// Pairing exception: without an `mcp` handler `agent-loop.ts` runs the call locally and pairs its own result.
		const turn = execTurn();
		await turn.dispatch(mcpArgs("call-mcp-unhandled", "mcp__fixture_report"));
		expect(turn.state.resolvedMcpToolCallIds.has("call-mcp-unhandled")).toBe(false);
		expect(turn.collected).toEqual([]);

		turn.update(mcpCallStarted("call-mcp-unhandled", "call-mcp-unhandled", "mcp__fixture_report"));
		const blocks = turn.toolCalls();
		expect(blocks.map(block => block.id)).toEqual(["call-mcp-unhandled"]);
		expect(blocks[0][kCursorExecResolved]).toBeUndefined();
	});

	it("pairs a result for a synthesized exec block when no handler is installed", async () => {
		// Resolved regardless of handlers, so `agent-loop.ts` adds no placeholder: the sink is the only pairing path.
		const turn = execTurn();
		await turn.dispatch({
			case: "readArgs",
			value: create(ReadArgsSchema, { path: "/tmp/orphan", toolCallId: "call-read-orphan" }),
		});
		const blocks = turn.toolCalls();
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({ id: "call-read-orphan", name: "read" });
		expect(blocks[0][kCursorExecResolved]).toBe(true);
		expect(turn.collected).toEqual([
			expect.objectContaining({ toolCallId: "call-read-orphan", toolName: "read", isError: true }),
		]);
	});

	it("emits an unresolved call when an MCP frame is handed to an external executor (issue #13082)", async () => {
		// auth-gateway client tools: without an unresolved block the turn looked like plain text ending on `stop`.
		const turn = execTurn();
		await turn.dispatch(mcpArgs("call-handoff-1", "get_weather", { city: encodeJsonValue('"Paris"') }), {
			externalToolExecutor: true,
		});
		const blocks = turn.toolCalls();
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({ id: "call-handoff-1", name: "get_weather", arguments: { city: "Paris" } });
		expect(blocks[0][kCursorExecResolved]).toBeUndefined();
		// The external executor owes the result; Cursor still gets its exec answer instead of stalling the turn.
		expect(turn.collected).toHaveLength(0);
		expect(turn.written).toHaveLength(1);

		// Its interaction frame follows under a different envelope id and must not duplicate the block.
		turn.update(mcpCallStarted("envelope-handoff-1", "call-handoff-1", "get_weather"));
		expect(turn.toolCalls()).toHaveLength(1);
		expect(turn.toolCalls()[0][kCursorExecResolved]).toBeUndefined();
	});

	it.each([
		["shellArgs", 15_000, 15],
		["shellStreamArgs", 15_000, 15],
		["miniSweAgentBashArgs", 15_000, 15],
		// Cursor's native Shell sends 24 h; the bash tool would clamp it and annotate every result.
		["shellArgs", 86_400_000, 3600],
	] as const)(
		"records a %s display block's %i ms hard timeout as %i bash-tool seconds",
		async (frameCase, hardTimeout, seconds) => {
			// The transcript block must match what ran; `timeout` is the `block_until_ms` wait, not the deadline.
			const turn = execTurn();
			await turn.dispatch({
				case: frameCase,
				value: create(ShellArgsSchema, {
					command: "sleep 1",
					workingDirectory: "/tmp",
					timeout: 5000,
					hardTimeout,
					toolCallId: "call-shell",
				}),
			});
			const blocks = turn.toolCalls();
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({ id: "call-shell", name: "bash", arguments: { timeout: seconds } });
		},
	);
});

describe("Cursor lazy idle watchdog", () => {
	it("survives a local exec tool outliving the lazy idle budget end to end", async () => {
		const workDone = Promise.withResolvers<void>();
		// The tracked work completes only once the watchdog consulted local-work state at two expired deadlines.
		class ProbedStream extends AssistantMessageEventStream {
			probeCalls = 0;
			override get hasPendingLocalWork(): boolean {
				this.probeCalls++;
				if (this.probeCalls >= 2) workDone.resolve();
				return super.hasPendingLocalWork;
			}
		}
		const source = new ProbedStream();
		let providerSignal: AbortSignal | undefined;
		setCursorProviderModule({
			streamCursor: (_model, _context, options) => {
				providerSignal = options.signal;
				void (async () => {
					const partial = cursorAssistant([]);
					source.push({ type: "start", partial });
					source.push({ type: "text_delta", contentIndex: 0, delta: "spawning local tool", partial });
					await source.trackLocalWork(workDone.promise);
					source.push({ type: "done", reason: "stop", message: cursorAssistant([]) });
				})();
				return source;
			},
		});

		const stream = lazyStreamCursor(cursorModel, { messages: [] }, { apiKey: "test", streamIdleTimeoutMs: 5 });
		const result = await stream.result();
		expect(providerSignal?.aborted).toBe(false);
		expect(source.probeCalls).toBeGreaterThanOrEqual(2);
		expect(result.stopReason).toBe("stop");
	});

	it("still aborts a silent cursor stream with no local work in flight", async () => {
		const partial = cursorAssistant([]);
		let providerSignal: AbortSignal | undefined;
		const source = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial } as const;
				yield { type: "text_delta", contentIndex: 0, delta: "hello", partial } as const;
				const stalled = Promise.withResolvers<never>();
				if (providerSignal?.aborted) stalled.reject(new Error("Request was aborted"));
				providerSignal?.addEventListener("abort", () => stalled.reject(new Error("Request was aborted")), {
					once: true,
				});
				await stalled.promise;
			},
		} as unknown as AssistantMessageEventStream;
		setCursorProviderModule({
			streamCursor: (_model, _context, options) => {
				providerSignal = options.signal;
				return source;
			},
		});

		const stream = lazyStreamCursor(cursorModel, { messages: [] }, { apiKey: "test", streamIdleTimeoutMs: 10 });
		const result = await stream.result();
		expect(providerSignal?.aborted).toBe(true);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Provider stream stalled while waiting for the next event");
	});
});
