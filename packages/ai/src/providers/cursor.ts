import * as fs from "node:fs/promises";
import http2 from "node:http2";
import { cursorModelParameters } from "@oh-my-pi/pi-catalog/compat/behavior";
import { isCursorMaxModeWireId } from "@oh-my-pi/pi-catalog/compat/collapse";
import { classifyModel, collapseVariantId } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import * as proto from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import {
	CURSOR_BIDI_APPEND_PATH,
	CURSOR_CLIENT_VERSION,
	CURSOR_DEFAULT_BASE_URL,
	CURSOR_RUN_PATH,
	CURSOR_RUN_SSE_PATH,
	cursorClientHeaders,
} from "@oh-my-pi/pi-catalog/wire/cursor";
import {
	create,
	decodeJsonValue,
	encodeJsonValue,
	fromBinary,
	type JsonValue,
	toBinary,
	toJson,
} from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import {
	$env,
	asRecord,
	errorMessage,
	isRecord,
	logger,
	parseJsonWithRepair,
	parseStreamingJsonThrottled,
	prompt,
	sanitizeText,
} from "@oh-my-pi/pi-utils";
import { classifyJsonPrefix } from "@oh-my-pi/pi-utils/json-parse";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import * as AIError from "../error";
import { jsonSchemaToTypeScript } from "../utils/schema/typescript";
import { parseToolCallArguments } from "../utils/tool-call-arguments";
import { isUnresolvedBlobRef, UNRESOLVED_BLOB_IMAGE_PLACEHOLDER } from "../utils/blob-ref";
import { flattenFallbackMediaBlocks } from "./vision-guard";
import type {
	Api,
	AssistantMessage,
	Context,
	CursorExecFrameContext,
	CursorExecHandlerResult,
	CursorExecHandlers,
	CursorExecPairing,
	CursorHistoryPayload,
	CursorMcpCall,
	CursorShellStreamCallbacks,
	CursorTodoSnapshot,
	CursorTodoSnapshotItem,
	CursorTodoSyncHandler,
	CursorToolResultHandler,
	ImageContent,
	Message,
	Model,
	ProviderSessionState,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserContentBlock,
} from "../types";
import { normalizeSystemPrompts, normalizeToolCallId } from "../utils";
import {
	type CursorExecResolvedCarrier,
	clearStreamingPartialJson,
	isCursorExecResolved,
	kCursorExecResolved,
	kStreamingBlockIndex,
	kStreamingBlockKind,
	kStreamingEnvelopeId,
	kStreamingLastParseLen,
	kStreamingPartialJson,
} from "../utils/block-symbols";
import { deterministicUuid } from "../utils/deterministic-id";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { connectProxiedSocket, getProxyForUrl, wrapFetchForProxy } from "../utils/proxy";
import { createRequestDebugSession, isRequestDebugEnabled, type RequestDebugResponseLog } from "../utils/request-debug";
import { notifyProviderRetry, waitForRetry } from "../utils/retry-wait";
import { sanitizeSchemaForCursor, toolWireSchema } from "../utils/schema";
import { applyFinalizeResult } from "./assistant-stream";
import { formatConnectEndStreamError, hasRetryableCursorErrorDetail } from "./connect-error-detail";
import cursorDynamicToolsRuleHeader from "./cursor-dynamic-tools-rule.md" with { type: "text" };
import { CONNECT_END_STREAM_FLAG, ConnectFrameDecoder, frameConnectMessage } from "./connect-frame";
import mcpExternalHandoffMessage from "./cursor-external-tool-handoff.md" with { type: "text" };
import {
	buildMcpStateResult,
	buildNeutralHookResult,
	buildPiBashError,
	buildPiBashResult,
	buildPiEditError,
	buildPiEditRejected,
	buildPiEditResult,
	buildPiFindError,
	buildPiFindResult,
	buildPiGrepError,
	buildPiGrepResult,
	buildPiLsError,
	buildPiLsResult,
	buildPiReadError,
	buildPiReadResult,
	buildPiWriteError,
	buildPiWriteRejected,
	buildPiWriteResult,
	cursorExecReadPath,
	cursorRawReadPath,
	omitUndefinedArgs,
	piEscapeRegexLiteral,
	piGrepSkip,
	piJoinPath,
	piLimit,
	piLsPath,
	piReadDisplayPath,
	piReadPathHasRange,
	piTimeout,
	shellDeadlineSeconds,
} from "./cursor/exec-modern";
import type { ToolEffect } from "../tool-effects";
import { CursorExecOrder } from "./cursor/exec-order";
import {
	askQuestionRejected,
	askQuestionSuccess,
	cursorAskToolArgs,
	handleInteractionQuery,
	protoUnknownFields,
} from "./cursor/interaction-query";

export const CURSOR_API_URL = CURSOR_DEFAULT_BASE_URL;
export { CURSOR_CLIENT_VERSION };

/**
 * Caller headers this HTTP/2 request cannot carry: HTTP/1 connection headers HTTP/2 forbids, and the fields the request
 * sets itself (a caller copy in another casing would duplicate, not override, and node throws on all of them). `host`
 * would retarget `:authority`; `content-length` cannot describe a body streamed after the headers.
 */
const CURSOR_DROPPED_CALLER_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"transfer-encoding",
	"upgrade",
	"http2-settings",
	"content-type",
	"connect-protocol-version",
	"te",
	"authorization",
	"x-ghost-mode",
	"x-request-id",
	"x-cursor-client-version",
	"x-cursor-client-type",
	"host",
	"content-length",
]);

/** Reduce caller-supplied headers to what this HTTP/2 request can legally carry, lower-cased. */
function sanitizeCursorCallerHeaders(headers: Record<string, string> | undefined): Record<string, string> {
	const sanitized: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers ?? {})) {
		const field = name.toLowerCase();
		if (!field.startsWith(":") && !CURSOR_DROPPED_CALLER_HEADERS.has(field)) sanitized[field] = value;
	}
	return sanitized;
}

/**
 * Header the Cursor backend reads to limit a run's built-in toolset to the listed agent proto tool names: `ToolCall`
 * oneof field names, comma-joined, as Cursor's own SDK sends them for its `tools` option.
 */
const CURSOR_ALLOWED_TOOLS_HEADER = "x-cursor-agent-allowed-tools";

/**
 * The toolset of a run whose tools an external executor owns: MCP calls, and the MCP catalog lookup Cursor serves
 * itself.
 */
const CURSOR_EXTERNAL_EXECUTOR_ALLOWED_TOOLS = "mcp_tool_call,get_mcp_tools_tool_call";

interface CursorBridgedToolSpec {
	/** Cursor `ToolCall` oneof field names (`x-cursor-agent-allowed-tools`) bridged for this OMP tool. */
	readonly nativeTools: readonly string[];
	/** True when Cursor's native channel covers this OMP tool completely, so advertising it over MCP duplicates it. */
	readonly suppressMcp: boolean;
}

/**
 * Single source of truth for OMP tools bridged onto Cursor's native exec/hosted channel:
 * drives both `x-cursor-agent-allowed-tools` in direct mode and MCP suppression in `selectAdvertisedMcpTools`.
 */
const CURSOR_BRIDGED_TOOLS: Readonly<Record<string, CursorBridgedToolSpec>> = {
	bash: { nativeTools: ["shell_tool_call", "pi_bash_tool_call"], suppressMcp: true },
	read: {
		nativeTools: [
			"read_tool_call",
			"ls_tool_call",
			"pi_read_tool_call",
			"pi_ls_tool_call",
			"fetch_tool_call",
			"web_fetch_tool_call",
		],
		suppressMcp: true,
	},
	write: { nativeTools: ["edit_tool_call", "delete_tool_call", "pi_write_tool_call"], suppressMcp: true },
	delete: { nativeTools: ["delete_tool_call"], suppressMcp: true },
	ls: { nativeTools: ["ls_tool_call", "pi_ls_tool_call"], suppressMcp: true },
	grep: { nativeTools: ["grep_tool_call", "pi_grep_tool_call"], suppressMcp: true },
	todo: { nativeTools: ["update_todos_tool_call", "read_todos_tool_call"], suppressMcp: true },
	// Bridged when Cursor emits its native/Pi variant, while still advertised over MCP for full OMP semantics
	// (hashline `edit`, glob syntax `glob`, full `lsp` actions beyond diagnostics, hosted `web_fetch` SDK callers).
	edit: { nativeTools: ["edit_tool_call", "delete_tool_call", "pi_edit_tool_call"], suppressMcp: false },
	glob: { nativeTools: ["pi_find_tool_call"], suppressMcp: false },
	lsp: { nativeTools: ["read_lints_tool_call"], suppressMcp: false },
	web_fetch: { nativeTools: ["fetch_tool_call", "web_fetch_tool_call"], suppressMcp: false },
};

function getCursorBridgedTool(name: string): CursorBridgedToolSpec | undefined {
	return Object.hasOwn(CURSOR_BRIDGED_TOOLS, name) ? CURSOR_BRIDGED_TOOLS[name] : undefined;
}

/**
 * Value for `x-cursor-agent-allowed-tools`, or `undefined` when the caller supplied no tool list in direct mode.
 * Restricts Cursor's server-owned native tools to those the session actually granted and OMP bridges (preventing
 * read-only agents from seeing `Shell`/`StrReplace`/`Write`, stripping unhandled Cursor IDE tools, and stripping all
 * tools when `tools` is empty).
 */
export function buildCursorAllowedToolsHeader(
	tools: readonly Tool[] | undefined,
	mcpTools: readonly proto.McpToolDefinition[],
	externalToolExecutor: boolean,
	execHandlers?: Pick<CursorExecHandlers, "listMcpResources" | "readMcpResource">,
): string | undefined {
	if (externalToolExecutor) return CURSOR_EXTERNAL_EXECUTOR_ALLOWED_TOOLS;
	if (tools === undefined) return undefined;
	if (tools.length === 0) return "";
	const allowed = new Set<string>();
	for (const tool of tools) {
		const mapped = getCursorBridgedTool(tool.name)?.nativeTools;
		if (mapped) {
			for (const name of mapped) allowed.add(name);
		}
	}
	if (mcpTools.length > 0) {
		allowed.add("mcp_tool_call");
		allowed.add("get_mcp_tools_tool_call");
	}
	if (execHandlers?.listMcpResources) allowed.add("list_mcp_resources_tool_call");
	if (execHandlers?.readMcpResource) allowed.add("read_mcp_resource_tool_call");
	return [...allowed].join(",");
}

/**
 * How long a run that handed an external executor its calls stays parked, stream open and exec frames unanswered, for
 * the client's next request to bring the results (`CursorParkedRun`).
 */
const CURSOR_RELAY_IDLE_TIMEOUT_MS = 30 * 60_000;

/** `providerSessionState` entry holding the session's parked run. */
const CURSOR_RELAY_SESSION_STATE_KEY = "cursor-agent-relay";

/**
 * How long Cursor may stay quiet on held calls, without listing their step, before they are handed to the client
 * anyway: it can wait on one call's result before streaming the step's next call and its listing.
 */
const CURSOR_RELAY_QUIET_MS = 1_000;

const CURSOR_PROXY_TUNNEL_TIMEOUT_MS = 30_000;

/** Text for a recognised frame this client answers with its own typed error variant. */
const NOT_IMPLEMENTED_SUFFIX = "not implemented by this client";
/** Bare gRPC `resource_exhausted` end-streams (also inside a Connect error message). */
const RESOURCE_EXHAUSTED_PATTERN = /resource.?exhausted/i;
/** Model-resolution failures that can safely retry the exact discovery id before any server output. */
const CURSOR_MODEL_NOT_FOUND_PATTERN = /^(?:Connect error not_found:|gRPC error 5:)/i;
function isCursorModelNotFound(error: unknown): boolean {
	return (
		(error instanceof AIError.ProviderHttpError && error.code === "BAD_MODEL_NAME") ||
		(error instanceof Error && CURSOR_MODEL_NOT_FOUND_PATTERN.test(error.message))
	);
}

/**
 * Failures that, before any token, mean the wire conversation is poisoned rather than the account: a bare gRPC
 * `resource_exhausted` (#8345), or the structured PROVIDER_ERROR every resume of a turn cut mid-stream draws (#15830).
 */
function isCursorConversationRejected(error: unknown, message: string): boolean {
	return (
		(error instanceof AIError.ProviderHttpError && error.code === "PROVIDER_ERROR") ||
		RESOURCE_EXHAUSTED_PATTERN.test(message)
	);
}

const CURSOR_MAX_STREAM_RETRIES = 5;
const CURSOR_RETRY_BASE_DELAY_MS = 500;
const NOT_IMPLEMENTED = `Not implemented by this client`;

/**
 * Per-conversation checkpoint and the blob store its blob refs point into, kept in one entry so they are always evicted
 * together.
 */
interface CursorConversationEntry {
	state: proto.ConversationStateStructure | undefined;
	blobs: Map<string, Uint8Array>;
}
const CURSOR_CONVERSATION_CACHE_MAX = 128;
const cursorConversations = new LRUCache<string, CursorConversationEntry>({ max: CURSOR_CONVERSATION_CACHE_MAX });
const warnedCursorKimiK3ReplayMessages = new Set<string>();
/** Base conversation id → rotated wire id (#8345). */
const rotatedConversationIds = new Map<string, string>();
const successfulRotatedConversationIds = new Set<string>();
const freshRotatedConversationIds = new Set<string>();

export interface CursorOptions extends StreamOptions {
	customSystemPrompt?: string;
	conversationId?: string;
	execHandlers?: CursorExecHandlers;
	onToolResult?: CursorToolResultHandler;
	/** The caller's client runs every tool (auth-gateway). */
	externalToolExecutor?: boolean;
	/** Wire model id selected after thinking-effort routing (`resolveWireModelId`). */
	wireModelId?: string;
	/** Run transport. `auto` starts with HTTP/2 and falls back on failed ALPN negotiation or a TLS reset. */
	transport?: "auto" | "http2" | "http1";
	/**
	 * Keep the thinking text Cursor streams out of the stream and the message: each thinking block stays empty and
	 * still ends the tool round before it. This hides the thinking; it does not remove it from storage. Cursor's own
	 * turn records (`providerPayload.records`), which the session saves for replay, still hold the reasoning. Models
	 * with the `replays-cursor-thinking-from-content` catalog flag (Kimi K3) keep their thinking text.
	 */
	hideThinkingSummary?: boolean;
}

type CursorWireMode = "normalized" | "discovered";

interface CursorRetryContext {
	attempt: number;
	originalRequestId: string;
	requestIds: string[];
	checkpoint?: proto.ConversationStateStructure;
	checkpointHash?: string;
	noProgressResumes: number;
	output: AssistantMessage;
	/** Unset when the earlier attempt failed before its run started. */
	blockState?: BlockState;
	usageState?: UsageState;
	baseConversationId: string;
	conversationId: string;
	blobStore: Map<string, Uint8Array>;
	turnRecords: CursorTurnRecordState;
	firstTokenTime?: number;
	/** Output tokens a relayed run's earlier responses reported (`CursorRelayState.reportedOutput`). */
	relayReportedOutput?: number;
}

/** What one turn's server records stand for, as the turn sent it, across its retries. */
interface CursorTurnRecordState {
	/** Hash of the opening user message when the turn started. */
	userHash: number | bigint;
	/** The wire route of the turn's first request. */
	wireRoute: string | undefined;
	/** A retry went out on another route; its checkpoint mixes records from both. */
	mixedRoutes: boolean;
	/** Results the host stored for this turn's calls, by call id. */
	stored: Map<string, ToolResultMessage>;
	/** Hash of each result as the server saw it, taken before the host ran. */
	given: Map<string, number | bigint>;
	/**
	 * The turn parked for an external executor's results (`CursorParkedRun`), so it reached the client as several
	 * assistant messages and its records stand for all of them: none may be replayed from them.
	 */
	relayed: boolean;
}

/** An external executor's MCP call whose exec frame waits for the client's result. */
interface CursorHeldCall {
	execMsg: proto.ExecServerMessage;
	mcpCall: CursorMcpCall;
}

/** What a parked run takes over from the request that resumes it. */
interface CursorRelayResumption {
	context: Context;
	options: CursorOptions;
	stream: AssistantMessageEventStream;
	results: ReadonlyMap<string, ToolResultMessage>;
}

/** A run of an external executor (auth-gateway) parked between two requests of its client. */
interface CursorParkedRun extends ProviderSessionState {
	/** The run's continuation as this request's response, or `undefined` when the request does not continue it. */
	resume(
		model: Model<"cursor-agent">,
		context: Context,
		options: CursorOptions | undefined,
	): AssistantMessageEventStream | undefined;
}

/** A relayed run's bookkeeping for the step whose calls it is handing the client. */
interface CursorRelayState {
	/** The session's provider state, where the run parks. */
	readonly states: Map<string, ProviderSessionState>;
	/** MCP exec frames held unanswered, by call id. */
	readonly held: Map<string, CursorHeldCall>;
	/** `ToolRequestsListedUpdate.call_count`: every call the model made in the step. */
	listed: number | undefined;
	/** Calls of the step Cursor serves itself, which send no exec frame. */
	served: number;
	/** Calls of the step already answered in-band, before the step was listed. */
	answered: number;
	/** Hands the held calls off when Cursor goes quiet on them before listing the step. */
	quietTimer: NodeJS.Timeout | undefined;
	/** Settles once Cursor waits on the held calls. */
	handedOff: PromiseWithResolvers<"handedOff">;
	/** Frames that arrived while parked, for the response that resumes the run. */
	backlog: proto.AgentServerMessage[] | undefined;
	/** Output tokens the run's earlier responses already reported. */
	reportedOutput: number;
	/** The run's `TurnEndedUpdate` counted its output tokens, which span every response. */
	turnOutputReported: boolean;
}

interface CursorStreamTiming {
	startTime: number;
	timestamp: number;
	retry?: CursorRetryContext;
	transport?: "http2" | "http1";
}

interface CursorRequestState {
	conversationId: string;
	blobStore: Map<string, Uint8Array>;
	conversationState?: proto.ConversationStateStructure;
	resume?: boolean;
}

interface CursorGrpcRequest {
	requestBytes: Uint8Array;
	blobStore: Map<string, Uint8Array>;
	conversationState: proto.ConversationStateStructure;
}

interface CursorTransportRequest extends CursorGrpcRequest {
	/** Exact discovery id eligible for a retry because the normalized effort payload was serialized unchanged. */
	fallbackWireModelId?: string;
	/** The wire route this request selected; server records replay only on it. */
	wireRoute: string;
}

function log(type: string, subtype?: string, data?: unknown): void {
	if (!$env.DEBUG_CURSOR) return;
	const normalizedData = data ? decodeLogData(data) : data;
	const verbose = $env.DEBUG_CURSOR === "2" || $env.DEBUG_CURSOR === "verbose";
	logger.debug(`cursor: ${type}${subtype ? `: ${subtype}` : ""}`, {
		...(verbose && normalizedData ? { data: normalizedData } : undefined),
	});
	const logPath = $env.DEBUG_CURSOR_LOG;
	if (!logPath) return;
	const entry = { ts: Date.now(), type, subtype, data: normalizedData };
	// Debug log failures are ignored.
	void (async () => fs.appendFile(logPath, `${JSON.stringify(entry, debugReplacer)}\n`))().catch(() => {});
}

class ConnectEndStreamError extends AIError.ProviderResponseError {
	readonly diagnosticMessage: string;

	constructor(classificationMessage: string, diagnosticMessage: string) {
		super(classificationMessage, { kind: "envelope" });
		this.diagnosticMessage = diagnosticMessage;
	}
}

/** HTTP status each structured Cursor error code maps to; unlisted codes are 503 when retryable, else 400. */
const CURSOR_ERROR_STATUS = new Map<number, number>(
	Object.entries({
		401: [1, 2, 3, 11, 12, 18, 38, 42, 65],
		403: [4, 23, 46, 47, 48, 49, 54, 58, 64],
		404: [5, 6, 33, 39, 61],
		413: [20, 43],
		429: [7, 8, 9, 10, 14, 22, 28, 34, 35, 41, 44, 45, 50, 51],
	}).flatMap(([status, codes]) => codes.map(code => [code, Number(status)] as const)),
);

const CURSOR_RETRYABLE_ERROR_CODES = new Set([13, 25, 55, 56, 57, 59, 63]);

/** Classify the first decodable `aiserver.v1.ErrorDetails` entry of a Connect error. */
function classifyCursorStructuredError(error: Record<string, unknown>): Error | undefined {
	if (!Array.isArray(error.details)) return undefined;
	for (const entry of error.details) {
		if (!isRecord(entry)) continue;
		if (entry.type !== "aiserver.v1.ErrorDetails" && entry.type !== "type.googleapis.com/aiserver.v1.ErrorDetails") {
			continue;
		}
		const encoded = entry.value;
		if (typeof encoded !== "string" || encoded.length === 0) continue;
		let detail: proto.ErrorDetails;
		try {
			detail = fromBinary(proto.ErrorDetailsSchema, Uint8Array.from(Buffer.from(encoded, "base64")));
		} catch {
			continue;
		}
		const code = detail.error;
		const name = proto.CursorError[code]?.slice("ERROR_".length) ?? `ERROR_${code}`;
		const parts = [detail.details?.title.trim(), detail.details?.detail.trim()].filter(Boolean);
		const fullMessage = `Cursor ${name}: ${parts.join(": ") || name}`;
		if (code === 21) return new AIError.AbortError(fullMessage);
		const retryable = detail.details?.isRetryable ?? CURSOR_RETRYABLE_ERROR_CODES.has(code);
		const status = CURSOR_ERROR_STATUS.get(code) ?? (retryable ? 503 : 400);
		return new AIError.ProviderHttpError(fullMessage, status, { code: name });
	}
	return undefined;
}

/** Classify a Connect error object (`{ code, message, details }`). */
function classifyConnectError(error: Record<string, unknown>): Error {
	const structured = classifyCursorStructuredError(error);
	if (structured) return structured;
	const code = typeof error.code === "string" ? error.code : "unknown";
	const message = typeof error.message === "string" ? error.message : "Unknown error";
	const endStreamError = new ConnectEndStreamError(
		`Connect error ${code}: ${message}`,
		formatConnectEndStreamError(error),
	);
	// Without a decodable binary detail, Cursor's retry verdict survives only in the detail's debug JSON; the
	// classification text drops it, so carry it as a structured flag.
	if (hasRetryableCursorErrorDetail(error.details)) {
		AIError.attach(endStreamError, AIError.create(AIError.Flag.Transient));
	}
	return endStreamError;
}

function parseConnectEndStream(data: Uint8Array): Error | null {
	try {
		const error = JSON.parse(new TextDecoder().decode(data))?.error;
		return isRecord(error) ? classifyConnectError(error) : null;
	} catch {
		return new AIError.ProviderResponseError("Failed to parse Connect end stream", { kind: "envelope" });
	}
}

interface CursorMessageWriter {
	write(frame: Uint8Array): void;
}

/** What a run's response delivers; registered once, right after the transport is created. */
interface CursorRunEvents {
	response(headers: http2.IncomingHttpHeaders): void;
	data(chunk: Buffer): void;
	trailers(trailers: http2.IncomingHttpHeaders): void;
	end(): void;
	error(error: unknown): void;
}

interface CursorRunTransport extends CursorMessageWriter {
	readonly closed: boolean;
	close(): void;
	/** Stop sending after the server's end frame; later writes are dropped. */
	end(): void;
	listen(events: CursorRunEvents): void;
}

function wrapHttp2RunTransport(request: http2.ClientHttp2Stream): CursorRunTransport {
	return {
		get closed() {
			return request.closed;
		},
		write(frame) {
			if (!request.writableEnded) request.write(frame);
		},
		close() {
			request.close();
		},
		end() {
			if (!request.writableEnded) request.end();
		},
		listen(events) {
			request.on("response", events.response);
			request.on("data", events.data);
			request.on("trailers", events.trailers);
			request.on("end", events.end);
			request.on("error", events.error);
		},
	};
}

interface CursorHttp1RunTransportOptions {
	baseUrl: string;
	headers: Record<string, string>;
	requestId: string;
	signal?: AbortSignal;
}

interface CursorPendingAppend {
	seqno: bigint;
	data: Uint8Array;
}

const CURSOR_HTTP1_APPEND_CONCURRENCY = 16;
const CURSOR_HTTP1_APPEND_BASE_TIMEOUT_MS = 60_000;
const CURSOR_HTTP1_APPEND_BYTES_PER_SECOND = 128 * 1024;

function readConnectFrameMessage(frame: Uint8Array): Uint8Array {
	if (
		frame.length < 5 ||
		new DataView(frame.buffer, frame.byteOffset).getUint32(1, false) !== frame.length - 5 ||
		(frame[0] & CONNECT_END_STREAM_FLAG) !== 0
	) {
		throw new AIError.ProviderResponseError("Cursor emitted an invalid Connect request frame", { kind: "envelope" });
	}
	return frame.subarray(5);
}

function createHttp1RunTransport(options: CursorHttp1RunTransportOptions): CursorRunTransport {
	const abortController = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, abortController.signal]) : abortController.signal;
	const fetchImpl = wrapFetchForProxy(globalThis.fetch, "cursor");
	const requestId = create(proto.BidiRequestIdSchema, { requestId: options.requestId });
	const pendingAppends: CursorPendingAppend[] = [];
	let appendSeqno = 0n;
	let activeAppends = 0;
	let closed = false;
	let ended = false;
	let events: CursorRunEvents | undefined;

	const fail = (error: unknown): void => {
		if (closed) return;
		closed = true;
		pendingAppends.length = 0;
		abortController.abort(error);
		events?.error(error);
	};

	// BidiAppend is a unary RPC: the body is one unframed message and a failure is a non-2xx status carrying a Connect
	// error JSON (the service answers 415 to the streaming `application/connect+proto` envelope RunSSE uses).
	const sendAppend = async (append: CursorPendingAppend): Promise<void> => {
		const body = create(proto.BidiAppendRequestSchema, {
			requestId,
			appendSeqno: append.seqno,
			dataBinary: append.data,
		});
		const timeoutMs =
			CURSOR_HTTP1_APPEND_BASE_TIMEOUT_MS +
			Math.ceil(append.data.byteLength / CURSOR_HTTP1_APPEND_BYTES_PER_SECOND) * 1_000;
		const response = await fetchImpl(new URL(CURSOR_BIDI_APPEND_PATH, options.baseUrl), {
			method: "POST",
			headers: { ...options.headers, "content-type": "application/proto" },
			body: toBinary(proto.BidiAppendRequestSchema, body),
			signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
		});
		if (response.ok) {
			await response.body?.cancel();
			return;
		}
		const error = await response.json().catch(() => undefined);
		throw isRecord(error)
			? classifyConnectError(error)
			: new AIError.ProviderHttpError(`Cursor BidiAppend failed with HTTP ${response.status}`, response.status);
	};

	const pumpAppends = (): void => {
		while (!closed && activeAppends < CURSOR_HTTP1_APPEND_CONCURRENCY) {
			const append = pendingAppends.shift();
			if (!append) return;
			activeAppends++;
			void sendAppend(append)
				.catch(fail)
				.finally(() => {
					activeAppends--;
					pumpAppends();
				});
		}
	};

	const run = async (): Promise<void> => {
		try {
			const response = await fetchImpl(new URL(CURSOR_RUN_SSE_PATH, options.baseUrl), {
				method: "POST",
				headers: options.headers,
				body: frameConnectMessage(toBinary(proto.BidiRequestIdSchema, requestId)),
				signal,
			});
			const responseHeaders: http2.IncomingHttpHeaders = { ":status": String(response.status) };
			response.headers.forEach((value, name) => {
				responseHeaders[name] = value;
			});
			events?.response(responseHeaders);
			if (!response.ok) {
				throw new AIError.ProviderHttpError(`Cursor RunSSE failed with HTTP ${response.status}`, response.status);
			}
			if (!response.body) {
				throw new AIError.ProviderResponseError("Cursor RunSSE returned no response body", {
					kind: "incomplete-stream",
				});
			}
			for await (const chunk of response.body) {
				if (closed) return;
				events?.data(Buffer.from(chunk));
			}
			if (closed) return;
			closed = true;
			events?.end();
		} catch (error) {
			fail(error);
		}
	};
	void run();
	return {
		get closed() {
			return closed;
		},
		write(frame) {
			if (closed || ended) return;
			pendingAppends.push({ seqno: appendSeqno++, data: readConnectFrameMessage(frame) });
			pumpAppends();
		},
		close() {
			// A local close is still the stream's terminal event: `run()` swallows the abort it causes.
			if (closed) return;
			closed = true;
			pendingAppends.length = 0;
			abortController.abort();
			events?.end();
		},
		end() {
			// RunSSE's request body is already complete; appends are separate unary calls, so ending just stops new ones.
			ended = true;
			pendingAppends.length = 0;
		},
		listen(listeners) {
			events = listeners;
		},
	};
}

