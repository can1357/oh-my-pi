import { toError } from "@oh-my-pi/pi-utils";
import { AbortError, untilAborted } from "@oh-my-pi/pi-utils/abortable";
import type {
	ExtensionApprovalAnswer,
	ExtensionApprovalPrompt,
	ExtensionUIContext,
	ToolApprovalRequestedEvent,
	ToolApprovalResolvedEvent,
} from "../extensibility/extensions/types";
import {
	type ApprovalRecordSink,
	recordToolApprovalRequested,
	recordToolApprovalResolved,
} from "../session/tool-approval-records";
import { acceptedApprovalAnswer, presentApproval } from "./prompt";

/** Who settled an approval: `extension` through `ctx.resolveToolApproval`; `local` for the host's dialog, an abort or a refusal. */
export type ApprovalAnswerer = "local" | "extension";

/** The UI an approval opens on; `notify` (when present) tells the user an extension answered for them. */
export type ApprovalUI = Pick<ExtensionUIContext, "select" | "approve"> & Partial<Pick<ExtensionUIContext, "notify">>;

/** What a request reports about its call; the broker adds the `prompt`, `answerable` and the live `signal`. */
export type ApprovalRequestSubject = Omit<ToolApprovalRequestedEvent, "type" | "prompt" | "answerable" | "signal"> & {
	/** Eval or kernel-defined tool invocation that dispatched the call, for the journal; absent for direct calls. */
	parentToolCallId?: string;
};

export interface ApprovalRequestOptions {
	subject: ApprovalRequestSubject;
	/** Whether extensions may answer it; otherwise it is neither listed nor answerable. */
	answerable: boolean;
	/** The call's abort signal: aborting rejects the request, closes the dialog and turns later answers away. */
	signal?: AbortSignal;
	/** Redacts a resolution reason (an error message can quote a named secret) before it is reported. */
	sanitizeText?: (text: string) => string;
	/** Runs right before the host's dialog opens; not when an extension answered first. */
	onDialog?: () => void;
	/** Optional timeout in ms for the host dialog. */
	timeout?: number;
}

export interface ApprovalOutcome {
	answer: ExtensionApprovalAnswer;
	by: ApprovalAnswerer;
}

/** Where a broker reports its approvals: the runner's event handlers and the session journal. */
export interface ApprovalBrokerReporting {
	hasHandlers(type: "tool_approval_requested" | "tool_approval_resolved"): boolean;
	emit(event: ToolApprovalRequestedEvent | ToolApprovalResolvedEvent): Promise<unknown>;
	/** The session journal the records go to; read per request, as the runner's session can change. */
	records(): ApprovalRecordSink;
}

interface OpenApproval {
	subject: ApprovalRequestSubject;
	prompt: ExtensionApprovalPrompt;
	signal?: AbortSignal;
	/** Settles the request with an extension's answer. */
	settle(outcome: ApprovalOutcome): void;
}

/**
 * The approvals open in one session (one per extension runner), answered by the host's dialog or by an
 * extension. Every request, whoever asks, is reported the same way: `tool_approval_requested` and
 * `tool_approval_resolved` to handlers, and both records to the session journal. Each settles once, in one
 * place: the first answer wins, closes the dialog when it is not the dialog's, and turns every later answer away.
 */
export class ApprovalBroker {
	readonly #open = new Map<string, OpenApproval>();

	constructor(private readonly reporting: ApprovalBrokerReporting) {}

