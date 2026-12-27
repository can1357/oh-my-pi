import * as path from "node:path";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import {
	type BashPtyOptions,
	type BashResult,
	drainAbortedShells,
	executeBash as executeBashCommand,
	releaseShellSessions,
	sessionShellEnv,
} from "../exec/bash-executor";
import type { ExtensionRunner } from "../extensibility/extensions";
import { outputMeta } from "../tools/output-meta";
import { clampTimeout } from "../tools/tool-timeouts";
import { OutputSink } from "../tools/streaming-output";
import type { IdleRecord } from "./agent-session-types";
import type { BashExecutionMessage } from "./messages";
import type { SessionManager } from "./session-manager";

import { cfgToolsMaxTimeout } from "../tools/settings";

/** Destination that owns a bash result after a session or branch transition. */
export type BashAppendDestination =
	| { kind: "current"; manager: SessionManager }
	| { kind: "detached"; manager: SessionManager }
	| { kind: "branch"; manager: SessionManager; parentId: string | null };

/** Reference-counted session target captured when a bash execution starts. */
export interface BashSessionTarget {
	sessionId: string;
	refs: number;
	destination?: BashAppendDestination;
	pending?: Promise<BashAppendDestination>;
}

interface PendingBashMessage {
	target: BashSessionTarget;
	message: BashExecutionMessage;
}

export interface BashExecuteOptions {
	excludeFromContext?: boolean;
	useUserShell?: boolean;
	pty?: BashPtyOptions;
	/** Called at admission; the predicate turns false after a reset point so outgoing presentations cannot follow it. */
	onAdmitted?: (isCurrentConversation: () => boolean) => void;
	/** Receives the `bashExecution` message the run is recorded as, once it is persisted or queued for a mid-turn flush. */
	onRecorded?: (message: BashExecutionMessage) => void;
}

/** Ownership snapshot spanning a session or branch transition. */
export interface BashSessionTransition {
	oldTarget: BashSessionTarget;
	newTarget: BashSessionTarget;
	oldSessionId: string;
	oldSessionFile: string | undefined;
	oldLeafId: string | null;
	detachedManager: SessionManager | undefined;
	resolveOld: ((destination: BashAppendDestination) => void) | undefined;
	resolveNew: (destination: BashAppendDestination) => void;
}

/** Capabilities the bash runner borrows from its owning session. */
export interface BashRunnerHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	extensionRunner(): ExtensionRunner | undefined;
	isStreaming(): boolean;
	admitCommand(signal: AbortSignal): Promise<boolean> | undefined;
	commandPresentationScope(): () => boolean;
	/**
	 * Makes a record that starts no turn at once, or holds it while a reset window that passed its reset point is open,
	 * so it lands in the conversation that window started.
	 */
	recordIdle(record: IdleRecord): void;
}

/** Owns bash execution and preserves result ownership across transcript transitions. */
export class BashRunner {
	readonly #host: BashRunnerHost;
	#abortControllers = new Map<AbortController, "waiting" | "active">();
	#disposing = false;
	/** Session ids of cancelled commands; a command keeps the id it started under across transitions. */
	#cancelledSessionIds = new Set<string>();
	#pendingMessages: PendingBashMessage[] = [];
	#sessionTarget: BashSessionTarget;
	/** Spill files running commands are still writing. */
	#openSpills = new Set<string>();
	/** Artifact writes admitted before a pause; a fork copy waits them out. */
	#artifactWrites = new Set<Promise<unknown>>();
	#spillPauses = new Set<Promise<void>>();

