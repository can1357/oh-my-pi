/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur (message frames stamped with `messageId`)
 * - Prompt completion: one `prompt_result` per accepted prompt, correlated by the command `id`
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentMessage, agentPauseGate, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { OAuthError } from "@oh-my-pi/pi-ai/error";
import { getOAuthProviders, isLoginListed } from "@oh-my-pi/pi-ai/oauth";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { $env, isRecord, logger, Snowflake, stringifyJsonLine, toError } from "@oh-my-pi/pi-utils";
import { modelPresetsState } from "../../config/model-presets";
import { COMPUTER_PRELUDE } from "../../eval/mentionable-preludes";
import {
	type ExtensionAskDialogQuestion,
	type ExtensionAskDialogResult,
	type ExtensionAskDialogSubmitResult,
	type ExtensionFormDialogResult,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	type ExtensionUISelectItem,
	type ExtensionWidgetOptions,
	getExtensionUISelectOptionLabel,
	timedOutAskDialogResult,
} from "../../extensibility/extensions";
import {
	type BuiltSkillPromptMessage,
	loadSkillPrompt,
	parseSkillInvocation,
	type Skill,
	type SkillPromptInput,
	type SkillRediscoverySource,
} from "../../extensibility/skills";
import {
	choiceValue,
	defaultFormData,
	type HtmlFormData,
	type HtmlFormValue,
	isArrayChoice,
	textValue,
} from "../../tools/html-form/data";
import { type ChoiceField, type HtmlForm, parseHtmlForm, type TextField } from "../../tools/html-form/parse";
import { sendOperatorMessage } from "../../registry/agent-chat";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import {
	type WordCompletionEngine,
	type WordCompletionMethod,
	type WordCompletionQuery,
	wordCompletionQuery,
} from "../view-model/prompt/word-completion";
import { requestTextPrediction, textPredictionBackend } from "../../predict/client";
import { listLocalFiles } from "../../internal-urls";
import { sessionLocalProtocolOptions } from "../../internal-urls/context";
import { resolveLocalEditorTarget } from "../local-file-editor";
import { type AgentSession, type NavigateTreeResult, SessionBusyError } from "../../session/agent-session";
import { computeSessionContextCategories } from "../../session/context-view";
import { listForgeItems } from "../../tools/forge-items";
import { ForgeCliError } from "../../utils/forge-cli";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { agentMesh } from "../../irc/mesh";
import { disposeLocalMcpHost } from "../../mcp/host/local";
import type { MCPManager } from "../../mcp/manager";
import { reconnectMcpManagerServer } from "../../mcp/oauth-reauth";
import type { RestoredQueuedMessage } from "../../session/agent-session-types";
import { CACHE_WARMING_MODES } from "../../session/cache-warmer";
import { saveLocalHandoff } from "../../session/compaction/local-handoff";
import { cfgExtendedContext } from "../../session/context-settings";
import type { NewSessionOptions } from "../../session/session-entries";
import { cfgPowerSleepPrevention, SLEEP_PREVENTION_MODES } from "../../session/settings";
import {
	assertSessionIdFormat,
	findMostRecentNonEmptySession,
	findRecentSessionContinuation,
	resolveResumeTarget,
} from "../../session/session-listing";
import { probeSessionLeases } from "../../session/session-storage";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { createSkillPromptMessage } from "../skill-command";
import { executeAcpBuiltinSlashCommand } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands } from "../../slash-commands/available-commands";
import type { SlashCommandHostFeature } from "../../slash-commands/types";
import { listLogoutAccounts, logoutCredential } from "../../slash-commands/helpers/logout";
import { cfgSttEnabled } from "../../stt/settings";
import { isDictationAvailable } from "../../stt/stt-controller";
import { canTurnThinkingOff } from "../../thinking/levels";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import type { EventBus } from "../../utils/event-bus";
import { RpcEntriesCursorError, selectRpcEntries } from "./rpc-compat";
import { calculateTokensPerSecond } from "../../utils/token-rate";
import {
	formatPersistenceDurabilityFailure,
	formatPersistenceFailure,
	formatPersistenceNotice,
	writeStderrLineFlushed,
} from "../persistence-failure";
import { initializeExtensions } from "../runtime-init";
import { cfgBtwInject, cfgContinueShortcuts, cfgSpellingAutocomplete } from "../settings";
import { isRpcHostToolResult, isRpcHostToolUpdate, RpcHostToolBridge } from "./host-tools";
import { isRpcHostUriResult, RpcHostUriBridge } from "./host-uris";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameEncoder } from "./rpc-frame";
import { claimRpcInput, readRpcInputFrames } from "./rpc-input";
import { pageRpcMessages, RPC_MESSAGES_PAGE_BUSY_ERROR, RpcMessagesPageError } from "./rpc-messages";
import { RpcBtwController } from "./rpc-btw";
import { TanCommandController } from "../controllers/tan-command-controller";
import { RpcGoalController } from "./rpc-goal";
import { RpcLoopController } from "./rpc-loop";
import { RpcPlanController } from "./rpc-plan";
import { DEFAULT_MODEL_PICKER_LIMIT, RpcModelPicker } from "./rpc-model-picker";
import { RpcDictationBridge, type RpcDictationControllerFactory } from "./rpc-dictation";
import { RpcLiveBridge, type RpcLiveSessionFactory } from "./rpc-live";
import { RpcOutputWriter, streamDeltaOf } from "./rpc-output";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	type RpcPromptTicket,
	watchAndReportPromptResult,
} from "./rpc-prompt-results";
import { RpcSessionEventForwarder } from "./rpc-session-events";
import { RpcSessionSettleWatcher, watchedScheduledTurnProbe } from "./rpc-session-settle";
import {
	RpcSubagentRegistry,
	readRpcSubagentTranscript,
	resolveOwnedLiveSubagent,
	resolveOwnedRunningSubagent,
} from "./rpc-subagents";
import type {
	RpcAbortAndRestoreQueueResult,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcExtensionUISelectOptionDetail,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolDefinition,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriResult,
	RpcOpenSessionResult,
	RpcRemoveQueuedMessageResult,
	RpcResponse,
	RpcSessionState,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ExtensionTheme } from "../../extensibility/extensions/render-types";
import { extensionTheme } from "../../ui/extensions/render-output";

const INVALID_TEXT_CURSOR_ERROR = "cursor must be an integer UTF-16 offset within text";

function isTextCursor(text: unknown, cursor: unknown): text is string {
	return (
		typeof text === "string" &&
		typeof cursor === "number" &&
		Number.isInteger(cursor) &&
		cursor >= 0 &&
		cursor <= text.length
	);
}

/**
 * Composer ghost-text query at a UTF-16 cursor offset, gated like the TUI
 * editor's: only at the end of a line, and only for a prose word.
 */
function wordQueryAt(text: string, cursor: number): WordCompletionQuery | undefined {
	if (cursor < text.length && text[cursor] !== "\n") return undefined;
	const lines = text.split("\n");
	let cursorLine = 0;
	let lineStart = 0;
	while (lineStart + lines[cursorLine]!.length < cursor) lineStart += lines[cursorLine++]!.length + 1;
	return wordCompletionQuery(lines, cursorLine, cursor - lineStart);
}

interface QueuedWordPrediction {
	engine: WordCompletionEngine;
	query: WordCompletionQuery;
	resolve(suffix: string | null): void;
	reject(error: unknown): void;
}

/**
 * `predict_word` answers for one RPC session, with the TUI provider's flow
 * control: one engine request in flight, and a newer request replaces the one
 * waiting behind it (the replaced request answers `null`), so a burst of
 * typing costs the shared daemon at most two inferences.
 */
export class RpcWordPredictor {
	#busy = false;
	#queued: QueuedWordPrediction | undefined;
	readonly #request: typeof requestTextPrediction;

	/** `request` is a test seam. */
	constructor(request: typeof requestTextPrediction = requestTextPrediction) {
		this.#request = request;
	}

	/**
	 * Ghost-text suffix for the word ending at `cursor`, or `null` when the
	 * engine is off, nothing applies, or a newer request superseded this one.
	 * Rejects when the prediction daemon cannot answer.
	 */
	predict(method: WordCompletionMethod, text: string, cursor: number): Promise<string | null> {
		if (method === "off") return Promise.resolve(null);
		const query = wordQueryAt(text, cursor);
		if (!query) return Promise.resolve(null);
		if (!this.#busy) return this.#run(method, query);
		this.#queued?.resolve(null);
		const { promise, resolve, reject } = Promise.withResolvers<string | null>();
		this.#queued = { engine: method, query, resolve, reject };
		return promise;
	}

	async #run(engine: WordCompletionEngine, query: WordCompletionQuery): Promise<string | null> {
		this.#busy = true;
		try {
			const { suggestion } = await this.#request(engine, query.before, query.prefix);
			return suggestion?.suffix || null;
		} finally {
			this.#busy = false;
			const next = this.#queued;
			this.#queued = undefined;
			if (next) void this.#run(next.engine, next.query).then(next.resolve, next.reject);
		}
	}
}

// Re-export types for consumers
export type * from "./rpc-types";

export type PendingExtensionRequest = {
	resolve: (response: RpcExtensionUIResponse) => void;
	reject: (error: Error) => void;
};

/** Pending extension UI request map that can fail closed when the RPC client disconnects. */
export class RpcPendingExtensionRequests extends Map<string, PendingExtensionRequest> {
	#closedError: Error | undefined;

