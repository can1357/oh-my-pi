import * as os from "node:os";
import * as path from "node:path";
import { AgentBusyError, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import {
	getAgentDir,
	getBlobsDir,
	isEnoent,
	logger,
	normalizePathForComparison,
	type postmortem,
	prompt,
	VERSION,
} from "@oh-my-pi/pi-utils";
import {
	type Agent,
	type AgentSideConnection,
	type AuthenticateRequest,
	type AuthenticateResponse,
	type AuthMethod,
	type AvailableCommand,
	type ClientCapabilities,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type CreateElicitationResponse,
	type ElicitationContentValue,
	type ElicitationPropertySchema,
	type ForkSessionRequest,
	type ForkSessionResponse,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type McpServer,
	type NewSessionRequest,
	type NewSessionResponse,
	PROTOCOL_VERSION,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type SessionConfigOption,
	type SessionInfo,
	type SessionModeState,
	type SessionNotification,
	type SessionUpdate,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type SetSessionModeRequest,
	type SetSessionModeResponse,
	type SetSessionTitleRequest,
	type SetSessionTitleResponse,
	type Usage,
} from "@oh-my-pi/pi-utils/acp";
import { disableProvider, enableProvider } from "../../capability";
import acpPlanNotApprovedPrompt from "../../prompts/system/acp-plan-not-approved.md" with { type: "text" };
import { formatModelStringWithRouting, resolveExactModelIdentity } from "../../config/model-resolver";
import { Settings } from "../../config/settings";
import {
	type ExtensionFormDialogResult,
	type ExtensionFormDismissal,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	getExtensionUISelectOptionLabel,
	timedOutAskDialogResult,
} from "../../extensibility/extensions";
import { runExtensionCompact } from "../../extensibility/extensions/compact-handler";
import { getSessionSlashCommands } from "../../extensibility/extensions/get-commands-handler";
import { parseSkillInvocation } from "../../extensibility/skills";
import { PYTHON_KERNEL_CANCEL_BUDGET_MS } from "../../eval/py/kernel";
import { loadAllMCPConfigs } from "../../mcp/config";
import { MCPManager } from "../../mcp/manager";
import { reconnectMcpManagerServer } from "../../mcp/oauth-reauth";
import type { MCPServerConfig } from "../../mcp/types";
import { loadAllExtensions } from "../../modes/components/extensions/state-manager";
import { normalizePlanTitle, type PlanApprovalDetails, resolveApprovedPlan } from "../../plan-mode/approved-plan";
import { prePlanJournalData, readPrePlanJournalData } from "../../plan-mode/journal";
import { resolvePlanModelTransition } from "../../plan-mode/model-transition";
import { autosaveApprovedPlan } from "../../plan-mode/plan-autosave";
import { type AgentSession, type AgentSessionEvent, cutsTurnOff } from "../../session/agent-session";
import { INTERRUPTED_TURN_ERROR } from "../../session/exit-diagnostics";
import { computeSessionContextBreakdownWithSavings } from "../../session/context-usage-runtime";
import { requestUsageReports } from "../../slash-commands/helpers/usage-report";
import { BlobStore, resolveImageDataSync } from "../../session/blob-store";
import { isSilentAbort, USER_INTERRUPT_LABEL } from "../../session/messages";
import { createSkillPromptMessage } from "../skill-command";
import type { UsageStatistics } from "../../session/session-entries";
import { isEmptySession, type SessionInfo as StoredSessionInfo } from "../../session/session-listing";
import { SessionManager } from "../../session/session-manager";
import { titleFitsSessionSlot } from "../../session/session-title-slot";
import { executeAcpBuiltinSlashCommand } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands, toAcpAvailableCommands } from "../../slash-commands/available-commands";
import type { SlashCommandHostFeature } from "../../slash-commands/types";
import { DEFAULT_STT_MODEL_KEY, STT_MODELS } from "../../stt/models";
import { AUTO_THINKING, canTurnThinkingOff, parseConfiguredThinkingLevel } from "../../thinking/levels";
import {
	cardContext,
	cardQuestion,
	choiceValue,
	defaultFormData,
	fieldQuestions,
	formContext,
	type HtmlFormData,
	type HtmlFormValue,
	isArrayChoice,
	OTHER_LABEL,
	textValue,
} from "../../tools/html-form/data";
import { type ChoiceField, type HtmlForm, parseHtmlForm, spansText } from "../../tools/html-form/parse";
import { listPlanFiles, readPlanFile } from "../../plan-mode/plan-files";
import { ToolError } from "../../tools/tool-errors";
import {
	DEFAULT_TTS_SPEED,
	DEFAULT_TTS_VOICE,
	TTS_LOCAL_MODELS,
	TTS_LOCAL_VOICE_OPTIONS,
	TTS_SPEED_MAX,
	TTS_SPEED_MIN,
	TTS_SPEED_OPTIONS,
} from "../../tts/models";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";
import { parseGoalSubcommand } from "../../slash-commands/helpers/goal";
import type { Goal } from "../../tools/details/goal";
import { AcpGoalController, goalSnapshot } from "./acp-goal";
import { createAcpClientBridge } from "./acp-client-bridge";
import { AcpDisplayTerminals } from "./acp-display-terminals";
import {
	buildUserMessageChunks,
	displayedNoteContent,
	extractAssistantMessageText,
	mapAgentSessionEventToAcpSessionUpdates,
	normalizeReplayToolArguments,
} from "./acp-event-mapper";
import { ACP_TERMINAL_AUTH_FLAG } from "./terminal-auth";
import { cfgDisabledExtensions, cfgExtensions } from "../../extensibility/settings";
import {
	cfgMcpAcpServers,
	cfgMcpAllowedServers,
	cfgMcpEnableProjectConfig,
	cfgMcpStartupTimeoutMs,
} from "../../mcp/settings";
import { cfgPlanEnabled } from "../../plan-mode/settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { extensionTheme } from "../../ui/extensions/render-output";

export type { AcpGoalSnapshot, AcpGoalUpdate } from "./acp-goal";

const ACP_DEFAULT_MODE_ID = "default";
const ACP_PLAN_MODE_ID = "plan";
/** `/plan` drives the session mode and `/goal` runs a goal controller; ACP runs no loop. */
const ACP_HOST_FEATURES: Record<SlashCommandHostFeature, boolean> = { plan: true, loop: false, goal: true };
const DEFAULT_PLAN_FILE_URL = "local://PLAN.md";
const APPROVE_OPTION = "Approve and execute";
const REFINE_OPTION = "Refine plan";
/** Title of the free-text property each `askDialog` question gets beside its options. */
const OTHER_OPTION = "Other (type your own)";
/**
 * Suffix of the free-text "Other" property beside a choice property, shared by
 * `askDialog` and HTML forms; clients such as Orca merge `<key>__other` into
 * the `<key>` choice instead of rendering it as a separate question.
 */
const OTHER_SUFFIX = "__other";
const MODE_CONFIG_ID = "mode";
const MODEL_CONFIG_ID = "model";
const THINKING_CONFIG_ID = "thinking";
const THINKING_OFF = "off";
const SESSION_PAGE_SIZE = 50;
const SPEECH_MODELS_LIST_METHOD = "speech.models.list";
/**
 * `_session/steering` — the steering extension method from claude-agent-acp /
 * codex-acp (spec proposal: ACP `session/inject`,
 * agentclientprotocol/agent-client-protocol#1261, still open). Advertised via
 * top-level `_meta.steering.supported` in the `initialize` response; params
 * carry `{ sessionId, prompt: ContentBlock[] }`. The omp extension
 * `_meta.steering.queue: "followUp"` routes to the native follow-up queue
 * instead of the steering queue. Idle sessions are never consumed or started:
 * the response is always `promptRequired`, so the host submits the prompt
 * itself and keeps owning the turn.
 */
const SESSION_STEERING_METHOD = "_session/steering";
/**
 * Delay between `session/new` (or `session/load` / `session/resume` /
 * `unstable_session/fork`) returning and the agent firing the first
 * notifications against the new session id. Mitigates Zed's
 * `Received session notification for unknown session` race — see
 * `#scheduleBootstrapUpdates`. Exported so the ACP test harness can
 * wait past this guard without hard-coding the literal.
 */
export const ACP_BOOTSTRAP_RACE_GUARD_MS = 50;
const ACP_CANCEL_CLEANUP_TIMEOUT_MS = PYTHON_KERNEL_CANCEL_BUDGET_MS + 1_000;
const ACP_ASYNC_DELIVERY_DRAIN_TIMEOUT_MS = 250;
const ACP_ASYNC_DELIVERY_DRAIN_MAX_PASSES = 3;

/**
 * `<agentDir>/acp-session-handles.json`, written before session headers recorded their thread (`threadId`):
 * maps an ACP session ID to the session an extension replaced it with. Read only, for threads from then.
 */
const ACP_SESSION_HANDLES_FILE = "acp-session-handles.json";

async function readAcpSessionHandles(): Promise<Record<string, string>> {
	try {
		return await Bun.file(path.join(getAgentDir(), ACP_SESSION_HANDLES_FILE)).json();
	} catch (error) {
		if (!isEnoent(error)) logger.warn("Ignoring unreadable ACP session handle map", { error: String(error) });
		return {};
	}
}

/** Whether `session` was started after `other`; IDs settle equal times. They cannot decide alone: a caller may supply any UUID. */
function startedAfter(session: StoredSessionInfo, other: StoredSessionInfo): boolean {
	return (session.created.getTime() - other.created.getTime() || (session.id > other.id ? 1 : -1)) > 0;
}

type AgentImageContent = {
	type: "image";
	data: string;
	mimeType: string;
};

type PromptQueueState = {
	promise: Promise<void>;
	release: (() => void) | undefined;
};
/**
 * Cancellation carrier for a client prompt accepted on the wire whose turn has
 * not started yet — still queued behind another prompt, or inside the dispatch
 * window before its `PromptTurnState` slot exists. `session/request_cancel`
 * marks every live carrier so a stop can never race past a prompt that is
 * about to stream; the queue callback consumes the mark when the slot is
 * created and resolves the wire response `cancelled` without starting the run.
 */
type PromptDispatchCancellation = { cancelled: boolean };

type PromptTurnState = {
	abortController: AbortController;
	cancelRequested: boolean;
	settled: boolean;
	settlementHandler: Promise<void> | undefined;
	/** The host-driven goal continuation loop currently drives this turn's continuation steps. */
	goalContinuationDriving: boolean;
	/** Latched at the first `agent_end`: the goal driver settles the prompt after its continuations. */
	goalDriverSettles: boolean;
	/** `agent_end` has reached this prompt turn at least once. */
	agentEndSeen: boolean;
	/** Number of `agent_end` events delivered for this prompt turn. */
	agentEndCount: number;
	/** Resolvers woken when `agent_end` arrives or the prompt settles. */
	agentEndWaiters: Set<() => void>;
	latestTerminalOutcome: PromptResponse["stopReason"] | RequestError | undefined;
	promptEventHandlers: Set<Promise<void>>;
	/**
	 * Delivery of streamed assistant `error` chunks this turn (the mapper
	 * surfaces them as `agent_message_chunk`s). Resolves `true` once at least
	 * one error chunk reached the client — the `agent_end` error fallback in
	 * {@link AcpAgent##flushUnreportedTurnError} awaits it and stays silent on
	 * success, so a fallback racing an in-flight delivery can neither duplicate
	 * the error nor drop it when delivery fails.
	 */
	errorTextDelivery: Promise<boolean> | undefined;
	/**
	 * `abort()` is in-flight (or its bounded-timeout race). `undefined` while the turn is
	 * running normally and after cleanup completes. The turn occupies `record.promptTurn`
	 * for as long as either `!settled` or `cleanup` is set — that combined window is the
	 * "turn in flight" predicate (`isPromptTurnInFlight`) every consumer gates on.
	 */
	cleanup: Promise<void> | undefined;
	publishedToolCalls: Map<string, { name: string; delivered: Promise<void> }>;
	usageBaseline: UsageStatistics;
	unsubscribe: (() => void) | undefined;
	resolve: (value: PromptResponse) => void;
	reject: (reason?: unknown) => void;
	promise: Promise<PromptResponse>;
};

/**
 * A turn is "in flight" from the moment `prompt()` reserves the slot until `settled` is
 * true AND any cancel cleanup has completed. Fork/queue/event gating all depend on this
 * combined window — a settled-but-still-aborting turn is not safe to fork from, queue
 * onto, or forward late events for.
 */
function isPromptTurnInFlight(turn: PromptTurnState | undefined): turn is PromptTurnState {
	return turn !== undefined && (!turn.settled || turn.cleanup !== undefined);
}

/**
 * `_session/steering` prompt param: the same `ContentBlock[]` shape as
 * `session/prompt`. Blocks are validated here rather than trusted, because
 * `#convertPromptBlocks` dereferences their fields (`block.text`, image
 * `data`/`mimeType`, `block.resource`) — a null block would surface as a
 * TypeError (generic internal error) and an image without `data` would queue
 * an image with undefined fields. A bare string is accepted defensively for
 * slightly off-spec clients.
 */
function toSteeringPromptBlocks(prompt: unknown): PromptRequest["prompt"] {
	if (typeof prompt === "string") {
		return [{ type: "text", text: prompt }];
	}
	if (!Array.isArray(prompt)) {
		throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt must be content blocks");
	}
	for (const block of prompt) {
		if (typeof block !== "object" || block === null || Array.isArray(block)) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt blocks must be objects");
		}
		const record = block as Record<string, unknown>;
		if (typeof record.type !== "string") {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt block requires a string type");
		}
		// Own-key lookup: inherited names (`constructor`, `toString`, …) would
		// index inherited prototype values, and the `for…of` below would then
		// throw a TypeError that surfaces as a generic -32603 internal error.
		if (!Object.hasOwn(STEERING_BLOCK_STRING_FIELDS, record.type)) {
			throw RequestError.invalidParams(
				{ method: SESSION_STEERING_METHOD },
				`unsupported prompt block type: ${record.type}`,
			);
		}
		const required = STEERING_BLOCK_STRING_FIELDS[record.type];
		for (const field of required) {
			if (typeof record[field] !== "string") {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					`prompt block ${record.type} requires string ${field}`,
				);
			}
		}
		if (record.type === "resource") {
			const resource = record.resource;
			if (
				typeof resource !== "object" ||
				resource === null ||
				typeof (resource as Record<string, unknown>).uri !== "string"
			) {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource block requires a resource object with a string uri",
				);
			}
			const resourceFields = resource as Record<string, unknown>;
			// `#convertPromptBlocks` selects the text arm whenever the key
			// exists and the image arm only for a string blob: require the
			// arm that would be selected to be a string, so a mixed shape
			// (e.g. a string blob plus a non-string text) cannot pass here
			// and then silently replace the image with the raw field value
			// in model input. A resource with neither arm keeps the same
			// rejection as before.
			if (Object.hasOwn(resourceFields, "text")) {
				if (typeof resourceFields.text !== "string") {
					throw RequestError.invalidParams(
						{ method: SESSION_STEERING_METHOD },
						"resource block with a text arm requires string text",
					);
				}
			} else if (Object.hasOwn(resourceFields, "blob")) {
				if (typeof resourceFields.blob !== "string") {
					throw RequestError.invalidParams(
						{ method: SESSION_STEERING_METHOD },
						"resource block with a blob arm requires string blob",
					);
				}
			} else {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource block requires string text or string blob",
				);
			}
			// The embedded-resource schema types `mimeType` as an optional
			// string (never null): reject a present non-string value instead
			// of letting it slip into the converter's image arm.
			if (Object.hasOwn(resourceFields, "mimeType") && typeof resourceFields.mimeType !== "string") {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource block mimeType must be a string when present",
				);
			}
		}
		if (record.type === "resource_link") {
			for (const field of ["title", "name", "mimeType", "description"] as const) {
				// `null` is a legal value (the ACP schema types these
				// `string | null`): treat it exactly like an absent field —
				// the converter's `title ?? name ?? uri` fallback already
				// does.
				if (record[field] !== undefined && record[field] !== null && typeof record[field] !== "string") {
					throw RequestError.invalidParams(
						{ method: SESSION_STEERING_METHOD },
						`resource_link ${field} must be a string or null when present`,
					);
				}
			}
			if (record.size !== undefined && record.size !== null && typeof record.size !== "number") {
				throw RequestError.invalidParams(
					{ method: SESSION_STEERING_METHOD },
					"resource_link size must be a number or null when present",
				);
			}
		}
	}
	return prompt as PromptRequest["prompt"];
}

/** Required top-level string fields per accepted prompt block type. */
const STEERING_BLOCK_STRING_FIELDS: Record<string, string[]> = {
	text: ["text"],
	image: ["data", "mimeType"],
	audio: ["data", "mimeType"],
	resource_link: ["uri"],
	resource: [],
};

/**
 * `_meta.steering.queue` of a `_session/steering` request — the omp-specific
 * opt-in routing the message to the native follow-up queue instead of the
 * steering queue. Everything else (including `idleBehavior`) is unused: idle
 * sessions always answer `promptRequired`, so the host keeps owning the turn.
 */
function steeringQueueFromMeta(meta: unknown): "steering" | "followUp" {
	if (typeof meta === "object" && meta !== null) {
		const steering = (meta as Record<string, unknown>).steering;
		if (typeof steering === "object" && steering !== null) {
			return (steering as Record<string, unknown>).queue === "followUp" ? "followUp" : "steering";
		}
	}
	return "steering";
}

type AcpLifetimeNotification = {
	method: "_omp/compaction/start" | "_omp/compaction/end" | "_omp/retry/start" | "_omp/retry/end";
	params: Record<string, unknown>;
};