	async request(
		ui: ApprovalUI | undefined,
		buildPrompt: () => Promise<ExtensionApprovalPrompt>,
		options: ApprovalRequestOptions,
	): Promise<ApprovalOutcome> {
		const { subject, signal } = options;
		const { reporting } = this;
		const requestedHandlers = reporting.hasHandlers("tool_approval_requested");
		const resolvedHandlers = reporting.hasHandlers("tool_approval_resolved");
		if (signal?.aborted) throw new AbortError(signal);
		await recordToolApprovalRequested(reporting.records(), {
			toolCallId: subject.toolCallId,
			...(subject.parentToolCallId !== undefined && { parentToolCallId: subject.parentToolCallId }),
			toolName: subject.toolName,
			approvalMode: subject.approvalMode,
			...(subject.reason ? { reason: subject.reason } : {}),
		});
		let announced = false;
		const reportResolved = async (approved: boolean, by: ApprovalAnswerer, rawReason?: string): Promise<void> => {
			const reason = rawReason === undefined ? undefined : (options.sanitizeText?.(rawReason) ?? rawReason);
			await recordToolApprovalResolved(reporting.records(), {
				toolCallId: subject.toolCallId,
				toolName: subject.toolName,
				approved,
				...(reason ? { reason } : {}),
				by,
			});
			// Handlers hear the resolution only of a request that was announced to them.
			if (!resolvedHandlers || !announced) return;
			await untilAborted(
				signal,
				reporting.emit({
					type: "tool_approval_resolved",
					sessionId: subject.sessionId,
					approvalId: subject.approvalId,
					toolCallId: subject.toolCallId,
					toolName: subject.toolName,
					approved,
					...(reason ? { reason } : {}),
					by,
				}),
			).catch(error => {
				if (!signal?.aborted) throw error;
			});
		};
		let outcome: ApprovalOutcome;
		try {
			const prompt =
				ui || requestedHandlers || resolvedHandlers ? await untilAborted(signal, buildPrompt) : undefined;
			if (prompt) {
				if (signal?.aborted) throw new AbortError(signal);
				announced = true;
				outcome = await this.#settle(ui, prompt, options, requestedHandlers);
			} else {
				outcome = { answer: { kind: "deny" }, by: "local" };
			}
		} catch (error) {
			await reportResolved(false, "local", error instanceof Error ? error.message : "approval aborted");
			throw error;
		}
		const approved = outcome.answer.kind === "once" || outcome.answer.kind === "option";
		const deniedBy = !ui
			? "no interactive UI available"
			: outcome.answer.kind === "timeout"
				? "approval timed out"
				: `denied by ${outcome.by === "extension" ? "extension" : "user"}`;
		await reportResolved(approved, outcome.by, approved ? undefined : deniedBy);
		if (signal?.aborted) throw new AbortError(signal);
		return outcome;
	}

	async #settle(
		ui: ApprovalUI | undefined,
		prompt: ExtensionApprovalPrompt,
		options: ApprovalRequestOptions,
		requestedHandlers: boolean,
	): Promise<ApprovalOutcome> {
		const { subject, signal } = options;
		const answerable = options.answerable && ui !== undefined;
		const { promise, resolve, reject } = Promise.withResolvers<ApprovalOutcome>();
		const dialog = new AbortController();
		let settled = false;
		const finish = (outcome: ApprovalOutcome | Error): void => {
			if (settled) return;
			settled = true;
			this.#open.delete(subject.approvalId);
			signal?.removeEventListener("abort", onAbort);
			dialog.abort();
			if (outcome instanceof Error) reject(outcome);
			else resolve(outcome);
		};
		const onAbort = () => finish(new AbortError(signal!));
		signal?.addEventListener("abort", onAbort, { once: true });
		if (answerable) {
			this.#open.set(subject.approvalId, {
				subject: { ...subject },
				prompt,
				signal,
				settle: outcome => {
					finish(outcome);
					ui.notify?.(`Approval for ${subject.toolName} answered by extension`, "info");
				},
			});
		}
		void (async () => {
			if (requestedHandlers) await this.reporting.emit(openEvent(subject, prompt, answerable, signal));
			if (settled) return;
			if (!ui) return finish({ answer: { kind: "deny" }, by: "local" });
			options.onDialog?.();
			finish({ answer: await presentApproval(ui, prompt, dialog.signal, options.timeout), by: "local" });
		})().catch(error => finish(toError(error)));
		const outcome = await promise;
		if (signal?.aborted) throw new AbortError(signal);
		return outcome;
	}

	/** Answer an open approval as its dialog would ({@link acceptedApprovalAnswer}); false when it is not open or the prompt does not offer `answer`. */
	resolve(approvalId: string, answer: unknown): boolean {
		const open = this.#open.get(approvalId);
		if (!open) return false;
		const accepted = acceptedApprovalAnswer(open.prompt, answer);
		if (accepted === undefined) return false;
		open.settle({ answer: accepted, by: "extension" });
		return true;
	}

	/** The approvals extensions may still answer, oldest first, each with its live `signal`. */
	list(): ToolApprovalRequestedEvent[] {
		return Array.from(this.#open.values(), open => openEvent(open.subject, open.prompt, true, open.signal));
	}
}

function openEvent(
	{ parentToolCallId: _parent, ...subject }: ApprovalRequestSubject,
	prompt: ExtensionApprovalPrompt,
	answerable: boolean,
	signal: AbortSignal | undefined,
): ToolApprovalRequestedEvent {
	return {
		type: "tool_approval_requested",
		...subject,
		prompt: structuredClone(prompt),
		answerable,
		...(signal ? { signal } : {}),
	};
}
