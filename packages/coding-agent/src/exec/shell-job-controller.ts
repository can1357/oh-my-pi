import {
	PipeStreams,
	type Shell,
	type ShellDeadline,
	type ShellJobEvent,
	type ShellJobExit,
	type ShellJobInfo,
} from "@oh-my-pi/pi-natives";
import { formatDuration, logger, prompt, sanitizeText, spillUrl } from "@oh-my-pi/pi-utils";
import {
	AsyncJobError,
	formatAsyncJobLabel,
	RETIRED_SHELL_PARENT,
	type AsyncJobFilter,
	type AsyncJobManagerApi,
} from "../async/job-manager";
import {
	jobOutputSources,
	type JobStreamSource,
	primaryOutputSource,
	RESULT_TAIL_LINES,
	shellJobOutputs,
} from "../async/job-output";
import { type NotifyAllowance, type NotifyPattern, OutputNotifier } from "../async/notify";
import bashPromoted from "../prompts/tools/bash-promoted.md" with { type: "text" };
import { runsInSandboxHost } from "../sandbox/shell-client";
import type { ToolSession } from "../tools/registry";
import { formatTimeoutNotice } from "../tools/details/bash";
import { saveOutputArtifact } from "../tools/streaming-output";
import { ToolError } from "../tools/tool-errors";
import { TOOL_TIMEOUTS } from "../tools/tool-timeouts";

export type ShellJobTimeout = { kind: "omitted" } | { kind: "finite"; deadline: ShellDeadline } | { kind: "unlimited" };

export interface ShellJobLaunch {
	manager: AsyncJobManagerApi;
	ownerId: string | undefined;
	sessionId: string | undefined;
	toolCallId: string;
	intent?: string;
	cwd: string;
	startedAt: number;
	timeout: ShellJobTimeout;
	adminCapMs?: number;
	strictScope: boolean;
	/** In strict scope even the default (or a capped zero) shares the effective, pausable root deadline. */
	commandDeadline?: ShellDeadline;
	lifecycle: "interactive" | "externalHost";
	/** An external host that opted in to waiting for finite-deadline jobs. */
	waitShellJobs?: boolean;
	notify?: NotifyPattern;
	notifyAllowance?: NotifyAllowance;
	openAsyncNotify?: ToolSession["openAsyncNotify"];
	sanitize?: (text: string) => string;
	parentJobId?: string;
	/** Saves a settled child's full output as a session artifact (`local://<id>.log`), returning its id. */
	saveArtifact?: (text: string) => Promise<string | undefined>;
}

export function validateShellJobTimeout(session: ToolSession, seconds: number | undefined, maxTimeout: number): void {
	if (session.strictJobScope && seconds === 0 && !(maxTimeout > 0)) {
		throw new ToolError(
			"Unnamed work needs a deadline here: set a finite timeout, or start a named service in a durable workspace.",
		);
	}
}

export function shellJobLaunch(
	session: ToolSession,
	options: Pick<
		ShellJobLaunch,
		"toolCallId" | "sessionId" | "cwd" | "sanitize" | "notify" | "notifyAllowance" | "parentJobId"
	> & {
		seconds?: number;
		maxTimeout: number;
		deadline?: ShellDeadline;
	},
): ShellJobLaunch | undefined {
	const manager = session.asyncJobManager;
	if (!manager) return undefined;
	const { seconds, maxTimeout, deadline, ...context } = options;
	return {
		...context,
		manager,
		ownerId: session.getAgentId?.() ?? undefined,
		startedAt: Date.now(),
		intent: session.getToolCallIntent?.(options.toolCallId),
		timeout:
			seconds === undefined
				? { kind: "omitted" }
				: seconds !== 0 && deadline
					? { kind: "finite", deadline }
					: { kind: "unlimited" },
		adminCapMs: maxTimeout > 0 ? maxTimeout * 1000 : undefined,
		strictScope: !!session.strictJobScope,
		commandDeadline: session.strictJobScope ? deadline : undefined,
		lifecycle: session.backgroundLifecycle ?? "externalHost",
		waitShellJobs: session.waitShellJobs,
		openAsyncNotify: session.openAsyncNotify?.bind(session),
		saveArtifact: session.allocateOutputArtifact ? text => saveOutputArtifact(session, text) : undefined,
	};
}

export interface ShellJobAdmission {
	readonly jobLimit: number;
	release(): void;
}