function errorCodeAndMessage(error: unknown): { code: unknown; message: string } {
	const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
	return { code, message: errorMessage(error) };
}

function isH2NotSupported(error: unknown): boolean {
	const { code, message } = errorCodeAndMessage(error);
	return code === "ERR_HTTP2_ERROR" && /h2 is not supported/i.test(message);
}

function isHttp2AlpnRejected(error: unknown): boolean {
	return (
		isH2NotSupported(error) ||
		/Cursor run transport could not negotiate HTTP\/2/i.test(errorCodeAndMessage(error).message)
	);
}

function isHttp2Unavailable(error: unknown): boolean {
	const { code, message } = errorCodeAndMessage(error);
	const tlsReset = code === "ECONNRESET" && /disconnected before secure TLS connection was established/i.test(message);
	return tlsReset || isHttp2AlpnRejected(error);
}

const http2Unavailable = new LRUCache<string, true>({ max: 32, ttl: 10 * 60_000 });

/** Maps an opaque HTTP/2 negotiation failure into an actionable error. */
export function mapH2TransportError(error: unknown, baseUrl: string): unknown {
	if (!isH2NotSupported(error)) return error;
	return new AIError.ProviderResponseError(
		`Cursor run transport could not negotiate HTTP/2 with ${baseUrl}: "h2 is not supported". ` +
			"The TLS handshake did not negotiate h2 via ALPN, typically because a TLS-intercepting proxy " +
			"stripped ALPN. Use Cursor transport mode auto or http1 so the official RunSSE/BidiAppend path can run.",
		{ provider: "cursor", kind: "runtime", cause: error },
	);
}

function debugReplacer(key: string, value: unknown): unknown {
	if (typeof value === "bigint") return value.toString();
	const bytes = extractLogBytes(value);
	if (!bytes) return value;
	if (!key.endsWith("Id") && !key.endsWith("_id")) {
		try {
			const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			if (/^[\x20-\x7E\s]*$/.test(text)) return text;
		} catch {}
	}
	return Buffer.from(bytes).toString("hex");
}

function extractLogBytes(value: unknown): Uint8Array | null {
	if (value instanceof Uint8Array) return value;
	if (isRecord(value) && value.type === "Buffer" && Array.isArray(value.data)) return new Uint8Array(value.data);
	return null;
}

/** Drop `agent.v1` tags except on nested McpToolCall args, and decode MCP argument bytes. */
function decodeLogData(value: unknown, context?: "mcpCallArgs" | "mcpArgMap"): unknown {
	if (!value || typeof value !== "object" || value instanceof Uint8Array) return value;
	if (Array.isArray(value)) return value.map(entry => decodeLogData(entry));
	const record = value as Record<string, unknown>;
	const typeName = record.$typeName;
	const stripTypeName = !context && typeof typeName === "string" && typeName.startsWith("agent.v1.");
	const decoded: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(record)) {
		if (key === "$typeName" && stripTypeName) continue;
		if (key === "args" && typeName === "agent.v1.McpToolCall") decoded[key] = decodeLogData(entry, "mcpCallArgs");
		else if (key === "args" && (context === "mcpCallArgs" || typeName === "agent.v1.McpArgs"))
			decoded[key] = decodeLogData(entry, "mcpArgMap");
		else {
			const bytes = context === "mcpArgMap" ? extractLogBytes(entry) : null;
			decoded[key] = bytes ? decodeMcpArgValue(bytes) : decodeLogData(entry);
		}
	}
	return decoded;
}

/** The assistant message one response of a Cursor run fills. */
function createCursorOutput(model: Model<"cursor-agent">, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "cursor-agent" as Api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

function streamCursorWithWireMode(
	model: Model<"cursor-agent">,
	context: Context,
	options: CursorOptions | undefined,
	wireMode: CursorWireMode,
	timing?: CursorStreamTiming,
): AssistantMessageEventStream {
	// A relayed run outlives its first response: `context`, `options`, `stream` and `output` (and the response timings)
	// belong to the request currently receiving it, and move to the request that resumes it (`CursorParkedRun`).
	let stream = new AssistantMessageEventStream();

	(async () => {
		const retryContext = timing?.retry;
		const transportMode =
			timing?.transport ??
			(options?.transport === "http1" ||
			(options?.transport !== "http2" && http2Unavailable.get(model.baseUrl || CURSOR_API_URL))
				? "http1"
				: "http2");
		let startTime = timing?.startTime ?? performance.now();
		let firstTokenTime = retryContext?.firstTokenTime;

		let output = retryContext?.output ?? createCursorOutput(model, timing?.timestamp ?? Date.now());

		// Declared outside the `try` because BOTH exits must drain it: an exec handler decoded from the last chunk can
		// still be running when the transport fails, and the error path finalizes the synthesized call just like the
		// success path does.
		const inFlightDispatches = new Set<Promise<void>>();
		// Aborted once the transport is aborted, fails or ends, so a handler waiting on the user cannot outlive it.
		const transportDone = new AbortController();
		// A dispatch can spawn another (a handler that decodes a nested frame), so re-check rather than awaiting one
		// snapshot.
		const drainInFlightDispatches = async (): Promise<void> => {
			const signal = options?.signal;
			if (!signal) {
				while (inFlightDispatches.size > 0) await Promise.all(inFlightDispatches);
				return;
			}
			if (inFlightDispatches.size === 0 || signal.aborted) return;
			const { promise: aborted, resolve } = Promise.withResolvers<void>();
			const onAbort = (): void => resolve();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				while (inFlightDispatches.size > 0 && !signal.aborted) {
					await Promise.race([Promise.all(inFlightDispatches), aborted]);
				}
			} finally {
				// The request signal outlives this stream (it spans the agent's tool loop); a lingering listener would pin
				// this request's whole scope.
				signal.removeEventListener("abort", onAbort);
			}
		};

		let h2Client: http2.ClientHttp2Session | null = null;
		let runTransport: CursorRunTransport | null = null;
		let heartbeatTimer: NodeJS.Timeout | null = null;
		let debugResponseLogPromise: Promise<RequestDebugResponseLog | undefined> | undefined;
		const h2Completion = Promise.withResolvers<void>();
		let h2Settled = false;
		let sawTurnEnded = false;
		// After the final step's `stepCompleted`, only a repeat checkpoint and the `turnEnded` usage frame follow.
		let stepCompletedIsLatest = false;
		let endStreamError: Error | null = null;
		let progressVersion = 0;
		let latestCheckpointProgressVersion = -1;
		let latestCheckpoint: proto.ConversationStateStructure | undefined;
		let latestCheckpointTerminal = false;
		// Whether the latest checkpoint covers everything the turn produced: only such a checkpoint's records may stand
		// for the completed turn, since a stale one would replay a partial turn under the full turn's digest.
		let checkpointCoversTurn = false;
		// Blocks the discovered-id retry once the turn produced observable output or ran a side effect (streamed
		// content/tool call, exec bridge, permission reply).
		let sawProgressOrSideEffect = false;
		// Reachable from the catch: a stream that dies mid-turn must still close and pair the blocks it left open, and
		// `state` itself is scoped to the try below.
		let openBlockState: BlockState | undefined;
		const settleH2 = (error?: unknown): void => {
			if (h2Settled) return;
			h2Settled = true;
			if (error !== undefined || endStreamError) {
				if (sawTurnEnded && latestCheckpointTerminal) {
					h2Completion.resolve();
				} else {
					h2Completion.reject(error ?? endStreamError);
				}
				return;
			}
			if (!sawTurnEnded) {
				// A stream cut after the final step lost only usage and a repeat checkpoint, so the turn is complete.
				if (
					stepCompletedIsLatest &&
					output.content.at(-1)?.type === "text" &&
					openBlockState?.currentToolCall === null &&
					openBlockState.openToolCalls.size === 0
				) {
					logger.debug("cursor stream ended after stepCompleted without turnEnded", { model: model.id });
					h2Completion.resolve();
					return;
				}
				h2Completion.reject(
					new AIError.ProviderResponseError("Cursor stream ended before turnEnded", {
						kind: "incomplete-stream",
					}),
				);
				return;
			}
			h2Completion.resolve();
		};

		// Hoisted out of the try block: the #8345 rotation in the catch path needs both ids, and the catch block cannot
		// see try-scoped consts.
		let baseConversationId: string | undefined;
		let conversationId: string | undefined;
		let usageState: UsageState | undefined;
		let serializedFallbackWireModelId: string | undefined;
		let activeBlobStore: Map<string, Uint8Array> | undefined;
		let originalRequestId: string | undefined;
		// Every request id this turn has sent: the server stamps its user record with whichever request opened the run a
		// checkpoint continues.
		let turnRequestIds = retryContext?.requestIds ?? [];
		// Removed in `finally`: the request signal outlives this stream, and a listener left on it would retain this
		// request's scope (request bytes, output, blob store) until the caller's whole prompt ends.
		let onTransportAbort: (() => void) | undefined;
		// A call without conversation/session id mints a one-off conversation that no later request can address; its
		// cache entries are released at the end.
		const ephemeralConversation =
			!retryContext && options?.conversationId === undefined && options?.sessionId === undefined;
		// Whether an earlier request already opened this conversation.
		let knownConversation = retryContext !== undefined;
		// The turn's server records stand for the opening user message and tool results as the server saw them; they are
		// captured only while what the host keeps still matches.
		const turnRecords: CursorTurnRecordState = retryContext?.turnRecords ?? {
			userHash: hashCursorUserMessage(context.messages[findLastUserMessageIndex(context.messages)]),
			wireRoute: undefined,
			mixedRoutes: false,
			stored: new Map(),
			given: new Map(),
			relayed: false,
		};
		const hostOnToolResult = options?.onToolResult;
		const onToolResult: CursorToolResultHandler | undefined = hostOnToolResult
			? result => {
					turnRecords.given.set(result.toolCallId, hashCursorToolResult(result));
					const persisted = (async () => {
						const stored = (await hostOnToolResult(result)) ?? result;
						turnRecords.stored.set(stored.toolCallId, stored);
						return stored;
					})();
					const settled = persisted.then(
						() => {},
						() => {},
					);
					inFlightDispatches.add(settled);
					void settled.finally(() => inFlightDispatches.delete(settled));
					return persisted;
				}
			: undefined;
		// An external executor's run parks between its client's requests when the session can hold it
		// (`CursorParkedRun`).
		const relay: CursorRelayState | undefined =
			options?.externalToolExecutor && options.providerSessionState && transportMode === "http2"
				? {
						states: options.providerSessionState,
						held: new Map(),
						listed: undefined,
						served: 0,
						answered: 0,
						quietTimer: undefined,
						handedOff: Promise.withResolvers(),
						backlog: undefined,
						reportedOutput: retryContext?.relayReportedOutput ?? 0,
						turnOutputReported: false,
					}
				: undefined;
		const stampTiming = (): void => {
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
		};
		const stopTransport = (): void => {
			clearInterval(heartbeatTimer ?? undefined);
			heartbeatTimer = null;
			runTransport?.close();
			h2Client?.close();
		};
		// A step is listed once its calls have streamed.
		const handOffWhenListed = (): void => {
			if (!relay) return;
			clearTimeout(relay.quietTimer);
			relay.quietTimer = undefined;
			if (relay.listed !== undefined && relay.held.size + relay.served + relay.answered >= relay.listed) {
				if (relay.held.size > 0) {
					relay.handedOff.resolve("handedOff");
					return;
				}
				// Cursor served the whole step itself.
				relay.listed = undefined;
				relay.served = 0;
				relay.answered = 0;
			}
			if (relay.held.size > 0) {
				const { handedOff } = relay;
				relay.quietTimer = setTimeout(() => handedOff.resolve("handedOff"), CURSOR_RELAY_QUIET_MS);
			}
		};
		try {
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new AIError.MissingApiKeyError(undefined, "Cursor API key (access token) is required");
			}

			baseConversationId =
				retryContext?.baseConversationId ?? options?.conversationId ?? options?.sessionId ?? crypto.randomUUID();
			conversationId =
				retryContext?.conversationId ?? rotatedConversationIds.get(baseConversationId) ?? baseConversationId;
			// A freshly rotated id rebuilds from `context` alone: a mid-turn checkpoint cached under it would carry
			// pendingToolCalls that re-poison the new conversation.
			const rotatedFresh = retryContext ? false : freshRotatedConversationIds.has(conversationId);
			const cachedConversation = cursorConversations.get(conversationId);
			if (cachedConversation) knownConversation = true;
			activeBlobStore = retryContext?.blobStore ?? cachedConversation?.blobs ?? new Map<string, Uint8Array>();
			const blobStore = activeBlobStore;
			const conversationEntry: CursorConversationEntry = { state: cachedConversation?.state, blobs: blobStore };
			cursorConversations.set(conversationId, conversationEntry);
			const cachedState = retryContext?.checkpoint ?? (rotatedFresh ? undefined : cachedConversation?.state);
			const builtRequest = await buildGrpcRequestForWireMode(
				model,
				context,
				options,
				{
					conversationId,
					blobStore,
					conversationState: cachedState,
					resume: retryContext?.checkpoint !== undefined,
				},
				wireMode,
			);
			const { requestBytes, conversationState } = builtRequest;
			serializedFallbackWireModelId = builtRequest.fallbackWireModelId;
			// A retry resumes the checkpoint its earlier requests wrote, so every request of the turn must share the first
			// one's route.
			turnRecords.wireRoute ??= builtRequest.wireRoute;
			if (builtRequest.wireRoute !== turnRecords.wireRoute) turnRecords.mixedRoutes = true;
			conversationEntry.state = conversationState;
			const requestContextTools = buildMcpToolDefinitions(
				context.tools,
				model.requiresCursorToolSchemaProjection === true,
				options?.externalToolExecutor === true,
			);
			const dynamicToolsRule = buildCursorDynamicToolsRule(
				context.tools,
				model.requiresCursorToolSchemaProjection === true,
				options?.externalToolExecutor === true,
			);
			const requestContextRules = buildCursorRequestContextRules(
				context.systemPrompt,
				dynamicToolsRule ? [dynamicToolsRule] : undefined,
			);
			const allowedToolsHeader = buildCursorAllowedToolsHeader(
				context.tools,
				requestContextTools,
				options?.externalToolExecutor === true,
				options?.execHandlers,
			);

			const baseUrl = model.baseUrl || CURSOR_API_URL;
			const requestPath = transportMode === "http2" ? CURSOR_RUN_PATH : CURSOR_RUN_SSE_PATH;
			const requestId = crypto.randomUUID();
			originalRequestId = retryContext?.originalRequestId ?? requestId;
			turnRequestIds = [...turnRequestIds, requestId];
			const callerHeaders = sanitizeCursorCallerHeaders(options?.headers);
			const sharedRequestHeaders = {
				...callerHeaders,
				...cursorClientHeaders(apiKey, {
					clientVersion: CURSOR_CLIENT_VERSION,
					contentType: "application/connect+proto",
				}),
				"connect-protocol-version": "1",
				"x-request-id": requestId,
				...(retryContext ? { "x-original-request-id": originalRequestId } : undefined),
				...(allowedToolsHeader !== undefined ? { [CURSOR_ALLOWED_TOOLS_HEADER]: allowedToolsHeader } : undefined),
			};
			const requestHeaders =
				transportMode === "http2"
					? {
							":method": "POST",
							":path": requestPath,
							...sharedRequestHeaders,
							te: "trailers",
						}
					: {
							...sharedRequestHeaders,
							"x-cursor-streaming": "true",
						};
			const debugSession = isRequestDebugEnabled()
				? await createRequestDebugSession({
						protocol: transportMode,
						method: "POST",
						url: new URL(requestPath, baseUrl).toString(),
						headers: requestHeaders,
						bodyBase64: Buffer.from(requestBytes).toString("base64"),
					})
				: undefined;

			// Before connecting: the RunSSE fallback for a failed connect does not push its own start.
			if (!retryContext) stream.push({ type: "start", partial: output });
			if (transportMode === "http2") {
				const proxyUrl = getProxyForUrl(model.provider, new URL(baseUrl));
				let client: http2.ClientHttp2Session;
				if (proxyUrl) {
					const tlsSocket = await connectProxiedSocket(proxyUrl, baseUrl, {
						signal: options?.signal,
						timeoutMs: CURSOR_PROXY_TUNNEL_TIMEOUT_MS,
					});
					client = http2.connect(baseUrl, {
						createConnection: () => tlsSocket,
					});
				} else {
					client = http2.connect(baseUrl);
				}
				h2Client = client;
				client.on("error", error => settleH2(mapH2TransportError(error, baseUrl)));
				runTransport = wrapHttp2RunTransport(client.request(requestHeaders));
			} else {
				runTransport = createHttp1RunTransport({
					baseUrl,
					headers: requestHeaders,
					requestId,
					signal: options?.signal,
				});
			}

			const frameDecoder = new ConnectFrameDecoder();
			const previousState = retryContext?.blockState;
			const handedOffToolCallIds = previousState?.handedOffToolCallIds ?? new Set<string>();
			usageState = retryContext?.usageState ?? { sawTokenDelta: false };

			const state: BlockState = {
				currentTextBlock: previousState?.currentTextBlock ?? null,
				currentThinkingBlock: previousState?.currentThinkingBlock ?? null,
				currentToolCall: previousState?.currentToolCall ?? null,
				openToolCalls: previousState?.openToolCalls ?? new Map<string, ToolCallState>(),
				resolvedMcpToolCallIds: previousState?.resolvedMcpToolCallIds ?? new Set<string>(),
				handedOffToolCallIds,
				unheldExternalCalls: previousState?.unheldExternalCalls ?? (relay ? new Map() : undefined),
				// A relayed run takes the options of the request that resumes it.
				get omitThinking() {
					return options?.hideThinkingSummary === true && model.replaysCursorThinkingFromContent !== true;
				},
				get firstTokenTime() {
					return firstTokenTime;
				},
				setTextBlock: b => {
					state.currentTextBlock = b;
				},
				setThinkingBlock: b => {
					state.currentThinkingBlock = b;
				},
				setToolCall: t => {
					state.currentToolCall = t;
				},
				setFirstTokenTime: () => {
					if (!firstTokenTime) firstTokenTime = performance.now();
				},
				onTodoSnapshot: options?.execHandlers?.todoSync?.bind(options.execHandlers),
				onEditSettled: options?.execHandlers?.editSettled?.bind(options.execHandlers),
				onToolResult,
				execOrder: new CursorExecOrder(),
				holdExternalCall: relay
					? (execMsg, mcpCall) => {
							relay.held.set(mcpCall.toolCallId, { execMsg, mcpCall });
							handOffWhenListed();
						}
					: undefined,
			};
			openBlockState = state;

			const onConversationCheckpoint = (checkpoint: proto.ConversationStateStructure) => {
				conversationEntry.state = checkpoint;
				cursorConversations.set(conversationId!, conversationEntry);
			};

			// Client replies that carry a local result (exec output, exec control, interaction-query answers) advance the
			// turn past any checkpoint the server sent before them: resuming from that checkpoint re-issues the call and
			// runs the handler twice.
			const resultTransport = runTransport;
			const resultWriter: CursorMessageWriter = {
				write(frame) {
					progressVersion++;
					checkpointCoversTurn = false;
					resultTransport.write(frame);
				},
			};

			// Dispatch is fire-and-forget so the socket keeps draining while a handler runs, but the promise is tracked:
			// `done` must not be pushed while an exec handler is still resolving, or the Agent drains its Cursor result
			// buffer before the handler reserved its entry and the call is left unpaired.
			const dispatchServerMessage = (serverMessage: proto.AgentServerMessage): void => {
				// A relayed run keeps count of the step it is handing off as each frame reaches the response: on arrival,
				// or when the run resumes for a frame that arrived while it was parked.
				const interaction =
					serverMessage.message.case === "interactionUpdate" ? serverMessage.message.value : undefined;
				if (relay && interaction) {
					if (interaction.message.case === "toolRequestsListed") {
						relay.listed = interaction.message.value.callCount;
						handOffWhenListed();
					} else if (
						interaction.message.case === "toolCallStarted" &&
						interaction.message.value.toolCall !== undefined &&
						!selectMcpCall(interaction.message.value.toolCall)
					) {
						relay.served++;
						handOffWhenListed();
					} else if (interaction.message.case === "turnEnded") {
						relay.turnOutputReported = (interaction.message.value.outputTokens ?? 0n) > 0n;
					} else if (interaction.message.case !== "heartbeat" && relay.quietTimer !== undefined) {
						// Cursor is still streaming the step: not waiting on the held calls yet.
						handOffWhenListed();
					}
				}
				const dispatch = handleServerMessage(
					serverMessage,
					output,
					stream,
					state,
					blobStore,
					serverMessage.message.case === "kvServerMessage" ? runTransport! : resultWriter,
					options?.execHandlers,
					onToolResult,
					usageState!,
					requestContextTools,
					requestContextRules,
					onConversationCheckpoint,
					options?.externalToolExecutor,
					// A question waits on the user, so it must also close when the transport ends.
					serverMessage.message.case === "interactionQuery" ? transportDone.signal : options?.signal,
				).catch(error => {
					log("error", "handleServerMessage", { error: String(error) });
				});
				inFlightDispatches.add(dispatch);
				void dispatch.finally(() => inFlightDispatches.delete(dispatch));
			};

			const handleFrame = (messageBytes: Uint8Array): void => {
				const serverMessage = fromBinary(proto.AgentServerMessageSchema, messageBytes);
				const msgCase = serverMessage.message.case;
				const interactionCase =
					msgCase === "interactionUpdate" ? serverMessage.message.value.message?.case : undefined;
				const heartbeat = interactionCase === "heartbeat";
				const kv = msgCase === "kvServerMessage";
				// Every frame but a keepalive is progress or a side effect that must block the discovered-id retry.
				if (!heartbeat) {
					sawProgressOrSideEffect = true;
					progressVersion++;
				}
				if (interactionCase === "stepCompleted") stepCompletedIsLatest = true;
				else if (!heartbeat && !kv && msgCase !== "conversationCheckpointUpdate") stepCompletedIsLatest = false;
				if (msgCase === "conversationCheckpointUpdate") {
					latestCheckpoint = serverMessage.message.value;
					latestCheckpointProgressVersion = progressVersion;
					latestCheckpointTerminal = sawTurnEnded;
					checkpointCoversTurn = true;
					onConversationCheckpoint(latestCheckpoint);
				} else if (
					// Blob traffic, keepalives, usage and step/turn ends add nothing the turn's records hold.
					!kv &&
					!heartbeat &&
					interactionCase !== "tokenDelta" &&
					interactionCase !== "stepCompleted" &&
					interactionCase !== "turnEnded"
				) {
					checkpointCoversTurn = false;
				}
				// A parked run's response has ended: what Cursor sends meanwhile belongs to the response that resumes it.
				if (relay?.backlog && !kv && !heartbeat) relay.backlog.push(serverMessage);
				else dispatchServerMessage(serverMessage);
				// Application completion is not protocol success; wait for a clean transport end.
				if (interactionCase === "turnEnded") sawTurnEnded = true;
			};

			const closeDebugLog = async (): Promise<void> => {
				await (await debugResponseLogPromise)?.close();
			};

			runTransport.listen({
				response: headers => {
					const protocol = transportMode === "http2" ? "HTTP/2" : "HTTP/1.1";
					debugResponseLogPromise = debugSession?.openResponseLog(
						`${protocol} ${headers[":status"] ?? ""}`.trim(),
						headers,
					);
				},
				data: chunk => {
					void debugResponseLogPromise?.then(log => log?.write(chunk));
					for (const { flags, payload } of frameDecoder.decode(chunk)) {
						if (flags & CONNECT_END_STREAM_FLAG) {
							// The end frame is the server's last message.
							const endError = parseConnectEndStream(payload);
							if (endError) {
								endStreamError = endError;
								runTransport?.close();
							} else {
								runTransport?.end();
							}
							continue;
						}
						try {
							handleFrame(payload);
						} catch (e) {
							log("error", "parseServerMessage", { error: String(e) });
						}
					}
				},
				trailers: trailers => {
					const status = trailers["grpc-status"];
					if (status && status !== "0" && !endStreamError) {
						endStreamError = new AIError.ProviderResponseError(
							`gRPC error ${status}: ${decodeURIComponent(String(trailers["grpc-message"] || ""))}`,
							{ kind: "envelope" },
						);
					}
				},
				end: () => {
					// The abort listener closes the transport, which ends it; that end must settle as the caller's abort.
					const abortError = options?.signal?.aborted ? new AIError.AbortError() : undefined;
					void closeDebugLog()
						.then(() => settleH2(abortError))
						.catch(error => settleH2(error));
				},
				error: error => {
					const mapped = transportMode === "http2" ? mapH2TransportError(error, baseUrl) : error;
					void closeDebugLog().finally(() => settleH2(mapped));
				},
			});

			const sendHeartbeat = () => {
				if (runTransport && !runTransport.closed) {
					writeClientMessage(runTransport, {
						case: "clientHeartbeat",
						value: create(proto.ClientHeartbeatSchema, {}),
					});
				}
			};

			const abortTransport = () => {
				transportDone.abort();
				runTransport?.close();
				void closeDebugLog().finally(() => settleH2(new AIError.AbortError()));
			};
			onTransportAbort = abortTransport;
			// A signal aborted during setup never fires the listener; a question must still see the abort.
			if (options?.signal?.aborted) transportDone.abort();
			options?.signal?.addEventListener("abort", abortTransport, { once: true });

			runTransport.write(frameConnectMessage(requestBytes));
			heartbeatTimer = setInterval(sendHeartbeat, 5000);
			if (relay) {
				const transportSettled = h2Completion.promise.then(
					() => "settled" as const,
					() => "settled" as const,
				);
				// End this response on the step's calls and park the run, stream open and exec frames unanswered, until the
				// request bringing the results resumes it.
				const parkUntilResumed = async (): Promise<boolean> => {
					await drainInFlightDispatches();
					endTextBlocks(output, stream, state);
					// The held calls went out whole as their exec frames were held (`streamUnheldExternalCall`), and go out
					// only once: a late announcement must not reopen one in a later response.
					for (const callId of relay.held.keys()) handedOffToolCallIds.add(callId);
					const carried = [...new Set([...state.openToolCalls.values(), state.currentToolCall])].filter(
						(call): call is ToolCallState => call !== null && output.content.includes(call),
					);
					output.content = output.content.filter(block => !carried.some(call => call === block));
					turnRecords.relayed = true;
					relay.reportedOutput += output.usage.output;
					output.stopReason = "toolUse";
					calculateCost(model, output.usage, output.timestamp);
					stampTiming();
					// The run outlives this request: its end, the client dropping the finished response included, must not
					// cancel the run.
					options?.signal?.removeEventListener("abort", abortTransport);
					relay.backlog = [];

					const wireModelId = options?.wireModelId;
					const conversationKey = options?.conversationId ?? options?.sessionId;
					// Fingerprint the prompt, tools, and history prefix before the handed-off turn so compaction,
					// branching, or prompt rebuilds cannot silently resume a stale uncompacted server run.
					const parkedPrefixHash = hashCursorRelayPrefix(
						context.systemPrompt,
						context.messages,
						context.messages.length,
						context.tools,
					);
					const resumed = Promise.withResolvers<CursorRelayResumption | undefined>();
					let unparked = false;
					const unpark = (resumption: CursorRelayResumption | undefined): void => {
						unparked = true;
						resumed.resolve(resumption);
					};
					const parked: CursorParkedRun = {
						close: () => unpark(undefined),
						resume: (nextModel, nextContext, nextOptions) => {
							const collected = collectRelayedResults(nextContext.messages, relay.held);
							const prefixMatches =
								collected !== undefined &&
								hashCursorRelayPrefix(
									nextContext.systemPrompt,
									nextContext.messages,
									collected.assistantIndex,
									nextContext.tools,
								) === parkedPrefixHash;
							const mismatch =
								unparked || h2Settled || nextOptions?.signal?.aborted
									? "ended"
									: !nextOptions?.externalToolExecutor ||
										  nextModel.id !== model.id ||
										  nextOptions.wireModelId !== wireModelId ||
										  (nextOptions.conversationId ?? nextOptions.sessionId) !== conversationKey
										? "route"
										: collected === undefined
											? "results"
											: !prefixMatches
												? "history"
												: undefined;
							if (mismatch !== undefined || !nextOptions || !collected) {
								log("relay", "mismatch", { mismatch, last: nextContext.messages.at(-1)?.role });
								return undefined;
							}
							const nextStream = new AssistantMessageEventStream();
							unpark({
								context: nextContext,
								options: nextOptions,
								stream: nextStream,
								results: collected.results,
							});
							return nextStream;
						},
					};
					relay.states.get(CURSOR_RELAY_SESSION_STATE_KEY)?.close();
					relay.states.set(CURSOR_RELAY_SESSION_STATE_KEY, parked);
					const idleTimer = setTimeout(parked.close, CURSOR_RELAY_IDLE_TIMEOUT_MS);
					log("relay", "parked", { calls: [...relay.held.keys()] });
					// Parked before the response ends, so the request it prompts finds the run.
					stream.push({ type: "done", reason: "toolUse", message: output });
					stream.end();

					const resumption = await Promise.race([resumed.promise, transportSettled.then(() => undefined)]);
					clearTimeout(idleTimer);
					if (relay.states.get(CURSOR_RELAY_SESSION_STATE_KEY) === parked) {
						relay.states.delete(CURSOR_RELAY_SESSION_STATE_KEY);
					}
					if (!resumption) {
						log("relay", "closed", { transportSettled: h2Settled });
						return false;
					}
					({ context, options, stream } = resumption);
					output = createCursorOutput(model, Date.now());
					startTime = performance.now();
					firstTokenTime = undefined;
					stream.push({ type: "start", partial: output });
					// The streamed calls left open at the handoff carry on in this response.
					for (const call of carried) {
						call[kStreamingBlockIndex] = output.content.length;
						output.content.push(call);
						stream.push({ type: "toolcall_start", contentIndex: call[kStreamingBlockIndex], partial: output });
					}
					if (options.signal?.aborted) abortTransport();
					else options.signal?.addEventListener("abort", abortTransport, { once: true });
					for (const [callId, { execMsg, mcpCall }] of relay.held) {
						const result = resumption.results.get(callId)!;
						sendExecClientMessage(
							resultWriter,
							execMsg,
							"mcpResult",
							buildMcpResultFromToolResult(mcpCall, result),
						);
					}
					log("relay", "resumed", { calls: [...relay.held.keys()], backlog: relay.backlog.length });
					const stepListed =
						relay.listed !== undefined && relay.held.size + relay.served + relay.answered >= relay.listed;
					relay.answered = stepListed ? 0 : relay.answered + relay.held.size;
					if (stepListed) {
						relay.listed = undefined;
						relay.served = 0;
					}
					relay.held.clear();
					relay.handedOff = Promise.withResolvers();
					const backlog = relay.backlog;
					relay.backlog = undefined;
					for (const message of backlog) dispatchServerMessage(message);
					return true;
				};
				while ((await Promise.race([transportSettled, relay.handedOff.promise])) === "handedOff") {
					clearTimeout(relay.quietTimer);
					relay.quietTimer = undefined;
					if (!(await parkUntilResumed())) return;
				}
				clearTimeout(relay.quietTimer);
			}
			await h2Completion.promise;
			state.execOrder?.close();
			transportDone.abort();
			if (conversationId && baseConversationId && conversationId !== baseConversationId) {
				successfulRotatedConversationIds.add(conversationId);
				freshRotatedConversationIds.delete(conversationId);
			}
			// The transport is done, but a handler decoded from the last chunk may still be running: exec handlers and
			// `onToolResult` transformers are async.
			await drainInFlightDispatches();

			endTextBlocks(output, stream, state);
			// A call the server never completed gets its result from the flush, which no checkpoint holds.
			const flushChangesTurn = [...state.openToolCalls.values(), state.currentToolCall].some(
				call =>
					call !== null &&
					!(
						call[kStreamingBlockKind] === "mcp" &&
						call[kCursorExecResolved] &&
						call[kStreamingPartialJson] === undefined
					),
			);
			if (flushChangesTurn) checkpointCoversTurn = false;
			flushOpenToolCalls(output, stream, state);
			// Results that flush and server-owned tools reported are still settling through the host; the digest must see
			// them as the host stored them.
			await drainInFlightDispatches();
			// A call handed to an external executor is still owed its result, which comes with the next request.
			if (
				options?.externalToolExecutor &&
				output.stopReason === "stop" &&
				output.content.some(block => block.type === "toolCall" && !isCursorExecResolved(block))
			) {
				output.stopReason = "toolUse";
			}
			// The records hold the user message and results as the server saw them, written on one route; a host edit to
			// either, in place or not, must not be undone by sending them back, nor may a retry's route change relabel
			// them.
			const userMessage = context.messages[findLastUserMessageIndex(context.messages)];
			let keptAsSent =
				hashCursorUserMessage(userMessage) === turnRecords.userHash &&
				!turnRecords.mixedRoutes &&
				!turnRecords.relayed;
			for (const [callId, stored] of turnRecords.stored) {
				if (hashCursorToolResult(stored) !== turnRecords.given.get(callId)) keptAsSent = false;
			}
			output.providerPayload =
				checkpointCoversTurn && latestCheckpoint && keptAsSent
					? captureCursorHistoryPayload(latestCheckpoint, blobStore, turnRequestIds, {
							wireRoute: builtRequest.wireRoute,
							userMessage,
							content: output.content,
							toolResults: turnRecords.stored,
						})
					: undefined;

			// The turn-end counters cover every response a relayed run streamed into, and the earlier ones already
			// reported their output.
			if (relay?.turnOutputReported && relay.reportedOutput > 0) {
				const usage = output.usage;
				usage.output = Math.max(usage.output - relay.reportedOutput, 0);
				usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
			}
			calculateCost(model, output.usage, output.timestamp);

			stampTiming();
			stream.push({
				type: "done",
				reason: output.stopReason as "stop" | "length" | "toolUse",
				message: output,
			});
			stream.end();
		} catch (caughtError) {
			if (relay) clearTimeout(relay.quietTimer);
			transportDone.abort(caughtError);
			let error = caughtError;
			const retryFrom = (
				fields: Pick<
					CursorRetryContext,
					"attempt" | "checkpoint" | "checkpointHash" | "noProgressResumes" | "blockState" | "usageState"
				> & { relayReportedOutput?: number },
			): CursorRetryContext | undefined =>
				baseConversationId !== undefined &&
				conversationId !== undefined &&
				activeBlobStore !== undefined &&
				originalRequestId !== undefined
					? {
							...fields,
							originalRequestId,
							requestIds: turnRequestIds,
							output,
							baseConversationId,
							conversationId,
							blobStore: activeBlobStore,
							turnRecords,
							firstTokenTime,
						}
					: undefined;
			// Hands the turn to `next`, forwarding its events and the local-work busy state the outer watchdog observes.
			const continueWith = async (next: AssistantMessageEventStream, onDone?: () => void): Promise<void> => {
				stream.forwardLocalWorkFrom(next);
				try {
					for await (const event of next) {
						if (event.type === "start") continue;
						if (event.type === "done") onDone?.();
						stream.push(event);
					}
					const result = await next.result();
					if (!stream.resultSettled) stream.end(result);
				} finally {
					stream.forwardLocalWorkFrom(undefined);
				}
			};
			const baseUrl = model.baseUrl || CURSOR_API_URL;
			const h2Unavailable = transportMode === "http2" && isHttp2Unavailable(error);
			if (h2Unavailable && isHttp2AlpnRejected(error)) http2Unavailable.set(baseUrl, true);
			const http1Retry =
				h2Unavailable && options?.transport !== "http2" && !sawProgressOrSideEffect && !options?.signal?.aborted
					? retryFrom({
							attempt: retryContext?.attempt ?? 0,
							checkpoint: retryContext?.checkpoint,
							checkpointHash: retryContext?.checkpointHash,
							noProgressResumes: retryContext?.noProgressResumes ?? 0,
							blockState: openBlockState ?? retryContext?.blockState,
							usageState: usageState ?? retryContext?.usageState,
						})
					: undefined;
			if (http1Retry) {
				stopTransport();
				logger.debug("cursor transport falling back to RunSSE", { baseUrl });
				const next = streamCursorWithWireMode(model, context, options, wireMode, {
					startTime,
					timestamp: output.timestamp,
					transport: "http1",
					retry: http1Retry,
				});
				await continueWith(next, () => http2Unavailable.set(baseUrl, true));
				return;
			}
			if (h2Unavailable) error = mapH2TransportError(error, baseUrl);
			if (
				wireMode === "normalized" &&
				serializedFallbackWireModelId !== undefined &&
				!sawProgressOrSideEffect &&
				!options?.signal?.aborted &&
				isCursorModelNotFound(error)
			) {
				stopTransport();
				const next = streamCursorWithWireMode(model, context, options, "discovered", {
					startTime,
					timestamp: output.timestamp,
					transport: transportMode,
				});
				await continueWith(next);
				return;
			}
			// Settle in-flight handlers before deciding: a result written after the drop still postdates any checkpoint,
			// and a terminal failure must not finalize synthesized calls whose handlers are still running.
			openBlockState?.execOrder?.close();
			await drainInFlightDispatches();
			const retryAttempt = retryContext?.attempt ?? 0;
			const hasFreshCheckpoint =
				latestCheckpoint !== undefined &&
				latestCheckpointProgressVersion === progressVersion &&
				!latestCheckpointTerminal;
			const retryCheckpoint = hasFreshCheckpoint ? latestCheckpoint : retryContext?.checkpoint;
			const checkpointHash =
				retryCheckpoint === undefined
					? undefined
					: Bun.hash(toBinary(proto.ConversationStateStructureSchema, retryCheckpoint)).toString(36);
			const repeatedCheckpoint = checkpointHash !== undefined && checkpointHash === retryContext?.checkpointHash;
			const noProgressResumes = repeatedCheckpoint ? (retryContext?.noProgressResumes ?? 0) + 1 : 0;
			const checkpointRetry =
				(hasFreshCheckpoint || !sawProgressOrSideEffect) &&
				!options?.signal?.aborted &&
				retryAttempt < CURSOR_MAX_STREAM_RETRIES &&
				noProgressResumes <= 2 &&
				(AIError.isProviderRetryableError(error) ||
					(error instanceof AIError.ProviderResponseError && error.kind === "incomplete-stream")) &&
				openBlockState !== undefined &&
				usageState !== undefined
					? retryFrom({
							attempt: retryAttempt + 1,
							checkpoint: retryCheckpoint,
							checkpointHash,
							noProgressResumes,
							blockState: openBlockState,
							usageState,
							relayReportedOutput: relay?.reportedOutput,
						})
					: undefined;
			if (checkpointRetry) {
				stopTransport();
				const uncappedDelayMs = CURSOR_RETRY_BASE_DELAY_MS * 2 ** retryAttempt;
				const maxRetryDelayMs = options?.maxRetryDelayMs ?? 60_000;
				const delayMs = maxRetryDelayMs > 0 ? Math.min(uncappedDelayMs, maxRetryDelayMs) : uncappedDelayMs;
				logger.debug("cursor stream retrying", { attempt: retryAttempt + 1, checkpoint: checkpointHash, delayMs });
				notifyProviderRetry(options, model, {
					attempt: retryAttempt + 1,
					maxAttempts: CURSOR_MAX_STREAM_RETRIES + 1,
					reason: error instanceof Error ? error.message : String(error),
					delayMs,
				});
				let retryDelayCompleted = false;
				try {
					await waitForRetry(options?.providerRetryWait, delayMs, options?.signal);
					retryDelayCompleted = !options?.signal?.aborted;
				} catch (waitError) {
					error = waitError;
				}
				if (retryDelayCompleted) {
					const next = streamCursorWithWireMode(model, context, options, wireMode, {
						startTime,
						timestamp: output.timestamp,
						transport: transportMode,
						retry: checkpointRetry,
					});
					await continueWith(next);
					return;
				}
			}
			// A stream that dies mid-turn leaves blocks open, and this is the path it takes: `settleH2` rejects when the
			// transport closes without `turnEnded`, so the success-path flush above never runs.
			if (openBlockState) {
				endTextBlocks(output, stream, openBlockState);
				flushOpenToolCalls(output, stream, openBlockState);
			}
			const result = await AIError.finalize(error, { api: model.api, signal: options?.signal });
			// #8345/#15830: a server-side per-conversation rejection (a bare resource_exhausted, or PROVIDER_ERROR after a
			// mid-turn cut) with zero tokens means the conversation is poisoned, not the account.
			const currentRotated =
				baseConversationId === undefined ? undefined : rotatedConversationIds.get(baseConversationId);
			const canRotate = currentRotated === undefined || successfulRotatedConversationIds.has(currentRotated);
			let rotatedRejection = false;
			if (
				conversationId !== undefined &&
				baseConversationId !== undefined &&
				usageState !== undefined &&
				!usageState.sawTokenDelta &&
				isCursorConversationRejected(error, result.message) &&
				canRotate
			) {
				const rotated = crypto.randomUUID();
				if (currentRotated) successfulRotatedConversationIds.delete(currentRotated);
				rotatedConversationIds.set(baseConversationId, rotated);
				freshRotatedConversationIds.add(rotated);
				// The poisoned id is never addressed again; release its side state.
				cursorConversations.delete(conversationId);
				logger.debug("cursor conversation rotated", {
					base: baseConversationId,
					from: conversationId,
					to: rotated,
				});
				// Only a conversation an earlier request opened can be poisoned.
				rotatedRejection = knownConversation;
			}
			applyFinalizeResult(output, result);
			// The rejection is non-retriable on the poisoned id, but the fresh id is a different request.
			if (rotatedRejection) output.errorId = AIError.create(AIError.Flag.Transient);
			if (error instanceof ConnectEndStreamError) {
				output.errorClassificationMessage = result.message;
				output.errorMessage = error.diagnosticMessage;
			}
			stampTiming();
			stream.push({ type: "error", reason: result.stopReason, error: output });
			stream.end();
		} finally {
			await (await debugResponseLogPromise)?.close();
			stopTransport();
			if (onTransportAbort) options?.signal?.removeEventListener("abort", onTransportAbort);
			if (ephemeralConversation && baseConversationId !== undefined) {
				const rotated = rotatedConversationIds.get(baseConversationId);
				for (const id of [baseConversationId, rotated]) {
					if (id === undefined) continue;
					cursorConversations.delete(id);
					successfulRotatedConversationIds.delete(id);
					freshRotatedConversationIds.delete(id);
				}
				rotatedConversationIds.delete(baseConversationId);
			}
		}
	})();

	return stream;
}

