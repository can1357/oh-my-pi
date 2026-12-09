/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `omp -p "prompt"` - text output
 * - `omp --mode json "prompt"` - JSON event stream
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import {
	$flag,
	errorMessage,
	isRecord,
	logger,
	postmortem,
	prompt,
	sanitizeText,
	stringifyJsonLine,
} from "@oh-my-pi/pi-utils";
import { getSkillSlashCommandName } from "../extensibility/skills";
import { HINDSIGHT_NOTICE_SOURCE } from "../hindsight/state";
import type { MCPManager } from "../mcp/manager";
import { resolveMCPTimeoutMs } from "../mcp/timeout";
import { MNEMOPI_NOTICE_SOURCE } from "../mnemopi/embedding-notice";
import { type AgentSession, type AgentSessionEvent, SHUTDOWN_CONSOLIDATE_BUDGET_MS } from "../session/agent-session";
import { toWireEvent } from "../session/loop-end-wire";
import { COST_GATE_NOTICE_SOURCE } from "../session/cost-gate";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "../session/credential-disabled-notice";
import { isSilentAbort } from "../session/messages";
import { flushTelemetryExport } from "../telemetry-export";
import { parseSlashCommand, parseSubcommand } from "../slash-commands/helpers/parse";
import type { SlashCommandRuntime } from "../slash-commands/types";
import { SPOTLIGHT_NOTICE_SOURCE } from "../spotlight/session";
import printYieldReminderTemplate from "../prompts/system/print-yield-reminder.md" with { type: "text" };
import { holdsOwnerRun } from "../async/job-manager";
import { type AsyncResultDetails, isAsyncResultInjection } from "../session/async-job-delivery";
import { finalizeSubprocessOutput } from "../task/executor";
import { subprocessToolRegistry } from "../task/subprocess-tool-registry";
import type { StructuredSubagentSchemaMode, YieldItem } from "../task/task-details";
import { resetYieldTurnState } from "../tools/yield";
import { buildNamedToolChoice } from "../utils/tool-choice";
import { reconnectMcpManagerServer } from "../mcp/oauth-reauth";
import {
	formatPersistenceDurabilityFailure,
	formatPersistenceFailure,
	formatPersistenceNotice,
	writeStderrLineFlushed,
} from "./persistence-failure";
import { initializeExtensions } from "./runtime-init";
import { submitCliPrompt } from "./skill-command";

import { cfgPlanDefaultOnStartup, cfgPlanEnabled } from "../plan-mode/settings";
import { cfgAsyncPrintWake } from "../tools/settings";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Offset in `initialMessage` where the positional prompt starts, after stdin and `@file` text. */
	initialCommandStart?: number;
	/** If true, include thinking blocks in text output */
	printThoughts?: boolean;
	/** Whether the caller explicitly started the headless plan flow. */
	planYolo?: boolean;
	/** Manager returned by session creation; only print mode waits for its servers. */
	mcpManager?: MCPManager;
	/** `--max-time` deadline (epoch ms). It aborts running turns; the background-job wait enforces it itself. */
	deadline?: number;
	/**
	 * `--output-schema`: the run must end in a `yield` whose data matches this schema. Text mode then prints
	 * only that JSON on stdout; a run without a valid result exits 1.
	 */
	outputSchema?: unknown;
	/** `--output-schema-mode`: `strict` fails a result that violates the schema; `permissive` accepts it with a warning. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
}

/** Matches the longest built-in provider request deadline while bounding tool-loop stalls. */
export const PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS = 10 * 60_000;
/** Error exits cannot hold automation for the full normal drain budget. */
export const PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS = 30_000;
/** Largest setTimeout delay before 32-bit overflow (Node/Bun fire in ~1 ms past this). */
const MAX_TIMER_MS = 2_147_483_647;
/** Exit status of a run the cost gate stopped (`--max-cost` / `session.maxCost` reached). */
export const PRINT_MODE_COST_CAP_EXIT_CODE = 3;

/** Reminders sent to a model that stopped without yielding; the last one forces the `yield` tool. */
const MAX_YIELD_REMINDERS = 3;

/** Whether `value` is the item the `yield` handler extracts from a successful or aborted call. */
function isYieldItem(value: unknown): value is YieldItem {
	return isRecord(value) && (value.status === "success" || value.status === "aborted");
}

/** Sanitize untrusted text (server names, errors) into one stderr-safe line. */
function singleLine(text: string): string {
	return sanitizeText(text).replace(/[\r\n\t]+/g, " ");
}

/** Drop the provider-opaque replay payload (e.g. encrypted reasoning items) before printing. */
function stripProviderPayload<T extends AgentMessage>(message: T): T {
	if (!("providerPayload" in message) || message.providerPayload === undefined) return message;
	const { providerPayload: _providerPayload, ...rest } = message;
	return rest as T;
}

