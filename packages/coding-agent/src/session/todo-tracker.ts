import type { Agent, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, TextContent, ToolChoice } from "@oh-my-pi/pi-ai";
import { isRecord, logger, prompt, stringProperty } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import eagerTaskPrompt from "../prompts/system/eager-task.md" with { type: "text" };
import eagerTodoPrompt from "../prompts/system/eager-todo.md" with { type: "text" };
import midRunTodoNudgePrompt from "../prompts/system/mid-run-todo-nudge.md" with { type: "text" };
import todoCompletionReminderPrompt from "../prompts/system/todo-completion-reminder.md" with { type: "text" };
import { toolWireName } from "../tools/builtin-names";
import { getLatestTodoPhasesFromEntries, isTodoPhase } from "../tools/todo";
import { type TodoItem, type TodoPhase } from "../tools/details/todo";
import { buildNamedToolChoice } from "../utils/tool-choice";
import type { AgentSessionEvent } from "./agent-session-events";
import type { SessionManager } from "./session-manager";

import { cfgTaskBatch, cfgTaskEager } from "../task/settings";
import {
	cfgTodoEager,
	cfgTodoEnabled,
	cfgTodoMidRunNudges,
	cfgTodoReminders,
	cfgTodoRemindersMax,
} from "../tools/settings";

const MID_RUN_NUDGE_MUTATION_THRESHOLD = 12;
/** `todo.midRunNudges: capped` — unanswered nudges allowed before going silent until the next reset. */
const MID_RUN_NUDGE_MAX_PER_CYCLE = 2;
/**
 * `todo.midRunNudges: backoff` — how many times the threshold may double while
 * nudges go unanswered. A model that keeps working without touching `todo`
 * still gets reminded — at 12, 24, 48, 96, then every 192 mutating results —
 * instead of falling silent after the second reminder for the rest of the turn.
 */