/**
 * Fingerprint of the system prompt, tool names, and message prefix `[0, endIndex)` that a parked Cursor run was
 * built on. A compaction (`snapcompact`), edit, branch, or prompt rebuild changes this hash even when the trailing
 * assistant turn and its tool results remain at the tail.
 */
function hashCursorRelayPrefix(
	systemPrompt: readonly string[] | undefined,
	messages: readonly Message[],
	endIndex: number,
	tools: readonly Tool[] | undefined,
): number | bigint {
	let hash: number | bigint = endIndex;
	for (const prompt of normalizeSystemPrompts(systemPrompt)) hash = Bun.hash(prompt, hash);
	hash = Bun.hash("tools", hash);
	for (const tool of tools ?? []) hash = Bun.hash(tool.name, hash);
	for (let i = 0; i < endIndex; i++) {
		const msg = messages[i];
		hash = Bun.hash(msg.role, hash);
		if (msg.role === "user" || msg.role === "developer") {
			hash = hashCursorParts(msg.content, hash);
		} else if (msg.role === "assistant") {
			for (const block of msg.content) {
				hash = Bun.hash(block.type, hash);
				if (block.type === "text") hash = Bun.hash(block.text, hash);
				else if (block.type === "thinking") hash = Bun.hash(block.thinking, hash);
				else if (block.type === "toolCall") {
					hash = Bun.hash(JSON.stringify(block.arguments), Bun.hash(block.name, Bun.hash(block.id, hash)));
				}
			}
		} else if (msg.role === "toolResult") {
			hash = hashCursorToolResult(msg, Bun.hash(msg.toolName, Bun.hash(msg.toolCallId, hash)));
		}
	}
	return hash;
}

/**
 * The results a request brings for a parked run's held calls, by call id, plus the index of the assistant message
 * they answer — or `undefined` when the request does not continue the run.
 */
function collectRelayedResults(
	messages: readonly Message[],
	held: ReadonlyMap<string, CursorHeldCall>,
): { results: Map<string, ToolResultMessage>; assistantIndex: number } | undefined {
	const results = new Map<string, ToolResultMessage>();
	let index = messages.length - 1;
	for (; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "toolResult") break;
		if (!held.has(message.toolCallId) || results.has(message.toolCallId)) return undefined;
		results.set(message.toolCallId, message);
	}
	if (results.size !== held.size || messages[index]?.role !== "assistant") return undefined;
	return { results, assistantIndex: index };
}

/**
 * Continue the session's parked run (`CursorParkedRun`) when this request brings the results of the calls it handed the
 * client.
 */
function resumeParkedCursorRun(
	model: Model<"cursor-agent">,
	context: Context,
	options: CursorOptions | undefined,
): AssistantMessageEventStream | undefined {
	const states = options?.providerSessionState;
	const parked = states?.get(CURSOR_RELAY_SESSION_STATE_KEY) as CursorParkedRun | undefined;
	if (!states || !parked) return undefined;
	states.delete(CURSOR_RELAY_SESSION_STATE_KEY);
	const resumed = parked.resume(model, context, options);
	if (!resumed) {
		log("relay", "superseded");
		parked.close();
	}
	return resumed;
}

/** Streams a Cursor Agent turn, retrying a discovered effort id when its normalized wire id is unavailable. */
export const streamCursor: StreamFunction<"cursor-agent"> = (model, context, options) => {
	const turn = withPromptLast(context);
	return resumeParkedCursorRun(model, turn, options) ?? streamCursorWithWireMode(model, turn, options, "normalized");
};

export type ToolCallState = ToolCall & {
	[kStreamingBlockIndex]: number;
	[kStreamingPartialJson]?: string;
	[kStreamingLastParseLen]?: number;
	[kStreamingBlockKind]: "mcp" | "todo" | "cursor-exec" | "cursor-edit" | "connect-scm" | "web-fetch";
	[kStreamingEnvelopeId]?: string;
	[kCursorExecResolved]?: true;
};

/** Content index of a streamed block. */
function streamedBlockIndex(
	output: AssistantMessage,
	block: AssistantMessage["content"][number] & { [kStreamingBlockIndex]: number },
): number {
	const index = block[kStreamingBlockIndex];
	return output.content[index] === block ? index : output.content.indexOf(block);
}

export interface BlockState {
	currentTextBlock: (TextContent & { [kStreamingBlockIndex]: number }) | null;
	currentThinkingBlock: (ThinkingContent & { [kStreamingBlockIndex]: number }) | null;
	/** Thinking blocks stay empty: their deltas stream as `""` (`CursorOptions.hideThinkingSummary`). */
	readonly omitThinking?: boolean;
	currentToolCall: ToolCallState | null;
	/** Open streamed tool-call blocks, keyed by the interaction envelope's `call_id`. */
	openToolCalls: Map<string, ToolCallState>;
	/** MCP call IDs synthesized from exec frames before their redundant streamed block arrives. */
	resolvedMcpToolCallIds: Set<string>;
	/** Calls a relayed run handed its client in an earlier response (`CursorParkedRun`). */
	handedOffToolCallIds?: Set<string>;
	/** MCP calls a relayed run (`CursorParkedRun`) has seen announced but holds no exec frame for, by call id. */
	unheldExternalCalls?: Map<string, ToolCallState>;
	/**
	 * Native `editToolCall` (StrReplace) ids whose materialization `readArgs` / `writeArgs` must stay raw and must not
	 * synthesize extra transcript blocks.
	 */
	editOwnedToolCallIds?: Set<string>;
	/** Edit blocks whose write already persisted a `toolResult`. */
	pairedEditToolCallIds?: Set<string>;
	/** Orders this run's exec frames like a local tool batch. Optional so existing test harnesses stay valid. */
	execOrder?: CursorExecOrder;
	/** Ends the live card of an edit the server completed without a materializing write. */
	onEditSettled?: (result: ToolResultMessage) => void;
	firstTokenTime: number | undefined;
	setTextBlock: (b: (TextContent & { [kStreamingBlockIndex]: number }) | null) => void;
	setThinkingBlock: (b: (ThinkingContent & { [kStreamingBlockIndex]: number }) | null) => void;
	setToolCall: (t: ToolCallState | null) => void;
	setFirstTokenTime: () => void;
	/** Mirror a server-confirmed todo snapshot into local session state. */
	onTodoSnapshot?: CursorTodoSyncHandler;
	/** Persist a paired `toolResult` for a server-resolved call. */
	onToolResult?: CursorToolResultHandler;
	/**
	 * Keep an external executor's MCP exec frame open instead of handing the call off: a relayed run answers it in-band
	 * once the client's next request brings the result (`CursorParkedRun`).
	 */
	holdExternalCall?: (execMsg: proto.ExecServerMessage, call: CursorMcpCall) => void;
}

function markCursorExecResolved(block: CursorExecResolvedCarrier): void {
	block[kCursorExecResolved] = true;
}

export interface UsageState {
	sawTokenDelta: boolean;
}

/** Exported for tests: drives one Cursor server message through the stream (exec waits mark the stream busy). */
export async function handleServerMessage(
	msg: proto.AgentServerMessage,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	blobStore: Map<string, Uint8Array>,
	runTransport: CursorMessageWriter,
	execHandlers: CursorExecHandlers | undefined,
	onToolResult: CursorToolResultHandler | undefined,
	usageState: UsageState,
	requestContextTools: proto.McpToolDefinition[],
	requestContextRules: proto.CursorRule[] = [],
	onConversationCheckpoint?: (checkpoint: proto.ConversationStateStructure) => void,
	externalToolExecutor = false,
	signal?: AbortSignal,
): Promise<void> {
	const msgCase = msg.message.case;

	log("serverMessage", msgCase, msg.message.value);

	if (msgCase === "interactionUpdate") {
		processInteractionUpdate(msg.message.value, output, stream, state, usageState);
	} else if (msgCase === "kvServerMessage") {
		handleKvServerMessage(msg.message.value as proto.KvServerMessage, blobStore, runTransport);
	} else if (msgCase === "execServerMessage") {
		// The server is waiting on OUR local tool result during this window — no AssistantMessageEvent flows until the
		// handler finishes.
		await stream.trackLocalWork(
			handleExecServerMessage(msg.message.value as proto.ExecServerMessage, {
				runTransport,
				execHandlers,
				onToolResult,
				requestContextTools,
				requestContextRules,
				output,
				stream,
				state,
				externalToolExecutor,
				signal,
			}),
		);
	} else if (msgCase === "interactionQuery") {
		// Cursor asks the client to approve native web search / Exa fetch / etc. before it will continue the turn.
		const askQuestion = execHandlers?.askQuestion?.bind(execHandlers);
		await handleInteractionQuery(
			msg.message.value,
			runTransport,
			askQuestion &&
				// A question waits on the user, so it counts as local work for the idle watchdog.
				(query =>
					stream.trackLocalWork(
						answerAskQuestion(query, askQuestion, onToolResult, output, stream, state, signal),
					)),
		);
	} else if (msgCase === "conversationCheckpointUpdate") {
		handleConversationCheckpointUpdate(msg.message.value, output, onConversationCheckpoint);
	}
}

function writeClientMessage(writer: CursorMessageWriter, message: proto.AgentClientMessage["message"]): void {
	writer.write(
		frameConnectMessage(
			toBinary(proto.AgentClientMessageSchema, create(proto.AgentClientMessageSchema, { message })),
		),
	);
}

function handleKvServerMessage(
	kvMsg: proto.KvServerMessage,
	blobStore: Map<string, Uint8Array>,
	runTransport: CursorMessageWriter,
): void {
	let message: proto.KvClientMessage["message"];
	let blobIdKey: string;
	if (kvMsg.message.case === "getBlobArgs") {
		blobIdKey = Buffer.from(kvMsg.message.value.blobId).toString("hex");
		const blobData = blobStore.get(blobIdKey);
		message = { case: "getBlobResult", value: create(proto.GetBlobResultSchema, blobData ? { blobData } : {}) };
	} else if (kvMsg.message.case === "setBlobArgs") {
		const { blobId, blobData } = kvMsg.message.value;
		blobIdKey = Buffer.from(blobId).toString("hex");
		blobStore.set(blobIdKey, blobData);
		message = { case: "setBlobResult", value: create(proto.SetBlobResultSchema, {}) };
	} else {
		return;
	}
	writeClientMessage(runTransport, {
		case: "kvClientMessage",
		value: create(proto.KvClientMessageSchema, { id: kvMsg.id, message }),
	});
	log("kvClient", message.case, { blobId: blobIdKey.slice(0, 40) });
}

function sanitizeShellExecResult(execResult: proto.ShellResult): proto.ShellResult {
	const result = execResult.result;
	if (result?.case !== "success" && result?.case !== "failure") return execResult;
	const value = result.value;
	return {
		...execResult,
		result: {
			case: result.case,
			value: {
				...value,
				stdout: value.stdout ? sanitizeText(value.stdout) : value.stdout,
				stderr: value.stderr ? sanitizeText(value.stderr) : value.stderr,
			},
		},
	} as proto.ShellResult;
}

function shellOutputEvent(channel: "stdout" | "stderr", data: string): proto.ShellStream["event"] {
	return channel === "stdout"
		? { case: "stdout", value: create(proto.ShellStreamStdoutSchema, { data }) }
		: { case: "stderr", value: create(proto.ShellStreamStderrSchema, { data }) };
}

