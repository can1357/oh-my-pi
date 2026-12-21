/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `omp -p "prompt"` - text output
 * - `omp --mode json "prompt"` - JSON event stream
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import { $flag, isRecord, logger, postmortem, sanitizeText, stringifyJsonLine } from "@oh-my-pi/pi-utils";
import { getSkillSlashCommandName } from "../extensibility/skills";
import { HINDSIGHT_NOTICE_SOURCE } from "../hindsight/state";
import type { MCPManager } from "../mcp/manager";
import { resolveMCPTimeoutMs } from "../mcp/timeout";
import { MNEMOPI_NOTICE_SOURCE } from "../mnemopi/embedding-notice";
import { type AgentSession, type AgentSessionEvent, SHUTDOWN_CONSOLIDATE_BUDGET_MS } from "../session/agent-session";
import type { DroppedPrompt } from "../session/agent-session-types";
import { toWireEvent } from "../session/loop-end-wire";
import { COST_GATE_NOTICE_SOURCE } from "../session/cost-gate";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "../session/credential-disabled-notice";
import { OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE } from "../cli/output-schema";
import { isSilentAbort, USER_INTERRUPT_LABEL } from "../session/messages";
import { flushTelemetryExport } from "../telemetry-export";
import { parseSlashCommand, parseSubcommand } from "../slash-commands/helpers/parse";
import type { SlashCommandRuntime } from "../slash-commands/types";
import { SPOTLIGHT_NOTICE_SOURCE } from "../spotlight/session";
import { finalizeSubprocessOutput } from "../task/executor";
import type { StructuredSubagentSchemaMode, YieldItem } from "../task/task-details";
import {
	endedByDeliberateStop,
	MAX_YIELD_TOOL_ERRORS,
	remindUntilYield,
	supersedesYield,
	toolResultText,
} from "../task/yield-driver";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import { resetYieldTurnState } from "../tools/yield";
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
	/** Audio recordings to attach to the initial message */
	initialAudios?: AudioContent[];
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
	/** `--output-schema`: the run's result is its `yield`, checked against this schema; without an accepted one it exits 4. */
	outputSchema?: unknown;
	/** Pass the session's `outputSchemaMode`; unset, the result is checked permissively, as the SDK's default. */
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
		initialAudios,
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
	// A prompt the session hands back unsent prints nothing of its own (a session shutting down refuses every prompt):
	// say so once on stderr, through the flushed writer, as a signal exit may follow at once. A cost-cap refusal has
	// already printed its notice, and a drop whose prompt then throws is reported with that error.
	const droppedPrompts: DroppedPrompt[] = [];
	session.setPromptDropped(dropped => droppedPrompts.push(dropped));
	const reportingDrops = async (prompting: () => Promise<unknown>): Promise<void> => {
		droppedPrompts.length = 0;
		await prompting();
		for (const dropped of droppedPrompts.splice(0)) {
			if (dropped.reason !== undefined && dropped.reason === session.costCapRefusal?.message) continue;
			const reason = dropped.reason ?? "it was dropped before it reached the model.";
			// A stderr that throws (EPIPE) must not fail the run, as for the persistence diagnostics above.
			await writeStderrLineFlushed(`Error: prompt not sent: ${reason}`).catch(() => {});
		}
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
		reloadPlugins: () => session.refreshSkillsAndCommands(),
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
	// (`/reload keep` and friends) stay undispatched, and so does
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

	// An --output-schema run's result is the yield that ended its last prompt.
	const schemaRun = options.outputSchema !== undefined;
	const yieldItems: YieldItem[] = [];
	let yielded = false;
	/** A terminal yield is recorded but a newer loop started after it: the result is owed again. */
	let yieldOutdated = false;
	/** Forget the recorded result, sections included: a fresh one must replace it. */
	const forgetYield = (): void => {
		yieldItems.length = 0;
		yielded = false;
		yieldOutdated = false;
		resetYieldTurnState(session.getToolByName("yield"));
	};
	/** Set once the model has had {@link MAX_YIELD_TOOL_ERRORS} yield calls in a row rejected; the run is stopped. */
	let invalidYieldLoop: string | undefined;
	let consecutiveYieldErrors = 0;
	/** A tool result the loop synthesized for a call it cancelled (--max-time, an interrupt), not one the tool returned. */
	const isSyntheticToolResultDetails = (details: unknown): boolean =>
		isRecord(details) && details.__synthetic === true;
	/** Whether the recorded yield was the forced last reminder's: its run is over, whatever is queued. */
	let yieldedForced = false;
	/**
	 * Records the run's yields and decides when a recorded one stops being the result.
	 * - A background result that lands after it (`supersedesYield`) makes its payload wrong: the yield is dropped.
	 * - Any other new model loop that starts while it is recorded (a steer, follow-up, IRC wake or advisor
	 *   continuation the session runs after a terminal yield) means the result is owed again, so `yielded`
	 *   clears and a reminder asks for it if the loop ends without one. Sections and data-less finalizes stay,
	 *   but a complete result (terminal, with `data`) is dropped: a later section must replace it, and the
	 *   assembly would otherwise keep preferring it. The forced last reminder's yield is exempt, and a section
	 *   recorded after it does not end that exemption.
	 * The run's own prompt forgets the previous result first, and reminders are sent while nothing is recorded, so
	 * neither trips this. A loop that starts after the reminder ladder has finished leaves no reminder to ask.
	 */
	const trackYield = (event: AgentSessionEvent): void => {
		if (event.type === "message_start" && (yielded || yieldOutdated) && supersedesYield(event.message)) {
			forgetYield();
		} else if (event.type === "agent_start" && yielded && !yieldedForced) {
			yielded = false;
			yieldOutdated = true;
			const kept = yieldItems.filter(
				item => (Array.isArray(item.type) && item.type.length > 0) || item.data === undefined,
			);
			yieldItems.length = 0;
			yieldItems.push(...kept);
		} else if (event.type === "tool_execution_end" && event.toolName === "yield") {
			// A call cancelled by an abort (Esc, --max-time, a terminal yield's sibling cancel, this run's own stop)
			// was never rejected by the tool.
			const cancelled = session.isAborting || isSyntheticToolResultDetails(event.result?.details);
			if (!event.isError) consecutiveYieldErrors = 0;
			else if (invalidYieldLoop === undefined && !cancelled && ++consecutiveYieldErrors >= MAX_YIELD_TOOL_ERRORS) {
				// Rejected calls spend no schema retry and no reminder, so only this cutoff ends the loop.
				const lastError = toolResultText(event.result);
				invalidYieldLoop = `the model submitted invalid yield results ${consecutiveYieldErrors} times; stopped to avoid an infinite submit loop.${lastError ? ` Last yield error: ${singleLine(lastError)}` : ""}`;
				// A user-interrupt abort also folds a background result into context instead of waking a paid turn.
				session.abort({ reason: USER_INTERRUPT_LABEL }).catch(() => {});
			}
			const item = event.isError ? undefined : yieldItem(event.result?.details);
			if (item) {
				const ends = endsRunOnYield(item, session.forcedFinalYield);
				// The forced last reminder's yield ended the run: a section a later loop sends cannot replace it.
				if (!ends && yielded && yieldedForced) return;
				yieldItems.push(item);
				yieldOutdated = false;
				yieldedForced = session.forcedFinalYield;
				yielded = ends;
			}
		}
	};

	// Always subscribe to enable session persistence via _handleAgentEvent
	session.subscribe(event => {
		if (schemaRun) trackYield(event);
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
	 * gate, the working indicator, and the text output sink. Returns whether
	 * the turn may run. Text mode prints nothing until the run settles; JSON
	 * mode streams live, and its consumer drops an attempt whose error
	 * `message_end` is followed by `auto_retry_start`.
	 */
	const prepareAgentTurn = async (): Promise<boolean> => {
		await ensureReadiness();
		if (strict && unavailable.length > 0) {
			reportStrictFailure();
			return false;
		}
		writeTextWorkingIndicator();
		session.setTextOutput(mode === "text" ? "buffered" : "discardable");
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
		audios?: PrintModeOptions["initialAudios"],
	): Promise<void> => {
		if (!(await prepareAgentTurn())) return;
		admittedAgentTurn = true;
		costCapRefusalBeforeTurn = session.costCapRefusal;
		// Each prompt owes its own result; a `/retry` goes on with the same prompt.
		if (schemaRun) {
			forgetYield();
			consecutiveYieldErrors = 0;
		}
		await reportingDrops(() =>
			logger.time("print:prompt", () => submitCliPrompt(cliPromptHost, text, { images, audios, commandStart })),
		);
	};

	// Inputs run in order. The merged stdin/@file message is never dispatched
	// (see dispatchCliMessage): it always prompts the model with its text.
	if (initialMessage !== undefined) {
		await promptTurn(initialMessage, initialImages, initialCommandStart, initialAudios);
	}
	// Remaining messages are CLI-authored: dispatch the recovery command as
	// reached, prompt everything else.
	for (const message of messages) {
		if (strictMCPFailure || invalidYieldLoop !== undefined) break;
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
	let asyncWaitExpired = false;
	const printWake = admittedAgentTurn && !strictMCPFailure && cfgAsyncPrintWake.get(session.settings);
	const waitForRunEnd = async (): Promise<void> => {
		// A stopped invalid-yield loop ends the run: dispose cancels the jobs it would have waited for.
		if (invalidYieldLoop !== undefined) return;
		if (!printWake) {
			// A loop the session runs after a terminal yield (a steer) is still the run's turn, not background work.
			if (schemaRun) await session.waitForIdle();
			return;
		}
		const { deadline } = options;
		const deadlineReached = Promise.withResolvers<true>();
		// setTimeout overflows past 2^31-1 ms and fires in ~1 ms (#12375), and `--max-time 600h`
		// is valid: wait in bounded slices and recheck the absolute deadline after each one.
		let deadlineTimer: NodeJS.Timeout | undefined;
		const armDeadline = (): void => {
			if (deadline === undefined) return;
			const remaining = deadline - Date.now();
			if (remaining <= 0) deadlineReached.resolve(true);
			else deadlineTimer = setTimeout(armDeadline, Math.min(remaining, MAX_TIMER_MS));
		};
		armDeadline();
		// Dispose cancels the jobs and retry recovery; an abandoned wait then resolves or rejects unobserved.
		const expires = async (work: Promise<void>): Promise<boolean> => {
			if (!(await Promise.race([work.then(() => false), deadlineReached.promise]))) return false;
			work.catch(() => {});
			return true;
		};
		try {
			// A run that ended just as the deadline fired is complete: its answer stands.
			asyncWaitExpired = (await expires(session.waitForRunEnd())) && session.isRunActive;
		} finally {
			clearTimeout(deadlineTimer);
		}
		if (asyncWaitExpired) {
			writeStderrLine("Error: --max-time reached before the run ended; unfinished holding jobs were cancelled.");
		}
	};
	await waitForRunEnd();

	// A model that ends without the yield an --output-schema run needs gets the subagent reminders. Each
	// reminder is another turn of this run: `--max-time` aborts it, and the background wait follows it.
	if (schemaRun && admittedAgentTurn && !strictMCPFailure) {
		await remindUntilYield({
			session,
			structured: true,
			yielded: () => yielded,
			stopped: () =>
				signalTeardownActive() ||
				invalidYieldLoop !== undefined ||
				endedByDeliberateStop(session) ||
				session.costCapRefusal !== costCapRefusalBeforeTurn ||
				(options.deadline !== undefined && Date.now() >= options.deadline),
			send: async (reminder, promptOptions) => {
				await reportingDrops(() => session.prompt(reminder, { ...promptOptions, runCommands: false }));
				// Forced for the reminder's own turn only: a turn a background result starts may send sections again.
				session.forcedFinalYield = false;
				await waitForRunEnd();
			},
		});
	}

	// From this point onward a late blocker must be recorded without starting a
	// primary turn whose response print mode would never emit.
	session.prepareForHeadlessAdvisorDrain();
	// Past --max-time a follow-up turn can still sit in retry backoff, which this wait
	// includes and only dispose cancels: skip it so teardown can run.
	if (!asyncWaitExpired) await session.waitForIdle();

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
		invalidYieldLoop === undefined &&
		!strictMCPFailure &&
		!costCapped &&
		assistantMsg !== undefined &&
		(assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") &&
		!isSilentAbort(assistantMsg) &&
		!signalTeardownActive();
	const answered = !terminalFailure && !strictMCPFailure && !asyncWaitExpired && !costCapped;

	// An --output-schema run reports its yield, never the assistant's prose.
	let schemaResult: string | undefined;
	let schemaFailed = false;
	if (schemaRun && answered && !signalTeardownActive()) {
		const finalized = yielded
			? finalizeSubprocessOutput({
					rawOutput: "",
					exitCode: 0,
					stderr: "",
					doneAborted: false,
					signalAborted: false,
					yieldItems,
					outputSchema: options.outputSchema,
					outputSchemaMode: options.outputSchemaMode,
				})
			: undefined;
		if (invalidYieldLoop !== undefined) {
			schemaFailed = true;
			writeStderrLine(`Error: ${invalidYieldLoop}`);
		} else if (finalized?.abortedViaYield) {
			// With printWake off nothing waits for the background work, so the model's own stated blocker is the report.
			schemaFailed = true;
			writeStderrLine(`Error: ${singleLine(finalized.stderr)}`);
		} else if (!printWake && session.isRunActive) {
			// A background result may still supersede the recorded yield, and nothing waits for it.
			schemaFailed = true;
			writeStderrLine(
				"Error: the run still has background work (jobs, subagents or pending results) and async.printWake is off; pass --wait-async to wait for it.",
			);
		} else if (!finalized) {
			schemaFailed = true;
			writeStderrLine("Error: the run ended without a yield result.");
		} else {
			const structured = finalized.structuredOutput;
			if (finalized.exitCode !== 0) {
				schemaFailed = true;
				writeStderrLine(`Error: ${singleLine(finalized.stderr)}`);
			} else {
				schemaResult = JSON.stringify(structured?.data);
				if (structured?.status === "invalid") {
					writeStderrLine(
						`Warning: the result does not match --output-schema: ${singleLine(structured.error ?? "")}`,
					);
				}
			}
		}
	}

	// In text mode, output the final response. A terminal failure prints only
	// the error line below; JSON mode already emitted the assistant message and
	// stop reason through the event subscription.
	if (mode === "text" && answered) {
		if (assistantMsg) {
			if (
				assistantMsg.errorMessage &&
				assistantMsg.stopReason !== "error" &&
				assistantMsg.stopReason !== "aborted"
			) {
				process.stderr.write(`${sanitizeText(assistantMsg.errorMessage)}\n`);
			}

			// Output text content; narration the provider returned as thinking is part of the reply.
			// An --output-schema run prints only its result.
			if (!schemaRun) {
				for (const content of presentNarrationAsAnswer(assistantMsg).content) {
					if (content.type === "text") {
						stdout.writeLine(`${sanitizeText(content.text)}\n`);
					} else if (printThoughts && content.type === "thinking" && content.thinking.trim().length > 0) {
						stdout.writeLine(`${sanitizeText(content.thinking)}\n`);
					}
				}
			}
		}
		if (schemaResult !== undefined) stdout.writeLine(`${schemaResult}\n`);
		session.setTextOutput("committed");
	}

	// A turn-fatal exit cannot hold automation for the full normal drain budget. A run
	// past --max-time skips the drain entirely: its jobs are still live until dispose.
	if (!strictMCPFailure && !asyncWaitExpired) {
		// Print mode's drain budget covers a fallback-chain switch; the reviewer's
		// verdict is the point of a headless advisor run, so wait through recovery,
		// and wait on `strict` reviewers past the budget like every primary boundary.
		await session.waitForAdvisorCatchup(
			terminalFailure || costCapped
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
	// A run without a valid result exits 4, even when a command was refused or persistence failed: the schema
	// check runs only when no turn failed, no wait expired and strict MCP held, so it outranks only those two.
	if (schemaFailed) return OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE;
	if (terminalFailure || durabilityFailure || strictMCPFailure || builtinFailed || asyncWaitExpired) return 1;
	return costCapped ? PRINT_MODE_COST_CAP_EXIT_CODE : 0;
}