type ManagedSessionRecord = {
	/** Stable ACP handle, independent of the underlying durable session. */
	readonly protocolSessionId: string;
	session: AgentSession;
	goalController: AcpGoalController;
	/** Serialized `omp/goal` snapshot last sent to this client (`undefined` before the first one). */
	publishedGoalKey: string | undefined;
	setToolUIContext: ((uiContext: ExtensionUIContext, hasUI: boolean) => void) | undefined;
	mcpManager: MCPManager | undefined;
	// Ordered queue of MCP tool refreshes for this record. Rebuilt per
	// `#configureMcpServers` call; drained on reconfigure so a stale in-flight
	// refresh can never land after a newer configuration's tools.
	mcpRefreshChain: Promise<void> | undefined;
	// MCP startup failures recorded during `#registerPreparedSession` (before
	// the newSession/loadSession response has told the client the session id).
	// Drained by `#emitBootstrapUpdates` behind the bootstrap race guard so
	// clients (Zed) cannot drop them as notifications for an unknown session.
	// `oauthCapable` marks http/sse servers, the only ones `/mcp reauth` can repair.
	pendingMcpStartupChunks: Array<{ name: string; message: string; oauthCapable: boolean }>;
	prePlanModel: { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | undefined;
	planModelSync: Promise<void> | undefined;
	promptTurn: PromptTurnState | undefined;
	promptQueue: PromptQueueState;
	// Cancellation carriers for client prompts accepted on the wire whose
	// turn slot does not exist yet (queued behind another prompt or still
	// inside the dispatch window). Marked by cancel(); consumed at slot
	// creation so a stop never leaves a prompt streaming behind the client's back.
	pendingPromptDispatches: Array<PromptDispatchCancellation>;
	liveMessageId: string | undefined;
	liveMessageProgress: { textEmitted: boolean; thoughtEmitted: boolean } | undefined;
	toolArgsById: Map<string, unknown>;
	openToolCallIds: Set<string>;
	/** Live terminal cards of bash calls; absent when the client cannot draw them. */
	displayTerminals: AcpDisplayTerminals | undefined;
	extensionsConfigured: boolean;
	// Capture at registration, independently of prompt turns. Delivery opens
	// after the bootstrap guard or a client prompt proves the session is known.
	lifetimeUnsubscribe: (() => void) | undefined;
	/** The title this client was last sent: `undefined` while it has none from us, `null` once it must be sent again. */
	publishedTitle: string | null | undefined;
	commandMetadataUnsubscribe: (() => void) | undefined;
	lifetimeUpdatesReady: boolean;
	pendingLifetimeNotifications: AcpLifetimeNotification[] | undefined;
	closedError: RequestError | undefined;
	extensionUserMessageTasks: Set<Promise<void>>;
};

type ReplayableMessage = {
	role: string;
	content?: unknown;
	display?: boolean;
	errorMessage?: string;
	toolCallId?: string;
	toolName?: string;
	details?: unknown;
	isError?: boolean;
};

type ReplayableToolItem = {
	type?: unknown;
	id?: unknown;
	name?: unknown;
	arguments?: unknown;
	input?: unknown;
	intent?: unknown;
};

type MCPConfigMap = {
	[name: string]: MCPServerConfig;
};

type MCPSource = {
	provider: string;
	providerName: string;
	path: string;
	level: "project";
};

type MCPSourceMap = {
	[name: string]: MCPSource;
};

type AcpSessionHandle = {
	session: AgentSession;
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
};

type CreateAcpSession = (
	cwd: string,
	options?: { interactivePrompts?: boolean },
) => Promise<AgentSession | AcpSessionHandle>;

function normalizeCreatedAcpSession(created: AgentSession | AcpSessionHandle): {
	session: AgentSession;
	setToolUIContext: AcpSessionHandle["setToolUIContext"] | undefined;
} {
	return "session" in created ? created : { session: created, setToolUIContext: undefined };
}

type AcpSpeechOption = {
	value: string;
	label: string;
	description?: string;
};

type AcpSpeechVoiceOption = {
	value: string;
	label: string;
};

type AcpSpeechTtsModelOption = AcpSpeechOption & {
	voices: AcpSpeechVoiceOption[];
};

function buildAcpSpeechModelsCatalog(): Record<string, unknown> {
	const localSelector = (modelId: string) => `local/${modelId}`;
	const defaultSpeechModel = localSelector(TTS_LOCAL_MODELS[0].key);
	const defaultDictationModel = localSelector(DEFAULT_STT_MODEL_KEY);
	const voices = TTS_LOCAL_VOICE_OPTIONS.map(({ value, label }) => ({ value, label }));
	// Speed settings are numeric, so presets are advertised as numbers clients can write back as-is.
	const speeds = TTS_SPEED_OPTIONS.map(({ value, label }) => ({ value: Number(value), label }));
	return {
		settings: {
			speechToTextModel: "modelRoles.dictation",
			textToSpeechModel: "modelRoles.speech",
			textToSpeechVoice: "tts.localVoice",
			speechVoice: "speech.voice",
			textToSpeechSpeed: "tts.localSpeed",
			speechSpeed: "speech.speed",
		},
		defaults: {
			speechToTextModel: defaultDictationModel,
			textToSpeechModel: defaultSpeechModel,
			voice: DEFAULT_TTS_VOICE,
			speed: DEFAULT_TTS_SPEED,
		},
		speechToText: {
			setting: "modelRoles.dictation",
			defaultValue: defaultDictationModel,
			models: STT_MODELS.map(({ key, label, description }) => ({
				value: localSelector(key),
				label,
				description,
			})),
		},
		textToSpeech: {
			modelSetting: "modelRoles.speech",
			voiceSetting: "tts.localVoice",
			speechVoiceSetting: "speech.voice",
			speedSetting: "tts.localSpeed",
			speechSpeedSetting: "speech.speed",
			defaultModel: defaultSpeechModel,
			defaultVoice: DEFAULT_TTS_VOICE,
			defaultSpeed: DEFAULT_TTS_SPEED,
			speedRange: { min: TTS_SPEED_MIN, max: TTS_SPEED_MAX },
			models: TTS_LOCAL_MODELS.map(({ key, label, description, voices: modelVoices }): AcpSpeechTtsModelOption => ({
				value: localSelector(key),
				label,
				description,
				voices: modelVoices.map(({ id, label: voiceLabel }) => ({ value: id, label: voiceLabel })),
			})),
			voices,
			speeds,
		},
	};
}

/**
 * Bridge an ExtensionUIContext form to ACP `unstable_createElicitation`.
 *
 * `dialogOptions.signal` short-circuits the elicitation if it is already
 * aborted and races the in-flight request against the abort event. The SDK
 * exposes no `cancel_elicitation` surface for form-mode elicitations
 * (`unstable_completeElicitation` is URL-mode only), so the ACP request itself
 * keeps running on the client side until the user dismisses it — but
 * resolving the local promise unblocks the caller (matches the RPC mode
 * pattern in `requestRpcEditor`). The abort listener is removed once the
 * elicitation settles so that callers which reuse the same signal across many
 * elicitations don't accumulate listeners and trip Node's `MaxListeners`
 * warning.
 *
 * `dialogOptions.timeout` mirrors `RpcExtensionUIContext.#createDialogPromise`:
 * when the timer fires before the client responds, `onTimeout` is invoked and
 * the caller's promise resolves to the stub fallback. Late SDK responses that
 * arrive after abort/timeout — both rejections and successful `accept`s —
 * are dropped silently (no `logger.warn`) to keep operator logs clean.
 *
 * A client that rejects the request (JSON-RPC error, unrenderable schema,
 * closed transport) rejects the returned promise with that error as `cause`:
 * `undefined` means the user dismissed the form, and a failed request is not
 * a user decision.
 */
async function elicitFormFromAcpClient(
	connection: AgentSideConnection,
	sessionId: string,
	method: string,
	message: string,
	properties: Record<string, ElicitationPropertySchema>,
	required: string[] | undefined,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): Promise<Record<string, ElicitationContentValue> | ExtensionFormDismissal | undefined> {
	const signal = dialogOptions?.signal;
	if (signal?.aborted) {
		return undefined;
	}
	const { promise, resolve, reject } = Promise.withResolvers<CreateElicitationResponse | undefined>();
	let settled = false;
	let timeoutId: NodeJS.Timeout | undefined;
	const settle = (done: () => void) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeoutId);
		signal?.removeEventListener("abort", onAbort);
		done();
	};
	const finish = (value: CreateElicitationResponse | undefined) => settle(() => resolve(value));
	const onAbort = () => finish(undefined);
	signal?.addEventListener("abort", onAbort, { once: true });
	if (dialogOptions?.timeout !== undefined) {
		timeoutId = setTimeout(() => {
			if (settled) return;
			try {
				dialogOptions.onTimeout?.();
			} catch (error) {
				// A throwing `onTimeout` must not leave the elicitation promise
				// pending — settle it via `finish` below regardless.
				logger.warn("ACP elicitation onTimeout threw", { acpSessionId: sessionId, method, error });
			}
			finish(undefined);
		}, dialogOptions.timeout);
		// A long pending timeout alone shouldn't keep the event loop alive when
		// the rest of the agent has shut down — matches `job-manager.ts` /
		// `executor.ts` timer hygiene. Connection + session lifetimes keep the
		// loop alive on the happy path.
		timeoutId.unref();
	}
	connection
		.unstable_createElicitation({
			mode: "form",
			sessionId,
			message,
			requestedSchema: {
				type: "object",
				properties,
				required,
			},
		})
		.then(finish, error => {
			// Caller may already have moved on via abort/timeout; suppress noise.
			if (settled) return;
			logger.warn("ACP elicitation failed", { acpSessionId: sessionId, method, error });
			const reason = error instanceof Error ? error.message : String(error);
			settle(() => reject(new Error(`ACP client failed the ${method} elicitation: ${reason}`, { cause: error })));
		});
	const response = await promise;
	if (!response) return undefined;
	if (isAcceptedElicitation(response) && response.content) return response.content;
	return response.action === "decline" ? "decline" : "cancel";
}

/**
 * Single-value elicitation for `select`/`confirm`/`input`/`editor` and plan
 * approval. A failed client request reads as no answer: these callers already
 * fail closed on `undefined` (deny, keep plan mode, skip input).
 */