/** Escape sequence cut off at a chunk's end; held back until the next chunk completes it. */
const INCOMPLETE_ESCAPE_PATTERN = /\x1b(|\[|\[\d*|\[\?|\[\?\d*|\]\d*;?)$/;

async function handleShellStreamArgs(
	args: proto.ShellArgs,
	execMsg: proto.ExecServerMessage,
	ctx: CursorExecContext,
): Promise<void> {
	const { runTransport, execHandlers } = ctx;
	const normalizedArgs: proto.ShellArgs = { ...args, workingDirectory: args.workingDirectory || process.cwd() };
	const startTs = performance.now();
	log("shellStream", "start", {
		command: args.command,
		workingDirectory: normalizedArgs.workingDirectory,
		execId: execMsg.execId,
		hasExecHandlers: !!execHandlers,
		hasShell: !!execHandlers?.shell,
		hasShellStream: !!execHandlers?.shellStream,
	});
	const sendEvent = (event: proto.ShellStream["event"]): void =>
		sendExecClientMessage(runTransport, execMsg, "shellStream", create(proto.ShellStreamSchema, { event }));
	sendEvent({ case: "start", value: create(proto.ShellStreamStartSchema, {}) });

	// Output is forwarded per line (or 4 KiB), else after 100 ms of quiet.
	const outputChannel = (channel: "stdout" | "stderr") => {
		let buffer = "";
		let timer: NodeJS.Timeout | undefined;
		const flush = (): void => {
			clearTimeout(timer);
			timer = undefined;
			const safeEnd = buffer.length - (buffer.match(INCOMPLETE_ESCAPE_PATTERN)?.[0].length ?? 0);
			const toSend = buffer.slice(0, safeEnd);
			buffer = buffer.slice(safeEnd);
			if (toSend) sendEvent(shellOutputEvent(channel, sanitizeText(toSend)));
		};
		const push = (data: string): void => {
			buffer += data;
			if (buffer.includes("\n") || buffer.length > 4096) flush();
			else timer ??= setTimeout(flush, 100);
		};
		return { flush, push };
	};
	const stdout = outputChannel("stdout");
	const stderr = outputChannel("stderr");
	const streamCallbacks: CursorShellStreamCallbacks = { onStdout: stdout.push, onStderr: stderr.push };

	// Prefer the streaming handler, which forwards output chunks in real time.
	const streamHandler = execHandlers?.shellStream?.bind(execHandlers);
	const handler = streamHandler
		? (shellArgs: proto.ShellArgs) => streamHandler(shellArgs, streamCallbacks)
		: execHandlers?.shell?.bind(execHandlers);
	const { execResult } = await resolveExecHandler(
		args,
		handler,
		ctx.onToolResult,
		toolResult => buildShellResultFromToolResult(normalizedArgs, toolResult),
		reason => buildShellRejectedResult(normalizedArgs.command, normalizedArgs.workingDirectory, reason),
		error => buildShellFailureResult(normalizedArgs.command, normalizedArgs.workingDirectory, error),
		{ toolCallId: args.toolCallId, toolName: "bash" },
	);
	const sanitizedExecResult = sanitizeShellExecResult(execResult);
	stdout.flush();
	stderr.flush();
	// The batch handler's output goes out only now; a streaming handler already sent it.
	const result = sanitizedExecResult.result;
	let exit: Partial<proto.ShellStreamExit> | undefined;
	switch (result.case) {
		case "success":
		case "failure": {
			const value = result.value;
			if (!streamHandler) {
				if (value.stdout) sendEvent(shellOutputEvent("stdout", sanitizeText(value.stdout)));
				if (value.stderr) sendEvent(shellOutputEvent("stderr", sanitizeText(value.stderr)));
			}
			exit = { code: value.exitCode, cwd: value.workingDirectory, aborted: false };
			if (result.case === "failure")
				exit = { ...exit, aborted: result.value.aborted, abortReason: result.value.abortReason };
			break;
		}
		case "rejected":
		case "permissionDenied":
			sendEvent(result);
			exit = { code: 1, cwd: result.value.workingDirectory, aborted: false };
			break;
		case "timeout":
			sendEvent(shellOutputEvent("stderr", `Command timed out after ${result.value.timeoutMs}ms`));
			exit = { code: 1, cwd: result.value.workingDirectory, aborted: true };
			break;
	}
	if (exit) sendEvent({ case: "exit", value: create(proto.ShellStreamExitSchema, exit) });
	// Cursor can keep the turn pending on stream deltas alone; the structured result acknowledges completion.
	sendExecClientMessage(runTransport, execMsg, "shellResult", sanitizedExecResult);
	sendExecClientStreamClose(runTransport, execMsg);
	log("shellStream", "done", { elapsed: performance.now() - startTs });
}

/** Frames that mutate files. */
const WRITE_EXEC_CASES: Partial<Record<ExecCase, true>> = {
	writeArgs: true,
	deleteArgs: true,
	piEditArgs: true,
	piWriteArgs: true,
};

/** Frames that only read files. */
const READ_EXEC_CASES: Partial<Record<ExecCase, true>> = {
	readArgs: true,
	lsArgs: true,
	grepArgs: true,
	diagnosticsArgs: true,
	piReadArgs: true,
	piGrepArgs: true,
	piFindArgs: true,
	piLsArgs: true,
	readMcpResourceExecArgs: true,
	listMcpResourcesExecArgs: true,
};

/**
 * What an exec frame does ({@link effectWaitsFor}). An edit-owned read/write writes; an MCP call is classified by the
 * host from the tool it will run (a throwing classifier writes); frames that run nothing (static replies, approval
 * probes) have no effect; anything else executes.
 */
function execFrameEffect(
	execMsg: proto.ExecServerMessage,
	execCase: ExecCase,
	editOwned: boolean,
	execHandlers: CursorExecHandlers | undefined,
): { effect: ToolEffect | undefined; call?: CursorMcpCall } {
	if (editOwned || WRITE_EXEC_CASES[execCase]) return { effect: "write" };
	if (READ_EXEC_CASES[execCase]) return { effect: "read" };
	if (STATIC_EXEC_REPLIES[execCase]) return { effect: undefined };
	if (execMsg.message.case !== "mcpArgs" || !execHandlers?.mcp) return { effect: "exec" };
	const call = decodeMcpCall(execMsg.message.value);
	if (call.approvalOnly) return { effect: undefined, call };
	if (!execHandlers.mcpEffect) return { effect: "exec", call };
	try {
		return { effect: execHandlers.mcpEffect(call), call };
	} catch {
		return { effect: "write", call };
	}
}

/** The call a frame belongs to: its tool call id, or the frame itself when it carries none. */
function execFrameCallId(execMsg: proto.ExecServerMessage): string {
	const value = execMsg.message.value;
	const toolCallId = value && "toolCallId" in value ? value.toolCallId : undefined;
	return typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : `exec:${execMsg.id}:${execMsg.execId}`;
}

const EDIT_MATERIALIZATION: CursorExecFrameContext = { editMaterialization: true };

type ExecCase = NonNullable<proto.ExecServerMessage["message"]["case"]>;
type ExecResultCase = NonNullable<proto.ExecClientMessage["message"]["case"]>;
type ExecResultOf<C extends ExecResultCase> = Extract<proto.ExecClientMessage["message"], { case: C }>["value"];
type ExecReply = Exclude<proto.ExecClientMessage["message"], { case: undefined }>;

/** Everything an exec frame's handler works with besides the frame. */
interface CursorExecContext {
	runTransport: CursorMessageWriter;
	execHandlers: CursorExecHandlers | undefined;
	onToolResult: CursorToolResultHandler | undefined;
	requestContextTools: proto.McpToolDefinition[];
	requestContextRules: proto.CursorRule[];
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	state: BlockState;
	externalToolExecutor: boolean;
	/** Caller's cancellation signal for the streaming Cursor turn. */
	signal?: AbortSignal;
}

/**
 * Runs one exec frame in its place in the tool batch ({@link CursorExecOrder}).
 * Must be entered synchronously as frames arrive: the order is arrival order.
 */
async function handleExecServerMessage(execMsg: proto.ExecServerMessage, ctx: CursorExecContext): Promise<void> {
	const order = ctx.state.execOrder;
	const execCase = execMsg.message.case;
	if (order === undefined || execCase === undefined || execCase === "requestContextArgs") {
		return runExecServerMessage(execMsg, ctx);
	}
	const callId = execFrameCallId(execMsg);
	const editOwned =
		(execCase === "readArgs" || execCase === "writeArgs") && isEditOwnedToolCallId(ctx.state, ctx.output, callId);
	const mcp = execFrameEffect(execMsg, execCase, editOwned, ctx.execHandlers);
	const reached = await order.enter(callId, mcp.effect);
	try {
		if (reached) await runExecServerMessage(execMsg, ctx, mcp.call);
	} finally {
		// An edit keeps its place past its read: its write follows, or the server completes it.
		if (!reached || !(editOwned && execCase === "readArgs")) order.leave(callId);
	}
}

/**
 * Fixed answers for frames this client recognises but does not serve: each names the capability as missing in the
 * frame's own typed error variant, so the model routes around it instead of retrying.
 */
const STATIC_EXEC_REPLIES: {
	[C in ExecCase]?: (args: Extract<proto.ExecServerMessage["message"], { case: C }>["value"]) => ExecReply;
} = {
	backgroundShellSpawnArgs: args => ({
		case: "backgroundShellSpawnResult",
		value: create(proto.BackgroundShellSpawnResultSchema, {
			result: {
				case: "rejected",
				value: create(proto.ShellRejectedSchema, {
					command: args.command,
					workingDirectory: args.workingDirectory,
					reason: "Not implemented",
					isReadonly: false,
				}),
			},
		}),
	}),
	writeShellStdinArgs: () => ({
		case: "writeShellStdinResult",
		value: create(proto.WriteShellStdinResultSchema, {
			result: { case: "error", value: create(proto.WriteShellStdinErrorSchema, { error: "Not implemented" }) },
		}),
	}),
	fetchArgs: args => ({
		case: "fetchResult",
		value: create(proto.FetchResultSchema, {
			result: { case: "error", value: create(proto.FetchErrorSchema, { url: args.url, error: "Not implemented" }) },
		}),
	}),
	recordScreenArgs: () => ({
		case: "recordScreenResult",
		value: create(proto.RecordScreenResultSchema, {
			result: { case: "failure", value: create(proto.RecordScreenFailureSchema, { error: NOT_IMPLEMENTED }) },
		}),
	}),
	computerUseArgs: () => ({
		case: "computerUseResult",
		value: create(proto.ComputerUseResultSchema, {
			result: { case: "error", value: create(proto.ComputerUseErrorSchema, { error: NOT_IMPLEMENTED }) },
		}),
	}),
	// Same `ReadArgs` as `readArgs`, but the server expects secrets stripped first; a plain read would leak them.
	redactedReadArgs: args => ({
		case: "redactedReadResult",
		value: buildReadErrorResult(args.path, "Secret redaction is not implemented by this client"),
	}),
	subagentArgs: args => {
		log("exec", "subagentRejected", { subagentType: args.subagentType });
		return {
			case: "subagentResult",
			value: create(proto.SubagentResultSchema, {
				result: {
					case: "error",
					value: create(proto.SubagentErrorSchema, { error: `Subagents are ${NOT_IMPLEMENTED_SUFFIX}` }),
				},
			}),
		};
	},
	// No subagent was ever spawned, so every awaited id is unknown.
	subagentAwaitArgs: args => ({
		case: "subagentAwaitResult",
		value: create(proto.SubagentAwaitResultSchema, {
			result: { case: "notFound", value: create(proto.SubagentAwaitNotFoundSchema, { agentId: args.agentId }) },
		}),
	}),
	// Every shell runs to completion in band, so there is never a running one to background.
	forceBackgroundShellArgs: () => ({
		case: "forceBackgroundShellResult",
		value: create(proto.ForceBackgroundShellResultSchema, { status: proto.ForceBackgroundShellStatus.NOT_FOUND }),
	}),
	forceBackgroundSubagentArgs: () => ({
		case: "forceBackgroundSubagentResult",
		value: create(proto.ForceBackgroundSubagentResultSchema, {
			status: proto.ForceBackgroundSubagentStatus.NOT_FOUND,
		}),
	}),
	// Answering `ALLOW` would wave through actions the server asked us to judge.
	smartModeClassifierArgs: () => ({
		case: "smartModeClassifierResult",
		value: create(proto.SmartModeClassifierResultSchema, {
			result: {
				case: "error",
				value: create(proto.SmartModeClassifierErrorSchema, {
					error: `Smart-mode classification is ${NOT_IMPLEMENTED_SUFFIX}`,
				}),
			},
		}),
	}),
	canvasDiagnosticsArgs: args => ({
		case: "canvasDiagnosticsResult",
		value: create(proto.CanvasDiagnosticsResultSchema, {
			result: {
				case: "error",
				value: create(proto.CanvasDiagnosticsErrorSchema, {
					path: args.path,
					error: `Canvas diagnostics are ${NOT_IMPLEMENTED_SUFFIX}`,
				}),
			},
		}),
	}),
	// No allowlist is kept: `false` costs an approval round-trip, `true` would grant one never configured.
	shellAllowlistPrecheckArgs: () => ({
		case: "shellAllowlistPrecheckResult",
		value: create(proto.ShellAllowlistPrecheckResultSchema, { allowlisted: false }),
	}),
	mcpAllowlistPrecheckArgs: () => ({
		case: "mcpAllowlistPrecheckResult",
		value: create(proto.McpAllowlistPrecheckResultSchema, { allowlisted: false }),
	}),
	webFetchAllowlistPrecheckArgs: () => ({
		case: "webFetchAllowlistPrecheckResult",
		value: create(proto.WebFetchAllowlistPrecheckResultSchema, { allowlisted: false }),
	}),
	// The agent store is Cursor's own on-disk journal, which this client never writes.
	agentStoreConflictArgs: () => ({
		case: "agentStoreConflictResult",
		value: create(proto.AgentStoreConflictResultSchema, {
			result: {
				case: "error",
				value: create(proto.AgentStoreConflictErrorSchema, {
					error: `Agent store conflicts are ${NOT_IMPLEMENTED_SUFFIX}`,
				}),
			},
		}),
	}),
};

async function runExecServerMessage(
	execMsg: proto.ExecServerMessage,
	ctx: CursorExecContext,
	predecodedMcpCall?: CursorMcpCall,
): Promise<void> {
	const { runTransport, execHandlers, onToolResult, output, stream, state, signal } = ctx;
	const message = execMsg.message;
	log("exec", "dispatch", { execCase: message.case, execId: execMsg.execId, hasHandlers: !!execHandlers });
	const send = <C extends ExecResultCase>(resultCase: C, value: ExecResultOf<C>): void =>
		sendExecClientMessage(runTransport, execMsg, resultCase, value);
	const synthesize = (toolCallId: string, toolName: string, args: Record<string, unknown>): void =>
		synthesizeCursorExecToolCall(output, stream, state, toolCallId, toolName, args);
	// Synthesizes the call's block, runs the handler (pairing its result) and sends the answer.
	const runTool = async <C extends ExecResultCase, TArgs>(
		resultCase: C,
		toolCallId: string,
		toolName: string,
		display: Record<string, unknown>,
		args: TArgs,
		handler: ((args: TArgs) => Promise<CursorExecHandlerResult<ExecResultOf<C>>>) | undefined,
		fromToolResult: (toolResult: ToolResultMessage) => ExecResultOf<C>,
		rejected: (reason: string) => ExecResultOf<C>,
		error: (error: string) => ExecResultOf<C> = rejected,
		finish: (result: ExecResultOf<C>) => ExecResultOf<C> = result => result,
	): Promise<void> => {
		synthesize(toolCallId, toolName, display);
		const pairing = { toolCallId, toolName };
		const resolved = await resolveExecHandler(args, handler, onToolResult, fromToolResult, rejected, error, pairing);
		send(resultCase, finish(resolved.execResult));
	};
	// Pi frames carry no call id: each run is a fresh call.
	const runPiTool = <C extends ExecResultCase, TArgs>(
		resultCase: C,
		toolName: string,
		display: Record<string, unknown>,
		args: TArgs,
		handler:
			| ((args: { args: TArgs; toolCallId: string }) => Promise<CursorExecHandlerResult<ExecResultOf<C>>>)
			| undefined,
		ok: (toolResult: ToolResultMessage) => ExecResultOf<C>,
		rejected: (reason: string) => ExecResultOf<C>,
		error: (error: string) => ExecResultOf<C> = rejected,
	): Promise<void> => {
		const toolCallId = crypto.randomUUID();
		return runTool(resultCase, toolCallId, toolName, display, { args, toolCallId }, handler, ok, rejected, error);
	};
	// Shell frames display as the bridge maps them: `workingDirectory` → `cwd`, the ms budget as bash-tool seconds.
	const runShell = (
		resultCase: "shellResult" | "miniSweAgentBashResult",
		args: proto.ShellArgs,
		handlerGetsCwd: boolean,
	): Promise<void> => {
		const toolCallId = (args.toolCallId ||= crypto.randomUUID());
		const normalizedArgs: proto.ShellArgs = { ...args, workingDirectory: args.workingDirectory || process.cwd() };
		const display = {
			command: args.command,
			cwd: args.workingDirectory || undefined,
			timeout: shellDeadlineSeconds(args),
		};
		return runTool(
			resultCase,
			toolCallId,
			"bash",
			display,
			handlerGetsCwd ? normalizedArgs : args,
			execHandlers?.shell?.bind(execHandlers),
			toolResult => buildShellResultFromToolResult(normalizedArgs, toolResult),
			reason => buildShellRejectedResult(normalizedArgs.command, normalizedArgs.workingDirectory, reason),
			error => buildShellFailureResult(normalizedArgs.command, normalizedArgs.workingDirectory, error),
			sanitizeShellExecResult,
		);
	};

	switch (message.case) {
		case undefined:
			// A oneof number this build's `agent.proto` does not model; unanswered, the exec id would be stranded.
			log("warn", "unknownExecVariant", { id: execMsg.id, execId: execMsg.execId });
			return sendExecClientThrow(runTransport, execMsg, "Unknown exec message variant", "unknown_exec_variant");
		case "requestContextArgs": {
			const requestContext = create(proto.RequestContextSchema, {
				rules: ctx.requestContextRules,
				tools: ctx.requestContextTools,
			});
			send(
				"requestContextResult",
				create(proto.RequestContextResultSchema, {
					result: { case: "success", value: create(proto.RequestContextSuccessSchema, { requestContext }) },
				}),
			);
			log("execClient", "requestContextResult");
			return;
		}
		case "readArgs": {
			const args = message.value;
			const toolCallId = (args.toolCallId ||= crypto.randomUUID());
			const editOwned = isEditOwnedToolCallId(state, output, toolCallId);
			// Cursor numbers raw content itself and StrReplace writes it back: no gutters, no summarized bodies. A negative
			// offset resolves against the file length in the handler; positive windows compose before dispatch.
			const negativeOffset = args.offset !== undefined && args.offset < 0;
			const composed = negativeOffset
				? cursorRawReadPath(args.path)
				: cursorExecReadPath(args.path, args.offset, args.limit);
			const handlerArgs =
				composed === null
					? args
					: {
							...args,
							path: composed,
							offset: negativeOffset ? args.offset : undefined,
							limit: negativeOffset ? args.limit : undefined,
						};
			// Edit-owned reads add no block: the edit card owns them.
			if (!editOwned) {
				synthesize(
					toolCallId,
					"read",
					negativeOffset
						? { path: composed, offset: args.offset, limit: args.limit }
						: { path: piReadDisplayPath(args.path, args.offset, args.limit) },
				);
			}
			const read = execHandlers?.read?.bind(execHandlers);
			const ranged = args.offset !== undefined || args.limit !== undefined || piReadPathHasRange(args.path);
			const { execResult, toolResult } = await resolveExecHandler(
				handlerArgs,
				read && editOwned ? (readArgs: typeof handlerArgs) => read(readArgs, EDIT_MATERIALIZATION) : read,
				editOwned ? undefined : onToolResult,
				result => buildReadResultFromToolResult(args.path, result, ranged),
				reason => buildReadRejectedResult(args.path, reason),
				error => buildReadErrorResult(args.path, error),
				editOwned ? null : { toolCallId, toolName: "read" },
			);
			// StrReplace writes the returned bytes back: a truncated read would hide every replacement past its limit.
			if (editOwned && !ranged && toolResult && !toolResult.isError && toolResultWasTruncated(toolResult)) {
				return send("readResult", await materializeEditRead(args.path, toolResult));
			}
			return send("readResult", execResult);
		}
		case "lsArgs": {
			const args = message.value;
			// The bridge maps `ls` onto the `read` tool, so the block names `read` to match its result.
			return runTool(
				"lsResult",
				(args.toolCallId ||= crypto.randomUUID()),
				"read",
				{ path: args.path },
				args,
				execHandlers?.ls?.bind(execHandlers),
				toolResult => buildLsResultFromToolResult(args.path, toolResult),
				reason => buildLsRejectedResult(args.path, reason),
				error => buildLsErrorResult(args.path, error),
			);
		}
		case "grepArgs": {
			const args = message.value;
			const toolCallId = (args.toolCallId ||= crypto.randomUUID());
			// An empty pattern is rejected before any block is persisted, with a hint the model can act on (#4574).
			const emptyPatternError = emptyGrepPatternRejection(args.pattern, args.glob);
			if (emptyPatternError !== null) return send("grepResult", buildGrepErrorResult(emptyPatternError));
			// Mirror the bridge's arg mapping so the live UI and the rebuilt transcript show identical args.
			const display = {
				pattern: args.pattern,
				path: args.glob ? `${args.path || "."}/${args.glob}` : args.path || ".",
				case: args.caseInsensitive === true ? false : undefined,
				skip: piGrepSkip(args.offset),
			};
			return runTool(
				"grepResult",
				toolCallId,
				"grep",
				display,
				args,
				execHandlers?.grep?.bind(execHandlers),
				toolResult => buildGrepResultFromToolResult(args, toolResult),
				buildGrepErrorResult,
			);
		}
		case "writeArgs": {
			const args = message.value;
			const toolCallId = (args.toolCallId ||= crypto.randomUUID());
			const editOwned = isEditOwnedToolCallId(state, output, toolCallId);
			// Match the bridge: prefer `fileText`, fall back to decoded `fileBytes`.
			const content = args.fileText ?? new TextDecoder().decode(args.fileBytes ?? new Uint8Array());
			if (!editOwned) synthesize(toolCallId, "write", { path: args.path, content });
			const write = execHandlers?.write?.bind(execHandlers);
			const writeHandler = write
				? async (writeArgs: typeof args) =>
						editOwned
							? remapExecHandlerToolName(await write(writeArgs, EDIT_MATERIALIZATION), "edit")
							: await write(writeArgs)
				: undefined;
			const { execResult } = await resolveExecHandler(
				args,
				writeHandler,
				onToolResult,
				toolResult => buildWriteResultFromToolResult(args, toolResult),
				reason => buildWriteRejectedResult(args.path, reason),
				error => buildWriteErrorResult(args.path, error),
				{ toolCallId, toolName: editOwned ? "edit" : "write" },
			);
			if (editOwned) (state.pairedEditToolCallIds ??= new Set()).add(toolCallId);
			return send("writeResult", execResult);
		}
		case "deleteArgs": {
			const args = message.value;
			const deleteHandler = execHandlers?.delete?.bind(execHandlers);
			return runTool(
				"deleteResult",
				(args.toolCallId ||= crypto.randomUUID()),
				"delete",
				{ path: args.path },
				args,
				deleteHandler && (deleteArgs => deleteHandler(deleteArgs, signal ? { signal } : undefined)),
				toolResult => buildDeleteResultFromToolResult(args.path, toolResult),
				reason => buildDeleteRejectedResult(args.path, reason),
				error => buildDeleteErrorResult(args.path, error),
			);
		}
		case "shellArgs":
			return runShell("shellResult", message.value, false);
		// Same `ShellArgs`/`ShellResult` pair as `shellArgs` under its own frame number; the handler gets the cwd.
		case "miniSweAgentBashArgs":
			return runShell("miniSweAgentBashResult", message.value, true);
		case "shellStreamArgs": {
			const args = message.value;
			synthesize((args.toolCallId ||= crypto.randomUUID()), "bash", {
				command: args.command,
				cwd: args.workingDirectory || undefined,
				timeout: shellDeadlineSeconds(args),
			});
			return handleShellStreamArgs(args, execMsg, ctx);
		}
		case "diagnosticsArgs": {
			const args = message.value;
			// The bridge maps `diagnostics` onto the `lsp` tool.
			return runTool(
				"diagnosticsResult",
				(args.toolCallId ||= crypto.randomUUID()),
				"lsp",
				{ action: "diagnostics", file: args.path },
				args,
				execHandlers?.diagnostics?.bind(execHandlers),
				toolResult => buildDiagnosticsResultFromToolResult(args.path, toolResult),
				reason => buildDiagnosticsRejectedResult(args.path, reason),
				buildDiagnosticsErrorResult,
			);
		}
		case "mcpArgs": {
			const result = await runMcpExec(execMsg, ctx, predecodedMcpCall ?? decodeMcpCall(message.value));
			if (result) send("mcpResult", result);
			return;
		}
		case "listMcpResourcesExecArgs": {
			const { server } = message.value;
			let execResult: proto.ListMcpResourcesExecResult;
			// Only a host handler runs anything; without one the frame is a fixed empty answer with no block.
			const toolCallId = execHandlers?.listMcpResources ? crypto.randomUUID() : undefined;
			if (toolCallId) synthesize(toolCallId, "list_mcp_resources", { server });
			try {
				const resources = (await execHandlers?.listMcpResources?.({ server })) ?? [];
				execResult = create(proto.ListMcpResourcesExecResultSchema, {
					result: {
						case: "success",
						value: create(proto.ListMcpResourcesSuccessSchema, {
							resources: resources.map(resource =>
								create(proto.ListMcpResourcesExecResult_McpResourceSchema, {
									uri: resource.uri,
									name: resource.name,
									description: resource.description,
									mimeType: resource.mimeType,
									server: resource.server,
								}),
							),
						}),
					},
				});
			} catch (error) {
				execResult = create(proto.ListMcpResourcesExecResultSchema, {
					result: {
						case: "error",
						value: create(proto.ListMcpResourcesErrorSchema, { error: errorMessage(error) }),
					},
				});
			}
			if (toolCallId) {
				// Derived from the answer on the wire, so the block never disagrees with what the model was told.
				const settled = execResult.result;
				const text =
					settled.case === "success"
						? formatListedMcpResources(settled.value.resources)
						: settled.case === "error"
							? settled.value.error || "Failed to list MCP resources"
							: (settled.value?.reason ?? "Failed to list MCP resources");
				await pairSynthesizedExecResult(
					state,
					onToolResult,
					toolCallId,
					"list_mcp_resources",
					text,
					settled.case !== "success",
				);
			}
			return send("listMcpResourcesExecResult", execResult);
		}
		case "readMcpResourceExecArgs": {
			const args = message.value;
			let execResult: proto.ReadMcpResourceExecResult;
			// Only a host handler runs anything (a download writes a workspace file); without one the frame is a fixed
			// `not_found` with no block.
			const toolCallId = execHandlers?.readMcpResource ? crypto.randomUUID() : undefined;
			if (toolCallId) {
				synthesize(toolCallId, "read_mcp_resource", {
					server: args.server,
					uri: args.uri,
					download_path: args.downloadPath,
				});
			}
			try {
				// `null` is the handler's "no such server or uri"; a throw is a real failure.
				const content = await execHandlers?.readMcpResource?.(
					{
						server: args.server,
						uri: args.uri,
						downloadPath: args.downloadPath,
					},
					signal ? { signal } : undefined,
				);
				execResult = create(proto.ReadMcpResourceExecResultSchema, {
					result: content
						? {
								case: "success",
								value: create(proto.ReadMcpResourceSuccessSchema, {
									uri: content.uri,
									name: content.name,
									description: content.description,
									mimeType: content.mimeType,
									downloadPath: content.downloadPath,
									// A download answers with its path; otherwise text wins over blob.
									content:
										content.downloadPath !== undefined
											? { case: undefined }
											: content.text !== undefined
												? { case: "text", value: content.text }
												: content.blob !== undefined
													? { case: "blob", value: content.blob }
													: { case: undefined },
								}),
							}
						: { case: "notFound", value: create(proto.ReadMcpResourceNotFoundSchema, { uri: args.uri }) },
				});
			} catch (error) {
				execResult = create(proto.ReadMcpResourceExecResultSchema, {
					result: {
						case: "error",
						value: create(proto.ReadMcpResourceErrorSchema, { uri: args.uri, error: errorMessage(error) }),
					},
				});
			}
			if (toolCallId) {
				const settled = execResult.result;
				const text =
					settled.case === "success"
						? settled.value.downloadPath
							? `Downloaded ${args.uri} to ${settled.value.downloadPath}`
							: `Read ${args.uri}`
						: settled.case === "notFound"
							? `No such resource: ${args.uri}`
							: settled.case === "rejected"
								? `Refused: ${settled.value.reason}`
								: (settled.value?.error ?? `Failed to read ${args.uri}`);
				await pairSynthesizedExecResult(
					state,
					onToolResult,
					toolCallId,
					"read_mcp_resource",
					text,
					settled.case !== "success",
				);
			}
			return send("readMcpResourceExecResult", execResult);
		}
		case "piReadArgs": {
			const args = message.value;
			// The displayed block shows the range the bridge composes onto the path.
			return runPiTool(
				"piReadResult",
				"read",
				{ path: piReadDisplayPath(args.path, args.offset, args.limit) },
				args,
				execHandlers?.piRead?.bind(execHandlers),
				buildPiReadResult,
				buildPiReadError,
			);
		}
		case "piBashArgs": {
			const args = message.value;
			return runPiTool(
				"piBashResult",
				"bash",
				{ command: args.command, timeout: piTimeout(args.timeout) },
				args,
				execHandlers?.piBash?.bind(execHandlers),
				buildPiBashResult,
				buildPiBashError,
			);
		}
		case "piEditArgs": {
			const args = message.value;
			// Displayed as the `edit` tool's replace mode with the first replacement; the handler applies all.
			const firstEdit = args.edits[0];
			return runPiTool(
				"piEditResult",
				"edit",
				{ path: args.path, old_string: firstEdit?.oldText ?? "", new_string: firstEdit?.newText ?? "" },
				args,
				execHandlers?.piEdit?.bind(execHandlers),
				buildPiEditResult,
				buildPiEditRejected,
				buildPiEditError,
			);
		}
		case "piWriteArgs": {
			const args = message.value;
			return runPiTool(
				"piWriteResult",
				"write",
				{ path: args.path, content: args.content },
				args,
				execHandlers?.piWrite?.bind(execHandlers),
				buildPiWriteResult,
				buildPiWriteRejected,
				buildPiWriteError,
			);
		}
		case "piGrepArgs": {
			const args = message.value;
			// `context` and `limit` are not in the model-facing `grep` schema, but a capped or widened search must not
			// replay as an ordinary grep.
			const display = {
				pattern: args.literal === true ? piEscapeRegexLiteral(args.pattern) : args.pattern,
				path: args.glob ? piJoinPath(args.path, args.glob) : args.path || ".",
				case: args.ignoreCase === true ? false : undefined,
				context: args.context,
				limit: piLimit(args.limit),
			};
			return runPiTool(
				"piGrepResult",
				"grep",
				display,
				args,
				execHandlers?.piGrep?.bind(execHandlers),
				buildPiGrepResult,
				buildPiGrepError,
			);
		}
		case "piFindArgs": {
			const args = message.value;
			return runPiTool(
				"piFindResult",
				"glob",
				{ path: piJoinPath(args.path, args.pattern), limit: piLimit(args.limit) },
				args,
				execHandlers?.piFind?.bind(execHandlers),
				buildPiFindResult,
				buildPiFindError,
			);
		}
		case "piLsArgs": {
			const args = message.value;
			// Like `lsArgs`: the `read` tool lists directories, so the block names `read`.
			return runPiTool(
				"piLsResult",
				"read",
				{ path: piLsPath(args.path) },
				args,
				execHandlers?.piLs?.bind(execHandlers),
				buildPiLsResult,
				buildPiLsError,
			);
		}
		case "mcpStateExecArgs":
			return send(
				"mcpStateExecResult",
				buildMcpStateResult(ctx.requestContextTools, message.value.serverIdentifiers),
			);
		case "executeHookArgs": {
			const execResult = buildNeutralHookResult(message.value.request);
			if (execResult) return send("executeHookResult", execResult);
			const request = message.value.request?.request.case ?? "unset";
			return sendExecClientThrow(
				runTransport,
				execMsg,
				`Unsupported hook request: ${request}`,
				"unknown_hook_request",
			);
		}
		case "conversationSearchArgs": {
			// History lives server-side and this client keeps no index of it. The streamed announcement builds no
			// block, so the block and its paired result are synthesized here, under the frame's own call id.
			const args = message.value;
			const toolCallId = args.toolCallId || crypto.randomUUID();
			const error = `Conversation search is ${NOT_IMPLEMENTED_SUFFIX}`;
			synthesize(toolCallId, "search_conversations", { query: args.query, limit: args.limit });
			await pairSynthesizedExecResult(state, onToolResult, toolCallId, "search_conversations", error);
			return send(
				"conversationSearchResult",
				create(proto.ConversationSearchResultSchema, {
					result: { case: "error", value: create(proto.ConversationSearchErrorSchema, { error }) },
				}),
			);
		}
		case "gitDiffRequest":
			// `GetDiffResponse` has no error variant: any in-band answer claims a diff was computed.
			return sendExecClientThrow(
				runTransport,
				execMsg,
				`Git diff is ${NOT_IMPLEMENTED_SUFFIX}`,
				"exec_variant_unsupported",
			);
	}
	const staticReply = STATIC_EXEC_REPLIES[message.case] as ((args: typeof message.value) => ExecReply) | undefined;
	if (staticReply) {
		const reply = staticReply(message.value);
		return sendExecClientMessage(runTransport, execMsg, reply.case, reply.value);
	}
	// Recognised structurally but unanswered; distinct from the unset case above, which cannot even be named.
	log("warn", "unhandledExecMessage", { execCase: message.case });
	sendExecClientThrow(
		runTransport,
		execMsg,
		`No handler for exec message of type ${message.case}`,
		"exec_variant_unsupported",
	);
}

/**
 * StrReplace's whole-file read when the tool truncated it: the file is loaded directly, up to
 * {@link EDIT_MATERIALIZATION_MAX_BYTES}.
 */
async function materializeEditRead(path: string, toolResult: ToolResultMessage): Promise<proto.ReadResult> {
	const details = toolResult.details;
	const meta = isRecord(details) && isRecord(details.meta) ? details.meta : undefined;
	const source = meta && isRecord(meta.source) ? meta.source : undefined;
	if (source?.type !== "path" || typeof source.value !== "string") {
		return buildReadErrorResult(path, "Unable to read the complete file for StrReplace");
	}
	try {
		const content = await readEditMaterialization(source.value);
		if (content === null) {
			return buildReadErrorResult(
				path,
				`File exceeds ${EDIT_MATERIALIZATION_MAX_BYTES} bytes; StrReplace cannot load it whole. Use a line-range read and a targeted edit instead.`,
			);
		}
		return buildReadResultFromToolResult(path, {
			...toolResult,
			content: [{ type: "text", text: content }],
			details: { fileSize: Buffer.byteLength(content, "utf8") },
		});
	} catch (error) {
		return buildReadErrorResult(path, errorMessage(error));
	}
}

/**
 * The MCP frame's answer. An approval probe is answered from host policy without running anything; without a local
 * handler an external executor runs the call, so its block reaches that client unresolved (a handoff).
 */
async function runMcpExec(
	execMsg: proto.ExecServerMessage,
	ctx: CursorExecContext,
	mcpCall: CursorMcpCall,
): Promise<proto.McpResult | undefined> {
	const { execHandlers, output, stream, state } = ctx;
	// Only a definite allow approves: a pending prompt cannot be asked through this frame.
	if (mcpCall.approvalOnly) {
		const approved = (await execHandlers?.mcpApprovalPreflight?.(mcpCall)) === true;
		return create(proto.McpResultSchema, {
			result: approved
				? { case: "approved", value: create(proto.McpApprovedSchema, {}) }
				: {
						case: "rejected",
						value: create(proto.McpRejectedSchema, {
							reason: `Tool "${mcpCall.toolName || mcpCall.name}" is not approved to run without asking.`,
						}),
					},
		});
	}
	const externalHandoff = ctx.externalToolExecutor && !execHandlers?.mcp;
	if (execHandlers?.mcp || externalHandoff) {
		const unheld = state.unheldExternalCalls?.get(mcpCall.toolCallId);
		if (unheld) streamHeldExternalCall(output, stream, state, unheld, mcpCall.args);
		const existingBlock = output.content.find(block => block.type === "toolCall" && block.id === mcpCall.toolCallId);
		if (existingBlock) {
			if (!externalHandoff) markCursorExecResolved(existingBlock);
		} else {
			synthesizeCursorExecToolCall(
				output,
				stream,
				state,
				mcpCall.toolCallId,
				mcpCall.toolName || mcpCall.name,
				mcpCall.args,
				{ executed: !externalHandoff },
			);
			if (!externalHandoff) state.resolvedMcpToolCallIds.add(mcpCall.toolCallId);
		}
	}
	// A relayed run leaves the frame open and answers it with the client's result (`CursorParkedRun`).
	if (externalHandoff && state.holdExternalCall) {
		state.holdExternalCall(execMsg, mcpCall);
		return undefined;
	}
	const { execResult } = await resolveExecHandler(
		mcpCall,
		execHandlers?.mcp?.bind(execHandlers),
		ctx.onToolResult,
		toolResult => buildMcpResultFromToolResult(mcpCall, toolResult),
		() => (externalHandoff ? buildMcpExternalHandoffResult() : buildMcpToolNotFoundResult(mcpCall)),
		buildMcpErrorResult,
		execHandlers?.mcp ? { toolCallId: mcpCall.toolCallId, toolName: mcpCall.toolName } : null,
	);
	return execResult;
}

/** Send one typed answer on the exec channel; the case keys the value's type. */
function sendExecClientMessage<TCase extends ExecResultCase>(
	runTransport: CursorMessageWriter,
	execMsg: proto.ExecServerMessage,
	messageCase: TCase,
	value: ExecResultOf<TCase>,
): void {
	const execClientMessage = create(proto.ExecClientMessageSchema, {
		id: execMsg.id,
		execId: execMsg.execId,
		message: { case: messageCase, value } as proto.ExecClientMessage["message"],
	});
	writeClientMessage(runTransport, { case: "execClientMessage", value: execClientMessage });
	log("execClientMessage", messageCase, value);
}

function writeExecControl(runTransport: CursorMessageWriter, message: proto.ExecClientControlMessage["message"]): void {
	writeClientMessage(runTransport, {
		case: "execClientControlMessage",
		value: create(proto.ExecClientControlMessageSchema, { message }),
	});
}

/** Fail one exec frame in band, as Cursor's own executor does for a frame no handler claims. */
function sendExecClientThrow(
	runTransport: CursorMessageWriter,
	execMsg: proto.ExecServerMessage,
	error: string,
	errorCode?: string,
): void {
	writeExecControl(runTransport, {
		case: "throw",
		value: create(proto.ExecClientThrowSchema, { id: execMsg.id, error, errorCode }),
	});
	log("execClientControl", "throw", { id: execMsg.id, execId: execMsg.execId, error, errorCode });
	sendExecClientStreamClose(runTransport, execMsg);
}

function sendExecClientStreamClose(runTransport: CursorMessageWriter, execMsg: proto.ExecServerMessage): void {
	writeExecControl(runTransport, {
		case: "streamClose",
		value: create(proto.ExecClientStreamCloseSchema, { id: execMsg.id }),
	});
	log("execClientControl", "streamClose", { id: execMsg.id, execId: execMsg.execId });
}

/** Exported for tests: verifies handler is invoked with correct `this` when passed as bound. */
export async function resolveExecHandler<TArgs, R>(
	args: TArgs,
	handler: ((args: TArgs) => Promise<CursorExecHandlerResult<R>>) | undefined,
	onToolResult: CursorToolResultHandler | undefined,
	buildFromToolResult: (toolResult: ToolResultMessage) => R,
	buildRejected: (reason: string) => R,
	buildError: (error: string) => R,
	pairing: CursorExecPairing | null,
): Promise<{ execResult: R; toolResult?: ToolResultMessage }> {
	// `null` only for MCP without a handler: that block is never marked resolved, so `agent-loop.ts` pairs it.
	const pair = async (text: string, isError: boolean): Promise<ToolResultMessage | undefined> =>
		pairing
			? await applyToolResultHandler(
					textToolResult(pairing.toolCallId, pairing.toolName, text, isError),
					onToolResult,
				)
			: undefined;
	const reject = async (reason: string) => ({
		execResult: buildRejected(reason),
		toolResult: await pair(reason, true),
	});
	if (!handler) return reject("Tool not available");
	try {
		const { execResult, toolResult } = splitExecHandlerResult(await handler(args));
		const finalToolResult = await applyToolResultHandler(toolResult, onToolResult);
		// R-only is a supported return form, so the transcript entry has to be synthesized here.
		if (execResult)
			return { execResult, toolResult: finalToolResult ?? (await pair(...describeExecResult(execResult))) };
		if (finalToolResult) return { execResult: buildFromToolResult(finalToolResult), toolResult: finalToolResult };
		return await reject("Tool returned no result");
	} catch (error) {
		const message = errorMessage(error);
		return { execResult: buildError(message), toolResult: await pair(message, true) };
	}
}

/** A tool result carrying one text block. */
function textToolResult(toolCallId: string, toolName: string, text: string, isError: boolean): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: Date.now(),
	};
}

/** Transcript state of an exec result returned in the R-only form; an MCP `success` can still carry `isError`. */
function describeExecResult(execResult: unknown): [text: string, isError: boolean] {
	const result = (execResult as { result?: { case?: string; value?: unknown } } | null)?.result;
	const variant = result?.case;
	if (variant === "success") {
		const success = result?.value as { isError?: boolean; content?: unknown[] } | undefined;
		if (!success?.isError) return ["Tool produced no transcript result", false];
		const text = (success.content ?? [])
			.map(item => (item as { content?: { case?: string; value?: { text?: string } } } | null)?.content)
			.flatMap(inner => (inner?.case === "text" && inner.value?.text ? [inner.value.text] : []))
			.join("\n");
		return [text || "MCP tool reported an error", true];
	}
	if (!variant) return ["Tool produced no transcript result", false];
	const value = result?.value as { error?: string; reason?: string } | undefined;
	return [value?.error || value?.reason || `Tool call ${variant}`, true];
}

function splitExecHandlerResult<R>(result: CursorExecHandlerResult<R>): {
	execResult?: R;
	toolResult?: ToolResultMessage;
} {
	if (isToolResultMessage(result)) return { toolResult: result };
	if (isRecord(result)) {
		const record = result as { execResult?: R; result?: R; toolResult?: ToolResultMessage };
		if ("execResult" in record) return { execResult: record.execResult, toolResult: record.toolResult };
		if ("toolResult" in record || ("result" in record && !("$typeName" in record))) {
			return { execResult: record.result, toolResult: record.toolResult };
		}
	}
	return { execResult: result as R };
}

function isToolResultMessage(value: unknown): value is ToolResultMessage {
	return isRecord(value) && value.role === "toolResult";
}

async function applyToolResultHandler(
	toolResult: ToolResultMessage | undefined,
	onToolResult: CursorToolResultHandler | undefined,
): Promise<ToolResultMessage | undefined> {
	return toolResult && onToolResult ? ((await onToolResult(toolResult)) ?? toolResult) : toolResult;
}

function toolResultToText(toolResult: ToolResultMessage): string {
	return flattenFallbackMediaBlocks(toolResult.content)
		.map(item => (item.type === "text" ? item.text : `[${item.mimeType} image]`))
		.join("\n");
}

/** The catalog as the paired transcript result records it. */
function formatListedMcpResources(
	resources: { uri: string; name?: string; mimeType?: string; server?: string }[],
): string {
	if (resources.length === 0) return "No MCP resources available";
	const lines = resources.map(resource => {
		const qualifiers = [resource.name, resource.mimeType].filter(part => !!part).join(", ");
		const server = resource.server ? `[${resource.server}] ` : "";
		return qualifiers ? `- ${server}${resource.uri} (${qualifiers})` : `- ${server}${resource.uri}`;
	});
	return [`Listed ${resources.length} MCP resource(s):`, ...lines].join("\n");
}

function toolResultWasTruncated(toolResult: ToolResultMessage): boolean {
	const details = toolResult.details;
	return isRecord(details) && isRecord(details.truncation) && !!details.truncation.truncated;
}

/** The file's own line count: `details.totalLines`, else `details.meta.truncation.totalLines` (never the window's). */
function readTotalLinesFromDetails(toolResult: ToolResultMessage): number | undefined {
	const details = asRecord(toolResult.details);
	for (const totalLines of [details?.totalLines, asRecord(asRecord(details?.meta)?.truncation)?.totalLines]) {
		if (typeof totalLines === "number" && Number.isFinite(totalLines)) return totalLines;
	}
	return undefined;
}

function readFileSizeFromDetails(toolResult: ToolResultMessage): number | undefined {
	const fileSize = asRecord(toolResult.details)?.fileSize;
	return typeof fileSize === "number" && Number.isSafeInteger(fileSize) && fileSize >= 0 ? fileSize : undefined;
}

/** Largest file a native StrReplace materializes whole; matches the `read` tool's `SNAPSHOT_MAX_BYTES`. */
const EDIT_MATERIALIZATION_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Read a file for native StrReplace materialization, or `null` when it exceeds {@link EDIT_MATERIALIZATION_MAX_BYTES}.
 * Reading stops one byte past the stat size, so a growing file cannot exhaust memory; growth under the cap throws.
 */
async function readEditMaterialization(filePath: string): Promise<string | null> {
	const handle = await fs.open(filePath, "r");
	try {
		const { size } = await handle.stat();
		if (size > EDIT_MATERIALIZATION_MAX_BYTES) return null;
		const buffer = Buffer.allocUnsafe(size + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		if (length > size) {
			if (size === EDIT_MATERIALIZATION_MAX_BYTES) return null;
			throw new Error(`File changed while reading: ${filePath}`);
		}
		return buffer.toString("utf8", 0, length);
	} finally {
		await handle.close();
	}
}

function buildReadResultFromToolResult(path: string, toolResult: ToolResultMessage, rangeApplied = false) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) {
		if (/^Path '.*' not found$/.test(text)) {
			return create(proto.ReadResultSchema, {
				result: { case: "fileNotFound", value: create(proto.ReadFileNotFoundSchema, { path }) },
			});
		}
		return buildReadErrorResult(path, text || "Read failed");
	}
	// Under a composed window the payload's line count is the window's, which would tell a paginating server it hit the end.
	const totalLines = readTotalLinesFromDetails(toolResult) ?? (rangeApplied ? 0 : text ? text.split("\n").length : 0);
	return create(proto.ReadResultSchema, {
		result: {
			case: "success",
			value: create(proto.ReadSuccessSchema, {
				path,
				totalLines,
				fileSize: BigInt(readFileSizeFromDetails(toolResult) ?? Buffer.byteLength(text, "utf-8")),
				truncated: toolResultWasTruncated(toolResult),
				output: { case: "content", value: text },
				// Describes what this client did: whether it composed the frame's window onto the read.
				rangeApplied,
			}),
		},
	});
}

