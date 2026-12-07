import {
	type Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentTurnEndContext,
	createToolScopedAbortReason,
} from "@oh-my-pi/pi-agent-core";
import type { RepeatedToolCallDetection } from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import streamingEditRecoveryTemplate from "../prompts/system/streaming-edit-recovery.md" with { type: "text" };
import type { CustomMessage } from "./messages";
import type { SessionManager } from "./session-manager";
import { SettingsToolCallLoopGuard } from "./settings-tool-call-loop-guard";
import {
	renderToolCallLoopRedirect,
	TOOL_CALL_LOOP_REDIRECT_TYPE,
	toolCallLoopRedirectDetails,
} from "./tool-call-loop-redirect";

import { cfgEditStreamingAbort } from "../edit/settings";
import { cfgModelToolCallLoopGuardStopAfter } from "./settings";

/** Abort reason (and aborted-message `errorMessage`) for a failed streamed edit preview. */
const STREAMING_EDIT_ABORT_REASON = "Streaming edit preview failed";
const STREAMING_EDIT_RECOVERY_TYPE = "streaming-edit-recovery";
/**
 * Recovery continuations allowed per user prompt. Each failed preview spends
 * one; when the budget is spent the guard stops and warns instead of looping
 * on a patch the model keeps re-emitting.
 */
const STREAMING_EDIT_RECOVERY_LIMIT = 2;
/** Notice `source` label for streaming-edit guard messages. */
const STREAMING_EDIT_NOTICE_SOURCE = "streaming-edit";
// Prefix of the native no-op diagnostic emitted by the Rust edit engine when a
// preview produces byte-identical content. Kept in sync with
// crates/edit/src/modes/replace.rs and crates/edit/src/hashline/preview.rs
// ("No changes would be made to <path>..."). Prefix match (not equality)
// because the Rust messages append the path and mode-specific suffixes.
const NO_CHANGES_PREVIEW_PREFIX = "No changes would be made";

/** Capabilities borrowed by the session's streaming and loop guards. */
export interface StreamGuardsHost {
	agent: Agent;
	settings: Settings;
	sessionManager: SessionManager;
	isDisposed(): boolean;
	promptGeneration(): number;
	/** Monotonic per-prompt counter; changes on each user/agent prompt start. */
	promptSequence(): number;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	schedulePostPromptTask(task: (signal: AbortSignal) => Promise<void>): void;
}

/** Guards streamed edit calls against invalid final previews. */
export class StreamingEditGuard {
	readonly #host: StreamGuardsHost;
	#abortTriggered = false;
	/** Prompt sequence the recovery budget below belongs to. */
	#recoverySequence = -1;
	/** Recovery continuations already spent for {@link #recoverySequence}. */
	#recoveryCount = 0;

	constructor(host: StreamGuardsHost) {
		this.#host = host;
	}

	/** Whether the current turn was aborted by streaming edit validation. */
	get abortTriggered(): boolean {
		return this.#abortTriggered;
	}

	/** Clears all turn-scoped streaming edit state. */
	reset(): void {
		this.#abortTriggered = false;
	}

	/** Aborts an edit when the native engine's final preview reports an error. */
	maybeAbort(event: AgentEvent): void {
		if (
			!cfgEditStreamingAbort.get(this.#host.settings) ||
			this.#abortTriggered ||
			event.type !== "tool_stream_update" ||
			event.toolName !== "edit"
		) {
			return;
		}
		const update = event.update;
		if (
			update === null ||
			typeof update !== "object" ||
			!("streaming" in update) ||
			update.streaming !== false ||
			!("files" in update) ||
			!Array.isArray(update.files)
		) {
			return;
		}
		const files: unknown[] = update.files;
		const failed = files.find(
			(file): file is { path: string; error: string } =>
				file !== null &&
				typeof file === "object" &&
				"path" in file &&
				typeof file.path === "string" &&
				"error" in file &&
				typeof file.error === "string" &&
				file.error.length > 0 &&
				!file.error.startsWith(NO_CHANGES_PREVIEW_PREFIX),
		);
		if (failed) this.#abortPatch({ toolCallId: event.toolCallId, filePath: failed.path, error: failed.error });
	}

	#abortPatch(opts: { toolCallId: string; filePath: string; error: string }): void {
		const { toolCallId, filePath, error } = opts;
		this.#abortTriggered = true;
		logger.warn("Streaming edit aborted due to patch preview failure", { toolCallId, path: filePath, error });
		const diagnostic = `${STREAMING_EDIT_ABORT_REASON} for ${filePath}: ${error}`;
		this.#host.agent.abort(
			createToolScopedAbortReason(
				STREAMING_EDIT_ABORT_REASON,
				{ [toolCallId]: diagnostic },
				STREAMING_EDIT_ABORT_REASON,
			),
		);
		this.#scheduleRecovery({ diagnostic });
	}

	/**
	 * Re-drives the run after a failed streamed edit preview so the model can
	 * correct the patch instead of losing the turn. One recovery message (with
	 * the preview diagnostic) is appended per failure; the budget is shared per
	 * user prompt and a spent budget stops with a warning instead of looping.
	 */
	#scheduleRecovery(opts: { diagnostic: string }): void {
		const sequence = this.#host.promptSequence();
		if (this.#recoverySequence !== sequence) {
			this.#recoverySequence = sequence;
			this.#recoveryCount = 0;
		}
		this.#recoveryCount++;
		if (this.#recoveryCount > STREAMING_EDIT_RECOVERY_LIMIT) {
			logger.warn("Streaming edit recovery budget exhausted", {
				sequence,
				recoveries: this.#recoveryCount - 1,
			});
			this.#host.emitNotice(
				"warning",
				`Streaming edit preview failed ${this.#recoveryCount} times; stopped auto-recovery for this prompt.`,
				STREAMING_EDIT_NOTICE_SOURCE,
			);
			return;
		}
		const diagnostic = opts.diagnostic;
		const attempt = this.#recoveryCount;
		const generation = this.#host.promptGeneration();
		this.#host.schedulePostPromptTask(async signal => {
			if (signal.aborted || this.#host.isDisposed()) return;
			if (this.#host.promptGeneration() !== generation || this.#host.promptSequence() !== sequence) return;
			await this.#host.agent.waitForIdle();
			if (signal.aborted || this.#host.isDisposed()) return;
			if (this.#host.promptGeneration() !== generation || this.#host.promptSequence() !== sequence) return;
			const content = prompt.render(streamingEditRecoveryTemplate, { diagnostic });
			this.#host.agent.appendMessage({
				role: "custom",
				customType: STREAMING_EDIT_RECOVERY_TYPE,
				content,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
			this.#host.sessionManager.appendCustomMessageEntry(STREAMING_EDIT_RECOVERY_TYPE, content, false);
			this.#host.emitNotice(
				"info",
				`Streaming edit preview failed; retrying with the error context (attempt ${attempt}/${STREAMING_EDIT_RECOVERY_LIMIT}).`,
				STREAMING_EDIT_NOTICE_SOURCE,
			);
			try {
				await this.#host.agent.continue();
			} catch (error) {
				logger.warn("streaming edit recovery continue failed", { error: String(error) });
			}
		});
	}
}