	override set(id: string, request: PendingExtensionRequest): this {
		if (this.#closedError) {
			request.reject(this.#closedError);
			return this;
		}
		return super.set(id, request);
	}

	/** Reject every active and future extension UI request. */
	rejectAll(message: string): void {
		if (!this.#closedError) this.#closedError = new Error(message);
		const requests = Array.from(this.values());
		this.clear();
		for (const request of requests) {
			request.reject(this.#closedError);
		}
	}
}

type RpcOutput = (
	obj:
		| RpcResponse
		| RpcExtensionUIRequest
		| RpcHostToolCallRequest
		| RpcHostToolCancelRequest
		| RpcHostUriRequest
		| RpcHostUriCancelRequest
		| object,
) => void;

/** A session-changing command, with `switch_session` resolved to the file it opens. */
export type RpcSessionChangeCommand =
	| Extract<RpcCommand, { type: "new_session" } | { type: "branch" } | { type: "fork" }>
	| (Extract<RpcCommand, { type: "switch_session" }> & { sessionPath: string });

export type RpcQueueModeCommand = Extract<
	RpcCommand,
	{ type: "set_steering_mode" } | { type: "set_follow_up_mode" } | { type: "set_interrupt_mode" }
>;

export type RpcSessionChangeResult =
	| { type: "new_session"; data: { cancelled: boolean } }
	| { type: "switch_session"; data: { cancelled: boolean } }
	| { type: "branch"; data: { text: string; cancelled: boolean } }
	| { type: "fork"; data: { cancelled: boolean } };

export type RpcSessionChangeSession = Pick<AgentSession, "newSession" | "switchSession" | "branch" | "fork">;

export type RpcSkillCommandSession = Pick<
	AgentSession,
	"buildUserSkillPrompt" | "renderUserSkillPrompt" | "promptCustomMessage" | "skills" | "skillsSettings"
> &
	SkillRediscoverySource;
export type RpcSkillCommandResult = { agentInvoked: true };

export interface RpcSkillInvocation extends SkillPromptInput {
	skill: Skill;
}

/**
 * Fast in-memory pre-check for a skill invocation: settings gate, text shape,
 * and skill lookup. Returns null when the message is not a runnable skill
 * command. Performs no I/O — safe to run on the RPC serial queue.
 */
export function resolveRpcSkillInvocation(session: RpcSkillCommandSession, text: string): RpcSkillInvocation | null {
	if (!session.skillsSettings?.enableSkillCommands) return null;
	const parsed = parseSkillInvocation(text, [text]);
	if (!parsed) return null;
	const { name, ...input } = parsed;
	const skill = session.skills.find(candidate => candidate.name === name);
	return skill ? { skill, ...input } : null;
}

/**
 * Slow half of a skill invocation: builds the skill prompt message (file I/O)
 * and dispatches it through the full prompt pipeline (usage preflight,
 * compaction checks, provider calls). Resolves once the turn is scheduled.
 * Must not run on the RPC serial queue's response path — register it with
 * watchAndReportPromptResult and answer the command once it is admitted.
 */
export async function runRpcSkillCommand(
	session: RpcSkillCommandSession,
	invocation: RpcSkillInvocation,
	streamingBehavior: "steer" | "followUp" = "steer",
	prebuilt?: BuiltSkillPromptMessage,
	onPromptAdmitted?: () => void,
	images?: ImageContent[],
	onPromptQueued?: (queued: readonly AgentMessage[]) => void,
): Promise<boolean> {
	const built = prebuilt ?? (await session.buildUserSkillPrompt(invocation.skill, invocation));
	return session.promptCustomMessage(createSkillPromptMessage(built, images), {
		streamingBehavior,
		queueChipText: built.details.prompt,
		onPromptAdmitted,
		onPromptQueued,
		throwOnDrop: true,
	});
}

/**
 * Builds a skill prompt: reads the skill file, then renders it. Rendering authorizes model tags, which can write a
 * model alias to the current transcript, so it runs only while `isCurrent` still holds.
 *
 * @param session the session whose skill and transcript are used
 * @param invocation the resolved `/skill:` invocation
 * @param isCurrent tells whether the submission is still wanted; omitted means always
 * @returns the built prompt, or `"cancelled"` when `isCurrent` turned false while building
 */
export async function buildRpcSkillPrompt(
	session: RpcSkillCommandSession,
	invocation: RpcSkillInvocation,
	isCurrent?: () => boolean | Promise<boolean>,
): Promise<BuiltSkillPromptMessage | "cancelled"> {
	const loaded = await loadSkillPrompt(invocation.skill, session);
	if (isCurrent && !(await isCurrent())) return "cancelled";
	const built = await session.renderUserSkillPrompt(loaded.skill, invocation, loaded.body);
	if (isCurrent && !(await isCurrent())) return "cancelled";
	return built;
}

/**
 * Skill branch of the `prompt` command: resolves the invocation cheaply, then
 * registers the slow dispatch with watchAndReportPromptResult and awaits
 * admission (or completion, for a message that settles without ever being
 * admitted) before answering. The caller still does not wait for the full
 * dispatch pipeline — building the skill prompt and running it (usage
 * preflight, compaction, provider calls) can outlast any client's prompt
 * timeout under provider stress; only queue admission gates the response.
 *
 * @returns `null` for a non-skill message, `"cancelled"` when `isCurrent`
 *   reports the submission was invalidated while the skill file was read.
 */
export async function dispatchRpcSkillPrompt(input: {
	ticket: RpcPromptTicket;
	session: RpcSkillCommandSession;
	message: string;
	streamingBehavior: "steer" | "followUp" | undefined;
	results: RpcPromptResults;
	onError: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
	images?: ImageContent[];
	isCurrent?: () => boolean | Promise<boolean>;
	/** Lets a loop waiting for its prompt take this skill invocation (see `RpcLoopController.capture`). */
	loopCapture?: (
		text: string,
		start: (onReachedAgent: () => void, giveBack: () => void) => Promise<boolean>,
	) => Promise<boolean>;
}): Promise<RpcSkillCommandResult | "cancelled" | null> {
	const invocation = resolveRpcSkillInvocation(input.session, input.message);
	if (!invocation) return null;
	// Read the skill before acknowledging the command so a missing SKILL.md
	// still fails immediately (a stale one is read from its rediscovered
	// replacement first). Rendering (and authorizing model tags) happens
	// only after the in-flight submission survives the currentness check.
	const built = await buildRpcSkillPrompt(input.session, invocation, input.isCurrent);
	if (built === "cancelled") return "cancelled";
	// A drop or failure before admission still resolves this wait: the watcher
	// reports it separately as a prompt_result.
	await watchAndReportPromptResult({
		ticket: input.ticket,
		startPrompt: onPromptAdmitted => {
			// A skill prompt always goes to the model, so it reaches the agent when it is admitted.
			const start = (onReachedAgent?: () => void, giveBack?: () => void) =>
				runRpcSkillCommand(
					input.session,
					invocation,
					input.streamingBehavior ?? "steer",
					built,
					() => {
						onReachedAgent?.();
						onPromptAdmitted();
					},
					input.images,
					queued => input.results.queued(input.ticket, queued, giveBack),
				);
			return input.loopCapture ? input.loopCapture(input.message, start) : start();
		},
		results: input.results,
		onError: input.onError,
		extensionUserMessageTracker: input.extensionUserMessageTracker,
	});
	return { agentInvoked: true };
}

export async function tryRunRpcSkillCommand(
	session: RpcSkillCommandSession,
	text: string,
	streamingBehavior: "steer" | "followUp" = "steer",
	images?: ImageContent[],
): Promise<RpcSkillCommandResult | false> {
	const invocation = resolveRpcSkillInvocation(session, text);
	if (!invocation) return false;
	await runRpcSkillCommand(session, invocation, streamingBehavior, undefined, undefined, images);
	return { agentInvoked: true };
}

/**
 * Dependencies for {@link dispatchRpcInputFrame}. Provided by the RPC mode
 * entrypoint; broken out so tests can drive the input loop with stubs.
 */
export interface RpcInputFrameDeps {
	handleCommand: (command: RpcCommand) => Promise<RpcResponse>;
	output: RpcOutput;
	errorResponse: (id: string | undefined, command: string, message: string) => RpcResponse;
	trackBackgroundTask?: (task: Promise<void>) => void;
	pendingExtensionRequests: Map<string, PendingExtensionRequest>;
	onHostToolResult: (frame: RpcHostToolResult) => void;
	onHostToolUpdate: (frame: RpcHostToolUpdate) => void;
	onHostUriResult: (frame: RpcHostUriResult) => void;
}

/**
 * Structural guard for a well-formed extension UI response frame. Mirrors the
 * shape declared in {@link RpcExtensionUIResponse} — a truthy record with
 * `type === "extension_ui_response"` and a string `id`. Payload variants (value,
 * confirmed, cancelled) are validated at the read site.
 */
function isRpcExtensionUIResponse(value: unknown): value is RpcExtensionUIResponse {
	if (!isRecord(value)) return false;
	return value.type === "extension_ui_response" && typeof value.id === "string";
}

/** Dispatch side-channel frames that must overtake the serialized command queue. */
export function dispatchRpcControlFrame(parsed: unknown, deps: RpcInputFrameDeps): boolean {
	if (isRpcExtensionUIResponse(parsed)) {
		const pending = deps.pendingExtensionRequests.get(parsed.id);
		if (pending) pending.resolve(parsed);
		return true;
	}

	if (isRpcHostToolResult(parsed)) {
		deps.onHostToolResult(parsed);
		return true;
	}

	if (isRpcHostToolUpdate(parsed)) {
		deps.onHostToolUpdate(parsed);
		return true;
	}

	if (isRpcHostUriResult(parsed)) {
		deps.onHostUriResult(parsed);
		return true;
	}

	return false;
}

/**
 * Commands that skip the serial queue entirely; see {@link dispatchRpcInputFrame}.
 * (`prompt`, `steer_subagent`, and `handoff` also run in the background, but start through
 * the serial tail.) `btw_cancel` is synchronous and must overtake a `btw` still
 * starting or a long serial command; `abort_branch_summary` likewise overtakes
 * the `navigate_tree` whose summary it stops.
 * A Set, not a Record: `type` is untrusted input and must not hit prototype keys.
 */
const BACKGROUND_COMMANDS: ReadonlySet<string> = new Set<RpcCommand["type"]>([
	"bash",
	"predict_word",
	"get_forge_items",
	"live_start",
	"live_connect",
	"btw_cancel",
	"abort_branch_summary",
	"set_paused",
]);

/**
 * Dispatch a single parsed frame from the RPC input stream.
 *
 * `bash`, `predict_word`, `prompt`, `steer_subagent`, and `handoff` are dispatched in the
 * background so the caller can keep reading subsequent frames while one is
 * still settling: a `bash` command can run for a long time, and a `prompt`
 * command's response is held until the message is admitted, which can span
 * real wall-clock time (image normalization, a vision-model description call).
 * `steer_subagent` likewise holds its response until the subagent accepts the
 * message, which for a subagent between turns includes its whole
 * pre-`agent_start` setup. Backgrounding them lets a client send `abort_bash`
 * while a shell command runs, or `abort` (and `steer`/`follow_up`/`get_state`)
 * while a `prompt` or `steer_subagent` is still admitting. `predict_word` is
 * backgrounded too, so a cold prediction engine never stalls the command queue
 * behind a keystroke, and `get_forge_items` because it waits for the network. `live_start`, `live_connect` and `dictation_start` respond only once
 * connected or recording, so they are backgrounded and their stop commands can cancel them.
 * `handoff` leaves the queue free for steering and `abort` while its compaction is preparing.
 * `resume` and `abort_and_deliver_queue` wait behind earlier user input, so they run in the background like `prompt`.
 * `set_paused` overtakes the queue, so a command waiting for a paused agent can never hold back the resume.
 * Response correlation is preserved via each command's `id`; ordering across
 * concurrent commands is not guaranteed and clients MUST match on `id`.
 *
 * @returns `undefined` when the frame was routed to a side-channel handler
 *   (extension UI response, host tool/URI frames) or dispatched in the
 *   background. Otherwise a promise that
 *   resolves once the response for the command has been emitted via `output`.
 *   Errors from `handleCommand` on a command dispatched inline propagate; the
 *   caller is expected to wrap them.
 */
export function dispatchRpcInputFrame(parsed: unknown, deps: RpcInputFrameDeps): Promise<void> | undefined {
	if (dispatchRpcControlFrame(parsed, deps)) return undefined;
	// Regular RPC command. The transport contract states each remaining frame
	// is an {@link RpcCommand}; `handleCommand`'s `default` arm surfaces
	// unknown discriminants as an error response, so we do not shape-check
	// the union here.
	const command = parsed as RpcCommand;

	// `bash` can run for a long time, and `prompt`'s response is held until
	// admission (see PromptOptions.onPromptAdmitted), which can likewise span
	// real wall-clock time; `steer_subagent` waits for the subagent to accept.
	// Dispatch them in the background so a subsequent frame — `abort_bash` for
	// a running `bash`, or `abort`/`steer`/`follow_up`/`get_state` for an
	// admitting `prompt` — can be read and handled without waiting for the
	// earlier command to finish on its own. `predict_word` is backgrounded so a
	// cold prediction engine never stalls the command queue behind a keystroke.
	// The response is emitted when `handleCommand` resolves; clients correlate
	// via `command.id`.
	if (
		BACKGROUND_COMMANDS.has(command.type) ||
		command.type === "prompt" ||
		command.type === "steer" ||
		command.type === "resume" ||
		command.type === "abort_and_deliver_queue" ||
		command.type === "dictation_start" ||
		command.type === "follow_up" ||
		command.type === "steer_subagent" ||
		command.type === "handoff"
	) {
		const task = (async () => {
			try {
				deps.output(await deps.handleCommand(command));
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				deps.output(deps.errorResponse(command.id, command.type, message));
			}
		})();
		deps.trackBackgroundTask?.(task);
		return undefined;
	}

	return (async () => {
		deps.output(await deps.handleCommand(command));
	})();
}

const USER_INPUT_TYPES: Record<string, true> = {
	prompt: true,
	steer: true,
	follow_up: true,
	abort_and_prompt: true,
	abort_and_deliver_queue: true,
	resume: true,
};

const SESSION_CHANGE_TYPES: Record<string, true> = {
	clear_context: true,
	new_session: true,
	switch_session: true,
	branch: true,
	fork: true,
	open_session: true,
};

/**
 * Orders user input and decides whether an accepted frame is still wanted.
 *
 * Every user-input, abort and session-change frame gets a sequence number when it
 * is accepted (read from stdin), not when its handler runs. An abort invalidates
 * input accepted before it immediately. A session change invalidates input accepted
 * before the change frame, and only once the change succeeds: a vetoed change keeps
 * that input, and input pipelined after the change still runs in the new session.
 */
export class RpcUserInputGate {
	#tail: Promise<void> = Promise.resolve();
	#sequence = 0;
	#validFrom = 0;
	#acceptedAt = new WeakMap<object, number>();

	/** Call from {@link RpcInputDispatcher.dispatch} before the handler is queued. */
	accept(command: RpcCommand): void {
		const isAbort =
			command.type === "abort" || command.type === "abort_and_prompt" || command.type === "abort_and_restore_queue";
		if (
			!isAbort &&
			!Object.hasOwn(USER_INPUT_TYPES, command.type) &&
			!Object.hasOwn(SESSION_CHANGE_TYPES, command.type)
		) {
			return;
		}
		const sequence = ++this.#sequence;
		this.#acceptedAt.set(command, sequence);
		if (isAbort) this.#validFrom = sequence;
	}

	/** A session change succeeded: invalidate input accepted before its frame. */
	commitSessionChange(command: RpcCommand): void {
		const sequence = this.#acceptedAt.get(command);
		if (sequence !== undefined && sequence > this.#validFrom) this.#validFrom = sequence;
	}

	/** False when an abort, or a successful session change, accepted after this frame invalidated it. */
	isCurrent(command: RpcCommand): boolean {
		const sequence = this.#acceptedAt.get(command);
		return sequence !== undefined && sequence >= this.#validFrom;
	}

	/** Run user-input work in accept order. The tail releases when `work` settles, not when a model turn ends. */
	enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(work, work);
		this.#tail = run.then(
			() => {},
			() => {},
		);
		return run;
	}
}

/** Starts prompts, steers, follow-ups, `steer_subagent` and `handoff` after earlier ordinary commands, without
 * awaiting admission. Control frames, `bash` and `predict_word` dispatch immediately (see
 * dispatchRpcInputFrame). `acceptInput` runs synchronously in {@link dispatch}, before the
 * handler is queued, so an abort can invalidate a frame that has not started yet. */
export class RpcInputDispatcher {
	#tail: Promise<void> = Promise.resolve();
	#tasks = new Set<Promise<void>>();
	readonly #deps: RpcInputFrameDeps;
	readonly #afterSerialCommand: (() => Promise<void>) | undefined;
	readonly #acceptInput: ((command: RpcCommand) => void) | undefined;

	constructor(options: {
		deps: RpcInputFrameDeps;
		afterSerialCommand?: () => Promise<void>;
		acceptInput?: (command: RpcCommand) => void;
	}) {
		this.#deps = options.deps;
		this.#afterSerialCommand = options.afterSerialCommand;
		this.#acceptInput = options.acceptInput;
	}

	/** Accept a parsed input frame without blocking the stdin reader. */
	dispatch(parsed: unknown): void {
		try {
			if (dispatchRpcControlFrame(parsed, this.#deps)) return;
			const command = parsed as RpcCommand;
			this.#acceptInput?.(command);
			// Bash and predict_word retain their immediate side channel. Prompts,
			// steers, follow-ups, steer_subagent and handoff start through the serial tail,
			// but dispatchRpcInputFrame doesn't await their responses.
			if (BACKGROUND_COMMANDS.has(command.type)) {
				dispatchRpcInputFrame(command, this.#deps);
				return;
			}

			const task = this.#tail.then(
				() => this.#dispatchSerialCommand(command),
				() => this.#dispatchSerialCommand(command),
			);
			this.#tail = task.catch(() => {});
			this.#tasks.add(task);
			void task.finally(() => {
				this.#tasks.delete(task);
			});
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(undefined, "parse", `Failed to parse command: ${message}`));
		}
	}

	/** Await every accepted serial command, including commands queued before EOF. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	async #dispatchSerialCommand(command: RpcCommand): Promise<void> {
		try {
			const awaited = dispatchRpcInputFrame(command, this.#deps);
			if (awaited) await awaited;
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(command.id, command.type, message));
		} finally {
			await this.#afterSerialCommand?.();
		}
	}
}

/**
 * Coordinates deferred shutdown with in-flight background input tasks.
 *
 * `pi.shutdown()` from an extension only *requests* shutdown; the process must
 * not exit while a background-dispatched command (`bash`, `predict_word`,
 * `prompt` or `steer_subagent`, see
 * {@link dispatchRpcInputFrame}) still owes the client a response frame. The
 * coordinator tracks those tasks, re-checks the shutdown request whenever one
 * settles (covering a shutdown requested mid-command with no follow-up client
 * frame), and drains every tracked task before invoking `performShutdown`.
 * The shutdown sequence is latched so concurrent triggers (input loop and
 * settling tasks) run it exactly once.
 */
export class RpcShutdownCoordinator {
	#tasks = new Set<Promise<void>>();
	#shutdown: Promise<void> | undefined;
	readonly #isShutdownRequested: () => boolean;
	readonly #performShutdown: () => Promise<void>;

	constructor(options: { isShutdownRequested: () => boolean; performShutdown: () => Promise<void> }) {
		this.#isShutdownRequested = options.isShutdownRequested;
		this.#performShutdown = options.performShutdown;
	}

	/**
	 * Track a background input task. When it settles it is untracked and the
	 * shutdown request is re-checked, so a deferred shutdown fires even when
	 * no further client frames arrive.
	 */
	track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.finally(() => {
			this.#tasks.delete(task);
			// Fire-and-forget: performShutdown ends the process. Rejections are
			// not expected — hook errors are caught inside extensionRunner.emit,
			// and background tasks catch their own dispatch errors.
			void this.checkShutdownRequested();
		});
	}

	/** Await every tracked task, including tasks tracked while draining. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	/**
	 * If shutdown was requested, drain background tasks (so every owed
	 * response frame is written) before running the shutdown sequence.
	 */
	checkShutdownRequested(): Promise<void> {
		if (!this.#shutdown) {
			if (!this.#isShutdownRequested()) return Promise.resolve();
			this.#shutdown = this.drain().then(() => this.#performShutdown());
		}
		return this.#shutdown;
	}
}

/** UTF-8 JSON-line size of `value`, as compared against `RpcFrameEncoder.maxIntactFrameBytes`. */
function encodedBytes(value: unknown): number {
	return Buffer.byteLength(stringifyJsonLine(value));
}

/**
 * Build the `remove_queued_message` response within `maxBytes`. The message is already removed,
 * so an oversized response must not become a transport-limit error that loses it: its images are
 * omitted instead (`imagesDropped`).
 */
export function fitRemoveQueuedMessageResponse(
	id: string | undefined,
	removed: RestoredQueuedMessage | undefined,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcRemoveQueuedMessageResult): RpcResponse => ({
		id,
		type: "response",
		command: "remove_queued_message",
		success: true,
		data,
	});
	if (!removed?.images) return response({ removed: removed !== undefined });
	const full = response({ removed: true, images: removed.images });
	return encodedBytes(full) <= maxBytes ? full : response({ removed: true, imagesDropped: true });
}

/**
 * Build the `abort_and_restore_queue` response within `maxBytes`. The queue is already withdrawn,
 * so an oversized response must not become a transport-limit error that loses it: images go first
 * (`imagesDropped`, keeping every text), then the newest entries (`truncated`, keeping an
 * oldest-first prefix of steering then follow-ups).
 */
export function fitAbortAndRestoreQueueResponse(
	id: string | undefined,
	restored: RpcAbortAndRestoreQueueResult,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcAbortAndRestoreQueueResult): RpcResponse => ({
		id,
		type: "response",
		command: "abort_and_restore_queue",
		success: true,
		data,
	});
	const full = response(restored);
	if (encodedBytes(full) <= maxBytes) return full;
	const imagesDropped = [...restored.steering, ...restored.followUp].some(entry => entry.images?.length);
	const flags = imagesDropped ? { imagesDropped: true as const } : {};
	const textOnly = {
		steering: restored.steering.map(({ text }) => ({ text })),
		followUp: restored.followUp.map(({ text }) => ({ text })),
	};
	if (imagesDropped) {
		const withoutImages = response({ ...textOnly, ...flags });
		if (encodedBytes(withoutImages) <= maxBytes) return withoutImages;
	}
	const fitted: RpcAbortAndRestoreQueueResult = { steering: [], followUp: [], ...flags, truncated: true };
	// Exact: each entry adds its own JSON plus a comma after the first in its array.
	let remaining = maxBytes - encodedBytes(response(fitted));
	for (const queue of ["steering", "followUp"] as const) {
		for (const entry of textOnly[queue]) {
			const cost = encodedBytes(entry) + (fitted[queue].length > 0 ? 1 : 0);
			if (cost > remaining) return response(fitted);
			fitted[queue].push(entry);
			remaining -= cost;
		}
	}
	return response(fitted);
}

export type RpcSubagentResetRegistry = Pick<RpcSubagentRegistry, "clear">;

/**
 * Handle RPC `cancel_subagent`: hard-kill one of this session's running
 * subagents through the same path as the Agent Hub / collab `kill` command.
 * Aborting the live turn and releasing the registry ref as an `aborted`
 * tombstone settles the owning `task` call (foreground or background) with an
 * aborted result, and disposing the session cancels its nested children.
 *
 * Only ids this session reported as running are reachable (see
 * {@link resolveOwnedLiveSubagent}). Returns `false` (a no-op) for unknown,
 * finished, or already-cancelled subagents so hosts can treat cancelling a
 * vanished subagent as success. Rejects when the tombstone cannot be persisted
 * or the abort fails; the subagent is still detached and disposed.
 */
export async function handleRpcCancelSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
): Promise<boolean> {
	// A running agent without a local session (an extension runs it elsewhere) is stopped by the release alone:
	// its `aborted` tombstone cancels the job that runs it.
	const ref = resolveOwnedRunningSubagent(subagentRegistry, subagentId);
	if (!ref) return false;
	// Captured first: the release detaches it from the ref synchronously.
	const session = ref.session;
	// Start the release first: it publishes the `aborted` tombstone synchronously,
	// so the executor cannot accept the run's result (flipping the ref to idle)
	// while the abort below is still settling. Settle both together so a failed
	// tombstone write is reported here instead of escaping as an unhandled
	// rejection while the abort is pending.
	const [released, aborted] = await Promise.allSettled([
		AgentLifecycleManager.global().release(subagentId, ref, { tombstone: true }),
		session?.abort({ reason: USER_INTERRUPT_LABEL }),
	]);
	if (released.status === "rejected") throw released.reason;
	if (aborted.status === "rejected") throw aborted.reason;
	return released.value;
}

/**
 * Handle RPC `steer_subagent`: send the host's message to a running subagent
 * as its user, the same way Agent Hub chat does: `AgentLifecycleManager.ensureLive`,
 * then `prompt(message, { streamingBehavior: "steer" })` on the subagent's own
 * session. A mid-turn subagent is steered at its next step boundary; one
 * between turns starts its next turn. Because this is `prompt()`, extension,
 * custom and file slash commands run and prompt templates expand as in Agent
 * Hub chat (unlike RPC `steer`, which rejects extension commands). The message
 * is recorded in the subagent's transcript, never attributed to the parent.
 *
 * Only running subagents this session lists in `get_subagents` are reachable
 * (see {@link resolveOwnedRunningSubagent}); one whose result the parent already
 * accepted, or that is idle between turns, is refused. A running local ref holds
 * a live session, so `ensureLive` never revives here; it only cancels an
 * in-flight idle park. A running agent an extension runs elsewhere has no
 * session: the message goes to its extension's `onMessage`, and its refusal is
 * returned as the error.
 *
 * Resolves once the message is accepted: queued into a running turn, or the
 * subagent's new turn started (`agent_start`). A refusal before that —
 * including a prompt dropped by an abort, disposal or usage preflight — is
 * returned as the error; the rest of the turn is not awaited and later
 * failures are logged. Returns an error message, or `undefined` once accepted.
 */
export async function handleRpcSteerSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
	message: string,
): Promise<string | undefined> {
	const notRunning = `Subagent not running: ${subagentId}`;
	// An agent an extension runs elsewhere takes the message through its bus receiver, as Agent Hub chat does.
	if (resolveOwnedRunningSubagent(subagentRegistry, subagentId)?.runsElsewhere) {
		try {
			await sendOperatorMessage(subagentId, message, { lifecycle: AgentLifecycleManager.global() });
			return undefined;
		} catch (err) {
			return `Subagent refused the message: ${err instanceof Error ? err.message : String(err)}`;
		}
	}
	const owned = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (!owned) return notRunning;
	let session: AgentSessionHandle;
	try {
		session = await AgentLifecycleManager.global().ensureLive(subagentId);
	} catch {
		return notRunning;
	}
	// ensureLive awaits; the id may now belong to a different (same-name) agent,
	// or the subagent may have finished in the meantime.
	const current = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (current?.ref !== owned.ref || current.session !== session) return notRunning;

	const accepted = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") accepted.resolve();
	});
	session.prompt(message, { streamingBehavior: "steer", throwOnDrop: true }).then(
		() => accepted.resolve(),
		err => {
			accepted.reject(err);
			logger.warn("steer_subagent message failed", { subagentId, error: String(err) });
		},
	);
	try {
		await accepted.promise;
		return undefined;
	} catch (err) {
		return `Subagent refused the message: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		unsubscribe();
	}
}

/**
 * Watches a session change for the end of the run that was open when it began. A switch that fails after it cancelled
 * the session's jobs has closed that run without an `agent_end` (the run goes idle), even if a `session_switch` hook
 * started another turn that still streams when the change throws.
 */
function watchRunEnd(session: Pick<AgentSession, "subscribeRunState">): { readonly ended: boolean } & Disposable {
	let ended = false;
	const unsubscribe = session.subscribeRunState(state => {
		if (state === "idle") ended = true;
	});
	return {
		get ended() {
			return ended;
		},
		[Symbol.dispose]: unsubscribe,
	};
}

export async function handleRpcSessionChange(
	session: RpcSessionChangeSession,
	command: RpcSessionChangeCommand,
	subagentRegistry?: RpcSubagentResetRegistry,
	requestedModel?: Model,
): Promise<RpcSessionChangeResult> {
	switch (command.type) {
		case "new_session": {
			const options = { parentSession: command.parentSession || undefined, sessionId: command.sessionId };
			const cancelled = !(await session.newSession(options));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "new_session", data: { cancelled } };
		}

		case "switch_session": {
			const options = requestedModel ? { model: requestedModel } : undefined;
			const cancelled = !(await session.switchSession(command.sessionPath, options));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "switch_session", data: { cancelled } };
		}

		case "branch": {
			const result = await session.branch(command.entryId);
			if (!result.cancelled) subagentRegistry?.clear();
			return { type: "branch", data: { text: result.selectedText, cancelled: result.cancelled } };
		}

		case "fork": {
			// RPC forks are snapshots: refuse while work could still write into the transcript.
			// fork() rechecks after its awaits; interactive /fork keeps carrying running bash across.
			const cancelled = !(await session.fork(command.entryId, { requireIdle: true }));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "fork", data: { cancelled } };
		}
	}
	throw new Error("Unsupported RPC session change command");
}

type RpcSessionLookup = Pick<AgentSession["sessionManager"], "getCwd" | "getSessionDir">;

export type RpcOpenSessionSession = Pick<
	AgentSession,
	"newSession" | "switchSession" | "sessionFile" | "messages" | "model" | "setModel"
> & {
	sessionManager: RpcSessionLookup & Pick<AgentSession["sessionManager"], "getSessionId" | "assertSessionIdAvailable">;
};

/** Where `open_session` lands, decided by {@link findRpcOpenSessionTarget} before anything changes. */
export interface RpcOpenSessionTarget {
	/** The saved session to continue; `null` starts `fresh`. */
	resume: string | null;
	/** The active session already is the one to continue or start: opening changes nothing. */
	alreadyOpen: boolean;
	/** The fresh session to start when `resume` is null. */
	fresh?: NewSessionOptions;
}

/**
 * What `open_session` opens, checked before any session change.
 *
 * - `sessionDir` alone: the newest non-empty session there, or a fresh one there — the runtime equivalent of
 *   `--session-dir <dir> --continue`, so a host can bind a pre-spawned process to a conversation it keys by
 *   directory. Like `--continue`, it opens the copy the conversation went on in when that session moved off its
 *   file (see {@link findRecentSessionContinuation}).
 * - `sessionId`: the session with that id, found as `switch_session` finds it (only in `sessionDir` when given),
 *   or a fresh session under that id, in `sessionDir` when given — so a host can key conversations by its own ids.
 *
 * The active session is already open when it is the target, or for `sessionDir` alone, a still-empty fresh session
 * in that directory.
 *
 * @throws Error when the process runs without session persistence (`--no-session`), or neither is given.
 * @throws SessionIdError when `sessionId` is not a lowercase UUID, or no session found carries it but one elsewhere
 *   does (so it cannot be started).
 */
export async function findRpcOpenSessionTarget(
	session: RpcOpenSessionSession,
	params: { sessionDir?: string; sessionId?: string },
): Promise<RpcOpenSessionTarget> {
	if (!session.sessionFile) throw new Error("open_session requires session persistence (omit --no-session)");
	const { sessionId } = params;
	const dir = params.sessionDir === undefined ? undefined : path.resolve(params.sessionDir);
	const current = path.resolve(session.sessionFile);
	if (sessionId === undefined) {
		if (dir === undefined) throw new Error("sessionDir or sessionId is required");
		const recent = await findMostRecentNonEmptySession(dir);
		const resume = recent ? ((await findRecentSessionContinuation(recent))?.session.path ?? recent) : null;
		const alreadyOpen = resume
			? current === path.resolve(resume)
			: path.dirname(current) === dir && session.messages.length === 0;
		return { resume, alreadyOpen, fresh: { sessionDir: dir } };
	}
	assertSessionIdFormat(sessionId);
	const manager = session.sessionManager;
	const resume = (await findSessionFileById(manager, sessionId, dir)) ?? null;
	if (resume) return { resume, alreadyOpen: current === path.resolve(resume) };
	// A session started under this id has no file to find until its first write.
	if (manager.getSessionId() === sessionId) return { resume: null, alreadyOpen: true };
	await manager.assertSessionIdAvailable(sessionId, dir);
	return { resume: null, alreadyOpen: false, fresh: { sessionDir: dir, sessionId } };
}

/**
 * Open the session `target` names (see {@link findRpcOpenSessionTarget}). Reopening the session that is already
 * active is a no-op and does not abort a run.
 *
 * With `model`, the session uses that model instead of its saved one, like an
 * explicit `--model`; otherwise a saved model that cannot be restored fails the
 * switch (see {@link AgentSession.switchSession}).
 */
export async function openRpcSession(
	session: RpcOpenSessionSession,
	target: RpcOpenSessionTarget,
	subagentRegistry?: RpcSubagentResetRegistry,
	model?: Model,
): Promise<RpcOpenSessionResult> {
	const { resume, alreadyOpen } = target;
	let cancelled = false;
	if (!alreadyOpen) {
		cancelled = resume
			? !(await session.switchSession(resume, model ? { model } : undefined))
			: !(await session.newSession(target.fresh));
		if (!cancelled) subagentRegistry?.clear();
	}
	// A resumed session is bound to the model by the switch; an already-open or
	// fresh one selects it as `set_model` would.
	if (!cancelled && model && !routedModelsAreEqual(session.model, model)) await session.setModel(model);
	return {
		cancelled,
		resumed: !cancelled && resume !== null,
		sessionId: session.sessionManager.getSessionId(),
		sessionFile: session.sessionFile,
	};
}

type RpcModelLookupSession = Pick<AgentSession, "getAvailableModels" | "modelRegistry">;

/**
 * The available model with exactly this provider and id. Models missing from
 * the current catalog wait for in-flight background discovery first: on cold
 * start, discovery-backed providers (proxy / ollama / etc.) populate seconds
 * after session ready. Catalog hits skip the wait, so the RPC queue is not
 * stalled behind unrelated discovery.
 */
async function findRpcModel(session: RpcModelLookupSession, provider: string, modelId: string) {
	const find = () => session.getAvailableModels().find(m => m.provider === provider && m.id === modelId);
	const model = find();
	if (model) return model;
	await session.modelRegistry.awaitBackgroundRefresh();
	return find();
}

/**
 * The session file `switch_session` opens: `sessionPath` as given, or the session `sessionId` names, resolved as
 * `--resume <id>` resolves it — in this session's directory first, then every project's — and followed to the copy
 * its conversation went on in.
 * @throws Error unless exactly one of `sessionPath` and `sessionId` is given, or when no session matches `sessionId`.
 */
async function resolveRpcSessionPath(
	sessionManager: RpcSessionLookup,
	command: { sessionPath?: string; sessionId?: string },
): Promise<string> {
	const { sessionPath, sessionId } = command;
	if (sessionPath !== undefined) {
		if (sessionId !== undefined) throw new Error("Give sessionPath or sessionId, not both");
		return sessionPath;
	}
	if (sessionId === undefined) throw new Error("sessionPath or sessionId is required");
	const found = await findSessionFileById(sessionManager, sessionId);
	if (!found) throw new Error(`Session ${JSON.stringify(sessionId)} not found`);
	return found;
}

/**
 * The file of the session `sessionId` names, resolved as `--resume <id>` resolves it and followed to the copy its
 * conversation went on in: only in `sessionDir` when given, else in this session's directory, then every project's.
 */
async function findSessionFileById(
	sessionManager: RpcSessionLookup,
	sessionId: string,
	sessionDir?: string,
): Promise<string | undefined> {
	const target = await resolveResumeTarget(
		sessionId,
		sessionManager.getCwd(),
		sessionDir ?? (sessionManager.getSessionDir() || undefined),
		{ allowGlobalFallback: sessionDir === undefined },
	);
	return target?.session.path;
}

/** The optional `provider`/`modelId` pair of `open_session` or `switch_session`, validated like `set_model`. */
async function resolveRequestedRpcModel(
	session: RpcModelLookupSession,
	command: { provider?: string; modelId?: string },
): Promise<Model | undefined> {
	const { provider, modelId } = command;
	if (provider === undefined && modelId === undefined) return undefined;
	if (provider === undefined || modelId === undefined) throw new Error("provider and modelId must be given together");
	const model = await findRpcModel(session, provider, modelId);
	if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
	return model;
}

function normalizeHostToolDefinitions(tools: RpcHostToolDefinition[]): RpcHostToolDefinition[] {
	return tools.map((tool, index) => {
		const name = typeof tool.name === "string" ? tool.name.trim() : "";
		if (!name) {
			throw new Error(`Host tool at index ${index} must provide a non-empty name`);
		}
		const description = typeof tool.description === "string" ? tool.description.trim() : "";
		if (!description) {
			throw new Error(`Host tool "${name}" must provide a non-empty description`);
		}
		if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters)) {
			throw new Error(`Host tool "${name}" must provide a JSON Schema object`);
		}
		const label = typeof tool.label === "string" && tool.label.trim() ? tool.label.trim() : name;
		return {
			name,
			label,
			description,
			parameters: tool.parameters,
			hidden: tool.hidden === true,
			loadMode: defaultLoadModeForToolName(name, tool.loadMode),
			readsSkillUris: tool.readsSkillUris,
		};
	});
}

function parseValueDialogResponse(
	response: RpcExtensionUIResponse,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): string | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions?.onTimeout?.();
		return undefined;
	}
	if ("value" in response) return response.value;
	return undefined;
}

function shouldEmitRpcTitles(): boolean {
	const raw = $env.PI_RPC_EMIT_TITLE;
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isSubagentSubscriptionLevel(value: unknown): value is RpcSubagentSubscriptionLevel {
	return value === "off" || value === "progress" || value === "events";
}

/** Sends an RPC select request while retaining aligned option descriptions. */
export function requestRpcSelect(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const labels = new Array<string>(options.length);
	let optionDetails: RpcExtensionUISelectOptionDetail[] | undefined;
	for (let index = 0; index < options.length; index++) {
		const option = options[index]!;
		labels[index] = getExtensionUISelectOptionLabel(option);
		if (typeof option === "string") continue;
		const description = option.description?.trim();
		if (!description) continue;
		optionDetails ??= Array.from({ length: options.length }, () => ({}));
		optionDetails[index] = { description };
	}

	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "select",
			title,
			options: labels,
			...(optionDetails ? { optionDetails } : {}),
			initialIndex: dialogOptions?.initialIndex,
			selectionMarker: dialogOptions?.selectionMarker,
			checkedIndices: dialogOptions?.checkedIndices ? [...dialogOptions.checkedIndices] : undefined,
			markableCount: dialogOptions?.markableCount,
			...(dialogOptions?.approval ? { approval: true } : {}),
			...(dialogOptions?.toolCallId !== undefined && { toolCallId: dialogOptions.toolCallId }),
			...(dialogOptions?.parentToolCallId !== undefined && { parentToolCallId: dialogOptions.parentToolCallId }),
			timeout: dialogOptions?.timeout,
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Sends an RPC input request, passing optional secret masking and timeout metadata. */
export function requestRpcInput(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	placeholder?: string,
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "input",
			title,
			placeholder,
			timeout: dialogOptions?.timeout,
			...(dialogOptions?.secret !== undefined ? { secret: dialogOptions.secret } : {}),
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Validates `ask` answers against the questions; any mismatch throws instead of guessing. */
function parseAskDialogResponse(
	response: RpcExtensionUIResponse,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions: ExtensionUIDialogOptions,
): ExtensionAskDialogSubmitResult | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions.onTimeout?.();
		return undefined;
	}
	const answers: unknown = "answers" in response ? response.answers : undefined;
	if (!Array.isArray(answers) || answers.length !== questions.length) {
		throw new Error(`Ask dialog response must carry ${questions.length} answers in question order`);
	}
	return {
		kind: "submit",
		results: questions.map((question, index) => {
			const answer: unknown = answers[index];
			if (!isRecord(answer) || answer.id !== question.id) {
				throw new Error(`Ask dialog answer ${index} must have id ${JSON.stringify(question.id)}`);
			}
			const labels = question.options.map(option => option.label);
			const multi = question.multi ?? false;
			const { selectedOptions, customInput } = answer;
			if (!Array.isArray(selectedOptions)) {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} must carry a selectedOptions array`);
			}
			const selected: string[] = [];
			for (const label of selectedOptions) {
				if (typeof label !== "string" || !labels.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected unknown option ${JSON.stringify(label)}`,
					);
				}
				if (selected.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected ${JSON.stringify(label)} twice`,
					);
				}
				selected.push(label);
			}
			if (customInput !== undefined && typeof customInput !== "string") {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} customInput must be a string`);
			}
			const custom = customInput?.trim() || undefined;
			if (!multi && (selected.length > 1 || (selected.length > 0 && custom !== undefined))) {
				throw new Error(
					`Ask dialog answer ${JSON.stringify(question.id)} is single-select but carries more than one answer`,
				);
			}
			return {
				id: question.id,
				question: question.question,
				options: labels,
				multi,
				selectedOptions: selected,
				customInput: custom,
			};
		}),
	};
}

/** Sends all ask questions as one RPC `ask` dialog; a timeout answers every question with its recommended option. */
export async function requestRpcAskDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<ExtensionAskDialogResult | undefined> {
	let timedOut = false;
	const opts: ExtensionUIDialogOptions = {
		...dialogOptions,
		onTimeout: () => {
			timedOut = true;
			dialogOptions?.onTimeout?.();
		},
	};
	const result = await requestRpcDialog(
		pendingRequests,
		output,
		opts,
		undefined,
		{ method: "ask", questions, timeout: dialogOptions?.timeout },
		response => parseAskDialogResponse(response, questions, opts),
	);
	return timedOut ? timedOutAskDialogResult(questions) : result;
}

/**
 * Value a choice field's submitted entry gives: each string must be one of the
 * field's enabled option values, except one free-text entry when the field
 * offers "Other". Checkbox groups and multi-selects take an array; every other
 * choice takes one string.
 */
function parseFormChoice(field: ChoiceField, value: unknown): HtmlFormValue | undefined {
	const label = JSON.stringify(field.name);
	// An omitted field means nothing checked: an empty array for array choices, as `choiceValue` gives everywhere else.
	if (value === undefined) return choiceValue(field, new Set());
	const array = isArrayChoice(field);
	const shape = array ? "an array of strings" : "one string, not an array";
	if (array !== Array.isArray(value)) throw new Error(`Form field ${label} must carry ${shape}`);
	const entries: unknown[] = array ? (value as unknown[]) : [value];

	// Map each entry to an option index, keeping at most one unmatched entry as the "Other" text.
	const checked = new Set<number>();
	let other: string | undefined;
	for (const entry of entries) {
		if (typeof entry !== "string") throw new Error(`Form field ${label} must carry ${shape}`);
		// Prefer an enabled option, so a disabled duplicate of the same value earlier in the group cannot shadow it.
		const enabled = field.options.findIndex(option => !option.disabled && option.value === entry);
		const index = enabled >= 0 ? enabled : field.options.findIndex(option => option.value === entry);
		if (index >= 0 && field.options[index]!.disabled) {
			throw new Error(`Form field ${label} carries disabled option ${JSON.stringify(entry)}`);
		}
		if (index >= 0 && !checked.has(index)) {
			checked.add(index);
		} else if (index < 0 && field.other && other === undefined) {
			other = entry;
		} else {
			throw new Error(`Form field ${label} carries unexpected value ${JSON.stringify(entry)}`);
		}
	}
	return choiceValue(field, checked, other);
}

/**
 * Keeps valid selections, treating an echoed same-name hidden value as no selection when it cannot be the answer.
 * A host submitting like a browser sends the hidden value inside an array choice's entries too: there it is dropped
 * up front when no option carries it (it would otherwise pose as the "Other" text), else only when keeping it fails.
 */
function parseChoiceOrHiddenFallback(
	field: ChoiceField,
	value: unknown,
	hiddenValue: string | undefined,
): HtmlFormValue | undefined {
	if (hiddenValue === undefined) return parseFormChoice(field, value);
	const echo = Array.isArray(value) ? value.indexOf(hiddenValue) : value === hiddenValue ? 0 : -1;
	if (echo < 0) return parseFormChoice(field, value);
	const withoutEcho = Array.isArray(value) ? value.toSpliced(echo, 1) : undefined;
	if (Array.isArray(value) && !field.options.some(option => option.value === hiddenValue)) {
		return parseFormChoice(field, withoutEcho);
	}
	try {
		return parseFormChoice(field, value);
	} catch {
		return parseFormChoice(field, withoutEcho);
	}
}

/** Value a text field's submitted entry gives: a string, or a number for `number`/`range` inputs; absent counts as empty. */
function parseFormText(field: TextField, value: unknown): HtmlFormValue {
	if (value === undefined) return textValue(field, "");
	const numeric = field.type === "number" || field.type === "range";
	if (typeof value === "string" || (numeric && typeof value === "number" && Number.isFinite(value))) {
		return textValue(field, String(value));
	}
	throw new Error(`Form field ${JSON.stringify(field.name)} must carry a string${numeric ? " or a number" : ""}`);
}

/** Validates submitted `form` data against the parsed form; any mismatch throws instead of guessing. */
function parseFormDialogResponse(
	response: RpcExtensionUIResponse,
	form: HtmlForm,
	dialogOptions: ExtensionUIDialogOptions,
): ExtensionFormDialogResult | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions.onTimeout?.();
		return undefined;
	}
	const submitted: unknown = "data" in response ? response.data : undefined;
	if (!isRecord(submitted)) throw new Error("Form dialog response must carry a data object");

	// Reject names the form does not have; hidden inputs may be echoed but keep the form's own values.
	const named = form.fields.filter(field => field.name);
	const names = new Set([
		...named.map(field => field.name),
		...form.hidden.map(([name]) => name),
		...form.cards.map(card => card.name),
	]);
	for (const name of Object.keys(submitted)) {
		if (!names.has(name)) throw new Error(`Form dialog data carries unknown field ${JSON.stringify(name)}`);
	}

	// One entry answers every field of its name, as in HTML form data. Each field that can carry the entry takes it;
	// a same-name field of another shape (a radio group beside a checkbox group, a group without "Other" beside a
	// text input) counts as unanswered, as it would in the TUI where the last field wins. At least one field must
	// carry the entry. Rules such as `required` or `pattern` are not checked: the form dialogs only flag them.
	// A null prototype keeps a control named `__proto__` an ordinary key instead of hitting the inherited setter.
	const data: HtmlFormData = Object.assign(Object.create(null), Object.fromEntries(form.hidden));
	const hidden = new Map(form.hidden);
	const byName = Map.groupBy(named, field => field.name!);
	for (const [name, fields] of byName) {
		const entry = Object.hasOwn(submitted, name) ? submitted[name] : undefined;
		const hiddenValue = hidden.get(name);
		let mismatch: unknown;
		const values = fields.map(field => {
			try {
				const value =
					field.kind === "choice"
						? parseChoiceOrHiddenFallback(field, entry, hiddenValue)
						: parseFormText(field, entry);
				return { field, value, carried: true };
			} catch (error) {
				// Only a field sharing its name may decline the entry; a lone field's mismatch fails the answer.
				if (fields.length === 1) throw error;
				mismatch ??= error;
				const value = field.kind === "choice" ? parseFormChoice(field, undefined) : parseFormText(field, undefined);
				return { field, value, carried: false };
			}
		});
		if (!values.some(({ carried }) => carried)) throw mismatch;
		for (const { value, carried } of values) {
			if (carried && value !== undefined) data[name] = value;
		}
	}
	// A card answers `true` (swiped right) or `false` (left); a skipped card is left out.
	for (const { name } of form.cards) {
		if (!name || !Object.hasOwn(submitted, name)) continue;
		const value = submitted[name];
		if (typeof value !== "boolean") throw new Error(`Form card ${JSON.stringify(name)} must carry true or false`);
		data[name] = value;
	}
	return { data };
}

/**
 * Sends an `ask` tool's HTML form as one RPC `form` dialog; a timeout submits the form's defaults.
 * Fails without sending when the frame exceeds `maxFrameBytes`, the largest frame the negotiated protocol delivers intact.
 */
export async function requestRpcFormDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	maxFrameBytes: number,
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<ExtensionFormDialogResult | undefined> {
	// Protocol v1 shrinks an oversized frame and cuts the HTML, so the host could not answer the controls past the cut.
	const request = { method: "form", html, timeout: dialogOptions?.timeout };
	// A throwaway id measures the frame: Snowflake ids are always 16 characters, so it encodes to the real id's length.
	const bytes = encodedBytes({ type: "extension_ui_request", id: Snowflake.next(), ...request });
	if (bytes > maxFrameBytes) {
		throw new Error(
			`Form is too large for the RPC host (${bytes} bytes, limit ${maxFrameBytes}); use fewer or smaller images, or split the form`,
		);
	}

	const form = parseHtmlForm(html);
	let timedOut = false;
	const opts: ExtensionUIDialogOptions = {
		...dialogOptions,
		onTimeout: () => {
			timedOut = true;
			dialogOptions?.onTimeout?.();
		},
	};
	const result = await requestRpcDialog(pendingRequests, output, opts, undefined, request, response =>
		parseFormDialogResponse(response, form, opts),
	);
	return timedOut ? { data: defaultFormData(form), timedOut: true } : result;
}

export function requestRpcEditor(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	prefill?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	editorOptions?: { promptStyle?: boolean },
): Promise<string | undefined> {
	if (dialogOptions?.signal?.aborted) return Promise.resolve(undefined);

	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
	let settled = false;

	const cleanup = () => {
		dialogOptions?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	const finish = (value: string | undefined) => {
		if (settled) return;
		settled = true;
		cleanup();
		resolve(value);
	};
	const fail = (error: Error) => {
		if (settled) return;
		settled = true;
		cleanup();
		reject(error);
	};
	const onAbort = () => {
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
		finish(undefined);
	};

	dialogOptions?.signal?.addEventListener("abort", onAbort, { once: true });
	pendingRequests.set(id, {
		resolve: response => {
			if ("cancelled" in response && response.cancelled) {
				finish(undefined);
			} else if ("value" in response) {
				finish(response.value);
			} else {
				finish(undefined);
			}
		},
		reject: fail,
	});
	output({
		type: "extension_ui_request",
		id,
		method: "editor",
		title,
		prefill,
		promptStyle: editorOptions?.promptStyle,
	} as RpcExtensionUIRequest);
	return promise;
}

/** Sends an RPC extension dialog and cancels the remote presentation when its signal aborts. */
export function requestRpcDialog<T>(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	opts: ExtensionUIDialogOptions | undefined,
	defaultValue: T,
	request: Record<string, unknown>,
	parseResponse: (response: RpcExtensionUIResponse) => T,
): Promise<T> {
	if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let timeoutId: NodeJS.Timeout | undefined;

	const cleanup = () => {
		clearTimeout(timeoutId);
		opts?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	// Tells the host to close a dialog omp has already settled, so a late answer
	// cannot look actionable after abort or timeout.
	const cancelHostDialog = () =>
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
	const onAbort = () => {
		cancelHostDialog();
		cleanup();
		resolve(defaultValue);
	};
	opts?.signal?.addEventListener("abort", onAbort, { once: true });

	if (opts?.timeout !== undefined) {
		timeoutId = setTimeout(() => {
			opts.onTimeout?.();
			cancelHostDialog();
			cleanup();
			resolve(defaultValue);
		}, opts.timeout);
	}

	pendingRequests.set(id, {
		resolve: response => {
			cleanup();
			try {
				resolve(parseResponse(response));
			} catch (err) {
				reject(err);
			}
		},
		reject,
	});
	output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest);
	return promise;
}
/**
 * Applies a queue-mode RPC command to the calling session only. Owns the
 * `persist: false` contract (#11555) in one place so no dispatcher arm can
 * silently restore machine-global writes.
 */
export function applyRpcQueueModeCommand(session: AgentSession, command: RpcQueueModeCommand): void {
	switch (command.type) {
		case "set_steering_mode":
			session.setSteeringMode(command.mode, false);
			break;
		case "set_follow_up_mode":
			session.setFollowUpMode(command.mode, false);
			break;
		case "set_interrupt_mode":
			session.setInterruptMode(command.mode, false);
			break;
	}
}

/**
 * Report a store failure as an error `notice` frame and a session move as a
 * warning one (each with a stderr mirror) — issue #11493. Frames go straight
 * through the mode's `output` rather than `session.emitNotice`: dispose clears
 * the session's event listeners before it closes the store (agent-session.ts
 * `#doDispose`), so a failure latched during `close()` would have no subscriber
 * left to forward it and the client would see a nonzero exit with no notice at
 * all. `onFailure` records the failure for the mode's own teardown
 * attribution: a failure still latched at dispose is what makes
 * `session.dispose()` reject.
 */
