/**
 * Runs `tab.run` code in-process for backends without a tab worker (cmux, Tern): their tabs are thin RPC facades, so
 * user code executes in a `JsRuntime` of this process with the backend's `tab`/`page`/`browser` facades in scope.
 * Guest promise rejections are attributed to the run whose guest file appears in their stack.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { JsRuntime, type RuntimeHooks } from "../../eval/js/shared/runtime";
import { callSessionTool } from "../../eval/js/tool-bridge";
import type { ToolCallOrigin } from "../context";
import type { ToolSession } from "../index";
import {
	bindRunFacade,
	isBrowserRunOwnedRejection,
	markBrowserRunRejection,
	observeBrowserRunPromise,
	resolvePredicateTimeout,
	type WaitPredicateOptions,
	waitForRun,
	withBrowserPromiseCombinatorTracking,
} from "../run-scope";
import { ToolAbortError, ToolError, throwIfAborted } from "../tool-errors";
import { cloneSafe, describeThrown, RunOutput } from "./run-output";
import { materializeTabCallArgs, type ParsedTabCall, parseTabCall, type TabCallStep } from "./tab-call";
import type { RunResultOk, ScreenshotResult, SessionSnapshot } from "./tab-protocol";

/** What a tab facade may use while one run is active. */
export interface InProcessRunContext {
	session: SessionSnapshot;
	/** Displays the run produces. */
	output: RunOutput;
	/** Screenshots the run saved. */
	screenshots: ScreenshotResult[];
	/** Aborts when the run ends, times out or is cancelled. */
	signal: AbortSignal;
	/** The run's budget. */
	timeoutMs: number;
	/** The run's absolute deadline in milliseconds since the epoch. */
	deadline: number;
}

/** A backend tab whose `run` code executes in this process. */
export interface InProcessRunTab {
	/** Guest file-name prefix naming the backend in stacks (`cmux-run`, `tern-run`). */
	readonly runLabel: string;
	/** The `page` and `browser` facades in scope. */
	readonly page: object;
	readonly browser: object;
	/** Fatal renderer failure requiring close/reopen, when the backend tracks one. */
	readonly rendererFailure?: Error;
	/** The tab's JavaScript runtime (created once per tab). */
	ensureRuntime(session: SessionSnapshot): JsRuntime;
	/** Publish the active run to the facades. */
	setRunContext(context: InProcessRunContext): void;
	/** Forget finished run `context`; a later run's context stays (a run can end after its call gave up on it). */
	clearRunContext(context: InProcessRunContext): void;
	/** Dispose the tab's runtime, so a run that never settled stops holding this process's realm. */
	discardRuntime(): void;
}

/** Inputs of {@link callInProcessTab}: an allowlisted tab helper or handle call chain (`action: "call"`). */
export interface CallInProcessOptions {
	chain: readonly TabCallStep[];
	timeoutMs: number;
	signal?: AbortSignal;
	/** Session facts for the facades. */
	snapshot: SessionSnapshot;
}

/** Inputs of {@link runInProcessTab}. */
export interface RunInProcessOptions {
	/** The run's JavaScript body. */
	code: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** The calling tool session (host tool calls). */
	session: ToolSession;
	/** Where the run's host tool calls come from. */
	origin?: ToolCallOrigin;
	/** Session facts for the facades. */
	snapshot: SessionSnapshot;
	/** Managed tab name, used in diagnostics when a run times out waiting for the shared JS realm. */
	tabName?: string;
}

interface ActiveRun {
	filename: string;
	floatingRejections: unknown[];
}

const RECENT_RUN_FILES_MAX = 256;
const activeRuns = new Map<string, ActiveRun>();
const recentRunFiles = new Set<string>();

/** The name appearing last in `stack` (the innermost guest frame), if any. */
function lastInStack(stack: string, names: Iterable<string>): string | undefined {
	let found: string | undefined;
	let foundIndex = -1;
	for (const name of names) {
		const index = stack.lastIndexOf(name);
		if (index > foundIndex) {
			foundIndex = index;
			found = name;
		}
	}
	return found;
}

function consumeRunRejection(reason: unknown): boolean {
	// In-process runs execute guest JS in the shared main-process realm (TTS/STT/MCP and other subsystems live here
	// too), so only a guest-file stack frame can safely attribute a rejection. A stackless or non-run-stack reason is
	// indistinguishable from a subsystem failure and keeps the default fatal path.
	const stack = reason instanceof Error && typeof reason.stack === "string" ? reason.stack : undefined;
	if (!stack) return false;
	const owner = lastInStack(stack, activeRuns.keys());
	if (owner) {
		activeRuns.get(owner)!.floatingRejections.push(reason);
		return true;
	}
	const recent = lastInStack(stack, recentRunFiles);
	if (!recent) return false;
	logger.warn("Unhandled rejection from a finished in-process browser run (missing await?)", {
		filename: recent,
		error: reason,
	});
	return true;
}