/**
 * Shape an event for `--mode json` output.
 *
 * Removes two classes of bloat so transcripts grow linearly with conversation
 * size instead of quadratically (a single long turn used to re-serialize its
 * whole in-progress message on every streamed delta, producing multi-GB logs):
 * - `message_update` snapshots (`message`, `assistantMessageEvent.partial`,
 *   and the `done`/`error` payloads) are dropped; only the incremental delta
 *   is printed. The authoritative message follows in `message_end`.
 * - `providerPayload` is transport-native replay state, opaque and useless
 *   outside this process.
 * - Loop pauses and the run's end keep the JSON stream's per-loop `agent_end`
 *   shape (`isTerminal`, `yielded`, `awaitingAsyncWork`; see `loop-end-wire.ts`).
 */
export function printableEvent(sessionEvent: AgentSessionEvent): unknown {
	const event = toWireEvent(sessionEvent);
	switch (event.type) {
		case "tool_stream_update":
			return { type: event.type, toolCallId: event.toolCallId, toolName: event.toolName };
		case "message_update": {
			const streamEvent = event.assistantMessageEvent;
			if (streamEvent.type === "done" || streamEvent.type === "error") {
				return {
					type: "message_update",
					assistantMessageEvent: { type: streamEvent.type, reason: streamEvent.reason },
				};
			}
			const { partial: _partial, ...rest } = streamEvent;
			return { type: "message_update", assistantMessageEvent: rest };
		}
		case "message_start":
		case "message_end":
			return { ...event, message: stripProviderPayload(event.message) };
		case "turn_end":
			return {
				...event,
				message: stripProviderPayload(event.message),
				toolResults: event.toolResults.map(stripProviderPayload),
			};
		case "agent_end":
			return { ...event, messages: event.messages.map(stripProviderPayload) };
		default:
			return event;
	}
}

/**
 * Serialized print-mode stdout.
 *
 * process.stdout.write is fire-and-forget: a large final record (e.g. a
 * multi-MB agent_end) can be dropped when the process exits before the pipe
 * drains, truncating the record mid-line while the process still exits 0.
 * Only one write is in flight. Coalesce records already waiting behind it,
 * never delaying an isolated record to fill a batch. Shutdown blocks on
 * {@link drained}. Same truncation class as issue #5309 (issue #7635).
 */
class SerialStdout {
	#tail: Promise<void> = Promise.resolve();
	#queued?: { text: string };
	#failure?: { error: unknown };