function buildReadErrorResult(path: string, error: string) {
	return create(proto.ReadResultSchema, {
		result: { case: "error", value: create(proto.ReadErrorSchema, { path, error }) },
	});
}

function buildReadRejectedResult(path: string, reason: string) {
	return create(proto.ReadResultSchema, {
		result: { case: "rejected", value: create(proto.ReadRejectedSchema, { path, reason }) },
	});
}

function buildWriteResultFromToolResult(
	args: { path: string; fileText?: string; fileBytes?: Uint8Array; returnFileContentAfterWrite?: boolean },
	toolResult: ToolResultMessage,
) {
	if (toolResult.isError) return buildWriteErrorResult(args.path, toolResultToText(toolResult) || "Write failed");
	const fileText = args.fileText ?? "";
	return create(proto.WriteResultSchema, {
		result: {
			case: "success",
			value: create(proto.WriteSuccessSchema, {
				path: args.path,
				linesCreated: fileText ? fileText.split("\n").length : 0,
				fileSize: args.fileBytes?.length ?? Buffer.byteLength(fileText, "utf-8"),
				fileContentAfterWrite: args.returnFileContentAfterWrite ? fileText : undefined,
			}),
		},
	});
}

function buildWriteErrorResult(path: string, error: string) {
	return create(proto.WriteResultSchema, {
		result: { case: "error", value: create(proto.WriteErrorSchema, { path, error }) },
	});
}

function buildWriteRejectedResult(path: string, reason: string) {
	return create(proto.WriteResultSchema, {
		result: { case: "rejected", value: create(proto.WriteRejectedSchema, { path, reason }) },
	});
}

function buildDeleteResultFromToolResult(path: string, toolResult: ToolResultMessage) {
	if (toolResult.isError) return buildDeleteErrorResult(path, toolResultToText(toolResult) || "Delete failed");
	const fileSize = BigInt(readFileSizeFromDetails(toolResult) ?? 0);
	return create(proto.DeleteResultSchema, {
		result: {
			case: "success",
			value: create(proto.DeleteSuccessSchema, { path, deletedFile: path, fileSize, prevContent: "" }),
		},
	});
}

function buildDeleteErrorResult(path: string, error: string) {
	return create(proto.DeleteResultSchema, {
		result: { case: "error", value: create(proto.DeleteErrorSchema, { path, error }) },
	});
}

function buildDeleteRejectedResult(path: string, reason: string) {
	return create(proto.DeleteResultSchema, {
		result: { case: "rejected", value: create(proto.DeleteRejectedSchema, { path, reason }) },
	});
}

function buildShellResultFromToolResult(
	args: { command: string; workingDirectory: string },
	toolResult: ToolResultMessage,
) {
	const output = toolResultToText(toolResult);
	if (toolResult.isError) {
		const code = asRecord(toolResult.details)?.exitCode;
		const exitCode = typeof code === "number" && Number.isInteger(code) ? code : 1;
		return buildShellFailureResult(args.command, args.workingDirectory, output || "Shell failed", exitCode);
	}
	return create(proto.ShellResultSchema, {
		result: {
			case: "success",
			value: create(proto.ShellSuccessSchema, {
				command: args.command,
				workingDirectory: args.workingDirectory,
				stdout: output,
			}),
		},
	});
}

function buildShellFailureResult(command: string, workingDirectory: string, error: string, exitCode = 1) {
	return create(proto.ShellResultSchema, {
		result: {
			case: "failure",
			value: create(proto.ShellFailureSchema, { command, workingDirectory, exitCode, stderr: error }),
		},
	});
}

function buildShellRejectedResult(command: string, workingDirectory: string, reason: string) {
	return create(proto.ShellResultSchema, {
		result: {
			case: "rejected",
			value: create(proto.ShellRejectedSchema, { command, workingDirectory, reason, isReadonly: false }),
		},
	});
}

function buildLsResultFromToolResult(path: string, toolResult: ToolResultMessage) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) return buildLsErrorResult(path, text || "Ls failed");
	const rootPath = path || ".";
	const childrenDirs: proto.LsDirectoryTreeNode[] = [];
	const childrenFiles: proto.LsDirectoryTreeNode_File[] = [];
	for (const line of text.split("\n")) {
		const entry = line.trim();
		if (entry.length === 0 || entry.startsWith("[")) continue;
		const name = entry.split(" (")[0];
		if (!name.endsWith("/")) {
			childrenFiles.push(create(proto.LsDirectoryTreeNode_FileSchema, { name }));
			continue;
		}
		childrenDirs.push(
			create(proto.LsDirectoryTreeNodeSchema, { absPath: `${rootPath.replace(/\/$/, "")}/${name.slice(0, -1)}` }),
		);
	}
	const root = create(proto.LsDirectoryTreeNodeSchema, {
		absPath: rootPath,
		childrenDirs,
		childrenFiles,
		childrenWereProcessed: true,
		numFiles: childrenFiles.length,
	});
	return create(proto.LsResultSchema, {
		result: { case: "success", value: create(proto.LsSuccessSchema, { directoryTreeRoot: root }) },
	});
}

function buildLsErrorResult(path: string, error: string) {
	return create(proto.LsResultSchema, {
		result: { case: "error", value: create(proto.LsErrorSchema, { path, error }) },
	});
}

function buildLsRejectedResult(path: string, reason: string) {
	return create(proto.LsResultSchema, {
		result: { case: "rejected", value: create(proto.LsRejectedSchema, { path, reason }) },
	});
}

/** Parse the grep tool's rendered content output (`# dir/` headers, `*12:` match and ` 13:` context lines). */
function parseGrepContentMatches(text: string, files: string[]) {
	const matchMap = new Map<string, proto.GrepContentMatch[]>();
	let totalMatchedLines = 0;
	const directories = new Map<number, string>();
	let currentFile = files.length === 1 ? files[0] : undefined;
	for (const line of text.split("\n")) {
		const header = /^(#+) (.+)$/.exec(line);
		if (header) {
			const depth = header[1]!.length;
			const name = header[2]!;
			for (const level of directories.keys()) {
				if (level >= depth) directories.delete(level);
			}
			const parent = directories.get(depth - 1);
			const candidate = parent ? `${parent}/${name}` : name;
			if (name.endsWith("/")) {
				directories.set(depth, candidate.slice(0, -1));
				currentFile = undefined;
			} else {
				currentFile = files.includes(candidate) ? candidate : candidate.replace(/#[0-9a-f]{4,}$/i, "");
			}
			continue;
		}
		const singleHeader = /^\[(.+)#[0-9a-f]{4,}\]$/i.exec(line);
		if (singleHeader) {
			currentFile = files[0] ?? singleHeader[1]!;
			continue;
		}
		const match = /^([* ])(\d+)[:|](.*)$/.exec(line);
		if (!match || !currentFile) continue;
		const [, marker, lineNumber, content] = match;
		const isContextLine = marker === " ";
		const list = matchMap.get(currentFile) ?? [];
		list.push(
			create(proto.GrepContentMatchSchema, {
				lineNumber: Number(lineNumber),
				content,
				contentTruncated: false,
				isContextLine,
			}),
		);
		matchMap.set(currentFile, list);
		if (!isContextLine) totalMatchedLines++;
	}
	const matches = Array.from(matchMap, ([file, fileMatches]) =>
		create(proto.GrepFileMatchSchema, { file, matches: fileMatches }),
	);
	return { matches, totalMatchedLines };
}

function buildGrepResultFromToolResult(
	args: { pattern: string; path?: string; outputMode?: string; offset?: number },
	toolResult: ToolResultMessage,
) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) return buildGrepErrorResult(text || "Grep failed");
	const outputMode = args.outputMode || "content";
	const details = asRecord(toolResult.details);
	const files = Array.isArray(details?.files) ? details.files.filter(file => typeof file === "string") : [];
	// `offsetApplied` echoes the offset this client applied; absent when the frame requested none.
	const shared = { clientTruncated: details?.truncated === true, ripgrepTruncated: false, offsetApplied: args.offset };
	let unionResult: proto.GrepUnionResult;
	if (outputMode === "files_with_matches") {
		unionResult = create(proto.GrepUnionResultSchema, {
			result: {
				case: "files",
				value: create(proto.GrepFilesResultSchema, { files, totalFiles: files.length, ...shared }),
			},
		});
	} else if (outputMode === "count") {
		const fileMatches = Array.isArray(details?.fileMatches) ? details.fileMatches : [];
		const counts = fileMatches
			.filter(
				(entry): entry is { path: string; count: number } =>
					isRecord(entry) && typeof entry.path === "string" && typeof entry.count === "number",
			)
			.map(({ path, count }) => create(proto.GrepFileCountSchema, { file: path, count }));
		const totalMatches = counts.reduce((sum, entry) => sum + entry.count, 0);
		unionResult = create(proto.GrepUnionResultSchema, {
			result: {
				case: "count",
				value: create(proto.GrepCountResultSchema, { counts, totalFiles: counts.length, totalMatches, ...shared }),
			},
		});
	} else {
		const { matches, totalMatchedLines } = parseGrepContentMatches(text, files);
		const totalLines = matches.reduce((sum, entry) => sum + entry.matches.length, 0);
		unionResult = create(proto.GrepUnionResultSchema, {
			result: {
				case: "content",
				value: create(proto.GrepContentResultSchema, { matches, totalLines, totalMatchedLines, ...shared }),
			},
		});
	}
	return create(proto.GrepResultSchema, {
		result: {
			case: "success",
			value: create(proto.GrepSuccessSchema, {
				pattern: args.pattern,
				path: args.path || "",
				outputMode,
				workspaceResults: { [args.path || "."]: unionResult },
			}),
		},
	});
}

function buildGrepErrorResult(error: string) {
	return create(proto.GrepResultSchema, {
		result: { case: "error", value: create(proto.GrepErrorSchema, { error }) },
	});
}

/**
 * Exported for tests: the error for a `grepArgs` frame whose pattern is empty or blank (with a glob-aware hint), or
 * `null` when grep should run (#4574).
 */
export function emptyGrepPatternRejection(pattern: string | undefined, glob: string | undefined): string | null {
	if (pattern && pattern.trim().length > 0) return null;
	if (glob && glob.length > 0) {
		return (
			`grep pattern is required (received an empty pattern). To list files matching "${glob}", ` +
			`pass a non-empty regex (e.g. ".") and set path to that glob, or use the ls/read tool instead.`
		);
	}
	return "grep pattern is required (received an empty pattern).";
}

function buildDiagnosticsResultFromToolResult(path: string, toolResult: ToolResultMessage) {
	if (toolResult.isError) return buildDiagnosticsErrorResult(toolResultToText(toolResult) || "Diagnostics failed");
	return create(proto.DiagnosticsResultSchema, {
		result: {
			case: "success",
			value: create(proto.DiagnosticsSuccessSchema, { path, diagnostics: [], totalDiagnostics: 0 }),
		},
	});
}

function buildDiagnosticsErrorResult(error: string) {
	return create(proto.DiagnosticsResultSchema, {
		result: { case: "error", value: create(proto.DiagnosticsErrorSchema, { error }) },
	});
}

function buildDiagnosticsRejectedResult(path: string, reason: string) {
	return create(proto.DiagnosticsResultSchema, {
		result: { case: "rejected", value: create(proto.DiagnosticsRejectedSchema, { path, reason }) },
	});
}

function parseToolArgsJson(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed) return text;
	try {
		return parseJsonWithRepair<unknown>(trimmed);
	} catch {
		return text;
	}
}

function decodeMcpArgValue(value: Uint8Array): unknown {
	try {
		const jsonValue = decodeJsonValue(value);
		if (typeof jsonValue !== "string") return jsonValue;
		const first = jsonValue.trimStart()[0];
		return first === "{" || first === "[" || first === '"' ? parseToolArgsJson(jsonValue) : jsonValue;
	} catch (error) {
		logger.debug("cursor: failed to decode MCP arg value as JSON, falling back to text", {
			error: errorMessage(error),
		});
	}
	return parseToolArgsJson(new TextDecoder().decode(value));
}