function rememberRunFile(filename: string): void {
	recentRunFiles.delete(filename);
	recentRunFiles.add(filename);
	if (recentRunFiles.size > RECENT_RUN_FILES_MAX) recentRunFiles.delete(recentRunFiles.values().next().value!);
}

postmortem.interceptUnhandledRejections(consumeRunRejection);

/**
 * Every in-process `tab.run` executes in this process's one realm, where only one `JsRuntime` may run at a time:
 * runs of different tabs (`Promise.all` over tabs, parallel subagents) take turns here instead of failing. Direct
 * helper calls (`callInProcessTab`) bypass `JsRuntime` and therefore never enter this queue.
 */
let runQueueTail: Promise<void> = Promise.resolve();
/** A nested run cannot wait for the caller's turn to end, but detached work from an ended run can. */
const insideRun = new AsyncLocalStorage<AbortSignal>();

interface ActiveRunHolder {
	tabName?: string;
	agentId?: string;
	startedAt: number;
}

/** The `tab.run` currently holding this process's shared `JsRuntime` realm, if any. */
let activeRunHolder: ActiveRunHolder | undefined;

/** Queue for a turn: `ready` settles when every earlier run has finished; call `release` when this one has. */
function queueRunTurn(): { ready: Promise<void>; release: () => void } {
	const parentSignal = insideRun.getStore();
	if (parentSignal && !parentSignal.aborted) return { ready: Promise.resolve(), release: () => {} };
	const previous = runQueueTail;
	const turn = Promise.withResolvers<void>();
	runQueueTail = previous.then(() => turn.promise);
	return { ready: previous, release: () => turn.resolve() };
}

function formatQueueTimeoutMessage(tabName: string | undefined, timeoutMs: number, holder?: ActiveRunHolder): string {
	const base = `Browser code execution timed out after ${timeoutMs}ms before starting`;
	if (!holder) return `${base} while waiting for another in-process tab.run() to finish`;
	const target = tabName ? ` on tab ${JSON.stringify(tabName)}` : "";
	const blockerTab = holder.tabName ? `tab ${JSON.stringify(holder.tabName)}` : "another tab";
	const blockerAgent = holder.agentId ? `, agent ${JSON.stringify(holder.agentId)}` : "";
	const elapsedSeconds = Math.max(0, Math.round((Date.now() - holder.startedAt) / 1000));
	return (
		`${base}${target}: waited for an in-process tab.run() on ${blockerTab}` +
		` (running ${elapsedSeconds}s${blockerAgent}) to finish. ` +
		`Direct tab helper calls (tab.goto, tab.click, tab.evaluate, ...) do not wait on this queue.`
	);
}

interface InProcessBudget {
	deadline: number;
	signal: AbortSignal;
	cancelRejection: Promise<never>;
	endRun: () => void;
	dispose: () => void;
}

function createInProcessBudget(
	timeoutMs: number,
	outerSignal: AbortSignal | undefined,
	timeoutError: () => ToolError,
): InProcessBudget {
	const deadline = Date.now() + timeoutMs;
	const runAc = new AbortController();
	// A plain timer, not `AbortSignal.timeout`: under Bun that signal's timer may never fire while the run awaits a
	// promise that never settles (see `raceWithTimeout` in the tab supervisor), which would hold the tab busy.
	const timeoutAc = new AbortController();
	const timeoutTimer = setTimeout(() => timeoutAc.abort(), timeoutMs);
	const signal = AbortSignal.any(
		outerSignal ? [timeoutAc.signal, outerSignal, runAc.signal] : [timeoutAc.signal, runAc.signal],
	);
	const runEndedError = postmortem.markExpectedCleanupError(new ToolAbortError("Browser run ended"));
	const { promise: cancelRejection, reject } = Promise.withResolvers<never>();
	// If setup throws while `signal` is already aborted, `Promise.race` never attaches a handler to this promise;
	// keep its armed rejection from surfacing as an unhandled rejection — the postmortem-fatal path this guards.
	cancelRejection.catch(() => {});
	const onAbort = (): void => {
		if (timeoutAc.signal.aborted) reject(timeoutError());
		else if (signal.reason instanceof ToolAbortError) reject(signal.reason);
		else reject(new ToolAbortError(undefined, { cause: signal.reason }));
	};
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	const endRun = (): void => runAc.abort(runEndedError);
	return {
		deadline,
		signal,
		cancelRejection,
		endRun,
		dispose: () => {
			clearTimeout(timeoutTimer);
			signal.removeEventListener("abort", onAbort);
			endRun();
		},
	};
}