export interface PublishedShellJob {
	readonly id: string;
	readonly token: number;
	readonly label: string;
	readonly pid?: number;
	readonly deadlineAt?: number;
	readonly observeOnly: boolean;
	readonly streams: boolean;
}

export function shellJobNotice(jobs: readonly PublishedShellJob[], interactive: boolean): string {
	const now = Date.now();
	return prompt
		.render(bashPromoted, {
			jobs: jobs.map(({ id, label, pid, streams, deadlineAt }) => ({
				id,
				label: sanitizeText(label),
				pid,
				streams,
				deadlineText:
					deadlineAt === undefined
						? "no deadline"
						: `deadline in ${formatDuration(Math.max(0, deadlineAt - now))}`,
			})),
			interactive,
		})
		.trim();
}

interface Transport {
	readonly listeners: Map<number, (event: ShellJobEvent) => void>;
	/** A published unit can finish before the run's promise transports its descriptors to JS. */
	readonly pending: Map<number, ShellJobEvent>;
}
const kTransport = Symbol("shell.jobTransport");
/** The tracked-unit surface the controller drives: a native Shell, or a SandboxedShell's mirror of one. */
export type ShellJobHost = Pick<
	Shell,
	"onJobEvent" | "jobExit" | "cancelJob" | "releaseJob" | "watchJobOutput" | "heldProcesses"
> & {
	jobStreams(token: number): JobStreamSource | null;
	/** Its units run inside the OS sandbox: their pids are never adopted as services. */
	readonly contained?: true;
};
type ObservedShell = ShellJobHost & { [kTransport]?: Transport };
/** A session shell may serve both observed tool calls and unobserved user commands. */
export function hasShellJobTransport(shell: ObservedShell): boolean {
	return shell[kTransport] !== undefined;
}

function transport(shell: ObservedShell): Transport {
	if (shell[kTransport]) return shell[kTransport];
	const state: Transport = { listeners: new Map(), pending: new Map() };
	// The native listener is unref'd and must not keep its Shell wrapper alive either.
	const ref = new WeakRef(shell);
	shell.onJobEvent((error, event) => {
		if (error) return logger.warn("Shell job event failed", { error: error.message });
		const listener = state.listeners.get(event.token);
		if (listener) listener(event);
		else if (event.kind === "settled") {
			const held = ref.deref();
			if (held?.jobExit(event.token)) state.pending.set(event.token, event);
			else for (const child of event.children ?? []) held?.releaseJob(child.token);
		}
	});
	return (shell[kTransport] = state);
}

const kPausedBudget = Symbol("deadline.pausedBudget");
type PausableDeadline = ShellDeadline & { [kPausedBudget]?: number };

/** A native deadline reports null while paused. Keep its exact remaining budget for a
 * child whose root boundary falls inside a nested approval wait. */
export function pauseShellJobDeadline(deadline: PausableDeadline): void {
	const remaining = deadline.remainingMs();
	if (remaining !== null) deadline[kPausedBudget] = remaining;
	deadline.pause();
}

function deadlineFor(launch: ShellJobLaunch): number | undefined {
	const deadline: PausableDeadline | undefined =
		launch.timeout.kind === "finite" ? launch.timeout.deadline : launch.commandDeadline;
	if (deadline) return Date.now() + (deadline.remainingMs() ?? deadline[kPausedBudget] ?? 0);
	const budget =
		launch.strictScope && launch.timeout.kind === "omitted"
			? Math.min(TOOL_TIMEOUTS.bash.default * 1000, launch.adminCapMs ?? Infinity)
			: launch.adminCapMs;
	return budget === undefined ? undefined : launch.startedAt + budget;
}

function exitText(exit: ShellJobExit): string {
	switch (exit.kind) {
		case "lost":
			return "lost: the shell ended";
		case "signaled":
			return `killed by ${exit.signal ?? `signal (status ${exit.status})`}`;
		case "cancelled":
			return "cancelled";
		case "exited":
			return `exit ${exit.status}`;
	}
}

export class ShellJobController {
	readonly #published = new Map<ShellJobHost, Map<number, PublishedShellJob>>();
	readonly #launches = new Map<ShellJobHost, ShellJobLaunch>();

	constructor(readonly manager: AsyncJobManagerApi) {}