async function elicitFromAcpClient(
	connection: AgentSideConnection,
	sessionId: string,
	method: "select" | "confirm" | "input" | "editor",
	message: string,
	property: ElicitationPropertySchema,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): Promise<ElicitationContentValue | undefined> {
	try {
		const content = await elicitFormFromAcpClient(
			connection,
			sessionId,
			method,
			message,
			{ value: property },
			["value"],
			dialogOptions,
		);
		return typeof content === "object" ? content.value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Property holding each "Other" choice field's free-text answer:
 * `<name>__other` ({@link OTHER_SUFFIX}), with more underscores while another
 * control already uses it.
 */
function otherProperties(form: HtmlForm): Map<ChoiceField, string> {
	const taken = new Set([...form.fields.map(field => field.name), ...form.hidden.map(([name]) => name)]);
	const properties = new Map<ChoiceField, string>();
	for (const field of form.fields) {
		if (field.kind !== "choice" || !field.other || !field.name) continue;
		let property = `${field.name}${OTHER_SUFFIX}`;
		while (taken.has(property)) property += "_";
		taken.add(property);
		properties.set(field, property);
	}
	return properties;
}

/**
 * An elicitation schema with one property per named field: radios and single
 * selects as a string enum, a lone checkbox as a boolean, checkbox groups and
 * multi-selects as an array, number inputs as numbers, other text as strings.
 * Radio and checkbox groups get an extra optional string for their free-text
 * "Other" answer ({@link otherProperties}). Preselected options and prefilled
 * text are the properties' defaults. Each `<booldeck>` card is an optional
 * boolean without a default (left unanswered, a card is skipped).
 */
function formElicitationSchema(form: HtmlForm): {
	properties: Record<string, ElicitationPropertySchema>;
	required: string[];
} {
	const questions = fieldQuestions(form);
	const others = otherProperties(form);
	const properties: Record<string, ElicitationPropertySchema> = {};
	const required: string[] = [];
	for (const field of form.fields) {
		if (!field.name) continue;
		const title = questions.get(field) ?? field.name;
		if (field.required) required.push(field.name);
		if (field.kind === "choice") {
			const options = field.options.filter(option => !option.disabled);
			const entries = options.map(option => ({
				const: option.value,
				title: spansText(option.label) || option.value,
			}));
			const checked = options.filter(option => option.checked).map(option => option.value);
			if (isArrayChoice(field)) {
				properties[field.name] = { type: "array", title, items: { anyOf: entries }, default: checked };
			} else if (field.multi) {
				// A lone checkbox renders as one box: its own label says what checking it means.
				const boxLabel = entries[0]?.title;
				properties[field.name] = {
					type: "boolean",
					title: boxLabel ?? title,
					...(boxLabel !== undefined && title !== field.name && title !== boxLabel ? { description: title } : {}),
					default: checked.length > 0,
				};
			} else {
				properties[field.name] = {
					type: "string",
					title,
					oneOf: entries,
					...(checked[0] !== undefined ? { default: checked[0] } : {}),
				};
			}
			const other = others.get(field);
			if (other !== undefined) {
				properties[other] = {
					type: "string",
					title: `${title} — ${OTHER_LABEL}`,
					description: field.multi ? "Another answer, added to those checked" : "Your own answer instead",
				};
			}
			continue;
		}
		const description = field.placeholder.trim() ? { description: field.placeholder } : {};
		if (field.type === "number" || field.type === "range") {
			const value = textValue(field, field.value);
			properties[field.name] = {
				type: "number",
				title,
				...description,
				...(field.min !== undefined ? { minimum: field.min } : {}),
				...(field.max !== undefined ? { maximum: field.max } : {}),
				...(typeof value === "number" ? { default: value } : {}),
			};
			continue;
		}
		properties[field.name] = {
			type: "string",
			title,
			...description,
			...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
			...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
			...(field.value ? { default: field.value } : {}),
		};
	}
	for (const card of form.cards) {
		if (!card.name) continue;
		const context = cardContext(card);
		properties[card.name] = {
			type: "boolean",
			title: cardQuestion(card),
			...(context ? { description: context } : {}),
		};
	}
	return { properties, required };
}

/** Form data from an accepted elicitation of {@link formElicitationSchema}, keeping only values the form offers. */
function formDataFromElicitation(form: HtmlForm, content: Record<string, ElicitationContentValue>): HtmlFormData {
	const others = otherProperties(form);
	const data: HtmlFormData = {};
	for (const [name, value] of form.hidden) data[name] = value;
	for (const field of form.fields) {
		if (!field.name) continue;
		const value = content[field.name];
		let formValue: HtmlFormValue | undefined;
		if (field.kind === "choice") {
			const picked = new Set(
				field.options.flatMap((option, index) => {
					const chosen = Array.isArray(value)
						? value.includes(option.value)
						: typeof value === "boolean"
							? value
							: value === option.value;
					return chosen ? [index] : [];
				}),
			);
			const other = others.get(field);
			const typed = other === undefined ? undefined : content[other];
			formValue = choiceValue(field, picked, typeof typed === "string" ? typed : undefined);
		} else {
			formValue = textValue(field, value === undefined || Array.isArray(value) ? "" : String(value));
		}
		if (formValue !== undefined) data[field.name] = formValue;
	}
	for (const card of form.cards) {
		const value = card.name ? content[card.name] : undefined;
		if (typeof value === "boolean") data[card.name] = value;
	}
	return data;
}

/** Narrows a `CreateElicitationResponse` to the accepted-with-content branch; the SDK's `action: string` catch-all arm otherwise defeats literal narrowing on `action !== "accept"`. */
function isAcceptedElicitation(
	response: CreateElicitationResponse | undefined,
): response is Extract<CreateElicitationResponse, { action: "accept" }> {
	return response?.action === "accept";
}

/**
 * Build an {@link ExtensionUIContext} that translates skill/extension UI
 * requests into ACP elicitations against `connection` for the session
 * returned by `getSessionId()`. Hosts supply the stable protocol handle,
 * even when an extension changes the underlying durable session.
 *
 * The non-elicitation surface (custom components, theming, terminal
 * input) remains stubbed — ACP clients render those themselves or not
 * at all. Capability gating respects the client's `initialize`
 * advertisement.
 */
export function createAcpExtensionUiContext(
	connection: AgentSideConnection,
	getSessionId: () => string,
	clientCapabilities: ClientCapabilities | undefined,
): ExtensionUIContext {
	const supportsForm = clientCapabilities?.elicitation?.form != null;
	/** An HTML form as one ACP form elicitation: its data, the client's explicit decline or cancel, or `undefined` once aborted. */
	const formFromAcpClient = async (
		html: string,
		dialogOptions: ExtensionUIDialogOptions | undefined,
	): Promise<ExtensionFormDialogResult | ExtensionFormDismissal | undefined> => {
		const form = parseHtmlForm(html);
		const { properties, required } = formElicitationSchema(form);
		let timedOut = false;
		const content = await elicitFormFromAcpClient(
			connection,
			getSessionId(),
			"formDialog",
			// Section titles and captions already title the field properties ({@link formContext}).
			formContext(form).join("\n\n") || "Fill in the form",
			properties,
			required.length > 0 ? required : undefined,
			{
				...dialogOptions,
				onTimeout: () => {
					timedOut = true;
					dialogOptions?.onTimeout?.();
				},
			},
		);
		if (timedOut) return { data: defaultFormData(form), timedOut: true };
		if (typeof content !== "object") return content;
		return { data: formDataFromElicitation(form, content) };
	};
	return {
		supportsEditor: false,
		select: async (title, options, dialogOptions) => {
			if (!supportsForm) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"select",
				title,
				{ type: "string", enum: options.map(getExtensionUISelectOptionLabel) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		confirm: async (title, message, dialogOptions) => {
			if (!supportsForm) return false;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"confirm",
				message.trim().length > 0 ? `${title}\n\n${message}` : title,
				{ type: "boolean" },
				dialogOptions,
			);
			return typeof value === "boolean" ? value : false;
		},
		input: async (title, placeholder, dialogOptions) => {
			// ACP form-mode elicitation has no masked/password field and the ACP spec
			// forbids falling back to form mode for secrets or credentials.
			if (!supportsForm || dialogOptions?.secret) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"input",
				title,
				// ACP's `StringPropertySchema` has no `placeholder` field, so we
				// surface the placeholder text as `description` — the closest
				// semantic field a client can render alongside the input.
				// Empty / whitespace-only placeholders are treated as absent.
				{ type: "string", ...(placeholder?.trim() ? { description: placeholder } : {}) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		askDialog: async (questions, dialogOptions) => {
			if (!supportsForm) return undefined;
			const properties: Record<string, ElicitationPropertySchema> = {};
			for (const [index, question] of questions.entries()) {
				const key = `q${index}`;
				const entries = question.options.map(option => ({
					const: option.label,
					title: option.label,
					...(option.description?.trim() ? { description: option.description.trim() } : {}),
				}));
				const description = question.header?.trim();
				if (entries.length > 0) {
					if (question.multi === true) {
						properties[key] = {
							type: "array",
							title: question.question,
							...(description ? { description } : {}),
							items: { anyOf: entries },
						};
					} else {
						const recommended = question.recommended;
						properties[key] = {
							type: "string",
							title: question.question,
							...(description ? { description } : {}),
							oneOf: entries,
							...(recommended !== undefined && recommended >= 0 && recommended < question.options.length
								? { default: question.options[recommended].label }
								: {}),
						};
					}
				}
				properties[`${key}${OTHER_SUFFIX}`] = { type: "string", title: OTHER_OPTION };
			}

			let timedOut = false;
			const content = await elicitFormFromAcpClient(
				connection,
				getSessionId(),
				"askDialog",
				questions.length === 1 ? questions[0].question : `Answer ${questions.length} questions`,
				properties,
				undefined,
				{
					...dialogOptions,
					onTimeout: () => {
						timedOut = true;
						dialogOptions?.onTimeout?.();
					},
				},
			);
			if (timedOut) return timedOutAskDialogResult(questions);
			if (typeof content !== "object") return undefined;

			return {
				kind: "submit",
				results: questions.map((question, index) => {
					const key = `q${index}`;
					const otherKey = `${key}${OTHER_SUFFIX}`;
					const labels = question.options.map(option => option.label);
					const otherValue = content[otherKey];
					const customInput = typeof otherValue === "string" && otherValue.trim() ? otherValue.trim() : undefined;
					const value = content[key];
					const selectedOptions =
						question.multi === true
							? Array.isArray(value)
								? value.filter(candidate => typeof candidate === "string" && labels.includes(candidate))
								: []
							: customInput === undefined && typeof value === "string" && labels.includes(value)
								? [value]
								: [];
					return {
						id: question.id,
						question: question.question,
						options: labels,
						multi: question.multi ?? false,
						selectedOptions,
						customInput,
					};
				}),
			};
		},
		formDialog: supportsForm
			? async (html, dialogOptions) => {
					const answer = await formFromAcpClient(html, dialogOptions);
					return typeof answer === "string" ? undefined : answer;
				}
			: undefined,
		declinableFormDialog: supportsForm
			? async (html, dialogOptions) => (await formFromAcpClient(html, dialogOptions)) ?? "cancel"
			: undefined,
		notify: (message, type) => {
			logger.debug("ACP extension notification", { message, type });
		},
		onTerminalInput: () => () => {},
		rerenderMessage: () => {},
		refreshTranscript: () => {},
		getLinkClicksAvailable: () => false,
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined as never,
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		editor: async (title, prefill, dialogOptions) => {
			if (!supportsForm) return undefined;
			const value = await elicitFromAcpClient(
				connection,
				getSessionId(),
				"editor",
				title,
				{ type: "string", ...(prefill ? { default: prefill } : {}) },
				dialogOptions,
			);
			return typeof value === "string" ? value : undefined;
		},
		addAutocompleteProvider: () => {},
		get theme() {
			return extensionTheme(currentTheme());
		},
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false, error: "Theme changes are unavailable in ACP mode" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}

export class AcpAgent implements Agent {
	#connection: AgentSideConnection;
	#initialSession: AgentSession | undefined;
	#createSession: CreateAcpSession;
	#sessions = new Map<string, ManagedSessionRecord>();
	/** Tail of the queued operations per lock key ({@link AcpAgent.#serialize}). */
	#operations = new Map<string, Promise<void>>();
	#disposePromise: Promise<void> | undefined;
	#cleanupRegistered = false;
	#clientCapabilities: ClientCapabilities | undefined;
	#cancelCleanupTimeoutMs = ACP_CANCEL_CLEANUP_TIMEOUT_MS;
	#blobs = new BlobStore(getBlobsDir());

	constructor(connection: AgentSideConnection, createSession: CreateAcpSession, initialSession?: AgentSession) {
		this.#connection = connection;
		this.#initialSession = initialSession;
		this.#createSession = createSession;
	}

	setCancelCleanupTimeoutForTesting(timeoutMs: number): void {
		this.#cancelCleanupTimeoutMs = Math.max(1, timeoutMs);
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		this.#registerConnectionCleanup();
		this.#clientCapabilities = params.clientCapabilities;
		const authMethods: AuthMethod[] = [
			{
				id: "agent",
				name: "Use existing local credentials",
				description: "Authenticate via the provider keys/OAuth state already configured under ~/.omp.",
			},
		];
		if (params.clientCapabilities?.auth?.terminal === true) {
			authMethods.push({
				type: "terminal",
				id: "terminal",
				name: "Set up omp in terminal",
				description: "Launch the omp TUI to add provider keys and select models.",
				args: [ACP_TERMINAL_AUTH_FLAG],
			});
		}
		return {
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: {
				name: "omp",
				title: "omp",
				version: VERSION,
			},
			authMethods,
			agentCapabilities: {
				loadSession: true,
				mcpCapabilities: {
					http: true,
					sse: true,
				},
				promptCapabilities: {
					embeddedContext: true,
					image: true,
				},
				sessionCapabilities: {
					list: {},
					fork: {},
					resume: {},
					close: {},
					title: {},
				},
			},
			// Top-level `_meta` (sibling of `agentCapabilities`) is where
			// claude-agent-acp and codex-acp advertise steering; clients such as
			// agent-shell gate `_session/steering` on it.
			_meta: {
				steering: { supported: true },
			},
		};
	}

	async authenticate(params: AuthenticateRequest): Promise<AuthenticateResponse> {
		// ACP spec: `methodId` must be one of the methods advertised by `initialize`.
		// Reject anything else so malformed clients fail fast rather than appearing
		// authenticated and surfacing a downstream model failure later.
		const supportsTerminalAuth = this.#clientCapabilities?.auth?.terminal === true;
		const validMethods = supportsTerminalAuth ? ["agent", "terminal"] : ["agent"];
		if (!validMethods.includes(params.methodId)) {
			throw new Error(`Unknown ACP auth method: ${params.methodId}`);
		}
		return {};
	}

	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#createNewSessionRecord(params.cwd, params.mcpServers);
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: NewSessionResponse = {
			sessionId: record.protocolSessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#loadManagedSession(params.sessionId, params.cwd, params.mcpServers);
		await this.#replaySessionHistory(record);
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: LoadSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		if (params.cwd) {
			this.#assertAbsoluteCwd(params.cwd);
		}
		for (const record of this.#sessions.values()) {
			await record.session.sessionManager.flush();
		}
		// An unprompted session/new stub is not history; load by id still finds it.
		const sessions = (await this.#asThreads(await this.#listStoredSessions(params.cwd ?? undefined))).filter(
			session => !isEmptySession(session),
		);
		const offset = this.#parseCursor(params.cursor ?? undefined);
		const paged = sessions.slice(offset, offset + SESSION_PAGE_SIZE);
		const nextOffset = offset + paged.length;
		return {
			sessions: paged.map(session => this.#toSessionInfo(session)),
			nextCursor: nextOffset < sessions.length ? String(nextOffset) : undefined,
		};
	}

	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#loadManagedSession(params.sessionId, params.cwd, params.mcpServers ?? []);
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: ResumeSessionResponse = {
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		this.#assertAbsoluteCwd(params.cwd);
		const record = await this.#forkManagedSession(params);
		await record.session.modelRegistry.awaitBackgroundRefresh();
		const response: ForkSessionResponse = {
			sessionId: record.protocolSessionId,
			configOptions: this.#buildConfigOptions(record.session),
			modes: this.#buildModeState(record.session),
		};
		this.#scheduleBootstrapUpdates(record.protocolSessionId);
		return response;
	}

	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		const record = this.#sessions.get(params.sessionId);
		if (!record) {
			return {};
		}
		// The client discarded this thread: a never-prompted stub goes with it. Connection
		// teardown keeps it, since clients restore their last open thread id on restart.
		record.session.sessionManager.dropOnCloseIfEmpty();
		await this.#closeManagedSession(params.sessionId, record);
		return {};
	}

	async setSessionTitle(params: SetSessionTitleRequest): Promise<SetSessionTitleResponse> {
		if (typeof params?.sessionId !== "string") {
			throw RequestError.invalidParams(undefined, "Session ID must be a string.");
		}
		if (typeof params.title !== "string") {
			throw RequestError.invalidParams(undefined, "Title must be a string.");
		}
		const title = SessionManager.normalizeSessionTitle(params.title);
		if (!title) throw RequestError.invalidParams(undefined, "Title must not be empty.");
		if (!titleFitsSessionSlot(title, "user", new Date().toISOString())) {
			throw RequestError.invalidParams(undefined, "Title is too long to store in session metadata.");
		}

		const { sessionId } = params;
		const open = this.#sessions.get(sessionId);
		if (open && !open.closedError) return await this.#setOpenSessionTitle(open, title);
		return await this.#withStoredSession(sessionId, undefined, async stored => {
			// Any record still registered owns the session's writer, even one waiting to close.
			const writer =
				this.#sessions.get(sessionId) ??
				Array.from(this.#sessions.values()).find(record => record.session.sessionId === stored.id);
			if (writer) return await this.#setOpenSessionTitle(writer, title);
			const renamed = await SessionManager.renameSessionTitle(stored.path, title, { cwd: stored.cwd });
			if (renamed === null) throw RequestError.internalError(undefined, "Session title could not be safely saved.");
			return { title: renamed };
		});
	}

	async #setOpenSessionTitle(record: ManagedSessionRecord, title: string): Promise<SetSessionTitleResponse> {
		const manager = record.session.sessionManager;
		if (manager.isOwnedElsewhere()) {
			throw RequestError.internalError(undefined, "Another omp process has this session open.");
		}
		// A conversation an extension just started may have no file yet.
		await manager.ensureOnDisk();
		this.#activateLifetimeUpdates(record);
		if (!manager.isSessionConfirmedOnDisk() || !(await manager.setSessionName(title, "user"))) {
			throw RequestError.internalError(undefined, "Session title could not be safely saved.");
		}
		return { title };
	}

	async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		await this.#applyModeChange(record, params.modeId);
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: this.#buildCurrentModeUpdate(record.session),
		});
		await this.#pushConfigOptionUpdate(record);
		return {};
	}

	async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		if (typeof params.value === "boolean") {
			throw new Error(`Unsupported boolean ACP config option: ${params.configId}`);
		}

		switch (params.configId) {
			case MODE_CONFIG_ID:
				await this.#applyModeChange(record, params.value);
				break;
			case MODEL_CONFIG_ID:
				await this.#setModelById(record.session, params.value);
				break;
			case THINKING_CONFIG_ID:
				this.#setThinkingLevelById(record.session, params.value);
				break;
			default:
				throw new Error(`Unknown ACP config option: ${params.configId}`);
		}

		// When mode is changed via the generic config-option API, mirror the
		// `current_mode_update` notification that `setSessionMode` emits so
		// ACP clients tracking session-mode state see a consistent transition.
		if (params.configId === MODE_CONFIG_ID) {
			await this.#connection.sessionUpdate({
				sessionId: record.protocolSessionId,
				update: this.#buildCurrentModeUpdate(record.session),
			});
		}

		// Before lifetime delivery is ready, explicit client requests still
		// receive their config update here. Once ready, the model/thinking
		// event supplies that update without a duplicate push.
		const handledBySubscription =
			(params.configId === THINKING_CONFIG_ID || params.configId === MODEL_CONFIG_ID) && record.lifetimeUpdatesReady;
		if (!handledBySubscription) {
			await this.#pushConfigOptionUpdate(record);
		}
		return { configOptions: this.#buildConfigOptions(record.session) };
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		const record = this.#getSessionRecord(params.sessionId);
		this.#activateLifetimeUpdates(record);
		const activeTurn = record.promptTurn;
		// A `_session/steering` refusal (`promptRequired`) now only ever
		// happens while no client prompt owns the turn (idle, or an
		// autonomous wake with no client forwarder) or during abort: the
		// mid-dispatch window parks instead (see #handleSessionSteering), so
		// a steer resubmitted through `session/prompt` can only arrive as an
		// idle new turn (queued normally) or inside the abort window — where
		// the implicit cancel below matches the user's stop intent. No
		// resubmission bookkeeping is needed here anymore.
		if (activeTurn && !activeTurn.settled && record.session.isStreaming) {
			// New prompt arrived while the previous turn is still in-flight (e.g. the
			// client sent a message immediately after pressing stop, before or without
			// a preceding session/cancel notification). Implicitly cancel the running
			// turn so the new prompt can queue behind the abort cleanup — identical to
			// what cancel() does when called explicitly. #beginCancelCleanup is
			// idempotent, so a concurrent session/cancel notification is harmless.
			// Mirror cancel()'s timeout handling: if abort() hangs past the cleanup
			// timeout, close the managed session instead of leaving it registered
			// with a still-streaming AgentSession. The queued prompt below observes
			// the same cleanup rejection and fails accordingly.
			this.#beginCancelCleanup(record, activeTurn).catch(async (error: unknown) => {
				logger.warn("ACP cancel cleanup timed out; closing session", {
					acpSessionId: record.protocolSessionId,
					error,
				});
				await this.#closeManagedSession(params.sessionId, record);
			});
		}
		// A cancel that lands between this prompt's wire acceptance and its
		// turn slot creation must still stop it (the client believes it stopped
		// the session). The carrier is marked by cancel() and consumed below.
		const cancellation: PromptDispatchCancellation = { cancelled: false };
		record.pendingPromptDispatches.push(cancellation);
		try {
			return await this.#queuePrompt(record, async () => {
				const previousTurn = record.promptTurn;
				if (previousTurn) {
					// Wait for any prompt that's still settling or whose cancel cleanup is
					// still in flight. We deliberately swallow the prompt rejection (the
					// owning caller already received it) but let cleanup rejections
					// propagate — a timed-out cancel must fail this queued prompt instead
					// of letting it run on a session that is about to be closed.
					await previousTurn.promise.catch(() => undefined);
					await previousTurn.cleanup;
				}
				if (record.planModelSync) await record.planModelSync;
				this.#throwIfRecordClosed(record);

				const converted = this.#convertPromptBlocks(params.prompt);
				const pendingPrompt = Promise.withResolvers<PromptResponse>();
				record.promptTurn = {
					abortController: new AbortController(),
					cancelRequested: false,
					settled: false,
					settlementHandler: undefined,
					goalContinuationDriving: false,
					goalDriverSettles: false,
					agentEndSeen: false,
					agentEndCount: 0,
					agentEndWaiters: new Set(),
					latestTerminalOutcome: undefined,
					promptEventHandlers: new Set(),
					errorTextDelivery: undefined,
					cleanup: undefined,
					publishedToolCalls: new Map(),
					usageBaseline: this.#cloneUsageStatistics(record.session.sessionManager.getUsageStatistics()),
					unsubscribe: undefined,
					resolve: pendingPrompt.resolve,
					reject: pendingPrompt.reject,
					promise: pendingPrompt.promise,
				};

				record.promptTurn.unsubscribe = record.session.subscribe(event => {
					this.#trackPromptEvent(record, event);
				});

				// Cancelled before the turn ever started (dispatch window or
				// queued behind a cancelled predecessor): settle the wire
				// response cancelled instead of starting a run the client
				// has already stopped.
				if (cancellation.cancelled) {
					const cleanup = this.#beginCancelCleanup(record, record.promptTurn);
					// Observe the cleanup barrier: an abort that hangs past the timeout
					// closes the managed session instead of surfacing an unhandled rejection
					// (mirrors cancel() and the implicit-cancel guard above).
					cleanup.catch(async (error: unknown) => {
						logger.warn("ACP cancel cleanup timed out; closing session", {
							sessionId: record.protocolSessionId,
							error,
						});
						await this.#closeManagedSession(record.protocolSessionId, record);
					});
					return await pendingPrompt.promise;
				}

				// A prompt waits out autonomous turns (they stream without an owning promptTurn,
				// so the implicit-cancel guard above cannot fire), but another client's prompt in
				// flight on the session still lands on AgentSession's busy guard. Type that
				// failure for the wire instead of letting transport.ts wrap it as a generic
				// -32603 internal error.
				const owningTurn = record.promptTurn;
				this.#runPromptOrCommand(record, converted.text, converted.images).catch((error: unknown) => {
					if (!this.#ownsSettlement(record, owningTurn)) {
						logger.debug("ACP prompt run rejected after cancel/supersede", { error });
						return;
					}
					this.#finishPrompt(
						record,
						undefined,
						error instanceof AgentBusyError
							? RequestError.sessionBusy(error.message, {
									reason: "session_busy",
									hint: "steer|followUp|wait",
								})
							: error,
					);
				});

				return await pendingPrompt.promise;
			});
		} finally {
			const index = record.pendingPromptDispatches.indexOf(cancellation);
			if (index >= 0) {
				record.pendingPromptDispatches.splice(index, 1);
			}
		}
	}

	async #queuePrompt(record: ManagedSessionRecord, run: () => Promise<PromptResponse>): Promise<PromptResponse> {
		const nextQueue = Promise.withResolvers<void>();
		const releaseQueue = nextQueue.resolve;
		const previousQueue = record.promptQueue;
		record.promptQueue = {
			promise: nextQueue.promise,
			release: releaseQueue,
		};
		await previousQueue.promise;
		try {
			this.#throwIfRecordClosed(record);
			return await run();
		} finally {
			releaseQueue();
			if (record.promptQueue.release === releaseQueue) {
				record.promptQueue.release = undefined;
			}
		}
	}

	#throwIfRecordClosed(record: ManagedSessionRecord): void {
		if (record.closedError) {
			throw record.closedError;
		}
	}

	#trackPromptEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		const turn = record.promptTurn;
		if (!turn) return;
		if (event.type === "agent_end") {
			turn.latestTerminalOutcome = this.#resolvePromptOutcome(event, turn.cancelRequested);
			turn.agentEndSeen = true;
			turn.agentEndCount++;
			// Latch settlement ownership synchronously, before the async handler or the
			// dispatch path can observe a changed continuation predicate.
			if (turn.settlementHandler === undefined) {
				turn.goalDriverSettles = turn.goalContinuationDriving || record.goalController.continuationWanted;
			}
			for (const resolve of turn.agentEndWaiters) resolve();
			turn.agentEndWaiters.clear();
		}
		// Only one terminal handler settles the prompt; it drains the others without waiting on itself.
		const owner = event.type === "agent_end" && turn.settlementHandler === undefined;
		const handling = this.#handlePromptEvent(record, turn, event, owner).catch((error: unknown) => {
			logger.warn("ACP prompt event handler failed", { error });
		});
		if (owner) turn.settlementHandler = handling;
		turn.promptEventHandlers.add(handling);
		void handling.finally(() => turn.promptEventHandlers.delete(handling));
	}

	/** Whether a turn can still send a subsequent ACP update. */
	#canDeliver(record: ManagedSessionRecord, turn: PromptTurnState): boolean {
		return record.promptTurn === turn && !turn.settled;
	}

	/** Whether this active turn can settle normally rather than through cancellation. */
	#ownsSettlement(record: ManagedSessionRecord, turn: PromptTurnState | undefined): turn is PromptTurnState {
		return turn !== undefined && record.promptTurn === turn && !turn.cancelRequested && !turn.settled;
	}

	async #waitForPromptEventHandlers(turn: PromptTurnState, exclude?: Promise<void>): Promise<void> {
		for (;;) {
			const pending: Promise<void>[] = [];
			for (const handler of turn.promptEventHandlers) if (handler !== exclude) pending.push(handler);
			if (pending.length === 0) return;
			await Promise.allSettled(pending);
		}
	}

	#trackExtensionUserMessage(record: ManagedSessionRecord, task: Promise<void>): void {
		const tracked = task.catch((error: unknown) => {
			logger.warn("ACP extension sendUserMessage failed", { error });
		});
		record.extensionUserMessageTasks.add(tracked);
		void tracked.finally(() => {
			record.extensionUserMessageTasks.delete(tracked);
		});
	}

	async #waitForExtensionUserMessages(
		record: ManagedSessionRecord,
		baseline: ReadonlySet<Promise<void>>,
	): Promise<void> {
		while (true) {
			const pending = Array.from(record.extensionUserMessageTasks).filter(task => !baseline.has(task));
			if (pending.length === 0) {
				return;
			}
			await Promise.allSettled(pending);
		}
	}

	async #runPromptOrCommand(record: ManagedSessionRecord, text: string, images: AgentImageContent[]): Promise<void> {
		const promptTurn = record.promptTurn;
		const skillResult = await this.#tryRunSkillCommand(record, text, images);
		if (!this.#ownsSettlement(record, promptTurn)) return;
		if (skillResult) {
			if (promptTurn.goalDriverSettles) {
				await this.#driveGoalContinuations(record, promptTurn);
			} else {
				await this.#settleHostDrivenGoalTurn(record, promptTurn);
			}
			return;
		}

		let goalCommandStartsContinuation = false;
		const builtinResult = await executeAcpBuiltinSlashCommand(text, {
			session: record.session,
			sessionManager: record.session.sessionManager,
			settings: record.session.settings,
			cwd: record.session.sessionManager.getCwd(),
			signal: promptTurn.abortController.signal,
			output: output => this.#emitCommandOutput(record, promptTurn, output),
			refreshCommands: () => this.#trackCommandDelivery(promptTurn, () => this.#emitAvailableCommandsUpdate(record)),
			runGoalCommand: async args => {
				const result = await record.goalController.runCommand(args);
				const { sub } = parseGoalSubcommand(args);
				goalCommandStartsContinuation =
					!("prompt" in result) &&
					record.goalController.continuationWanted &&
					(sub === "resume" || sub === "budget");
				return result;
			},
			startGuidedGoal: initial => record.goalController.startGuided(initial),
			wrapSessionChange: (change, options) => this.#withGoalSessionChange(record, change, options),
			reloadPlugins: restartExtensions =>
				record.session.reloadSources(restartExtensions && record.extensionsConfigured, {
					refreshCommands: () =>
						this.#trackCommandDelivery(promptTurn, () => this.#emitAvailableCommandsUpdate(record)),
				}),
			// `/mcp reauth` writes config-file credentials: reconnect the live
			// manager's entry (with its client-supplied auth surface cleared, a
			// pending automatic attempt superseded, and a name-collision with a
			// config file entry left alone) via the shared engine helper.
			reconnectMcpServer: async (name, selected) => {
				const state = await reconnectMcpManagerServer(record.mcpManager, name, selected);
				// The tools-changed callback that fired during the reconnect only
				// *enqueued* the session refresh onto `record.mcpRefreshChain` —
				// resolving here without awaiting it would let the reauth prompt
				// report success (and the client's next prompt start) while the
				// recovered tools are still unbound, and a refresh failure would
				// surface only in the log behind the success message. The chain's
				// own catch logs such a failure; here it just orders completion.
				if (state) await record.mcpRefreshChain;
				return state;
			},
			// ACP-declared servers (`session/new` `mcpServers`) live in this
			// manager, in no writable config file; `/mcp` lookups must consult it.
			mcpManager: record.mcpManager,
			// `/plan` switches the same session mode the client's mode selector does.
			setPlanMode: async enabled => {
				await this.setSessionMode({
					sessionId: record.protocolSessionId,
					modeId: enabled ? ACP_PLAN_MODE_ID : ACP_DEFAULT_MODE_ID,
				});
			},
			keepTurnOpenUntilIdle: async () => {
				await record.session.waitForIdle();
				// `AgentSession.#emit()` does not await listeners, so the retried
				// turn's `agent_end` handler — which emits the trailing chunks and
				// end-of-turn updates — can still be in flight once the session is
				// idle. Drain the tracked handlers too, or the prompt response can
				// overtake its own updates. Same pairing as the `!agentInvoked`
				// path below.
				await this.#waitForPromptEventHandlers(promptTurn);
			},
			notifyConfigChanged: async options => {
				// Once lifetime delivery is ready, model/thinking events already
				// push the config update. Keep the pre-bootstrap explicit path.
				if (options?.handledBySessionEvent && record.lifetimeUpdatesReady) {
					await this.#waitForPromptEventHandlers(promptTurn);
					return;
				}
				await this.#trackCommandDelivery(promptTurn, () => this.#pushConfigOptionUpdate(record));
			},
		});
		if (!this.#ownsSettlement(record, promptTurn)) return;
		if (builtinResult !== false) {
			if ("prompt" in builtinResult) {
				const residualBaseline = new Set(record.extensionUserMessageTasks);
				const residualAgentInvoked = await record.session.prompt(builtinResult.prompt, { images });
				// A residual prompt can itself resolve locally (extension command,
				// custom-TS command, file prompt template). No agent turn means no
				// `agent_end`, so the prompt turn must be settled here — same pairing
				// as the plain-prompt `!agentInvoked` path below — or the ACP
				// `session/prompt` request never resolves (#9206).
				if (!residualAgentInvoked) {
					await this.#waitForExtensionUserMessages(record, residualBaseline);
					await this.#waitForPromptEventHandlers(promptTurn);
					if (!this.#ownsSettlement(record, promptTurn)) return;
					if (promptTurn.goalDriverSettles) {
						await this.#driveGoalContinuations(record, promptTurn);
					} else {
						this.#finishPrompt(record, { stopReason: "end_turn" });
					}
				} else {
					await this.#settleHostDrivenGoalTurn(record, promptTurn);
				}
				return;
			}
			if (
				promptTurn.goalDriverSettles ||
				(goalCommandStartsContinuation && record.goalController.continuationWanted)
			) {
				await this.#driveGoalContinuations(record, promptTurn);
				return;
			}
			this.#finishPrompt(record, {
				stopReason: "end_turn",
				usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
			});
			return;
		}

		const extensionPromptBaseline = new Set(record.extensionUserMessageTasks);
		const agentInvoked = await record.session.prompt(text, { images });
		// Extension and custom-TS commands are handled locally inside session.prompt().
		// An ACP extension command can still call pi.sendUserMessage(), which starts
		// an async nested prompt through the extension runtime. Keep the ACP turn
		// subscribed until those scheduled prompts and their event handlers drain;
		// only then is `false` proof that the slash command was purely local.
		if (!agentInvoked) {
			await this.#waitForExtensionUserMessages(record, extensionPromptBaseline);
			await this.#waitForPromptEventHandlers(promptTurn);
			if (!this.#ownsSettlement(record, promptTurn)) return;
			if (promptTurn.goalDriverSettles) {
				await this.#driveGoalContinuations(record, promptTurn);
			} else {
				this.#finishPrompt(record, { stopReason: "end_turn" });
			}
		} else if (record.session.getGoalModeState()) {
			await this.#settleHostDrivenGoalTurn(record, promptTurn);
		}
	}

	/**
	 * Wait for the dispatched turn's `agent_end`, then hand settlement to the goal
	 * driver when its `agent_end` latched driver ownership. Otherwise the normal
	 * `agent_end` handler settles once its async deliveries finish.
	 */
	async #settleHostDrivenGoalTurn(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		if (!this.#ownsSettlement(record, promptTurn)) return;
		while (this.#ownsSettlement(record, promptTurn) && !promptTurn.agentEndSeen) {
			const waiter = Promise.withResolvers<void>();
			promptTurn.agentEndWaiters.add(waiter.resolve);
			await waiter.promise;
		}
		if (!this.#ownsSettlement(record, promptTurn) || !promptTurn.goalDriverSettles) return;
		await this.#driveGoalContinuations(record, promptTurn);
	}

	/**
	 * Run goal continuation turns under the still-open client prompt turn, then
	 * settle it once no further continuation is wanted. Every continuation turn's
	 * events stream through this prompt turn's subscription and its `agent_end`
	 * handlers skip settlement while the driver owns the prompt.
	 */
	async #driveGoalContinuations(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		if (promptTurn.goalContinuationDriving || !this.#ownsSettlement(record, promptTurn)) return;
		promptTurn.goalContinuationDriving = true;
		promptTurn.goalDriverSettles = true;
		try {
			while (this.#ownsSettlement(record, promptTurn)) {
				while (this.#ownsSettlement(record, promptTurn) && record.goalController.continuationWanted) {
					const continued = await record.goalController.runHostContinuation();
					if (!continued) break;
				}
				if (!this.#ownsSettlement(record, promptTurn)) return;
				const agentEndsBeforeDrain = promptTurn.agentEndCount;
				await this.#waitForAcpPromptIdle(record, promptTurn);
				if (!this.#ownsSettlement(record, promptTurn)) return;
				await this.#waitForPromptEventHandlers(promptTurn);
				if (!this.#ownsSettlement(record, promptTurn)) return;
				// A ready async-job delivery drained above can run its own agent turn and
				// re-arm continuation after the loop above exited.
				if (promptTurn.agentEndCount > agentEndsBeforeDrain && record.goalController.continuationWanted) {
					continue;
				}
				break;
			}
			if (!this.#ownsSettlement(record, promptTurn)) return;
			record.liveMessageId = undefined;
			record.liveMessageProgress = undefined;
			const outcome = promptTurn.latestTerminalOutcome ?? "end_turn";
			if (outcome instanceof RequestError) {
				this.#finishPrompt(record, undefined, outcome);
				return;
			}
			this.#finishPrompt(record, {
				stopReason: outcome,
				usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
			});
		} finally {
			promptTurn.goalContinuationDriving = false;
			promptTurn.goalDriverSettles = false;
		}
	}

	async #tryRunSkillCommand(
		record: ManagedSessionRecord,
		text: string,
		images: AgentImageContent[],
	): Promise<boolean> {
		if (!record.session.skillsSettings?.enableSkillCommands) {
			return false;
		}
		const parsed = parseSkillInvocation(text, [text]);
		if (!parsed) {
			return false;
		}
		const skill = record.session.skills.find(candidate => candidate.name === parsed.name);
		if (!skill) {
			return false;
		}
		const built = await record.session.buildUserSkillPrompt(skill, parsed);
		await record.session.promptCustomMessage(createSkillPromptMessage(built, images), { streamingBehavior: "steer" });
		return true;
	}

	async cancel(params: { sessionId: string }): Promise<void> {
		const record = this.#getSessionRecord(params.sessionId);
		record.goalController.stopForHostAbort();
		// Stop means stop everything accepted on this session: prompts still
		// inside the dispatch window or queued behind the running turn must not
		// stream after the client believes it stopped the session.
		for (const cancellation of record.pendingPromptDispatches) {
			cancellation.cancelled = true;
		}
		const promptTurn = record.promptTurn;
		// A turn whose cancel cleanup is still unwinding counts as in
		// flight: a repeated cancel notification must reuse that barrier
		// (#beginCancelCleanup is idempotent) instead of falling through to
		// the autonomous-run branch below — a second, uncoalesced
		// AgentSession.abort() there can reset or interrupt a replacement
		// prompt that started after the first cleanup.
		if (promptTurn && (!promptTurn.settled || promptTurn.cleanup)) {
			const cleanup = this.#beginCancelCleanup(record, promptTurn);
			try {
				await cleanup;
			} catch (error: unknown) {
				logger.warn("ACP cancel cleanup timed out; closing session", {
					sessionId: record.protocolSessionId,
					error,
				});
				await this.#closeManagedSession(record.protocolSessionId, record);
			}
			return;
		}
		if (!record.session.isStreaming) {
			return;
		}
		// Autonomous run (steer-triggered follow-up, IRC wake, scheduler turn):
		// no client promptTurn owns it, so #beginCancelCleanup has nothing to
		// settle — but the client's stop is still an explicit interrupt. Abort
		// the run with the same bound as cancel cleanup instead of silently
		// dropping it.
		const timeoutGate = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => timeoutGate.reject(new Error("ACP cancel cleanup timed out")),
			this.#cancelCleanupTimeoutMs,
		);
		try {
			await Promise.race([record.session.abort({ reason: USER_INTERRUPT_LABEL }), timeoutGate.promise]);
		} catch (error: unknown) {
			logger.warn("ACP cancel cleanup timed out; closing session", {
				acpSessionId: record.protocolSessionId,
				error,
			});
			await this.#closeManagedSession(record.protocolSessionId, record);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Mark the turn canceled, stop event delivery and begin bounded abort cleanup.
	 * The reason labels the aborted turn. Client cancels keep the user-interrupt label.
	 */
	#beginCancelCleanup(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		reason: string = USER_INTERRUPT_LABEL,
	): Promise<void> {
		if (promptTurn.cleanup) {
			return promptTurn.cleanup;
		}
		// The abort may have finished while an accepted client update is still draining.
		// A second cancel or close must not start another abort in that window; it resolves
		// before the turn settles, so a close may dispose the session while those updates
		// finish, bounded by the `#finishCancelledAfterHandlers` deadline.
		if (promptTurn.cancelRequested) return Promise.resolve();
		promptTurn.cancelRequested = true;
		record.goalController.stopForHostAbort();
		promptTurn.abortController.abort();
		promptTurn.unsubscribe?.();
		const openToolCallIds = [...record.openToolCallIds];
		record.openToolCallIds.clear();
		record.toolArgsById.clear();
		const notifyOpenTools = Promise.allSettled(
			openToolCallIds.map(toolCallId =>
				this.#connection.sessionUpdate({
					sessionId: record.protocolSessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId,
						status: "failed",
					},
				}),
			),
		).then(results => {
			for (const result of results) {
				if (result.status === "rejected") {
					logger.warn("ACP cancel tool_call_update failed", { error: result.reason });
				}
			}
		});
		record.displayTerminals?.closeAll();
		const cleanup = this.#runCancelCleanup(record, promptTurn, reason, notifyOpenTools);
		promptTurn.cleanup = cleanup;
		void this.#finishCancelledAfterHandlers(record, promptTurn);
		return cleanup;
	}

	/** Wait only for updates already accepted before unsubscribe, with the cancel cleanup bound. */
	async #finishCancelledAfterHandlers(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		const acceptedHandlers = [...promptTurn.promptEventHandlers];
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(deadline.resolve, this.#cancelCleanupTimeoutMs);
		try {
			// Past the deadline, `#finishPrompt` settles the turn and `#canDeliver` stops its stale handlers.
			await Promise.race([Promise.allSettled(acceptedHandlers), deadline.promise]);
		} finally {
			clearTimeout(timer);
		}
		if (record.promptTurn !== promptTurn || promptTurn.settled) return;
		this.#finishPrompt(record, {
			stopReason: "cancelled",
			usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
		});
	}

	async #runCancelCleanup(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		reason: string,
		notifyOpenTools: Promise<unknown>,
	): Promise<void> {
		const { promise: timeout, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => reject(RequestError.sessionNotFound(record.protocolSessionId)),
			this.#cancelCleanupTimeoutMs,
		);
		try {
			await Promise.all([
				Promise.race([record.session.abort({ reason }), timeout]),
				Promise.race([notifyOpenTools, timeout]).catch(() => {}),
			]);
		} finally {
			clearTimeout(timer);
			// Order matters: clear `cleanup` before evicting the slot so the slot-eviction
			// branch matches what `#finishPrompt` saw if it ran first.
			promptTurn.cleanup = undefined;
			if (promptTurn.settled && record.promptTurn === promptTurn) {
				record.promptTurn = undefined;
			}
		}
	}

	async extMethod(method: string, params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
		switch (method) {
			case SPEECH_MODELS_LIST_METHOD:
				return buildAcpSpeechModelsCatalog();
			case "_omp/sessions/listAll": {
				const limit = typeof params.limit === "number" ? Math.max(1, Math.min(5000, params.limit as number)) : 1000;
				const sessions = await this.#asThreads(await SessionManager.listAll());
				const sorted = sessions.sort((l, r) => r.modified.getTime() - l.modified.getTime()).slice(0, limit);
				return {
					sessions: sorted.map(s => this.#toSessionInfo(s)),
					total: sessions.length,
				};
			}
			case "_omp/projects/list": {
				const sessions = await this.#asThreads(await SessionManager.listAll());
				const buckets = new Map<
					string,
					{ cwd: string; sessionCount: number; lastActivityAt: number; lastTitle: string }
				>();
				for (const s of sessions) {
					if (!s.cwd) continue;
					const ts = s.modified.getTime();
					const existing = buckets.get(s.cwd);
					if (existing) {
						existing.sessionCount += 1;
						if (ts > existing.lastActivityAt) {
							existing.lastActivityAt = ts;
							existing.lastTitle = s.title ?? "";
						}
					} else {
						buckets.set(s.cwd, {
							cwd: s.cwd,
							sessionCount: 1,
							lastActivityAt: ts,
							lastTitle: s.title ?? "",
						});
					}
				}
				const projects = Array.from(buckets.values()).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
				return { projects, totalSessions: sessions.length };
			}
			case "_omp/chats/byCwd": {
				const cwd = typeof params.cwd === "string" ? (params.cwd as string) : undefined;
				if (!cwd) throw new Error("cwd required");
				const limit = typeof params.limit === "number" ? Math.max(1, Math.min(500, params.limit as number)) : 100;
				const sessions = await this.#asThreads(await SessionManager.list(cwd));
				const sorted = sessions.sort((l, r) => r.modified.getTime() - l.modified.getTime()).slice(0, limit);
				return { sessions: sorted.map(s => this.#toSessionInfo(s)) };
			}
			case "_omp/usage": {
				const [firstRecord] = this.#sessions.values();
				const target = firstRecord?.session ?? this.#initialSession;
				if (!target) {
					return { reports: [] };
				}
				const reports = await requestUsageReports(target);
				return { reports: reports ?? [] };
			}
			case "_omp/extensions": {
				const cwd = typeof params.cwd === "string" ? (params.cwd as string) : undefined;
				const sm = cwd ? await Settings.loadReadOnly({ cwd }) : await Settings.init();
				const disabledIds = cfgDisabledExtensions.get(sm);
				const extensions = await loadAllExtensions(cwd, disabledIds, {
					explicit: [],
					mode: "merge",
					configured: cfgExtensions.get(sm),
					configuredLevel: sm.extensionsSourceLevel(),
				});
				return { extensions: extensions as unknown as Array<{ [key: string]: unknown }> };
			}
			case "_omp/extensions/toggle": {
				const providerId = params.providerId;
				if (typeof providerId !== "string") throw new Error("providerId required");
				if (params.enabled === false) {
					disableProvider(providerId);
					return { enabled: false };
				}
				enableProvider(providerId);
				return { enabled: true };
			}
			case SESSION_STEERING_METHOD:
				return await this.#handleSessionSteering(params);
			default:
				throw new Error(`Unknown ACP ext method: ${method}`);
		}
	}

	/**
	 * `_session/steering` — the steering extension method implemented by
	 * claude-agent-acp and codex-acp (spec proposal: ACP `session/inject`,
	 * agentclientprotocol/agent-client-protocol#1261). Admission goes through
	 * `AgentSession.joinActiveTurn()`, which atomically classifies the target
	 * run and enqueues onto its native steering/follow-up queue:
	 *
	 * - a live run (streaming, or a `session/prompt` turn reserved but still
	 *   dispatching) owns delivery — its agent loop polls the queue at
	 *   tool-batch and model-call boundaries — and the outcome is
	 *   `injected`;
	 * - a run that settles while the steer is being admitted (image
	 *   preprocessing awaits real time) classifies as not-admitted, the
	 *   message never reaches the queue, and no autonomous continuation can
	 *   claim it — the outcome is `promptRequired`;
	 * - an idle session is never started or consumed here: the response is
	 *   always `promptRequired`, so the host submits the content through
	 *   `session/prompt` and keeps owning the turn.
	 *
	 * omp deliberately never returns `startedNewTurn` (claude-agent-acp's
	 * behavior without the `idleBehavior` opt-in) because a detached turn has
	 * no `session/prompt` response to carry a failed start, so a rejection
	 * would be invisible to the client (claude-agent-acp#903). `queue` is
	 * `followUp` when the request opts into the omp-specific
	 * `_meta.steering.queue: "followUp"` routing.
	 */
	async #handleSessionSteering(params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
		// A malformed request can carry null/non-object params (the transport hands
		// extension requests through unvalidated): reading `sessionId` below would
		// throw a TypeError surfaced as -32603. Map to the method's invalid-params
		// contract instead.
		if (typeof params !== "object" || params === null) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "params must be an object");
		}
		const sessionId = params.sessionId;
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "sessionId required");
		}
		let record: ManagedSessionRecord;
		try {
			record = this.#getSessionRecord(sessionId);
		} catch {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, `unknown session: ${sessionId}`);
		}
		this.#throwIfRecordClosed(record);

		const promptBlocks = toSteeringPromptBlocks(params.prompt);
		const converted = this.#convertPromptBlocks(promptBlocks);
		if (converted.text.length === 0 && converted.images.length === 0) {
			throw RequestError.invalidParams({ method: SESSION_STEERING_METHOD }, "prompt is empty");
		}
		const queue = steeringQueueFromMeta(params._meta);

		try {
			const admitted = await record.session.joinActiveTurn(converted.text, converted.images, { queue });
			if (!admitted) {
				// Not admitted only when no client prompt owns the turn:
				// idle (nothing to inject into — the host resubmits
				// through `session/prompt` as a fresh turn), an autonomous
				// IRC wake streaming with no client forwarder (a steered
				// answer would be invisible — the host keeps its content),
				// or the abort window (a resubmitted prompt there matches
				// the user's stop intent). A steer that lands mid-dispatch
				// parks inside `joinActiveTurn` until the owning prompt
				// goes live and admits it, so it is never refused back.
				return { outcome: "promptRequired", queue };
			}
		} catch (error: unknown) {
			return {
				outcome: "failed",
				reason: error instanceof Error ? error.message : String(error),
			};
		}
		return { outcome: "injected", queue };
	}

	async extNotification(_method: string, _params: { [key: string]: unknown }): Promise<void> {}

	get signal(): AbortSignal {
		return this.#connection.signal;
	}

	get closed(): Promise<void> {
		return this.#connection.closed;
	}

	#registerConnectionCleanup(): void {
		if (this.#cleanupRegistered) {
			return;
		}
		this.#cleanupRegistered = true;
		this.#connection.signal.addEventListener(
			"abort",
			() => {
				void this.dispose();
			},
			{ once: true },
		);
	}

	async #createNewSessionRecord(cwd: string, mcpServers: McpServer[]): Promise<ManagedSessionRecord> {
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#createSession(path.resolve(cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
			}),
		);
		try {
			await session.sessionManager.ensureOnDisk();
		} catch (error) {
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, mcpServers, setToolUIContext);
	}

	async #loadManagedSession(sessionId: string, cwd: string, mcpServers: McpServer[]): Promise<ManagedSessionRecord> {
		const existing = this.#sessions.get(sessionId);
		if (existing && !existing.closedError) {
			this.#assertMatchingCwd(existing.session, cwd);
			await this.#configureMcpServers(existing, mcpServers);
			return existing;
		}

		return await this.#withStoredSession(sessionId, cwd, async stored => {
			const loaded = this.#sessions.get(sessionId);
			if (loaded && !loaded.closedError) {
				this.#assertMatchingCwd(loaded.session, cwd);
				await this.#configureMcpServers(loaded, mcpServers);
				return loaded;
			}
			return await this.#openStoredSession(stored.path, cwd, mcpServers, sessionId);
		});
	}

	/**
	 * Run an open or offline rename of the session `sessionId` opens. The thread's lock settles which session that
	 * is; the session's own lock keeps it to one writer, since another ID can open the same session.
	 */
	async #withStoredSession<T>(
		sessionId: string,
		cwd: string | undefined,
		operation: (stored: StoredSessionInfo) => Promise<T>,
	): Promise<T> {
		return await this.#serialize(`thread:${sessionId}`, async () => {
			const stored = await this.#findStoredSession(sessionId, cwd);
			return await this.#serialize(`session:${stored.id}`, () => operation(stored));
		});
	}

	/** Run `operation` after every earlier one with the same `key`. Take a thread's lock before a session's. */
	async #serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.#operations.get(key);
		const done = Promise.withResolvers<void>();
		this.#operations.set(key, done.promise);
		try {
			if (previous) await previous;
			return await operation();
		} finally {
			done.resolve();
			if (this.#operations.get(key) === done.promise) this.#operations.delete(key);
		}
	}

	/**
	 * The current session of each thread among `sessions`, keyed by the ID clients know the thread by: the one
	 * started last, passing over a new session nothing was said in yet. File times do not count: renaming an
	 * earlier session of the thread must not bring it back.
	 */
	async #currentSessions(sessions: StoredSessionInfo[]): Promise<Map<string, StoredSessionInfo>> {
		const byId = new Map(sessions.map(session => [session.id, session]));
		const recorded = new Map<string, string>();
		for (const [thread, id] of Object.entries(await readAcpSessionHandles())) {
			const first = byId.get(thread);
			const target = byId.get(id);
			// A target older than its thread was not started in it.
			if (!first || !target || startedAfter(target, first)) recorded.set(id, thread);
		}
		const current = new Map<string, StoredSessionInfo>();
		for (const session of sessions) {
			const thread = session.threadId ?? recorded.get(session.id) ?? session.id;
			const best = current.get(thread);
			const newer =
				!best ||
				(isEmptySession(best) === isEmptySession(session) ? startedAfter(session, best) : isEmptySession(best));
			if (newer) current.set(thread, session);
		}
		return current;
	}

	/** `sessions` as clients see them: one per thread, under the thread's ID, in the given order. */
	async #asThreads(sessions: StoredSessionInfo[]): Promise<StoredSessionInfo[]> {
		const threads = new Map<StoredSessionInfo, string>();
		for (const [id, session] of await this.#currentSessions(sessions)) threads.set(session, id);
		return sessions.flatMap(session => {
			const id = threads.get(session);
			return id === undefined ? [] : [{ ...session, id }];
		});
	}

	/** The stored session a client's ID opens. An ID that names no thread names one session within a thread. */
	async #findStoredSession(sessionId: string, cwd?: string): Promise<StoredSessionInfo> {
		if (cwd !== undefined) {
			const scoped = (await this.#currentSessions(await this.#listStoredSessions(cwd))).get(sessionId);
			if (scoped) return scoped;
		}
		// The cwd-derived directory only covers sessions stored under the current
		// naming scheme. Sessions written under a legacy/hashed project directory
		// (the 17.2.5+ scheme reverted in #7656) live elsewhere, so fall back to a
		// global by-id scan: the session id is globally unique, and
		// #openStoredSession reopens the file with the request cwd. See #7779.
		const sessions = await this.#listStoredSessions();
		const stored =
			(await this.#currentSessions(sessions)).get(sessionId) ?? sessions.find(session => session.id === sessionId);
		if (!stored) throw RequestError.sessionNotFound(sessionId);
		return stored;
	}

	async #forkManagedSession(params: ForkSessionRequest): Promise<ManagedSessionRecord> {
		const sourcePath = await this.#resolveForkSourceSessionPath(params.sessionId);
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#createSession(path.resolve(params.cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
			}),
		);
		try {
			const success = await session.switchSession(sourcePath);
			if (!success) {
				throw new Error(`ACP session fork was cancelled: ${params.sessionId}`);
			}
			const forked = await session.fork();
			if (!forked) {
				throw new Error(`ACP session fork failed: ${params.sessionId}`);
			}
			await this.#leaveJournaledPlanMode(session);
		} catch (error) {
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, params.mcpServers ?? [], setToolUIContext);
	}

	async #openStoredSession(
		sessionPath: string,
		cwd: string,
		mcpServers: McpServer[],
		protocolSessionId: string,
	): Promise<ManagedSessionRecord> {
		const { session, setToolUIContext } = normalizeCreatedAcpSession(
			await this.#createSession(path.resolve(cwd), {
				interactivePrompts: this.#clientCapabilities?.elicitation?.form != null,
			}),
		);
		try {
			// Opening can already move the conversation to a new file, when another process writes this one.
			session.sessionManager.joinThread(protocolSessionId);
			const success = await session.switchSession(sessionPath);
			if (!success) {
				throw new Error(`ACP session load was cancelled: ${protocolSessionId}`);
			}
			await this.#leaveJournaledPlanMode(session);
		} catch (error) {
			await this.#disposeStandaloneSession(session);
			throw error;
		}
		return await this.#registerPreparedSession(session, mcpServers, setToolUIContext, protocolSessionId);
	}

	async #registerPreparedSession(
		session: AgentSession,
		mcpServers: McpServer[],
		setToolUIContext: ((uiContext: ExtensionUIContext, hasUI: boolean) => void) | undefined,
		protocolSessionId = session.sessionId,
	): Promise<ManagedSessionRecord> {
		const record = this.#createManagedSessionRecord(session, setToolUIContext, protocolSessionId);
		// Registered before extensions start: a `session_start` handler can already replace the durable session.
		session.sessionManager.joinThread(protocolSessionId);
		const unsubscribeSessionChange = session.registerSessionChangeCallback(() => this.#publishTitle(record));
		const unsubscribeTitle = session.sessionManager.onSessionNameChanged(() => this.#publishTitle(record));
		record.displayTerminals = AcpDisplayTerminals.create(this.#clientCapabilities, update => {
			this.#connection.sessionUpdate({ sessionId: record.protocolSessionId, update }).catch((error: unknown) => {
				logger.warn("ACP terminal output update failed", { toolCallId: update.toolCallId, error });
			});
		});
		session.setClientBridge({
			...createAcpClientBridge(this.#connection, record.protocolSessionId, this.#clientCapabilities, () =>
				record.session.sessionManager.getCwd(),
			),
			openToolOutput: toolCallId => record.displayTerminals?.openOutput(toolCallId),
			isToolCallPublished(toolCallId, toolName, customWireName, emittedName) {
				const entry = record.promptTurn?.publishedToolCalls.get(toolCallId);
				return entry && (entry.name === toolName || entry.name === customWireName || entry.name === emittedName)
					? entry.delivered.then(
							() => true,
							() => false,
						)
					: false;
			},
			get deferAgentInitiatedTurns() {
				const promptTurn = record.promptTurn;
				return !promptTurn || promptTurn.settled || promptTurn.cancelRequested;
			},
		});
		// Client-declared servers live in `record.mcpManager`, not the session's
		// own (ACP sessions run with `enableMCP: false`); read it live so every
		// reconfiguration's `refreshMCPTools` rebuild renders its instructions.
		session.setMcpServerInstructionsSource(() => record.mcpManager?.getServerInstructions());
		try {
			const unsubscribeEvents = session.subscribe(event => {
				record.goalController.observe(event);
				if (event.type === "goal_updated") {
					this.#publishGoalState(record, event.goal);
				} else if (event.type === "agent_end") {
					// Completion journals and clears state without a goal_updated event.
					this.#publishGoalState(record, record.session.getGoalModeState()?.goal ?? null);
				}
				this.#handleLifetimeEvent(record, event);
			});
			record.lifetimeUnsubscribe = () => {
				unsubscribeTitle();
				unsubscribeSessionChange();
				unsubscribeEvents();
			};
			await this.#configureExtensions(record);
			await this.#configureMcpServers(record, mcpServers);
			await record.goalController.reconcile();
			this.#sessions.set(record.protocolSessionId, record);
			return record;
		} catch (error) {
			await this.#disposeSessionRecord(record);
			throw error;
		}
	}

	#createManagedSessionRecord(
		session: AgentSession,
		setToolUIContext: ((uiContext: ExtensionUIContext, hasUI: boolean) => void) | undefined = undefined,
		protocolSessionId = session.sessionId,
	): ManagedSessionRecord {
		return {
			protocolSessionId,
			session,
			goalController: new AcpGoalController(session),
			publishedGoalKey: undefined,
			setToolUIContext,
			mcpManager: undefined,
			mcpRefreshChain: undefined,
			pendingMcpStartupChunks: [],
			prePlanModel: undefined,
			planModelSync: undefined,
			promptTurn: undefined,
			promptQueue: { promise: Promise.resolve(), release: undefined },
			liveMessageId: undefined,
			liveMessageProgress: undefined,
			toolArgsById: new Map(),
			openToolCallIds: new Set(),
			displayTerminals: undefined,
			extensionsConfigured: false,
			closedError: undefined,
			pendingPromptDispatches: [],
			extensionUserMessageTasks: new Set(),
			lifetimeUnsubscribe: undefined,
			publishedTitle: undefined,
			commandMetadataUnsubscribe: undefined,
			lifetimeUpdatesReady: false,
			pendingLifetimeNotifications: undefined,
		};
	}

	#handleLifetimeEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		const sessionId = record.protocolSessionId;
		let notification: AcpLifetimeNotification;
		if (event.type === "auto_compaction_start") {
			notification = {
				method: "_omp/compaction/start",
				params: { sessionId, reason: event.reason, action: event.action },
			};
		} else if (event.type === "auto_compaction_end") {
			// Undefined members drop out of the JSON-RPC payload.
			notification = {
				method: "_omp/compaction/end",
				params: {
					sessionId,
					action: event.action,
					aborted: event.aborted,
					willRetry: event.willRetry,
					skipped: event.skipped,
					errorMessage: event.errorMessage,
					tokensBefore: event.result?.tokensBefore,
				},
			};
		} else if (event.type === "auto_retry_start") {
			notification = {
				method: "_omp/retry/start",
				params: {
					sessionId,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: stripRawHttpRequestDiagnostics(event.errorMessage),
				},
			};
		} else if (event.type === "auto_retry_end") {
			notification = {
				method: "_omp/retry/end",
				params: {
					sessionId,
					attempt: event.attempt,
					success: event.success,
					finalError:
						event.finalError === undefined ? undefined : stripRawHttpRequestDiagnostics(event.finalError),
				},
			};
		} else {
			if (
				record.lifetimeUpdatesReady &&
				(event.type === "thinking_level_changed" || event.type === "model_changed")
			) {
				this.#trackLifetimeDelivery(record, event.type, this.#pushConfigOptionUpdate(record));
			}
			return;
		}
		if (record.lifetimeUpdatesReady) this.#deliverLifetimeNotification(record, notification);
		else (record.pendingLifetimeNotifications ??= []).push(notification);
	}

	#deliverLifetimeNotification(record: ManagedSessionRecord, notification: AcpLifetimeNotification): void {
		this.#trackLifetimeDelivery(
			record,
			notification.method,
			this.#connection.extNotification(notification.method, notification.params),
		);
	}

	#activateLifetimeUpdates(record: ManagedSessionRecord): void {
		if (record.lifetimeUpdatesReady) return;
		record.lifetimeUpdatesReady = true;
		const pending = record.pendingLifetimeNotifications;
		record.pendingLifetimeNotifications = undefined;
		for (const notification of pending ?? []) this.#deliverLifetimeNotification(record, notification);
		this.#publishGoalState(record, record.session.getGoalModeState()?.goal ?? null);
	}

	#trackLifetimeDelivery(record: ManagedSessionRecord, eventType: string, delivery: Promise<void>): void {
		const turn = record.promptTurn;
		turn?.promptEventHandlers.add(delivery);
		void delivery.then(
			() => {
				turn?.promptEventHandlers.delete(delivery);
			},
			error => {
				turn?.promptEventHandlers.delete(delivery);
				logger.warn("Failed to deliver ACP lifetime update", {
					acpSessionId: record.protocolSessionId,
					eventType,
					error,
				});
			},
		);
	}

	#getSessionRecord(sessionId: string): ManagedSessionRecord {
		const record = this.#sessions.get(sessionId);
		if (!record) {
			throw RequestError.sessionNotFound(sessionId);
		}
		if (record.closedError) throw record.closedError;
		return record;
	}

	#assertMatchingCwd(session: AgentSession, cwd: string): void {
		const actual = session.sessionManager.getCwd();
		// A symlink spelling of the loaded cwd is the same directory (#23311).
		if (normalizePathForComparison(actual) === normalizePathForComparison(cwd)) return;
		throw new Error(
			`ACP session ${session.sessionId} is already loaded for ${path.resolve(actual)}, not ${path.resolve(cwd)}`,
		);
	}

	async #resolveForkSourceSessionPath(sessionId: string): Promise<string> {
		const loaded = this.#sessions.get(sessionId);
		if (loaded) {
			if (isPromptTurnInFlight(loaded.promptTurn)) {
				throw new Error(`ACP session fork is unavailable while a prompt is in progress: ${sessionId}`);
			}
			await loaded.session.sessionManager.flush();
			const sessionPath = loaded.session.sessionManager.getSessionFile();
			if (!sessionPath) {
				throw new Error(`ACP session cannot be forked before it is persisted: ${sessionId}`);
			}
			return sessionPath;
		}

		return (await this.#findStoredSession(sessionId)).path;
	}

	async #handlePromptEvent(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		event: AgentSessionEvent,
		settlementOwner: boolean,
	): Promise<void> {
		if (record.promptTurn !== promptTurn || promptTurn.settled || promptTurn.cancelRequested) {
			return;
		}

		// Starts can be suppressed by the mapper, and providers can reuse IDs in later steps.
		// Invalidate synchronously, before any delivery awaits, so an older end cannot erase a newer start.
		if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
			promptTurn.publishedToolCalls.delete(event.toolCallId);
		}
		if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
			record.toolArgsById.set(event.toolCallId, event.args);
		}

		this.#prepareLiveAssistantMessage(record, event);
		const imageDataCache = new Map<string, string>();
		const resolveImageDataForAcp = (data: string, mimeType: string | undefined): string => {
			const key = `${mimeType ?? ""}\u0000${data}`;
			const cached = imageDataCache.get(key);
			if (cached !== undefined) return cached;
			const resolved = resolveImageDataSync(this.#blobs, data);
			imageDataCache.set(key, resolved);
			return resolved;
		};
		const streamedAssistantError =
			event.type === "message_update" &&
			event.message.role === "assistant" &&
			event.assistantMessageEvent.type === "error";
		for (const notification of mapAgentSessionEventToAcpSessionUpdates(event, record.protocolSessionId, {
			getMessageId: message => this.#getLiveMessageId(record, message),
			getMessageProgress: message => this.#getLiveMessageProgress(record, message),
			getToolArgs: toolCallId => record.toolArgsById.get(toolCallId),
			cwd: record.session.sessionManager.getCwd(),
			resolveImageData: resolveImageDataForAcp,
		})) {
			if (!this.#canDeliver(record, promptTurn)) return;
			if (notification.update.sessionUpdate === "tool_call") {
				record.openToolCallIds.add(notification.update.toolCallId);
			} else if (
				notification.update.sessionUpdate === "tool_call_update" &&
				(notification.update.status === "completed" || notification.update.status === "failed")
			) {
				record.openToolCallIds.delete(notification.update.toolCallId);
			}
			record.displayTerminals?.apply(event, notification.update, record.session.sessionManager.getCwd());
			const delivery = this.#connection.sessionUpdate(notification);
			if (notification.update.sessionUpdate === "tool_call" && event.type === "tool_execution_start") {
				record.displayTerminals?.announced(event.toolCallId);
				// Bounded by in-flight calls: every start/end above removes its entry.
				promptTurn.publishedToolCalls.set(event.toolCallId, {
					name: event.toolName,
					delivered: delivery,
				});
			}
			if (streamedAssistantError) {
				// Resolves true only once the error chunk actually reached the
				// client — a failed delivery keeps the agent_end fallback armed.
				const outcome = delivery.then(
					() => true,
					() => false,
				);
				const prior = promptTurn.errorTextDelivery;
				promptTurn.errorTextDelivery = prior ? Promise.all([prior, outcome]).then(([a, b]) => a || b) : outcome;
			}
			await delivery;
		}
		if (!this.#canDeliver(record, promptTurn)) return;
		if (event.type === "tool_execution_end") {
			record.toolArgsById.delete(event.toolCallId);
		}
		this.#clearLiveAssistantMessageAfterEvent(record, event);

		if (event.type === "agent_end") {
			await this.#flushMissedFinalAssistantText(record, event);
			await this.#flushUnreportedTurnError(record, promptTurn, event);
			await this.#emitEndOfTurnUpdates(record, promptTurn);
			if (!settlementOwner) return;
			if (promptTurn.goalContinuationDriving || promptTurn.goalDriverSettles) {
				// The goal driver settles the prompt after its continuation turns.
				return;
			}
			await this.#waitForAcpPromptIdle(record, promptTurn);
			if (promptTurn.cancelRequested) return;
			await this.#waitForPromptEventHandlers(promptTurn, promptTurn.settlementHandler);
			// Cancellation may have settled this prompt while the owner was waiting.
			// Never reset or settle a subsequent prompt's state.
			if (!this.#ownsSettlement(record, promptTurn)) return;
			record.liveMessageId = undefined;
			record.liveMessageProgress = undefined;
			const outcome =
				promptTurn.latestTerminalOutcome ?? this.#resolvePromptOutcome(event, promptTurn.cancelRequested);
			if (outcome instanceof RequestError) {
				this.#finishPrompt(record, undefined, outcome);
				return;
			}
			this.#finishPrompt(record, {
				stopReason: outcome,
				usage: this.#buildTurnUsage(promptTurn.usageBaseline, record.session.sessionManager.getUsageStatistics()),
			});
		}
	}

	/**
	 * Deliver the final visible answer when the assistant `message_end` never
	 * reached this prompt turn's subscription. Session event handlers are
	 * fire-and-forget (`Agent#emit` does not await async listeners), and
	 * `agent_end` is flushed through the session's `#endInFlight` path while the
	 * assistant `message_end` fan-out can still be parked on extension delivery —
	 * so `agent_end` can overtake `message_end`. Once the turn finishes,
	 * `#finishPrompt` unsubscribes and the fallback text emission in
	 * `mapAssistantMessageEnd` is lost for good: a client that only received
	 * `agent_thought_chunk`s stays stuck on the thinking block (#4902). The live
	 * message progress records whether visible text ever reached the client; if
	 * it has not, emit the last assistant message's text before the prompt
	 * resolves. A `message_end` that lands during the end-of-turn waits still
	 * takes the normal mapper path and sees `textEmitted` already set, so the
	 * answer is delivered exactly once.
	 */
	async #flushMissedFinalAssistantText(
		record: ManagedSessionRecord,
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): Promise<void> {
		const progress = record.liveMessageProgress;
		if (!progress || progress.textEmitted) {
			return;
		}
		const lastAssistant = [...event.messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === "assistant");
		if (!lastAssistant) {
			return;
		}
		const text = extractAssistantMessageText(lastAssistant);
		if (text.length === 0) {
			return;
		}
		progress.textEmitted = true;
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId: record.liveMessageId,
			},
		});
	}

	/**
	 * Surface a turn-fatal provider error that never reached the client. A
	 * request that fails before streaming any assistant events — e.g. GitHub
	 * Copilot's `HTTP 400 model_not_supported` — emits only
	 * `agent_end` with an empty assistant message carrying `errorMessage`
	 * (`Agent#runLoop`'s catch), so no `message_update`/`message_end` ever maps
	 * to a session update and the client sees the turn end silently. Errors
	 * that did stream are tracked via {@link PromptTurnState.errorTextDelivery};
	 * the fallback awaits that delivery and re-sends only when it failed.
	 */
	async #flushUnreportedTurnError(
		record: ManagedSessionRecord,
		promptTurn: PromptTurnState,
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
	): Promise<void> {
		const streamedDelivery = promptTurn.errorTextDelivery;
		if (streamedDelivery && (await streamedDelivery)) {
			return;
		}
		if (!this.#canDeliver(record, promptTurn)) return;
		const lastAssistant = [...event.messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === "assistant");
		if (lastAssistant?.stopReason !== "error") {
			return;
		}
		const errorMessage = lastAssistant.errorMessage;
		if (!errorMessage || isSilentAbort(lastAssistant)) {
			return;
		}
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: errorMessage },
				messageId: record.liveMessageId ?? crypto.randomUUID(),
			},
		});
	}

	async #waitForAcpPromptIdle(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		for (let pass = 0; pass < ACP_ASYNC_DELIVERY_DRAIN_MAX_PASSES; pass++) {
			if (promptTurn.settled || promptTurn.cancelRequested) return;
			await record.session.waitForIdle();
			if (promptTurn.settled || promptTurn.cancelRequested) return;
			const delivered = await record.session.drainAsyncJobDeliveriesForAcp({
				timeoutMs: ACP_ASYNC_DELIVERY_DRAIN_TIMEOUT_MS,
			});
			if (!delivered) {
				return;
			}
		}

		if (!promptTurn.settled && !promptTurn.cancelRequested) await record.session.waitForIdle();
	}

	#prepareLiveAssistantMessage(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (
			(event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
			event.message.role === "assistant" &&
			(event.type === "message_start" || !record.liveMessageId || !record.liveMessageProgress)
		) {
			record.liveMessageId = crypto.randomUUID();
			record.liveMessageProgress = { textEmitted: false, thoughtEmitted: false };
		}
	}

	/**
	 * Reset live-message tracking once the assistant `message_end` is handled.
	 * The `agent_end` reset happens inside the `agent_end` branch of
	 * `#handlePromptEvent` — after `#flushMissedFinalAssistantText` — so a
	 * `message_end` that arrives during the end-of-turn waits maps against the
	 * real progress instead of resurrecting a fresh one (which would double-emit
	 * the final answer).
	 */
	#clearLiveAssistantMessageAfterEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
		if (event.type === "message_end" && event.message.role === "assistant") {
			record.liveMessageId = undefined;
			record.liveMessageProgress = undefined;
		}
	}

	#getLiveMessageId(record: ManagedSessionRecord, message: unknown): string | undefined {
		if (typeof message !== "object" || message === null) {
			return undefined;
		}
		record.liveMessageId ??= crypto.randomUUID();
		return record.liveMessageId;
	}

	#getLiveMessageProgress(
		record: ManagedSessionRecord,
		message: unknown,
	): { textEmitted: boolean; thoughtEmitted: boolean } | undefined {
		if (typeof message !== "object" || message === null) {
			return undefined;
		}
		record.liveMessageProgress ??= { textEmitted: false, thoughtEmitted: false };
		return record.liveMessageProgress;
	}

	#finishPrompt(record: ManagedSessionRecord, response?: PromptResponse, error?: unknown): void {
		const promptTurn = record.promptTurn;
		if (!promptTurn || promptTurn.settled) {
			return;
		}
		promptTurn.settled = true;
		for (const resolve of promptTurn.agentEndWaiters) resolve();
		promptTurn.agentEndWaiters.clear();
		promptTurn.unsubscribe?.();
		record.displayTerminals?.closeAll();
		record.openToolCallIds.clear();
		record.toolArgsById.clear();
		// Keep the slot occupied until cancel cleanup finishes — `#runCancelCleanup`
		// evicts the slot in its finally block once both flags say it's safe.
		if (!promptTurn.cleanup && record.promptTurn === promptTurn) {
			record.promptTurn = undefined;
		}
		if (error !== undefined) {
			promptTurn.reject(error);
			return;
		}
		promptTurn.resolve(response ?? { stopReason: "end_turn" });
	}

	#resolvePromptOutcome(
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
		cancelRequested: boolean,
	): PromptResponse["stopReason"] | RequestError {
		if (cancelRequested) {
			return "cancelled";
		}
		const lastAssistant = event.messages.findLast(message => message.role === "assistant");
		switch (lastAssistant?.stopReason) {
			case "aborted":
				return "cancelled";
			case "length":
				return "max_tokens";
			case "error": {
				const { errorMessage = "", stopDetails } = lastAssistant;
				// A refused connection is a transport failure, not a model refusal.
				if (
					stopDetails?.type === "refusal" ||
					stopDetails?.type === "sensitive" ||
					/content[_ ]?filter|\brefusal\b/i.test(errorMessage) ||
					(/\brefused\b/i.test(errorMessage) &&
						!AIError.is(lastAssistant.errorId ?? AIError.classify(errorMessage), AIError.Flag.Transient))
				) {
					return "refusal";
				}
				if (lastAssistant.errorFromAgentLoop) {
					return "end_turn";
				}
				const failure = lastAssistant.errorInternal ? "Agent run failed" : "Provider request failed";
				return RequestError.internalError(
					{
						provider: lastAssistant.provider,
						model: lastAssistant.model,
						httpStatus: lastAssistant.errorStatus,
					},
					errorMessage ? `${failure}: ${stripRawHttpRequestDiagnostics(errorMessage)}` : failure,
				);
			}
			default:
				return "end_turn";
		}
	}

	/** Track command deliveries already in flight when cancellation begins. */
	async #trackCommandDelivery(turn: PromptTurnState, send: () => Promise<void>): Promise<void> {
		const delivery = send();
		turn.promptEventHandlers.add(delivery);
		try {
			await delivery;
		} finally {
			turn.promptEventHandlers.delete(delivery);
		}
	}

	async #emitCommandOutput(record: ManagedSessionRecord, turn: PromptTurnState, text: string): Promise<void> {
		if (!text || !this.#ownsSettlement(record, turn)) return;
		await this.#trackCommandDelivery(turn, () =>
			this.#connection.sessionUpdate({
				sessionId: record.protocolSessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text },
					messageId: crypto.randomUUID(),
				},
			}),
		);
	}

	#assertAbsoluteCwd(cwd: string): void {
		if (!path.isAbsolute(cwd)) {
			// The other platform's absolute path: the editor runs on another machine than omp.
			const foreign = path.win32.isAbsolute(cwd) || path.posix.isAbsolute(cwd);
			throw new Error(
				foreign
					? `${cwd} is a folder on your editor's machine, but omp runs on another one (${os.hostname()}). Open the folder there as a remote project in your editor and start omp from that project.`
					: `ACP cwd must be absolute: ${cwd}`,
			);
		}
	}

	#convertPromptBlocks(blocks: PromptRequest["prompt"]): { text: string; images: AgentImageContent[] } {
		const textParts: string[] = [];
		const images: AgentImageContent[] = [];
		for (const block of blocks) {
			switch (block.type) {
				case "text":
					textParts.push(block.text);
					break;
				case "image":
					images.push({ type: "image", data: block.data, mimeType: block.mimeType });
					break;
				case "resource":
					// Select arms by *type*, not key presence: `session/prompt`
					// blocks reach here without the `_session/steering`
					// validation, and a mixed shape (a string blob plus a
					// non-string text key) would otherwise inject the raw
					// field value as text instead of the image. The `in`
					// checks narrow the union; the typeof checks keep a
					// malformed arm from winning it.
					if ("text" in block.resource && typeof block.resource.text === "string") {
						textParts.push(block.resource.text);
					} else if (
						"blob" in block.resource &&
						typeof block.resource.blob === "string" &&
						typeof block.resource.mimeType === "string" &&
						block.resource.mimeType.startsWith("image/")
					) {
						// `embeddedContext: true` covers both text and blob resources, but
						// blobs aren't directly consumable by the LLM. Route image blobs
						// to the images array so the user's intent survives; everything
						// else falls back to the URI placeholder below.
						images.push({ type: "image", data: block.resource.blob, mimeType: block.resource.mimeType });
					} else {
						textParts.push(`[embedded resource: ${block.resource.uri}]`);
					}
					break;
				case "resource_link":
					textParts.push(block.title ?? block.name ?? block.uri);
					break;
				case "audio":
					textParts.push("[audio omitted]");
					break;
			}
		}
		return {
			text: textParts.join("\n\n").trim(),
			images,
		};
	}

	async #pushConfigOptionUpdate(record: ManagedSessionRecord): Promise<void> {
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: this.#buildConfigOptions(record.session),
			},
		});
	}

	#buildConfigOptions(session: AgentSession): SessionConfigOption[] {
		const currentModeId = this.#getCurrentModeId(session);
		const modeOptions = this.#getAvailableModes(session).map(mode => ({
			value: mode.id,
			name: mode.name,
			description: mode.description,
		}));
		const configOptions: SessionConfigOption[] = [
			{
				id: MODE_CONFIG_ID,
				name: "Mode",
				category: "mode",
				type: "select",
				currentValue: currentModeId,
				options: modeOptions,
			},
		];

		const models = session.getAvailableModels();
		const currentModel = session.model;
		if (models.length > 0) {
			configOptions.push({
				id: MODEL_CONFIG_ID,
				name: "Model",
				category: "model",
				type: "select",
				currentValue: currentModel ? this.#toModelId(currentModel) : this.#toModelId(models[0]),
				options: models.map(model => ({
					value: this.#toModelId(model),
					name: model.name,
					description: `${model.provider}/${model.id}`,
				})),
			});
		}

		configOptions.push({
			id: THINKING_CONFIG_ID,
			name: "Thinking",
			category: "thought_level",
			type: "select",
			currentValue: this.#toThinkingConfigValue(
				session.model?.reasoning ? this.#getConfiguredThinkingLevel(session) : undefined,
			),
			options: this.#buildThinkingOptions(session),
		});
		return configOptions;
	}

	#buildThinkingOptions(session: AgentSession): Array<{ value: string; name: string; description?: string }> {
		return [
			...(canTurnThinkingOff(session.model) ? [{ value: THINKING_OFF, name: "Off" }] : []),
			{ value: AUTO_THINKING, name: "Auto", description: "Auto-detect per prompt" },
			...session.getAvailableThinkingLevels().map(level => ({
				value: level,
				name: level,
			})),
		];
	}
	#getConfiguredThinkingLevel(session: AgentSession): string | undefined {
		const configuredThinkingLevel = (session as { configuredThinkingLevel?: () => string | undefined })
			.configuredThinkingLevel;
		return typeof configuredThinkingLevel === "function"
			? configuredThinkingLevel.call(session)
			: session.thinkingLevel;
	}

	#toThinkingConfigValue(value: string | undefined): string {
		return value && value !== "inherit" ? value : THINKING_OFF;
	}

	async #setModelById(session: AgentSession, modelId: string): Promise<void> {
		await session.modelRegistry.awaitBackgroundRefresh();
		const model = session.getAvailableModels().find(candidate => this.#toModelId(candidate) === modelId);
		if (!model) {
			throw new Error(`Unknown ACP model: ${modelId}`);
		}
		await session.setModel(model);
	}

	#setThinkingLevelById(session: AgentSession, value: string): void {
		const thinkingLevel = parseConfiguredThinkingLevel(value);
		if (!thinkingLevel) {
			throw new Error(`Unknown ACP thinking level: ${value}`);
		}
		session.setThinkingLevel(thinkingLevel);
	}

	#toModelId(model: Model): string {
		return `${model.provider}/${model.id}`;
	}

	#getAvailableModes(session: AgentSession): Array<{ id: string; name: string; description: string }> {
		const modes = [{ id: ACP_DEFAULT_MODE_ID, name: "Default", description: "Standard ACP headless mode" }];
		// Plan mode ends by `propose`, which a --no-tools session does not register.
		if (cfgPlanEnabled.get(session.settings) && !session.restrictToolNames) {
			modes.push({
				id: ACP_PLAN_MODE_ID,
				name: "Plan",
				description: "Read-only planning mode that drafts a plan to a markdown file before any code changes",
			});
		}
		return modes;
	}

	#getCurrentModeId(session: AgentSession): string {
		return session.getPlanModeState()?.enabled ? ACP_PLAN_MODE_ID : ACP_DEFAULT_MODE_ID;
	}

	async #applyModeChange(record: ManagedSessionRecord, modeId: string, approvedPlanFilePath?: string): Promise<void> {
		const session = record.session;
		const availableModes = this.#getAvailableModes(session);
		if (!availableModes.some(mode => mode.id === modeId)) {
			throw new Error(`Unsupported ACP mode: ${modeId}`);
		}
		if (modeId === ACP_PLAN_MODE_ID) {
			const goal = session.getGoalModeState()?.goal;
			if (goal && goal.status !== "complete" && goal.status !== "dropped") {
				throw new Error("Exit goal mode first.");
			}
			const previous = session.getPlanModeState();
			const planFilePath = previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL;
			session.setPlanModeState({
				enabled: true,
				planFilePath,
				workflow: previous?.workflow ?? "parallel",
				reentry: previous !== undefined,
			});
			// Mirror `InteractiveMode.#enterPlanMode`: register the plan-proposal
			// handler that consumes `propose` submissions from plan mode. Without
			// this, proposal dispatch falls through and plan mode has no approval
			// path (issue #1869).
			session.setPlanProposalHandler?.(title => this.#handleAcpPlanProposal(record, title));
			if (previous?.enabled) return;
			session.sessionManager.appendModeChange("plan", this.#planJournalData(record, planFilePath));
			await this.#syncPlanModel(record);
		} else {
			const wasPlanning = session.getPlanModeState()?.enabled === true;
			session.setPlanProposalHandler?.(null);
			session.setPlanModeState(undefined);
			if (wasPlanning || approvedPlanFilePath) {
				// Keep the pre-plan selection journaled until #applyPlanModel restores it: a deferred restore
				// is dropped when the session closes first, and the next load restores it from this entry.
				session.sessionManager.appendModeChange("none", {
					...(approvedPlanFilePath ? { approvedPlanFilePath } : {}),
					...this.#prePlanJournalData(record),
				});
			}
			await this.#syncPlanModel(record);
		}
	}

	/** The plan journal entry: the plan path plus the pre-plan selection once the plan switch has captured it. */
	#planJournalData(record: ManagedSessionRecord, planFilePath: string): Record<string, unknown> {
		return { planFilePath, ...this.#prePlanJournalData(record) };
	}

	#prePlanJournalData(record: ManagedSessionRecord): Record<string, unknown> {
		const prePlan = record.prePlanModel;
		return prePlanJournalData(
			prePlan && { identity: formatModelStringWithRouting(prePlan.model), thinkingLevel: prePlan.thinkingLevel },
		);
	}

	/**
	 * ACP reopens every session in Default mode. A session journaled in plan mode, or one that left plan mode
	 * before its deferred restore landed, would otherwise come back on the plan model with nothing left to
	 * return from, so restore the journaled pre-plan selection and record the exit.
	 */
	async #leaveJournaledPlanMode(session: AgentSession): Promise<void> {
		const entry = session.sessionManager.getBranchView().findLast(candidate => candidate.type === "mode_change");
		if (entry?.type !== "mode_change") return;
		const prePlan = readPrePlanJournalData(entry.data);
		if (entry.mode !== "plan" && !(entry.mode === "none" && prePlan)) return;
		if (prePlan) {
			const { identity, thinkingLevel } = prePlan;
			// Background discovery may not have listed the pre-plan model yet.
			await session.modelRegistry.awaitBackgroundRefresh();
			const model = resolveExactModelIdentity(identity, session.modelRegistry);
			try {
				if (!model) logger.warn("ACP could not find the pre-plan model of a reopened session", { identity });
				else if (routedModelsAreEqual(session.model, model)) session.setThinkingLevel(thinkingLevel);
				else await session.setModelTemporary(model, thinkingLevel);
			} catch (error) {
				// Keep the session loadable when the pre-plan model lost its credentials.
				logger.warn("ACP could not restore the pre-plan model of a reopened session", { identity, error });
			}
		}
		session.sessionManager.appendModeChange("none");
	}

	#syncPlanModel(record: ManagedSessionRecord): Promise<void> | undefined {
		const { session } = record;
		if (!record.planModelSync && !record.prePlanModel && !session.settings.getModelRole("plan")) return;

		// Approval can run inside the current turn. Wait for idle without blocking
		// the tool result, and reconcile the latest mode rather than a stale switch.
		const deferred = session.isStreaming;
		const sync = Promise.resolve(record.planModelSync)
			.then(async () => {
				if (record.closedError) return;
				if (session.isStreaming) await session.waitForIdle();
				if (record.closedError) return;
				await this.#applyPlanModel(record);
				if (deferred && !record.lifetimeUpdatesReady && !record.closedError) {
					await this.#pushConfigOptionUpdate(record);
				}
			})
			.catch(error => {
				logger.warn("Failed to reconcile ACP plan model", { acpSessionId: record.protocolSessionId, error });
			})
			.finally(() => {
				if (record.planModelSync === sync) record.planModelSync = undefined;
			});
		record.planModelSync = sync;
		return deferred ? undefined : sync;
	}

	async #applyPlanModel(record: ManagedSessionRecord): Promise<void> {
		const { session } = record;
		const state = session.getPlanModeState();
		if (state?.enabled) {
			const current = session.model;
			const resolved = session.resolveRoleModelWithThinking("plan");
			if (!resolved.model) return;
			if (current && !record.prePlanModel) {
				record.prePlanModel = { model: current, thinkingLevel: session.configuredThinkingLevel() };
				// Journal the selection only once captured: a switch that never ran has nothing to restore.
				session.sessionManager.appendModeChange("plan", this.#planJournalData(record, state.planFilePath));
			}
			const transition = resolvePlanModelTransition(current, resolved, false);
			if (transition.kind === "thinking") {
				session.setThinkingLevel(transition.thinkingLevel);
			} else if (transition.kind === "apply") {
				await session.setModelTemporary(transition.model, transition.thinkingLevel);
			}
		} else if (record.prePlanModel) {
			const { model, thinkingLevel } = record.prePlanModel;
			if (routedModelsAreEqual(session.model, model)) {
				session.setThinkingLevel(thinkingLevel);
			} else {
				await session.setModelTemporary(model, thinkingLevel);
			}
			record.prePlanModel = undefined;
			// Restored: a later load must not restore this selection over the user's next choice.
			session.sessionManager.appendModeChange("none");
		}
	}

	/**
	 * Plan-proposal handler installed while ACP plan mode is active. The agent
	 * submits the finalized plan by passing its `<slug>`/title to `propose`;
	 * this handler validates the plan file, normalizes the title, asks the ACP
	 * client to confirm (via `unstable_createElicitation` when supported), and
	 * on approval keeps the chosen plan path, exits plan mode, and notifies the
	 * client so the agent regains full tools.
	 *
	 * Mirrors `InteractiveMode.#handlePlanProposal` for the parts the agent sees
	 * (same `PlanApprovalDetails` shape). Clients without form-mode elicitation
	 * cannot approve, so the plan is refused and plan mode stays on (#11686).
	 */
	async #handleAcpPlanProposal(record: ManagedSessionRecord, title: string): Promise<AgentToolResult<unknown>> {
		const session = record.session;
		const state = session.getPlanModeState();
		if (!state?.enabled) {
			throw new ToolError("Plan mode is not active.");
		}
		const planFileOptions = {
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			cwd: session.sessionManager.getCwd(),
		};
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => readPlanFile(url, planFileOptions),
			listPlanFiles: () => listPlanFiles(planFileOptions),
		});
		const approved = await this.#requestAcpPlanApprovalChoice(record.protocolSessionId, resolvedTitle, planContent);
		const details: PlanApprovalDetails = {
			planFilePath,
			title: resolvedTitle,
			planExists: true,
		};
		if (!approved) {
			// Rejection keeps plan mode active for another planning turn. Promote the
			// reviewed path into plan-mode state so the next `#buildPlanModeMessage()`
			// targets the plan just reviewed, not the stale state path.
			// Re-read the state: a Default switch during the awaited plan read clears it, and
			// writing back the stale snapshot would re-enable plan mode.
			const current = session.getPlanModeState();
			if (current?.enabled && current.planFilePath !== planFilePath) {
				session.setPlanModeState({ ...current, planFilePath });
				// Like the TUI, journal the promoted path so a resumed session plans against it.
				session.sessionManager.appendModeChange("plan", this.#planJournalData(record, planFilePath));
			}
			// Without elicitation.form a retried propose hits the same refusal; a Default mode switch
			// (#applyModeChange) is the way out, and it may already have cleared plan mode.
			const text = prompt.render(acpPlanNotApprovedPrompt, {
				noForm: this.#clientCapabilities?.elicitation?.form == null,
				stillPlanning: current?.enabled === true,
				title: normalizePlanTitle(resolvedTitle).title,
			});
			return { content: [{ type: "text" as const, text }], details };
		}
		// Approved. Set the plan reference so the next turn injects the plan
		// content as context (the file keeps its agent-chosen name — no rename),
		session.setPlanReferencePath(planFilePath);
		await this.#applyModeChange(record, ACP_DEFAULT_MODE_ID, planFilePath);
		let autosaveFailed = false;
		try {
			await autosaveApprovedPlan({
				settings: session.settings,
				cwd: session.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent,
			});
		} catch (error) {
			logger.warn("Failed to autosave approved plan", {
				acpSessionId: record.protocolSessionId,
				error,
			});
			autosaveFailed = true;
		}
		try {
			await this.#connection.sessionUpdate({
				sessionId: record.protocolSessionId,
				update: this.#buildCurrentModeUpdate(session),
			});
			await this.#pushConfigOptionUpdate(record);
		} catch (error) {
			logger.warn("Failed to emit mode updates after plan approval", {
				acpSessionId: record.protocolSessionId,
				error,
			});
		}
		return {
			content: [
				{
					type: "text" as const,
					text: autosaveFailed
						? `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation. (Plan autosave failed; continuing.)`
						: `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation.`,
				},
			],
			details,
		};
	}

	/**
	 * Ask the ACP client to confirm plan approval. Returns `true` only on an
	 * explicit `APPROVE_OPTION` selection. Refine, dismissal (`undefined`), or
	 * any unrecognized value falls through to refine semantics — the caller
	 * keeps plan mode active and surfaces guidance text to the agent. Clients
	 * without `elicitation.form` support get `false` without a prompt, since no
	 * confirmation surface exists and silence must never read as approval (#11686);
	 * the caller tells the agent how to proceed.
	 */
	async #requestAcpPlanApprovalChoice(sessionId: string, title: string, planContent: string): Promise<boolean> {
		const supportsForm = this.#clientCapabilities?.elicitation?.form != null;
		if (!supportsForm) return false;
		// Include a short preview of the plan so the user has context in the
		// dialog. Keep the body bounded — Zed renders elicitation messages
		// inline and a multi-thousand-line plan blows out the dialog.
		const previewLines = planContent.split("\n").slice(0, 12).join("\n");
		const ellipsis = planContent.split("\n").length > 12 ? "\n…" : "";
		const message = `Approve plan "${title}" and start implementation?\n\n${previewLines}${ellipsis}`;
		const value = await elicitFromAcpClient(
			this.#connection,
			sessionId,
			"select",
			message,
			{ type: "string", enum: [APPROVE_OPTION, REFINE_OPTION] },
			undefined,
		);
		// Approve ONLY on the explicit approve selection. Dismissal, cancel,
		// timeout, or any other non-approve response falls through to refine
		// semantics so closing the dialog can never grant write access.
		return value === APPROVE_OPTION;
	}

	#buildModeState(session: AgentSession): SessionModeState {
		return {
			availableModes: this.#getAvailableModes(session),
			currentModeId: this.#getCurrentModeId(session),
		};
	}

	#buildCurrentModeUpdate(session: AgentSession): SessionUpdate {
		return {
			sessionUpdate: "current_mode_update",
			currentModeId: this.#getCurrentModeId(session),
		};
	}

	async #buildAvailableCommands(session: AgentSession): Promise<AvailableCommand[]> {
		return toAcpAvailableCommands(await buildAvailableSlashCommands(session, ACP_HOST_FEATURES));
	}

	#toSessionInfo(session: StoredSessionInfo): SessionInfo {
		return {
			sessionId: session.id,
			cwd: session.cwd,
			title: session.title,
			updatedAt: session.modified.toISOString(),
			_meta: {
				messageCount: session.messageCount,
				size: session.size,
			},
		};
	}

	#scheduleBootstrapUpdates(sessionId: string): void {
		// Defer first notifications until the response has reached the client.
		// Zed's agent-client-protocol reader dispatches responses and
		// notifications to different async tasks; sending the first
		// `available_commands_update` from `setTimeout(0)` reliably loses the
		// race against the response handler and Zed logs `Received session
		// notification for unknown session` then drops the update — leaving
		// the slash-command palette empty (#1015 follow-up; see
		// zed-industries/zed#55965 for the same race biting other ACP agents).
		// `ACP_BOOTSTRAP_RACE_GUARD_MS` is invisible to the operator and large
		// enough that the response future has scheduled before our timer fires
		// on stdio-only transports.
		//
		// Lifetime events are captured at registration. Config changes before
		// this guard are represented in the response's snapshot. Buffer compaction
		// and retry transitions so the client can observe them once it knows the session.
		// A prompt can open delivery sooner: it proves the client knows the id.
		//
		// A client loading an open session rebuilds its view, so the title is sent again.
		const opened = this.#sessions.get(sessionId);
		if (opened?.publishedTitle !== undefined) opened.publishedTitle = null;
		setTimeout(() => {
			if (this.#connection.signal.aborted) {
				return;
			}
			const record = this.#sessions.get(sessionId);
			if (!record) {
				return;
			}
			this.#activateLifetimeUpdates(record);
			if (!record.commandMetadataUnsubscribe) {
				record.commandMetadataUnsubscribe = record.session.subscribeCommandMetadataChanged(() => {
					void this.#emitAvailableCommandsUpdate(record).catch(error => {
						logger.warn("Failed to emit ACP available commands update", { error: String(error) });
					});
				});
			}
			// The client may already be gone (it closed right after `session/new`): a failed write is not a crash.
			void this.#emitBootstrapUpdates(sessionId, record).catch(error => {
				logger.warn("Failed to emit ACP bootstrap updates", { error: String(error) });
			});
		}, ACP_BOOTSTRAP_RACE_GUARD_MS);
	}

	async #emitBootstrapUpdates(sessionId: string, record: ManagedSessionRecord): Promise<void> {
		if (this.#sessions.get(sessionId) !== record) {
			return;
		}
		// MCP startup failures queued by `#configureMcpServers` flush here,
		// behind the bootstrap race guard, so the client can finally attribute
		// them to a session it knows.
		for (const { name, message, oauthCapable } of record.pendingMcpStartupChunks.splice(0)) {
			const recovery = oauthCapable
				? `until it is reauthorized (/mcp reauth ${name}) or the client restarts the session`
				: "until the client restarts the session";
			await this.#connection.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: `MCP server "${name}" failed to connect: ${message}. Its tools are unavailable ${recovery}.`,
					},
				},
			});
		}
		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await this.#buildAvailableCommands(record.session),
			},
		});
		this.#publishTitle(record);
		this.#publishGoalState(record, record.session.getGoalModeState()?.goal ?? null);
	}

	/** Send the session's title if this client has not seen it. `null` clears a title it was sent earlier. */
	#publishTitle(record: ManagedSessionRecord): void {
		if (!record.lifetimeUpdatesReady || record.closedError) return;
		const title = record.session.sessionName;
		if (title === record.publishedTitle) return;
		record.publishedTitle = title;
		this.#trackLifetimeDelivery(
			record,
			"session_info_update",
			this.#connection.sessionUpdate({
				sessionId: record.protocolSessionId,
				update: { sessionUpdate: "session_info_update", title: title ?? null },
			}),
		);
	}

	async #withGoalSessionChange<T extends { cancelled: boolean }>(
		record: ManagedSessionRecord,
		change: () => Promise<T>,
		options: { detachesRun: boolean },
	): Promise<T> {
		return await record.goalController.withSessionChange(change, {
			detachesRun: options.detachesRun,
			publish: () => {
				this.#publishGoalState(record, record.session.getGoalModeState()?.goal ?? null);
			},
		});
	}

	#publishGoalState(record: ManagedSessionRecord, goal: Goal | null, force = false): void {
		if (!record.lifetimeUpdatesReady || record.closedError) return;
		const snapshot = goalSnapshot(goal);
		const key = JSON.stringify(snapshot);
		if (!force && (key === record.publishedGoalKey || (snapshot === null && record.publishedGoalKey === undefined))) {
			return;
		}
		record.publishedGoalKey = key;
		this.#trackLifetimeDelivery(
			record,
			"goal_updated",
			this.#connection.sessionUpdate({
				sessionId: record.protocolSessionId,
				update: {
					sessionUpdate: "session_info_update",
					_meta: { "omp/goal": snapshot },
				},
			}),
		);
	}

	async #emitAvailableCommandsUpdate(record: ManagedSessionRecord): Promise<void> {
		await this.#connection.sessionUpdate({
			sessionId: record.protocolSessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: await this.#buildAvailableCommands(record.session),
			},
		});
	}

	async #emitEndOfTurnUpdates(record: ManagedSessionRecord, promptTurn: PromptTurnState): Promise<void> {
		const sessionId = record.protocolSessionId;

		const contextUsage = record.session.getContextUsage();
		if (contextUsage) {
			const cost = await this.#sessionTreeCost(record);
			if (!this.#canDeliver(record, promptTurn)) return;
			await this.#connection.sessionUpdate({
				sessionId,
				update: {
					sessionUpdate: "usage_update",
					size: contextUsage.contextWindow,
					used: contextUsage.tokens ?? 0,
					cost: cost > 0 ? { amount: cost, currency: "USD" } : undefined,
				},
			});
		}

		if (!this.#canDeliver(record, promptTurn)) return;
		await this.#connection.sessionUpdate({
			sessionId,
			update: {
				sessionUpdate: "session_info_update",
				updatedAt: new Date().toISOString(),
			},
		});
	}

	/**
	 * The session's own spend plus its subagent tree, totalled as the TUI status
	 * line does. `task` results carry only blocking children's spend, so the tree
	 * cost adds background children; the task-result sum stays its floor.
	 */
	async #sessionTreeCost(record: ManagedSessionRecord): Promise<number> {
		// Persisted subagents first, so background spend from before a restart counts after `session/load`.
		await record.session.hydratePersistedSubagents();
		const usage = record.session.sessionManager.getUsageStatistics();
		const treeCost = record.session.getSubagentTreeSpend().cost;
		return Math.max(0, usage.cost - usage.subagentCost) + Math.max(treeCost, usage.subagentCost);
	}

	#cloneUsageStatistics(usage: UsageStatistics): UsageStatistics {
		return {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			totalTokens: usage.totalTokens,
			orchestrationInput: usage.orchestrationInput,
			orchestrationOutput: usage.orchestrationOutput,
			orchestrationCacheRead: usage.orchestrationCacheRead,
			premiumRequests: usage.premiumRequests,
			cost: usage.cost,
			subagentCost: usage.subagentCost,
			aiuNano: usage.aiuNano,
			aiuUnknownCalls: usage.aiuUnknownCalls,
		};
	}

	#buildTurnUsage(previous: UsageStatistics, current: UsageStatistics): Usage | undefined {
		const inputTokens = Math.max(0, current.input - previous.input);
		const outputTokens = Math.max(0, current.output - previous.output);
		const cachedReadTokens = Math.max(0, current.cacheRead - previous.cacheRead);
		const cachedWriteTokens = Math.max(0, current.cacheWrite - previous.cacheWrite);
		const totalTokens = Math.max(0, current.totalTokens - previous.totalTokens);

		if (totalTokens === 0) {
			return undefined;
		}

		const usage: Usage = {
			inputTokens,
			outputTokens,
			totalTokens,
		};
		if (cachedReadTokens > 0) {
			usage.cachedReadTokens = cachedReadTokens;
		}
		if (cachedWriteTokens > 0) {
			usage.cachedWriteTokens = cachedWriteTokens;
		}
		return usage;
	}

	async #listStoredSessions(cwd?: string): Promise<StoredSessionInfo[]> {
		const sessions = cwd ? await SessionManager.list(cwd) : await SessionManager.listAll();
		return sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime());
	}

	#parseCursor(cursor: string | undefined): number {
		if (!cursor) {
			return 0;
		}
		const parsed = Number.parseInt(cursor, 10);
		if (!Number.isFinite(parsed) || parsed < 0) {
			throw new Error(`Invalid ACP session cursor: ${cursor}`);
		}
		return parsed;
	}

	async #replaySessionHistory(record: ManagedSessionRecord): Promise<void> {
		const cwd = record.session.sessionManager.getCwd();
		const replayedToolCallIds = new Set<string>();
		const replayedToolCallArgs = new Map<string, unknown>();
		for (const message of record.session.sessionManager.buildSessionContext().messages as ReplayableMessage[]) {
			for (const notification of this.#messageToReplayNotifications(
				record.protocolSessionId,
				message,
				cwd,
				replayedToolCallIds,
				replayedToolCallArgs,
			)) {
				await this.#connection.sessionUpdate(notification);
			}
		}
	}

	#messageToReplayNotifications(
		sessionId: string,
		message: ReplayableMessage,
		cwd: string,
		replayedToolCallIds: Set<string>,
		replayedToolCallArgs: Map<string, unknown>,
	): SessionNotification[] {
		if (message.role === "assistant") {
			return this.#replayAssistantMessage(sessionId, message, cwd, replayedToolCallIds, replayedToolCallArgs);
		}
		// Keep model-only instructions out of the replay without changing the loaded context.
		if (message.role === "user") return buildUserMessageChunks(sessionId, message.content);
		if ((message.role === "custom" || message.role === "hookMessage") && message.display === true) {
			return buildUserMessageChunks(sessionId, displayedNoteContent(message));
		}
		if (
			message.role === "toolResult" &&
			typeof message.toolCallId === "string" &&
			typeof message.toolName === "string"
		) {
			return this.#replayToolResult(
				sessionId,
				cwd,
				{
					...message,
					toolCallId: message.toolCallId,
					toolName: message.toolName,
				},
				{
					includeStart: !replayedToolCallIds.has(message.toolCallId),
					toolArgs: replayedToolCallArgs.get(message.toolCallId),
				},
			);
		}
		if (
			message.role === "bashExecution" ||
			message.role === "pythonExecution" ||
			message.role === "compactionSummary"
		) {
			return buildUserMessageChunks(sessionId, message.content);
		}
		return [];
	}

	#replayAssistantMessage(
		sessionId: string,
		message: ReplayableMessage,
		cwd: string,
		replayedToolCallIds: Set<string>,
		replayedToolCallArgs: Map<string, unknown>,
	): SessionNotification[] {
		const notifications: SessionNotification[] = [];
		const messageId = crypto.randomUUID();
		if (Array.isArray(message.content)) {
			for (const item of message.content) {
				if (typeof item !== "object" || item === null || !("type" in item)) {
					continue;
				}
				if (item.type === "text" && "text" in item && typeof item.text === "string" && item.text.length > 0) {
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: item.text },
							messageId,
						},
					});
					continue;
				}
				if (
					item.type === "image" &&
					"data" in item &&
					typeof item.data === "string" &&
					"mimeType" in item &&
					typeof item.mimeType === "string"
				) {
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "image", data: item.data, mimeType: item.mimeType },
							messageId,
						},
					});
					continue;
				}
				if (item.type === "thinking" && "thinking" in item && typeof item.thinking === "string") {
					const thinking = canonicalizeMessage(item.thinking);
					if (thinking.length === 0) continue;
					notifications.push({
						sessionId,
						update: {
							sessionUpdate: item.narration ? "agent_message_chunk" : "agent_thought_chunk",
							content: { type: "text", text: thinking },
							messageId,
						},
					});
					continue;
				}
				const toolItem = item as ReplayableToolItem;
				if (
					(toolItem.type === "toolCall" || toolItem.type === "tool_use") &&
					typeof toolItem.id === "string" &&
					typeof toolItem.name === "string"
				) {
					const args = this.#buildReplayAssistantToolArgs(toolItem);
					notifications.push(
						...mapAgentSessionEventToAcpSessionUpdates(
							{
								type: "tool_execution_start",
								toolCallId: toolItem.id,
								toolName: toolItem.name,
								args,
								intent: typeof toolItem.intent === "string" ? toolItem.intent : undefined,
							},
							sessionId,
							{ cwd },
						),
					);
					replayedToolCallIds.add(toolItem.id);
					replayedToolCallArgs.set(toolItem.id, args);
				}
			}
		}
		if (notifications.length === 0 && message.errorMessage && !isSilentAbort(message)) {
			notifications.push({
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: message.errorMessage },
					messageId,
				},
			});
		}
		return notifications;
	}

	#buildReplayAssistantToolArgs(item: ReplayableToolItem): unknown {
		if ("arguments" in item) {
			return normalizeReplayToolArguments(item.arguments).args;
		}
		if (item.type === "tool_use" && "input" in item) {
			return item.input;
		}
		return {};
	}

	#replayToolResult(
		sessionId: string,
		cwd: string,
		message: Required<Pick<ReplayableMessage, "toolCallId" | "toolName">> & ReplayableMessage,
		options: { includeStart?: boolean; toolArgs?: unknown } = {},
	): SessionNotification[] {
		const args = this.#buildReplayToolArgs(message.details);
		const startEvent: AgentSessionEvent = {
			type: "tool_execution_start",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			args,
		};
		const endEvent: AgentSessionEvent = {
			type: "tool_execution_end",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			isError: message.isError === true,
			result: {
				content: message.content,
				details: message.details,
				errorMessage: message.errorMessage,
			},
		};
		const notifications = mapAgentSessionEventToAcpSessionUpdates(endEvent, sessionId, {
			cwd,
			getToolArgs: toolCallId => (toolCallId === message.toolCallId ? options.toolArgs : undefined),
			resolveImageData: (data, _mimeType) => resolveImageDataSync(this.#blobs, data),
		});
		if (options.includeStart === false) {
			return notifications;
		}
		return [...mapAgentSessionEventToAcpSessionUpdates(startEvent, sessionId, { cwd }), ...notifications];
	}

	#buildReplayToolArgs(details: unknown): { path?: string } {
		if (typeof details !== "object" || details === null || !("path" in details)) {
			return {};
		}
		const value = (details as { path?: unknown }).path;
		return typeof value === "string" && value.length > 0 ? { path: value } : {};
	}

	async #configureExtensions(record: ManagedSessionRecord): Promise<void> {
		if (record.extensionsConfigured) {
			return;
		}

		const uiContext = createAcpExtensionUiContext(
			this.#connection,
			() => record.protocolSessionId,
			this.#clientCapabilities,
		);
		if (this.#clientCapabilities?.elicitation?.form != null) {
			record.setToolUIContext?.(uiContext, true);
			record.session.setUsageFallbackConfirmer((confirmation, signal) => {
				const reserve =
					confirmation.remainingPercent === undefined
						? "inside the configured reserve margin"
						: `${confirmation.remainingPercent.toFixed(1)}% remaining`;
				return uiContext.confirm(
					"Coding-plan reserve reached",
					`${confirmation.from} has ${reserve}. Switch to ${confirmation.to}? Choose No to keep using the current plan.`,
					{ signal },
				);
			});
		}

		const extensionRunner = record.session.extensionRunner;
		if (!extensionRunner) {
			record.extensionsConfigured = true;
			return;
		}

		extensionRunner.initialize(
			{
				sendMessage: (message, options) => {
					record.session.sendCustomMessage(message, options).catch((error: unknown) => {
						logger.warn("ACP extension sendMessage failed", { error });
					});
				},
				sendUserMessage: (content, options) => {
					const task = record.session.sendUserMessage(content, options);
					this.#trackExtensionUserMessage(record, task);
					return task;
				},
				appendEntry: (customType, data) => {
					record.session.sessionManager.appendCustomEntry(customType, data);
				},
				setLabel: (targetId, label) => {
					record.session.sessionManager.appendLabelChange(targetId, label);
				},
				getActiveTools: () => record.session.getEnabledToolNames(),
				getAllTools: () => record.session.getAllToolInfos(),
				setActiveTools: toolNames => record.session.setActiveToolsByName(toolNames),
				getCommands: () => getSessionSlashCommands(record.session),
				setModel: async model => {
					const apiKey = await record.session.modelRegistry.getApiKey(model);
					if (!apiKey) {
						return false;
					}
					await record.session.setModel(model);
					return true;
				},
				getThinkingLevel: () => record.session.thinkingLevel,
				setThinkingLevel: level => record.session.setThinkingLevel(level),
				getServiceTiers: () => record.session.serviceTierByFamily,
				setServiceTier: (family, tier) => record.session.setServiceTierFamily(family, tier),
				getSessionName: () => record.session.sessionManager.getSessionName(),
				setSessionName: async name => {
					await record.session.sessionManager.setSessionName(name, "user");
				},
			},
			{
				getModel: () => record.session.model,
				isIdle: () => !record.session.isStreaming,
				abort: () => {
					void record.session.abort({ reason: USER_INTERRUPT_LABEL });
				},
				hasPendingMessages: () => record.session.queuedMessageCount > 0,
				shutdown: () => {},
				getContextUsage: () => record.session.getContextUsage(),
				getSystemPrompt: () => record.session.systemPrompt,
				getSkills: () => record.session.skills,
				setSkillHidden: (name, hidden) => record.session.setSkillHidden(name, hidden),
				getContextBreakdown: () => computeSessionContextBreakdownWithSavings(record.session),
				runEphemeralTurn: args => record.session.runEphemeralTurn(args),
				compact: instructionsOrOptions => runExtensionCompact(record.session, instructionsOrOptions),
			},
			{
				getContextUsage: () => record.session.getContextUsage(),
				waitForIdle: () => record.session.agent.waitForIdle(),
				newSession: options =>
					this.#withGoalSessionChange(
						record,
						async () => {
							const success = await record.session.newSession({ parentSession: options?.parentSession });
							if (success && options?.setup) {
								await options.setup(record.session.sessionManager);
							}
							return { cancelled: !success };
						},
						{ detachesRun: true },
					),
				branch: entryId =>
					this.#withGoalSessionChange(
						record,
						async () => {
							const result = await record.session.branch(entryId);
							return { cancelled: result.cancelled };
						},
						{ detachesRun: false },
					),
				navigateTree: (targetId, options) =>
					this.#withGoalSessionChange(
						record,
						async () => {
							const result = await record.session.navigateTree(targetId, { summarize: options?.summarize });
							return { cancelled: result.cancelled };
						},
						{ detachesRun: false },
					),
				switchSession: sessionPath =>
					this.#withGoalSessionChange(
						record,
						async () => {
							const success = await record.session.switchSession(sessionPath);
							return { cancelled: !success };
						},
						{ detachesRun: true },
					),
				reload: async () => {
					await this.#withGoalSessionChange(
						record,
						async () => {
							await record.session.reload();
							return { cancelled: false };
						},
						{ detachesRun: true },
					);
				},
				compact: instructionsOrOptions => runExtensionCompact(record.session, instructionsOrOptions),
			},
			uiContext,
			"rpc",
		);
		await extensionRunner.emit({ type: "session_start" });
		record.extensionsConfigured = true;
	}

	async #configureMcpServers(record: ManagedSessionRecord, servers: McpServer[]): Promise<void> {
		if (record.mcpManager) {
			const previous = record.mcpManager;
			record.mcpManager = undefined;
			record.session.setHostMcpManager(undefined);
			await previous.disconnectAll();
		}
		// Drain any in-flight refresh queued by a previous configuration: a refresh
		// that already passed its manager guard could otherwise finish applying a
		// stale tool set after this reconfiguration installs the new one.
		await record.mcpRefreshChain;
		record.mcpRefreshChain = undefined;
		const configs: MCPConfigMap = {};
		const sources: MCPSourceMap = {};
		// `mcp.acpServers` opts named on-disk servers into ACP sessions for hosts that cannot pass
		// them (#16783). Normal discovery resolves them, so `enabled: false`, `disabledServers` and
		// `mcp.enableProjectConfig` still apply; a client-declared server of the same name wins below.
		// The session's own allow-list (`mcp.allowedServers`, `--only-mcp`) still bounds them.
		const allowed = cfgMcpAllowedServers.get(record.session.settings);
		const acpServerNames = cfgMcpAcpServers
			.get(record.session.settings)
			.filter(name => allowed.length === 0 || allowed.includes(name));
		if (acpServerNames.length > 0) {
			const discovered = await loadAllMCPConfigs(record.session.sessionManager.getCwd(), {
				enableProjectConfig: cfgMcpEnableProjectConfig.get(record.session.settings),
				allowedServers: acpServerNames,
				// A server named here is wanted as MCP: never swap it for the native Exa integration.
				filterExa: false,
			});
			Object.assign(configs, discovered.configs);
			Object.assign(sources, discovered.sources);
		}
		for (const server of servers) {
			configs[server.name] = this.#toMcpConfig(server);
			sources[server.name] = {
				provider: "acp",
				providerName: "ACP Client",
				path: `acp://${server.name}`,
				level: "project",
			};
		}
		if (Object.keys(configs).length === 0) {
			record.mcpManager = undefined;
			record.session.setHostMcpManager(undefined);
			await record.session.refreshMCPTools([]);
			return;
		}

		const manager = new MCPManager(record.session.sessionManager.getCwd());
		// `/mcp reauth` writes url-keyed credential rows; without the session's
		// auth storage the manager cannot resolve them on reconnect and a
		// successful reauthorization would leave the live server disconnected.
		manager.setAuthStorage(record.session.modelRegistry.authStorage);
		// MCP servers connect and reconnect independently, so `onToolsChanged` can fire
		// several times back to back. Each firing is chained onto `record.mcpRefreshChain`
		// so refreshes apply in order, and each one re-reads `manager.getTools()` at the
		// time it actually runs rather than the snapshot from when it was queued — so a
		// refresh can never apply a stale, smaller tool set after a newer one already landed.
		// The returned promise propagates failures (a session-level
		// `refreshMCPTools` rejection still fails setup); the stored chain
		// swallows them after logging so background firings only warn and the
		// chain never rejects. Connection failures do NOT fail setup — see
		// below: the record keeps the manager so `/mcp reauth` can recover.
		const enqueueMcpToolsRefresh = (): Promise<void> => {
			const run = (record.mcpRefreshChain ?? Promise.resolve()).then(async () => {
				if (record.mcpManager !== manager) return;
				await record.session.refreshMCPTools(manager.getTools());
			});
			record.mcpRefreshChain = run.catch(error => {
				logger.warn("ACP MCP tool refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
			return run;
		};
		manager.setOnToolsChanged(() => {
			// Failures are logged once via the stored chain's catch above.
			enqueueMcpToolsRefresh().catch(() => {});
		});
		// Honor the user's startup window like the interactive path does
		// (`sdk.ts`); `OMP_MCP_STARTUP_TIMEOUT_MS` still takes precedence.
		const result = await manager.connectServers(
			configs,
			sources,
			undefined,
			cfgMcpStartupTimeoutMs.get(record.session.settings),
		);
		// A client-declared server whose initial connect fails (e.g. an expired
		// client-owned bearer answering 401 inside the startup window) must not
		// abort session creation: the record keeps the manager with the failed
		// definition, `/mcp reauth <name>` resolves it from the manager and the
		// reconnect hook retries with the fresh credential. The client is told
		// through a chunk instead of the session refusing to load.
		record.mcpManager = manager;
		record.session.setHostMcpManager(manager);
		await enqueueMcpToolsRefresh();
		// The failure chunk is queued, not sent: `#configureMcpServers` runs
		// inside `#registerPreparedSession`, before the newSession/loadSession
		// response has given the client this session id — a notification now
		// would be dropped as "unknown session" by clients like Zed (the same
		// race `#scheduleBootstrapUpdates` guards). `#emitBootstrapUpdates`
		// drains the queue behind that guard.
		for (const [name, message] of result.errors) {
			const type = configs[name]?.type;
			record.pendingMcpStartupChunks.push({ name, message, oauthCapable: type === "http" || type === "sse" });
		}
	}

	#toMcpConfig(server: McpServer): MCPServerConfig {
		if ("command" in server) {
			return {
				type: "stdio",
				command: server.command,
				args: server.args,
				env: this.#toNameValueMap(server.env),
			};
		}
		if (server.type === "http") {
			return {
				type: "http",
				url: server.url,
				headers: this.#toNameValueMap(server.headers),
			};
		}
		if (server.type === "sse") {
			return {
				type: "sse",
				url: server.url,
				headers: this.#toNameValueMap(server.headers),
			};
		}
		// The experimental ACP-channel transport (`type: "acp"`) is not advertised in
		// `mcpCapabilities`, so a spec-compliant client never sends it; reject defensively.
		throw new Error(`Unsupported MCP server transport: ${server.type}`);
	}

	#toNameValueMap(values: Array<{ name: string; value: string }>): { [name: string]: string } {
		const mapped: { [name: string]: string } = {};
		for (const value of values) {
			mapped[value.name] = value.value;
		}
		return mapped;
	}

	async #closeManagedSession(sessionId: string, record: ManagedSessionRecord): Promise<void> {
		record.closedError ??= RequestError.sessionNotFound(sessionId);
		await this.#serialize(`thread:${sessionId}`, () =>
			this.#serialize(`session:${record.session.sessionId}`, async () => {
				if (this.#sessions.get(sessionId) !== record) return;
				this.#sessions.delete(sessionId);
				await this.#cancelPromptForClose(record);
				await this.#disposeSessionRecord(record);
			}),
		);
	}

	async #cancelPromptForClose(record: ManagedSessionRecord, reason: string = USER_INTERRUPT_LABEL): Promise<void> {
		const promptTurn = record.promptTurn;
		if (!isPromptTurnInFlight(promptTurn)) {
			return;
		}
		const cleanup = promptTurn.cleanup ?? this.#beginCancelCleanup(record, promptTurn, reason);
		try {
			await cleanup;
		} catch (error) {
			logger.warn("Failed to abort ACP prompt during session close", { error });
		}
	}

	async #disposeSessionRecord(record: ManagedSessionRecord, reason?: postmortem.Reason): Promise<void> {
		record.goalController.stopForHostAbort();
		record.lifetimeUnsubscribe?.();
		record.commandMetadataUnsubscribe?.();
		record.pendingLifetimeNotifications = undefined;
		if (record.mcpManager) {
			const previous = record.mcpManager;
			record.mcpManager = undefined;
			record.session.setHostMcpManager(undefined);
			try {
				await previous.disconnectAll();
			} catch (error) {
				logger.warn("Failed to disconnect ACP MCP servers", { error });
			}
		}
		try {
			await record.session.dispose({ reason });
		} catch (error) {
			logger.warn("Failed to dispose ACP session", { error });
		}
	}

	async #disposeStandaloneSession(session: AgentSession, reason?: postmortem.Reason): Promise<void> {
		try {
			await session.dispose({ reason });
		} catch (error) {
			logger.warn("Failed to dispose ACP session", { error });
		}
	}

	/** Dispose every session owned by this ACP connection and await persisted teardown. */
	async dispose(reason?: postmortem.Reason): Promise<void> {
		if (this.#disposePromise) {
			await this.#disposePromise;
			return;
		}

		this.#disposePromise = (async () => {
			const records = Array.from(this.#sessions.entries());
			this.#sessions.clear();
			const abortReason = cutsTurnOff(reason) ? INTERRUPTED_TURN_ERROR : USER_INTERRUPT_LABEL;
			await Promise.all(
				records.map(async ([sessionId, record]) => {
					try {
						record.closedError ??= RequestError.sessionNotFound(sessionId);
						await this.#cancelPromptForClose(record, abortReason);
						await this.#disposeSessionRecord(record, reason);
					} catch (error) {
						logger.warn("Failed to clean up ACP session", { acpSessionId: sessionId, error });
					}
				}),
			);

			const initialSession = this.#initialSession;
			this.#initialSession = undefined;
			if (initialSession) {
				await this.#disposeStandaloneSession(initialSession, reason);
			}
		})();

		await this.#disposePromise;
	}
}