async function invokeMethod(
	target: object,
	step: TabCallStep,
	targetLabel: string,
	args = materializeTabCallArgs(step),
): Promise<unknown> {
	const fn = Reflect.get(target, step.method, target);
	if (typeof fn !== "function") throw new TypeError(`${targetLabel}.${step.method} is not a function`);
	return await Reflect.apply(fn, target, args);
}

async function executeTabCall(runTab: InProcessRunTab, parsed: ParsedTabCall, signal: AbortSignal): Promise<unknown> {
	if (parsed.kind === "value") return await invokeMethod(runTab, parsed.step, "tab");
	if (parsed.kind === "presence") return (await invokeMethod(runTab, parsed.step, "tab")) !== null;
	const handle = await invokeMethod(runTab, parsed.handle, "tab");
	const handleLabel = `tab.${parsed.handle.method}()`;
	if (!handle || typeof handle !== "object") throw new TypeError(`${handleLabel} did not return a handle`);
	const args = materializeTabCallArgs(parsed.step, !parsed.isFrame);
	return await invokeMethod(bindRunFacade(handle, signal), parsed.step, handleLabel, args);
}

/**
 * Invoke an allowlisted helper call chain (`action: "call"`) directly on `tab`, without `JsRuntime` or the
 * process-wide `tab.run` queue. Concurrent helper calls on different tabs run in parallel even while another tab
 * holds the shared JS realm.
 */
export async function callInProcessTab(tab: InProcessRunTab, opts: CallInProcessOptions): Promise<RunResultOk> {
	const parsed = parseTabCall(opts.chain);
	if (tab.rendererFailure) throw tab.rendererFailure;
	// As a worker's timeout does: name the helper, without its arguments (an evaluate's whole source).
	const stalled =
		parsed.kind === "handle"
			? `tab.${parsed.handle.method}(…).${parsed.step.method}()`
			: `tab.${parsed.step.method}()`;
	const budget = createInProcessBudget(
		opts.timeoutMs,
		opts.signal,
		() => new ToolError(`Browser code execution timed out after ${opts.timeoutMs}ms (stalled on ${stalled})`),
	);
	const { signal, deadline } = budget;
	const runContext: InProcessRunContext = {
		session: opts.snapshot,
		output: new RunOutput(),
		screenshots: [],
		signal,
		timeoutMs: opts.timeoutMs,
		deadline,
	};
	tab.setRunContext(runContext);
	try {
		throwIfAborted(signal);
		const executing = executeTabCall(bindRunFacade(tab, signal), parsed, signal);
		// If `cancelRejection` wins (timeout or tab close), a later backend rejection must not escape unhandled.
		executing.catch(() => undefined);
		const returnValue = await Promise.race([executing, budget.cancelRejection]);
		const { output, screenshots } = runContext;
		return { displays: output.finish(), returnValue: cloneSafe(returnValue), screenshots };
	} finally {
		budget.dispose();
		tab.clearRunContext(runContext);
	}
}

