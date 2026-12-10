/**
 * What a subagent run and a headless `--output-schema` run share about the `yield` tool: which calls
 * end the run, which background results supersede a recorded yield, and the reminder loop that asks a
 * model for the yield it skipped. The callers keep what differs: the subagent run monitor, budget stop
 * and abort signal; print mode's `--max-time` deadline, background wait and exit mapping.
 *
 * Deliberately not re-exported by any barrel: it is not part of the SDK.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import submitReminderTemplate from "../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import { type AgentSession, PromptDroppedError, type PromptOptions } from "../session/agent-session";
import { asyncResultHoldsRun, isAsyncResultInjection } from "../session/async-job-delivery";
import { CostCapError, type CostCapRefusal } from "../session/cost-gate";
import { buildNamedToolChoice } from "../utils/tool-choice";
import type { YieldItem } from "./task-details";

/** Reminders sent to a model that stopped without yielding; the last one forces the `yield` tool. */
export const MAX_YIELD_REMINDERS = 3;
const MAX_PROMPT_DISPATCH_ATTEMPTS = 4;
const PROMPT_DISPATCH_IDLE_TIMEOUT_MS = 5_000;

/** Whether `value` is the item the `yield` handler extracts from a successful or aborted call. */
export function isYieldItem(value: unknown): value is YieldItem {
	return isRecord(value) && (value.status === "success" || value.status === "aborted");
}

type YieldCall = { type?: unknown; complete?: unknown; status?: unknown };

/** An incremental call submits a section (`type` is a non-empty list); it does not end the run by itself. */
export function isIncrementalYield(item: YieldCall | undefined): boolean {
	return Array.isArray(item?.type) && item.type.length > 0;
}

/**
 * Whether a recorded yield ends the run: a terminal call, a completing or aborting one, or any call
 * once the reminder ladder pinned `toolChoice` to `yield` (`forcedFinal`), where an incremental section
 * would otherwise satisfy the pin forever.
 */
export function endsRunOnYield(item: YieldCall | undefined, forcedFinal: boolean): boolean {
	return !isIncrementalYield(item) || forcedFinal || item?.complete === true || item?.status === "aborted";
}

/**
 * Whether `message` is an async result that supersedes a yield recorded before it: its payload predates
 * the outcome the model is now shown, so a fresh yield is demanded. A delivery made only of passive jobs
 * (`cmd &`) is just noted.
 */
export function supersedesYield(message: AgentMessage | undefined): boolean {
	return message !== undefined && isAsyncResultInjection(message) && asyncResultHoldsRun(message);
}

/** A prompt kept being dropped before reaching the provider, or the session never became idle again. */
export class PromptDispatchError extends Error {}

/** What {@link dispatchPrompt} needs from its caller's notion of "stop". */
export interface PromptDispatchEnv {
	session: AgentSession;
	/** Ends waits and backoff sleeps. */
	signal: AbortSignal;
	/** Set when a dropped prompt is the cost gate refusing the next request. */
	costCapRefusal(): CostCapRefusal | undefined;
	/** Throws the caller's abort error once its stop condition holds. */
	checkAbort(): void;
	/** Races a promise against the caller's stop condition. */
	awaitAbortable<T>(promise: Promise<T>): Promise<T>;
}

/**
 * Send a headless prompt, retrying pre-provider drops (`PromptDroppedError`).
 * Local slash commands are disabled so the text always reaches the model. `forceFinalYield` arms the
 * session's forced-final latch only while an attempt dispatches, so another turn's incremental `yield`
 * during drop recovery stays incremental.
 */
