import * as os from "node:os";
import * as path from "node:path";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	createToolScopedAbortReason,
} from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Judge, ToolCall } from "@oh-my-pi/pi-ai";
import { isRecord, logger, prompt, ptree, relativePathWithinRoot, untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { isCmdShell } from "@oh-my-pi/pi-utils/procmgr";
import { BUILTIN_DEFAULTS_PROVIDER_ID, type Rule } from "../capability/rule";
import type { Settings } from "../config/settings";
import { InternalUrlRouter } from "../internal-urls";
import type { ResolveContext } from "../internal-urls/types";
import { judgesFoundFiles } from "../extensibility/extensions/found-files";
import type { ToolGuardCall } from "../extensibility/extensions/runner";
import {
	type GateCandidate,
	type JudgedCandidate,
	JUDGED_RULE_THRESHOLD,
	judgeRuleProbabilities,
	judgeRules,
	type RuleProbabilities,
	type TtsrCheckOptions,
	type TtsrManager,
	type TtsrMatchContext,
	type TtsrOutput,
} from "../export/ttsr";
import type { NameLookup } from "../export/ttsr-scope";
import { gateTimeoutMs } from "../export/ttsr-settings";
import ttsrGateRefusedTemplate from "../prompts/system/ttsr-gate-refused.md" with { type: "text" };
import ttsrInterruptTemplate from "../prompts/system/ttsr-interrupt.md" with { type: "text" };
import ttsrProseNoticeTemplate from "../prompts/system/ttsr-prose-notice.md" with { type: "text" };
import ttsrToolReminderTemplate from "../prompts/system/ttsr-tool-reminder.md" with { type: "text" };
import ttsrWarningTemplate from "../prompts/system/ttsr-warning.md" with { type: "text" };
import { everyCall, fileOrder, findsTargets, type FoundTarget, waitsForCalls } from "../tools/earlier-calls";
import type { GateVerdict } from "../tools/tool-guard";
import type { AgentSessionEvent } from "./agent-session-events";
import { escapeHarnessTags } from "./harness-tags";
import type { SessionManager } from "./session-manager";
import { type GateOutput, TtsrToolInspector } from "./ttsr-outputs";

type TtsrContinueSkipReason =
	| "aborted"
	| "stale-generation"
	| "session-unavailable"
	| "should-continue-false"
	| "post-restore-unavailable";

/** How long a finishing run waits for in-flight judgments; later verdicts still arrive as asides. */
const JUDGED_SETTLE_TIMEOUT_MS = 5_000;
/**
 * Minimum time between two partial checks of one streaming tool call. A check
 * re-derives the call's whole arguments (an edit tool re-parses its payload
 * natively to find its files), so checking every delta costs O(n²) per call and
 * starved the event loop on large edits.
 */
const PARTIAL_TOOL_CHECK_INTERVAL_MS = 250;
/** How long a gate rule that is ready to be judged waits for others, so that rules ready together share one request. */
const GATE_GROUP_WAIT_MS = 50;

/** Partial-check pacing of one streaming tool call. */
interface ToolStreamPace {
	/** `Date.now()` at the call's last partial check. */
	checkedAt: number;
	/** Argument text streamed since that check, still owed to delta-buffered matching. */
	pending: string;
	/** Whether `pending` completes a line (a raw or JSON-escaped newline). */
	lineDone: boolean;
}

/** Mid-stream checks may defer conditions that can span lines; the stream's end settles them. */
const PARTIAL_CHECK: TtsrCheckOptions = { final: false };
const FINAL_CHECK: TtsrCheckOptions = { final: true };
/** Message end: the final check of non-interrupting rules on streams whose `*_end` never arrived. */
const SETTLE_CHECK: TtsrCheckOptions = { final: true, deferredOnly: true };

interface TtsrContinueOptions {
	source: string;
	delayMs?: number;
	generation?: number;
	shouldContinue?: () => boolean;
	onSkip?: (reason: TtsrContinueSkipReason) => void;
	onError?: () => void;
}

/** What the gate rules of one request made of an output of a call: the first rule that refuses it, if any. */
interface OutputVerdict {
	output: TtsrOutput;
	rule?: Rule;
	unjudged?: boolean;
	truncated?: boolean;
	/** The rule's `command` decided, not the judge. */
	probed?: boolean;
}

/** What a gate judges of one call: its tool, arguments and id, the name the model called it by, and its batch's earlier calls. */
export type GatedCall = Pick<
	ToolGuardCall,
	| "toolCallId"
	| "tool"
	| "args"
	| "judgmentArgs"
	| "name"
	| "earlier"
	| "earlierInMessage"
	| "sanitizeText"
	| "findJudged"
	| "onTargets"
>;

/** `skipped`: another rule refused the call before the command could start. */
type ProbeVerdict = "allow" | "refuse" | "failed" | "skipped";

/** A refusal by a gate rule's `command`; `unjudged` when it gave no answer and the rule's `onJudgeError` refuses. */
interface ProbeRefusal {
	unjudged: boolean;
}

/** Runs a gate rule's `command` on the call being gated, once however many of its outputs the rule covers. */
type GateProbe = (rule: Rule, command: string) => Promise<ProbeRefusal | undefined>;

async function runGateProbe(
	rule: Rule,
	command: string,
	call: ToolCall,
	cwd: string,
	settings: Settings,
	/** Files the call writes that its arguments do not name. */
	writes: readonly string[],
	signal: AbortSignal,
): Promise<ProbeVerdict> {
	if (signal.aborted) {
		logger.warn("TTSR gate probe had no time left to run; onJudgeError decides", { rule: rule.name });
		return "failed";
	}
	const input = JSON.stringify({
		tool: call.name,
		toolCallId: call.id,
		arguments: call.arguments,
		writes: writes.length > 0 ? writes : undefined,
	});
	try {
		// Operator layers only, like the gate's wait: a project's `shellPath` does not count. With none set, the shell
		// comes from the environment, where a project `.env` can fill in a `SHELL` omp was started without.
		const { shell, args, env } = (settings.grantAuthority?.() ?? settings).getShellConfig();
		// cmd.exe does not understand argv escaping: it gets the command verbatim, in the quote pair /s strips.
		const cmdShell = isCmdShell(shell);
		const argv = cmdShell ? [shell, "/d", "/s", "/c", `"${command}"`] : [shell, ...args, command];
		// No subreaper: it reports the exit only once every descendant is gone, and a shell it cannot spawn
		// as an exit of its own. The shell's exit is the verdict, whatever it leaves running.
		const child = ptree.spawn(argv, {
			cwd,
			env,
			windowsVerbatimArguments: cmdShell,
			stdin: Buffer.from(input),
			signal,
			// A group to kill on POSIX. Windows kills the process tree without one, and a detached child there may open
			// console windows.
			detached: process.platform !== "win32",
		});
		// Drains both pipes; a background process that kept them open can outlast the shell's exit.
		const finished = child.wait({ allowNonZero: true, allowAbort: true });
		const exitCode = await child.proc.exited;
		if (signal.aborted) {
			// Settles once the process tree is gone.
			const { stderr } = await finished;
			logger.warn("TTSR gate probe did not finish; onJudgeError decides", { rule: rule.name });
			logger.debug("TTSR gate probe did not finish", { rule: rule.name, stderr: stderr.slice(-2_000) });
			return "failed";
		}
		child.killRemaining();
		if (exitCode === 0) return "allow";
		void finished.then(({ stderr }) =>
			logger.debug("TTSR gate probe refused the call", {
				rule: rule.name,
				exitCode,
				stderr: stderr.slice(-2_000),
			}),
		);
		return "refuse";
	} catch (error) {
		logger.warn("TTSR gate probe failed to run; onJudgeError decides", {
			rule: rule.name,
			error: error instanceof Error ? error.message : String(error),
		});
		return "failed";
	}
}

/** Capabilities the TTSR coordinator borrows from its owning session. */
export interface TtsrCoordinatorHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	schedulePostPromptTask(
		task: (signal: AbortSignal) => Promise<void>,
		options?: { delayMs?: number; onSkip?: () => void },
	): void;
	scheduleAgentContinue(options: TtsrContinueOptions): void;
	promptGeneration(): number;
	/** What the names of the files behind internal URLs depend on: the session's skills, agents and settings. */
	urlContext?(): ResolveContext;
	/** Judge for `question` rules, or `undefined` while judged rules are off (`ttsr.judge`). */
	ruleJudge(): Judge | undefined;
	/** Delivers a judged-rule warning without interrupting the run. */
	deliverRuleWarning(content: string, ruleNames: string[]): Promise<void>;
	/** Changes when the session is replaced; verdicts from an older generation are dropped. */
	sessionGeneration(): number;
}