export function registerRpcPersistenceSurface(
	session: Pick<AgentSession, "sessionManager">,
	output: (frame: object) => void,
	onFailure?: (error: Error) => void,
): () => void {
	const unsubscribeFailures = session.sessionManager.onPersistenceError(error => {
		onFailure?.(error);
		const message = formatPersistenceFailure(error.message);
		output({ type: "notice", level: "error", message, source: "session-persistence" });
		process.stderr.write(`${message}\n`);
	});
	const unsubscribeNotices = session.sessionManager.onPersistenceNotice(notice => {
		const message = formatPersistenceNotice(notice);
		output({ type: "notice", level: "warning", message, source: "session-persistence" });
		process.stderr.write(`${message}\n`);
	});
	return () => {
		unsubscribeFailures();
		unsubscribeNotices();
	};
}

/** Startup options for {@link runRpcMode}. */
export interface RpcModeOptions {
	/** `--mode rpc-ui`: route tool UI (e.g. ask) over the protocol, independently of headless extensions. */
	setToolUIContext?: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** `--no-ui`: extensions run with `hasUI=false` and no UI frames; tool UI and host-issued login are unaffected. */
	headless?: boolean;
	/** The bus extensions listen on; a `/tan` agent reports its run there too, as task subagents do. */
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	input?: ReadableStream<Uint8Array>;
	/** Builds `live_start` sessions; defaults to the real {@link LiveSessionController}. */
	createLiveSession?: RpcLiveSessionFactory;
	/** Builds the native speech controller; tests may substitute the capture boundary. */
	createDictationController?: RpcDictationControllerFactory;
	/** The session's MCP manager, so `/mcp` builtins resolve and reconnect live servers. */
	mcpManager?: MCPManager;
}

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(session: AgentSession, options: RpcModeOptions = {}): Promise<never> {
	const modelPicker = new RpcModelPicker(session);
	const {
		setToolUIContext,
		headless = false,
		subagentEventBus,
		input = claimRpcInput(),
		createLiveSession,
		createDictationController,
	} = options;
	// Signal to RPC clients that the server is ready to accept commands
	// Suppress terminal notifications: they write \x07 (BEL) or OSC sequences directly to
	// process.stdout with no newline, which the reader merges with the next JSON line and
	// breaks JSON.parse. In RPC mode stdout is the JSON protocol channel — nothing else
	// may write there.
	process.env.PI_NOTIFICATIONS = "off";

	const frameEncoder = new RpcFrameEncoder();
	// Bun on Windows writes a piped process.stdout with a blocking WriteFile on the
	// JS thread and never reports backpressure, so a client that stops reading
	// stdout froze the whole worker, stdin reader included. An fd write stream
	// writes from the threadpool and reports backpressure, letting the writer spool.
	const stdout = process.platform === "win32" ? fs.createWriteStream("", { fd: 1, autoClose: false }) : process.stdout;
	// The writer can fail before the bridge is constructed.
	let dictationBridge: RpcDictationBridge | undefined = undefined;
	const outputWriter = new RpcOutputWriter(stdout, failure => {
		logger.error("RPC output delivery failed", { error: String(failure) });
		dictationBridge?.dispose();
		void session
			.dispose()
			.finally(() => disposeLocalMcpHost())
			.finally(() => process.exit(1));
	});
	outputWriter.write(
		frameEncoder.encodeFrames({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			maxReassembledFrameBytes: MAX_RPC_REASSEMBLED_BYTES,
			supportsBashExcludeFromContext: true,
		}),
	);
	const encodeFrames = (frame: object) => frameEncoder.encodeFrames(frame);
	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		const delta = streamDeltaOf(obj, encodeFrames);
		if (delta) outputWriter.writeDelta(delta);
		else outputWriter.write(frameEncoder.encodeFrames(obj));
		if (isRecord(obj) && obj.type === "response" && obj.command === "negotiate_protocol" && obj.success === true)
			frameEncoder.setProtocolVersion(2);
	};
	const emitRpcTitles = shouldEmitRpcTitles();

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string, code?: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message, ...(code ? { code } : {}) };
	};

	const extensionUserMessageTracker = new RpcExtensionUserMessageTracker();
	const wordPredictor = new RpcWordPredictor();
	const btw = new RpcBtwController(session, output);
	agentPauseGate.onUserPauseChange(paused => output({ type: "paused_changed", paused }));

	// Loop mode re-sends its prompt after each yield; an iteration abandoned while waiting re-checks settlement.
	const loopController = new RpcLoopController(session, {
		onUpdate: loop => {
			output({ type: "loop_updated", loop });
			// The loop's last yield held goal continuation back; with the loop gone, the goal may go on.
			if (loop === null) goalController.continuationUnblocked();
		},
		onNotice: (level, message) => output({ type: "notice", level, message, source: "loop" }),
		onIterationDropped: () => void settleWatcher.check(),
		prepare: async (prompt, stale) => {
			// A skill loop prompt is built (its file read) before the send, so the send itself admits at once.
			const invocation = resolveRpcSkillInvocation(session, prompt);
			// A drop rejects, so the loop sees that no turn will follow.
			if (!invocation) return () => session.prompt(prompt, { throwOnDrop: true });
			// A build the loop left behind stops before rendering, which can write to the transcript.
			const built = await buildRpcSkillPrompt(session, invocation, () => !stale());
			if (built === "cancelled") return null;
			return () => runRpcSkillCommand(session, invocation, "steer", built);
		},
	});
	// A continuation abandoned while waiting leaves nothing to end the activity stretch: re-check settlement.
	// An active loop owns the next turn, so goal continuation waits for it to end.
	const goalController = new RpcGoalController(
		session,
		() => void settleWatcher.check(),
		() => loopController.enabled,
	);
	// A scheduled or held goal continuation, or a scheduled loop iteration, will start a turn: every settle
	// report treats it as busy, and any report of "not settled" for that reason is later closed by `session_settled`.
	const scheduledTurn = watchedScheduledTurnProbe(
		() => goalController.continuationPending || loopController.iterationPending,
		() => settleWatcher,
	);
	const settleWatcher = new RpcSessionSettleWatcher(session, output, scheduledTurn);
	const promptResults = new RpcPromptResults(session, output, scheduledTurn, {
		costCapRefusal: () => session.costCapRefusal,
		// A follow-up an IRC wake parks off the queue is put back after the wake turn, which never read it.
		isQueued: message =>
			session.agent.peekSteeringQueue().includes(message) ||
			session.agent.peekFollowUpQueue().includes(message) ||
			session.heldQueuedMessages.has(message),
		sessionSettled: () => settleWatcher.isSettled(),
		settledWithoutRun: () => void settleWatcher.check(),
	});
	const sessionEvents = new RpcSessionEventForwarder(output);

	const pendingExtensionRequests = new RpcPendingExtensionRequests();
	// Plan approvals are approval-flagged selects that name the plan file, so the host can open it.
	const planController = new RpcPlanController(session, (request, signal) =>
		requestRpcDialog(
			pendingExtensionRequests,
			output,
			{ signal },
			undefined,
			{ method: "select", approval: true, ...request },
			response => parseValueDialogResponse(response, undefined),
		),
	);
	/** Starts the turn that carries out a plan approved through `/plan-review`; settles once it is admitted. */
	const executeApprovedPlan = async (approvedPrompt: string): Promise<void> => {
		const admitted = Promise.withResolvers<void>();
		const run = session
			.prompt(approvedPrompt, {
				synthetic: true,
				expandPromptTemplates: false,
				// A turn that got in first keeps running; the plan follows it.
				streamingBehavior: "followUp",
				throwOnDrop: true,
				onPromptAdmitted: admitted.resolve,
			})
			.catch((cause: unknown) => {
				// The turn never carried the plan: the next prompt does.
				session.resetPlanReferenceSent();
				output({ type: "notice", level: "error", message: toError(cause).message, source: "plan" });
			});
		await Promise.race([admitted.promise, run]);
	};
	// The session's one switch reconciler runs once a transcript change commits, whoever started it: a loop on
	// another transcript ends, and plan mode is reconciled.
	session.setSessionSwitchReconciler(async () => {
		loopController.checkSession();
		await planController.reconcileSessionSwitch();
	});
	const hostToolBridge = new RpcHostToolBridge(output);
	const hostUriBridge = new RpcHostUriBridge(output);
	// Live frames go straight to `output`, so `set_event_filter` (session events only) never drops them.
	const liveBridge = new RpcLiveBridge(session, output, createLiveSession);
	let lastDictationError: { message: string } | undefined;
	const sessionDictationBridge = new RpcDictationBridge(
		session,
		frame => {
			output(frame);
			if (frame.type === "dictation_end" && frame.error) lastDictationError = { message: frame.error };
		},
		createDictationController,
	);
	dictationBridge = sessionDictationBridge;
	const stopDictationForSessionChange = async (): Promise<void> => {
		const previousError = lastDictationError;
		try {
			await sessionDictationBridge.stop();
		} catch (cause) {
			// Only a reported transcription failure after cleanup may leave the change proceeding.
			if (
				sessionDictationBridge.active ||
				!lastDictationError ||
				lastDictationError === previousError ||
				!(cause instanceof Error) ||
				cause.message !== lastDictationError.message
			)
				throw cause;
			logger.warn("Dictation failed while changing sessions", { error: String(cause) });
		}
	};
	let sessionChangesInProgress = 0;
	const withSessionChange = async <T>(change: () => Promise<T>): Promise<T> => {
		sessionChangesInProgress++;
		// The whole change is one unit of settlement: every prompt_result it causes comes before session_settled.
		const releaseSettle = settleWatcher.hold();
		try {
			return await change();
		} finally {
			sessionChangesInProgress--;
			releaseSettle();
		}
	};
	const subagentRegistry = subagentEventBus ? new RpcSubagentRegistry(subagentEventBus, output) : undefined;

	// Shutdown request flag (wrapped in object to allow mutation with const)
	const shutdownState = { requested: false };
	/** Aborted by {@link beginExit}: accepted commands still drain, but no `/tan` starts and an open plan review closes. */
	const exiting = new AbortController();

	/**
	 * Stops a run the pause gate holds, without lifting the pause, so prompts waiting on it settle instead
	 * of parking the drain. A second call costs nothing: the session latches its stop.
	 */
	const stopHeldRunForExit = (): void => {
		goalController.stopForHostAbort();
		loopController.dispose();
		session.stopHeldRunForExit();
	};
	/** Ends the late-pause watch {@link releaseForExit} installed; the dispose takes over from there. */
	let stopOnLatePause: (() => void) | undefined;

	/**
	 * Releases what would hold the drain of accepted commands. A waiting
	 * `/reload` is dropped, since only the dispose after the drain ends the turn it waits for. A project move holds
	 * commands without a limit of their own, so it gets one here; one that never lets go leaves nothing that could
	 * still finish, which is reported before the process ends. Once no move holds the session, a paused run is
	 * stopped without lifting the pause so prompts waiting on it settle instead of parking shutdown. A pause that
	 * engages only while accepted commands drain holds a run the same way and nothing else would lift it, so it
	 * gets the same stop for as long as the drain lasts.
	 */
	const releaseForExit = async (): Promise<void> => {
		exiting.abort();
		dictationBridge.dispose();
		session.abandonReloadWaits();
		try {
			await session.waitForProjectMove();
		} catch (error) {
			output({ type: "notice", level: "error", message: toError(error).message, source: "project-move" });
			await promptResults.flush();
			await outputWriter.close();
			process.exit(1);
		}
		// Subscribed before the check below, so no pause can engage between the two unnoticed.
		stopOnLatePause = agentPauseGate.onUserPauseChange(paused => {
			if (paused) stopHeldRunForExit();
		});
		if (agentPauseGate.paused) stopHeldRunForExit();
	};
	let exit: Promise<void> | undefined;
	/**
	 * The first step of every exit; a second request, such as a disconnect after `pi.shutdown()`, joins the first.
	 * A project move that starts only after this settled is waited for by the session's own dispose.
	 */
	const beginExit = (): Promise<void> => (exit ??= releaseForExit());

	/**
	 * Extension UI context that uses the RPC protocol.
	 */
	class RpcExtensionUIContext implements ExtensionUIContext {
		readonly supportsEditor = true;
		/** Set by `set_ask_dialog`; extension ask dialogs use select/editor until the host opts in. */
		askDialogEnabled = false;

		constructor(
			private pendingRequests: Map<string, PendingExtensionRequest>,
			private output: (obj: RpcResponse | RpcExtensionUIRequest | object) => void,
		) {}

		get askDialog(): ExtensionUIContext["askDialog"] {
			if (!this.askDialogEnabled) return undefined;
			return (questions, dialogOptions) =>
				requestRpcAskDialog(this.pendingRequests, this.output, questions, dialogOptions);
		}

		get formDialog(): ExtensionUIContext["formDialog"] {
			return (html, dialogOptions) =>
				requestRpcFormDialog(
					this.pendingRequests,
					this.output,
					frameEncoder.maxIntactFrameBytes,
					html,
					dialogOptions,
				);
		}

		select(
			title: string,
			options: ExtensionUISelectItem[],
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcSelect(this.pendingRequests, this.output, title, options, dialogOptions);
		}

		confirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean> {
			return requestRpcDialog(
				this.pendingRequests,
				this.output,
				dialogOptions,
				false,
				{ method: "confirm", title, message, timeout: dialogOptions?.timeout },
				response => {
					if ("cancelled" in response && response.cancelled) {
						if (response.timedOut) dialogOptions?.onTimeout?.();
						return false;
					}
					if ("confirmed" in response) return response.confirmed;
					return false;
				},
			);
		}

		input(
			title: string,
			placeholder?: string,
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcInput(this.pendingRequests, this.output, title, placeholder, dialogOptions);
		}

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		}

		rerenderMessage(): void {
			// No transcript is drawn in RPC mode
		}

		refreshTranscript(): void {
			// No transcript is drawn in RPC mode
		}

		getLinkClicksAvailable(): boolean {
			return false;
		}

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		}

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		}

		setWorkingMessage(_message?: string): void {
			// Not supported in RPC mode
		}

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only support string arrays in RPC mode - factory functions are ignored
			if (content === undefined || Array.isArray(content)) {
				this.output({
					type: "extension_ui_request",
					id: Snowflake.next() as string,
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
			}
			// Component factories are not supported in RPC mode - would need TUI access
		}

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		}

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		}

		setTitle(title: string): void {
			// Title updates are low-value noise for most RPC hosts; opt in via PI_RPC_EMIT_TITLE=1.
			if (!emitRpcTitles) return;
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		}

		async custom(): Promise<never> {
			// Custom UI not supported in RPC mode
			return undefined as never;
		}

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		}

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		}

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		}

		async editor(
			title: string,
			prefill?: string,
			dialogOptions?: ExtensionUIDialogOptions,
			editorOptions?: { promptStyle?: boolean },
		): Promise<string | undefined> {
			return requestRpcEditor(this.pendingRequests, this.output, title, prefill, dialogOptions, editorOptions);
		}

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		}

		get theme(): ExtensionTheme {
			return extensionTheme(currentTheme());
		}

		getAllThemes(): Promise<{ name: string; path: string | undefined }[]> {
			return Promise.resolve([]);
		}

		getTheme(_name: string): Promise<ExtensionTheme | undefined> {
			return Promise.resolve(undefined);
		}

		setTheme(_theme: string | Theme): Promise<{ success: boolean; error?: string }> {
			// Theme switching not supported in RPC mode
			return Promise.resolve({ success: false, error: "Theme switching not supported in RPC mode" });
		}

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		}

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		}
	}

	// Wire up UI context for tool execution (ask tool, etc.) and extensions.
	// A single shared instance routes all responses received on stdin to the
	// correct waiting promise regardless of which code path created the request.
	const rpcUiContext = new RpcExtensionUIContext(pendingExtensionRequests, output);
	setToolUIContext?.(rpcUiContext, true);
	const setAskDialog = (command: RpcCommand & { type: "set_ask_dialog" }): RpcResponse => {
		rpcUiContext.askDialogEnabled = command.enabled === true;
		return success(command.id, "set_ask_dialog", { enabled: rpcUiContext.askDialogEnabled });
	};
	const onPromptError = (id: string | undefined, command: string) => (promptError: Error) =>
		output(error(id, command, promptError.message));

	// Read stdin from now on: `session_start` may be waiting on a dialog only the client can answer. Until the
	// command loop below exists, a dialog answer and the ask-dialog opt-in are handled at once and every
	// other frame is held, in arrival order, for that loop.
	let heldFrames: unknown[] | undefined = [];
	const receiveFrame = (parsed: unknown): void => {
		if (!heldFrames) {
			inputDispatcher.dispatch(parsed);
		} else if (isRpcExtensionUIResponse(parsed)) {
			pendingExtensionRequests.get(parsed.id)?.resolve(parsed);
		} else if (isRecord(parsed) && parsed.type === "set_ask_dialog") {
			output(setAskDialog(parsed as RpcCommand & { type: "set_ask_dialog" }));
		} else {
			heldFrames.push(parsed);
		}
	};
	// A transport error during startup must not be an unhandled rejection; the final await below still throws it.
	// Input ending while startup still runs means no client is left to answer a dialog it awaits: reject them.
	const inputRead = readRpcInputFrames(input, receiveFrame, message => output(error(undefined, "parse", message)));
	const rejectStartupDialogs = (): void => {
		if (heldFrames) pendingExtensionRequests.rejectAll("RPC client disconnected during startup");
	};
	inputRead.then(rejectStartupDialogs, rejectStartupDialogs);

	// Set up extensions with RPC-based UI context
	await initializeExtensions(session, {
		mode: "rpc",
		// Extension-initiated session changes get the same goal quiesce/reattach as the commands below.
		wrapSessionChange: <T extends { cancelled: boolean }>(
			change: () => Promise<T>,
			{ detachesRun }: { detachesRun: boolean },
		): Promise<T> =>
			withSessionChange(async () => {
				await stopDictationForSessionChange();
				await btw.close();
				await goalController.beginSessionChange();
				using runEnd = watchRunEnd(session);
				let result: T | undefined;
				try {
					result = await change();
					return result;
				} finally {
					// Reattaches only if the session actually changed, then re-checks settlement. A change that throws
					// detached the run if it ended it or no turn streams any more; a refusal throws while it still streams.
					await goalController.endSessionChange({
						detachedRun: detachesRun && (result ? !result.cancelled : runEnd.ended || !session.isStreaming),
					});
					// A reconcile this change queued behind a running one can outlast every handler's hold:
					// hold settlement until it has run. Never awaited here, since an extension hook inside
					// that running reconcile may be what started this change.
					const releaseTail = settleWatcher.hold();
					void goalController.settled().then(releaseTail, releaseTail);
					if (result && !result.cancelled) {
						// As for the host's new/switch commands: a detached run never yields, so
						// close the prompts it was answering. Branch and navigation leave a live
						// run streaming to its normal yield.
						if (detachesRun) promptResults.abortOpen();
						void settleWatcher.check();
					}
				}
			}),
		reportSendError: (action, err) => {
			output(error(undefined, action, err.message));
		},
		reportRuntimeError: err => {
			output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
		},
		onShutdown: () => {
			shutdownState.requested = true;
			// Also settles a tracked `/reload`, which starts the shutdown when no other frame or task does.
			void beginExit();
		},
		trackAgentInvokingMessage: task => {
			extensionUserMessageTracker.trackAgentMessageTask(task);
		},
		// Headless hosts get the extension runner's no-op UI: hasUI=false, dialogs resolve to defaults.
		uiContext: headless ? undefined : rpcUiContext,
	});

	// Output all agent events as JSON; prompt results follow the frame that settled them.
	session.subscribe(event => {
		sessionEvents.forward(event);
		// Before the prompt-result and settle reports: a goal continuation or loop iteration decided at this
		// agent_end is scheduled (and reported as pending) before either reads settlement.
		goalController.observe(event);
		loopController.observe(event);
		promptResults.observe(event);
		settleWatcher.observe(event);
	});
	await goalController.reconcile();
	await goalController.settled();

	// Discriminates a store failure from any other dispose rejection below.
	let persistenceFailure: Error | undefined;
	registerRpcPersistenceSurface(
		session,
		frame => output(frame),
		error => {
			persistenceFailure = error;
		},
	);

	/**
	 * Dispose the session, then end the process. A store failure still latched
	 * at dispose makes `dispose()` reject, and the `notice` frame it emits is
	 * queued on the asynchronous `outputWriter`: drain that writer before exiting
	 * or the client never learns the failure (review 3983906393). The durability
	 * loss is mirrored on stderr and the exit code is nonzero. A dispose
	 * rejection with no latched store failure still surfaces to the caller.
	 */
	const disposeAndExit = async (): Promise<never> => {
		// The drain is over: a pause that engages from here on is the dispose's to unwind.
		stopOnLatePause?.();
		stopOnLatePause = undefined;
		try {
			// The process ends regardless; report an unsaved side answer instead of skipping dispose.
			await btw.close().catch(btwError => {
				const message = toError(btwError).message;
				logger.error(message);
				output({ type: "notice", level: "error", message, source: "btw-history" });
			});
			loopController.dispose();
			// Close the realtime call (microphone, socket) before the session it delegates into.
			dictationBridge.dispose();
			await liveBridge.stop();
			await session.dispose();
			// Releasing the session's leases starts private unit shutdown, but
			// process.exit() cannot await the host's registered exit callback.
			await disposeLocalMcpHost();
		} catch (error) {
			if (!persistenceFailure || error !== persistenceFailure) throw error;
			await disposeLocalMcpHost();
			// The notice frame this failure queued must reach the client before the
			// process ends (review 3983906393).
			await promptResults.flush();
			await outputWriter.close();
			try {
				await writeStderrLineFlushed(formatPersistenceDurabilityFailure(persistenceFailure.message));
			} catch {
				// A mirror that cannot be written must not cost the exit code.
			}
			process.exit(1);
		}
		// A failure that already reported and then recovered still leaves its notice
		// queued here, so the success path drains the same queue before it exits.
		await promptResults.flush();
		await outputWriter.close();
		process.exit(0);
	};

	// `--no-ui` hosts show no dialogs, so they cannot approve a plan (see `setPlanMode` below).
	const hostFeatures: Record<SlashCommandHostFeature, boolean> = {
		setPlanMode: !options.headless,
		reviewPlan: !options.headless,
		runLoopCommand: true,
		runGoalCommand: true,
		startGuidedGoal: true,
		// Without the bus no subagent command can reach the tan.
		runTanCommand: subagentEventBus !== undefined,
	};
	const getAvailableCommands = async () => buildAvailableSlashCommands(session, hostFeatures);
	const emitAvailableCommandsUpdate = async () => {
		output({ type: "available_commands_update", commands: await getAvailableCommands() });
	};
	session.subscribeCommandMetadataChanged(() => {
		void emitAvailableCommandsUpdate();
	});
	await emitAvailableCommandsUpdate();

	const inputGate = new RpcUserInputGate();
	// A pre-clear hook or queued admission can finish *during* reset (e.g. while session_clear
	// extensions run). Wait for its outcome before admitting that frame or discarding it.
	let clearingContext: Promise<void> | undefined;
	const isCurrentInput = async (command: RpcCommand): Promise<boolean> => {
		if (clearingContext) await clearingContext;
		return inputGate.isCurrent(command);
	};
	type OrderedUserInput = Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" | "abort_and_prompt" }>;
	type OrderedInputOutcome = "local" | "cancelled" | "admitted" | "builtin-agent";
	const dispatchOrderedUserInput = (
		command: OrderedUserInput,
		ticket: RpcPromptTicket | undefined,
	): Promise<OrderedInputOutcome> =>
		inputGate.enqueue(async () => {
			const sessionId = session.sessionId;
			// A pinned provider session id survives a branch; the transcript id does not.
			const transcriptId = session.sessionManager.getSessionId();
			const isCurrent = async () =>
				(await isCurrentInput(command)) && !shutdownState.requested && session.sessionId === sessionId;
			if (!(await isCurrent())) return "cancelled";
			let text = command.message;
			let images = command.images;
			// The slash invocation a builtin rewrote into its prompt; queued-message matching keeps using it.
			let typedText: string | undefined;
			// Set when `/goal` holds goal continuation back for the first turn this prompt carries; released once
			// that prompt is admitted or fails, or when no prompt follows.
			let releaseGoalFirstTurn: (() => void) | undefined;
			try {
				// The client's user is attending: peers this instance is talking to get a fresh wake budget.
				if (text.trim() || images?.length) agentMesh()?.noteUserInput();
				const runner = session.extensionRunner;
				if (runner?.hasHandlers("input")) {
					const result = await runner.emitInput(text, images, "rpc");
					if (!(await isCurrent())) return "cancelled";
					if (result.handled) return "local";
					if (result.text !== undefined) text = result.text;
					if (result.images !== undefined) images = result.images;
				}
				if (!(await isCurrent())) return "cancelled";
				if (!text.trim() && !images?.length) return "local";
				if (command.type === "steer") {
					await session.steer(text, images);
					return "admitted";
				}
				if (command.type === "follow_up") {
					await session.followUp(text, images);
					return "admitted";
				}
				if (command.type === "prompt") {
					if (!ticket) return "cancelled";
					const promptTicket = ticket;
					const { streamingBehavior } = command;
					// Runs `text` as a skill when it is one; nothing when it is not and the submission is still current.
					const dispatchSkill = async (): Promise<OrderedInputOutcome | undefined> => {
						const skillResult = await dispatchRpcSkillPrompt({
							ticket: promptTicket,
							session,
							message: text,
							streamingBehavior,
							results: promptResults,
							onError: onPromptError(command.id, "prompt"),
							extensionUserMessageTracker,
							images,
							isCurrent,
							loopCapture: (skillText, start) => loopController.capture(skillText, start),
						});
						if (skillResult === "cancelled") return "cancelled";
						if (skillResult) return "admitted";
						return (await isCurrent()) ? undefined : "cancelled";
					};
					const skillOutcome = await dispatchSkill();
					if (skillOutcome) return skillOutcome;
					const builtinAbort = new AbortController();
					// For builtins that wait on the user or a model: an exit would otherwise wait for them too.
					const untilExit = () => AbortSignal.any([builtinAbort.signal, exiting.signal]);
					builtinCommandAborts.add(builtinAbort);
					let backgroundedBuiltin = false;
					// A builtin can change the session (`/session delete`): its outcome, and the prompt_result
					// it leads to, come before session_settled. Released before a returned prompt is dispatched.
					const releaseSettle = settleWatcher.hold();
					try {
						const builtinResult = await executeAcpBuiltinSlashCommand(text, {
							session,
							sessionManager: session.sessionManager,
							settings: session.settings,
							cwd: session.sessionManager.getCwd(),
							output: commandOutput => output({ type: "command_output", text: commandOutput }),
							refreshCommands: emitAvailableCommandsUpdate,
							reloadPlugins: restartExtensions =>
								session.reloadSources(restartExtensions, { refreshCommands: emitAvailableCommandsUpdate }),
							mcpManager: options.mcpManager,
							reconnectMcpServer: options.mcpManager
								? async (mcpName, selected) => {
										const manager = options.mcpManager!;
										const state = await reconnectMcpManagerServer(manager, mcpName, selected);
										if (state) {
											// RPC mode wires no tools-changed callback; refresh the
											// session binding so later prompts see the recovered tools.
											await session.refreshMCPTools(manager.getTools());
										}
										return state;
									}
								: undefined,
							signal: builtinAbort.signal,
							// `--no-ui` hosts show no dialogs, so they cannot approve a plan.
							setPlanMode: options.headless ? undefined : enabled => planController.setEnabled(enabled),
							reviewPlan: options.headless
								? undefined
								: () => planController.review(executeApprovedPlan, untilExit()),
							// Only a prompt sent with a streamingBehavior can be queued behind a running turn.
							runLoopCommand: args =>
								loopController.command(args, { queued: command.streamingBehavior !== undefined }),
							runGoalCommand: args =>
								goalController.runCommand(args, {
									queued: command.streamingBehavior !== undefined,
									onFirstTurnReserved: release => {
										releaseGoalFirstTurn = release;
									},
								}),
							startGuidedGoal: initial =>
								goalController.startGuided(initial, { queued: command.streamingBehavior !== undefined }),
							runTanCommand: hostFeatures.runTanCommand
								? async work => {
										const controller = new TanCommandController({
											session,
											sessionManager: session.sessionManager,
											settings: session.settings,
											mcpManager: options.mcpManager,
											eventBus: options.eventBus,
											subagentEventBus,
											showStatus: status => output({ type: "command_output", text: status }),
											showError: message =>
												output({ type: "notice", level: "error", message, source: "tan" }),
										});
										await controller.start(work, images, untilExit());
									}
								: undefined,
							runCommandInBackground: task => {
								backgroundedBuiltin = true;
								shutdownCoordinator.track(task().finally(() => builtinCommandAborts.delete(builtinAbort)));
							},
							notifyTitleChanged: async () => {
								output({
									type: "session_info_update",
									title: session.sessionName,
									sessionId: session.sessionManager.getSessionId(),
								});
							},
							notifyConfigChanged: async () => {
								output({ type: "config_update", model: session.model, thinkingLevel: session.thinkingLevel });
							},
						});
						if (!backgroundedBuiltin) builtinCommandAborts.delete(builtinAbort);
						if (!(await isCurrent())) return "cancelled";
						if (builtinResult !== false) {
							if (!("prompt" in builtinResult)) {
								if (builtinResult.agentInvoked === true && ticket) {
									void session.waitForIdle().then(
										() => promptResults.settle(ticket),
										(idleError: unknown) =>
											promptResults.fail(
												ticket,
												idleError instanceof Error ? idleError.message : String(idleError),
											),
									);
									return "builtin-agent";
								}
								return "local";
							}
							typedText = text;
							text = builtinResult.prompt;
						}
					} finally {
						releaseSettle();
					}
					// The prompt a builtin hands back (`/loop 2 /skill:x`) can itself be a skill.
					if (typedText !== undefined) {
						// A builtin that changed the transcript reported above; its prompt never lands in another one.
						if (session.sessionManager.getSessionId() !== transcriptId) return "cancelled";
						const outcome = await dispatchSkill();
						if (outcome) return outcome;
					}
				}
				if (!(await isCurrent()) || session.sessionManager.getSessionId() !== transcriptId || !ticket) {
					return "cancelled";
				}
				await watchAndReportPromptResult({
					ticket,
					// A loop waiting for its prompt takes this one only once it reaches the agent:
					// a prompt an extension or custom command handles locally is never repeated.
					startPrompt: onPromptAdmitted =>
						loopController.capture(text, (onPromptReachedAgent, giveBack) =>
							session.prompt(text, {
								images,
								typedText,
								...(command.type === "prompt" ? { streamingBehavior: command.streamingBehavior } : {}),
								onPromptAdmitted,
								onPromptReachedAgent,
								// A queued prompt the host takes back is no longer the loop prompt.
								onPromptQueued: queued => promptResults.queued(ticket, queued, giveBack),
								throwOnDrop: true,
							}),
						),
					results: promptResults,
					onError: onPromptError(command.id, command.type),
					extensionUserMessageTracker,
				});
				return "admitted";
			} finally {
				releaseGoalFirstTurn?.();
			}
		});
	// Abort controllers for builtin commands whose work outlives the prompt
	// response (e.g. the `/mcp reauth` browser wait, dispatched through
	// `runCommandInBackground`). Host abort and disconnect must tear those
	// down, or a tracked task parks the shutdown drain for up to five minutes
	// and can persist credentials after the client asked to abort.
	const builtinCommandAborts = new Set<AbortController>();
	const abortBuiltinCommands = (reason: string): void => {
		for (const controller of builtinCommandAborts) controller.abort(reason);
		builtinCommandAborts.clear();
	};

	// Handle a single command
	const handleCommandImpl = async (command: RpcCommand): Promise<RpcResponse> => {
		const id = command.id;

		switch (command.type) {
			case "negotiate_protocol": {
				if (command.protocolVersion !== 2)
					return error(id, "negotiate_protocol", `Unsupported RPC protocol version: ${command.protocolVersion}`);
				return success(id, "negotiate_protocol", { protocolVersion: 2 });
			}

			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				// Taken before any dispatch so a builtin that schedules a turn (e.g. `/retry`)
				// cannot start its run ahead of the prompt's event-stream position.
				const ticket = promptResults.begin(id);
				try {
					// Ack after admission, including hooks and skill image preparation, so a
					// queue edit sent after this response finds the message.
					const outcome = await dispatchOrderedUserInput(command, ticket);
					if (outcome === "local") {
						promptResults.discard(ticket);
						return success(id, "prompt", { agentInvoked: false });
					}
					if (outcome === "builtin-agent") return success(id, "prompt", { agentInvoked: true });
					if (outcome === "cancelled") promptResults.dropped(ticket);
					return success(id, "prompt");
				} catch (promptSetupError) {
					promptResults.discard(ticket);
					throw promptSetupError;
				}
			}

			case "steer":
			case "follow_up": {
				await dispatchOrderedUserInput(command, undefined);
				return success(id, command.type);
			}

			case "remove_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "remove_queued_message", "message must be a string");
				}
				if (command.queue !== "steering" && command.queue !== "followUp") {
					return error(id, "remove_queued_message", 'queue must be "steering" or "followUp"');
				}
				return fitRemoveQueuedMessageResponse(
					id,
					promptResults.withdraw(() => session.takeQueuedMessage(command.message, command.queue)),
					frameEncoder.maxIntactFrameBytes,
				);
			}

			case "promote_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "promote_queued_message", "message must be a string");
				}
				return success(id, "promote_queued_message", { promoted: session.promoteQueuedMessage(command.message) });
			}

			case "abort": {
				goalController.stopForHostAbort();
				loopController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				return success(id, "abort");
			}

			case "abort_and_restore_queue": {
				// Mirrors the TUI Esc restore: withdraw queued user input (including input the run
				// dequeued but never recorded) before aborting, so neither the aborted turn nor
				// abort()'s stranded-queue drain can run it.
				const restored = promptResults.withdraw(() => session.clearQueue({ forInterrupt: true }));
				goalController.stopForHostAbort();
				loopController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({
					reason: USER_INTERRUPT_LABEL,
					detachTools: restored.steering.length + restored.followUp.length > 0,
				});
				return fitAbortAndRestoreQueueResponse(id, restored, frameEncoder.maxIntactFrameBytes);
			}

			case "abort_and_deliver_queue": {
				// The TUI's empty Enter. Ordered behind earlier input, so a message sent just
				// before is queued by the time this runs and is the one the continuation takes.
				const aborted = await inputGate.enqueue(async () => {
					if (!(await isCurrentInput(command)) || !session.isStreaming || !session.hasInterruptibleInput) {
						return false;
					}
					await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true, detachTools: true });
					return true;
				});
				return success(id, "abort_and_deliver_queue", { aborted });
			}

			case "resume": {
				// The TUI's `.`/`c`, ordered behind earlier input like abort_and_deliver_queue.
				// Answer once the continuation is under way; a failure after that is a late error.
				await inputGate.enqueue(async () => {
					if (!(await isCurrentInput(command)) || shutdownState.requested) return;
					const admitted = Promise.withResolvers<void>();
					const resuming = session.resume({ onAdmitted: admitted.resolve });
					await Promise.race([resuming, admitted.promise]);
					resuming.catch(onPromptError(id, "resume"));
				});
				return success(id, "resume");
			}

			case "abort_and_prompt": {
				goalController.stopForHostAbort();
				loopController.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				const ticket = promptResults.begin(id);
				void dispatchOrderedUserInput(command, ticket).then(
					outcome => {
						if (outcome === "cancelled") promptResults.dropped(ticket);
						else if (outcome === "local") promptResults.completeLocal(ticket);
					},
					(cause: unknown) => {
						// Already acknowledged: owe the late same-id error and a failed prompt_result.
						const promptError = cause instanceof Error ? cause : new Error(String(cause));
						onPromptError(id, "abort_and_prompt")(promptError);
						promptResults.fail(ticket, promptError.message);
					},
				);
				return success(id, "abort_and_prompt");
			}

			case "clear_context": {
				if (session.isCompacting) {
					session.abortCompaction();
					while (session.isCompacting) await Bun.sleep(10);
				}
				const clear = Promise.withResolvers<void>();
				clearingContext = clear.promise;
				try {
					const result = await session.resetSessionContext();
					if (!result) {
						return error(id, "clear_context", new SessionBusyError("clear the context").message, "session_busy");
					}
					inputGate.commitSessionChange(command);
					// Clearing can close a paused run without an agent_end for its prompts or settle subscribers.
					promptResults.abortOpen();
					void settleWatcher.check();
					return success(id, "clear_context", { droppedCount: result.droppedCount });
				} finally {
					clearingContext = undefined;
					clear.resolve();
				}
			}

			case "new_session":
			case "switch_session":
			case "branch":
			case "fork": {
				// Fast refusal before the goal controller voids a waiting continuation;
				// fork() repeats the check after each of its own awaits.
				if (command.type === "fork" && session.isBusyForSnapshot) {
					return error(id, "fork", new SessionBusyError("fork the session").message, "session_busy");
				}
				const requestedModel =
					command.type === "switch_session" ? await resolveRequestedRpcModel(session, command) : undefined;
				const change: RpcSessionChangeCommand =
					command.type === "switch_session"
						? { ...command, sessionPath: await resolveRpcSessionPath(session.sessionManager, command) }
						: command;
				if (command.type === "new_session" && command.sessionId !== undefined) {
					await session.sessionManager.assertSessionIdAvailable(command.sessionId);
				}
				// Validation first: a refused change must not cancel the running side question.
				await stopDictationForSessionChange();
				await btw.close();
				await goalController.beginSessionChange();
				using runEnd = watchRunEnd(session);
				let result: RpcSessionChangeResult | undefined;
				try {
					result = await handleRpcSessionChange(session, change, subagentRegistry, requestedModel);
				} catch (err) {
					// fork() refuses when work started while its transition awaited.
					if (err instanceof SessionBusyError) return error(id, command.type, err.message, "session_busy");
					throw err;
				} finally {
					// Branch and fork switch files in-process without detaching a run (fork requires idle). A change that
					// throws detached the run if it ended the run that was open when it began (a switch that fails after
					// it cancelled the session's jobs closes that run without an agent_end, even when a session_switch
					// hook has started another turn since), or if no turn streams any more. A refusal (vibe mode, for
					// example) throws before the change stops the turn, so the turn's agent_end still comes.
					const detaches = command.type !== "branch" && command.type !== "fork";
					await goalController.endSessionChange({
						detachedRun: detaches && (result ? !result.data.cancelled : runEnd.ended || !session.isStreaming),
					});
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController.settled();
				}
				if (!result.data.cancelled) {
					inputGate.commitSessionChange(command);
					// `branch` leaves a live run streaming to its normal yield; new/switch detach it.
					if (command.type !== "branch" && command.type !== "fork") promptResults.abortOpen();
					// The detached run publishes no agent_end to settle on.
					void settleWatcher.check();
					await emitAvailableCommandsUpdate();
				}
				return success(id, result.type, result.data);
			}

			case "navigate_tree": {
				if (typeof command.entryId !== "string") return error(id, "navigate_tree", "entryId must be a string");
				// Validation first: a refused navigation must not cancel the running side question or touch the goal.
				if (!session.sessionManager.getEntry(command.entryId)) {
					return error(id, "navigate_tree", `Entry ${command.entryId} not found`, "entry_not_found");
				}
				// As `fork`: a run would keep writing into the branch the leaf just left.
				if (session.isBusyForSnapshot) {
					const busy = new SessionBusyError("navigate the session tree");
					return error(id, "navigate_tree", busy.message, "session_busy");
				}
				// Held from the first await to the response, as a session change holds it.
				const releaseSettle = settleWatcher.hold();
				try {
					await btw.close();
					// A goal continuation waiting to start is held until the navigation ends, then resumes (same session).
					await goalController.beginSessionChange();
					let result: NavigateTreeResult;
					try {
						result = await session.navigateTree(command.entryId, {
							summarize: command.summarize === true,
							customInstructions:
								typeof command.customInstructions === "string" ? command.customInstructions : undefined,
							// Only to detect a re-answer, which moves nothing yet: refused below, since it needs a
							// picker here.
							allowAskReopen: true,
							// Rechecked after the summary: work may have started while it ran.
							requireIdle: true,
						});
					} catch (err) {
						if (err instanceof SessionBusyError) return error(id, "navigate_tree", err.message, "session_busy");
						throw err;
					} finally {
						await goalController.endSessionChange();
						// Respond only once a resumed continuation is scheduled.
						await goalController.settled();
					}
					if (result.reopenAsk) {
						return error(
							id,
							"navigate_tree",
							"Re-answering an ask is not available over RPC; select another entry",
							"ask_reanswer_unsupported",
						);
					}
					return success(id, "navigate_tree", {
						cancelled: result.cancelled,
						aborted: result.aborted,
						editorText: result.editorText,
					});
				} finally {
					releaseSettle();
				}
			}

			case "abort_branch_summary": {
				session.abortBranchSummary();
				return success(id, "abort_branch_summary");
			}

			case "set_label": {
				if (typeof command.entryId !== "string") return error(id, "set_label", "entryId must be a string");
				if (command.label !== undefined && typeof command.label !== "string") {
					return error(id, "set_label", "label must be a string");
				}
				session.sessionManager.appendLabelChange(command.entryId, command.label);
				return success(id, "set_label");
			}

			case "open_session": {
				const requestedModel = await resolveRequestedRpcModel(session, command);
				// Validation first, as for the other session changes.
				const target = await findRpcOpenSessionTarget(session, command);
				await stopDictationForSessionChange();
				const fileBeforeOpen = session.sessionFile;
				await btw.close();
				await goalController.beginSessionChange();
				let result: RpcOpenSessionResult | undefined;
				try {
					result = await openRpcSession(session, target, subagentRegistry, requestedModel);
				} finally {
					// Opening the session that is already open leaves a live run going (see below).
					await goalController.endSessionChange({ detachedRun: session.sessionFile !== fileBeforeOpen });
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController.settled();
				}
				if (!result.cancelled) {
					inputGate.commitSessionChange(command);
					// Opening the session that is already open switches nothing and leaves a live run
					// going. Any real open (switch or new) changes the file, even when an aliased path
					// reopens a transcript with the same id.
					if (session.sessionFile !== fileBeforeOpen) promptResults.abortOpen();
					void settleWatcher.check();
					await emitAvailableCommandsUpdate();
				}
				return success(id, "open_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "get_state": {
				// A goal exit triggered by the last turn restores tools asynchronously; report after it.
				await goalController.settled();
				const queuedMessages = session.getQueuedMessages();
				const advisorOverview = session.getAdvisorStatusOverview();
				const state: RpcSessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					configuredThinkingLevel: session.configuredThinkingLevel(),
					thinkingLevels: session.getAvailableEffortSelectors(),
					isStreaming: session.isStreaming,
					isCompacting: session.isCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					interruptMode: session.interruptMode,
					continueShortcuts: [...cfgContinueShortcuts.get(session.settings)],
					sessionFile: session.sessionFile,
					sessionId: session.sessionManager.getSessionId(),
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					queuedMessageCount: session.queuedMessageCount,
					hasPendingAsyncWork: session.wakeSources !== undefined,
					// A scheduled goal continuation will start a turn: not settled. A "not settled"
					// answer opens a stretch that `session_settled` closes.
					isSettled: settleWatcher.isSettled(),
					queuedMessages: {
						steering: [...queuedMessages.steering],
						followUp: [...queuedMessages.followUp],
						liveSteered: queuedMessages.liveSteered,
					},
					todoPhases: session.getTodoPhases(),
					fastModeEnabled: session.isFastModeEnabled(),
					planModeEnabled: session.getPlanModeState()?.enabled === true,
					tokensPerSecond: calculateTokensPerSecond(session.messages, session.isStreaming),
					fastModeActive: session.isFastModeActive(),
					fastModeSupported: session.isFastModeSupported(),
					extendedContextEnabled: cfgExtendedContext.get(session.settings),
					computerActive: session.getEvalPreludes().some(prelude => prelude.name === COMPUTER_PRELUDE.name),
					dictationAvailable: isDictationAvailable(
						session.settings,
						session.modelRegistry,
						session.model?.provider,
					),
					sleepPrevention: cfgPowerSleepPrevention.get(session.settings),
					slowModeSupported: session.isSlowModeSupported(),
					slowModeEnabled: session.isSlowModeEnabled(),
					slowModeScope: session.getSlowModeScope(),
					usageLimit: session.getUsageLimitState(),
					advisorEnabled: advisorOverview.configured,
					// Stopping the runtime keeps the last statuses for the status line; a disabled advisor reports no roster.
					advisors: advisorOverview.configured
						? advisorOverview.advisors.map(({ name, status, model, reviewing }) => ({
								name,
								status,
								model,
								reviewing,
							}))
						: [],
					messageCount: session.messages.length,
					systemPrompt: session.systemPrompt,
					dumpTools: session.agent.state.tools.map(tool => ({
						name: tool.name,
						description: tool.description,
						parameters: toolWireSchema(tool),
						examples: tool.examples,
					})),
					contextUsage: session.getContextUsage(),
					modelPresets: modelPresetsState(session.settings),
					compactionBoundaries: session.compactionBoundaries,
					goal: session.getGoalModeState() ?? null,
					loop: loopController.state,
					paused: agentPauseGate.userPaused,
				};
				return success(id, "get_state", state);
			}

			case "set_fast_mode": {
				const supported = session.setFastMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_fast_mode", "Fast mode is unavailable for the current model.");
				}
				return success(id, "set_fast_mode", {
					enabled: session.isFastModeEnabled(),
					active: session.isFastModeActive(),
				});
			}

			case "set_slow_mode": {
				// A truthy non-boolean must not flip a persisted global setting.
				if (typeof command.enabled !== "boolean") {
					return error(id, "set_slow_mode", "set_slow_mode requires boolean enabled");
				}
				const supported = session.setSlowMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_slow_mode", "Slow mode is unavailable for the current model.");
				}
				return success(id, "set_slow_mode", { enabled: session.isSlowModeEnabled() });
			}

			case "set_paused": {
				if (typeof command.paused !== "boolean") {
					return error(id, "set_paused", "set_paused requires boolean paused");
				}
				if (command.paused) agentPauseGate.pause();
				else agentPauseGate.resume();
				return success(id, "set_paused", { paused: agentPauseGate.userPaused });
			}

			case "goal": {
				try {
					return success(id, "goal", await goalController.handle(command));
				} catch (goalError) {
					return error(id, "goal", goalError instanceof Error ? goalError.message : String(goalError));
				}
			}

			case "set_ask_dialog":
				return setAskDialog(command);

			case "get_available_commands": {
				return success(id, "get_available_commands", { commands: await getAvailableCommands() });
			}

			case "get_entries": {
				const envelope = success(id, "get_entries", {
					entries: [],
					leafId: session.sessionManager.getLeafId(),
					hasMore: false,
					truncated: false,
				});
				try {
					return success(
						id,
						"get_entries",
						selectRpcEntries(
							session.sessionManager,
							command,
							frameEncoder.maxIntactFrameBytes - encodedBytes(envelope),
						),
					);
				} catch (err) {
					return error(
						id,
						"get_entries",
						err instanceof Error ? err.message : String(err),
						err instanceof RpcEntriesCursorError ? err.code : undefined,
					);
				}
			}

			case "get_tree": {
				return success(id, "get_tree", {
					tree: session.sessionManager.getTree(),
					leafId: session.sessionManager.getLeafId(),
				});
			}

			case "set_todos": {
				session.commitTodoPhases(command.phases);
				const phases = session.getTodoPhases();
				return success(id, "set_todos", { todoPhases: phases });
			}

			case "set_host_tools": {
				const tools = normalizeHostToolDefinitions(command.tools);
				const rpcTools = hostToolBridge.setTools(tools);
				await session.refreshRpcHostTools(rpcTools);
				return success(id, "set_host_tools", { toolNames: tools.map(tool => tool.name) });
			}

			case "live_start":
			case "live_connect": {
				const sdpOffer = command.type === "live_connect" ? command.sdpOffer : undefined;
				// The frame is untyped input: without an offer, live_connect would open the host microphone.
				if (command.type === "live_connect" && (typeof sdpOffer !== "string" || !sdpOffer.trim())) {
					return error(id, command.type, "live_connect requires a non-empty sdpOffer");
				}
				if (dictationBridge.active) return error(id, command.type, "End dictation before starting live voice");
				if (sessionChangesInProgress > 0 || shutdownState.requested)
					return error(id, command.type, "Session is changing or shutting down");
				try {
					return success(
						id,
						command.type,
						await liveBridge.start({ voice: command.voice, instructions: command.instructions, sdpOffer }),
					);
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			case "live_stop": {
				await liveBridge.stop();
				return success(id, "live_stop");
			}

			case "live_mute": {
				try {
					return success(id, "live_mute", liveBridge.setMuted(command.muted));
				} catch (err) {
					return error(id, "live_mute", err instanceof Error ? err.message : String(err));
				}
			}

			case "dictation_start": {
				if (liveBridge.active) return error(id, "dictation_start", "End live voice before starting dictation");
				if (sessionChangesInProgress > 0 || shutdownState.requested)
					return error(id, "dictation_start", "Session is changing or shutting down");
				if (!cfgSttEnabled.get(session.settings))
					return error(id, "dictation_start", "Speech-to-text is disabled. Enable it in settings: stt.enabled");
				await dictationBridge.start(command.captureId);
				return success(id, "dictation_start");
			}

			case "dictation_stop": {
				return success(id, "dictation_stop", await dictationBridge.stop());
			}

			case "set_host_uri_schemes": {
				try {
					const schemes = hostUriBridge.setSchemes(command.schemes);
					return success(id, "set_host_uri_schemes", { schemes });
				} catch (err) {
					return error(id, "set_host_uri_schemes", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_subagent_subscription": {
				if (!subagentRegistry) {
					return error(id, "set_subagent_subscription", "Subagent event bus is unavailable");
				}
				if (!isSubagentSubscriptionLevel(command.level)) {
					return error(
						id,
						"set_subagent_subscription",
						`Invalid subagent subscription level: ${String(command.level)}`,
					);
				}
				subagentRegistry.setSubscriptionLevel(command.level);
				return success(id, "set_subagent_subscription", { level: subagentRegistry.getSubscriptionLevel() });
			}

			case "set_event_filter": {
				const events = command.events;
				if (
					events !== null &&
					(!Array.isArray(events) || !events.every(event => typeof event === "string" && event.length > 0))
				) {
					return error(id, "set_event_filter", "events must be null or an array of non-empty event type strings");
				}
				const messageUpdates = command.messageUpdates === undefined ? "full" : command.messageUpdates;
				if (messageUpdates !== "full" && messageUpdates !== "delta") {
					return error(id, "set_event_filter", 'messageUpdates must be "full" or "delta"');
				}
				return success(id, "set_event_filter", {
					events: sessionEvents.setFilter(events, messageUpdates),
					messageUpdates,
				});
			}

			case "get_subagents": {
				if (!subagentRegistry) {
					return error(id, "get_subagents", "Subagent event bus is unavailable");
				}
				return success(id, "get_subagents", { subagents: subagentRegistry.getSubagents() });
			}

			case "get_subagent_messages": {
				if (!subagentRegistry) {
					return error(id, "get_subagent_messages", "Subagent event bus is unavailable");
				}
				try {
					if (command.fromByte !== undefined && !Number.isFinite(command.fromByte)) {
						return error(id, "get_subagent_messages", "fromByte must be a finite number");
					}
					const sessionFile = subagentRegistry.resolveSessionFile(command);
					const transcript = await readRpcSubagentTranscript(sessionFile, command.fromByte);
					return success(id, "get_subagent_messages", transcript);
				} catch (err) {
					return error(id, "get_subagent_messages", err instanceof Error ? err.message : String(err));
				}
			}

			case "cancel_subagent": {
				if (!subagentRegistry) {
					return error(id, "cancel_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "cancel_subagent", "`subagentId` must be a non-empty string.");
				}
				try {
					const cancelled = await handleRpcCancelSubagent(subagentRegistry, command.subagentId);
					return success(id, "cancel_subagent", { cancelled });
				} catch (err) {
					return error(id, "cancel_subagent", err instanceof Error ? err.message : String(err));
				}
			}

			case "steer_subagent": {
				if (!subagentRegistry) {
					return error(id, "steer_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "steer_subagent", "`subagentId` must be a non-empty string.");
				}
				if (typeof command.message !== "string" || !command.message.trim()) {
					return error(id, "steer_subagent", "`message` is required for steer_subagent.");
				}
				const failure = await handleRpcSteerSubagent(subagentRegistry, command.subagentId, command.message);
				return failure ? error(id, "steer_subagent", failure) : success(id, "steer_subagent");
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				const model = await findRpcModel(session, command.provider, command.modelId);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model, command.role);
				if (command.thinkingLevel !== undefined) session.setThinkingLevel(command.thinkingLevel);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				await session.modelRegistry.awaitBackgroundRefresh();
				const models = session.getAvailableModels();
				return success(id, "get_available_models", { models });
			}

			case "get_model_picker": {
				const limit = command.limit ?? DEFAULT_MODEL_PICKER_LIMIT;
				if (!Number.isInteger(limit) || limit < 1) {
					return error(id, "get_model_picker", "`limit` must be a positive integer.");
				}
				await session.modelRegistry.awaitBackgroundRefresh();
				return success(id, "get_model_picker", modelPicker.query(command.query ?? "", limit));
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				// Pi-compatible discovery: the selectable levels for the live model,
				// including `off` where the model can stop thinking (the
				// effort-only helper excludes it). OMP-only `auto`/`inherit` are
				// intentionally omitted — that selector stays an OMP dialect.
				return success(id, "get_available_thinking_levels", {
					levels: canTurnThinkingOff(session.model)
						? [ThinkingLevel.Off, ...session.getAvailableThinkingLevels()]
						: [...session.getAvailableThinkingLevels()],
				});
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_follow_up_mode");
			}

			case "set_interrupt_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_interrupt_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Cache warming
			// =================================================================

			case "set_cache_warming": {
				if (!CACHE_WARMING_MODES.includes(command.mode)) {
					return error(id, "set_cache_warming", `Invalid cache warming mode: ${String(command.mode)}`);
				}
				const mode = session.setCacheWarmingMode(command.mode);
				return success(id, "set_cache_warming", { mode });
			}

			// =================================================================
			// Sleep prevention
			// =================================================================

			case "set_sleep_prevention": {
				if (!SLEEP_PREVENTION_MODES.includes(command.mode)) {
					return error(id, "set_sleep_prevention", `Invalid sleep prevention mode: ${String(command.mode)}`);
				}
				cfgPowerSleepPrevention.override(session.settings, command.mode);
				return success(id, "set_sleep_prevention", { mode: cfgPowerSleepPrevention.get(session.settings) });
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				// Reject rather than coerce: a falsy non-boolean such as `null` would silently share the output.
				if (command.excludeFromContext !== undefined && typeof command.excludeFromContext !== "boolean") {
					return error(id, "bash", "excludeFromContext must be a boolean");
				}
				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				// A resumed session's persisted subagents count toward its credits from the first call.
				await session.hydratePersistedSubagents();
				const stats = session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "get_context_breakdown": {
				const breakdown = computeSessionContextCategories(session);
				if (!breakdown) {
					return error(
						id,
						"get_context_breakdown",
						"Context usage is unavailable: no model is selected or its context window is unknown",
					);
				}
				return success(id, "get_context_breakdown", breakdown);
			}

			case "get_forge_items": {
				const { query, state = "open", limit = 50 } = command;
				if (query !== undefined && typeof query !== "string") {
					return error(id, "get_forge_items", "`query` must be a string.");
				}
				if (state !== "open" && state !== "all") {
					return error(id, "get_forge_items", '`state` must be "open" or "all".');
				}
				if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
					return error(id, "get_forge_items", "`limit` must be an integer from 1 to 1000.");
				}
				try {
					const cwd = session.sessionManager.getCwd();
					return success(id, "get_forge_items", await listForgeItems(cwd, { query: query?.trim(), state, limit }));
				} catch (err) {
					if (err instanceof ForgeCliError) return error(id, "get_forge_items", err.message, err.code);
					throw err;
				}
			}

			case "get_session_lease": {
				const { sessionIds } = command;
				if (!Array.isArray(sessionIds) || !sessionIds.every(sessionId => typeof sessionId === "string")) {
					return error(id, "get_session_lease", "sessionIds must be an array of strings");
				}
				return success(id, "get_session_lease", probeSessionLeases(sessionIds));
			}

			case "get_local_files": {
				const files = await listLocalFiles(sessionLocalProtocolOptions(session.sessionManager));
				return success(id, "get_local_files", {
					files: files.map(({ name, url, size, mtimeMs }) => ({ name, url, size, mtimeMs })),
				});
			}

			case "resolve_local_file": {
				if (typeof command.target !== "string") {
					return error(id, "resolve_local_file", "`target` must be a string.");
				}
				const { path } = await resolveLocalEditorTarget(
					command.target,
					sessionLocalProtocolOptions(session.sessionManager),
				);
				return success(id, "resolve_local_file", { path });
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "get_branch_messages": {
				const messages = session.getUserMessagesForBranching();
				return success(id, "get_branch_messages", { messages });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				const applied = await session.setSessionName(name, "user");
				if (!applied) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				return success(id, "set_session_name");
			}

			case "handoff": {
				if (command.local) {
					if (command.customInstructions)
						return error(id, "handoff", "Local handoff does not take custom instructions");
					const manager = session.sessionManager;
					const savedPath = await saveLocalHandoff(manager.getBranchView(), manager.getCwd(), manager);
					return success(id, "handoff", savedPath ? { savedPath } : null);
				}
				await session.compact(command.customInstructions, { mode: "handoff" });
				return success(id, "handoff", {});
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				return success(id, "get_messages", { messages: session.messages });
			}

			case "get_messages_page": {
				if (session.isStreaming || session.isCompacting)
					return error(id, "get_messages_page", RPC_MESSAGES_PAGE_BUSY_ERROR, "session_busy");
				const messages = session.messages;
				try {
					return success(
						id,
						"get_messages_page",
						pageRpcMessages(
							messages,
							{
								sessionId: session.sessionManager.getSessionId(),
								leafId: session.sessionManager.getLeafId(),
								messageCount: messages.length,
							},
							{ cursor: command.cursor, limit: command.limit },
						),
					);
				} catch (pageError) {
					return error(
						id,
						"get_messages_page",
						pageError instanceof Error ? pageError.message : String(pageError),
						pageError instanceof RpcMessagesPageError ? pageError.code : undefined,
					);
				}
			}

			// =================================================================
			// Login
			// =================================================================

			case "get_login_providers": {
				const providers = getOAuthProviders()
					.filter(provider => isLoginListed(provider, session.modelRegistry.authStorage.credentials))
					.map(provider => ({
						id: provider.id,
						name: provider.name,
						available: provider.available,
						authenticated:
							session.modelRegistry.authStorage.keys.source(provider.storeCredentialsAs ?? provider.id) !==
							undefined,
					}));
				return success(id, "get_login_providers", { providers });
			}

			case "login": {
				const knownProvider = getOAuthProviders().find(p => p.id === command.providerId);
				if (!knownProvider) {
					return error(id, "login", `Unknown OAuth provider: ${command.providerId}`);
				}
				const uiCtx = new RpcExtensionUIContext(pendingExtensionRequests, output);
				// Track whether onAuth has fired. Providers that require interactive
				// input before a browser URL cannot be satisfied headlessly; after
				// onAuth, prompt input is the pasted OAuth code/redirect URL path.
				// The login-warning acceptance is the exception: a plain yes/no the host can show.
				let authEmitted = false;
				try {
					await session.modelRegistry.authStorage.oauth.login(command.providerId, {
						onAuth: info => {
							authEmitted = true;
							output({
								type: "extension_ui_request",
								id: Snowflake.next() as string,
								method: "open_url",
								url: info.url,
								launchUrl: info.launchUrl,
								instructions: info.instructions,
							} as RpcExtensionUIRequest);
						},
						onProgress: message => {
							uiCtx.notify(message, "info");
						},
						onPrompt: async prompt => {
							if (prompt.secret) {
								throw new OAuthError(
									`Provider '${command.providerId}' requires secret input, ` +
										"which is not supported in RPC mode. Use the terminal UI to log in.",
									{ kind: "configuration", provider: command.providerId },
								);
							}
							if (!authEmitted && !prompt.riskAcknowledgement) {
								// onPrompt called before any auth URL — provider requires
								// interactive input that cannot be satisfied headlessly.
								return Promise.reject(
									new Error(
										`Provider '${command.providerId}' requires interactive prompts ` +
											"which are not supported in RPC mode. Use the terminal UI to log in.",
									),
								);
							}
							return (await uiCtx.input(prompt.message, prompt.placeholder, { timeout: 600_000 })) ?? "";
						},
					});
					await session.refreshAfterLogin(command.providerId);
					return success(id, "login", { providerId: command.providerId });
				} catch (err: unknown) {
					return error(id, "login", err instanceof Error ? err.message : String(err));
				}
			}

			case "get_logout_accounts": {
				// An absent provider would list every provider's credentials.
				if (typeof command.providerId !== "string") {
					return error(id, "get_logout_accounts", "providerId must be a string");
				}
				const accounts = await listLogoutAccounts(
					session.modelRegistry.authStorage,
					command.providerId,
					session.sessionId,
				);
				return success(id, "get_logout_accounts", { accounts });
			}

			case "logout": {
				if (typeof command.providerId !== "string" || !Number.isInteger(command.credentialId)) {
					return error(id, "logout", "providerId must be a string and credentialId an integer");
				}
				const { removed, remainingSource, signOutError } = await logoutCredential(
					session,
					command.providerId,
					command.credentialId,
				);
				if (!removed) {
					return error(id, "logout", `Credential ${command.credentialId} is not stored for ${command.providerId}`);
				}
				return success(id, "logout", { remainingSource, ...(signOutError === undefined ? {} : { signOutError }) });
			}

			// =================================================================
			// Side questions (/btw)
			// =================================================================

			case "btw": {
				const record = await btw.ask(
					command.question,
					command.recordId,
					typeof command.inject === "boolean" ? command.inject : cfgBtwInject.get(session.settings),
				);
				return success(id, "btw", { record });
			}

			case "btw_cancel":
				return success(id, "btw_cancel", { cancelled: btw.cancel(command.recordId) });

			case "get_btw_history":
				return success(id, "get_btw_history", { records: await btw.history() });

			// =================================================================
			// Word prediction
			// =================================================================

			case "predict_word": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word", INVALID_TEXT_CURSOR_ERROR);
				}
				try {
					const method = cfgSpellingAutocomplete.get(session.settings);
					const suffix = await wordPredictor.predict(method, command.text, command.cursor);
					return success(id, "predict_word", { suffix });
				} catch (err: unknown) {
					return error(id, "predict_word", err instanceof Error ? err.message : String(err));
				}
			}

			case "predict_word_feedback": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word_feedback", INVALID_TEXT_CURSOR_ERROR);
				}
				if (typeof command.suggestion !== "string" || typeof command.accepted !== "boolean") {
					return error(id, "predict_word_feedback", "suggestion must be a string and accepted a boolean");
				}
				const method = cfgSpellingAutocomplete.get(session.settings);
				if (method !== "off") {
					const query = wordQueryAt(command.text, command.cursor);
					if (query) {
						textPredictionBackend(method).feedback(
							query.before,
							query.prefix,
							command.suggestion,
							command.accepted,
						);
					}
				}
				return success(id, "predict_word_feedback");
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	const handleCommand = async (command: RpcCommand): Promise<RpcResponse> => {
		if (!Object.hasOwn(SESSION_CHANGE_TYPES, command.type)) return handleCommandImpl(command);
		return withSessionChange(() => handleCommandImpl(command));
	};

	// Deferred shutdown (pi.shutdown() from an extension) must not kill the
	// process while a background-dispatched bash still owes the client its
	// response frame. The coordinator drains tracked tasks before exiting and
	// re-checks the request as each task settles.
	const shutdownCoordinator = new RpcShutdownCoordinator({
		isShutdownRequested: () => shutdownState.requested,
		performShutdown: async () => {
			// With nothing to drain, the shutdown gets here while a project move still holds the session.
			await beginExit();
			// Route through the idempotent session.dispose() so the browser
			// reaper (releaseTabsForOwner) and other bounded teardown run before
			// the process exits. dispose() also emits `session_shutdown`, so we
			// must NOT emit it separately here or the event fires twice. Skipping
			// dispose left OMP-owned Chromium alive after RPC shutdown (#5643).
			await disposeAndExit();
		},
	});

	const dispatchFrameDeps: RpcInputFrameDeps = {
		handleCommand,
		output,
		errorResponse: error,
		trackBackgroundTask: task => shutdownCoordinator.track(task),
		pendingExtensionRequests,
		onHostToolResult: frame => hostToolBridge.handleResult(frame),
		onHostToolUpdate: frame => hostToolBridge.handleUpdate(frame),
		onHostUriResult: frame => hostUriBridge.handleResult(frame),
	};

	const inputDispatcher = new RpcInputDispatcher({
		deps: dispatchFrameDeps,
		afterSerialCommand: () => shutdownCoordinator.checkShutdownRequested(),
		acceptInput: command => inputGate.accept(command),
	});

	// Startup is over: run the frames held back meanwhile, then every later frame, through the dispatcher.
	// Side-channel frames dispatch immediately, ordinary commands serialize through inputDispatcher, and bash
	// remains background-dispatched so abort_bash can overtake it. readRpcInputFrames reads line-by-line so a
	// single malformed line is reported as an error frame and the loop keeps running instead of throwing out of
	// the reader and killing the whole process (issue #5194).
	const held = heldFrames;
	heldFrames = undefined;
	for (const parsed of held) inputDispatcher.dispatch(parsed);
	await inputRead;

	// stdin closed — RPC client is gone. Fail pending side-channel requests
	// first so active/queued commands can settle, then drain accepted work.
	pendingExtensionRequests.rejectAll("RPC client disconnected before extension UI response completed");
	hostToolBridge.close("RPC client disconnected before host tool execution completed");
	hostUriBridge.clear("RPC client disconnected before host URI request completed");
	const released = beginExit();
	await liveBridge.stop();
	await released;
	await inputDispatcher.drain();
	// A backgrounded builtin (e.g. a /mcp reauth browser wait) must not park
	// the drain: tear it down now that the client is gone.
	abortBuiltinCommands("RPC client disconnected");
	if (session.isBackgroundCompacting) session.abortCompaction("RPC client disconnected");
	await shutdownCoordinator.drain();
	subagentRegistry?.dispose();
	// Dispose the main session before exiting so the browser reaper and other
	// bounded teardown run on the stdin-EOF path too (#5643). Idempotent: a
	// prior pi.shutdown() through the coordinator makes this await settle
	// immediately. Returned rather than awaited: `runRpcMode` is typed
	// `Promise<never>`, and only returning the `Promise<never>` keeps this end
	// point unreachable for the compiler.
	return disposeAndExit();
}