const MID_RUN_NUDGE_BACKOFF_DOUBLINGS = 4;
const MUTATING_TOOLS: Record<string, true> = {
	bash: true,
	eval: true,
	edit: true,
	write: true,
	ast_edit: true,
};
const MID_RUN_NUDGE_MESSAGE_TYPE = "mid-run-todo-nudge";
/** Message type of the hidden first-turn reminder {@link TodoTracker.createEagerTodoPrelude} builds. */
export const EAGER_TODO_PRELUDE_MESSAGE_TYPE = "eager-todo-prelude";
const MARKDOWN_PROMPT_PREFIX_RE = /^(?:>\s*)?(?:(?:[-*+]|\d+[.)])\s+)*/;
const PROMPT_LABEL_RE = /^(?:q(?:uestion)?|ask)\s*\d*\s*[:.)-]\s*/i;
const INLINE_EMPHASIS_RE = /(\*\*|__)(.*?)\1/g;
const OPTION_LINE_RE = /^(?:[-*+]|\d+[.)])\s+\S/;
// A recommendation hands the choice back rather than answering it: English/Chinese lead
// words, or the `➡️` that leads each recommended answer in the grilling skill's rounds (#17253).
const RECOMMENDATION_RE =
	/^(?:\u27A1\uFE0F?|(?:i(?:'d| would)?\s+recommend|(?:my\s+)?recommendation)\b|recommended\s*[:：]|我?(?:推荐|建议))/iu;
const CHOICE_CONFIRMATION_RE = /^(?:go|proceed|continue|stick)\s+with\b/i;
const QUESTION_PROMPT_RE =
	/^(?:what|which|when|where|why|how|who|whom|whose|do|does|did|can|could|would|will|should|is|are|am|may|shall)\b/i;
const USER_DIRECTED_PROMPT_RE = /\b(?:you|your|we|our)\b/i;
const ADDRESSEE_RE = /\b(?:you|your)\b/i;
// Imperatives ("tell me", "message me") and conditional permission ("If you confirm, I'll…").
const USER_RESPONSE_CUE_RE =
	/^(?:please\s+)?(?:confirm|reply|choose|pick|decide|advise|answer|approve)\b|^(?:please\s+)?(?:let\s+me\s+know|(?:tell|message|ping)\s+me)\b|^(?:if|once|when)\s+you\s+(?:confirm|approve|agree|allow|okay|ok|give)\b/i;
// Strip a connective only before an explicit address/permission cue; bare response
// words can be nouns ("Finally, answer validation is complete.").
const LEADING_CONNECTIVE_RE =
	/^(?:and|or|so|then|also|otherwise|alternatively|separately|finally)\b,?\s*(?=(?:please\b|let\s+me\s+know\b|(?:tell|message|ping)\s+me\b|(?:if|once|when)\s+you\b))/i;
// Western terminators need trailing whitespace (so `foo?: string` stays whole); CJK ones do not.
const SENTENCE_BREAK_RE = /(?<=[.!?…])\s+|(?<=[。！？])/;
/**
 * A trailing question mark is the universal signal that a line is a question, but
 * the English word/pronoun gates above exist to filter incidental "?" out of prose
 * (e.g. a TypeScript `foo?: string` tail). Non-English text has no cheap word list,
 * yet any non-ASCII character in a "?"/"？"-terminated line reliably marks it as
 * genuine prose — CJK/Japanese/Korean, Spanish `¿…?`, accented Latin — so treat it
 * as a real user-directed question. Fixes non-Latin prompts going undetected (#7803).
 */
const NON_ASCII_TEXT_RE = /[^\x00-\x7F]/;

// A question wrapped whole in italics (`*…*`, `_…_`) — or the `*…*` that
// INLINE_EMPHASIS_RE leaves of `***…***` — must still match the ^-anchored
// QUESTION_PROMPT_RE. Strikethrough is deliberately absent: `~~…~~` marks the
// author as having discarded the span, so unwrapping it would promote a retracted
// question back to a live one and idle the session waiting for an answer nobody is going to give.
const WRAPPED_EMPHASIS_RE = /^(\*\*\*|\*\*|\*|___|__|_)([\s\S]+)\1$/;

interface PromptLine {
	text: string;
	hadPromptLabel: boolean;
}

/** Capabilities the todo tracker borrows from its owning session. */
export interface TodoTrackerHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	model(): Model | undefined;
	agentKind(): "main" | "sub";
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	scheduleAgentContinue(options: { source: string; generation?: number }): void;
	promptGeneration(): number;
	/** Something outside the model (a background job, child agent or queued peer message) will resume the run. */
	hasWakeSources(): boolean;
	getActiveToolNames(): string[];
	getEnabledToolNames(): string[];
	toolRegistry(): Map<string, AgentTool>;
	planModeEnabled(): boolean;
	/** Whether the active goal's token budget is spent; the runtime has told the model to stop new work. */
	goalBudgetLimited(): boolean;
	/** Whether prewalk will hand off after its plan nudge owns todo creation. */
	prewalkWillHandoff(): boolean;
	consumeLastServedToolChoiceLabel(): string | undefined;
	/** Called after every write to the list. */
	phasesChanged?(): void;
}

/** Owns canonical todo state, eager preludes, and completion reminders. */
export class TodoTracker {
	readonly #host: TodoTrackerHost;
	#phases: TodoPhase[] = [];
	#reminderCount = 0;
	#reminderAwaitingProgress = false;
	/** Open set named by the last completion reminder; survives {@link resetCycle} until the list has no open tasks. */
	#remindedOpenKey: string | undefined;
	/** Whether the current cycle may re-arm an unchanged open set; only user turns do. */
	#reminderArmed = true;
	/** Whether tool results in this cycle may re-arm it (user cycles do; agent-initiated cycles do not). */
	#toolProgressRearms = true;
	#mutationsSinceLastTouch = 0;
	#midRunNudgeCount = 0;
	#goalPaused = false;

	constructor(host: TodoTrackerHost) {
		this.#host = host;
	}

	/** Returns a defensive clone of the current todo phases. */
	get phases(): TodoPhase[] {
		return this.#clonePhases(this.#phases);
	}

	/** Replaces todo phases with a defensive clone. */
	setPhases(phases: TodoPhase[]): void {
		this.#phases = this.#clonePhases(phases);
		// Clearing or settling the list forgets the reminder once the write lands, so a
		// later list that happens to match the old one starts fresh.
		if (
			!this.#phases.some(phase =>
				phase.tasks.some(task => task.status === "pending" || task.status === "in_progress"),
			)
		) {
			this.#forgetOpenSet();
		}
		// Every state write lands here — the native tool, a Cursor sync, or a
		// bridged call — so the nudge budget re-arms on the progress it
		// rations. Views, failed batches, and unchanged reads never arrive.
		this.#midRunNudgeCount = 0;
		this.#host.phasesChanged?.();
	}

	/** Rehydrates todo phases from the current transcript branch. */
	syncFromBranch(): void {
		this.setPhases(getLatestTodoPhasesFromEntries(this.#host.sessionManager.getBranch()));
	}

	/**
	 * Re-arms only the completion reminder for a delivered user turn, preserving the
	 * mid-run nudge and goal-pause budgets of the cycle already running.
	 */
	rearmReminder(): void {
		this.#reminderCount = 0;
		this.#reminderAwaitingProgress = false;
		this.#reminderArmed = true;
		this.#toolProgressRearms = true;
	}

	/** Forgets the open-set identity and re-arms after a rewrite may have dropped its reminder. */
	resetReminderMemory(): void {
		this.#remindedOpenKey = undefined;
		this.#reminderArmed = true;
		this.#toolProgressRearms = true;
		this.#reminderAwaitingProgress = false;
		this.#reminderCount = 0;
	}

	/** Returns a defensive clone suitable for snapshots and branch state. */
	clonePhases(phases: TodoPhase[]): TodoPhase[] {
		return this.#clonePhases(phases);
	}

	/**
	 * Resets per-prompt reminder and mutation budgets. `rearmReminder` is true for a
	 * user turn and false for an agent-initiated prompt, which must not re-arm a
	 * reminder the user's last input did not change.
	 */
	resetCycle(rearmReminder = true): void {
		this.#reminderCount = 0;
		this.#reminderAwaitingProgress = false;
		this.#mutationsSinceLastTouch = 0;
		this.#midRunNudgeCount = 0;
		this.#goalPaused = false;
		this.#reminderArmed = rearmReminder;
		this.#toolProgressRearms = rearmReminder;
	}

	/**
	 * Records the goal entering or leaving `paused`. A pause stops continuation while the agent is
	 * blocked on the user, so stop-time reminders stay silent until a resume or the next prompt's
	 * {@link resetCycle}; a goal left parked across prompts does not silence ordinary work.
	 */
	setGoalPaused(paused: boolean): void {
		this.#goalPaused = paused;
	}

	/** Records a completed tool result before asynchronous event processing begins. */
	onToolResult(toolName: string, isError: boolean): void {
		if (toolName === "todo") {
			this.#mutationsSinceLastTouch = 0;
		} else if (!isError && MUTATING_TOOLS[toolName]) {
			this.#mutationsSinceLastTouch++;
		}
		this.#reminderAwaitingProgress = false;
		// Tool-level progress between stops may have changed what the reminder would say,
		// but an agent-initiated cycle must not re-arm an unchanged open set this way.
		if (this.#toolProgressRearms) this.#reminderArmed = true;
	}

	/** Detects whether a successful todo result came from an init operation. */
	onTodoResultDetails(details: Record<string, unknown>, toolCallId: string | undefined): boolean {
		const phases = details.phases;
		if (!Array.isArray(phases) || !phases.every(isTodoPhase)) return false;
		const detailOp = stringProperty(details, "op");
		if (detailOp) return detailOp === "init";
		if (!toolCallId) return false;
		for (let index = this.#host.agent.state.messages.length - 1; index >= 0; index--) {
			const message = this.#host.agent.state.messages[index];
			if (!message) continue;
			const op = toolCallOpFromMessage(message, toolCallId);
			if (op) return op === "init";
		}
		return false;
	}

	/** Builds the first-turn eager todo prelude and optional forced tool choice. */
	createEagerTodoPrelude(
		promptText: string | undefined,
	): { message: AgentMessage; toolChoice?: ToolChoice } | undefined {
		const mode = cfgTodoEager.get(this.#host.settings);
		if (mode === "default" || !cfgTodoEnabled.get(this.#host.settings)) return undefined;
		if (this.#host.planModeEnabled() || this.#phases.length > 0) return undefined;
		// An actionable prewalk drives todo creation in a plan-first-then-todo order;
		// the forced eager prelude's "call todo first this turn" contradicts it (#10510).
		if (this.#host.prewalkWillHandoff()) return undefined;
		if (promptText !== undefined) {
			if (this.#host.agent.state.messages.some(message => message.role === "user")) return undefined;
			const trimmedPromptText = promptText.trimEnd();
			if (trimmedPromptText.endsWith("?") || trimmedPromptText.endsWith("!")) return undefined;
		}
		// Subagents run without `todo` by design (todos are parent-owned), so a
		// missing tool is an expected state here, not a misconfiguration.
		if (!this.#host.getActiveToolNames().includes("todo")) return undefined;
		const model = mode === "always" ? this.#host.model() : undefined;
		const toolChoice = model && buildNamedToolChoice("todo", model);
		const message: AgentMessage = {
			role: "custom",
			customType: EAGER_TODO_PRELUDE_MESSAGE_TYPE,
			content: prompt.render(eagerTodoPrompt, {
				...this.#buildEagerPreludeContext(),
				forced: toolChoice !== undefined,
			}),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		if (promptText === undefined || mode === "preferred") return { message };
		if (!toolChoice) {
			logger.warn(
				"Eager todo proceeding with the reminder only because the current model does not support a forced todo tool_choice",
				{ modelApi: model?.api, modelId: model?.id },
			);
			return { message };
		}
		return { message, toolChoice };
	}

	/** Builds the first-turn eager task-delegation prelude. */
	createEagerTaskPrelude(promptText: string | undefined): AgentMessage | undefined {
		if (cfgTaskEager.get(this.#host.settings) !== "always") return undefined;
		if (this.#host.agentKind() === "sub" || this.#host.planModeEnabled()) return undefined;
		if (promptText !== undefined) {
			if (this.#host.agent.state.messages.some(message => message.role === "user")) return undefined;
			const trimmed = promptText.trimEnd();
			if (trimmed.endsWith("?") || trimmed.endsWith("!")) return undefined;
		}
		if (!this.#host.getEnabledToolNames().includes("task")) return undefined;
		return {
			role: "custom",
			customType: "eager-task-prelude",
			content: prompt.render(eagerTaskPrompt, this.#buildEagerPreludeContext()),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	/** Builds reminder-only eager preludes after compaction. */
	buildPostCompactionEagerNudges(): AgentMessage[] {
		const nudges: AgentMessage[] = [];
		const todo = this.createEagerTodoPrelude(undefined);
		if (todo) nudges.push(todo.message);
		const task = this.createEagerTaskPrelude(undefined);
		if (task) nudges.push(task);
		return nudges;
	}

	/** Checks a terminal assistant turn and schedules continuation for incomplete todos. */
	async checkCompletion(message: AssistantMessage): Promise<boolean> {
		if (this.#host.consumeLastServedToolChoiceLabel() === "user-force") return false;
		if (this.#host.planModeEnabled() || this.#host.goalBudgetLimited() || this.#goalPaused) return false;
		if (this.#reminderAwaitingProgress) {
			logger.debug("Todo completion: prior reminder still awaiting agent action; staying silent", {
				attempt: this.#reminderCount,
			});
			return false;
		}
		if (
			!cfgTodoReminders.get(this.#host.settings) ||
			!cfgTodoEnabled.get(this.#host.settings) ||
			!this.#host.getActiveToolNames().includes("todo")
		) {
			this.#reminderCount = 0;
			this.#reminderAwaitingProgress = false;
			return false;
		}
		const remindersMax = cfgTodoRemindersMax.get(this.#host.settings);
		if (this.#reminderCount >= remindersMax) {
			logger.debug("Todo completion: max reminders reached", { count: this.#reminderCount });
			return false;
		}
		const phases = this.phases;
		if (phases.length === 0) {
			this.#reminderCount = 0;
			this.#reminderAwaitingProgress = false;
			this.#forgetOpenSet();
			return false;
		}
		const incompleteByPhase = phases
			.map(phase => ({
				name: phase.name,
				tasks: phase.tasks
					.filter(
						(task): task is TodoItem & { status: "pending" | "in_progress" } =>
							task.status === "pending" || task.status === "in_progress",
					)
					.map(task => ({ content: task.content, status: task.status })),
			}))
			.filter(phase => phase.tasks.length > 0);
		const incomplete = incompleteByPhase.flatMap(phase => phase.tasks);
		if (incomplete.length === 0) {
			this.#reminderCount = 0;
			this.#reminderAwaitingProgress = false;
			this.#forgetOpenSet();
			return false;
		}
		if (isAwaitingUserAnswer(message)) {
			logger.debug("Todo completion: assistant is waiting for user input; skipping reminder", {
				incomplete: incomplete.length,
			});
			return false;
		}
		if (this.#host.hasWakeSources()) {
			logger.debug("Todo completion: background work or child agents will resume the run; skipping reminder", {
				incomplete: incomplete.length,
			});
			return false;
		}
		const todoList = incompleteByPhase
			.map(phase => `- ${phase.name}\n${phase.tasks.map(task => `  - ${task.content}`).join("\n")}`)
			.join("\n");
		// Structured identity of the open set; status is part of it, so starting a task
		// changes it, and task content cannot forge a separator.
		const openKey = JSON.stringify(
			incompleteByPhase.map(phase => ({
				phase: phase.name,
				tasks: phase.tasks.map(task => [task.status, task.content]),
			})),
		);
		// An agent-initiated prompt re-sends the reminder the agent already answered only
		// when the open set changed; a user turn re-arms it because new input can unblock
		// unchanged work.
		if (!this.#reminderArmed && openKey === this.#remindedOpenKey) {
			logger.debug("Todo completion: open set unchanged since an earlier cycle's reminder; staying silent", {
				incomplete: incomplete.length,
			});
			return false;
		}
		this.#reminderCount++;
		this.#remindedOpenKey = openKey;
		this.#reminderArmed = false;
		const reminder = prompt.render(todoCompletionReminderPrompt, {
			incompleteCount: incomplete.length,
			todoList,
			attempt: this.#reminderCount,
			max: remindersMax,
		});
		logger.debug("Todo completion: sending reminder", {
			incomplete: incomplete.length,
			attempt: this.#reminderCount,
		});
		await this.#host.emitSessionEvent({
			type: "todo_reminder",
			todos: incomplete,
			attempt: this.#reminderCount,
			maxAttempts: remindersMax,
		});
		const reminderMessage: Message = {
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		};
		this.#mutationsSinceLastTouch = 0;
		this.#reminderAwaitingProgress = true;
		this.#host.agent.appendMessage(reminderMessage);
		this.#host.sessionManager.appendMessage(reminderMessage);
		this.#host.scheduleAgentContinue({
			source: "todo-reminder",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/** Takes the next hidden mid-run reconciliation nudge, if its budget and guards allow. */
	takeMidRunNudge(): AgentMessage | null {
		const mode = cfgTodoMidRunNudges.get(this.#host.settings);
		if (mode === "off") return null;
		if (mode === "capped" && this.#midRunNudgeCount >= MID_RUN_NUDGE_MAX_PER_CYCLE) return null;
		// Backoff: an ignored nudge doubles the runway before the next one, capped
		// so a long turn still gets a reminder without nudging on every threshold.
		const threshold =
			mode === "backoff"
				? MID_RUN_NUDGE_MUTATION_THRESHOLD * 2 ** Math.min(this.#midRunNudgeCount, MID_RUN_NUDGE_BACKOFF_DOUBLINGS)
				: MID_RUN_NUDGE_MUTATION_THRESHOLD;
		if (this.#mutationsSinceLastTouch < threshold) return null;
		if (!cfgTodoEnabled.get(this.#host.settings) || !cfgTodoReminders.get(this.#host.settings)) return null;
		if (this.#host.planModeEnabled() || !this.#host.getActiveToolNames().includes("todo")) return null;
		const incomplete = this.#phases
			.flatMap(phase => phase.tasks)
			.filter(task => task.status === "pending" || task.status === "in_progress");
		if (incomplete.length === 0) return null;
		this.#mutationsSinceLastTouch = 0;
		this.#midRunNudgeCount++;
		const { toolRefs } = this.#buildEagerPreludeContext();
		const reminder = prompt.render(midRunTodoNudgePrompt, {
			toolRefs,
			incompleteCount: incomplete.length,
			plural: incomplete.length !== 1,
		});
		logger.debug("Mid-run todo nudge fired", {
			incomplete: incomplete.length,
			nudge: this.#midRunNudgeCount,
		});
		return {
			role: "custom",
			customType: MID_RUN_NUDGE_MESSAGE_TYPE,
			content: reminder,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	#buildEagerPreludeContext(): { toolRefs: Record<string, string>; taskBatch: boolean } {
		const registry = this.#host.toolRegistry();
		return {
			toolRefs: { task: toolWireName(registry, "task"), todo: toolWireName(registry, "todo") },
			taskBatch: cfgTaskBatch.get(this.#host.settings),
		};
	}

	#clonePhases(phases: TodoPhase[]): TodoPhase[] {
		return phases.map(phase => ({
			name: phase.name,
			tasks: phase.tasks.map(task => ({ content: task.content, status: task.status })),
		}));
	}

	/** Clears the remembered open set and re-arms once the list has no open task. */
	#forgetOpenSet(): void {
		this.#remindedOpenKey = undefined;
		this.#reminderArmed = true;
	}
}

function toolCallOpFromMessage(message: AgentMessage, toolCallId: string): string | undefined {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	for (const block of message.content) {
		if (!isRecord(block) || block.type !== "toolCall" || block.id !== toolCallId) continue;
		return isRecord(block.arguments) ? stringProperty(block.arguments, "op") : undefined;
	}
	return undefined;
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((content): content is TextContent => content.type === "text")
		.map(content => content.text)
		.join("\n")
		.trim();
}

function promptLine(line: string): PromptLine {
	const withoutMarkdownPrefix = line
		.trim()
		.replace(INLINE_EMPHASIS_RE, "$2")
		.replace(MARKDOWN_PROMPT_PREFIX_RE, "")
		.trim();
	const withoutPromptLabel = withoutMarkdownPrefix.replace(PROMPT_LABEL_RE, "").trim();
	const withoutEmphasis = withoutPromptLabel.replace(WRAPPED_EMPHASIS_RE, "$2").trim();
	return {
		text: withoutEmphasis,
		hadPromptLabel: withoutPromptLabel !== withoutMarkdownPrefix,
	};
}

function isQuestionPromptLine(line: string): boolean {
	const candidate = promptLine(line);
	if (!/[?？]\s*$/.test(candidate.text)) return false;
	return (
		candidate.hadPromptLabel ||
		QUESTION_PROMPT_RE.test(candidate.text) ||
		CHOICE_CONFIRMATION_RE.test(candidate.text) ||
		USER_DIRECTED_PROMPT_RE.test(candidate.text) ||
		NON_ASCII_TEXT_RE.test(candidate.text)
	);
}

function isResponseCueLine(line: string): boolean {
	const candidate = promptLine(line)
		.text.replace(/[.!?。！？]+$/, "")
		.replace(LEADING_CONNECTIVE_RE, "")
		.trim();
	return USER_RESPONSE_CUE_RE.test(candidate);
}

/**
 * How a closing span hands control back, strongest first: `cue` instructs the user
 * ("tell me…", "If you confirm, I'll…") and no later prose can answer it; `request`
 * asks outright (labelled, user-addressed, or non-English question) but the agent may
 * still answer it itself; `question` is only question-shaped ("What's next?") and may
 * be a heading.
 */
type ClosingAsk = "none" | "question" | "request" | "cue";

function askOf(span: string): ClosingAsk {
	if (isResponseCueLine(span)) return "cue";
	if (!isQuestionPromptLine(span)) return "none";
	const candidate = promptLine(span);
	return candidate.hadPromptLabel || ADDRESSEE_RE.test(candidate.text) || NON_ASCII_TEXT_RE.test(candidate.text)
		? "request"
		: "question";
}

/** The last two sentences of the prose lines closing `paragraph`; a list item ends the walk. */
function closingSentences(paragraph: string): string[] {
	const sentences: string[] = [];
	const lines = paragraph.split(/\r?\n/);
	for (let index = lines.length - 1; index >= 0 && sentences.length < 2; index--) {
		const line = lines[index].trim();
		if (OPTION_LINE_RE.test(line)) break;
		const lineSentences = line.split(SENTENCE_BREAK_RE).filter(Boolean);
		sentences.unshift(...lineSentences.slice(sentences.length - 2));
	}
	return sentences;
}

function closingAsk(paragraph: string): ClosingAsk {
	const lastLine = paragraph.slice(paragraph.lastIndexOf("\n") + 1).trim();
	const sentences = closingSentences(paragraph);
	const asks = [askOf(lastLine), ...sentences.slice(-1).map(askOf)];
	// No lexicon recognizes a non-English follow-up ("…? Отдельно скажите, …"), and none
	// recognizes a non-English self-answer either; an open request is the costlier miss.
	const foreignQuestion =
		sentences.length === 2 && NON_ASCII_TEXT_RE.test(sentences[0]) && isQuestionPromptLine(sentences[0]);
	if (asks.includes("cue")) return "cue";
	if (foreignQuestion || asks.includes("request")) return "request";
	return asks.includes("question") ? "question" : "none";
}

function isAwaitingUserAnswer(message: AssistantMessage): boolean {
	const text = assistantText(message);
	if (!text) return false;
	const paragraphs = text.split(/\r?\n\s*\r?\n/);
	const lastParagraph = paragraphs.at(-1)?.trim() ?? "";
	if (closingAsk(lastParagraph) !== "none") return true;
	// A one-line closing note ("Repository unchanged, no commits.") does not withdraw an
	// instruction in the paragraph before it. A question there may be self-answered by
	// that note ("Do you need…?\n\nNo, …"), but not by a recommendation, which leaves the
	// choice open ("❓ Q1 - …?\n\n➡️ Recommended: accept.").
	const previousParagraph = paragraphs.at(-2)?.trim();
	if (previousParagraph && !OPTION_LINE_RE.test(lastParagraph)) {
		const previousAsk = closingAsk(previousParagraph);
		if (previousAsk === "cue" && !lastParagraph.includes("\n")) return true;
		const openingLine = lastParagraph.split(/\r?\n/, 1)[0];
		if (previousAsk !== "none" && RECOMMENDATION_RE.test(promptLine(openingLine).text)) return true;
	}
	const lines = text.split(/\r?\n/);

	// Options and a recommendation do not answer the question on the user's behalf.
	// Stop at other prose so self-answered questions still allow unfinished work to resume.
	let optionCount = 0;
	let hasRecommendation = false;
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index].trim();
		if (!line) continue;
		if (OPTION_LINE_RE.test(line)) {
			optionCount++;
			continue;
		}
		const candidate = promptLine(line);
		if (optionCount > 0) {
			return (
				optionCount >= 2 &&
				isQuestionPromptLine(line) &&
				(hasRecommendation ||
					candidate.hadPromptLabel ||
					USER_DIRECTED_PROMPT_RE.test(candidate.text) ||
					CHOICE_CONFIRMATION_RE.test(candidate.text))
			);
		}
		if (RECOMMENDATION_RE.test(candidate.text)) {
			hasRecommendation = true;
			continue;
		}
		return false;
	}
	return false;
}