/** Coordinates TTSR stream matching, interruption, injection, and resume gates. */
export class TtsrCoordinator {
	readonly #host: TtsrCoordinatorHost;
	readonly #manager: TtsrManager | undefined;
	readonly #inspector: TtsrToolInspector;
	#pendingInjections: Rule[] = [];
	#pendingExcerpts: Record<string, string> = {};
	#perToolInjections = new Map<string, Rule[]>();
	/** Bridged calls whose bucket waits on `afterBridgedToolCall`/`cancelBridgedToolCall`; a cell running in the
	 *  background issues them independently of the loop's turns, so turn-scoped clears leave their buckets. */
	#bridgedToolCalls = new Set<string>();
	#deferredReservations = new Map<string, number>();
	#nextDeferredDeliveryId = 0;
	#abortPending = false;
	#retryToken = 0;
	#resumePromise: Promise<void> | undefined;
	#resumeResolve: (() => void) | undefined;
	/** Rule names already announced per stream key: a delta match re-confirmed
	 *  at finalization must not emit a second `ttsr_triggered` (#12184). */
	#emittedTriggerRules = new Map<string, Set<string>>();
	/** In-flight judged-rule checks, each already guarded against rejection. */
	#pendingJudgments = new Set<Promise<void>>();
	/** Content indices of the current response's tool calls that reached `toolcall_end`. */
	#endedToolCalls = new Set<number>();
	/** Partial-check pacing of the current response's streaming tool calls, by content index. */
	#toolStreams = new Map<number, ToolStreamPace>();