	admit(shell?: ShellJobHost, launch?: ShellJobLaunch): ShellJobAdmission {
		// Simultaneous roots each get the currently free slots. Reserving them all here would
		// starve every fork of a busy shell until its foreground command finished.
		if (shell && launch) {
			transport(shell);
			if (launch.lifecycle === "interactive") this.#launches.set(shell, launch);
		}
		return {
			jobLimit: this.manager.availableSlots,
			release: () => {
				if (shell && this.#launches.get(shell) === launch) this.#launches.delete(shell);
			},
		};
	}

	publish(
		shell: ShellJobHost,
		jobs: readonly ShellJobInfo[],
		launch: ShellJobLaunch,
		admission: ShellJobAdmission,
	): PublishedShellJob[] {
		try {
			return this.#publish(shell, jobs, launch, deadlineFor(launch));
		} finally {
			admission.release();
		}
	}

	#publish(
		shell: ShellJobHost,
		jobs: readonly ShellJobInfo[],
		launch: ShellJobLaunch,
		deadlineAt: number | undefined,
	): PublishedShellJob[] {
		const published: PublishedShellJob[] = [];
		for (let index = 0; index < jobs.length; index++) {
			const info = jobs[index];
			try {
				const existing = this.#published.get(shell)?.get(info.token);
				published.push(existing ?? this.#register(shell, info, launch, deadlineAt));
			} catch (error) {
				if (error instanceof Error && error.message === RETIRED_SHELL_PARENT) {
					this.#release(shell, jobs.slice(index), false);
					break;
				}
				// Closing an external manager can race an unwrapped inline run's boundary.
				// A registration failure is not authorization to kill the external host's processes.
				this.#release(shell, jobs.slice(index), launch.lifecycle === "interactive");
				throw error;
			}
		}
		return published;
	}

	#register(
		shell: ObservedShell,
		info: ShellJobInfo,
		launch: ShellJobLaunch,
		deadlineAt: number | undefined,
	): PublishedShellJob {
		const { manager } = this;
		const { token } = info;
		const wasListening = !!shell[kTransport];
		const state = transport(shell);
		const command = sanitizeText(launch.sanitize?.(info.command) ?? info.command);
		const label = formatAsyncJobLabel(command);
		const streams = shell.jobStreams(token) ?? undefined;
		const outputs = shellJobOutputs(shell, token, launch.sanitize);
		// Only an interactive host, or an external one that asked to wait (`-p --wait-async`, #22422),
		// holds a run for a strict-scope or finite-deadline job. Otherwise the job is observe-only.
		const holdsRun =
			(launch.lifecycle === "interactive" || launch.waitShellJobs === true) &&
			(launch.strictScope || launch.timeout.kind === "finite");
		const parent = launch.parentJobId ? manager.getJob(launch.parentJobId) : undefined;
		if (launch.parentJobId && !parent) throw new Error(RETIRED_SHELL_PARENT);
		const ownerId = parent ? parent.ownerId : launch.ownerId;
		const settled = Promise.withResolvers<ShellJobEvent | undefined>();
		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		let retired = false;
		let notifier: OutputNotifier | undefined;
		const cancel = () => {
			notifier?.stop();
			shell.cancelJob(token);
		};
		const retire = () => {
			retired = true;
			clearTimeout(timer);
			notifier?.stop();
			state.listeners.delete(token);
			state.pending.delete(token);
			const rows = this.#published.get(shell);
			rows?.delete(token);
			if (!rows?.size) this.#published.delete(shell);
			shell.releaseJob(token);
			settled.resolve(undefined);
		};
		const id = manager.register(
			"bash",
			label,
			async ({ jobId, signal }) => {
				if (signal.aborted) cancel();
				else signal.addEventListener("abort", cancel, { once: true });
				try {
					const event = await settled.promise;
					const row = manager.getJob(jobId);
					if (!event?.exit || retired || !row) {
						if (event?.children) this.#release(shell, event.children, false);
						return "observation ended";
					}
					const { exit } = event;
					let text = timedOut
						? formatTimeoutNotice((deadlineAt ?? exit.endedAt) - launch.startedAt)
						: exitText(exit);
					if (event.children?.length) {
						if (signal.aborted || timedOut) this.discard(shell, event.children);
						else {
							const children = this.#publish(
								shell,
								event.children,
								{ ...launch, parentJobId: jobId },
								deadlineAt,
							);
							text += `\n\n${shellJobNotice(children, launch.lifecycle === "interactive")}`;
						}
					}
					try {
						// Read on the originating thread, not through the manager's worker proxy.
						const sources = await jobOutputSources({ id: jobId, generation: row.generation, outputs });
						const primary = primaryOutputSource(sources, () => 0) ?? sources.find(source => source.id === 0);
						if (primary) {
							const tail = await primary.readLines(1, RESULT_TAIL_LINES, { newest: true });
							if (tail && tail.total > 0) {
								let uri = primary.uri;
								let spilled = false;
								// Spill every non-empty text stream so the advertised Output:
								// handle outlives the job row and consumed short-output children
								// still take the short eviction grace.
								if (!tail.binary && launch.saveArtifact) {
									let text: string | undefined;
									if (tail.from === 1 && tail.lines.length === tail.total) {
										text = `${tail.lines.join("\n")}\n`;
									} else {
										try {
											const lines: string[] = [];
											for (let from = 1; from <= tail.total;) {
												const page = await primary.readLines(from, 1024);
												if (!page || page.lines.length === 0) break;
												lines.push(...page.lines);
												from = page.from + page.lines.length;
											}
											if (lines.length) text = `${lines.join("\n")}\n`;
										} catch (spillError) {
											logger.warn("Failed reading terminal shell job output for spill", {
												jobId,
												error: String(spillError),
											});
										}
									}
									if (text !== undefined) {
										const id = await launch.saveArtifact(text);
										if (id) {
											uri = spillUrl(id);
											spilled = true;
										}
									}
								}
								row.resultTail = {
									streamId: primary.id,
									uri,
									from: tail.from,
									lines: tail.lines,
									...(spilled ? { spilled: true } : {}),
								};
							}
						}
					} catch (error) {
						logger.warn("Failed reading terminal shell job output", { jobId, error: String(error) });
					}
					row.endTime = exit.endedAt;
					if (timedOut || exit.kind !== "exited" || exit.status !== 0) throw new AsyncJobError(text);
					return text;
				} finally {
					signal.removeEventListener("abort", cancel);
					clearTimeout(timer);
					notifier?.stop();
				}
			},
			{
				origin: "shellChild",
				ownerId,
				startTime: info.startedAt,
				admitted: true,
				holdsRun,
				deadlineAt,
				parentJob: parent && { id: parent.id, generation: parent.generation },
				quietEligible:
					!launch.notify &&
					launch.timeout.kind !== "finite" &&
					!launch.strictScope &&
					(!parent || parent.ownerId === launch.ownerId),
				outputs,
				intent: launch.intent,
				onRetire: retire,
				process: {
					command,
					cwd: launch.sanitize?.(launch.cwd) ?? launch.cwd,
					adoptablePid: shell.contained ? undefined : info.pid,
					pids: () =>
						shell
							.heldProcesses()
							.filter(p => p.job === token)
							.map(p => p.pid),
					exited: () => shell.jobExit(token) !== null,
					streams: launch.sanitize || !(streams instanceof PipeStreams) ? undefined : streams,
				},
			},
		);
		const published = {
			id,
			token,
			pid: info.pid,
			label,
			deadlineAt,
			observeOnly: !holdsRun,
			streams: streams !== undefined,
		};
		let rows = this.#published.get(shell);
		if (!rows) this.#published.set(shell, (rows = new Map()));
		rows.set(token, published);
		const expires = deadlineAt === undefined ? undefined : performance.now() + Math.max(0, deadlineAt - Date.now());
		const expiry = () => {
			if (expires === undefined) return;
			const left = Math.ceil(expires - performance.now());
			if (left <= 0) timedOut = shell.cancelJob(token);
			else timer = setTimeout(expiry, Math.min(2_147_483_647, left)).unref();
		};
		let nextLine = 1;
		let through = 0;
		let reading = false;
		const readMatches = async () => {
			if (reading || !notifier || retired || launch.notifyAllowance?.stopped) return;
			reading = true;
			try {
				while (nextLine <= through && !retired && !launch.notifyAllowance?.stopped) {
					const page = await outputs.readLines(0, { from: nextLine, max: 128 });
					if (page?.binary) shell.watchJobOutput(token, false);
					if (!page?.lines.length || page.binary) break;
					nextLine = page.from + page.lines.length;
					notifier.matchLines(page.lines);
				}
			} catch (error) {
				logger.warn("Failed reading shell job notifications", { id, error: String(error) });
			} finally {
				reading = false;
			}
		};
		const handle = (event: ShellJobEvent) => {
			if (event.kind === "settled") {
				clearTimeout(timer);
				settled.resolve(event);
			} else if (event.stream === 0 && event.lines !== undefined && notifier) {
				if (launch.notifyAllowance?.stopped) shell.watchJobOutput(token, false);
				else {
					through = Math.max(through, event.lines);
					void readMatches();
				}
			}
		};
		state.listeners.set(token, handle);
		const exit = shell.jobExit(token);
		const pending = state.pending.get(token);
		if (pending) {
			state.pending.delete(token);
			handle(pending);
		} else if (exit && !wasListening) {
			handle({ kind: "settled", token, exit });
		} else if (!exit) {
			expiry();
			if (launch.notify && launch.openAsyncNotify && !launch.notifyAllowance?.stopped) {
				const emit = launch.openAsyncNotify({
					id,
					type: "bash",
					command,
					pattern: launch.sanitize?.(launch.notify.source) ?? launch.notify.source,
					running: () => manager.getJob(id)?.status === "running",
				});
				notifier = new OutputNotifier(launch.notify, undefined, emit, { allowance: launch.notifyAllowance });
				nextLine = (streams?.list().find(stream => stream.id === 0)?.lines ?? 0) + 1;
				shell.watchJobOutput(token, true);
			}
		}
		return published;
	}

	discard(shell: ShellJobHost, jobs: readonly ShellJobInfo[]): void {
		this.#release(shell, jobs, true);
	}

	#release(shell: ObservedShell, jobs: readonly ShellJobInfo[], cancel: boolean): void {
		const pending = shell[kTransport]?.pending;
		for (const { token } of jobs) {
			const children = pending?.get(token)?.children;
			if (children?.length) this.#release(shell, children, cancel);
			pending?.delete(token);
			if (cancel) shell.cancelJob(token);
			shell.releaseJob(token);
		}
	}

	async terminate(filter: AsyncJobFilter): Promise<void> {
		const jobs = this.manager.getRunningJobs(filter).filter(job => job.origin === "shellChild");
		for (const job of jobs) this.manager.cancel(job.id, filter);
		await Promise.all(jobs.map(job => job.promise));
	}

	detach(filter: AsyncJobFilter): void {
		for (const job of this.manager.getAllJobs(filter)) {
			if (job.origin === "shellChild") this.manager.retireShellJob(job.id, job.generation);
		}
	}

	/** Transfer only after the daemon acknowledged this exact pid. Never signal that unit again. */
	prepareAdoption(pid: number, filter: AsyncJobFilter): (() => string | undefined) | undefined {
		const shells = [...this.#published.keys(), ...this.#launches.keys()];
		// The mirror of held externals lags the host's; ancestry also covers the processes no shell holds.
		if (
			shells.some(shell => shell.contained && shell.heldProcesses().some(p => p.pid === pid)) ||
			runsInSandboxHost(pid)
		)
			throw new ToolError(`pid ${pid} runs inside the OS sandbox; services cannot run there`);
		for (const job of this.manager.getRunningJobs()) {
			if (job.origin !== "shellChild" || !job.process?.pids().includes(pid)) continue;
			if (job.ownerId !== filter.ownerId) throw new ToolError(`pid ${pid} belongs to another agent's shell job`);
			if (job.process.adoptablePid !== pid)
				throw new ToolError(`pid ${pid} is part of a compound shell job; start the service with name instead`);
			return () => {
				const current = this.manager.getJob(job.id);
				if (
					current?.generation === job.generation &&
					current.status === "running" &&
					current.process?.pids().includes(pid) &&
					this.manager.retireShellJob(job.id, job.generation)
				)
					return job.id;
			};
		}
		// In-call adoption happens before the launcher returns its descriptors.
		for (const [shell, launch] of this.#launches) {
			const held = shell.heldProcesses().find(p => p.pid === pid);
			if (held?.job === undefined) continue;
			if (launch.ownerId !== filter.ownerId) throw new ToolError(`pid ${pid} belongs to another agent's shell job`);
			const token = held.job;
			return () => {
				const published = this.#published.get(shell)?.get(token);
				const job = published && this.manager.getJob(published.id);
				if (!job) shell.releaseJob(token);
				else if (this.manager.retireShellJob(job.id, job.generation)) return job.id;
			};
		}
		return undefined;
	}
}

const kController = Symbol("manager.shellJobs");
export function shellJobController(
	manager: AsyncJobManagerApi & { [kController]?: ShellJobController },
): ShellJobController {
	return (manager[kController] ??= new ShellJobController(manager));
}