export async function dispatchPrompt(
	env: PromptDispatchEnv,
	text: string,
	promptOptions: PromptOptions,
	label: string,
	{ forceFinalYield = false }: { forceFinalYield?: boolean } = {},
): Promise<void> {
	const { session, signal } = env;
	for (let attempt = 1; attempt <= MAX_PROMPT_DISPATCH_ATTEMPTS; attempt++) {
		if (forceFinalYield) session.forcedFinalYield = true;
		try {
			await env.awaitAbortable(session.prompt(text, { ...promptOptions, runCommands: false, throwOnDrop: true }));
			return;
		} catch (err) {
			if (!(err instanceof PromptDroppedError)) throw err;
		}
		const refusal = env.costCapRefusal();
		if (refusal) throw new CostCapError(refusal);
		if (forceFinalYield) session.forcedFinalYield = false;
		if (attempt === MAX_PROMPT_DISPATCH_ATTEMPTS) {
			throw new PromptDispatchError(`${label} dropped before provider dispatch after ${attempt} attempts`);
		}
		const deadline = AbortSignal.timeout(PROMPT_DISPATCH_IDLE_TIMEOUT_MS);
		try {
			await untilAborted(AbortSignal.any([signal, deadline]), () => session.waitForIdle());
		} catch (err) {
			env.checkAbort();
			if (deadline.aborted) {
				throw new PromptDispatchError(`${label} dropped before provider dispatch; session did not become idle`);
			}
			throw err;
		}
		await untilAborted(signal, () => Bun.sleep(250 * 2 ** (attempt - 1)));
	}
}

/** A run's reminder ladder: who is asked, how a reminder is sent, and when to stop asking. */
export interface YieldReminderLoop {
	session: AgentSession;
	/** False for a subagent without a result schema: the final reminder then asks for plain text. */
	structured: boolean;
	/** The run holds the yield it needs. */
	yielded(): boolean;
	/** The caller's own stop condition (abort, deadline, cost cap, teardown), checked before every reminder. */
	stopped(): boolean;
	/** A request budget stop collapses the ladder to one forced wrap-up reminder. Subagent runs only. */
	budgetStop?: { requested(): boolean; wait(): Promise<void> };
	/** Dispatch one reminder and wait for its turn to end. `final` pins `yield` for that turn. */
	send(reminder: string, promptOptions: PromptOptions, final: boolean): Promise<void>;
	/** A reminder failed; throw to end the run. Returning continues with the next reminder. */
	onError(error: unknown): void;
	/** Runs after each reminder turn, before the next one is considered. */
	afterReminder?(): Promise<void>;
}

/**
 * Ask a model that stopped without yielding for its result, up to {@link MAX_YIELD_REMINDERS} times;
 * the last reminder pins `toolChoice` to `yield` and forces the final yield. Ends early on a yield, the
 * caller's stop, a terminal provider error, or a run still open: a run paused for something that can
 * wake it is not idle, so a reminder would not count yet.
 */
export async function remindUntilYield(loop: YieldReminderLoop): Promise<void> {
	const { session } = loop;
	const toolChoice = loop.structured ? buildNamedToolChoice("yield", session.model) : "none";
	let retryCount = 0;
	while (!loop.yielded() && retryCount < MAX_YIELD_REMINDERS && !loop.stopped()) {
		const budgetStop = loop.budgetStop?.requested() ?? false;
		if (!loop.structured && !budgetStop) break;
		if (budgetStop) {
			retryCount = MAX_YIELD_REMINDERS - 1;
			await loop.budgetStop?.wait();
			if (loop.yielded() || loop.stopped()) break;
		}
		// A terminal error (rate-limit cap, auth failure) would meet the same wall again.
		if (session.getLastAssistantMessage()?.stopReason === "error") break;
		if (!budgetStop && session.isRunActive) break;
		let final = false;
		try {
			retryCount++;
			// Last chance: the next accepted yield ends the run, incremental or not, so the pinned model
			// cannot answer the pin forever. Armed for this prompt's turn only.
			final = retryCount >= MAX_YIELD_REMINDERS;
			const reminder = prompt.render(submitReminderTemplate, {
				retryCount,
				maxRetries: MAX_YIELD_REMINDERS,
				budgetStop,
				structured: loop.structured,
				final,
			});
			await loop.send(
				reminder,
				{ attribution: "agent", synthetic: true, ...(final && toolChoice ? { toolChoice } : {}) },
				final,
			);
		} catch (err) {
			loop.onError(err);
		} finally {
			if (final) session.forcedFinalYield = false;
		}
		await loop.afterReminder?.();
	}
}
