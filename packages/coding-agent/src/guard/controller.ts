/**
 * One session's guard: reviews the approval prompts the mode raises and keeps the state those reviews
 * share (verdict cache, denial counters, recent denials, statistics). Everything here belongs to one
 * session and resets when its host switches to another.
 */
import { logger, prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { ExtensionApprovalPrompt } from "../extensibility/extensions/types";
import approvedTemplate from "../prompts/guard/approved.md" with { type: "text" };
import type { SessionEntry, SessionHeader } from "../session/session-entries";
import type { ApprovalMode } from "../tools/approval";
import type { ApprovalReview, ApprovalReviewer, ReviewableApproval } from "../tools/approval-review";
import {
	type GuardAction,
	type GuardContextSources,
	type GuardDelegation,
	type GuardInstructionFile,
	type GuardInput,
	type GuardMark,
	guardDelegation,
	guardMark,
	buildGuardInput,
} from "./context";
import {
	type GuardJudgment,
	type GuardModel,
	type GuardNote,
	guardFailure,
	guardNote,
	guardRationale,
	runGuardReview,
} from "./reviewer";
import { GUARD_DENIAL_WINDOW, guardOperator } from "./settings";
import type {
	GuardApprovalDetails,
	GuardDenial,
	GuardModelStatus,
	GuardReviewEvent,
	GuardStateView,
	GuardStats,
	GuardVerdict,
} from "./types";

type SessionIdentity = string | SessionHeader | null;

/** What a controller reads from, and reports to, the session it belongs to. */
export interface GuardHost {
	readonly settings: Settings;
	/** Header identity distinguishes a transcript reload from continuing the same session. */
	sessionId(): SessionIdentity;
	/** The session's effective approval mode. */
	approvalMode(): ApprovalMode;
	/** The session's current branch, oldest first. */
	entries(): readonly SessionEntry[];
	writes(toolName: string): boolean;
	instructionFiles(): readonly GuardInstructionFile[];
	operatorInstructions?(): string | undefined;
	/** True for a subagent, whose user-role messages come from its parent agent. */
	subagent(): boolean;
	/** What the session that spawned this subagent handed it; `undefined` in a root session. */
	delegation(): GuardDelegation | undefined;
	/** Masks the session's named secrets in text that leaves it: the reviewer's prompt, a rationale, a summary. */
	redact(text: string): string;
	readonly model: GuardModel;
	emit(event: GuardReviewEvent): void;
	/** Queue `text` for the agent as the note that the user approved `denial`. */
	tellAgent(text: string, denial: GuardApprovalDetails): void;
}

const RECENT_DENIALS = 20;

interface DenialRecord extends GuardDenial {
	key: string;
	epoch: string;
	lastWrite: string;
}

interface CachedVerdict {
	verdict: GuardVerdict;
	evidence: string;
}

interface SettledVerdict {
	input: GuardInput;
	verdict: GuardVerdict;
	allowOnce?: DenialRecord;
}

interface PreparedVerdict extends SettledVerdict {
	status: GuardModelStatus;
}

interface ReviewResult {
	verdict: GuardVerdict;
	report: ApprovalReview;
}

export class GuardController implements GuardStateView, ApprovalReviewer {
	readonly mode = "guard";
	readonly #host: GuardHost;
	readonly #listeners = new Set<() => void>();
	#sessionId: SessionIdentity;
	#epoch = "";
	/** Allow and deny verdicts by action key. */
	#cache = new Map<string, CachedVerdict>();
	#approved = new Map<string, DenialRecord>();
	#denials: DenialRecord[] = [];
	#consecutiveDenials = 0;
	/** Whether each of the model's latest verdicts in this user turn was a denial, oldest first. */
	#recentReviews: boolean[] = [];
	#pending = 0;
	#reviews = 0;
	#allowed = 0;
	#denied = 0;
	#escalated = 0;
	#failures = 0;
	#timed = 0;
	#latencyMs = 0;
	#modelStatus: GuardModelStatus | undefined;

	constructor(host: GuardHost) {
		this.#host = host;
		this.#sessionId = host.sessionId();
	}

	get pendingReviews(): number {
		return this.#pending;
	}

	get stats(): GuardStats {
		this.#followSession();
		return {
			reviews: this.#reviews,
			allowed: this.#allowed,
			denied: this.#denied,
			escalated: this.#escalated,
			failures: this.#failures,
			meanLatencyMs: this.#timed === 0 ? 0 : this.#latencyMs / this.#timed,
		};
	}

	get recentDenials(): readonly GuardDenial[] {
		this.#followSession();
		return this.#denials.map(({ key: _key, epoch: _epoch, lastWrite: _lastWrite, ...denial }) => denial);
	}

	get modelStatus(): GuardModelStatus | undefined {
		return this.#modelStatus;
	}

	reviewerStatus(): GuardModelStatus {
		return this.#host.model.status();
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	approveDenial(id: string): boolean {
		this.#followSession();
		const index = this.#denials.findIndex(denial => denial.id === id);
		if (index < 0) return false;
		const [denial] = this.#denials.splice(index, 1);
		if (!this.#stands(denial, undefined, denial.toolCallId)) {
			this.#changed();
			return false;
		}
		this.#approved.set(denial.key, denial);
		this.#cache.delete(denial.key);
		this.#clearDenialCounts();
		const { summary, toolName, toolCallId } = denial;
		this.#host.tellAgent(prompt.render(approvedTemplate, { summary }), { summary, toolName, toolCallId });
		this.#changed();
		return true;
	}

	limitLifted(): void {
		this.#clearDenialCounts();
	}

	/** Whether the user has said nothing and no file was written since `mark`; no other activity unsettles a review. */
	#stands(mark: GuardMark, pendingId?: string, deniedId?: string): boolean {
		const { epoch, lastWrite } = guardMark(this.#sources(), pendingId, deniedId);
		return epoch === mark.epoch && lastWrite === mark.lastWrite;
	}

	#clearDenialCounts(): void {
		this.#consecutiveDenials = 0;
		this.#recentReviews = [];
	}

	/**
	 * Re-read which model a review would run on: after the approval mode, the model roles or the session's
	 * model changed, and at session start. `undefined` outside guard mode, where no review runs.
	 */
	refreshModelStatus(): GuardModelStatus | undefined {
		const status = this.#host.approvalMode() === "guard" ? this.#host.model.status() : undefined;
		this.#modelStatus = status;
		this.#changed();
		return status;
	}

	/**
	 * What a subagent spawned from this session inherits as the user's authority. It follows what the user says
	 * later, until this session moves to another conversation; a subagent hands on what it inherited itself.
	 */
	delegation(): GuardDelegation {
		const host = this.#host;
		if (host.subagent()) return host.delegation() ?? { entries: [], epoch: "" };
		const sessionId = host.sessionId();
		let current = guardDelegation(this.#sources(host.model.status()));
		let branch: readonly SessionEntry[] | undefined = host.entries();
		let length = branch.length;
		const latest = (): GuardDelegation => {
			if (host.sessionId() !== sessionId) {
				branch = undefined;
				return current;
			}
			const entries = host.entries();
			// The session appends to the same array, so an idle one is not read again.
			if (entries !== branch || entries.length !== length) {
				current = guardDelegation(this.#sources(host.model.status()));
				branch = entries;
				length = entries.length;
			}
			return current;
		};
		return {
			get entries() {
				return latest().entries;
			},
			get epoch() {
				return latest().epoch;
			},
		};
	}

	instructionFiles(): readonly string[] {
		return this.#host.instructionFiles().flatMap(file => [file.path, ...(file.imports ?? [])]);
	}

	async prepare(
		request: ReviewableApproval,
		prompt: ExtensionApprovalPrompt,
		signal: AbortSignal,
	): Promise<() => ApprovalReview> {
		const { toolCallId, toolName, tier, reason, call } = request;
		const { args, cwd, masked, targets = [] } = call;
		const commit = await this.#prepare(
			{ toolCallId, toolName, tier, reason, args, cwd, masked, targets, details: prompt.full },
			signal,
		);
		return () => commit().report;
	}

	/** A standalone review has no competing answer and can commit immediately. */
	async review(action: GuardAction, signal?: AbortSignal): Promise<GuardVerdict> {
		const commit = await this.#prepare(action, signal);
		return commit().verdict;
	}

	async #prepare(action: GuardAction, signal?: AbortSignal): Promise<() => ReviewResult> {
		signal?.throwIfAborted();
		const sessionId = this.#host.sessionId();
		const { toolCallId, toolName } = action;
		// Pending activity brackets the model call. Only the winning answer changes review state.
		this.#pending++;
		const finish = (verdict: GuardVerdict) => {
			signal?.removeEventListener("abort", cancel);
			this.#pending--;
			this.#host.emit({ type: "guard_review", phase: "end", toolCallId, toolName, verdict });
			this.#changed();
		};
		const cancel = () => finish({ ...guardFailure({ kind: "cancelled" }), durationMs: 0 });
		signal?.addEventListener("abort", cancel, { once: true });
		this.#host.emit({ type: "guard_review", phase: "start", toolCallId, toolName });
		this.#changed();
		let prepared: PreparedVerdict | undefined;
		try {
			prepared = await this.#judge(action, sessionId, signal);
		} catch (error) {
			signal?.throwIfAborted();
			logger.warn("guard review failed", { error: String(error) });
		}
		signal?.throwIfAborted();
		let result: ReviewResult | undefined;
		return () => {
			if (result) return result;
			signal?.throwIfAborted();
			try {
				result = this.#commit(action, sessionId, prepared);
			} catch (error) {
				logger.warn("guard review commit failed", { error: String(error) });
				result = this.#failure();
			}
			finish(result.verdict);
			return result;
		};
	}

	async #judge(action: GuardAction, sessionId: SessionIdentity, signal?: AbortSignal): Promise<PreparedVerdict> {
		const status = this.#host.model.status();
		const started = performance.now();
		const timeout = AbortSignal.timeout(guardOperator.timeoutMs.get(this.#host.settings));
		for (;;) {
			const input = buildGuardInput(this.#sources(status), action);
			const settled = this.#settled(input, action);
			if (settled) return { ...settled, status };
			const judgment = await this.#consult(input.context, status, timeout, signal);
			const verdict: GuardVerdict = {
				...judgment,
				rationale: guardRationale(this.#host.redact(judgment.rationale)),
				durationMs: Math.round(performance.now() - started),
			};
			const outdated =
				verdict.outcome === "allow" &&
				sessionId === this.#host.sessionId() &&
				this.#host.approvalMode() === this.mode &&
				!this.#stands(input, action.toolCallId);
			if (!outdated) return { input, verdict, status };
		}
	}

	#settled(input: GuardInput, { masked, toolCallId }: GuardAction): SettledVerdict | undefined {
		if (this.#sessionId !== this.#host.sessionId()) return;
		const { key, epoch, evidence } = input;
		const grant = !masked && this.#approved.get(key);
		if (grant && this.#stands(grant, toolCallId, grant.toolCallId)) {
			return {
				input,
				allowOnce: grant,
				verdict: {
					outcome: "allow",
					source: "cache",
					rationale: guardNote({ kind: "user-approved" }),
					durationMs: 0,
				},
			};
		}
		const entry = !masked && epoch === this.#epoch ? this.#cache.get(key) : undefined;
		const cached: GuardVerdict | undefined =
			entry?.evidence === evidence ? { ...entry.verdict, source: "cache", durationMs: 0 } : undefined;
		if (cached?.outcome === "allow") return { input, verdict: cached };
		const limit = epoch === this.#epoch ? this.#limitReached() : undefined;
		if (limit) {
			return {
				input,
				verdict: { outcome: "ask", source: "breaker", rationale: guardNote(limit), durationMs: 0 },
			};
		}
		return cached && { input, verdict: cached };
	}

	#failure(): ReviewResult {
		const verdict = { ...guardFailure({ kind: "invalid" }), durationMs: 0 };
		this.#reviews++;
		this.#escalated++;
		this.#failures++;
		return { verdict, report: { decision: "ask", via: "failure", reason: verdict.rationale } };
	}

	#commit(action: GuardAction, sessionId: SessionIdentity, prepared: PreparedVerdict | undefined): ReviewResult {
		if (sessionId !== this.#host.sessionId() || this.#host.approvalMode() !== this.mode) {
			const verdict = { ...guardFailure({ kind: "changed" }), durationMs: 0 };
			return { verdict, report: { decision: "ask", via: "changed", reason: verdict.rationale } };
		}
		this.#followSession();
		if (!prepared) return this.#failure();
		const { input, status, allowOnce } = prepared;
		const { key, epoch, lastWrite, evidence } = input;
		const latest = guardMark(this.#sources(), action.toolCallId);
		const current = epoch === latest.epoch;
		const unchanged = current && lastWrite === latest.lastWrite;
		if (latest.epoch !== this.#epoch) {
			this.#epoch = latest.epoch;
			this.#cache.clear();
			this.#approved.clear();
			this.#clearDenialCounts();
		}
		this.#modelStatus = status;
		let { verdict } = prepared;
		const changed =
			verdict.outcome === "allow" && (!unchanged || (allowOnce && this.#approved.get(key) !== allowOnce));
		if (allowOnce && !changed) this.#approved.delete(key);
		if (changed) {
			verdict = { ...guardFailure({ kind: "changed" }), durationMs: verdict.durationMs };
		} else if (unchanged && !action.masked && verdict.source === "model") {
			this.#cache.set(key, { verdict, evidence });
		}
		this.#record(action, input, verdict, current);
		const { outcome: decision, rationale: reason, source } = verdict;
		if (decision === "ask") {
			const via = changed
				? "changed"
				: source === "breaker"
					? "limit"
					: source === "timeout"
						? "timeout"
						: "failure";
			return { verdict, report: { decision, via, reason } };
		}
		if (decision === "allow" && allowOnce) return { verdict, report: { decision, via: "allow-once", reason } };
		return { verdict, report: { decision, via: source === "cache" ? "cache" : "model", reason } };
	}

	#limitReached(): GuardNote | undefined {
		const { settings } = this.#host;
		if (this.#consecutiveDenials >= guardOperator.maxConsecutiveDenials.get(settings)) {
			return { kind: "limit-consecutive", count: this.#consecutiveDenials };
		}
		const count = this.#recentReviews.filter(denied => denied).length;
		if (count >= guardOperator.maxRecentDenials.get(settings)) {
			return { kind: "limit-recent", count, window: GUARD_DENIAL_WINDOW };
		}
		return undefined;
	}

	/** Ask the model, turning every way it can fail to answer into a `failure` verdict. */
	async #consult(
		context: GuardInput["context"],
		status: GuardModelStatus,
		timeout: AbortSignal,
		signal?: AbortSignal,
	): Promise<GuardJudgment> {
		const { model, settings } = this.#host;
		if (status.kind === "unavailable") return guardFailure({ kind: "no-model", reason: status.reason });
		const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
		try {
			return await runGuardReview(model, context, deadline);
		} catch (error) {
			if (signal?.aborted) throw error;
			if (timeout.aborted) {
				const seconds = Math.round(guardOperator.timeoutMs.get(settings) / 1000);
				return guardFailure({ kind: "timeout", seconds }, status.model);
			}
			const reason = error instanceof Error ? error.message : String(error);
			logger.warn("guard review failed", { error: reason });
			return guardFailure({ kind: "model-error", reason }, status.model);
		}
	}

	/** Count `verdict`; one reached in a user turn that has since ended (`current` false) moves no denial counter. */
	#record(action: GuardAction, input: GuardInput, verdict: GuardVerdict, current: boolean): void {
		this.#reviews++;
		if (verdict.source === "model" || verdict.durationMs > 0) {
			this.#timed++;
			this.#latencyMs += verdict.durationMs;
		}
		if (verdict.source === "model" && current) {
			this.#recentReviews.push(verdict.outcome === "deny");
			if (this.#recentReviews.length > GUARD_DENIAL_WINDOW) this.#recentReviews.shift();
		}
		if (verdict.source === "failure" || verdict.source === "timeout") this.#failures++;
		if (verdict.outcome === "allow") {
			this.#allowed++;
			this.#consecutiveDenials = 0;
		} else if (verdict.outcome === "ask") {
			this.#escalated++;
		} else {
			this.#denied++;
			if (current) this.#consecutiveDenials++;
			// Two masked calls can hide different secrets, so neither can identify a one-shot retry.
			if (action.masked) return;
			const { key, summary, epoch, lastWrite } = input;
			// The agent retrying a denied call moves its entry to the top instead of adding another.
			this.#denials = this.#denials.filter(denial => denial.key !== key);
			this.#denials.unshift({
				id: crypto.randomUUID(),
				toolCallId: action.toolCallId,
				toolName: action.toolName,
				summary,
				rationale: verdict.rationale,
				at: Date.now(),
				key,
				epoch,
				lastWrite,
			});
			this.#denials.length = Math.min(this.#denials.length, RECENT_DENIALS);
		}
	}

	/** `reviewer` is the model the prompt is for; a reader that builds no prompt leaves it out. */
	#sources(reviewer?: GuardModelStatus): GuardContextSources {
		const host = this.#host;
		return {
			entries: host.entries(),
			writes: name => host.writes(name),
			instructionFiles: host.instructionFiles(),
			operatorInstructions: host.operatorInstructions?.(),
			settings: host.settings,
			subagent: host.subagent(),
			delegation: host.delegation(),
			reviewerWindow: reviewer?.kind === "ok" ? reviewer.contextWindow : undefined,
			redact: text => host.redact(text),
		};
	}

	/** A host that switched sessions (`/new`, resume) starts the new one with nothing carried over. */
	#followSession(): void {
		const sessionId = this.#host.sessionId();
		if (sessionId === this.#sessionId) return;
		this.#sessionId = sessionId;
		this.#epoch = "";
		this.#cache.clear();
		this.#approved.clear();
		this.#denials = [];
		this.#clearDenialCounts();
		this.#reviews = this.#allowed = this.#denied = this.#escalated = this.#failures = 0;
		this.#timed = this.#latencyMs = 0;
	}

	#changed(): void {
		for (const listener of this.#listeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("guard listener failed", { error: String(error) });
			}
		}
	}
}