	writeLine(text: string): void {
		if (this.#failure) return;
		// Cap combined chunks in UTF-16 code units without scanning UTF-8 bytes.
		// Large records pass through intact, without copying them into another string.
		if (this.#queued && this.#queued.text.length + text.length <= 16 * 1024) {
			this.#queued.text += text;
			return;
		}
		const batch = { text };
		this.#queued = batch;
		this.#tail = this.#tail.then(async () => {
			if (this.#queued === batch) this.#queued = undefined;
			if (this.#failure) return;
			try {
				const { promise, resolve, reject } = Promise.withResolvers<void>();
				process.stdout.write(batch.text, err => (err ? reject(err) : resolve()));
				await promise;
			} catch (error) {
				// Stop at the first failed write, even if shutdown hasn't joined the tail yet.
				this.#failure = { error };
			}
		});
	}

	/** Settles once every line written so far has drained; rejects with the first write error. */
	async drained(): Promise<void> {
		await this.#tail;
		if (this.#failure) throw this.#failure.error;
	}
}

/**
 * Run in print (single-shot) mode.
 *
 * Sends prompts, writes the selected output format, disposes the session, and
 * returns the process exit code for the completed turn.
 */
export async function runPrintMode(session: AgentSession, options: PrintModeOptions): Promise<number> {
	const stdout = new SerialStdout();
	// A signal (SIGINT/SIGTERM/SIGHUP) landing mid-turn drives the exit code
	// through postmortem (130/143/129). Record the reason so the aborted-response
	// branch below never races that with its own ordinary failure status.
	let signalReason: postmortem.Reason | undefined;
	const cancelSignalTeardown = postmortem.register("print-mode-session", async reason => {
		signalReason = reason;
		// Join stdout only after dispose: event forwarding stays live through its
		// bounded run drain, so a tool settling there still enqueues its terminal
		// record. Postmortem exits once this callback settles (issue #18450).
		try {
			await session.dispose({ reason, mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS });
		} catch (error) {
			// The disposal failure stays primary; a write error behind it is secondary.
			await stdout.drained().catch(() => {});
			throw error;
		}
		await stdout.drained();
	});
	try {
		return await runPrintModeCore(session, options, stdout, () => signalReason !== undefined);
	} finally {
		cancelSignalTeardown();
	}
}

async function runPrintModeCore(
	session: AgentSession,
	options: PrintModeOptions,
	stdout: SerialStdout,
	signalTeardownActive: () => boolean,
): Promise<number> {
	const {
		mode,
		messages = [],
		initialMessage,
		initialImages,
		initialCommandStart,
		printThoughts,
		planYolo = false,
	} = options;
	session.disableStopTimeTodoReminders();

	// Emit session header for JSON mode
	if (mode === "json") {
		const header = session.sessionManager.getHeader();
		if (header) {
			stdout.writeLine(`${stringifyJsonLine(header)}\n`);
		}
	}
	// Set up extensions for print mode (no UI, no command context)
	await initializeExtensions(session, {
		mode: mode === "json" ? "json" : "print",
		reportSendError: (action, err) => {
			process.stderr.write(
				`Extension ${action === "extension_send" ? "sendMessage" : "sendUserMessage"} failed: ${err.message}\n`,
			);
		},
		reportRuntimeError: err => {
			process.stderr.write(`Extension error (${err.extensionPath}): ${err.error}\n`);
		},
	});

	// `plan.defaultOnStartup` opens fresh *interactive* sessions in plan mode so a
	// human can review the plan before it executes. Headless print mode has no
	// surface to review, approve, or exit a plan from, and the turn carries no
	// deterministic way out of plan mode — the model must voluntarily submit a
	// valid plan with `propose`, and when it does not the run strands until
	// the deadline (issue #8272). So do not honor the startup default here; the
	// supported headless plan flow is `--plan-yolo` (auto-approve → implement),
	// which is wired independently through the prewalk coordinator.
	const planStartupIgnored =
		cfgPlanDefaultOnStartup.get(session.settings) &&
		cfgPlanEnabled.get(session.settings) &&
		session.sessionManager.buildSessionContext().messages.length === 0 &&
		!session.sessionManager.getEntries().some(entry => entry.type === "mode_change") &&
		!planYolo;
	if (planStartupIgnored) {
		process.stderr.write(
			"Note: plan.defaultOnStartup is ignored in print mode (no interactive surface to review the plan). Use --plan-yolo for a headless plan flow.\n",
		);
	}

	// process.stderr.write is fire-and-forget as well: a diagnostic buffered
	// behind a backpressured pipe would still be undelivered when runPrintMode
	// returns, and the caller drains stdout only. Serialize the persistence
	// diagnostics and await the tail before returning.
	let stderrTail: Promise<void> = Promise.resolve();
	const writeStderrLine = (line: string): void => {
		stderrTail = stderrTail
			.then(() => writeStderrLineFlushed(line))
			// A stderr that throws (EPIPE) must not poison the tail: it would skip
			// every later diagnostic and reject the awaited tail below.
			.catch(() => {});
	};
	// Route slash input through the shared dispatcher so builtins run locally
	// (e.g. `/mcp reauth <name>` opens the browser) instead of prompting the
	// model with the literal text. Unknown or non-slash input falls through to
	// the model; a `{ prompt }` residual is forwarded. Diagnostics go to stderr
	// so stdout stays pure model output (critical in JSON mode).
	// The runtime is rebuilt per dispatch: an earlier positional message (e.g.
	// `/move`, `/wt`) may have changed the session cwd, and manager state may
	// have moved since the last one.
	const mcpManager = options.mcpManager;
	const builtinRuntimeFor = (): SlashCommandRuntime => ({
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		cwd: session.sessionManager.getCwd(),
		output: writeStderrLine,
		refreshCommands: () => {},
		reloadPlugins: () => Promise.resolve(),
		mcpManager,
		reconnectMcpServer: mcpManager
			? async (name, selected) => {
					const state = await reconnectMcpManagerServer(mcpManager, name, selected);
					if (state) {
						// Print mode wires no tools-changed callback; refresh the
						// session binding so later prompts see the recovered tools.
						await session.refreshMCPTools(mcpManager.getTools());
					}
					return state;
				}
			: undefined,
		// `/retry` only schedules its continuation (`session.retry()` posts a
		// post-prompt task) and returns before the retried turn streams: hold
		// the dispatch open until the session is idle — same pairing as the
		// ACP runtime — or the next CLI-authored message would prompt ~1ms
		// later and race the just-scheduled turn it should follow.
		keepTurnOpenUntilIdle: async () => {
			await session.waitForIdle();
		},
	});
	// Whether a dispatched command consumed an input but failed (usage error,
	// unknown server, refused operation). Print mode is automation surface: a
	// failed `/mcp reauth` must not exit 0, or scripts treat a failed
	// reauthorization as success.
	let builtinFailed = false;
	// Whether any input reached the model as a prompt this invocation. A run
	// where every input was consumed locally creates no assistant turn, so the
	// persisted previous turn must not be reprinted or its old stop reason
	// reused as this run's exit status.
	let admittedAgentTurn = false;
	// The session's cost-cap refusal when the last admitted turn started; a newer one stopped that turn.
	let costCapRefusalBeforeTurn = session.costCapRefusal;
	// The print-mode-dispatched commands. Only commands whose runtime hooks
	// are real in the headless runtime belong here: each runs a session API
	// (`/mcp reauth` engine, `session.compact`,
	// `session.retry`). Commands whose hooks would be stubs
	// (`/reload-plugins` and friends) stay undispatched, and so does
	// `/stats`: its dashboard server is in-process (`Bun.serve` inside this
	// one-shot run), so launching it would open a browser tab that dies with
	// the process and report a success the run cannot deliver. Keeping the
	// process alive until the dashboard closes is a separate design
	// decision; until then `/stats` keeps the historic prompt-the-literal
	// behavior of every undispatched command.
	// Matched with the dispatcher's own parser, so `/compact:focus` and
	// `/compact focus` are treated alike; `/mcp` dispatches only `reauth`.
	const PRINT_DISPATCHED_COMMANDS: Record<string, true> = { compact: true, handoff: true, retry: true };
	/**
	 * Dispatch a CLI-authored message as a local command, if it is one.
	 * Only CLI-authored input (`messages`, the positional/-p args) is ever
	 * dispatched. The merged stdin/@file `initialMessage` is attacker-shaped
	 * end to end — `curl … | omp "summarize"` must never run a slash payload
	 * from the pipe as a command — so it always prompts the model as text.
	 * Commands outside the dispatched list keep the historic behavior of
	 * prompting the model with the literal text. Returns whether the message
	 * was consumed locally.
	 */
	const dispatchCliMessage = async (message: string): Promise<boolean> => {
		const parsed = parseSlashCommand(message);
		const dispatched =
			parsed !== null &&
			(parsed.name === "mcp"
				? parseSubcommand(parsed.args).verb === "reauth"
				: Object.hasOwn(PRINT_DISPATCHED_COMMANDS, parsed.name));
		if (!dispatched) return false;
		// `/retry` schedules its model turn outside `promptTurn`
		// (`session.retry()` posts the continuation as a post-prompt task),
		// so run `promptTurn`'s pre-turn prep BEFORE the command executes:
		// the readiness binding (`waitForStartup` + `refreshMCPTools`), the
		// strict `OMP_MCP_REQUIRE_READY` gate, the working indicator, and
		// the uncommitted text output. Without it the retried turn would
		// stream without the MCP tools turn one gets, strict automation
		// would pass on a run it should fail, and turn recovery would treat
		// buffered text as already committed.
		if (parsed.name === "retry" && !(await prepareAgentTurn())) {
			// The strict gate refused the turn the command would schedule:
			// reported, consumed without executing, and the run exits 1.
			return true;
		}
		const { executeAcpBuiltinSlashCommand } = await import("../slash-commands/acp-builtins");
		const refusalBeforeCommand = session.costCapRefusal;
		const result = await executeAcpBuiltinSlashCommand(message, builtinRuntimeFor());
		// The allow-list only matches registered commands, so `false` (not a
		// command) and a `{ prompt }` residual cannot occur; stay defensive.
		if (result === false || "prompt" in result) return false;
		if (result.failed) builtinFailed = true;
		// A builtin that scheduled a real agent turn (`/retry`) admitted that
		// turn: its answer (and stop reason) belong to this run.
		if (result.agentInvoked) {
			admittedAgentTurn = true;
			costCapRefusalBeforeTurn = refusalBeforeCommand;
		}
		// A recovery command may have repaired a server the strict gate
		// failed on, so the gate re-evaluates before the next model turn.
		return true;
	};

	// Discriminates a store failure from any other dispose rejection below.
	let persistenceFailure: Error | undefined;
	session.sessionManager.onPersistenceError(error => {
		persistenceFailure = error;
		writeStderrLine(formatPersistenceFailure(error.message));
	});
	session.sessionManager.onPersistenceNotice(notice => {
		writeStderrLine(`Warning: ${formatPersistenceNotice(notice)}`);
	});

	// With an output schema the run's result is its terminal `yield`: collect every accepted one.
	const schemaRun = options.outputSchema !== undefined;
	const yieldItems: YieldItem[] = [];
	let yielded = false;
	// The run was aborted on purpose after a forced final section yield delivered the result.
	let yieldAbortSent = false;
	const yieldHandler = schemaRun ? subprocessToolRegistry.getHandler("yield") : undefined;
	/**
	 * Only results of jobs that hold the run supersede a yield: a passive job (`cmd &`, delivered as
	 * `passive-job-result`) can never re-wake the run, so its result is only noted. The delivery message is
	 * the same either way; the job manager tells them apart. A job already gone counts as holding, as in the executor.
	 */
	const holdsRunDelivery = (message: AgentMessage): boolean => {
		const manager = session.asyncJobManager;
		const jobs = message.role === "custom" ? (message.details as AsyncResultDetails | undefined)?.jobs : undefined;
		if (!manager || !jobs?.length) return true;
		return jobs.some(({ jobId }) => {
			const job = manager.getJob(jobId);
			return !job || holdsOwnerRun(job);
		});
	};
	/** Forget the recorded result: a new prompt, or a background result that supersedes it, demands a fresh yield. */
	const resetYieldState = (): void => {
		if (!schemaRun) return;
		yieldItems.length = 0;
		yielded = false;
		yieldAbortSent = false;
		resetYieldTurnState(session.getToolByName("yield"));
	};

	// Always subscribe to enable session persistence via _handleAgentEvent
	session.subscribe(event => {
		if (
			yieldHandler &&
			event.type === "message_start" &&
			yielded &&
			!yieldAbortSent &&
			isAsyncResultInjection(event.message) &&
			holdsRunDelivery(event.message)
		) {
			// A background result arriving after a recorded yield supersedes it, as in the task executor, unless
			// the run is already being ended on a forced final yield (the executor's aborted-run guard):
			// the model must yield again, and the ladder demands it if it does not.
			resetYieldState();
		}
		if (yieldHandler && event.type === "tool_execution_end" && event.toolName === "yield") {
			const item = yieldHandler.extractData?.({
				toolName: event.toolName,
				toolCallId: event.toolCallId,
				args: {},
				result: event.result,
				isError: event.isError,
			});
			if (isYieldItem(item)) {
				yieldItems.push(item);
				const incremental = Array.isArray(item.type) && item.type.length > 0;
				const forcedFinal = session.forcedFinalYield;
				// An incremental section does not end the run unless it is the forced final yield or completes it.
				if (!incremental || item.complete === true || item.status === "aborted" || forcedFinal) yielded = true;
				if (incremental && forcedFinal && item.complete !== true) {
					// The pinned tool choice would keep the model submitting sections: end the run, as the executor does.
					yieldAbortSent = true;
					session.abort().catch(error => logger.debug("Print yield abort failed", { error: errorMessage(error) }));
				}
			}
		}
		// In JSON mode, output all events
		if (mode === "json") {
			stdout.writeLine(`${stringifyJsonLine(printableEvent(event))}\n`);
		} else if (
			event.type === "notice" &&
			(event.source === CREDENTIAL_DISABLED_NOTICE_SOURCE ||
				event.source === COST_GATE_NOTICE_SOURCE ||
				event.source === HINDSIGHT_NOTICE_SOURCE ||
				event.source === MNEMOPI_NOTICE_SOURCE ||
				event.source === SPOTLIGHT_NOTICE_SOURCE)
		) {
			// Text mode renders no session notices, but an automatic sign-out must not stay
			// hidden behind a sibling account that quietly answers the prompt, a run must
			// say when it crossed its cost thresholds, a memory failure must not pass
			// as an answer that used memories, and Spotlight must say when it lost its
			// credential or Cloud access and fell back to unranked cuts.
			writeStderrLine(event.source === COST_GATE_NOTICE_SOURCE ? event.message : `Warning: ${event.message}`);
		} else if (event.type === "auto_retry_start") {
			// Text mode shows only `Working...` while a turn runs; a turn stuck retrying
			// (offline, an outage) must say why instead of looking like a slow answer.
			writeStderrLine(`Retrying (${event.attempt}/${event.maxAttempts}): ${singleLine(event.errorMessage)}`);
		}
	});

	const timeoutMs = resolveMCPTimeoutMs();
	const strict = $flag("OMP_MCP_REQUIRE_READY");
	let strictMCPFailure = false;
	// Warn once per unavailable server across evaluations: readiness is
	// re-evaluated after a dispatched recovery command, and a still-broken
	// server must not repeat its warning on every pass.
	const warnedUnavailable = new Set<string>();
	/** Await manager startup and bind its current tool set; report unavailable server names. */
	const evaluateReadiness = async (): Promise<string[]> => {
		if (!options.mcpManager) return [];
		const readiness = await options.mcpManager.waitForStartup(timeoutMs);
		// The manager's initial callback may have fired before SDK wiring, or a
		// reconnect may have fired it without awaiting the session mutation.
		// Refresh is serialized by AgentSession, so turn one sees the final snapshot.
		await session.refreshMCPTools(options.mcpManager.getTools());
		const unavailable: string[] = [];
		for (const name of readiness.pending) {
			const server = singleLine(name);
			unavailable.push(server);
			if (warnedUnavailable.has(server)) continue;
			warnedUnavailable.add(server);
			const after = timeoutMs > 0 ? ` after ${timeoutMs}ms` : "";
			writeStderrLine(`Warning: MCP server "${server}" not ready${after}; its tools are unavailable for this run.`);
		}
		for (const { name, error } of readiness.failed) {
			const server = singleLine(name);
			unavailable.push(server);
			if (warnedUnavailable.has(server)) continue;
			warnedUnavailable.add(server);
			writeStderrLine(
				`Warning: MCP server "${server}" failed to connect: ${singleLine(error)}; its tools are unavailable for this run.`,
			);
		}
		return unavailable;
	};
	// Readiness is evaluated lazily — before the first model turn, and again
	// after a dispatched recovery command — never up front: `/mcp reauth` must
	// run before the strict gate decides, or strict automation could never
	// repair the very server the gate failed on.
	let unavailable: string[] = [];
	let readinessDirty = true;
	const ensureReadiness = async (): Promise<void> => {
		if (!readinessDirty) return;
		unavailable = await evaluateReadiness();
		readinessDirty = false;
	};
	const reportStrictFailure = (): void => {
		if (strictMCPFailure) return;
		writeStderrLine(`Error: MCP servers not ready: ${unavailable.join(", ")}`);
		strictMCPFailure = true;
	};

	let wroteTextWorkingIndicator = false;
	const writeTextWorkingIndicator = (): void => {
		if (mode !== "text" || wroteTextWorkingIndicator) return;
		process.stderr.write("Working...\n");
		wroteTextWorkingIndicator = true;
	};
	/**
	 * Pre-turn prep shared by `promptTurn` and the dispatched
	 * turn-scheduling commands (`/retry`): readiness binding, the strict
	 * gate, the working indicator, and the uncommitted text output. Returns
	 * whether the turn may run.
	 */
	const prepareAgentTurn = async (): Promise<boolean> => {
		await ensureReadiness();
		if (strict && unavailable.length > 0) {
			reportStrictFailure();
			return false;
		}
		resetYieldState();
		writeTextWorkingIndicator();
		if (mode === "text") session.setTextOutputCommitted(false);
		return true;
	};
	// Read only once a prompt parses as `/skill:<name>`.
	const cliPromptHost = {
		session,
		get skillCommands() {
			return new Map(
				session.skillsSettings?.enableSkillCommands === false
					? []
					: session.skills.map(skill => [getSkillSlashCommandName(skill), skill] as const),
			);
		},
	};
	/**
	 * Prompt the model with one input, gated on strict MCP readiness. A `/skill:<name>` in the positional text (from
	 * `commandStart`) runs that skill; stdin and `@file` text never select one.
	 */
	const promptTurn = async (
		text: string,
		images?: PrintModeOptions["initialImages"],
		commandStart?: number,
	): Promise<void> => {
		if (!(await prepareAgentTurn())) return;
		admittedAgentTurn = true;
		costCapRefusalBeforeTurn = session.costCapRefusal;
		await logger.time("print:prompt", () => submitCliPrompt(cliPromptHost, text, { images, commandStart }));
	};

	// Inputs run in order. The merged stdin/@file message is never dispatched
	// (see dispatchCliMessage): it always prompts the model with its text.
	if (initialMessage !== undefined) {
		await promptTurn(initialMessage, initialImages, initialCommandStart);
	}
	// Remaining messages are CLI-authored: dispatch the recovery command as
	// reached, prompt everything else.
	for (const message of messages) {
		if (strictMCPFailure) break;
		if (await dispatchCliMessage(message)) {
			readinessDirty = true;
			continue;
		}
		await promptTurn(message);
	}
	// A run with no model turn (every input consumed locally, or none) still
	// reports strict unreadiness: `OMP_MCP_REQUIRE_READY=1 omp -p '/mcp reauth
	// foo'` that failed to repair its server exits with the strict error, not
	// only the builtin's own failure.
	if (strict && !admittedAgentTurn && !strictMCPFailure) {
		await ensureReadiness();
		if (unavailable.length > 0) reportStrictFailure();
	}

	// Default (`async.printWake`, forced by `--wait-async`): background jobs the run started
	// would otherwise be cancelled by the dispose below. Keep the process alive until
	// the run ends: each job's async-result (or a child agent's message) resumes the
	// same run for another loop, and the session ends the run once no wake source
	// remains. This runs before the headless advisor drain because these follow-ups
	// are primary turns whose answer print mode still reports. The `--max-time`
	// deadline only aborts running turns, not a paused run or a retry backoff sleep,
	// so the wait races it; reaching it cancels the jobs and any pending retry
	// (dispose below) and fails the run. Signal teardown disposes the session, which
	// ends the wait.
	let deadlineExpired = false;
	const printWake = admittedAgentTurn && !strictMCPFailure && cfgAsyncPrintWake.get(session.settings);
	// A schema run also spends reminder turns, which the same deadline must be able to stop.
	const remindsForYield = schemaRun && admittedAgentTurn && !strictMCPFailure;
	const deadlineReached = Promise.withResolvers<true>();
	// setTimeout overflows past 2^31-1 ms and fires in ~1 ms (#12375), and `--max-time 600h`
	// is valid: wait in bounded slices and recheck the absolute deadline after each one.
	let deadlineTimer: NodeJS.Timeout | undefined;
	const armDeadline = (): void => {
		if (options.deadline === undefined) return;
		const remaining = options.deadline - Date.now();
		if (remaining <= 0) deadlineReached.resolve(true);
		else deadlineTimer = setTimeout(armDeadline, Math.min(remaining, MAX_TIMER_MS));
	};
	// Dispose cancels the jobs and retry recovery; an abandoned wait then resolves or rejects unobserved.
	const expires = async (work: Promise<void>): Promise<boolean> => {
		if (!(await Promise.race([work.then(() => false), deadlineReached.promise]))) return false;
		work.catch(() => {});
		return true;
	};
	/** Wait for the run to end, background wakes included, within the deadline. */
	const settleRun = async (): Promise<void> => {
		if (!printWake) return;
		// A run that ended just as the deadline fired is complete: its answer stands.
		deadlineExpired = (await expires(session.waitForRunEnd())) && session.isRunActive;
		if (deadlineExpired) {
			writeStderrLine("Error: --max-time reached before the run ended; unfinished holding jobs were cancelled.");
		}
	};
	try {
		if (printWake || remindsForYield) armDeadline();
		await settleRun();

		// A top-level model often ends with prose instead of the `yield` the schema run needs. Remind it up
		// to MAX_YIELD_REMINDERS times, forcing the tool on the last one, as the task executor does. Every
		// reminder starts only once the run has ended, and the last one is followed by the same wait, so no
		// job a reminder turn started is cancelled unseen. A provider error, the cost cap, the `--max-time`
		// deadline or signal teardown ends the ladder: another prompt would hit the same wall.
		if (remindsForYield) {
			const yieldToolChoice = buildNamedToolChoice("yield", session.model);
			let attempt = 0;
			while (!yielded && !deadlineExpired && attempt < MAX_YIELD_REMINDERS) {
				if (signalTeardownActive()) break;
				if (options.deadline !== undefined && Date.now() >= options.deadline) {
					deadlineExpired = true;
					writeStderrLine("Error: --max-time reached before the model called yield.");
					break;
				}
				const last = session.getLastAssistantMessage();
				if (!last || last.stopReason === "error") break;
				if (session.costCapRefusal !== costCapRefusalBeforeTurn) break;
				// A run still open here is a scheduling pause (without `async.printWake` nothing waited for it):
				// something can wake it, so a reminder would not count yet.
				if (session.isRunActive) break;
				attempt++;
				const final = attempt === MAX_YIELD_REMINDERS;
				const reminder = prompt.render(printYieldReminderTemplate, {
					attempt,
					maxAttempts: MAX_YIELD_REMINDERS,
					final,
				});
				// The last chance: the next accepted yield ends the run even when it is an incremental section.
				if (final) session.forcedFinalYield = true;
				let failed = false;
				const turn = (async (): Promise<void> => {
					try {
						await session.prompt(reminder, {
							attribution: "agent",
							synthetic: true,
							runCommands: false,
							...(final && yieldToolChoice ? { toolChoice: yieldToolChoice } : {}),
						});
						await session.waitForIdle();
					} catch (error) {
						failed = true;
						// An abort print mode sent itself (forced section, deadline) rejects the prompt: not a failure.
						const deadlinePassed = options.deadline !== undefined && Date.now() >= options.deadline;
						if (deadlinePassed && !deadlineExpired && !signalTeardownActive() && !yielded) {
							// The agent's own deadline abort can reject the prompt before print mode's timer fires.
							deadlineExpired = true;
							writeStderrLine("Error: --max-time reached before the model called yield.");
						} else if (!signalTeardownActive() && !yieldAbortSent && !deadlinePassed) {
							writeStderrLine(`Error: yield reminder failed: ${singleLine(errorMessage(error))}`);
						}
					} finally {
						session.forcedFinalYield = false;
					}
				})();
				if ((await expires(turn)) && !(yielded && !session.isRunActive)) {
					deadlineExpired = true;
					writeStderrLine(
						yielded
							? "Error: --max-time reached before the run ended; unfinished holding jobs were cancelled."
							: "Error: --max-time reached before the model called yield.",
					);
					break;
				}
				if (failed) break;
				await settleRun();
			}
		}
	} finally {
		clearTimeout(deadlineTimer);
	}

	// From this point onward a late blocker must be recorded without starting a
	// primary turn whose response print mode would never emit.
	session.prepareForHeadlessAdvisorDrain();
	// Past --max-time a follow-up turn can still sit in retry backoff, which this wait
	// includes and only dispose cancels: skip it so teardown can run.
	if (!deadlineExpired) await session.waitForIdle();

	// Read via the session accessor, not the raw state tail: a classifier
	// refusal is pruned from active context at settle, and an aborted turn
	// can trail synthetic tool results — both would hide the terminal
	// assistant message (and its error) from a last-element read.
	const assistantMsg = admittedAgentTurn ? session.getLastAssistantMessage() : undefined;
	// A request refused during the last admitted turn ends the run short of an
	// answer; the refusal (already on stderr, or a `cost-gate` notice in the JSON
	// stream) is the outcome, with its own exit code.
	const costCapped = admittedAgentTurn && !strictMCPFailure && session.costCapRefusal !== costCapRefusalBeforeTurn;
	// The terminal stop reason decides the process exit code in every output
	// mode: `--mode json` used to report success for the same turn-fatal error
	// text mode exits 1 on (issue #11498). Silent aborts (plan-mode compaction
	// transitions) and aborts initiated by signal teardown stay non-fatal here;
	// postmortem owns the signal-specific exit code (130/143/129).
	const terminalFailure =
		!strictMCPFailure &&
		!costCapped &&
		assistantMsg !== undefined &&
		(assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") &&
		!isSilentAbort(assistantMsg) &&
		// The abort that ended a forced final section yield delivered the result; it is not a failure.
		!(yieldAbortSent && yielded) &&
		!signalTeardownActive();

	// An output-schema run delivers its result from the `yield`, never from the assistant's prose.
	let schemaFailed = false;
	if (schemaRun && !terminalFailure && !strictMCPFailure && !deadlineExpired && !costCapped) {
		// The base path's note for a run that stopped normally but carries an error message.
		if (
			mode === "text" &&
			assistantMsg?.errorMessage &&
			assistantMsg.stopReason !== "error" &&
			assistantMsg.stopReason !== "aborted"
		) {
			process.stderr.write(`${sanitizeText(assistantMsg.errorMessage)}\n`);
		}
		const finalized = finalizeSubprocessOutput({
			rawOutput: "",
			exitCode: 0,
			stderr: "",
			doneAborted: false,
			signalAborted: signalTeardownActive(),
			yieldItems,
			outputSchema: options.outputSchema,
			outputSchemaMode: options.outputSchemaMode,
			outputSchemaSource: "caller",
		});
		if (!finalized.hasYield) {
			schemaFailed = true;
			// A signal ended the run before it could yield: postmortem owns that exit, not this diagnostic.
			if (!signalTeardownActive()) {
				writeStderrLine(
					// Without `async.printWake` nothing waited for a run paused on a background job.
					session.isRunActive
						? "Error: the run was still waiting on background jobs and produced no yield; nothing was printed. Use --wait-async (or async.printWake) to wait for them."
						: "Error: the model finished without calling yield; no result was produced.",
				);
			}
		} else if (finalized.abortedViaYield || finalized.exitCode !== 0) {
			schemaFailed = true;
			writeStderrLine(`Error: ${singleLine(finalized.stderr)}`);
		} else {
			const structured = finalized.structuredOutput;
			if (mode === "text") stdout.writeLine(`${JSON.stringify(structured?.data)}\n`);
			if (structured?.status === "invalid") {
				writeStderrLine(
					`Warning: the result does not match --output-schema: ${singleLine(structured.error ?? "")}`,
				);
			}
		}
		session.setTextOutputCommitted(true);
	}

	// In text mode, output the final response. A terminal failure prints only
	// the error line below; JSON mode already emitted the assistant message and
	// stop reason through the event subscription.
	if (!schemaRun && mode === "text" && !terminalFailure && !strictMCPFailure && !deadlineExpired && !costCapped) {
		if (assistantMsg) {
			if (
				assistantMsg.errorMessage &&
				assistantMsg.stopReason !== "error" &&
				assistantMsg.stopReason !== "aborted"
			) {
				process.stderr.write(`${sanitizeText(assistantMsg.errorMessage)}\n`);
			}

			// Output text content; narration the provider returned as thinking is part of the reply.
			for (const content of presentNarrationAsAnswer(assistantMsg).content) {
				if (content.type === "text") {
					stdout.writeLine(`${sanitizeText(content.text)}\n`);
				} else if (printThoughts && content.type === "thinking" && content.thinking.trim().length > 0) {
					stdout.writeLine(`${sanitizeText(content.thinking)}\n`);
				}
			}
		}
		session.setTextOutputCommitted(true);
	}

	// A turn-fatal exit cannot hold automation for the full normal drain budget. A run
	// past --max-time skips the drain entirely: its jobs are still live until dispose.
	if (!strictMCPFailure && !deadlineExpired) {
		// Print mode's drain budget covers a fallback-chain switch; the reviewer's
		// verdict is the point of a headless advisor run, so wait through recovery,
		// and wait on `strict` reviewers past the budget like every primary boundary.
		await session.waitForAdvisorCatchup(
			terminalFailure || costCapped || schemaFailed
				? PRINT_MODE_ERROR_ADVISOR_DRAIN_TIMEOUT_MS
				: PRINT_MODE_ADVISOR_DRAIN_TIMEOUT_MS,
			{ waitThroughRecovery: true, strictWithoutDeadline: true },
		);
	}
	// Error spans must reach the exporter; the postmortem `exit` handler can't await.
	if (terminalFailure) await flushTelemetryExport();

	// Block shutdown until every serialized stdout write (including the final
	// agent_end and late JSON advisor events) has drained; process.exit would
	// otherwise discard the buffered tail and truncate the last record.
	// Dispose before returning the status instead of hard-exiting ahead of it:
	// the awaited `dispose()` runs the browser reaper (releaseTabsForOwner), so
	// an OMP-owned Chromium cannot survive the exit (issue #5643).
	//
	// A latched store failure rethrows from `dispose()`; report it as lost
	// durability rather than letting it escape as a raw fatal dump.
	let durabilityFailure = false;
	try {
		await stdout
			.drained()
			.finally(() => session.dispose({ mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS }));
	} catch (error) {
		if (!persistenceFailure || error !== persistenceFailure) throw error;
		durabilityFailure = true;
		// The store is still failing at teardown, so this is the moment the
		// transcript stops being retryable and becomes lost.
		writeStderrLine(formatPersistenceDurabilityFailure(persistenceFailure.message));
		await stderrTail;
	}

	// Event forwarding stays live during disposal (e.g. a settling tool).
	await stdout.drained();

	// Text mode reports the terminal failure on stderr exactly as before: same
	// line, same ordering after dispose, without terminating the process here.
	if (mode === "text" && terminalFailure && assistantMsg) {
		const errorLine = sanitizeText(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
		if (!process.stderr.write(`${errorLine}\n`)) {
			const { promise, resolve } = Promise.withResolvers<void>();
			process.stderr.once("drain", resolve);
			await promise;
		}
	}

	await stderrTail;
	if (terminalFailure || durabilityFailure || strictMCPFailure || builtinFailed || deadlineExpired || schemaFailed) {
		return 1;
	}
	return costCapped ? PRINT_MODE_COST_CAP_EXIT_CODE : 0;
}