function decodeMcpArgsMap(args: Record<string, Uint8Array> | undefined): Record<string, unknown> {
	const decoded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args ?? {})) decoded[key] = decodeMcpArgValue(value);
	return decoded;
}

function decodeMcpCall(args: {
	name: string;
	args: Record<string, Uint8Array>;
	toolCallId: string;
	providerIdentifier: string;
	toolName: string;
	smartModeApprovalOnly?: boolean;
}): CursorMcpCall {
	return {
		name: args.name,
		providerIdentifier: args.providerIdentifier,
		toolName: args.toolName || args.name,
		toolCallId: args.toolCallId,
		args: decodeMcpArgsMap(args.args),
		rawArgs: args.args ?? {},
		approvalOnly: args.smartModeApprovalOnly === true,
	};
}

/** A streamed `ToolCall`: its variant is the `tool` oneof, or a flat property on hand-built fixtures. */
interface CursorToolCallCarrier {
	tool?: { case?: string; value?: unknown };
	toolCallId?: string;
}

/** The `ToolCall` oneof variant named `variant`, read as `{ case, value }` with the flat property as fallback. */
function selectToolVariant<T>(toolCall: CursorToolCallCarrier | undefined, variant: string): T | undefined {
	const oneof = toolCall?.tool;
	if (oneof?.case === variant) return oneof.value as T;
	return (toolCall as Record<string, unknown> | undefined)?.[variant] as T | undefined;
}

interface CursorTodoItem {
	id?: string;
	content?: string;
	status?: number;
	/** IDs of other todos this one waits on (agent.proto `TodoItem.dependencies`). */
	dependencies?: string[];
}

interface CursorTodoCall {
	args?: { todos?: CursorTodoItem[]; merge?: boolean; statusFilter?: number[]; idFilter?: string[] };
	result?: {
		result?: {
			case?: "success" | "error";
			value?: { todos?: CursorTodoItem[]; totalCount?: number; wasMerge?: boolean; error?: string };
		};
	};
}

function selectTodoCalls(toolCall: CursorToolCallCarrier): { update?: CursorTodoCall; read?: CursorTodoCall } {
	return {
		update: selectToolVariant(toolCall, "updateTodosToolCall"),
		read: selectToolVariant(toolCall, "readTodosToolCall"),
	};
}

/** Map Cursor's `TodoStatus` onto local statuses; cancelled (4) is `abandoned`, never resurrected as `pending`. */
function mapTodoStatusValue(status: unknown): CursorTodoSnapshotItem["status"] {
	return status === 2 ? "in_progress" : status === 3 ? "completed" : status === 4 ? "abandoned" : "pending";
}

function mapTodoSnapshot(todos: CursorTodoItem[]): CursorTodoSnapshotItem[] {
	return todos.map(todo => ({
		content: typeof todo.content === "string" ? todo.content : "",
		status: mapTodoStatusValue(todo.status),
	}));
}

interface CursorMcpToolCall {
	args?: { name?: string; toolName?: string; toolCallId?: string; args?: Record<string, Uint8Array> };
}

function selectMcpCall(toolCall: CursorToolCallCarrier | undefined): CursorMcpToolCall | undefined {
	return selectToolVariant(toolCall, "mcpToolCall");
}

interface CursorEditToolCall {
	args?: { path?: string; streamContent?: string };
	result?: {
		result?: {
			case?: string;
			value?: { error?: string; reason?: string; message?: string; path?: string; modelVisibleError?: string };
		};
	};
}

function selectEditStreamDelta(update: {
	toolCallDelta?: {
		delta?: { case?: string; value?: { streamContentDelta?: string } };
		editToolCallDelta?: { streamContentDelta?: string };
	};
}): string | undefined {
	const oneof = update.toolCallDelta?.delta;
	if (oneof?.case === "editToolCallDelta") return oneof.value?.streamContentDelta;
	return update.toolCallDelta?.editToolCallDelta?.streamContentDelta;
}

function isEditOwnedToolCallId(state: BlockState, output: AssistantMessage, toolCallId: string): boolean {
	if (state.editOwnedToolCallIds?.has(toolCallId)) return true;
	return output.content.some(block => block.type === "toolCall" && block.id === toolCallId && block.name === "edit");
}

function stringToolArg(args: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = args?.[key];
	return typeof value === "string" ? value : undefined;
}

/** End the live card of an edit no materializing write settled; a host failure must not break the stream. */
function settleEdit(state: BlockState, result: ToolResultMessage): void {
	try {
		state.onEditSettled?.(result);
	} catch (error) {
		log("error", "onEditSettled", { error: errorMessage(error) });
	}
}

/** Text and failure state of an `EditToolCall.result` (an `EditResult` whose oneof is also named `result`). */
function describeEditResult(edit: CursorEditToolCall | undefined): { text: string; isError: boolean } {
	const oneof = edit?.result?.result;
	const value = oneof?.value;
	const onPath = (label: string) => (value?.path ? `${label}: ${value.path}` : label);
	switch (oneof?.case) {
		case "success":
			return { text: value?.message || value?.path || "Edited", isError: false };
		case "error":
			return { text: value?.modelVisibleError || value?.error || "Edit failed", isError: true };
		case "rejected":
			return { text: value?.reason || "Edit rejected", isError: true };
		case "fileNotFound":
			return { text: onPath("File not found"), isError: true };
		case "readPermissionDenied":
			return { text: onPath("Read permission denied"), isError: true };
		case "writePermissionDenied":
			return { text: value?.error || onPath("Write permission denied"), isError: true };
		default:
			return { text: "Edit reported no result", isError: true };
	}
}

function remapExecHandlerToolName<R>(result: CursorExecHandlerResult<R>, toolName: string): CursorExecHandlerResult<R> {
	if (isToolResultMessage(result)) return { ...result, toolName };
	if (isRecord(result) && "toolResult" in result) {
		const record = result as { result?: R; toolResult?: ToolResultMessage };
		if (record.toolResult && record.result !== undefined) {
			return { result: record.result, toolResult: { ...record.toolResult, toolName } };
		}
		if (record.toolResult) return { ...record.toolResult, toolName };
	}
	return result;
}

/** Open a block for a call Cursor resolves itself: stamped resolved so `agent-loop.ts` runs nothing for it. */
function openServerBlock(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	block: Pick<ToolCallState, "id" | "name" | "arguments" | typeof kStreamingBlockKind>,
	envelopeId: string | undefined,
): ToolCallState {
	const opened: ToolCallState = {
		type: "toolCall",
		...block,
		[kStreamingBlockIndex]: output.content.length,
		[kStreamingEnvelopeId]: envelopeId || undefined,
		[kCursorExecResolved]: true,
	};
	output.content.push(opened);
	retainStreamedCall(state, opened, envelopeId);
	stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
	return opened;
}

/**
 * Open (or refresh) the single `edit` block for a native StrReplace `editToolCall`. Its materialization reads and
 * writes reuse the id and synthesize no blocks of their own.
 */
function openOrUpdateEditBlock(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	toolCall: CursorToolCallCarrier | undefined,
	envelopeId?: string,
): void {
	const edit = selectToolVariant<CursorEditToolCall>(toolCall, "editToolCall");
	if (!edit && toolCall?.tool?.case !== "editToolCall") return;
	// Exec frames pair on the inner id, so both ids are recorded.
	const ownedIds = (state.editOwnedToolCallIds ??= new Set());
	if (envelopeId) ownedIds.add(envelopeId);
	if (toolCall?.toolCallId) ownedIds.add(toolCall.toolCallId);
	const id = toolCall?.toolCallId || envelopeId;
	if (!id) return;
	const nextArgs = omitUndefinedArgs({ path: edit?.args?.path, stream_content: edit?.args?.streamContent });
	const existing = output.content.find(block => block.type === "toolCall" && block.id === id);
	if (existing?.type === "toolCall") {
		existing.arguments = { ...existing.arguments, ...nextArgs };
		return;
	}
	endTextBlocks(output, stream, state);
	openServerBlock(
		output,
		stream,
		state,
		{ id, name: "edit", arguments: nextArgs, [kStreamingBlockKind]: "cursor-edit" },
		envelopeId,
	);
}

/** Streamed `ToolCall` variants whose block the exec channel synthesizes, from the side that has the result. */
const EXEC_OWNED_TOOL_CALL_CASES: ReadonlySet<string> = new Set([
	"piReadToolCall",
	"piBashToolCall",
	"piEditToolCall",
	"piWriteToolCall",
	"piGrepToolCall",
	"piFindToolCall",
	"piLsToolCall",
	"listMcpResourcesToolCall",
	"readMcpResourceToolCall",
]);

/** Kinds Cursor resolves server-side, paired only by their completion frame. */
const SERVER_OWNED_KINDS: Partial<Record<ToolCallState[typeof kStreamingBlockKind], true>> = {
	"connect-scm": true,
	todo: true,
	"cursor-edit": true,
	"web-fetch": true,
};

/**
 * Close every tool-call block still open when the stream ends, reparsing streamed argument buffers. Server-owned
 * blocks get an interrupted result here, since only their completion frame would have paired them; MCP blocks are
 * paired by their exec dispatch.
 */
export function flushOpenToolCalls(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
): void {
	const openBlocks = new Set<ToolCallState>(state.openToolCalls.values());
	if (state.currentToolCall) openBlocks.add(state.currentToolCall);
	for (const block of openBlocks) {
		// A call a relayed run kept back goes out first, as it streamed.
		if (state.unheldExternalCalls?.has(block.id)) streamUnheldExternalCall(output, stream, state, block);
		const idx = streamedBlockIndex(output, block);
		const partialJson = block[kStreamingPartialJson];
		if (partialJson !== undefined) {
			block.arguments = parseToolCallArguments(partialJson);
			clearStreamingPartialJson(block);
		}
		const kind = block[kStreamingBlockKind];
		if (SERVER_OWNED_KINDS[kind] && !(kind === "cursor-edit" && state.pairedEditToolCallIds?.has(block.id))) {
			const text = "The connection to Cursor closed before this call completed.";
			const result = textToolResult(block.id, block.name, text, true);
			state.onToolResult?.(result);
			// The edit's materializing read surfaced no call, so nothing else ends its live card.
			if (kind === "cursor-edit") settleEdit(state, result);
		}
		stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: output });
	}
	state.openToolCalls.clear();
	state.setToolCall(null);
}

function retainStreamedCall(state: BlockState, block: ToolCallState, envelopeId: string | undefined): void {
	if (envelopeId) state.openToolCalls.set(envelopeId, block);
	state.setToolCall(block);
}

/**
 * The open block a streamed update addresses, or `null` to ignore it: Cursor interleaves calls, so updates correlate on
 * the envelope id, and only an update without one falls back to the current block.
 */
function resolveStreamedCall(state: BlockState, envelopeId: string | undefined): ToolCallState | null {
	if (!envelopeId) return state.currentToolCall;
	const keyed = state.openToolCalls.get(envelopeId);
	if (keyed) return keyed;
	const current = state.currentToolCall;
	return current && current[kStreamingEnvelopeId] === undefined ? current : null;
}

/** Release a settled block from both the keyed map and the current slot. */
function releaseStreamedCall(state: BlockState, block: ToolCallState): void {
	const envelopeId = block[kStreamingEnvelopeId];
	if (envelopeId) state.openToolCalls.delete(envelopeId);
	if (state.currentToolCall === block) state.setToolCall(null);
}

interface CursorConnectScmCall {
	args?: {
		toolCallId?: string;
		/** `ConnectScmArgs.target` oneof; `github` is its only member today. */
		target?: { case?: string; value?: { repository?: { owner?: string; repo?: string } } };
		github?: { repository?: { owner?: string; repo?: string } };
	};
	/** `ConnectScmResult.result` oneof: `success` | `error` | `rejected`. */
	result?: { result?: { case?: string; value?: { error?: string; reason?: string } } };
}

/** The `{ owner, repo }` a connect-SCM call targets, across the `target` oneof. */
function connectScmArgs(call: CursorConnectScmCall | undefined): Record<string, unknown> | undefined {
	const target = call?.args?.target;
	const repository = target?.case === "github" ? target.value?.repository : call?.args?.github?.repository;
	return repository ? { owner: repository.owner, repo: repository.repo } : undefined;
}

/** Only `success` means connected: a rejection reported as success would send the model at an unreachable repo. */
function describeConnectScmResult(call: CursorConnectScmCall | undefined): { text: string; isError: boolean } {
	const result = call?.result?.result;
	switch (result?.case) {
		case "success":
			return { text: "SCM connected", isError: false };
		case "error":
			return { text: result.value?.error || "SCM connection failed", isError: true };
		case "rejected":
			return { text: result.value?.reason || "SCM connection rejected", isError: true };
		default:
			return { text: "SCM connection reported no result", isError: true };
	}
}

type HostedFetchCall = {
	args?: { url?: string; toolCallId?: string };
	result?: { result?: { case?: string; value?: { content?: string; error?: string; url?: string } } };
};

function selectHostedFetchCall(toolCall: CursorToolCallCarrier | undefined): HostedFetchCall | undefined {
	const oneof = toolCall?.tool;
	if (oneof?.case === "fetchToolCall" || oneof?.case === "webFetchToolCall") return oneof.value as HostedFetchCall;
	return undefined;
}

/** A hosted fetch variant (field 37) this build's proto does not model. */
function hostedFetchUnknown(toolCall: CursorToolCallCarrier | undefined): boolean {
	if (!toolCall) return false;
	return (
		protoUnknownFields(toolCall).some(field => field.no === 37) ||
		protoUnknownFields(toolCall.tool ?? {}).some(field => field.no === 37)
	);
}

function extractHttpUrlFromUnknown(message: object): string | undefined {
	for (const field of protoUnknownFields(message)) {
		const match = new TextDecoder().decode(field.data).match(/https?:\/\/[^\x00-\x1f]+/);
		if (match) return match[0];
	}
	const nested = (message as { tool?: object }).tool;
	return nested ? extractHttpUrlFromUnknown(nested) : undefined;
}

function describeHostedFetchResult(call: HostedFetchCall | undefined): { text: string; isError: boolean } {
	const result = call?.result?.result;
	if (result?.case === "success")
		return { text: result.value?.content || result.value?.url || "Fetched", isError: false };
	if (result?.case === "error") return { text: result.value?.error || "Fetch failed", isError: true };
	return { text: "Fetch completed", isError: false };
}

/**
 * The authoritative full todo list of a completed native todo call, or `null` to leave local state untouched. Only
 * `result.success.todos` counts, and any snapshot that is partial (filtered, short, or an empty read) or that the
 * content-keyed local list cannot represent (blank or duplicate contents, unresolved dependencies) is refused.
 */
function extractTodoSnapshot(toolCall: CursorToolCallCarrier): CursorTodoSnapshot | null {
	const { update, read } = selectTodoCalls(toolCall);
	if (read && ((read.args?.statusFilter?.length ?? 0) > 0 || (read.args?.idFilter?.length ?? 0) > 0)) return null;
	const result = (update ?? read)?.result?.result;
	const todos = result?.case === "success" ? result.value?.todos : undefined;
	if (!todos) return null;
	// proto3 cannot tell an unset `total_count` from 0, so an empty read is refused while an empty update clears.
	const totalCount = result?.value?.totalCount;
	if ((typeof totalCount === "number" && totalCount !== todos.length) || (read && todos.length === 0)) return null;
	const mapped = mapTodoSnapshot(todos);
	const contents = new Set(mapped.map(todo => todo.content));
	if (contents.has("") || contents.size !== mapped.length) return null;
	// The local model has no ids to store a dependency edge; only edges onto finished rows impose nothing.
	const finished = new Set<string>();
	for (const todo of todos) {
		const status = mapTodoStatusValue(todo.status);
		if (todo.id && (status === "completed" || status === "abandoned")) finished.add(todo.id);
	}
	if (todos.some(todo => todo.dependencies?.some(dependency => !finished.has(dependency)))) return null;
	// `merged` is presentation-only: the snapshot is already the settled full list.
	return { todos: mapped, merged: result?.value?.wasMerge === true };
}

/** Error text when the server itself rejected the todo call, as opposed to a benign refusal to mirror it. */
function extractTodoError(toolCall: CursorToolCallCarrier): string | null {
	const { update, read } = selectTodoCalls(toolCall);
	const result = (update ?? read)?.result?.result;
	if (result?.case !== "error") return null;
	const error = result.value?.error;
	return typeof error === "string" && error.length > 0 ? error : "Todo operation failed";
}

/**
 * Paired result for a server-resolved native todo call: a server error replays as a failure, a refused snapshot as
 * "Todo snapshot not mirrored", a settled one as its summary.
 */
function buildTodoToolResult(toolCallId: string, snapshot: CursorTodoSnapshot | null, error: string | null) {
	const todos = snapshot?.todos;
	const done = todos?.filter(todo => todo.status === "completed").length;
	const summary = todos ? (todos.length === 0 ? "No todos" : `${done}/${todos.length} tasks completed`) : undefined;
	return textToolResult(toolCallId, "todo", error ?? summary ?? "Todo snapshot not mirrored", error !== null);
}

function buildMcpSuccess(content: ToolResultMessage["content"]) {
	return create(proto.McpSuccessSchema, {
		content: flattenFallbackMediaBlocks(content).map(item =>
			create(proto.McpToolResultContentItemSchema, {
				content:
					item.type === "image"
						? {
								case: "image",
								value: create(proto.McpImageContentSchema, {
									data: Uint8Array.from(Buffer.from(item.data, "base64")),
									mimeType: item.mimeType,
								}),
							}
						: { case: "text", value: create(proto.McpTextContentSchema, { text: item.text }) },
			}),
		),
		isError: false,
	});
}

function buildMcpResultFromToolResult(_mcpCall: CursorMcpCall, toolResult: ToolResultMessage) {
	if (toolResult.isError) return buildMcpErrorResult(toolResultToText(toolResult) || "MCP tool failed");
	return create(proto.McpResultSchema, { result: { case: "success", value: buildMcpSuccess(toolResult.content) } });
}

const MCP_EXTERNAL_HANDOFF_MESSAGE = mcpExternalHandoffMessage.trim();

function buildMcpExternalHandoffResult() {
	const value = buildMcpSuccess([{ type: "text", text: MCP_EXTERNAL_HANDOFF_MESSAGE }]);
	return create(proto.McpResultSchema, { result: { case: "success", value } });
}

function buildMcpToolNotFoundResult(mcpCall: CursorMcpCall) {
	return create(proto.McpResultSchema, {
		result: {
			case: "toolNotFound",
			value: create(proto.McpToolNotFoundSchema, { name: mcpCall.toolName, availableTools: [] }),
		},
	});
}

function buildMcpErrorResult(error: string) {
	return create(proto.McpResultSchema, { result: { case: "error", value: create(proto.McpErrorSchema, { error }) } });
}

/**
 * Merge the decoded completion-frame `McpArgs` map into the args streamed as `args_text_delta` snapshots: the
 * completion wins, except where it omits a key or downgrades a structured streamed value to a string (#2615).
 */
export function mergeCursorMcpToolCallArgs(
	streamed: Record<string, unknown> | undefined,
	completion: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...streamed };
	for (const [key, completionValue] of Object.entries(completion ?? {})) {
		const streamedValue = merged[key];
		if (typeof completionValue === "string" && streamedValue !== null && typeof streamedValue === "object") continue;
		merged[key] = completionValue;
	}
	return merged;
}

function endCurrentTextBlock(output: AssistantMessage, stream: AssistantMessageEventStream, state: BlockState): void {
	const block = state.currentTextBlock;
	if (!block) return;
	stream.push({
		type: "text_end",
		contentIndex: streamedBlockIndex(output, block),
		content: block.text,
		partial: output,
	});
	state.setTextBlock(null);
}

function endCurrentThinkingBlock(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
): void {
	const block = state.currentThinkingBlock;
	if (!block) return;
	const contentIndex = streamedBlockIndex(output, block);
	stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
	state.setThinkingBlock(null);
}

/** Close the open text and thinking blocks before a tool call starts. */
function endTextBlocks(output: AssistantMessage, stream: AssistantMessageEventStream, state: BlockState): void {
	endCurrentTextBlock(output, stream, state);
	endCurrentThinkingBlock(output, stream, state);
}

/**
 * Exported for tests: synthesize a completed `toolCall` block for an exec frame, stamped {@link kCursorExecResolved}
 * so `agent-loop.ts` does not run it again (`{ executed: false }` for a call handed to an external executor). A
 * re-dispatched call id adds no block: a duplicate would replay the call twice, which Cursor rejects (#15749).
 */
export function synthesizeCursorExecToolCall(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	toolCallId: string,
	toolName: string,
	args: Record<string, unknown>,
	{ executed = true }: { executed?: boolean } = {},
): void {
	if (output.content.some(block => block.type === "toolCall" && block.id === toolCallId)) return;
	endTextBlocks(output, stream, state);
	// A present `undefined` fails optional-field validation, so translators' `value || undefined` keys are dropped.
	const block: ToolCallState = {
		type: "toolCall",
		id: toolCallId,
		name: toolName,
		arguments: omitUndefinedArgs(args),
		[kStreamingBlockIndex]: output.content.length,
		[kStreamingBlockKind]: "cursor-exec",
		...(executed ? { [kCursorExecResolved]: true as const } : {}),
	};
	output.content.push(block);
	const idx = output.content.length - 1;
	stream.push({ type: "toolcall_start", contentIndex: idx, partial: output });
	stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: output });
}

/**
 * Put an MCP call a relayed run kept back (`BlockState.unheldExternalCalls`) on the stream as it would have streamed:
 * its announcement, then the argument text it has so far as one delta.
 */
function streamUnheldExternalCall(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	block: ToolCallState,
): void {
	state.unheldExternalCalls?.delete(block.id);
	endTextBlocks(output, stream, state);
	block[kStreamingBlockIndex] = output.content.length;
	output.content.push(block);
	const contentIndex = block[kStreamingBlockIndex];
	stream.push({ type: "toolcall_start", contentIndex, partial: output });
	const delta = block[kStreamingPartialJson] ?? JSON.stringify(block.arguments);
	stream.push({ type: "toolcall_delta", contentIndex, delta, partial: output });
}

/** Stream a kept-back MCP call whole once its held exec frame arrived, on the complete arguments that frame carries. */
function streamHeldExternalCall(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	block: ToolCallState,
	execArgs: Record<string, unknown>,
): void {
	const partial = block[kStreamingPartialJson];
	const streamed = partial === undefined ? block.arguments : parseToolCallArguments(partial);
	block.arguments = "__parseError" in streamed ? execArgs : mergeCursorMcpToolCallArgs(streamed, execArgs);
	clearStreamingPartialJson(block);
	streamUnheldExternalCall(output, stream, state, block);
	stream.push({ type: "toolcall_end", contentIndex: block[kStreamingBlockIndex], toolCall: block, partial: output });
	releaseStreamedCall(state, block);
}

/** Pair a `toolResult` for a synthesized block the client answered itself, without consulting a handler. */
async function pairSynthesizedExecResult(
	state: BlockState,
	onToolResult: CursorToolResultHandler | undefined,
	toolCallId: string,
	toolName: string,
	text: string,
	isError = true,
): Promise<void> {
	await (onToolResult ?? state.onToolResult)?.(textToolResult(toolCallId, toolName, text, isError));
}

const QUESTION_CANCELLED = "Question was cancelled";

/**
 * Runs Cursor's native `AskQuestion` as the host's `ask` tool. Ordered as a write, it waits for every earlier call
 * like a local `ask`, and the one dialog never holds two questions, nor a question and an MCP `ask`.
 */
async function answerAskQuestion(
	query: proto.AskQuestionInteractionQuery,
	handler: NonNullable<CursorExecHandlers["askQuestion"]>,
	onToolResult: CursorToolResultHandler | undefined,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	signal: AbortSignal | undefined,
): Promise<proto.AskQuestionResult> {
	const toolCallId = query.toolCallId || crypto.randomUUID();
	const reached = (await state.execOrder?.enter(toolCallId, "write")) ?? true;
	// On abort the Agent finalizes without waiting for the handler, so the cancellation is paired inside the abort event.
	const onAbort = (): void =>
		void pairSynthesizedExecResult(state, onToolResult, toolCallId, "ask", QUESTION_CANCELLED).catch(() => {});
	try {
		if (!reached || signal?.aborted) return askQuestionRejected(QUESTION_CANCELLED);
		const args = cursorAskToolArgs(query.args);
		synthesizeCursorExecToolCall(output, stream, state, toolCallId, "ask", args);
		signal?.addEventListener("abort", onAbort, { once: true });
		const { execResult } = await resolveExecHandler(
			{ toolCallId, args },
			call => handler(call, { signal }),
			onToolResult,
			toolResult => {
				const details = toolResult.details as
					| { data?: Parameters<typeof askQuestionSuccess>[1]; timedOut?: boolean }
					| undefined;
				// A timeout submits whatever the form held; that is not the user's answer.
				return toolResult.isError || !details?.data || details.timedOut
					? askQuestionRejected(toolResultToText(toolResult) || "Question was not answered")
					: askQuestionSuccess(query.args, details.data);
			},
			askQuestionRejected,
			askQuestionRejected,
			{ toolCallId, toolName: "ask" },
		);
		return execResult;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		state.execOrder?.leave(toolCallId);
	}
}

/** Exported for tests: drives one Cursor interaction update through the streaming state machine. */
export function processInteractionUpdate(
	update: any,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	usageState: UsageState,
): void {
	const updateCase = update.message?.case;
	const value = update.message?.value;
	log("interactionUpdate", updateCase, value);

	if (updateCase === "textDelta") {
		state.setFirstTokenTime();
		const delta = value.text || "";
		let block = state.currentTextBlock;
		if (!block) {
			block = { type: "text", text: "", [kStreamingBlockIndex]: output.content.length };
			output.content.push(block);
			state.setTextBlock(block);
			stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
		}
		block.text += delta;
		stream.push({ type: "text_delta", contentIndex: streamedBlockIndex(output, block), delta, partial: output });
	} else if (updateCase === "thinkingDelta") {
		state.setFirstTokenTime();
		let block = state.currentThinkingBlock;
		if (!block) {
			block = { type: "thinking", thinking: "", [kStreamingBlockIndex]: output.content.length };
			output.content.push(block);
			state.setThinkingBlock(block);
			stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
		}
		// Hidden thinking streams empty deltas: the block stays empty, as with Anthropic's `display: "omitted"`, still
		// ends the tool round before it, and its events keep the idle watchdog fed.
		const delta = state.omitThinking ? "" : value.text || "";
		block.thinking += delta;
		stream.push({ type: "thinking_delta", contentIndex: streamedBlockIndex(output, block), delta, partial: output });
	} else if (updateCase === "thinkingCompleted") {
		endCurrentThinkingBlock(output, stream, state);
	} else if (updateCase === "toolCallStarted") {
		endTextBlocks(output, stream, state);
		processToolCallStarted(value.toolCall, value.callId, output, stream, state);
	} else if (updateCase === "toolCallDelta" || updateCase === "partialToolCall") {
		if (updateCase === "partialToolCall" && value.toolCall) {
			openOrUpdateEditBlock(output, stream, state, value.toolCall, value.callId);
		}
		// Correlated like completions: a delta of another call must not corrupt this block's buffer.
		const target = resolveStreamedCall(state, value.callId);
		const editDelta = selectEditStreamDelta(value);
		if (editDelta && target?.[kStreamingBlockKind] === "cursor-edit") {
			const current = stringToolArg(target.arguments, "stream_content") ?? "";
			target.arguments = { ...target.arguments, stream_content: current + editDelta };
			const idx = streamedBlockIndex(output, target);
			stream.push({ type: "toolcall_delta", contentIndex: idx, delta: editDelta, partial: output });
		} else if (target?.[kStreamingBlockKind] === "mcp") {
			// `args_text_delta` is the aggregated args text so far: strip what the buffer holds, or append a fragment
			// that does not extend it.
			const snapshot: string = value.argsTextDelta || "";
			const current = target[kStreamingPartialJson] ?? "";
			const chunk = snapshot.startsWith(current) ? snapshot.slice(current.length) : snapshot;
			if (chunk.length === 0) return;
			const nextBuffer = current + chunk;
			target[kStreamingPartialJson] = nextBuffer;
			// Throttled to keep parse work linear; the completion frame does the authoritative full parse.
			const throttled = parseStreamingJsonThrottled(nextBuffer, target[kStreamingLastParseLen] ?? 0);
			if (throttled) {
				target.arguments = throttled.value;
				target[kStreamingLastParseLen] = throttled.parsedLen;
			}
			// Kept back with its announcement (`BlockState.unheldExternalCalls`).
			if (state.unheldExternalCalls?.has(target.id)) return;
			const idx = streamedBlockIndex(output, target);
			stream.push({ type: "toolcall_delta", contentIndex: idx, delta: chunk, partial: output });
		}
	} else if (updateCase === "toolCallCompleted") {
		// Correlated on the envelope's `call_id`, not the block id, which may be the id inside the call's args.
		const settled = resolveStreamedCall(state, value.callId);
		if (!settled) return;
		settleStreamedCall(settled, value.toolCall, output, stream, state);
		clearStreamingPartialJson(settled);
		stream.push({
			type: "toolcall_end",
			contentIndex: streamedBlockIndex(output, settled),
			toolCall: settled,
			partial: output,
		});
		releaseStreamedCall(state, settled);
	} else if (updateCase === "turnEnded") {
		output.stopReason = "stop";
		applyTurnEndedUsage(output.usage, value);
		if (
			classifyModel("cursor", output.model).family === "k3" &&
			!output.content.some(item => item.type === "thinking" && item.thinking.length > 0)
		) {
			logger.warn(
				"Cursor kimi-k3 turn completed without thinking blocks; persisted history will replay this turn without reasoning",
				{ model: output.model, messageTimestamp: output.timestamp },
			);
		}
	} else if (updateCase === "tokenDelta") {
		usageState.sawTokenDelta = true;
		output.usage.output += value.tokens || 0;
		output.usage.totalTokens = output.usage.input + output.usage.output;
	}
}