/** Run `opts.code` against `tab`'s facades in this process. */
export async function runInProcessTab(tab: InProcessRunTab, opts: RunInProcessOptions): Promise<RunResultOk> {
	let started = false;
	const budget = createInProcessBudget(
		opts.timeoutMs,
		opts.signal,
		() =>
			new ToolError(
				started
					? `Browser code execution timed out after ${opts.timeoutMs}ms`
					: formatQueueTimeoutMessage(opts.tabName, opts.timeoutMs, activeRunHolder),
			),
	);
	const { signal, cancelRejection } = budget;
	const output = new RunOutput();
	const screenshots: ScreenshotResult[] = [];
	const runId = crypto.randomUUID();
	const filename = `${tab.runLabel}-${runId}.js`;
	const activeRun: ActiveRun = { filename, floatingRejections: [] };
	activeRuns.set(filename, activeRun);
	let runContext: InProcessRunContext | undefined;

	const rejectionOwner = {};
	const { promise: floatingFailure, reject: rejectFloatingFailure } = Promise.withResolvers<never>();
	floatingFailure.catch(() => {});
	let runActive = true;
	let hasFloatingFailure = false;
	const recordFloatingFailure = (reason: unknown): void => {
		if (hasFloatingFailure || postmortem.isExpectedCleanupError(reason)) return;
		const message = describeThrown(reason);
		if (!runActive) {
			logger.warn("Unhandled rejection after browser run ended", { runId, error: message });
			return;
		}
		hasFloatingFailure = true;
		const error = new Error(`Unhandled rejection (missing await?): ${message}`, { cause: reason });
		if (reason instanceof Error) error.name = reason.name;
		rejectFloatingFailure(error);
	};
	const uninstallRejectionInterceptor = postmortem.interceptUnhandledRejections(reason => {
		if (!isBrowserRunOwnedRejection(reason, rejectionOwner, filename)) return false;
		recordFloatingFailure(reason);
		return true;
	});
	const bind = <T extends object>(facade: T): T =>
		bindRunFacade(facade, signal, rejectionOwner, recordFloatingFailure);

	const turn = queueRunTurn();
	let holder: ActiveRunHolder | undefined;
	let prevHolder: ActiveRunHolder | undefined;
	try {
		// The wait for this run's turn counts against its budget; a cancel or timeout ends it.
		await Promise.race([turn.ready, cancelRejection]);
		started = true;
		holder = { tabName: opts.tabName, agentId: opts.session.getAgentId?.() ?? undefined, startedAt: Date.now() };
		prevHolder = activeRunHolder;
		activeRunHolder = holder;
		const remainingMs = Math.max(1, budget.deadline - Date.now());
		runContext = {
			session: opts.snapshot,
			output,
			screenshots,
			signal,
			timeoutMs: remainingMs,
			deadline: budget.deadline,
		};
		tab.setRunContext(runContext);

		const runtime = tab.ensureRuntime(opts.snapshot);
		// setCwd is non-exclusive; setRunScope/run still assert same-realm ownership. Keep both inside try so a
		// concurrent in-process eval/browser run surfaces as a rejected promise, never an unhandled rejection.
		runtime.setCwd(opts.snapshot.cwd);
		runtime.setRunScope({
			page: bind(tab.page),
			browser: bind(tab.browser),
			tab: bind(tab),
			assert: (cond: unknown, text?: string): void => {
				if (!cond) throw new ToolError(text ?? "Assertion failed");
			},
			wait: (msOrPredicate: number | (() => unknown), waitOpts?: WaitPredicateOptions): Promise<unknown> =>
				observeBrowserRunPromise(
					waitForRun(
						msOrPredicate,
						signal,
						typeof msOrPredicate === "number"
							? waitOpts
							: {
									timeout: resolvePredicateTimeout(remainingMs, waitOpts?.timeout),
									interval: waitOpts?.interval,
								},
					).catch(error => {
						throw markBrowserRunRejection(error, rejectionOwner);
					}),
					rejectionOwner,
					recordFloatingFailure,
				),
		});

		const hooks: RuntimeHooks = {
			onText: chunk => {
				throwIfAborted(signal);
				output.pushText(chunk);
				logger.debug(chunk.replace(/\n$/, ""));
			},
			onDisplay: displayed => {
				throwIfAborted(signal);
				output.pushDisplay(displayed);
			},
			callTool: (name, args) => {
				throwIfAborted(signal);
				return callSessionTool(name, args, { session: opts.session, origin: opts.origin, signal });
			},
		};
		// Awaited backend/tool calls observe the abort signal, but a synchronous infinite loop cannot be interrupted.
		let returnValue: unknown;
		let runError: unknown;
		let runFailed = false;
		let runSettled = false;
		let running: Promise<unknown> | undefined;
		const settled = (): void => {
			runSettled = true;
		};
		try {
			returnValue = await withBrowserPromiseCombinatorTracking(rejectionOwner, recordFloatingFailure, async () => {
				running = insideRun.run(signal, () =>
					runtime.run(opts.code, filename, hooks, { runId, cwd: opts.snapshot.cwd }),
				);
				running.then(settled, settled);
				return await Promise.race([running, cancelRejection, floatingFailure]);
			});
		} catch (error) {
			runFailed = true;
			runError = error;
		} finally {
			// Abandoned code still holds the realm and its output bindings until its runtime is disposed.
			if (running && !runSettled) tab.discardRuntime();
		}
		budget.endRun();
		// Let rejection callbacks run while this run can still own guest-created promises.
		await Bun.sleep(0);
		if (hasFloatingFailure && !runFailed) await floatingFailure;
		if (runFailed) {
			for (const reason of activeRun.floatingRejections) {
				logger.warn("Unhandled rejection accompanied a failed in-process browser run", { filename, error: reason });
			}
			throw runError instanceof Error ? runError : new Error(describeThrown(runError), { cause: runError });
		}
		if (activeRun.floatingRejections.length > 0) {
			const messages = activeRun.floatingRejections.map(describeThrown);
			throw new ToolError(`Unhandled rejection (missing await?): ${messages.join("\n[unhandled rejection] ")}`, {
				rejections: activeRun.floatingRejections,
			});
		}
		return { displays: output.finish(), returnValue: cloneSafe(returnValue), screenshots };
	} finally {
		if (holder && activeRunHolder === holder) activeRunHolder = prevHolder;
		turn.release();
		runActive = false;
		uninstallRejectionInterceptor();
		budget.dispose();
		activeRuns.delete(filename);
		rememberRunFile(filename);
		if (runContext) tab.clearRunContext(runContext);
	}
}