	constructor(host: TtsrCoordinatorHost, manager: TtsrManager | undefined) {
		this.#host = host;
		this.#manager = manager;
		this.#inspector = new TtsrToolInspector(
			() => host.agent.state.tools,
			() => host.sessionManager.getCwd(),
			// Gates and interrupt rules still see the call, but only its serialized arguments: a
			// file-globbed rule may now miss it, so say so where the user looks, not only in the log.
			(toolName, hook, error) => {
				const reason = error instanceof Error ? error.message : String(error);
				host
					.emitSessionEvent({
						type: "notice",
						level: "warning",
						message: `TTSR: the ${toolName} tool's ${hook} hook failed (${reason}); its calls are matched and gated on their raw arguments, so file-scoped rules may not apply to them.`,
						source: "ttsr",
					})
					.catch(() => {});
			},
		);
	}

	/** Configured TTSR manager, when stream rules are enabled. */
	get manager(): TtsrManager | undefined {
		return this.#manager;
	}

	/** Whether a TTSR-triggered stream abort is awaiting its continuation. */
	get abortPending(): boolean {
		return this.#abortPending;
	}

	/** Current resume gate awaited by post-prompt recovery. */
	get resumeGate(): Promise<void> | undefined {
		return this.#resumePromise;
	}

	/** Resets stream buffers at turn start. */
	onTurnStart(): void {
		this.#manager?.resetBuffer();
	}

	/**
	 * Resets stream buffers when an assistant message begins. The agent loop
	 * turns the first provider `start` of every response into `message_start`,
	 * so this is the boundary between two responses inside one turn (an aborted
	 * response and its retry, or a continuation after an interruption); without
	 * it, text from the earlier response would combine with the later one.
	 */
	onAssistantMessageStart(): void {
		this.#manager?.resetBuffer();
		this.#endedToolCalls.clear();
		this.#toolStreams.clear();
	}

	/** Advances repeat-gap tracking at turn end. */
	onTurnEnd(): void {
		this.#manager?.incrementMessageCount();
		this.#emittedTriggerRules.clear();
		// The turn's tool calls have all run or been skipped; a bucket never delivered must not keep
		// claiming its rules. Not at the next message start: a final-only response is preflighted first.
		this.#dropLoopToolBuckets();
	}

	/** Drops the agent loop's undelivered tool buckets; a running bridged call still delivers its own. */
	#dropLoopToolBuckets(): void {
		for (const toolCallId of this.#perToolInjections.keys()) {
			if (!this.#bridgedToolCalls.has(toolCallId)) this.#perToolInjections.delete(toolCallId);
		}
	}
	/** Checks one streamed message update and reports whether TTSR consumed it by aborting. */
	async checkMessageUpdate(event: AgentEvent): Promise<boolean> {
		if (event.type !== "message_update" || !this.#manager?.hasRules()) return false;
		const assistantEvent = event.assistantMessageEvent;
		// A later `start` inside one response restarts its partial; the buffers
		// describe the discarded attempt and must not survive it.
		if (assistantEvent.type === "start") {
			this.#manager.resetBuffer();
			this.#endedToolCalls.clear();
			this.#toolStreams.clear();
			return false;
		}
		let matchContext: TtsrMatchContext | undefined;
		let streamingToolCall: ToolCall | undefined;
		let delta: string | undefined;
		let isFinal = false;
		if (assistantEvent.type === "text_delta") {
			matchContext = { source: "text" };
			delta = assistantEvent.delta;
		} else if (assistantEvent.type === "thinking_delta") {
			matchContext = { source: "thinking" };
			delta = assistantEvent.delta;
		} else if (assistantEvent.type === "toolcall_delta") {
			streamingToolCall = this.#getStreamingToolCallBlock(event.message, assistantEvent.contentIndex);
			// Without a rule that can interrupt this call, its `toolcall_end` check is the only one
			// that matters, so its partial arguments are neither inspected nor buffered.
			if (!this.#manager.interruptsToolStream(streamingToolCall?.name ?? "")) return false;
			delta = this.#paceToolDelta(assistantEvent.contentIndex, assistantEvent.delta);
			if (delta === undefined) return false;
			matchContext = this.#inspector.matchContext(streamingToolCall, assistantEvent.contentIndex);
		} else if (assistantEvent.type === "toolcall_end") {
			this.#endedToolCalls.add(assistantEvent.contentIndex);
			this.#toolStreams.delete(assistantEvent.contentIndex);
			streamingToolCall = assistantEvent.toolCall;
			matchContext = this.#inspector.matchContext(streamingToolCall, assistantEvent.contentIndex);
			delta = "";
			isFinal = true;
		} else if (
			(assistantEvent.type === "text_end" || assistantEvent.type === "thinking_end") &&
			// An empty block streamed nothing; a pending TTSR abort already discards this response.
			assistantEvent.content.length > 0 &&
			!this.#abortPending
		) {
			matchContext = { source: assistantEvent.type === "text_end" ? "text" : "thinking" };
			delta = "";
			isFinal = true;
		}
		if (!matchContext || delta === undefined) return false;
		const targetMessageTimestamp = event.message.role === "assistant" ? event.message.timestamp : undefined;
		const matches = this.#checkStream(delta, matchContext, streamingToolCall, isFinal ? FINAL_CHECK : PARTIAL_CHECK);
		if (matches.length > 0 && this.#handleMatches(matches, matchContext, targetMessageTimestamp)) return true;
		return false;
	}

	/** AST parsing runs once on finalized arguments, before execution, not in
	 * fire-and-forget stream listeners or on partial deltas. */
	async beforeToolCall(ctx: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> {
		if (!this.#manager?.hasAstRules()) return undefined;
		const toolCall = { ...ctx.toolCall, arguments: ctx.args };
		const matchContext = this.#inspector.matchContext(toolCall, 0);
		const matches = await this.#checkAstStream(matchContext, toolCall);
		if (matches.length > 0 && this.#handleMatches(matches, matchContext, ctx.assistantMessage.timestamp)) {
			// Generation already ended: stop the tool turn before TTSR recovery retries it.
			const reason = this.#formatAbortReason(matches);
			ctx.assistantMessage.stopReason = "aborted";
			ctx.assistantMessage.errorMessage = reason;
			return { block: true, reason };
		}
		return undefined;
	}

	/** Checks finalized arguments for a tool call issued through eval or another non-loop bridge. */
	async beforeBridgedToolCall(
		toolCallId: string,
		tool: AgentTool,
		args: unknown,
	): Promise<{ block?: boolean; reason?: string } | undefined> {
		if (!this.#manager?.hasRules()) return undefined;
		const toolCall = { type: "toolCall", id: toolCallId, name: tool.name, arguments: args } as ToolCall;
		const matchContext = this.#inspector.matchContext(toolCall, 0);
		let matches: Rule[];
		let matched: Record<string, string>;
		try {
			const regexMatches = this.#checkStream("", matchContext, toolCall, FINAL_CHECK);
			matched = this.#matchedExcerpts(regexMatches, matchContext);
			matches = [...regexMatches, ...(await this.#checkAstStream(matchContext, toolCall))].filter(
				(rule, index, all) => all.findIndex(candidate => candidate.name === rule.name) === index,
			);
		} finally {
			if (matchContext.streamKey) this.#manager.clearStream(matchContext.streamKey);
		}
		if (matches.length === 0) return undefined;

		this.#emitTriggerOnce(matchContext, matches);
		if (!this.#shouldInterrupt(matches, matchContext)) {
			this.#addPerToolInjections(toolCallId, matches);
			if (this.#perToolInjections.has(toolCallId)) this.#bridgedToolCalls.add(toolCallId);
			return undefined;
		}

		const reminder = matches
			.map(rule =>
				prompt.render(ttsrInterruptTemplate, {
					name: rule.name,
					path: this.#displayRulePath(rule.path),
					matched:
						matched[rule.name] === undefined ? undefined : escapeHarnessTags(JSON.stringify(matched[rule.name])),
					content: rule.content,
				}),
			)
			.join("\n\n");
		this.#markInjected(matches.map(rule => rule.name));
		return { block: true, reason: this.#formatAbortReason(matches) + "\n" + reminder };
	}

	/** Settles the previous resume gate, queues any deferred injection, and starts judged-rule checks. */
	onAssistantMessageEnd(message: AssistantMessage): void {
		// Gate on abortPending, not stopReason: unrelated aborts have no TTSR continuation.
		if (!this.#abortPending) this.resolveResume();
		this.#settleUnendedStreams(message);
		this.#queueDeferredInjectionIfNeeded(message);
		this.#judgeCompletedMessage(message);
	}

	/**
	 * Partial checks skip rules that cannot interrupt, leaving them to the `*_end` checks; a provider
	 * that omits an end event would lose them. Text and thinking buffers get that final check here
	 * (a repeat after their end event is answered from the scan state), and tool calls that never
	 * reached `toolcall_end` get it from their final arguments.
	 */
	#settleUnendedStreams(message: AssistantMessage): void {
		if (
			!this.#manager?.hasRules() ||
			this.#abortPending ||
			message.stopReason === "aborted" ||
			message.stopReason === "error"
		) {
			return;
		}
		const streams: Array<{ context: TtsrMatchContext; toolCall?: ToolCall }> = [
			{ context: { source: "text" } },
			{ context: { source: "thinking" } },
		];
		for (const [index, block] of message.content.entries()) {
			if (block.type === "toolCall" && !this.#endedToolCalls.has(index)) {
				streams.push({ context: this.#inspector.matchContext(block, index), toolCall: block });
			}
		}
		for (const { context, toolCall } of streams) {
			const matches = this.#checkStream("", context, toolCall, SETTLE_CHECK);
			if (matches.length > 0) this.#handleMatches(matches, context, message.timestamp);
		}
	}

	/**
	 * Waits (bounded) for in-flight judged-rule checks. The session runs this
	 * before the agent yields, so warnings about the final output join the run
	 * as asides instead of reopening an idle session.
	 */
	async settleJudgments(): Promise<void> {
		if (this.#pendingJudgments.size === 0) return;
		try {
			await withTimeout(Promise.all(this.#pendingJudgments), JUDGED_SETTLE_TIMEOUT_MS, "judged rules still pending");
		} catch (error) {
			logger.debug("TTSR judged rules unsettled at yield", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Marks names persisted with a delivered TTSR injection as injected. */
	markInjectedFromDetails(details: unknown): void {
		if (!details || typeof details !== "object" || Array.isArray(details)) return;
		const rules = "rules" in details ? details.rules : undefined;
		if (!Array.isArray(rules)) return;
		const ruleNames = rules.filter((ruleName): ruleName is string => typeof ruleName === "string");
		this.#markInjected(ruleNames);
		this.releaseDeferredReservationFromDetails(details);
	}

	/** Releases a queued delivery that was discarded before persistence. */
	releaseDeferredReservationFromDetails(details: unknown): void {
		if (!details || typeof details !== "object" || Array.isArray(details)) return;
		const rules = "rules" in details ? details.rules : undefined;
		const deliveryId = "deliveryId" in details ? details.deliveryId : undefined;
		if (!Array.isArray(rules) || typeof deliveryId !== "number") return;
		const ruleNames = rules.filter((ruleName): ruleName is string => typeof ruleName === "string");
		this.#releaseDeferredReservation(deliveryId, ruleNames);
	}

	/** Delivers per-tool reminders through the trusted passive-context channel. */
	afterToolCall(ctx: AfterToolCallContext): AfterToolCallResult | undefined {
		const reminder = this.#buildToolReminder(ctx.toolCall.id);
		return reminder ? { additionalContext: reminder } : undefined;
	}

	/**
	 * Bridged calls (Cursor exec handlers, eval) bypass the agent loop's `afterToolCall`. When the caller
	 * installed a passive-context sink the reminder goes there and the result stays untouched; without one
	 * (eval-bridged calls) it is folded into the result as a leading block, the only channel left.
	 */
	afterBridgedToolCall(
		toolCallId: string,
		result: AgentToolResult,
		context?: AgentToolContext,
	): AgentToolResult | undefined {
		this.#bridgedToolCalls.delete(toolCallId);
		const reminder = this.#buildToolReminder(toolCallId);
		if (!reminder) return undefined;
		if (context?.addAdditionalContext) {
			context.addAdditionalContext(reminder);
			return undefined;
		}
		return { ...result, content: [{ type: "text", text: reminder }, ...result.content] };
	}

	cancelBridgedToolCall(toolCallId: string): void {
		this.#bridgedToolCalls.delete(toolCallId);
		this.#perToolInjections.delete(toolCallId);
	}

	#buildToolReminder(toolCallId: string): string | undefined {
		const rules = this.#perToolInjections.get(toolCallId);
		if (!rules || rules.length === 0) return undefined;
		this.#perToolInjections.delete(toolCallId);
		const reminder = rules
			.map(rule =>
				prompt.render(ttsrToolReminderTemplate, {
					name: rule.name,
					path: this.#displayRulePath(rule.path),
					content: rule.content,
					builtin: rule._source?.provider === BUILTIN_DEFAULTS_PROVIDER_ID,
				}),
			)
			.join("\n\n");
		const ruleNames = rules.map(rule => rule.name.trim()).filter(name => name.length > 0);
		if (ruleNames.length > 0) this.#markInjected(ruleNames);
		return reminder;
	}

	/** Resolves and clears the current resume gate. */
	resolveResume(): void {
		if (!this.#resumeResolve) return;
		this.#resumeResolve();
		this.#resumeResolve = undefined;
		this.#resumePromise = undefined;
	}

	#ensureResumePromise(): void {
		if (this.#resumePromise) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#resumePromise = promise;
		this.#resumeResolve = resolve;
	}

	#formatAbortReason(rules: Rule[]): string {
		const label = rules.length === 1 ? "rule" : "rules";
		return `TTSR matched ${label}: ${rules.map(rule => rule.name).join(", ")}`;
	}

	/**
	 * Renders the pending rules with `template`. The template must describe the
	 * real lifecycle: the abort path interrupts the output, the deferred path
	 * only reports a rule matched on output the rule did not interrupt.
	 */
	#getInjectionContent(
		template: string,
	): { content: string; rules: Rule[]; matched: Record<string, string> } | undefined {
		if (this.#pendingInjections.length === 0) return undefined;
		const rules = this.#pendingInjections;
		const matched = this.#pendingExcerpts;
		const content = rules
			.map(rule =>
				prompt.render(template, {
					name: rule.name,
					path: this.#displayRulePath(rule.path),
					matched:
						matched[rule.name] === undefined ? undefined : escapeHarnessTags(JSON.stringify(matched[rule.name])),
					content: rule.content,
				}),
			)
			.join("\n\n");
		this.#pendingInjections = [];
		this.#pendingExcerpts = {};
		return { content, rules, matched };
	}

	#matchedExcerpts(rules: Rule[], context: TtsrMatchContext): Record<string, string> {
		const matched: Record<string, string> = {};
		for (const rule of rules) {
			const excerpt = this.#manager?.matchExcerpt(rule.name, context);
			if (excerpt) matched[rule.name] = excerpt;
		}
		return matched;
	}

	#displayRulePath(rulePath: string): string {
		const cwd = this.#host.sessionManager.getCwd();
		const cwdRelative = relativePathWithinRoot(cwd, rulePath) ?? this.#displayPathWithinRoot(cwd, rulePath);
		if (cwdRelative) return cwdRelative;
		const homeRelative = relativePathWithinRoot(os.homedir(), rulePath);
		if (homeRelative) return `~/${homeRelative}`;
		return rulePath;
	}

	#displayPathWithinRoot(root: string, candidate: string): string | null {
		const relative = path.relative(path.resolve(root), path.resolve(candidate));
		return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : null;
	}

	#addPendingInjections(rules: Rule[], context: TtsrMatchContext): void {
		const seen = new Set(this.#pendingInjections.map(rule => rule.name));
		// A rule that also matched prose is delivered by the prose path, which does not depend on the
		// loop running the matched call: take it out of this message's tool buckets.
		const names = new Set(rules.map(rule => rule.name));
		for (const [toolCallId, bucket] of this.#perToolInjections) {
			const kept = bucket.filter(rule => !names.has(rule.name));
			if (kept.length === 0) this.#perToolInjections.delete(toolCallId);
			else if (kept.length !== bucket.length) this.#perToolInjections.set(toolCallId, kept);
		}
		for (const rule of rules) {
			if (seen.has(rule.name) || this.#deferredReservations.has(rule.name)) continue;
			this.#pendingInjections.push(rule);
			const excerpt = this.#manager?.matchExcerpt(rule.name, context);
			if (excerpt !== undefined) this.#pendingExcerpts[rule.name] = excerpt;
			seen.add(rule.name);
		}
	}

	#reserveDeferredInjection(rules: Rule[]): number {
		const deliveryId = ++this.#nextDeferredDeliveryId;
		for (const rule of rules) this.#deferredReservations.set(rule.name, deliveryId);
		return deliveryId;
	}

	#releaseDeferredReservation(deliveryId: number, ruleNames: string[]): void {
		for (const ruleName of ruleNames) {
			if (this.#deferredReservations.get(ruleName) === deliveryId) this.#deferredReservations.delete(ruleName);
		}
	}

	#extractToolCallId(matchContext: TtsrMatchContext): string | undefined {
		if (matchContext.source !== "tool") return undefined;
		const key = matchContext.streamKey;
		if (typeof key !== "string" || !key.startsWith("toolcall:")) return undefined;
		const id = key.slice("toolcall:".length);
		return id.length > 0 ? id : undefined;
	}

	/**
	 * Buckets non-interrupting matches on the tool call they belong to. Repeat memory is committed only when
	 * {@link #buildToolReminder} delivers the reminder: a turn that ends aborted or errored (a rate limit, say)
	 * drops the bucket, and its retry must still be able to deliver the rule.
	 */
	#addPerToolInjections(toolCallId: string, rules: Rule[]): void {
		const bucket = this.#perToolInjections.get(toolCallId) ?? [];
		const seen = new Set(bucket.map(rule => rule.name));
		// Claimed by another call's bucket or by the prose path (pending, or queued for delivery).
		const claimedElsewhere = new Set([
			...this.#pendingInjections.map(rule => rule.name),
			...this.#deferredReservations.keys(),
		]);
		for (const [otherId, otherBucket] of this.#perToolInjections) {
			if (otherId === toolCallId) continue;
			for (const rule of otherBucket) claimedElsewhere.add(rule.name);
		}
		for (const rule of rules) {
			if (seen.has(rule.name) || claimedElsewhere.has(rule.name)) continue;
			bucket.push(rule);
			seen.add(rule.name);
		}
		if (bucket.length === 0) return;
		this.#perToolInjections.set(toolCallId, bucket);
	}

	#markInjected(ruleNames: string[], deliveryTurn?: number): void {
		const uniqueRuleNames = Array.from(
			new Set(ruleNames.map(ruleName => ruleName.trim()).filter(ruleName => ruleName.length > 0)),
		);
		if (uniqueRuleNames.length === 0) return;
		this.#manager?.markInjectedByNames(uniqueRuleNames, deliveryTurn);
		this.#host.sessionManager.appendTtsrInjection(uniqueRuleNames);
	}

	/**
	 * Announce a trigger unless this stream already announced these rules.
	 * A delta match re-confirmed at `toolcall_end` evaluates the same buffer
	 * twice before the message_end cooldown commits; subscribers must see one
	 * event per violation, not one per evaluation.
	 */
	#emitTriggerOnce(matchContext: TtsrMatchContext, matches: Rule[]): void {
		const key = matchContext.streamKey;
		if (key) {
			let seen = this.#emittedTriggerRules.get(key);
			if (matches.every(match => seen?.has(match.name))) return;
			if (!seen) {
				seen = new Set();
				this.#emittedTriggerRules.set(key, seen);
			}
			for (const match of matches) seen.add(match.name);
		}
		this.#host.emitSessionEvent({ type: "ttsr_triggered", rules: matches }).catch(() => {});
	}

	#findAssistantIndex(targetTimestamp: number | undefined): number {
		const messages = this.#host.agent.state.messages;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role === "assistant" && (targetTimestamp === undefined || message.timestamp === targetTimestamp)) {
				return index;
			}
		}
		return -1;
	}

	#shouldInterrupt(matches: Rule[], matchContext: TtsrMatchContext): boolean {
		return matches.some(rule => this.#manager?.interrupts(rule, matchContext.source) === true);
	}

	#queueDeferredInjectionIfNeeded(message: AssistantMessage): void {
		if (message.stopReason === "aborted" || message.stopReason === "error") this.#dropLoopToolBuckets();
		if (this.#abortPending || this.#pendingInjections.length === 0) return;
		if (message.stopReason === "aborted" || message.stopReason === "error") {
			this.#pendingInjections = [];
			this.#pendingExcerpts = {};
			return;
		}
		// The message ended without an abort or error: the pending rules matched
		// output the rule did not interrupt. The notice must claim neither that
		// the output was interrupted nor that it completed — a `length` stop
		// truncates it and a `toolUse` stop continues into tool calls.
		const injection = this.#getInjectionContent(ttsrProseNoticeTemplate);
		if (!injection) return;
		const ruleNames = injection.rules.map(rule => rule.name);
		const deliveryId = this.#reserveDeferredInjection(injection.rules);
		try {
			this.#host.agent.followUp({
				role: "custom",
				customType: "ttsr-injection",
				content: injection.content,
				display: false,
				details: { rules: ruleNames, matched: injection.matched, deliveryId },
				attribution: "agent",
				timestamp: Date.now(),
			});
		} catch (error) {
			this.#releaseDeferredReservation(deliveryId, ruleNames);
			throw error;
		}
		this.#ensureResumePromise();
		const releaseReservation = () => {
			this.#releaseDeferredReservation(deliveryId, ruleNames);
			this.resolveResume();
		};
		this.#host.scheduleAgentContinue({
			source: "ttsr-injection",
			delayMs: 1,
			generation: this.#host.promptGeneration(),
			onSkip: reason => {
				if (reason !== "should-continue-false") releaseReservation();
			},
			shouldContinue: () => {
				// A running agent may already have taken the queued message. In that
				// case message_end remains the authority for committing the cooldown.
				if (this.#host.agent.state.isStreaming) {
					this.resolveResume();
					return false;
				}
				if (!this.#host.agent.hasQueuedMessages()) {
					releaseReservation();
					return false;
				}
				return true;
			},
			onError: releaseReservation,
		});
	}

	/**
	 * Asks the judge about each completed output of `message` in the background.
	 * Aborted and failed messages are skipped: their output never took effect.
	 */
	#judgeCompletedMessage(message: AssistantMessage): void {
		if (!this.#manager?.hasJudgedRules() || message.stopReason === "aborted" || message.stopReason === "error") {
			return;
		}
		const generation = this.#host.sessionGeneration();
		for (const output of this.#inspector.outputs(message)) {
			const pending: Promise<void> = this.#judgeOutput(output, generation)
				.catch(error => {
					logger.warn("TTSR judged rule check failed", {
						subject: output.subject,
						error: error instanceof Error ? error.message : String(error),
					});
				})
				.finally(() => this.#pendingJudgments.delete(pending));
			this.#pendingJudgments.add(pending);
		}
	}

	/** One judge request per output: every eligible rule's question shares the billed state. */
	async #judgeOutput(output: TtsrOutput, generation: number): Promise<void> {
		const manager = this.#manager;
		if (!manager) return;
		const candidates = await manager.judgedCandidates(output.content, output.context);
		if (candidates.length === 0) return;
		const judge = this.#host.ruleJudge();
		if (!judge) return;
		const flagged = await judgeRules(judge, output, candidates);
		if (flagged.length === 0 || this.#host.sessionGeneration() !== generation) return;
		const rules = manager.claim(flagged);
		if (rules.length === 0) return;
		this.#host.emitSessionEvent({ type: "ttsr_triggered", rules }).catch(() => {});
		const warning = rules
			.map(rule =>
				prompt.render(ttsrWarningTemplate, {
					name: rule.name,
					path: this.#displayRulePath(rule.path),
					subject: output.subject,
					content: rule.content,
				}),
			)
			.join("\n\n");
		await this.#host.deliverRuleWarning(
			warning,
			rules.map(rule => rule.name),
		);
	}

	/**
	 * Judges a call against `gate: before` rules before it runs: the refusal shown in place of its
	 * result, or none to run it, and whether any gate rule covered the call at all. The call keeps the
	 * name the model called the tool by, which rule scopes name; a call without one (bridged from an
	 * eval cell, which reaches a tool by either name) matches scopes naming the tool or its wire name,
	 * and one called by another tool's name (Cursor's StrReplace, an `edit` that runs `write`) by all of them.
	 * A rule with a `command` is probed by running it instead of asking the judge, once per call and only
	 * after every earlier call of its batch, since the command may read anything they change. When
	 * the judge or a probe is off, fails, outlasts `ttsr.gateTimeoutMs`, answers no probability in 0..1
	 * or (judge) can read only part of the call, each rule's `onJudgeError` decides. Rejects when
	 * `signal` aborts the gate at any point: an aborted call is neither refused nor run. A call that
	 * finds its files on disk is judged after the earlier calls of its batch it runs after, on the files
	 * it would write as well as the paths it names, and is handed those files to write no other; a read or
	 * search is judged after the calls it waits for itself. No such wait, nor a probe's, nor finding the files is timed.
	 */
	async gateToolCall(call: GatedCall, signal?: AbortSignal): Promise<GateVerdict> {
		const manager = this.#manager;
		let { tool } = call;
		const calledName = call.name ?? tool.name;
		const ownNames = tool.customWireName === undefined ? [tool.name] : [tool.name, tool.customWireName];
		// The model called the tool by one of its own names: scopes match that name alone, as on completed output.
		const exact = call.name !== undefined && ownNames.includes(call.name);
		const toolAliases = exact ? [] : ownNames.filter(name => name !== calledName).map(name => name.toLowerCase());
		const names = [calledName.toLowerCase(), ...toolAliases];
		// A call no gate can cover runs as it would without gates.
		if (!manager?.gatesTool(names)) return { covered: false };
		if (call.findJudged) {
			const found = await untilAborted(signal, call.findJudged);
			if (!found) return { covered: false };
			if ("refusal" in found) return { covered: true, refusal: found.refusal };
			call = { ...call, ...found };
			tool = call.tool;
		} else if (judgesFoundFiles(tool) && manager.probesTool(names)) {
			// A probe on the files the call finds may read anything the earlier calls change. Waiting for them only then
			// could be waiting for a call on the same language server that itself waits for this one's edit.
			const earlier = call.earlierInMessage?.(everyCall);
			if (earlier) await untilAborted(signal, earlier);
		}
		let targets: FoundTarget[] = [];
		if (isRecord(call.args) && findsTargets(tool)) {
			const earlier = call.earlierInMessage?.(fileOrder("write", tool.touchedFiles(call.args)));
			if (earlier) {
				await earlier;
				// The tool memoizes what it finds per arguments object, and approval already made it look: copies are read anew.
				const args = { ...call.args };
				const { judgmentArgs } = call;
				call = {
					...call,
					args,
					judgmentArgs: judgmentArgs !== call.args && isRecord(judgmentArgs) ? { ...judgmentArgs } : args,
				};
			}
			const { args } = call;
			targets = await untilAborted(signal, () => tool.findTargets(args));
			call.onTargets?.(targets);
		}
		const toolCall: ToolCall = {
			type: "toolCall",
			id: call.toolCallId,
			name: call.name ?? call.tool.name,
			// A lenient tool also takes a bare string, which holds the call's files and text like an object.
			arguments: isRecord(call.args) || typeof call.args === "string" ? (call.args as ToolCall["arguments"]) : {},
		};
		const judgmentArgs = typeof call.args === "string" ? call.sanitizeText?.(call.args) : call.judgmentArgs;
		// The tool waits for these calls itself, so waiting here first delays nothing.
		const matches = waitsForCalls(tool) ? tool.waitsFor(call.args) : undefined;
		const earlier = matches && call.earlier?.(matches);
		if (earlier) await untilAborted(signal, earlier);
		const settings = this.#host.settings;
		// Read from the operator layers only; a project layer does not set the gate's wait.
		const timeoutMs = gateTimeoutMs(settings.grantAuthority?.() ?? settings);
		const startDeadline = (): AbortSignal => {
			const timeout = AbortSignal.timeout(timeoutMs);
			return signal ? AbortSignal.any([signal, timeout]) : timeout;
		};
		const deadline = startDeadline();
		const urlContext = this.#host.urlContext?.();
		const inspector = this.#inspector.forGate(urlContext);
		const recovered = inspector.nameLookups(tool, toolCall.arguments, deadline);
		const outputs = inspector
			.gateOutputs(toolCall, call.tool, judgmentArgs)
			.flatMap(output => inspector.withTargets(output, targets, call.sanitizeText));
		const writes = [...new Set(outputs.flatMap(({ written }) => written ?? []))];
		// Aborted at the first refusal: a probe still waiting to start then never runs.
		const refusal = new AbortController();
		const runProbe = async (rule: Rule, command: string): Promise<ProbeVerdict> => {
			let probeDeadline = deadline;
			const running = deadline.aborted ? undefined : call.earlierInMessage?.(everyCall);
			if (running) {
				try {
					await untilAborted(refusal.signal, running);
				} catch (error) {
					// The call was aborted, or its Cursor run ended: it must not run.
					signal?.throwIfAborted();
					if (!refusal.signal.aborted) throw error;
				}
				if (refusal.signal.aborted) return "skipped";
				probeDeadline = startDeadline();
			}
			const cwd = this.#host.sessionManager.getCwd();
			return runGateProbe(rule, command, toolCall, cwd, settings, writes, probeDeadline);
		};
		const probes = new Map<Rule, Promise<ProbeRefusal | undefined>>();
		const probe: GateProbe = (rule, command) => {
			let refuses = probes.get(rule);
			if (!refuses) {
				refuses = runProbe(rule, command).then(verdict => {
					const unjudged = verdict === "failed";
					if (verdict !== "refuse" && !(unjudged && rule.onJudgeError === "block")) return undefined;
					refusal.abort();
					return { unjudged };
				});
				// Awaited in rule order, unless a rule before it refuses the call.
				refuses.catch(() => {});
				probes.set(rule, refuses);
			}
			return refuses;
		};
		const verdict = await this.#judgeGate(
			manager,
			outputs,
			probe,
			refusal,
			signal,
			deadline,
			toolAliases,
			urlContext,
			recovered,
		);
		// Prefiltering or a judge-less rule settles without waiting on the signal: an abort in
		// between still rejects.
		signal?.throwIfAborted();
		if (!verdict?.rule) return { covered: verdict !== undefined };
		const { rule, output, unjudged, truncated, probed } = verdict;
		this.#host.emitSessionEvent({ type: "ttsr_triggered", rules: [rule] }).catch(() => {});
		return {
			covered: true,
			refusal: prompt.render(ttsrGateRefusedTemplate, {
				name: rule.name,
				path: this.#displayRulePath(rule.path),
				subject: output.subject,
				content: rule.content,
				unjudged,
				truncated,
				probed,
			}),
		};
	}

	/**
	 * Undefined when no gate rule covers any of a call's `outputs`; else the gate rule that refuses the call, or no
	 * rule when every one allows it. Rules whose `astCondition` or file names must be found first are judged apart
	 * from the others and in groups as they settle, so a grammar download or a slow lookup never uses up the time of
	 * a rule that does not need it; one still undecided at `deadline` is left to its `onJudgeError`. A refusal waits
	 * only for the requests sent and probes started before it, of several the one asked about first counts, and
	 * nothing is asked or probed after one, whichever outputs they are about: it aborts `refusal`. Tool scopes also
	 * match `toolAliases`; `recovered` looks up the files the call opens in place of missing ones.
	 */
	#judgeGate(
		manager: TtsrManager,
		outputs: readonly GateOutput[],
		probe: GateProbe,
		refusal: AbortController,
		signal: AbortSignal | undefined,
		deadline: AbortSignal,
		toolAliases: readonly string[] | undefined,
		urlContext: ResolveContext | undefined,
		recovered: readonly NameLookup[],
	): Promise<OutputVerdict | undefined> {
		const { promise, resolve, reject } = Promise.withResolvers<OutputVerdict | undefined>();
		let verdict: Promise<OutputVerdict | undefined> = Promise.resolve(undefined);
		const ask = (candidates: readonly GateCandidate[], shown: TtsrOutput) => {
			if (refusal.signal.aborted || candidates.length === 0) return;
			const earlier = verdict;
			const asked = this.#judgeCandidates(candidates, shown, probe, refusal, signal, deadline);
			// Awaited below, unless an earlier request refuses the call or the call is aborted.
			asked.catch(() => {});
			verdict = earlier.then(first => (first?.rule ? first : asked));
			verdict.then(found => {
				if (found?.rule) resolve(found);
			}, reject);
		};

		let undecided = 0;
		for (const { output, judged: shown } of outputs) {
			const urls = InternalUrlRouter.instance().nameLookups(output.context.filePaths ?? [], {
				...urlContext,
				signal: deadline,
			});
			const lookups = [...urls, ...recovered];
			const ready: GateCandidate[] = [];
			const waiting: GateCandidate[] = [];
			for (const candidate of manager.gateCandidates(output.content, output.context, toolAliases, lookups)) {
				(candidate.astMatch ? waiting : ready).push(candidate);
			}
			ask(ready, shown);

			const settled = new Set<GateCandidate>();
			let open = waiting.length;
			undecided += open;
			let timer: NodeJS.Timeout | undefined;
			const askSettled = () => {
				clearTimeout(timer);
				timer = undefined;
				const group = waiting.filter(candidate => settled.has(candidate));
				settled.clear();
				ask(group, shown);
			};
			for (const candidate of waiting) {
				// At the deadline all that are left settle at once.
				const passes = untilAborted(deadline, Promise.resolve(candidate.astMatch)).catch(() => true);
				void passes.then(passed => {
					open--;
					undecided--;
					if (passed) settled.add(candidate);
					if (open === 0) askSettled();
					else if (settled.size > 0) timer ??= setTimeout(askSettled, GATE_GROUP_WAIT_MS);
					if (undecided === 0) verdict.then(resolve, reject);
				});
			}
		}
		if (undecided === 0) verdict.then(resolve, reject);
		return promise;
	}

	/**
	 * The first of `candidates`, in rule order, that refuses `shown` (`unjudged` when the judge or probe gave no
	 * answer, `truncated` when the judge read only a prefix, `probed` when the rule's `command` decided), or no rule
	 * when all allow it.
	 */
	async #judgeCandidates(
		candidates: readonly GateCandidate[],
		shown: TtsrOutput,
		probe: GateProbe,
		refusal: AbortController,
		signal: AbortSignal | undefined,
		deadline: AbortSignal,
	): Promise<OutputVerdict> {
		const asked = candidates.filter((candidate): candidate is JudgedCandidate => !("command" in candidate));
		// Started before the judge is asked, so neither waits for the other.
		const probeVerdicts = candidates.map(candidate =>
			"command" in candidate ? probe(candidate.rule, candidate.command) : undefined,
		);
		/** The first probe among the first `count` candidates, in rule order, that refuses the call. */
		const probeRefusal = async (count: number): Promise<OutputVerdict | undefined> => {
			for (let index = 0; index < count; index++) {
				const probed = await probeVerdicts[index];
				if (probed)
					return { rule: candidates[index]!.rule, output: shown, unjudged: probed.unjudged, probed: true };
			}
			return undefined;
		};
		const askJudge = async (): Promise<RuleProbabilities | undefined> => {
			const judge = asked.length > 0 ? this.#host.ruleJudge() : undefined;
			if (!judge) return undefined;
			try {
				return await untilAborted(deadline, () =>
					judgeRuleProbabilities(judge, shown, asked, { signal: deadline }),
				);
			} catch (error) {
				// A call the user aborted says nothing about the judge.
				if (signal?.aborted) throw error;
				logger.warn("TTSR gate judge failed; onJudgeError decides", {
					subject: shown.subject,
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			}
		};
		const answer = askJudge();
		// No answer changes a refusal by a probe that comes before every judged rule.
		const leading = candidates.findIndex(candidate => !("command" in candidate));
		const early = await Promise.race([probeRefusal(Math.max(leading, 0)), answer.then(() => undefined)]);
		if (early) return early;
		const judged = await answer;
		const truncated = judged?.truncated === true;
		let askedIndex = 0;
		let judgeRefusal: OutputVerdict | undefined;
		// The rules before the first one the judge refuses the call for; of these only a probe can still refuse it.
		let before = 0;
		for (; before < candidates.length; before++) {
			const candidate = candidates[before]!;
			if ("command" in candidate) continue;
			const { rule } = candidate;
			const probability = judged?.probabilities[askedIndex++];
			// A probability outside 0..1 is no answer.
			const answered = probability !== undefined && probability >= 0 && probability <= 1;
			// A yes about the part the judge read refuses; a no covers only that part.
			if (answered && probability >= JUDGED_RULE_THRESHOLD) {
				judgeRefusal = { rule, output: shown, unjudged: false };
				break;
			}
			if (answered && !truncated) continue;
			if (rule.onJudgeError === "block") {
				judgeRefusal = { rule, output: shown, unjudged: true, truncated };
				break;
			}
			if (truncated) {
				logger.warn("TTSR gate judge read only part of the call; running it", {
					rule: rule.name,
					subject: shown.subject,
				});
			} else if (judged) {
				logger.warn("TTSR gate judge gave no answer; running the call", { rule: rule.name });
			}
		}
		if (judgeRefusal) refusal.abort();
		return (await probeRefusal(before)) ?? judgeRefusal ?? { output: shown };
	}

	/**
	 * The argument text a partial check of call `index` matches now, or `undefined` to skip this
	 * delta. A call's first delta is checked at once; later checks wait for a completed line (file
	 * headers, and so the call's paths, only settle at line ends) and for
	 * {@link PARTIAL_TOOL_CHECK_INTERVAL_MS}. Skipped text reaches the next check, so delta-buffered
	 * matching still sees every byte; `toolcall_end` checks the final arguments regardless.
	 */
	#paceToolDelta(index: number, delta: string): string | undefined {
		const now = Date.now();
		const pace = this.#toolStreams.get(index);
		if (!pace) {
			this.#toolStreams.set(index, { checkedAt: now, pending: "", lineDone: false });
			return delta;
		}
		pace.pending += delta;
		// A JSON-escaped newline split across two deltas only defers the check to the next line.
		pace.lineDone ||= delta.includes("\n") || delta.includes("\\n");
		if (!pace.lineDone || now - pace.checkedAt < PARTIAL_TOOL_CHECK_INTERVAL_MS) return undefined;
		const text = pace.pending;
		pace.checkedAt = now;
		pace.pending = "";
		pace.lineDone = false;
		return text;
	}

	#getStreamingToolCallBlock(message: AgentMessage, contentIndex: number): ToolCall | undefined {
		if (message.role !== "assistant") return undefined;
		const content = message.content;
		if (!Array.isArray(content) || contentIndex < 0 || contentIndex >= content.length) return undefined;
		const block = content[contentIndex];
		return block && typeof block === "object" && block.type === "toolCall" ? (block as ToolCall) : undefined;
	}

	#checkStream(
		delta: string,
		matchContext: TtsrMatchContext,
		toolCall: ToolCall | undefined,
		options: TtsrCheckOptions,
	): Rule[] {
		if (!this.#manager) return [];
		const entries = this.#inspector.entries(toolCall);
		if (entries) {
			const matches: Rule[] = [];
			for (const entry of entries) {
				matches.push(
					...this.#manager.checkSnapshot(
						entry.digest,
						this.#inspector.perFileContext(matchContext, entry.path),
						options,
					),
				);
			}
			return matches;
		}
		const digest = this.#inspector.digest(toolCall);
		if (digest !== undefined) return this.#manager.checkSnapshot(digest, matchContext, options);
		// Tools without matcher hooks accumulate raw argument deltas. Providers
		// that emit toolcall_start -> toolcall_end with no intermediate deltas
		// (Cursor exec synthesis, OpenAI lossy-proxy fallback) leave that buffer
		// empty, so the finalized arguments must seed the snapshot themselves.
		const finalArgs = options.final ? toolCall?.arguments : undefined;
		if (finalArgs !== undefined && finalArgs !== null) {
			const snapshot = typeof finalArgs === "string" ? finalArgs : JSON.stringify(finalArgs);
			return this.#manager.checkSnapshot(snapshot, matchContext, options);
		}
		return this.#manager.checkDelta(delta, matchContext, options);
	}

	async #checkAstStream(matchContext: TtsrMatchContext, toolCall: ToolCall | undefined): Promise<Rule[]> {
		if (!this.#manager) return [];
		const entries = this.#inspector.entries(toolCall);
		if (entries) {
			const matches: Rule[] = [];
			for (const entry of entries) {
				matches.push(
					...(await this.#manager.checkAstSnapshot(
						entry.digest,
						this.#inspector.perFileContext(matchContext, entry.path),
					)),
				);
			}
			return matches;
		}
		const digest = this.#inspector.digest(toolCall);
		return digest === undefined ? [] : this.#manager.checkAstSnapshot(digest, matchContext);
	}

	#handleMatches(matches: Rule[], matchContext: TtsrMatchContext, targetTimestamp: number | undefined): boolean {
		const shouldInterrupt = this.#shouldInterrupt(matches, matchContext);
		const matchedToolId = this.#extractToolCallId(matchContext);
		const perToolId = shouldInterrupt ? undefined : matchedToolId;
		if (perToolId) {
			this.#addPerToolInjections(perToolId, matches);
			this.#emitTriggerOnce(matchContext, matches);
			return false;
		}
		this.#addPendingInjections(matches, matchContext);
		if (!shouldInterrupt) return false;

		this.#abortPending = true;
		this.#ensureResumePromise();
		const abortReason = this.#formatAbortReason(matches);
		this.#host.agent.abort(
			matchedToolId
				? createToolScopedAbortReason(
						abortReason,
						{ [matchedToolId]: abortReason },
						"TTSR interrupt on another tool call",
					)
				: abortReason,
		);
		this.#emitTriggerOnce(matchContext, matches);
		const retryToken = ++this.#retryToken;
		const generation = this.#host.promptGeneration();
		// The aborted turn has not ended yet; its reminder lands in the retry, one turn later. Recording that
		// turn now keeps the retry exempt even when this task runs before the aborted turn's turn_end.
		const retryTurn = (this.#manager?.getMessageCount() ?? 0) + 1;
		this.#host.schedulePostPromptTask(
			async signal => {
				// The abort only requests the stop: a run whose message already ended (`toolUse`) unwinds through
				// tool execution and appends its aborted assistant later. Appending first would leave that
				// assistant as the tail and the continuation would have nothing to resume from.
				await this.#host.agent.waitForIdle();
				if (this.#retryToken !== retryToken) {
					this.resolveResume();
					return;
				}
				const targetAssistantIndex = this.#findAssistantIndex(targetTimestamp);
				if (
					signal.aborted ||
					!this.#abortPending ||
					this.#host.promptGeneration() !== generation ||
					targetAssistantIndex === -1
				) {
					this.#cancelRetry();
					return;
				}
				this.#abortPending = false;
				this.#dropLoopToolBuckets();
				if (this.#manager?.getSettings().contextMode === "discard") {
					// Drop only the interrupted turn: the assistant, its tool results (an orphaned result is a
					// provider 400), the hook context the loop appends right after them, and the empty aborted
					// assistant the unwinding run may append. Messages admitted meanwhile (queued follow-ups,
					// notices) belong to no discarded turn (#20052). Any empty aborted assistant qualifies: it
					// carries nothing to lose.
					const messages = this.#host.agent.state.messages;
					const target = messages[targetAssistantIndex];
					const toolCallIds = new Set<string>();
					if (target.role === "assistant") {
						for (const block of target.content) if (block.type === "toolCall") toolCallIds.add(block.id);
					}
					let followsDroppedResult = false;
					this.#host.agent.replaceMessages(
						messages.filter((message, index) => {
							if (index === targetAssistantIndex) return false;
							if (message.role === "toolResult") {
								followsDroppedResult = toolCallIds.has(message.toolCallId);
								return !followsDroppedResult;
							}
							const hookContext =
								followsDroppedResult && message.role === "developer" && message.attribution === "agent";
							followsDroppedResult = false;
							if (hookContext) return false;
							return !(
								index > targetAssistantIndex &&
								message.role === "assistant" &&
								message.stopReason === "aborted" &&
								message.content.length === 0
							);
						}),
					);
				}
				const injection = this.#getInjectionContent(ttsrInterruptTemplate);
				if (injection) {
					const details = { rules: injection.rules.map(rule => rule.name), matched: injection.matched };
					this.#host.agent.appendMessage({
						role: "custom",
						customType: "ttsr-injection",
						content: injection.content,
						display: false,
						details,
						attribution: "agent",
						timestamp: Date.now(),
					});
					this.#host.sessionManager.appendCustomMessageEntry(
						"ttsr-injection",
						injection.content,
						false,
						details,
						"agent",
					);
					this.#markInjected(details.rules, retryTurn);
				}
				this.#host.scheduleAgentContinue({
					source: "ttsr-interrupt",
					generation,
					onSkip: () => this.resolveResume(),
					onError: () => this.resolveResume(),
				});
			},
			{
				delayMs: 50,
				// A skipped retry (the user's abort cancelled it) must not leave the latch for the next abort.
				onSkip: () => {
					if (this.#retryToken === retryToken) this.#cancelRetry();
				},
			},
		);
		return true;
	}

	/** Drops a scheduled interrupt retry: clears the abort latch and its pending injections, then resumes. */
	#cancelRetry(): void {
		this.#abortPending = false;
		this.#pendingInjections = [];
		this.#pendingExcerpts = {};
		this.#dropLoopToolBuckets();
		this.resolveResume();
	}
}
