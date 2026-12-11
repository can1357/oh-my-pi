/**
 * The `yield` rules a subagent run and a headless `--output-schema` run share: which calls end the run,
 * which background results supersede a recorded yield, and the reminder ladder that asks a model for the
 * yield it skipped.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import submitReminderTemplate from "../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import type { AgentSession, PromptOptions } from "../session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/transcript/messages";
import { isUserInterruptAbort } from "../session/messages";
import { buildNamedToolChoice } from "../utils/tool-choice";
import type { YieldItem } from "./task-details";

const MAX_YIELD_RETRIES = 3;

/** Consecutive rejected `yield` calls after which a run stops asking: a model that never gets one accepted would loop on paid requests forever. */
export const MAX_YIELD_TOOL_ERRORS = 6;

/** The text parts of a tool result, joined by newlines and trimmed; empty when it has none. */
export function toolResultText(result: { content?: unknown } | undefined): string {
	const content = result?.content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim();
}

/** Whether `value` is what the `yield` tool's extractor returns for an accepted or aborted call. */
export function isYieldItem(value: unknown): value is YieldItem {
	return isRecord(value) && (value.status === "success" || value.status === "aborted");
}

/**
 * Whether a recorded yield ends the run. Once the last reminder has pinned `toolChoice` to `yield`
 * (`forcedFinal`), an incremental section satisfies the pin without terminating the run, so
 * re-prompting would loop forever: take the section as the final report it was asked for.
 */
export function endsRunOnYield(
	item: { type?: unknown; complete?: unknown; status?: unknown } | undefined,
	forcedFinal: boolean,
): boolean {
	const incremental = Array.isArray(item?.type) && item.type.length > 0;
	return !incremental || forcedFinal || item?.complete === true || item?.status === "aborted";
}

/**
 * Whether `message` is a background result that makes a `yield` recorded before it stale: the
 * session-injected async-result follow-up of at least one job that holds the run. A delivery of only
 * passive (observe-only) jobs, which never hold the run open, leaves the yield alone.
 */
export function supersedesYield(message: AgentMessage | undefined): boolean {
	if (message?.role !== "custom" || message.customType !== ASYNC_RESULT_MESSAGE_TYPE) return false;
	const jobs = isRecord(message.details) && Array.isArray(message.details.jobs) ? message.details.jobs : [];
	return !(jobs.length > 0 && jobs.every(job => isRecord(job) && job.holdsRun === false));
}

/**
 * Whether the session's last turn was a deliberate stop (Esc, an extension's `ctx.abort()`, a parent's
 * kill). A reminder would restart the run it ended and let a later yield hide the stop. The
 * session's own pauses and a budget stop abort without the user-interrupt flag, so they do not count.
 */
export function endedByDeliberateStop(session: Pick<AgentSession, "getLastAssistantMessage">): boolean {
	const last = session.getLastAssistantMessage();
	return last?.stopReason === "aborted" && isUserInterruptAbort(last);
}

export interface YieldReminderLoop {
	session: AgentSession;
	/** False for a run without a `yield` tool: only a budget stop sends it a (text-only) wrap-up. */
	structured: boolean;
	yielded(): boolean;
	/** The caller's own reason to stop asking, checked before every reminder. */
	stopped(): boolean;
	/** A request budget stop collapses the ladder to one forced wrap-up reminder. */
	budgetStop?: { requested(): boolean; wait(): Promise<void> };
	/**
	 * Sends one reminder and waits for its turn. `final` is the last reminder: `options` pin `toolChoice`
	 * to `yield`, and the ladder arms `session.forcedFinalYield` for `send` and clears it after. A sender
	 * clears it earlier while nothing it sent is running: the executor between dropped attempts, print mode
	 * once the reminder's own turn is over. A throw ends the ladder.
	 */
	send(reminder: string, options: PromptOptions, final: boolean): Promise<void>;
}

/** Remind a model that stopped without yielding, up to {@link MAX_YIELD_RETRIES} times. */
export async function remindUntilYield(loop: YieldReminderLoop): Promise<void> {
	const { session, structured } = loop;
	// The forced final turn must answer through `yield`, or with no tools at all.
	const toolChoice = structured ? buildNamedToolChoice("yield", session.model) : "none";
	let retryCount = 0;
	while (!loop.yielded() && retryCount < MAX_YIELD_RETRIES && !loop.stopped()) {
		// A budget stop collapses the ladder to a single forced final yield: wait for the stop's
		// session abort to settle, then prompt once with the wrap-up reminder + named tool choice.
		const budgetStop = loop.budgetStop?.requested() ?? false;
		if (!structured && !budgetStop) break;
		if (budgetStop) {
			retryCount = MAX_YIELD_RETRIES - 1;
			await loop.budgetStop?.wait();
			if (loop.yielded() || loop.stopped()) break;
		}
		// A terminal model error (rate-limit cap, auth failure) would meet the same wall again.
		if (session.getLastAssistantMessage()?.stopReason === "error") break;
		// A run still open once its loop stopped is a scheduling pause: something can wake it. The
		// caller waits for the run to end before a reminder counts against it.
		if (!budgetStop && session.isRunActive) break;
		retryCount++;
		const final = retryCount >= MAX_YIELD_RETRIES;
		const reminder = prompt.render(submitReminderTemplate, {
			retryCount,
			maxRetries: MAX_YIELD_RETRIES,
			budgetStop,
			structured,
			workPool: session.getWorkPoolYieldItems().length > 0,
		});
		if (final) session.forcedFinalYield = true;
		try {
			await loop.send(
				reminder,
				{ attribution: "agent", synthetic: true, ...(final && toolChoice ? { toolChoice } : {}) },
				final,
			);
		} finally {
			if (final) session.forcedFinalYield = false;
		}
	}
}
