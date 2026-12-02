import { AsyncLocalStorage } from "node:async_hooks";
import * as os from "node:os";
import * as path from "node:path";
import { resolveV8EvalBinary } from "@oh-my-pi/pi-natives/v8-eval";
import { ConcatSink, isRecord, logger, Snowflake, untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { registerOnBoard } from "../../daemon/client";
import type { ToolSession } from "../../tools";
import { ToolError } from "../../tools/tool-errors";
import {
	abortReasonError,
	attachSessionOwner,
	type DisposeByOwnerOptions,
	disposeRetainedSessionsByOwner,
	evalErrorFromPayload,
	evalToErrorPayload,
	formatKernelRestartNotice,
	type SessionOwners,
	trackEvalDeferPhase,
} from "../executor-base";
import { JAVASCRIPT_ORCHESTRATION_EXPORTS, JAVASCRIPT_ORCHESTRATION_PRELUDE } from "../js/shared/prelude";
import { buildEvalTableView } from "../js/shared/runtime";
import type { JsStatusEvent } from "../js/shared/types";
import type { EvalPreludeSource } from "../js/worker-protocol";
import { getEnabledEvalPreludes } from "../preludes";
import { cfgEvalV8MaxHeapMb } from "../settings";
import { updateEvalState } from "../state";
import type { EvalDisplayOutput } from "../types";
import {
	handleV8ToolCall,
	handleV8UrlRead,
	handleV8UrlWrite,
	isValidBoundedV8ImageHeader,
	type V8HostBridgeOptions,
} from "./host-bridge";
import { handleV8LoadModule } from "./module-loader";
import type { V8Inbound, V8Outbound } from "./protocol";

const V8_INIT_TIMEOUT_MS = 10_000;
const V8_CANCEL_GRACE_MS = 250;
const V8_CLOSE_TIMEOUT_MS = 1_000;
const MAX_V8_INBOUND_FRAME_BYTES = 15 * 1024 * 1024;
const MAX_V8_OUTBOUND_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_V8_INFLIGHT_BRIDGE_CALLS = 64;
const MAX_V8_DISPLAY_IMAGES_PER_CELL = 16;
const ALLOWED_GUEST_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const activeV8BridgeSession = new AsyncLocalStorage<string>();
export interface V8RunState {
	signal?: AbortSignal;
	parentToolCallId?: string;
	onText?: (chunk: string) => void;
	onDisplay?: (output: EvalDisplayOutput) => void;
	onReply?: (text: string) => void;
}

interface PendingV8Run {
	runId: string;
	runState: V8RunState;
	toolSession?: ToolSession;
	cellTimeoutMs?: number;
	resolve(): void;
	reject(error: Error): void;
	toolCalls: Map<string, AbortController>;
	toolCallsDrained?: PromiseWithResolvers<void>;
	deferDepth: number;
	deferDrained?: PromiseWithResolvers<void>;
	nativeDone: boolean;
	nativeDoneWaiter?: PromiseWithResolvers<void>;
	aborted: boolean;
	heldResult?: Extract<V8Outbound, { type: "Result" }>;
	settled: boolean;
	modelCallBudget: { used: number };
	imageCount: number;
}

interface V8Session {
	sessionKey: string;
	sessionId: string;
	kernelId: string;
	proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	state: "alive" | "closing" | "dead";
	retiring: boolean;
	killPromise?: Promise<void>;
	stateSessions: Set<ToolSession>;
	pending: Map<string, PendingV8Run>;
	runTail: Promise<void>;
	ownerIds: Set<string>;
	hasFallbackOwner: boolean;
	ready: PromiseWithResolvers<void>;
	closed: PromiseWithResolvers<boolean>;
	stderrLines: string[];
	boardDispose: () => void;
	lastPreludeSignature?: string;
}
interface StartingV8Session extends SessionOwners {
	sessionId: string;
	promise: Promise<V8Session>;
}

const sessions = new Map<string, V8Session>();
const startingSessions = new Map<string, StartingV8Session>();
const resettingSessions = new Map<string, Promise<void>>();
const lostSessions = new Map<string, Set<string>>();

export function hasLiveV8Isolate(sessionKey: string): boolean {
	const session = sessions.get(sessionKey);
	return session?.state === "alive" && !session.retiring;
}

export async function executeInV8Isolate(options: {
	sessionKey: string;
	sessionId?: string;
	ownerId?: string;
	session: ToolSession;
	reset?: boolean;
	code: string;
	filename: string;
	suppressFinalExpr?: boolean;
	emitCompletionValue?: boolean;
	timeoutMs?: number;
	runState: V8RunState;
}): Promise<void> {
	const { sessionKey, sessionId = sessionKey } = options;
	if (activeV8BridgeSession.getStore() === sessionKey) {
		throw new ToolError("Nested language: 'v8' calls on the same session are not supported.");
	}
	const inFlightReset = resettingSessions.get(sessionKey);
	if (inFlightReset) {
		await inFlightReset.catch(() => undefined);
	} else if (options.reset) {
		const resetPromise = resetV8Isolate(sessionKey).then(() => undefined);
		resettingSessions.set(sessionKey, resetPromise);
		try {
			await resetPromise;
		} finally {
			resettingSessions.delete(sessionKey);
		}
	}

	const session = await acquireV8Session(sessionKey, sessionId, options.session, options.timeoutMs, options.ownerId);
	if (!options.reset && lostSessions.delete(sessionKey)) {
		options.runState.onText?.(`${formatKernelRestartNotice("V8 isolate")}\n`);
	}
	const prevTail = session.runTail.catch(() => undefined);
	const { promise: currentRun, resolve: releaseRun } = Promise.withResolvers<void>();
	session.runTail = Promise.allSettled([prevTail, currentRun]).then(() => undefined);
	try {
		await raceAbort(prevTail, options.runState.signal, "V8 execution aborted while queued");
		if (session.state !== "alive" || session.retiring) {
			throw new ToolError("V8 isolate exited before starting cell");
		}
		await runOnce(session, options);
	} finally {
		releaseRun();
	}
	if (session.state === "alive" && !session.retiring && path.isAbsolute(options.filename)) {
		updateEvalState(options.session, {
			language: "v8",
			kernelId: session.kernelId,
			alive: true,
			loadedPath: options.filename,
		});
	}
}

export async function resetV8Isolate(sessionKey: string): Promise<void> {
	lostSessions.delete(sessionKey);
	const session = sessions.get(sessionKey) ?? (await startingSessions.get(sessionKey)?.promise.catch(() => undefined));
	if (!session) return;
	sessions.delete(sessionKey);
	await killV8Session(session, new ToolError("V8 isolate reset"), { force: false });
}

export async function disposeV8IsolatesByOwner(ownerId: string, options?: DisposeByOwnerOptions): Promise<void> {
	await disposeRetainedSessionsByOwner(
		{ sessions, startingSessions, lostSessions },
		ownerId,
		session => killV8Session(session, new ToolError("V8 isolate disposed"), { force: false }),
		options,
	);
}

export async function smokeTestV8EvalProcess(): Promise<void> {
	const binPath = resolveV8EvalBinary();
	if (!binPath) return;

	const session = spawnV8Session("smoke", 32);
	try {
		await withTimeout(session.ready.promise, V8_INIT_TIMEOUT_MS, "Timed out waiting for omp-v8-eval ready");
		let output = "";
		await withTimeout(
			runOnce(session, {
				code: "print(JSON.stringify({ bun: typeof Bun, proc: typeof process, fetch: typeof fetch, sum: 40 + 2 }))",
				filename: "smoke.js",
				runState: {
					onText: chunk => {
						output += chunk;
					},
				},
			}),
			V8_INIT_TIMEOUT_MS,
			"Timed out running omp-v8-eval smoke cell",
		);
		const parsed: unknown = JSON.parse(output.trim().split("\n").at(-1) ?? "null");
		if (
			!isRecord(parsed) ||
			parsed.bun !== "undefined" ||
			parsed.proc !== "undefined" ||
			parsed.fetch !== "undefined" ||
			parsed.sum !== 42
		) {
			throw new Error(`V8 eval smoke probe unexpected result: ${output}`);
		}
	} finally {
		await killV8Session(session, new ToolError("V8 smoke finished"), { force: true });
	}
}

async function acquireV8Session(
	sessionKey: string,
	sessionId: string,
	toolSession: ToolSession,
	timeoutMs: number | undefined,
	ownerId: string | undefined,
): Promise<V8Session> {
	const existing = sessions.get(sessionKey);
	if (existing && existing.state === "alive") {
		attachSessionOwner(existing, sessionId, ownerId);
		markV8SessionAlive(existing, toolSession);
		return existing;
	}

	let starting = startingSessions.get(sessionKey);
	if (!starting) {
		const maxHeapMb = Math.max(16, Math.min(2048, Math.trunc(cfgEvalV8MaxHeapMb.get(toolSession.settings) || 256)));
		const entry: StartingV8Session = {
			sessionId,
			ownerIds: new Set(),
			hasFallbackOwner: false,
			promise: undefined as unknown as Promise<V8Session>,
		};
		entry.promise = (async (): Promise<V8Session> => {
			const session = await startV8Session(sessionKey, sessionId, maxHeapMb, timeoutMs);
			session.ownerIds = new Set(entry.ownerIds);
			session.hasFallbackOwner = entry.hasFallbackOwner;
			if (startingSessions.get(sessionKey) === entry && session.state === "alive") {
				sessions.set(sessionKey, session);
			} else {
				await killV8Session(session, new ToolError("V8 isolate disposed before ready"), { force: false });
			}
			return session;
		})();
		starting = entry;
		startingSessions.set(sessionKey, entry);
		void entry.promise
			.catch(() => undefined)
			.finally(() => {
				if (startingSessions.get(sessionKey) === entry) startingSessions.delete(sessionKey);
			});
	}
	attachSessionOwner(starting, sessionId, ownerId);
	const session = await starting.promise;
	attachSessionOwner(session, sessionId, ownerId);
	if (session.state !== "alive") {
		throw new ToolError("V8 isolate exited before starting cell");
	}
	markV8SessionAlive(session, toolSession);
	return session;
}

async function startV8Session(
	sessionKey: string,
	sessionId: string,
	maxHeapMb: number,
	timeoutMs: number | undefined,
): Promise<V8Session> {
	const session = spawnV8Session(sessionKey, maxHeapMb, sessionId);
	const initTimeout = Math.max(V8_INIT_TIMEOUT_MS, timeoutMs ?? 0);
	try {
		await withTimeout(session.ready.promise, initTimeout, "Timed out waiting for V8 isolate to initialize");
		return session;
	} catch (error) {
		await killV8Session(session, error instanceof Error ? error : new Error(String(error)), { force: true });
		throw error;
	}
}

function spawnV8Session(sessionKey: string, maxHeapMb: number, sessionId = sessionKey): V8Session {
	const binPath = resolveV8EvalBinary();
	if (!binPath) {
		throw new ToolError("Sandboxed V8 eval binary (omp_v8_eval) is not available on this platform.");
	}

	const proc = Bun.spawn([binPath, "--max-heap-mb", String(maxHeapMb)], {
		cwd: os.tmpdir(),
		env: {},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});

	const ready = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<boolean>();

	const board = registerOnBoard({
		kind: "external",
		scope: { kind: "session", id: sessionId || `process-${process.pid}` },
		key: `v8-eval:${proc.pid}`,
		label: "v8 eval",
		pid: proc.pid,
	});

	const session: V8Session = {
		sessionKey,
		sessionId,
		kernelId: `v8-${Snowflake.next()}`,
		proc,
		state: "alive",
		retiring: false,
		stateSessions: new Set(),
		pending: new Map(),
		runTail: Promise.resolve(),
		ownerIds: new Set(),
		hasFallbackOwner: false,
		ready,
		closed,
		stderrLines: [],
		boardDispose: () => board.dispose(),
	};
	const stdoutDone = pumpV8Stdout(session);
	const stderrDone = pumpV8Stderr(session);
	void proc.exited.then(async exitCode => {
		board.dispose();
		await Promise.allSettled([stdoutDone, stderrDone]);
		session.closed.resolve(exitCode === 0);
		if (session.state !== "dead") {
			const detail = session.stderrLines.slice(-6).join("\n").trim();
			const reason = detail
				? `V8 isolate exited unexpectedly (code ${exitCode}): ${detail}`
				: `V8 isolate exited unexpectedly (code ${exitCode}; possible out-of-memory); state cleared`;
			const err = new ToolError(reason);
			session.ready.reject(err);
			await killV8SessionFor(session, err, { force: true });
		}
	});

	return session;
}

async function pumpV8Stdout(session: V8Session): Promise<void> {
	const reader = (session.proc.stdout as ReadableStream<Uint8Array>).getReader();
	const buffer = new ConcatSink();
	const decoder = new TextDecoder();
	let bufferedBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			let pos = 0;
			while (pos < value.length) {
				const nl = value.indexOf(0x0a, pos);
				if (nl === -1) {
					const rem = value.length - pos;
					if (bufferedBytes + rem > MAX_V8_OUTBOUND_FRAME_BYTES) {
						throw new ToolError("V8 isolate outbound frame exceeded 16 MiB limit");
					}
					buffer.append(value.subarray(pos));
					bufferedBytes += rem;
					break;
				}
				const segLen = nl - pos;
				if (bufferedBytes + segLen > MAX_V8_OUTBOUND_FRAME_BYTES) {
					throw new ToolError("V8 isolate outbound frame exceeded 16 MiB limit");
				}
				let lineBytes: Uint8Array;
				if (bufferedBytes === 0) {
					lineBytes = value.subarray(pos, nl);
				} else {
					buffer.append(value.subarray(pos, nl));
					lineBytes = buffer.flush()!;
				}
				pos = nl + 1;
				if (lineBytes.length > 0) {
					const msg = JSON.parse(decoder.decode(lineBytes)) as V8Outbound;
					handleV8Message(session, msg);
				}
				if (bufferedBytes > 0) {
					buffer.clear();
					bufferedBytes = 0;
				}
			}
		}
		if (bufferedBytes > 0) {
			const tail = buffer.flush();
			buffer.clear();
			if (tail && tail.length > 0) {
				const msg = JSON.parse(decoder.decode(tail)) as V8Outbound;
				handleV8Message(session, msg);
			}
		}
	} catch (error) {
		if (session.state === "alive") {
			const err = new ToolError(
				`V8 isolate protocol stream failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			session.ready.reject(err);
			await killV8SessionFor(session, err, { force: true });
		}
	} finally {
		reader.releaseLock();
	}
}

const MAX_V8_STDERR_BYTES = 32 * 1024;
const MAX_V8_STDERR_LINES = 30;

async function pumpV8Stderr(session: V8Session): Promise<void> {
	const reader = session.proc.stderr.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	let totalBytes = 0;
	const pushLine = (line: string): void => {
		const trimmed = line.trim();
		if (!trimmed) return;
		session.stderrLines.push(trimmed.length > 1024 ? `${trimmed.slice(0, 1024)}...` : trimmed);
		if (session.stderrLines.length > MAX_V8_STDERR_LINES) session.stderrLines.shift();
	};
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			if (totalBytes >= MAX_V8_STDERR_BYTES) continue;
			const take = Math.min(value.byteLength, MAX_V8_STDERR_BYTES - totalBytes);
			totalBytes += take;
			pending += decoder.decode(value.subarray(0, take), { stream: true });
			let idx = pending.indexOf("\n");
			while (idx !== -1) {
				pushLine(pending.slice(0, idx));
				pending = pending.slice(idx + 1);
				idx = pending.indexOf("\n");
			}
		}
		pending += decoder.decode();
		if (pending.length > 0) pushLine(pending);
	} catch {
		// Best-effort stderr capture only.
	} finally {
		reader.releaseLock();
	}
}

const EXPECTED_V8_PROTOCOL_VERSION = 1;

function handleV8Message(session: V8Session, msg: V8Outbound): void {
	switch (msg.type) {
		case "Ready":
			if (msg.protocol_version !== EXPECTED_V8_PROTOCOL_VERSION || msg.sandboxed !== true) {
				const err = new ToolError(
					`Refusing V8 helper handshake (protocolVersion=${String(msg.protocol_version)}, sandboxed=${String(msg.sandboxed)})`,
				);
				session.ready.reject(err);
				try {
					session.proc.kill("SIGKILL");
				} catch {
					// Best-effort termination only.
				}
				return;
			}
			session.ready.resolve();
			return;
		case "Closed":
			if (sessions.get(session.sessionKey) === session) {
				sessions.delete(session.sessionKey);
				lostSessions.set(session.sessionKey, new Set(session.ownerIds));
			}
			session.retiring = true;
			for (const toolSession of session.stateSessions) {
				updateEvalState(toolSession, { language: "v8", kernelId: session.kernelId, alive: false });
			}
			session.closed.resolve(true);
			return;
		case "Text": {
			if (typeof msg.chunk !== "string") return;
			const pending = session.pending.get(msg.run_id);
			pending?.runState.onText?.(msg.chunk);
			return;
		}
		case "Image": {
			const pending = session.pending.get(msg.run_id);
			if (!pending || pending.imageCount >= MAX_V8_DISPLAY_IMAGES_PER_CELL) return;
			const sanitized = sanitizeGuestImage(msg.data, msg.mime_type);
			if (sanitized) {
				pending.imageCount += 1;
				pending.runState.onDisplay?.(sanitized);
			}
			return;
		}
		case "Table": {
			const pending = session.pending.get(msg.run_id);
			if (!pending) return;
			const rendered = renderGuestTable(msg.heads, msg.rows);
			if (!rendered) return;
			pending.runState.onText?.(rendered.text);
			pending.runState.onDisplay?.(rendered.output);
			return;
		}
		case "JsonView": {
			const pending = session.pending.get(msg.run_id);
			if (!pending || typeof msg.text !== "string") return;
			pending.runState.onDisplay?.({ type: "view", text: msg.text, view: { kind: "json", value: msg.value } });
			return;
		}
		case "Status": {
			const pending = session.pending.get(msg.run_id);
			if (!pending || typeof msg.text !== "string") return;
			if (msg.op === "log") {
				pending.runState.onDisplay?.({ type: "status", event: { op: "log", message: msg.text } });
			} else if (msg.op === "phase") {
				pending.runState.onDisplay?.({ type: "status", event: { op: "phase", title: msg.text } });
			}
			return;
		}
		case "BridgeCall":
			void dispatchBridgeRequest(session, msg.id, msg.run_id, bridgeOptions => {
				switch (msg.op) {
					case "Tool":
						return handleV8ToolCall(msg.name, msg.args, bridgeOptions);
					case "Read":
						return handleV8UrlRead(msg.path, msg.options, bridgeOptions);
					case "Write":
						return handleV8UrlWrite(msg.path, msg.data, msg.encoding, bridgeOptions);
					case "LoadModule":
						return handleV8LoadModule(msg.specifier, msg.referrer, bridgeOptions);
				}
			});
			return;
		case "Result":
			settlePending(session, msg);
			return;
	}
}

async function dispatchBridgeRequest(
	session: V8Session,
	callId: string,
	runId: string,
	executor: (options: V8HostBridgeOptions) => Promise<unknown>,
): Promise<void> {
	const pending = session.pending.get(runId);
	if (!pending || !pending.toolSession || session.state === "dead") {
		sendToV8(session, { type: "ToolReply", id: callId, ok: false, error: { message: "Run no longer active" } });
		return;
	}
	if (pending.aborted) {
		sendToV8(session, { type: "ToolReply", id: callId, ok: false, error: { message: "Run was interrupted" } });
		return;
	}
	if (pending.toolCalls.size >= MAX_V8_INFLIGHT_BRIDGE_CALLS) {
		sendToV8(session, {
			type: "ToolReply",
			id: callId,
			ok: false,
			error: v8BridgeErrorPayload(
				new ToolError(`Too many concurrent V8 bridge calls (limit ${MAX_V8_INFLIGHT_BRIDGE_CALLS})`),
			),
		});
		return;
	}

	const ctrl = new AbortController();
	pending.toolCalls.set(callId, ctrl);
	try {
		const toolSession = pending.toolSession;
		const value = await activeV8BridgeSession.run(session.sessionKey, () =>
			executor({
				session: toolSession,
				parentToolCallId: pending.runState.parentToolCallId,
				signal: ctrl.signal,
				cellTimeoutMs: pending.cellTimeoutMs,
				onReply: pending.runState.onReply,
				onDisplay: output => pending.runState.onDisplay?.(output),
				emitStatus: (event: JsStatusEvent) => {
					trackEvalDeferPhase(pending, event);
					pending.runState.onDisplay?.({ type: "status", event });
				},
				modelCallBudget: pending.modelCallBudget,
			}),
		);
		writeRawToV8(session, encodeV8Frame({ type: "ToolReply", id: callId, ok: true, value }));
	} catch (error) {
		sendToV8(session, { type: "ToolReply", id: callId, ok: false, error: v8BridgeErrorPayload(error) });
	} finally {
		pending.toolCalls.delete(callId);
		if (pending.toolCalls.size === 0) {
			pending.toolCallsDrained?.resolve();
			pending.toolCallsDrained = undefined;
		}
		const held = pending.heldResult;
		if (held && !pending.settled && !pending.aborted && pending.toolCalls.size === 0) {
			finishPending(pending, held);
		}
	}
}

async function runOnce(
	session: V8Session,
	options: {
		session?: ToolSession;
		code: string;
		filename: string;
		suppressFinalExpr?: boolean;
		emitCompletionValue?: boolean;
		timeoutMs?: number;
		runState: V8RunState;
	},
): Promise<void> {
	const runId = `v8-${crypto.randomUUID()}`;
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const pending: PendingV8Run = {
		runId,
		runState: options.runState,
		toolSession: options.session,
		cellTimeoutMs: options.timeoutMs,
		resolve,
		reject,
		toolCalls: new Map(),
		deferDepth: 0,
		nativeDone: false,
		aborted: false,
		settled: false,
		modelCallBudget: { used: 0 },
		imageCount: 0,
	};
	session.pending.set(runId, pending);

	let abortPromise: Promise<void> | undefined;
	const triggerAbort = (): Promise<void> => {
		if (abortPromise) return abortPromise;
		abortPromise = (async () => {
			if (pending.settled) return;
			pending.aborted = true;
			const error = abortReasonError(options.runState.signal?.reason, "V8 execution aborted");
			for (const ctrl of pending.toolCalls.values()) ctrl.abort(error);
			// Critical host phases (e.g. isolated worktree setup/merge) must finish before settling.
			await drainDeferPhase(pending);
			// Only interrupt/kill the isolate when native execution is still running.
			// If `heldResult` already arrived, the isolate is healthy and idle.
			if (!pending.nativeDone) {
				sendToV8(session, { type: "Cancel", run_id: runId });
				pending.nativeDoneWaiter ??= Promise.withResolvers<void>();
				const nativeSettled = await Promise.race([
					pending.nativeDoneWaiter.promise.then(() => true),
					Bun.sleep(V8_CANCEL_GRACE_MS).then(() => false),
				]);
				if (!nativeSettled && !pending.nativeDone && !pending.settled) {
					await killV8SessionFor(session, error, { force: true });
				}
			}
			await drainPendingToolCalls(pending);
			if (!pending.settled) {
				pending.settled = true;
				pending.heldResult = undefined;
				pending.reject(error);
			}
		})();
		return abortPromise;
	};

	const onAbort = (): void => {
		void triggerAbort();
	};
	if (options.runState.signal?.aborted) {
		pending.aborted = true;
		pending.settled = true;
		reject(abortReasonError(options.runState.signal.reason, "V8 execution aborted"));
	} else {
		options.runState.signal?.addEventListener("abort", onAbort, { once: true });
	}

	try {
		let sentPreludeSignature: string | undefined;
		if (!pending.settled && !pending.aborted) {
			const nextPreludes = options.session ? prepareV8PreludesIfChanged(session, options.session) : undefined;
			writeRawToV8(
				session,
				encodeV8Frame({
					type: "Run",
					run_id: runId,
					code: options.code,
					filename: options.filename,
					suppress_final_expr: options.suppressFinalExpr,
					emit_completion_value: options.emitCompletionValue,
					...(nextPreludes ? { preludes: nextPreludes.preludes } : {}),
				}),
			);
			if (nextPreludes) {
				sentPreludeSignature = nextPreludes.signature;
				session.lastPreludeSignature = nextPreludes.signature;
			}
		}
		try {
			await promise;
		} catch (error) {
			// Conservatively resend preludes on the next cell if the cell that carried them failed.
			if (sentPreludeSignature && session.lastPreludeSignature === sentPreludeSignature) {
				session.lastPreludeSignature = undefined;
			}
			throw error;
		}
	} finally {
		options.runState.signal?.removeEventListener("abort", onAbort);
		session.pending.delete(runId);
	}
}

async function drainDeferPhase(pending: PendingV8Run): Promise<void> {
	if (pending.deferDepth > 0) {
		pending.deferDrained ??= Promise.withResolvers<void>();
		await pending.deferDrained.promise;
	}
}

async function drainPendingToolCalls(pending: PendingV8Run): Promise<void> {
	await drainDeferPhase(pending);
	if (pending.toolCalls.size > 0) {
		pending.toolCallsDrained ??= Promise.withResolvers<void>();
		await Promise.race([pending.toolCallsDrained.promise, Bun.sleep(V8_CLOSE_TIMEOUT_MS)]);
	}
}

const V8_ORCHESTRATION_PRELUDE_SOURCE: EvalPreludeSource = {
	name: "__omp_orchestration__",
	exports: [...JAVASCRIPT_ORCHESTRATION_EXPORTS],
	source: JAVASCRIPT_ORCHESTRATION_PRELUDE,
};

function prepareV8PreludesIfChanged(
	session: V8Session,
	toolSession: ToolSession,
): { preludes: EvalPreludeSource[]; signature: string } | undefined {
	const preludes: EvalPreludeSource[] = [
		V8_ORCHESTRATION_PRELUDE_SOURCE,
		...getEnabledEvalPreludes(toolSession.getEvalPreludes?.() ?? []).map(definition => ({
			name: definition.name,
			exports: [...definition.exports],
			source: definition.javascript,
		})),
	];
	const signature = JSON.stringify(preludes);
	if (session.lastPreludeSignature === signature) return undefined;
	return { preludes, signature };
}

function finishPending(pending: PendingV8Run, msg: Extract<V8Outbound, { type: "Result" }>): void {
	pending.settled = true;
	pending.heldResult = undefined;
	if (msg.ok) {
		pending.resolve();
		return;
	}
	pending.reject(evalErrorFromPayload(msg.error));
}

function settlePending(session: V8Session, msg: Extract<V8Outbound, { type: "Result" }>): void {
	const pending = session.pending.get(msg.run_id);
	if (!pending || pending.settled) return;
	pending.nativeDone = true;
	pending.nativeDoneWaiter?.resolve();
	pending.nativeDoneWaiter = undefined;
	// Once abort has started, `triggerAbort` is the sole settler so a late `ok`
	// frame can never turn an aborted cell into success or cut short tool drain.
	if (pending.aborted) return;
	if (pending.toolCalls.size > 0) {
		pending.heldResult = msg;
		return;
	}
	finishPending(pending, msg);
}
async function killV8SessionFor(session: V8Session, error: Error, options: { force: boolean }): Promise<void> {
	if (sessions.get(session.sessionKey) === session) {
		sessions.delete(session.sessionKey);
		lostSessions.set(session.sessionKey, new Set(session.ownerIds));
	}
	await killV8Session(session, error, options);
}

async function killV8Session(session: V8Session, error: Error, options: { force: boolean }): Promise<void> {
	if (session.killPromise) return await session.killPromise;
	if (session.state === "dead") return;
	const run = (async () => {
		session.state = "closing";
		for (const toolSession of session.stateSessions) {
			updateEvalState(toolSession, { language: "v8", kernelId: session.kernelId, alive: false });
		}
		for (const pending of session.pending.values()) {
			pending.aborted = true;
			for (const ctrl of pending.toolCalls.values()) ctrl.abort(error);
		}

		let closedGracefully = false;
		if (!options.force) {
			sendToV8(session, { type: "Close" });
			closedGracefully = await Promise.race([
				session.closed.promise,
				Bun.sleep(V8_CLOSE_TIMEOUT_MS).then(() => false),
			]);
		}
		session.state = "dead";
		if (!closedGracefully) {
			try {
				session.proc.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
		}
		try {
			await Promise.race([session.proc.exited, Bun.sleep(V8_CLOSE_TIMEOUT_MS)]);
		} catch {
			// Ignore wait errors.
		}
		session.boardDispose();

		const pendingRuns = [...session.pending.values()];
		await Promise.all(pendingRuns.map(pending => drainPendingToolCalls(pending)));
		for (const pending of pendingRuns) {
			if (pending.settled) continue;
			pending.settled = true;
			pending.heldResult = undefined;
			pending.reject(error);
		}
		session.pending.clear();
	})();
	session.killPromise = run;
	await run;
}

function markV8SessionAlive(session: V8Session, toolSession: ToolSession): void {
	if (session.state !== "alive" || session.retiring) return;
	session.stateSessions.add(toolSession);
	updateEvalState(toolSession, {
		language: "v8",
		kernelId: session.kernelId,
		alive: true,
		interpreter: "V8 Isolate",
	});
}

function renderGuestTable(heads: unknown, rawRows: unknown): { text: string; output: EvalDisplayOutput } | undefined {
	if (!Array.isArray(heads) || heads.length === 0 || !heads.every((h): h is string => typeof h === "string")) {
		return undefined;
	}
	if (!Array.isArray(rawRows) || rawRows.length === 0) return undefined;
	const rows: string[][] = [];
	for (const row of rawRows) {
		if (!Array.isArray(row) || row.length !== heads.length || !row.every((c): c is string => typeof c === "string")) {
			return undefined;
		}
		rows.push([...row]);
	}
	return buildEvalTableView(heads, rows);
}

function sanitizeGuestImage(data: unknown, mimeType: unknown): EvalDisplayOutput | undefined {
	if (
		typeof data !== "string" ||
		data.length === 0 ||
		data.length > MAX_V8_OUTBOUND_FRAME_BYTES ||
		typeof mimeType !== "string" ||
		!ALLOWED_GUEST_IMAGE_MIME_TYPES.has(mimeType)
	) {
		return undefined;
	}
	const normalizedBase64 = data.replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalizedBase64) || normalizedBase64.length % 4 !== 0) {
		return undefined;
	}
	const bytes = Buffer.from(normalizedBase64, "base64");
	if (!isValidBoundedV8ImageHeader(bytes, mimeType)) {
		return undefined;
	}
	return { type: "image", data: normalizedBase64, mimeType };
}

function v8BridgeErrorPayload(error: unknown) {
	const payload = evalToErrorPayload(error);
	delete payload.stack;
	return payload;
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallbackMessage: string): Promise<T> {
	try {
		return await untilAborted(signal, () => promise);
	} catch (error) {
		if (signal?.aborted) throw abortReasonError(signal.reason, fallbackMessage);
		throw error;
	}
}

function encodeToolReplyError(id: string, message: string): string {
	return `${JSON.stringify({ type: "ToolReply", id, ok: false, error: { message } })}\n`;
}

function encodeV8Frame(msg: V8Inbound): string {
	let encoded = `${JSON.stringify(msg)}\n`;
	if (Buffer.byteLength(encoded, "utf8") <= MAX_V8_INBOUND_FRAME_BYTES) return encoded;
	if (msg.type === "ToolReply" && !msg.ok) {
		const bounded: V8Inbound = {
			type: "ToolReply",
			id: msg.id,
			ok: false,
			error: {
				...(msg.error.name ? { name: msg.error.name.slice(0, 256) } : {}),
				message: `${msg.error.message.slice(0, 64 * 1024)}... [truncated]`,
			},
		};
		encoded = `${JSON.stringify(bounded)}\n`;
		if (Buffer.byteLength(encoded, "utf8") <= MAX_V8_INBOUND_FRAME_BYTES) return encoded;
		return encodeToolReplyError(msg.id, "Tool error exceeded V8 bridge frame limit");
	}
	throw new ToolError("V8 inbound frame exceeds 15 MiB limit");
}

function writeRawToV8(session: V8Session, payload: string): void {
	if (session.state === "dead") return;
	try {
		const res = session.proc.stdin.write(payload);
		void Promise.resolve(res)
			.then(() => session.proc.stdin.flush())
			.catch(err => {
				logger.debug("v8 isolate stdin write failed", { error: err instanceof Error ? err.message : String(err) });
			});
	} catch (err) {
		logger.debug("v8 isolate stdin write failed", { error: err instanceof Error ? err.message : String(err) });
	}
}

function sendToV8(session: V8Session, msg: V8Inbound): void {
	if (session.state === "dead") return;
	try {
		writeRawToV8(session, encodeV8Frame(msg));
	} catch (err) {
		logger.debug("v8 isolate stdin encode failed", { error: err instanceof Error ? err.message : String(err) });
		if (msg.type === "ToolReply") {
			writeRawToV8(session, encodeToolReplyError(msg.id, "Tool reply could not be encoded for V8 bridge"));
		}
	}
}