	constructor(host: BashRunnerHost) {
		this.#host = host;
		this.#sessionTarget = {
			sessionId: host.sessionManager.getSessionId(),
			refs: 0,
			destination: { kind: "current", manager: host.sessionManager },
		};
	}

	/** Executes a bash command while retaining the session and branch that owned its start. */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: BashExecuteOptions,
	): Promise<BashResult> {
		const abortController = new AbortController();
		this.#abortControllers.set(abortController, "waiting");
		try {
			while (!this.#disposing && !abortController.signal.aborted) {
				const admission = this.#host.admitCommand(abortController.signal);
				if (!admission) break;
				if (!(await admission)) {
					abortController.abort();
					break;
				}
			}
			if (this.#disposing || abortController.signal.aborted) {
				this.#abortControllers.delete(abortController);
				return { exitCode: undefined, cancelled: true, ...(await new OutputSink().dump("cancelled")) };
			}
		} catch (error) {
			this.#abortControllers.delete(abortController);
			throw error;
		}
		this.#abortControllers.set(abortController, "active");
		const target = this.#captureSessionTarget();
		let targetTransferred = false;
		const excludeFromContext = options?.excludeFromContext === true;
		const cwd = this.#host.sessionManager.getCwd();
		try {
			options?.onAdmitted?.(this.#host.commandPresentationScope());
			const extensionRunner = this.#host.extensionRunner();
			if (extensionRunner?.hasHandlers("user_bash")) {
				const hookResult = await extensionRunner.emitUserBash({
					type: "user_bash",
					command,
					excludeFromContext,
					cwd,
				});
				if (hookResult?.result) {
					this.#abortControllers.delete(abortController);
					targetTransferred = true;
					await this.#recordResultForTarget(target, command, hookResult.result, options);
					return hookResult.result;
				}
			}

			// The hook's adapter forwards only entries that differ from the baseline
			// it is handed, and the child shell starts from the (cached, filtered)
			// spawn env — NOT from live process.env. Diffing against process.env
			// cancels out any variable an extension both mirrors into process.env
			// and injects via its hook (e.g. the secretsd session token file), so
			// hand the hook the env the child will actually receive. Pass a copy:
			// this.#host.settings.getShellConfig().env is a cached, shared object,
			// and a legacy hook that mutates its context.env in place (a supported
			// pattern) would otherwise poison that cache for every later command.
			const shellEnv =
				options?.useUserShell === true && !abortController.signal.aborted
					? extensionRunner
							?.getRegisteredTool("bash")
							?.definition.shellEnv?.({ command, cwd, env: { ...this.#host.settings.getShellConfig().env } })
					: undefined;

			let result: BashResult;
			const spills: string[] = [];
			try {
				result = await executeBashCommand(command, {
					onChunk,
					signal: abortController.signal,
					sessionKey: target.sessionId,
					// A command still pending when its session was left must not keep a
					// shell under that session after the transition released its shells.
					isSessionCurrent: () => this.#host.sessionManager.getSessionId() === target.sessionId,
					cwd,
					timeout: clampTimeout("bash", undefined, cfgToolsMaxTimeout.get(this.#host.settings)) * 1000,
					allocateArtifact: () => this.#claimSpill(target, spills),
					onMinimizedSave: originalText => this.#saveOriginalArtifact(target, originalText),
					env: {
						...shellEnv,
						...sessionShellEnv({ id: target.sessionId, file: this.#host.sessionManager.getSessionFile() }),
					},
					useUserShell: options?.useUserShell,
					pty: options?.pty,
				});
			} finally {
				this.#abortControllers.delete(abortController);
				for (const spill of spills) this.#openSpills.delete(spill);
			}
			if (result.cancelled) this.#cancelledSessionIds.add(target.sessionId);
			targetTransferred = true;
			await this.#recordResultForTarget(target, command, result, options);
			return result;
		} finally {
			this.#abortControllers.delete(abortController);
			if (!targetTransferred) await this.#releaseSessionTarget(target);
		}
	}

	/** Records a bash result supplied outside executeBash in the current ownership scope. */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const target = this.#captureSessionTarget();
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
			return;
		}
		if (target.destination) {
			try {
				this.#appendMessage(target.destination, message);
			} finally {
				void this.#releaseSessionTarget(target);
			}
			return;
		}
		void this.#appendOwnedMessage(target, message).catch(error => {
			logger.error("Failed to record bash result in its owning session", { error: String(error) });
		});
	}

	/** Cancels every running bash command. */
	abort(options?: { activeOnly?: boolean }): void {
		for (const [controller, state] of this.#abortControllers) {
			if (!options?.activeOnly || state === "active") {
				controller.abort();
				if (state === "waiting") this.#abortControllers.delete(controller);
			}
		}
	}

	beginDispose(): void {
		this.#disposing = true;
		for (const [controller, state] of this.#abortControllers) {
			if (state === "waiting") {
				controller.abort();
				this.#abortControllers.delete(controller);
			}
		}
	}

	/** Waits for every cancelled command's native TERM→KILL cleanup, whichever session it started under. */
	async drainCancelled(): Promise<void> {
		await Promise.all([...this.#cancelledSessionIds].map(drainAbortedShells));
	}

	/** Whether a bash command is currently running. */
	get isRunning(): boolean {
		for (const state of this.#abortControllers.values()) if (state === "active") return true;
		return false;
	}

	get isWaiting(): boolean {
		for (const state of this.#abortControllers.values()) if (state === "waiting") return true;
		return false;
	}

	/** Whether bash results are waiting for a safe persistence boundary. */
	get hasPendingMessages(): boolean {
		return this.#pendingMessages.length > 0;
	}

	/** Flushes deferred bash results without changing their captured ownership. */
	async flushPending(): Promise<void> {
		if (this.#pendingMessages.length === 0) return;
		const pending = this.#pendingMessages;
		this.#pendingMessages = [];
		for (const { target, message } of pending) await this.#appendOwnedMessage(target, message);
	}

	/** Runs a leaf rewrite while retaining in-flight bash on its originating branch. */
	withBranchTransition<T>(mutate: () => T): T {
		const transition = this.beginSessionTransition();
		let transitioned = false;
		try {
			const result = mutate();
			this.markSessionTransition(transition);
			transitioned = true;
			return result;
		} finally {
			this.finishSessionTransition(transition, transitioned);
		}
	}

	/** Snapshots the owner of in-flight bash before a session or branch transition. */
	beginSessionTransition(options?: { persistDetached?: boolean }): BashSessionTransition {
		const oldTarget = this.#sessionTarget;
		let detachedManager: SessionManager | undefined;
		let resolveOld: ((destination: BashAppendDestination) => void) | undefined;
		if (oldTarget.refs > 0) {
			detachedManager = this.#host.sessionManager.cloneCurrentSession({ persist: options?.persistDetached });
			const pendingOld = Promise.withResolvers<BashAppendDestination>();
			oldTarget.destination = undefined;
			oldTarget.pending = pendingOld.promise;
			resolveOld = pendingOld.resolve;
		}
		const pendingNew = Promise.withResolvers<BashAppendDestination>();
		return {
			oldTarget,
			newTarget: {
				sessionId: this.#host.sessionManager.getSessionId(),
				refs: 0,
				pending: pendingNew.promise,
			},
			oldSessionId: this.#host.sessionManager.getSessionId(),
			oldSessionFile: this.#host.sessionManager.getSessionFile(),
			oldLeafId: this.#host.sessionManager.getLeafId(),
			detachedManager,
			resolveOld,
			resolveNew: pendingNew.resolve,
		};
	}

	/** Adopts a transition's new target as the live bash owner. */
	markSessionTransition(transition: BashSessionTransition): void {
		transition.newTarget.sessionId = this.#host.sessionManager.getSessionId();
		this.#sessionTarget = transition.newTarget;
	}

	/** Resolves destinations opened by beginSessionTransition. */
	finishSessionTransition(transition: BashSessionTransition, success: boolean): void {
		const manager = this.#host.sessionManager;
		const currentDestination: BashAppendDestination = { kind: "current", manager };
		let oldDestination: BashAppendDestination = currentDestination;
		if (success && transition.resolveOld) {
			const currentFile = manager.getSessionFile();
			const sameFile =
				transition.oldSessionFile === currentFile ||
				(transition.oldSessionFile !== undefined &&
					currentFile !== undefined &&
					path.resolve(transition.oldSessionFile) === path.resolve(currentFile));
			const sameSession = transition.oldSessionId === manager.getSessionId() && sameFile;
			if (sameSession) {
				oldDestination =
					transition.oldLeafId === manager.getLeafId()
						? currentDestination
						: { kind: "branch", manager, parentId: transition.oldLeafId };
			} else if (transition.detachedManager) {
				oldDestination = { kind: "detached", manager: transition.detachedManager };
			}
		}
		if (transition.resolveOld) {
			transition.oldTarget.pending = undefined;
			transition.oldTarget.destination = oldDestination;
			transition.resolveOld(oldDestination);
		}
		transition.newTarget.pending = undefined;
		transition.newTarget.destination = currentDestination;
		if (!success) transition.newTarget.sessionId = manager.getSessionId();
		transition.resolveNew(currentDestination);
		// The left session's persistent shells are unreachable under the new id; drop
		// them as dispose does, rather than holding each one until process exit.
		if (success && transition.oldSessionId !== manager.getSessionId()) {
			releaseShellSessions(transition.oldSessionId);
		}
		if (transition.detachedManager && (oldDestination.kind !== "detached" || transition.oldTarget.refs === 0)) {
			void transition.detachedManager.close().catch(error => {
				logger.warn("Failed to close detached bash session writer", { error: String(error) });
			});
		}
	}

	/** Holds new artifact writes until the returned resume runs, so an artifact copy never races one. */
	pauseSpillClaims(): () => void {
		const pause = Promise.withResolvers<void>();
		this.#spillPauses.add(pause.promise);
		return () => {
			this.#spillPauses.delete(pause.promise);
			pause.resolve();
		};
	}

	/** Spills running commands are still writing, once every artifact write admitted before the pause has settled. */
	async settledOpenSpills(): Promise<ReadonlySet<string>> {
		await Promise.allSettled(this.#artifactWrites);
		return this.#openSpills;
	}

	/** The session that records the command's result, even after a fork or switch. */
	async #targetManager(target: BashSessionTarget): Promise<SessionManager | undefined> {
		return (target.destination ?? (await target.pending))?.manager;
	}

	/** Starts `write` once no pause holds artifact writes, and lets a later pause wait for it. */
	async #admitArtifactWrite<T>(write: () => Promise<T>): Promise<T> {
		while (this.#spillPauses.size) await Promise.all(this.#spillPauses);
		const pending = write();
		const settle = () => this.#artifactWrites.delete(pending);
		this.#artifactWrites.add(pending);
		pending.then(settle, settle);
		return await pending;
	}

	/** Claims an overflow log in the session that records the result; a failed claim reaches the sink. */
	#claimSpill(target: BashSessionTarget, spills: string[]): Promise<{ id?: string; path?: string }> {
		return this.#admitArtifactWrite(async () => {
			const manager = await this.#targetManager(target);
			if (!manager) return {};
			const spill = await manager.allocateArtifactPath();
			if (spill.path) {
				this.#openSpills.add(spill.path);
				spills.push(spill.path);
			}
			return spill;
		});
	}

	async #saveOriginalArtifact(target: BashSessionTarget, originalText: string): Promise<string | undefined> {
		try {
			return await this.#admitArtifactWrite(async () =>
				(await this.#targetManager(target))?.saveArtifact(originalText),
			);
		} catch {
			return undefined;
		}
	}

	#createMessage(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): BashExecutionMessage {
		const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).minimized(result.minimized).get();
		return {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			images: result.images,
			meta,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};
	}

	#captureSessionTarget(): BashSessionTarget {
		this.#sessionTarget.refs++;
		return this.#sessionTarget;
	}

	async #releaseSessionTarget(target: BashSessionTarget): Promise<void> {
		if (target.refs <= 0) throw new Error("Bash session target released more than once");
		target.refs--;
		if (target.refs === 0 && target.destination?.kind === "detached") await target.destination.manager.close();
	}

	#appendMessage(destination: BashAppendDestination, message: BashExecutionMessage): void {
		switch (destination.kind) {
			case "current": {
				const manager = destination.manager;
				this.#host.recordIdle({
					make: () => this.#host.agent.appendMessage(message),
					save: () => manager.appendMessage(message),
				});
				break;
			}
			case "detached":
				destination.manager.appendMessage(message);
				break;
			case "branch":
				destination.parentId = destination.manager.appendMessageToBranch(message, destination.parentId);
				break;
		}
	}

	async #appendOwnedMessage(target: BashSessionTarget, message: BashExecutionMessage): Promise<void> {
		try {
			const destination = target.destination ?? (await target.pending);
			if (!destination) throw new Error("Bash session target has no append destination");
			this.#appendMessage(destination, message);
		} finally {
			await this.#releaseSessionTarget(target);
		}
	}

	async #recordResultForTarget(
		target: BashSessionTarget,
		command: string,
		result: BashResult,
		options?: BashExecuteOptions,
	): Promise<void> {
		const message = this.#createMessage(command, result, options);
		if (this.#host.isStreaming() && target === this.#sessionTarget) {
			this.#pendingMessages.push({ target, message });
		} else {
			await this.#appendOwnedMessage(target, message);
		}
		try {
			options?.onRecorded?.(message);
		} catch (error) {
			logger.error("bash onRecorded callback failed", { error: String(error) });
		}
	}
}