/**
 * The reason a stalled tool-call loop stopped its run: the aborted turn's
 * error, shown in the transcript and printed by print mode.
 */
function toolCallLoopStopReason(detection: RepeatedToolCallDetection, ignoredRedirects: number): string {
	const loop =
		detection.kind === "tool_call_cycle"
			? `a ${detection.cycle.length}-turn cycle of ${detection.cycle.map(call => `\`${call.toolName}\``).join(", ")} calls`
			: detection.kind === "unresolved_tool_call"
				? `calls to tools that do not exist (latest \`${detection.toolName}\`)`
				: `\`${detection.toolName}\` calls`;
	return `Stopped a tool-call loop: ${loop} repeated for ${detection.count} turns, returning the same results through ${ignoredRedirects} ignored loop redirects.`;
}

/** Detects cross-turn tool loops; stops the run when a stalled loop keeps ignoring its redirect. */
export class LoopGuards {
	readonly #host: StreamGuardsHost;
	// Switching the guard off also forgets the redirects a stalled loop ignored.
	readonly #toolCallLoopGuard = new SettingsToolCallLoopGuard(() => {
		this.#stalledRedirects = 0;
	});
	/** Redirects issued to the current stalled loop; each stalled turn after one ignored it. */
	#stalledRedirects = 0;
	/** Prompt those redirects belong to: a new prompt is new input, so the count restarts. */
	#stalledSequence = -1;

	constructor(host: StreamGuardsHost) {
		this.#host = host;
	}

	/**
	 * Records a completed turn and injects a redirect when calls repeat. A
	 * stalled loop (its results repeat too) that already ignored
	 * `model.toolCallLoopGuard.stopAfter` redirects stops the run instead.
	 */
	recordTurn(messages: AgentMessage[], context: AgentTurnEndContext | undefined): void {
		const detection = this.#toolCallLoopGuard.recordTurn(this.#host.settings, context);
		const sequence = this.#host.promptSequence();
		if (!detection?.stalled || sequence !== this.#stalledSequence) {
			this.#stalledRedirects = 0;
			this.#stalledSequence = sequence;
		}
		if (!detection) return;
		if (detection.stalled) {
			const stopAfter = Math.trunc(cfgModelToolCallLoopGuardStopAfter.get(this.#host.settings));
			if (stopAfter > 0 && this.#stalledRedirects >= stopAfter && context?.willContinue) {
				this.#stopStalledLoop(detection);
				return;
			}
			this.#stalledRedirects++;
		}
		this.#injectToolCallLoopRedirect(messages, detection);
	}

	/** Aborts the run with the loop as its error, so print mode exits instead of looping until its time limit. */
	#stopStalledLoop(detection: RepeatedToolCallDetection): void {
		const reason = toolCallLoopStopReason(detection, this.#stalledRedirects);
		logger.warn("stalled tool-call loop ignored its redirects; stopping the run", {
			kind: detection.kind,
			toolName: detection.toolName,
			count: detection.count,
			ignoredRedirects: this.#stalledRedirects,
		});
		this.#stalledRedirects = 0;
		// The next prompt starts counting from scratch.
		this.#toolCallLoopGuard.reset();
		this.#host.agent.abort(new Error(reason));
	}

	#injectToolCallLoopRedirect(messages: AgentMessage[], detection: RepeatedToolCallDetection): void {
		logger.warn("cross-turn tool-call loop detected", {
			kind: detection.kind,
			toolName: detection.toolName,
			count: detection.count,
		});
		const content = renderToolCallLoopRedirect(detection);
		const details = toolCallLoopRedirectDetails(detection);
		const redirectMessage: CustomMessage = {
			role: "custom",
			customType: TOOL_CALL_LOOP_REDIRECT_TYPE,
			content,
			display: false,
			details,
			attribution: "agent",
			timestamp: Date.now(),
		};
		messages.push(redirectMessage);
		if (this.#host.agent.state.messages !== messages) this.#host.agent.appendMessage(redirectMessage);
		this.#host.sessionManager.appendCustomMessageEntry(
			TOOL_CALL_LOOP_REDIRECT_TYPE,
			content,
			false,
			details,
			"agent",
		);
	}
}