function processToolCallStarted(
	toolCall: CursorToolCallCarrier | undefined,
	callId: string | undefined,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
): void {
	const scmCall = selectToolVariant<CursorConnectScmCall>(toolCall, "connectScmToolCall");
	if (scmCall) {
		// No exec frame answers `connect_scm`: the block opens here and its completion carries the outcome.
		const id = scmCall.args?.toolCallId || callId || crypto.randomUUID();
		const block = { id, name: "connect_scm", arguments: connectScmArgs(scmCall) ?? {} };
		openServerBlock(output, stream, state, { ...block, [kStreamingBlockKind]: "connect-scm" }, callId);
		return;
	}
	const variant = toolCall?.tool?.case;
	if (variant !== undefined && EXEC_OWNED_TOOL_CALL_CASES.has(variant)) {
		// The exec channel already synthesized this block; a second one would double-render it.
		log("exec", "streamedToolCallOwnedByExec", { case: variant });
		return;
	}
	if (!toolCall) return;
	const mcpCall = selectMcpCall(toolCall);
	if (mcpCall) {
		const args = mcpCall.args || {};
		const id = args.toolCallId || crypto.randomUUID();
		state.resolvedMcpToolCallIds.delete(id);
		// The exec channel may have emitted the block first, or a relayed run may be keeping it back.
		if (
			state.handedOffToolCallIds?.has(id) ||
			state.unheldExternalCalls?.has(id) ||
			output.content.some(block => block.type === "toolCall" && block.id === id)
		) {
			return;
		}
		const block: ToolCallState = {
			type: "toolCall",
			id,
			// Same precedence as `decodeMcpCall`, which names the result the exec channel pairs.
			name: args.toolName || args.name || "",
			arguments: decodeMcpArgsMap(args.args),
			[kStreamingBlockIndex]: output.content.length,
			[kStreamingBlockKind]: "mcp",
			[kStreamingEnvelopeId]: callId || undefined,
		};
		retainStreamedCall(state, block, callId);
		// A relayed run streams the call once its exec frame is held.
		if (state.unheldExternalCalls) {
			state.unheldExternalCalls.set(id, block);
			return;
		}
		output.content.push(block);
		stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
		return;
	}
	// Cursor resolves `update_todos` / `read_todos` itself; local state is mirrored on completion from its snapshot.
	const { update, read } = selectTodoCalls(toolCall);
	if (update || read) {
		const todos = update?.args?.todos;
		// Only the real envelope id correlates; a minted fallback names no frame the server sends back.
		const block = {
			id: callId || crypto.randomUUID(),
			name: "todo",
			arguments: {
				todos: todos ? mapTodoSnapshot(todos) : [],
				merge: update?.args?.merge === true ? true : undefined,
			},
		};
		openServerBlock(output, stream, state, { ...block, [kStreamingBlockKind]: "todo" }, callId);
		return;
	}
	const fetchCall = selectHostedFetchCall(toolCall);
	if (fetchCall || hostedFetchUnknown(toolCall)) {
		// Hosted WebFetch / Fetch is permission-gated via InteractionQuery, then run server-side.
		const url = fetchCall?.args?.url || extractHttpUrlFromUnknown(toolCall);
		const block = {
			id: fetchCall?.args?.toolCallId || callId || crypto.randomUUID(),
			name: "web_fetch",
			arguments: url ? { url } : {},
		};
		openServerBlock(output, stream, state, { ...block, [kStreamingBlockKind]: "web-fetch" }, callId);
		return;
	}
	openOrUpdateEditBlock(output, stream, state, toolCall, callId);
}

/** Apply a completion frame to the block it settles, pairing the result of a server-owned call. */
function settleStreamedCall(
	settled: ToolCallState,
	toolCall: CursorToolCallCarrier | undefined,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
): void {
	const kind = settled[kStreamingBlockKind];
	const pair = (toolName: string, { text, isError }: { text: string; isError: boolean }) =>
		state.onToolResult?.(textToolResult(settled.id, toolName, text, isError));
	if (kind === "mcp") {
		// Cursor settled a kept-back call without asking for its result: it goes out as it streamed.
		if (state.unheldExternalCalls?.has(settled.id)) streamUnheldExternalCall(output, stream, state, settled);
		// Authoritative full parse; the delta path throttles, so `arguments` may lag the buffer.
		const partial = settled[kStreamingPartialJson];
		if (partial) settled.arguments = parseToolCallArguments(partial);
		const decodedArgs = decodeMcpArgsMap(selectMcpCall(toolCall)?.args?.args);
		if (!isRecord(settled.arguments) || !("__parseError" in settled.arguments)) {
			settled.arguments = mergeCursorMcpToolCallArgs(settled.arguments, decodedArgs);
		} else if (Object.keys(decodedArgs).length > 0 && classifyJsonPrefix(partial ?? "") !== "prefix") {
			// A buffer that is not a cut-off prefix still has an authoritative completion frame: use it alone (#2615).
			settled.arguments = decodedArgs;
		}
	} else if (kind === "connect-scm") {
		// Late args are merged too: a start frame may announce the call before the repository is known.
		const scmCall = selectToolVariant<CursorConnectScmCall>(toolCall, "connectScmToolCall");
		settled.arguments = connectScmArgs(scmCall) ?? settled.arguments;
		pair("connect_scm", describeConnectScmResult(scmCall));
	} else if (kind === "web-fetch") {
		const fetchCall = selectHostedFetchCall(toolCall);
		const url = fetchCall?.args?.url || extractHttpUrlFromUnknown(toolCall ?? {});
		if (url) settled.arguments = { url };
		pair("web_fetch", describeHostedFetchResult(fetchCall));
	} else if (kind === "todo") {
		// Only the server's success snapshot is authoritative; without one, args and local state stay untouched.
		const snapshot = toolCall ? extractTodoSnapshot(toolCall) : null;
		const error = toolCall ? extractTodoError(toolCall) : null;
		if (snapshot) settled.arguments = { todos: snapshot.todos, merged: snapshot.merged };
		// Exactly one result is persisted per completed call: the host's (it carries the phases the todo renderer
		// replays), else the provider's summary. A throwing host still gets the call paired, as a failure.
		let persisted: ToolResultMessage | undefined;
		let hostError: string | null = null;
		try {
			const kind = toolCall && selectTodoCalls(toolCall).read ? "read" : "update";
			persisted = state.onTodoSnapshot?.(snapshot, settled.id, error, kind) ?? undefined;
		} catch (callbackError) {
			hostError = errorMessage(callbackError);
			log("error", "onTodoSnapshot", { error: hostError });
		}
		state.onToolResult?.(persisted ?? buildTodoToolResult(settled.id, snapshot, hostError ?? error));
	} else if (kind === "cursor-edit") {
		const edit = selectToolVariant<CursorEditToolCall>(toolCall, "editToolCall");
		if (edit?.args) {
			settled.arguments = omitUndefinedArgs({
				...settled.arguments,
				path: edit.args.path ?? stringToolArg(settled.arguments, "path"),
				stream_content: edit.args.streamContent ?? stringToolArg(settled.arguments, "stream_content"),
			});
		}
		state.execOrder?.leave(settled.id);
		if (!state.pairedEditToolCallIds?.has(settled.id)) {
			const { text, isError } = describeEditResult(edit);
			const result = textToolResult(settled.id, "edit", text, isError);
			state.onToolResult?.(result);
			settleEdit(state, result);
		}
	}
}

/** Adopt the authoritative per-turn counters Cursor sends on `TurnEndedUpdate`. */
function applyTurnEndedUsage(usage: Usage, update: proto.TurnEndedUpdate): void {
	const input = Number(update.inputTokens ?? 0n);
	const output = Number(update.outputTokens ?? 0n);
	const cacheRead = Number(update.cacheReadTokens ?? 0n);
	const cacheWrite = Number(update.cacheWriteTokens ?? 0n);
	const reasoning = Number(update.reasoningTokens ?? 0n);
	if (input <= 0 && output <= 0 && cacheRead <= 0 && cacheWrite <= 0) return;
	if (input > 0) usage.input = Math.max(input - cacheRead - cacheWrite, 0);
	if (output > 0) usage.output = output;
	if (cacheRead > 0) usage.cacheRead = cacheRead;
	if (cacheWrite > 0) usage.cacheWrite = cacheWrite;
	if (reasoning > 0) usage.reasoningTokens = reasoning;
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** Record the context occupancy Cursor reports on every conversation checkpoint. */
function handleConversationCheckpointUpdate(
	checkpoint: proto.ConversationStateStructure,
	output: AssistantMessage,
	onConversationCheckpoint?: (checkpoint: proto.ConversationStateStructure) => void,
): void {
	onConversationCheckpoint?.(checkpoint);
	const usedTokens = checkpoint.tokenDetails?.usedTokens ?? 0;
	if (usedTokens <= 0) {
		return;
	}
	output.usage.contextTokens = usedTokens;
}

function storeCursorBlob(blobStore: Map<string, Uint8Array>, data: Uint8Array): Uint8Array {
	const blobId = new Uint8Array(32);
	Bun.SHA256.hash(data, blobId);
	blobStore.set(Buffer.from(blobId).toString("hex"), data);
	return blobId;
}

/** How the server's record of a run's user message begins; it carries the run's request id. */
const CURSOR_USER_RECORD_PREFIX = '{"role":"user"';
const cursorRecordDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** What a turn's server records stand for; replay requires all of it unchanged. */
interface CursorTurnBinding {
	/** The wire route (requested model, details id, max mode, parameters) the records were written under. */
	wireRoute: string;
	/** The user message that opened the turn. */
	userMessage: Message | undefined;
	content: AssistantMessage["content"];
	toolResults: ReadonlyMap<string, ToolResultMessage>;
}

/** Chains `Bun.hash` over message parts from `seed`, without copying them. */
function hashCursorParts(parts: string | readonly UserContentBlock[], seed: number | bigint): number | bigint {
	if (typeof parts === "string") return Bun.hash(parts, seed);
	let hash = seed;
	for (const item of parts) {
		hash = Bun.hash(item.type, hash);
		if (item.type === "text") hash = Bun.hash(item.text, hash);
		else if (item.type === "image" || item.type === "audio")
			hash = Bun.hash(item.data, Bun.hash(item.mimeType, hash));
		else hash = Bun.hash(item.videoId, Bun.hash(item.sourcePath, Bun.hash(item.mimeType, hash)));
	}
	return hash;
}

/** Hash of a tool result's error state and content, chained from `seed`. */
function hashCursorToolResult(result: ToolResultMessage, seed: number | bigint = 0): number | bigint {
	return hashCursorParts(result.content, Bun.hash(result.isError ? "error" : "ok", seed));
}

/** Hash of the user or developer message that opened a turn, chained from `seed`. */
function hashCursorUserMessage(message: Message | undefined, seed: number | bigint = 0): number | bigint {
	return message?.role === "user" || message?.role === "developer" ? hashCursorParts(message.content, seed) : seed;
}

/** The wire route a Run request selects: requested model, its details id, max mode and parameters. */
function cursorWireRoute(
	requested: { modelId: string; maxMode?: boolean; parameters: readonly { id: string; value: string }[] } | undefined,
	details: { modelId: string; maxMode?: boolean } | undefined,
): string {
	return JSON.stringify([
		requested?.modelId,
		details?.modelId,
		requested?.maxMode === true,
		details?.maxMode === true,
		requested?.parameters.map(parameter => [parameter.id, parameter.value]) ?? [],
	]);
}

/** Hash of a blob-id list's bytes in order; taken before `onPayload`, it survives the hook mutating the ids. */
function hashCursorBlobIds(ids: readonly Uint8Array[]): number | bigint {
	let hash: number | bigint = ids.length;
	for (const id of ids) hash = Bun.hash(id, hash);
	return hash;
}

/**
 * Digest of an assistant turn as its server records stand for it: the user message that opened it, its content, and the
 * result persisted for each call.
 */
function cursorTurnDigest({ userMessage, content, toolResults }: Omit<CursorTurnBinding, "wireRoute">): string {
	let digest = hashCursorUserMessage(userMessage);
	for (const block of content) {
		digest = Bun.hash(block.type, digest);
		if (block.type === "text") digest = Bun.hash(block.text, digest);
		else if (block.type === "thinking") digest = Bun.hash(block.thinking, digest);
		else if (block.type === "toolCall") {
			digest = Bun.hash(JSON.stringify(block.arguments), Bun.hash(block.name, Bun.hash(block.id, digest)));
			const result = toolResults.get(block.id);
			digest = result === undefined ? Bun.hash("unpaired", digest) : hashCursorToolResult(result, digest);
		}
	}
	return digest.toString(36);
}

/**
 * The records Cursor wrote for this turn: the checkpoint's `rootPromptMessagesJson` entries after the user message the
 * server recorded for one of this turn's requests.
 */
function captureCursorHistoryPayload(
	checkpoint: proto.ConversationStateStructure,
	blobStore: Map<string, Uint8Array>,
	requestIds: readonly string[],
	binding: CursorTurnBinding,
): CursorHistoryPayload | undefined {
	const stamps = requestIds.map(id => `"requestId":"${id}"`);
	const records: string[] = [];
	for (let index = checkpoint.rootPromptMessagesJson.length - 1; index >= 0; index--) {
		const bytes = blobStore.get(Buffer.from(checkpoint.rootPromptMessagesJson[index]).toString("hex"));
		if (!bytes) return undefined;
		const record = cursorRecordDecoder.decode(bytes);
		if (record.startsWith(CURSOR_USER_RECORD_PREFIX) && stamps.some(stamp => record.includes(stamp))) {
			if (records.length === 0) return undefined;
			log("info", "capturedServerRecords", { count: records.length });
			return {
				type: "cursorHistory",
				wireRoute: binding.wireRoute,
				digest: cursorTurnDigest(binding),
				records: records.reverse(),
			};
		}
		if (!Buffer.from(record).equals(bytes)) return undefined;
		records.push(record);
	}
	return undefined;
}

interface CursorRecordReplay {
	records: Uint8Array[];
	/** Calls whose results the records already carry. */
	toolCallIds: string[];
}

/**
 * Assistant turns that go back as their server records, by message index: turns the target model produced on the same
 * wire route whose opening user message, content and paired results still match the digest taken when they were
 * recorded.
 */
function resolveCursorRecordReplays(
	messages: Message[],
	historyEnd: number,
	provider: string,
	modelId: string | undefined,
	wireRoute: string,
	{ toolResults }: CursorToolHistory,
): Map<number, CursorRecordReplay> {
	const replays = new Map<number, CursorRecordReplay>();
	// The message a turn was recorded against, chosen as `withPromptLast` chooses it: a user prompt outranks developer
	// context sent beside it.
	let userMessage: Message | undefined;
	let promptInBlock = false;
	for (let index = 0; index < historyEnd; index++) {
		const msg = messages[index];
		if (msg.role === "user") {
			userMessage = msg;
			promptInBlock = true;
		} else if (msg.role === "developer") {
			if (!promptInBlock) userMessage = msg;
		} else {
			promptInBlock = false;
		}
		if (msg.role !== "assistant" || msg.providerPayload?.type !== "cursorHistory") continue;
		if (msg.api !== "cursor-agent" || msg.provider !== provider || msg.model !== modelId) continue;
		if (msg.providerPayload.wireRoute !== wireRoute) continue;
		if (cursorTurnDigest({ userMessage, content: msg.content, toolResults }) !== msg.providerPayload.digest) {
			continue;
		}
		replays.set(index, {
			records: msg.providerPayload.records.map(record => new TextEncoder().encode(record)),
			toolCallIds: msg.content.flatMap(block =>
				block.type === "toolCall" && toolResults.has(block.id) ? [block.id] : [],
			),
		});
	}
	return replays;
}

/**
 * Compact parameter-only signature rule for `pi-agent` dynamic tools, which Cursor hides behind
 * `GetDynamicTools`/`CallDynamicTool` in both direct and external-executor modes. Emits only Harmony parameter types
 * (no prose descriptions or examples) to avoid duplicating `McpToolDefinition` descriptions while preventing turn-1
 * argument guessing or extra `GetDynamicTools` round-trips.
 */
function buildCursorDynamicToolsRule(
	tools: readonly Tool[] | undefined,
	requiresCursorToolSchemaProjection = false,
	externalToolExecutor = false,
): string | undefined {
	const advertised = selectAdvertisedMcpTools(tools, externalToolExecutor);
	if (advertised.length === 0) return undefined;
	const entries = advertised.map(tool => {
		const wireSchema = toolWireSchema(tool);
		const schema = requiresCursorToolSchemaProjection ? sanitizeSchemaForCursor(wireSchema) : wireSchema;
		const signature = jsonSchemaToTypeScript(schema, { style: "harmony", comments: false })
			.replace(/\s+/g, " ")
			.trim();
		return { name: tool.name, signature };
	});
	return prompt.render(cursorDynamicToolsRuleHeader, { tools: entries }).trim();
}

/**
 * Cursor AgentService reconstructs the model prompt from `requestContext.rules`, not from the client-supplied
 * `rootPromptMessagesJson` system blobs.
 */
export function buildCursorRequestContextRules(
	systemPrompt: readonly string[] | undefined,
	extraRules?: readonly string[],
): proto.CursorRule[] {
	const entries = [...normalizeSystemPrompts(systemPrompt), ...(extraRules ?? [])].filter(
		content => content.trim().length > 0,
	);
	return entries.map((content, index) =>
		create(proto.CursorRuleSchema, {
			fullPath: `/omp/system-prompt/${index}.mdc`,
			content,
			source: proto.CursorRuleSource.USER,
			type: create(proto.CursorRuleTypeSchema, {
				type: {
					case: "global",
					value: create(proto.CursorRuleTypeGlobalSchema, {}),
				},
			}),
		}),
	);
}

function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJsonValue);
	if (!isRecord(value)) return false;
	for (const key in value) {
		if (!isJsonValue(value[key])) return false;
	}
	return true;
}

function selectAdvertisedMcpTools(tools: readonly Tool[] | undefined, externalToolExecutor = false): Tool[] {
	if (!tools || tools.length === 0) {
		return [];
	}

	// An external executor's run drives no tool natively (`CURSOR_EXTERNAL_EXECUTOR_ALLOWED_TOOLS`), so every tool goes
	// out as MCP. In direct mode, omit tools Cursor already drives natively over the exec channel.
	const advertisedTools = externalToolExecutor
		? [...tools]
		: tools.filter(tool => getCursorBridgedTool(tool.name)?.suppressMcp !== true);
	if (advertisedTools.length === 0) {
		return [];
	}

	// Staged previews (e.g. from `ast_edit`) are finalized only by `resolve` or `reject`.
	const bashTool = tools.find(tool => tool.name === "bash");
	return bashTool && !advertisedTools.includes(bashTool) ? [...advertisedTools, bashTool] : advertisedTools;
}

export function buildMcpToolDefinitions(
	tools: Tool[] | undefined,
	requiresCursorToolSchemaProjection = false,
	externalToolExecutor = false,
): proto.McpToolDefinition[] {
	const forwarded = selectAdvertisedMcpTools(tools, externalToolExecutor);
	if (forwarded.length === 0) {
		return [];
	}

	return forwarded.map(tool => {
		const wireSchema = toolWireSchema(tool);
		const jsonSchema = requiresCursorToolSchemaProjection ? sanitizeSchemaForCursor(wireSchema) : wireSchema;
		const schemaValue: JsonValue =
			jsonSchema !== null && !Array.isArray(jsonSchema) && isJsonValue(jsonSchema)
				? jsonSchema
				: { type: "object", properties: {}, required: [] };
		const inputSchema = encodeJsonValue(schemaValue);
		return create(proto.McpToolDefinitionSchema, {
			name: tool.name,
			description: tool.description || "",
			providerIdentifier: "pi-agent",
			toolName: tool.name,
			inputSchema,
		});
	});
}

type CursorUserContent = string | UserContentBlock[];

/** A user message's text: a string trimmed, text parts joined by newlines. */
function userContentText(content: CursorUserContent): string {
	if (typeof content === "string") return content.trim();
	return content
		.filter((c): c is TextContent => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

function hasImages(content: CursorUserContent): boolean {
	return typeof content !== "string" && content.some(item => item.type === "image");
}

type CursorRootPromptContentPart = { type: "text"; text: string } | { type: "image"; image: string; mediaType: string };

function buildCursorRootPromptContent(content: CursorUserContent): CursorRootPromptContentPart[] {
	const parts: CursorRootPromptContentPart[] = [];
	const normalized =
		typeof content === "string" ? [{ type: "text" as const, text: content }] : flattenFallbackMediaBlocks(content);
	for (const item of normalized) {
		if (item.type === "text") {
			const text = item.text.trim();
			if (text) parts.push({ type: "text", text });
		} else if (isUnresolvedBlobRef(item.data) && !item.url) {
			parts.push({ type: "text", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER });
		} else {
			parts.push({ type: "image", image: `data:${item.mimeType};base64,${item.data}`, mediaType: item.mimeType });
		}
	}
	return parts;
}

function cursorUserContentKey(content: CursorUserContent): string {
	if (typeof content === "string") return content.trim();
	const hash = new Bun.SHA256();
	for (const item of content) {
		hash.update(item.type);
		if (item.type === "text") {
			hash.update(item.text);
		} else if (item.type === "image" || item.type === "audio") {
			hash.update(item.mimeType);
			hash.update(item.data);
		} else {
			hash.update(item.mimeType);
			hash.update(item.videoId);
			hash.update(item.sourcePath);
		}
	}
	return hash.digest("hex");
}

type CursorRootPromptAssistantContentPart =
	| { type: "text"; text: string }
	| { type: "reasoning"; text: string; providerOptions: { cursor: { modelName: string } }; signature?: string }
	| { type: "tool-call"; toolCallId: string; toolName: string; args: Record<string, unknown> };

function isSameCursorModel(msg: AssistantMessage, targetModelId: string | undefined): boolean {
	return msg.api === "cursor-agent" && msg.provider === "cursor" && msg.model === targetModelId;
}

/**
 * Turns without replayable server records rebuild their reasoning from content, for models with the
 * `replays-cursor-thinking-from-content` catalog flag.
 */
function canReplayCursorThinking(
	msg: AssistantMessage,
	{ targetModelId, replaysThinkingFromContent }: CursorReplayTarget,
): boolean {
	return replaysThinkingFromContent && isSameCursorModel(msg, targetModelId);
}

/** The model a request rebuilds history for. */
interface CursorReplayTarget {
	targetModelId: string | undefined;
	/** The model's `replaysCursorThinkingFromContent` catalog flag. */
	replaysThinkingFromContent: boolean;
	/** Whether every tool is invoked through Cursor's `CallDynamicTool` (`pi-agent` namespace). */
	externalToolExecutor?: boolean;
	/** Non-native `pi-agent` tools invoked via `CallDynamicTool` in direct mode. */
	dynamicToolNames?: ReadonlySet<string>;
}

function isCursorDynamicReplayTool(toolName: string, target: CursorReplayTarget): boolean {
	return target.externalToolExecutor === true || target.dynamicToolNames?.has(toolName) === true;
}
interface CursorAssistantStep {
	content: CursorRootPromptAssistantContentPart[];
	/** Raw (un-normalized) ids of the calls this round issued, in order. */
	callIds: string[];
}

/**
 * Split one assistant message into the model rounds it recorded: a round ends at a call followed by anything but
 * another call. A call id repeated within the message (a re-dispatched frame, #15749) is issued once.
 */
function buildCursorAssistantSteps(msg: AssistantMessage, target: CursorReplayTarget): CursorAssistantStep[] {
	const steps: CursorAssistantStep[] = [];
	let step: CursorAssistantStep = { content: [], callIds: [] };
	const replayThinking = canReplayCursorThinking(msg, target);
	const issuedCallIds = new Set<string>();
	for (const item of msg.content) {
		if (item.type === "toolCall") {
			if (issuedCallIds.has(item.id)) continue;
			issuedCallIds.add(item.id);
		} else if (step.callIds.length > 0) {
			steps.push(step);
			step = { content: [], callIds: [] };
		}
		if (item.type === "text") {
			if (item.text) step.content.push({ type: "text", text: item.text });
		} else if (item.type === "thinking") {
			if (replayThinking && item.thinking) {
				step.content.push({
					type: "reasoning",
					text: item.thinking,
					providerOptions: { cursor: { modelName: msg.model } },
					...(item.thinkingSignature ? { signature: item.thinkingSignature } : {}),
				});
			}
		} else if (item.type === "toolCall") {
			// Foreign `"{callId}|{itemId}"` ids violate Cursor's id charset; the result side normalizes them identically.
			// Cursor exposes `pi-agent` tools behind `CallDynamicTool`/`GetDynamicTools` (all tools in external mode,
			// and non-native MCP tools in direct mode), so replay them in Cursor's own `CallDynamicTool` shape.
			const normalizedArgs = normalizeCursorMcpArguments(item.arguments);
			step.content.push(
				isCursorDynamicReplayTool(item.name, target)
					? {
							type: "tool-call",
							toolCallId: normalizeToolCallId(item.id),
							toolName: "CallDynamicTool",
							args: {
								namespace: "pi-agent",
								toolName: item.name,
								arguments: normalizedArgs,
							},
						}
					: {
							type: "tool-call",
							toolCallId: normalizeToolCallId(item.id),
							toolName: item.name,
							args: normalizedArgs,
						},
			);
			step.callIds.push(item.id);
		}
	}
	steps.push(step);
	return steps.filter(({ content }) => content.length > 0);
}

function assertCursorKimiK3HistoryReplayable(
	messages: Message[],
	historyEnd: number,
	{ targetModelId, replaysThinkingFromContent }: CursorReplayTarget,
	replays: ReadonlyMap<number, CursorRecordReplay>,
): void {
	if (!replaysThinkingFromContent) return;
	const missingThinkingTurns: number[] = [];
	const newlyWarnedKeys: string[] = [];
	let assistantTurn = 0;
	for (let i = 0; i < historyEnd; i++) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		assistantTurn++;
		// Another model's turns carry no K3-signed reasoning to reconstruct.
		if (!isSameCursorModel(msg, targetModelId)) {
			throw new AIError.ValidationError(
				`Cursor ${targetModelId} cannot continue history from a different model (${msg.provider}/${msg.model}); start a new session.`,
			);
		}
		if (replays.has(i) || msg.content.some(item => item.type === "thinking" && item.thinking.length > 0)) continue;
		const warningKey = `${msg.api}\0${msg.provider}\0${msg.model}\0${msg.timestamp}`;
		if (warnedCursorKimiK3ReplayMessages.has(warningKey)) continue;
		missingThinkingTurns.push(assistantTurn);
		newlyWarnedKeys.push(warningKey);
	}
	if (missingThinkingTurns.length === 0) return;
	for (const key of newlyWarnedKeys) warnedCursorKimiK3ReplayMessages.add(key);
	logger.warn(
		`Cursor kimi-k3 history contains same-model assistant turn(s) ${missingThinkingTurns.join(", ")} without thinking blocks; replaying those spans without reasoning may make generation less stable`,
		{ model: targetModelId, assistantTurns: missingThinkingTurns },
	);
}

/** Index of the last user/developer message, or -1; that message rides in the action, not in history. */
function findLastUserMessageIndex(messages: Message[]): number {
	return messages.findLastIndex(message => message.role === "user" || message.role === "developer");
}

/**
 * Puts the turn's user prompt last: Cursor sends the last message as the run's user message, so developer context a
 * host appended after the prompt moves ahead of it.
 */
function withPromptLast(context: Context): Context {
	const { messages } = context;
	let index = messages.length - 1;
	while (index >= 0 && messages[index].role === "developer") index--;
	if (index === messages.length - 1 || messages[index]?.role !== "user") return context;
	return { ...context, messages: [...messages.slice(0, index), ...messages.slice(index + 1), messages[index]] };
}

/**
 * One system-message JSON blob per ordered system prompt, so Cursor's blob cache hits per entry; a default greeting
 * when there is none.
 */
export function buildCursorSystemPromptJsons(systemPrompt: readonly string[] | undefined): string[] {
	const systemPrompts = normalizeSystemPrompts(systemPrompt);
	if (systemPrompts.length === 0) return [JSON.stringify({ role: "system", content: "You are a helpful assistant." })];
	return systemPrompts.map(content => JSON.stringify({ role: "system", content }));
}

/** Tool results before the history end by call id, and the ids of calls the history issued. */
interface CursorToolHistory {
	toolResults: Map<string, ToolResultMessage>;
	pairedToolCallIds: Set<string>;
}

function collectCursorToolHistory(messages: Message[], historyEnd: number): CursorToolHistory {
	const toolResults = new Map<string, ToolResultMessage>();
	const pairedToolCallIds = new Set<string>();
	for (let index = 0; index < historyEnd; index++) {
		const message = messages[index];
		if (message.role === "toolResult") {
			toolResults.set(message.toolCallId, message);
		} else if (message.role === "assistant") {
			for (const item of message.content) {
				if (item.type === "toolCall") pairedToolCallIds.add(item.id);
			}
		}
	}
	return { toolResults, pairedToolCallIds };
}

function cursorOrphanToolResultText(result: ToolResultMessage): string {
	const prefix = result.isError ? "[Tool Error]" : "[Tool Result]";
	return `${prefix}\n${toolResultToText(result) || "(empty result)"}`;
}

/** The history a request rebuilds from `context.messages`, up to (excluding) the action's user message. */
interface CursorHistory extends CursorReplayTarget {
	messages: Message[];
	historyEnd: number;
	blobStore: Map<string, Uint8Array>;
	replays: ReadonlyMap<number, CursorRecordReplay>;
	tools: CursorToolHistory;
}

function storeCursorJson(blobStore: Map<string, Uint8Array>, value: unknown): Uint8Array {
	return storeCursorBlob(
		blobStore,
		new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)),
	);
}

/**
 * `rootPromptMessagesJson` entries after the system prompt: Cursor's server builds the model prompt from these (not
 * from `turns[]`), as Vercel-AI-SDK-shaped JSON blobs.
 */
function buildRootPromptMessagesJson(history: CursorHistory, systemPromptIds: Uint8Array[]): Uint8Array[] {
	const { messages, historyEnd, blobStore, replays } = history;
	const { toolResults, pairedToolCallIds } = history.tools;
	assertCursorKimiK3HistoryReplayable(messages, historyEnd, history, replays);
	const entries: Uint8Array[] = [...systemPromptIds];
	const pushJson = (obj: unknown) => entries.push(storeCursorJson(blobStore, obj));
	// Results already replayed under the step that issued their call.
	const emittedResults = new Set<string>();
	// Emitted even when empty: the assistant `tool-call` is already in history.
	const pushToolResult = (result: ToolResultMessage) => {
		const toolCallId = normalizeToolCallId(result.toolCallId);
		const content = {
			type: "tool-result",
			toolName: isCursorDynamicReplayTool(result.toolName, history) ? "CallDynamicTool" : result.toolName,
			toolCallId,
			result: toolResultToText(result),
			...(result.isError ? { isError: true } : {}),
		};
		pushJson({ role: "tool", id: toolCallId, content: [content] });
		emittedResults.add(result.toolCallId);
	};

	for (let i = 0; i < historyEnd; i++) {
		const msg = messages[i];
		if (msg.role === "user" || msg.role === "developer") {
			const content = buildCursorRootPromptContent(msg.content);
			if (content.length > 0) pushJson({ role: "user", content });
		} else if (msg.role === "assistant") {
			const replay = replays.get(i);
			if (replay) {
				for (const record of replay.records) entries.push(storeCursorBlob(blobStore, record));
				for (const toolCallId of replay.toolCallIds) emittedResults.add(toolCallId);
				continue;
			}
			const steps = buildCursorAssistantSteps(msg, history);
			for (const [stepIndex, step] of steps.entries()) {
				pushJson({ role: "assistant", content: step.content });
				// The final step's results stay in message order below: the following turn responds to them.
				if (stepIndex === steps.length - 1) continue;
				// Calls issued together can finish out of call order, so results replay in arrival order.
				const roundCallIds = new Set(step.callIds);
				for (let j = i + 1; j < historyEnd; j++) {
					const later = messages[j];
					if (later.role !== "toolResult" || !roundCallIds.has(later.toolCallId)) continue;
					if (emittedResults.has(later.toolCallId)) continue;
					const result = toolResults.get(later.toolCallId);
					if (result) pushToolResult(result);
				}
			}
		} else if (msg.role === "toolResult" && !emittedResults.has(msg.toolCallId)) {
			if (!pairedToolCallIds.has(msg.toolCallId)) {
				pushJson({ role: "assistant", content: [{ type: "text", text: cursorOrphanToolResultText(msg) }] });
				continue;
			}
			// A re-dispatched call recorded two results in one batch; the re-run's answer is the one the model saw.
			let result = msg;
			for (let j = i + 1; j < historyEnd && messages[j].role === "toolResult"; j++) {
				const later = messages[j];
				if (later.role === "toolResult" && later.toolCallId === msg.toolCallId) result = later;
			}
			pushToolResult(result);
		}
	}
	return entries;
}

function normalizeCursorMcpArgument(value: unknown, seen: Set<object>): JsonValue | undefined {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "object" || seen.has(value)) return undefined;
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map(item => normalizeCursorMcpArgument(item, seen) ?? null);
		return isRecord(value) ? normalizeCursorMcpRecord(value, seen) : undefined;
	} finally {
		seen.delete(value);
	}
}

/** JSON-safe own entries of a record: non-finite numbers become `null`, cycles and non-JSON values are dropped. */
function normalizeCursorMcpRecord(value: Record<string, unknown>, seen: Set<object>): Record<string, JsonValue> {
	const normalized: Record<string, JsonValue> = Object.create(null);
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const normalizedItem = normalizeCursorMcpArgument(value[key], seen);
		if (normalizedItem !== undefined) normalized[key] = normalizedItem;
	}
	return normalized;
}

function normalizeCursorMcpArguments(args: Record<string, unknown>): Record<string, JsonValue> {
	return normalizeCursorMcpRecord(args, new Set());
}

function createCursorToolCallStep(toolCall: ToolCall, result: ToolResultMessage | undefined) {
	const toolCallId = normalizeToolCallId(toolCall.id);
	const encodedArgs: Record<string, Uint8Array> = Object.create(null);
	const normalized = normalizeCursorMcpArguments(toolCall.arguments);
	for (const name in normalized) encodedArgs[name] = encodeJsonValue(normalized[name]);
	const mcpResult =
		result &&
		create(proto.McpToolResultSchema, {
			result: result.isError
				? { case: "error", value: create(proto.McpToolErrorSchema, { error: toolResultToText(result) }) }
				: { case: "success", value: buildMcpSuccess(result.content) },
		});
	const mcpCall = create(proto.McpToolCallSchema, {
		args: create(proto.McpArgsSchema, {
			name: toolCall.name,
			args: encodedArgs,
			toolCallId,
			providerIdentifier: "pi-agent",
			toolName: toolCall.name,
		}),
		...(mcpResult ? { result: mcpResult } : {}),
	});
	return create(proto.ConversationStepSchema, {
		message: {
			case: "toolCall",
			value: create(proto.ToolCallSchema, { tool: { case: "mcpToolCall", value: mcpCall }, toolCallId }),
		},
	});
}

function assistantTextStep(text: string) {
	return create(proto.ConversationStepSchema, {
		message: { case: "assistantMessage", value: create(proto.AssistantMessageSchema, { text }) },
	});
}

/**
 * Cursor's `ConversationTurnStructure` blob ids: each prior user message with the steps that answered it. Every
 * user message, step and turn is a blob in the store.
 */
function buildConversationTurns(history: CursorHistory): Uint8Array[] {
	const { messages, historyEnd, blobStore, replays } = history;
	const { toolResults, pairedToolCallIds } = history.tools;
	const turns: Uint8Array[] = [];
	const isUserTurn = (msg: Message) => msg.role === "user" || msg.role === "developer";
	let i = 0;
	while (i < messages.length) {
		const msg = messages[i];
		if (msg.role !== "user" && msg.role !== "developer") {
			i++;
			continue;
		}
		if (i === historyEnd) break;
		const userText = userContentText(msg.content).trim();
		i++;
		if (userText.length === 0 && !hasImages(msg.content)) continue;
		const messageId = deterministicUuid(`u:${turns.length}:${cursorUserContentKey(msg.content)}`);
		const userMessage = createCursorUserMessage(msg.content, userText, messageId);
		const userMessageBlobId = storeCursorBlob(blobStore, toBinary(proto.UserMessageSchema, userMessage));
		const stepBlobIds: Uint8Array[] = [];
		const pushStep = (step: proto.ConversationStep) =>
			stepBlobIds.push(storeCursorBlob(blobStore, toBinary(proto.ConversationStepSchema, step)));
		for (; i < messages.length && !isUserTurn(messages[i]); i++) {
			const stepMsg = messages[i];
			if (stepMsg.role === "toolResult" && !pairedToolCallIds.has(stepMsg.toolCallId)) {
				pushStep(assistantTextStep(cursorOrphanToolResultText(stepMsg)));
			}
			if (stepMsg.role !== "assistant") continue;
			// Thinking goes into turn history only where the root prompt replays it too.
			const replayThinking = replays.has(i) || canReplayCursorThinking(stepMsg, history);
			// Mirrors `buildCursorAssistantSteps`: a repeated call id is issued once.
			const issuedCallIds = new Set<string>();
			for (const item of stepMsg.content) {
				if (item.type === "text") {
					if (item.text) pushStep(assistantTextStep(item.text));
				} else if (item.type === "thinking") {
					if (!item.thinking || !replayThinking) continue;
					pushStep(
						create(proto.ConversationStepSchema, {
							message: {
								case: "thinkingMessage",
								value: create(proto.ThinkingMessageSchema, { text: item.thinking }),
							},
						}),
					);
				} else if (item.type === "toolCall" && !issuedCallIds.has(item.id)) {
					issuedCallIds.add(item.id);
					pushStep(createCursorToolCallStep(item, toolResults.get(item.id)));
				}
			}
		}
		const turn = create(proto.ConversationTurnStructureSchema, {
			turn: {
				case: "agentConversationTurn",
				value: create(proto.AgentConversationTurnStructureSchema, {
					userMessage: userMessageBlobId,
					steps: stepBlobIds,
				}),
			},
		});
		turns.push(storeCursorBlob(blobStore, toBinary(proto.ConversationTurnStructureSchema, turn)));
	}
	return turns;
}

/** Exported for tests: decodes Cursor history blobs built from conversation messages. */
export function buildCursorHistoryForTest(
	messages: Message[],
	activeUserMessageIndex = findLastUserMessageIndex(messages),
	target?: Pick<Model<"cursor-agent">, "id" | "replaysCursorThinkingFromContent">,
	externalToolExecutor = false,
): {
	rootPromptMessagesJson: unknown[];
	turnUserMessagesJson: JsonValue[];
	turnStepMessagesJson: JsonValue[][];
} {
	const historyEnd = activeUserMessageIndex >= 0 ? activeUserMessageIndex : messages.length;
	const blobStore = new Map<string, Uint8Array>();
	// Server records replay only on a resolved wire route, which this helper does not build: every turn rebuilds.
	const history: CursorHistory = {
		messages,
		historyEnd,
		blobStore,
		targetModelId: target?.id,
		replaysThinkingFromContent: target?.replaysCursorThinkingFromContent === true,
		externalToolExecutor,
		replays: new Map(),
		tools: collectCursorToolHistory(messages, historyEnd),
	};
	const readBlob = (blobId: Uint8Array): Uint8Array => {
		const data = blobStore.get(Buffer.from(blobId).toString("hex"));
		if (!data) throw new AIError.ValidationError("Cursor blob not found");
		return data;
	};
	const rootPromptMessagesJson = buildRootPromptMessagesJson(history, []).map(blobId =>
		JSON.parse(new TextDecoder().decode(readBlob(blobId))),
	);
	const turnUserMessagesJson: JsonValue[] = [];
	const turnStepMessagesJson: JsonValue[][] = [];
	for (const turnBlobId of buildConversationTurns(history)) {
		const turn = fromBinary(proto.ConversationTurnStructureSchema, readBlob(turnBlobId));
		if (turn.turn.case !== "agentConversationTurn") continue;
		const userMessage = fromBinary(proto.UserMessageSchema, readBlob(turn.turn.value.userMessage));
		turnUserMessagesJson.push(toJson(proto.UserMessageSchema, userMessage));
		turnStepMessagesJson.push(
			turn.turn.value.steps.map(stepBlobId =>
				toJson(proto.ConversationStepSchema, fromBinary(proto.ConversationStepSchema, readBlob(stepBlobId))),
			),
		);
	}
	return { rootPromptMessagesJson, turnUserMessagesJson, turnStepMessagesJson };
}

function createCursorUserMessage(content: CursorUserContent, text: string, messageId = crypto.randomUUID()) {
	const selectedImages = (typeof content === "string" ? [] : content)
		.filter((item): item is ImageContent => item.type === "image")
		.map(image =>
			create(proto.SelectedImageSchema, {
				uuid: crypto.randomUUID(),
				mimeType: image.mimeType,
				dataOrBlobId: { case: "data", value: Uint8Array.from(Buffer.from(image.data, "base64")) },
			}),
		);
	return create(proto.UserMessageSchema, {
		text,
		messageId,
		...(selectedImages.length > 0
			? { selectedContext: create(proto.SelectedContextSchema, { selectedImages }) }
			: {}),
	});
}

/**
 * Resolve `max_mode` for the wire id a request routes to. A row's own discovered marker is the authority; a collapsed
 * family ORs its members' markers, so routed ids look up `cursorMaxModeRoutes` first (#9478), and only ids discovery
 * never marked fall back to the wire-id suffix.
 */
function resolveCursorMaxMode(model: Model<"cursor-agent">, wireModelId: string): boolean {
	const discovered = model.cursorMaxModeRoutes?.[wireModelId];
	if (discovered !== undefined) return discovered;
	const routing = model.thinking?.effortRouting;
	if (routing === undefined || wireModelId === model.id) {
		return model.cursorMaxMode ?? isCursorMaxModeWireId(wireModelId);
	}
	let routesOwnId = routing.off === model.id;
	let hasInferredMaxRoute = typeof routing.off === "string" && isCursorMaxModeWireId(routing.off);
	for (const effort of STANDARD_EFFORTS) {
		const target = routing[effort];
		if (target === model.id) routesOwnId = true;
		if (typeof target === "string" && isCursorMaxModeWireId(target)) hasInferredMaxRoute = true;
	}
	if (routesOwnId) return model.cursorMaxMode ?? isCursorMaxModeWireId(wireModelId);
	if (model.cursorMaxMode === true && !hasInferredMaxRoute) return true;
	return isCursorMaxModeWireId(wireModelId);
}

/**
 * Resolve Cursor's paired model identities: `modelDetails.modelId` keeps the account-usable sibling slug while
 * `requestedModel` carries the rich base id plus parameters. Rich discovery supplies the exact pair; legacy OpenAI
 * slugs strip a trailing effort into `reasoning`, and other legacy ids pass through with their catalog parameters.
 */
function resolveCursorWireModel(
	model: Model<"cursor-agent">,
	requestModelId: string | undefined,
	wireMode: CursorWireMode = "normalized",
): {
	modelId: string;
	modelDetailsId: string;
	parameters: proto.RequestedModel_ModelParameterbytes[];
	maxMode: boolean;
	/** The pair came verbatim from a server-declared discovery route. */
	discoveredRoute: boolean;
} {
	const wireModelId = requestModelId ?? model.requestModelId ?? model.id;
	const maxMode = resolveCursorMaxMode(model, wireModelId);
	const route = (modelId: string, parameters: readonly { id: string; value: string }[] = []) => ({
		modelId,
		modelDetailsId: wireModelId,
		parameters: parameters.map(parameter => create(proto.RequestedModel_ModelParameterbytesSchema, parameter)),
		maxMode,
		discoveredRoute: false,
	});
	const discoveredRoute = model.cursorModelRoutes?.[wireModelId];
	if (discoveredRoute) {
		const resolved = route(discoveredRoute.modelId, discoveredRoute.parameters);
		return { ...resolved, maxMode: discoveredRoute.maxMode ?? maxMode, discoveredRoute: true };
	}
	if (wireMode === "discovered") return route(wireModelId, model.cursorModelParameters);
	// `collapseVariantId` keeps the lane in the logical id (`-high-fast` → `-fast`) and decodes `-none` as off.
	const collapsed = collapseVariantId("cursor", wireModelId);
	const effort = collapsed.effort;
	const base = effort !== undefined ? collapsed.logicalId : undefined;
	if (effort !== undefined && base && classifyModel("cursor", base).class === "openai") {
		if (effort === "off") return route(base);
		if ((STANDARD_EFFORTS as readonly string[]).includes(effort)) {
			return route(base, [{ id: "reasoning", value: effort }]);
		}
	}
	// Fixed per-model parameters come from catalog KDL; e.g. a bare `composer-2.5` pins `fast=false` (#9012).
	return route(
		wireModelId,
		cursorModelParameters(wireModelId).map(({ id, value }) => ({ id, value })),
	);
}

async function buildGrpcRequestForWireMode(
	model: Model<"cursor-agent">,
	context: Context,
	options: CursorOptions | undefined,
	state: CursorRequestState,
	wireMode: CursorWireMode,
): Promise<CursorTransportRequest> {
	const blobStore = state.blobStore;
	const systemPromptIds = buildCursorSystemPromptJsons(context.systemPrompt).map(json =>
		storeCursorJson(blobStore, json),
	);

	// The trailing user/developer message rides in the action; anything else (trailing tool results, a checkpoint
	// resume) is a resumeAction over the full history.
	const lastMessage = context.messages.at(-1);
	const activeUserMessage =
		!state.resume && (lastMessage?.role === "user" || lastMessage?.role === "developer") ? lastMessage : undefined;
	const historyEndIndex = activeUserMessage ? context.messages.length - 1 : -1;
	const userContent = activeUserMessage?.content;
	const userText = userContent === undefined ? "" : userContentText(userContent);
	const action = create(proto.ConversationActionSchema, {
		action:
			userContent !== undefined && (userText.trim().length > 0 || hasImages(userContent))
				? {
						case: "userMessageAction",
						value: create(proto.UserMessageActionSchema, {
							userMessage: createCursorUserMessage(userContent, userText),
						}),
					}
				: { case: "resumeAction", value: create(proto.ResumeActionSchema, {}) },
	});

	const {
		modelId: wireModelId,
		modelDetailsId: wireModelDetailsId,
		parameters: wireParameters,
		maxMode: cursorMaxMode,
		discoveredRoute,
	} = resolveCursorWireModel(model, options?.wireModelId, wireMode);
	const modelDetails = create(proto.ModelDetailsSchema, {
		modelId: wireModelDetailsId,
		displayModelId: model.id,
		displayName: model.name,
		...(cursorMaxMode ? { maxMode: true } : undefined),
	});
	const requestedModel = create(proto.RequestedModelSchema, {
		modelId: wireModelId,
		maxMode: cursorMaxMode,
		parameters: wireParameters,
	});
	const builtRoute = cursorWireRoute(requestedModel, modelDetails);
	const buildState = (wireRoute: string) =>
		buildCursorConversationState(
			model,
			context,
			state,
			systemPromptIds,
			historyEndIndex,
			wireRoute,
			options?.externalToolExecutor === true,
		);
	// A checkpoint resume sends the checkpoint verbatim: its turns hold the partial turn `context.messages` cannot rebuild.
	const built =
		state.resume && state.conversationState
			? { conversationState: state.conversationState, replayed: false }
			: buildState(builtRoute);
	const { conversationState } = built;
	// Fingerprints of the history as built, to tell which field the hook below edited.
	const builtRootHash = built.replayed ? hashCursorBlobIds(conversationState.rootPromptMessagesJson) : undefined;
	const builtTurnsHash = built.replayed ? hashCursorBlobIds(conversationState.turns) : undefined;

	let runRequest = create(proto.AgentRunRequestSchema, {
		conversationState,
		action,
		modelDetails,
		requestedModel,
		conversationId: state.conversationId,
	});
	// Set before the hook, so the `onPayload` replacement is the final word on the wire body.
	if (options?.customSystemPrompt) runRequest.customSystemPrompt = options.customSystemPrompt;
	// Tools are sent later via requestContext (exec handshake).
	const replacementRequest = await options?.onPayload?.(runRequest, model);
	if (replacementRequest !== undefined) runRequest = replacementRequest as typeof runRequest;

	// Server records replay only on the route that wrote them, and the hook may have changed it: a history field the
	// hook left as built is rebuilt for the sent route; a field it edited is its own.
	const wireRoute = cursorWireRoute(runRequest.requestedModel, runRequest.modelDetails);
	const sentState = runRequest.conversationState;
	if (built.replayed && wireRoute !== builtRoute && sentState !== undefined) {
		const rootAsBuilt = hashCursorBlobIds(sentState.rootPromptMessagesJson) === builtRootHash;
		const turnsAsBuilt = hashCursorBlobIds(sentState.turns) === builtTurnsHash;
		if (rootAsBuilt || turnsAsBuilt) {
			const rebuilt = buildState(wireRoute).conversationState;
			if (rootAsBuilt) sentState.rootPromptMessagesJson = rebuilt.rootPromptMessagesJson;
			if (turnsAsBuilt) sentState.turns = rebuilt.turns;
		}
	}

	const discoveredWireModelId = options?.wireModelId ?? model.requestModelId ?? model.id;
	const serializedParameters = runRequest.requestedModel?.parameters;
	// A discovered route is already the exact server-declared pair; the discovered-mode retry would resend it.
	const normalizedEffortPayloadSerialized =
		wireMode === "normalized" &&
		!discoveredRoute &&
		wireParameters.length > 0 &&
		wireModelId !== discoveredWireModelId &&
		runRequest.requestedModel?.modelId === wireModelId &&
		runRequest.modelDetails?.modelId === wireModelDetailsId &&
		serializedParameters?.length === wireParameters.length &&
		serializedParameters.every((parameter, index) => {
			const expected = wireParameters[index];
			return expected !== undefined && parameter.id === expected.id && parameter.value === expected.value;
		});

	const clientMessage = create(proto.AgentClientMessageSchema, { message: { case: "runRequest", value: runRequest } });
	const requestBytes = toBinary(proto.AgentClientMessageSchema, clientMessage);
	const toolNames = context.tools?.map(tool => tool.name) ?? [];
	const detail = $env.DEBUG_CURSOR === "2" ? ` ${JSON.stringify(runRequest, debugReplacer, 2)?.slice(0, 2000)}` : "";
	log("info", "builtRunRequest", {
		bytes: requestBytes.length,
		tools: toolNames.length,
		toolNames: toolNames.slice(0, 20),
		detail: detail || undefined,
	});
	return {
		requestBytes,
		blobStore,
		conversationState,
		fallbackWireModelId: normalizedEffortPayloadSerialized ? discoveredWireModelId : undefined,
		wireRoute,
	};
}

/**
 * Rebuilds `rootPromptMessagesJson` and `turns` from `context.messages` over the cached non-history side fields
 * (todos, file states, summaries, …), with this model's own turns sent back as the records its server wrote for them.
 */
function buildCursorConversationState(
	model: Model<"cursor-agent">,
	context: Context,
	state: CursorRequestState,
	systemPromptIds: Uint8Array[],
	historyEndIndex: number,
	wireRoute: string,
	externalToolExecutor = false,
): { conversationState: proto.ConversationStateStructure; replayed: boolean } {
	const { messages } = context;
	const historyEnd = historyEndIndex >= 0 ? historyEndIndex : messages.length;
	const tools = collectCursorToolHistory(messages, historyEnd);
	const replays = resolveCursorRecordReplays(messages, historyEnd, model.provider, model.id, wireRoute, tools);
	if (replays.size > 0) {
		let records = 0;
		let bytes = 0;
		for (const replay of replays.values()) {
			records += replay.records.length;
			for (const record of replay.records) bytes += record.byteLength;
		}
		log("info", "replayedServerRecords", { turns: replays.size, records, bytes });
	}
	const dynamicToolNames = externalToolExecutor
		? undefined
		: new Set(
				selectAdvertisedMcpTools(context.tools, false)
					.filter(tool => getCursorBridgedTool(tool.name)?.suppressMcp !== true)
					.map(tool => tool.name),
			);
	const history: CursorHistory = {
		messages,
		historyEnd,
		blobStore: state.blobStore,
		targetModelId: model.id,
		replaysThinkingFromContent: model.replaysCursorThinkingFromContent === true,
		externalToolExecutor,
		dynamicToolNames,
		replays,
		tools,
	};
	const turns = buildConversationTurns(history);
	const rootPromptMessagesJson = buildRootPromptMessagesJson(history, systemPromptIds);
	// The server builds its `<rules>` entry from `requestContext.rules` only for a history-less root; with history the
	// client carries it right after the system entries, as the native CLI does (#17059).
	const dynamicToolsRule = buildCursorDynamicToolsRule(
		context.tools,
		model.requiresCursorToolSchemaProjection === true,
		externalToolExecutor,
	);
	const rulePrompts = [
		...normalizeSystemPrompts(context.systemPrompt),
		...(dynamicToolsRule ? [dynamicToolsRule] : []),
	];
	if (rootPromptMessagesJson.length > systemPromptIds.length && rulePrompts.length > 0) {
		const rulesEntry = { role: "user", content: `<rules>\n${rulePrompts.join("\n\n")}\n</rules>` };
		rootPromptMessagesJson.splice(systemPromptIds.length, 0, storeCursorJson(state.blobStore, rulesEntry));
	}
	// Cached non-history fields survive only while the system prompt is unchanged.
	const cachedPromptHead = state.conversationState?.rootPromptMessagesJson?.slice(0, systemPromptIds.length) ?? [];
	const hasMatchingPrompt =
		cachedPromptHead.length === systemPromptIds.length &&
		systemPromptIds.every((id, idx) => Buffer.from(cachedPromptHead[idx]).equals(id));
	const baseState =
		state.conversationState && hasMatchingPrompt
			? state.conversationState
			: create(proto.ConversationStateStructureSchema, { rootPromptMessagesJson: systemPromptIds });
	// History always comes from `context.messages`: compaction, edits and branches rewrite it, the checkpoint does not.
	// Clear history-derived fields (`tokenDetails`, `pendingToolCalls`, `summary*`) so stale pre-compaction token
	// counts or summaries cannot poison the rebuilt turn or trigger redundant compactions.
	return {
		conversationState: create(proto.ConversationStateStructureSchema, {
			...baseState,
			rootPromptMessagesJson,
			turns,
			pendingToolCalls: [],
			tokenDetails: undefined,
			summary: undefined,
			summaryArchive: undefined,
			summaryArchives: [],
			selfSummaryCount: 0,
		}),
		replayed: replays.size > 0,
	};
}

/** Builds the normalized Cursor Run request used by transport callers and request inspection hooks. */
export async function buildGrpcRequest(
	model: Model<"cursor-agent">,
	context: Context,
	options: CursorOptions | undefined,
	state: CursorRequestState,
): Promise<CursorGrpcRequest> {
	return buildGrpcRequestForWireMode(model, withPromptLast(context), options, state, "normalized");
}
