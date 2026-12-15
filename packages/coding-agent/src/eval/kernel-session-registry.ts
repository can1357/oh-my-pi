import * as path from "node:path";

import { logger } from "@oh-my-pi/pi-utils";
import { formatTimeoutNotice } from "../tools/details/bash";
import {
	attachSessionOwner,
	type CancelledErrorClass,
	type DisposeByOwnerOptions,
	getRemainingTimeoutMs,
	isCancellationError,
	isTimedOutCancellation,
	type SessionOwners,
	settleSessionReset,
	waitForPromiseWithCancellation,
} from "./executor-base";

interface KernelSessionRegistryOptions {
	sessionId?: string;
	kernelOwnerId?: string;
	interpreter?: string;
	reset?: boolean;
	signal?: AbortSignal;
	deadlineMs?: number;
	bridge?: unknown;
	bridgeSessionId?: string;
	kernelIdleTtlMs?: number;
}

interface RegistryKernelShutdownResult {
	confirmed?: boolean;
}

interface RegistryKernel {
	isAlive(): boolean;
	shutdown(options?: { timeoutMs: number }): Promise<RegistryKernelShutdownResult>;
}

export interface KernelSession<TKernel extends RegistryKernel> extends SessionOwners {
	sessionKey: string;
	sessionId: string;
	cwd: string;
	kernel: TKernel;
}

interface StartingKernelSession<TSession> extends SessionOwners {
	sessionId: string;
	promise: Promise<TSession>;
}

export interface KernelSessionRegistryContext<
	TKernel extends RegistryKernel,
	TOptions extends KernelSessionRegistryOptions,
	TSession extends KernelSession<TKernel>,
> {
	sessions: Map<string, TSession>;
	startKernel: (cwd: string, options: TOptions) => Promise<TKernel>;
	replaceSessionKernel: (session: TSession, cwd: string, options: TOptions) => Promise<TKernel>;
}

interface KernelSessionRegistryDescriptor<
	TKernel extends RegistryKernel,
	TOptions extends KernelSessionRegistryOptions,
	R,
	TSession extends KernelSession<TKernel>,
> {
	languageLabel: string;
	cancelledErrorClass: CancelledErrorClass;
	/** Identity of a retained kernel: two calls share a kernel only when their keys match. */
	buildSessionKey: (sessionId: string, cwd: string, options: TOptions) => string;
	createSession: (session: KernelSession<TKernel>) => TSession;
	startKernel: (cwd: string, options: TOptions) => Promise<TKernel>;
	executeWithKernel: (kernel: TKernel, code: string, options: TOptions) => Promise<R>;
	waitForStartup?: (promise: Promise<TSession>, options: TOptions) => Promise<TSession>;
	replaceSessionKernel?: (
		session: TSession,
		cwd: string,
		options: TOptions,
		context: KernelSessionRegistryContext<TKernel, TOptions, TSession>,
	) => Promise<TKernel>;
	acquireLiveSessionKernel?: (
		session: TSession,
		cwd: string,
		options: TOptions,
		context: KernelSessionRegistryContext<TKernel, TOptions, TSession>,
	) => Promise<TKernel>;
	invalidateSession?: (session: TSession) => void;
	shutdownSession?: (session: TSession, resetting: boolean) => Promise<RegistryKernelShutdownResult>;
	clearResetsOnDisposeAll?: boolean;
	logBeforeReplacement?: boolean;
	isCancellation?: (error: unknown) => boolean;
	isTimedOutCancellation?: (error: unknown, signal?: AbortSignal) => boolean;
	validateKernel?: (session: TSession, kernel: TKernel) => boolean;
}

interface IdleWatch<TSession> {
	session: TSession;
	lastUsedAt: number;
	ttlMs: number;
	inFlight: number;
	timer?: ReturnType<typeof setTimeout>;
}

interface KernelSessionRegistry<TKernel extends RegistryKernel, TOptions extends KernelSessionRegistryOptions, R> {
	disposeAll(): Promise<void>;
	disposeByOwner(ownerId: string, options?: DisposeByOwnerOptions): Promise<void>;
	executeOnSession(code: string, cwd: string, options: TOptions): Promise<R>;
	peekLiveKernel(cwd: string, options: TOptions): TKernel | undefined;
	touchLiveKernel(cwd: string, options: TOptions): void;
	/** Mark a live kernel busy so idle expiry waits for {@link endLiveKernelUse}. */
	beginLiveKernelUse(cwd: string, options: TOptions): void;
	/** Release a {@link beginLiveKernelUse} hold; touching the kernel when its last use settles. */
	endLiveKernelUse(cwd: string, options: TOptions): void;
	/** Live kernels of every session `ownerId` holds. */
	liveKernelsOwnedBy(ownerId: string): TKernel[];
}

export function normalizeKernelSessionCwd(cwd: string): string {
	return path.resolve(cwd);
}

export function requireRemainingKernelTimeoutMs(
	deadlineMs: number | undefined,
	cancelledErrorClass: CancelledErrorClass,
): number | undefined {
	const remainingMs = getRemainingTimeoutMs(deadlineMs);
	if (remainingMs === undefined) return undefined;
	if (remainingMs <= 0) {
		throw new cancelledErrorClass(true);
	}
	return remainingMs;
}

export function formatSessionKernelTimeoutAnnotation(timeoutMs: number | undefined, kernelKilled: boolean): string {
	const timedOut = formatTimeoutNotice(timeoutMs);
	return kernelKilled ? `${timedOut}; kernel killed, state gone` : `${timedOut}; kernel interrupted, state kept`;
}

export function createKernelSessionRegistry<
	TKernel extends RegistryKernel,
	TOptions extends KernelSessionRegistryOptions,
	R extends { cancelled: boolean },
	TSession extends KernelSession<TKernel>,
>(
	descriptor: KernelSessionRegistryDescriptor<TKernel, TOptions, R, TSession>,
): KernelSessionRegistry<TKernel, TOptions, R> {
	const sessions = new Map<string, TSession>();
	const startingSessions = new Map<string, StartingKernelSession<TSession>>();
	const resettingSessions = new Map<string, Promise<void>>();
	const replacingSessionKernels = new Map<TSession, { kernel: TKernel; promise: Promise<TKernel> }>();
	// Kernel each session key's latest started cell ran on; a different kernel means the old one's state is gone.
	// Keyed by the session key string, not the session record, so a disposed and recreated record
	// (owner release, session switch and back, disposeAll) still reports the loss. Only an explicit reset clears it.
	const kernelIds = new WeakMap<TKernel, number>();
	let nextKernelId = 1;
	const servedKernelIds = new Map<string, number>();
	const idleWatches = new Map<string, IdleWatch<TSession>>();
	function kernelIdOf(kernel: TKernel): number {
		let id = kernelIds.get(kernel);
		if (id === undefined) {
			id = nextKernelId++;
			kernelIds.set(kernel, id);
		}
		return id;
	}

	const context: KernelSessionRegistryContext<TKernel, TOptions, TSession> = {
		sessions,
		startKernel: descriptor.startKernel,
		replaceSessionKernel,
	};

	function waitForStartup(promise: Promise<TSession>, options: TOptions): Promise<TSession> {
		return descriptor.waitForStartup?.(promise, options) ?? promise;
	}

	function throwIfCallerCancelled(options: TOptions): void {
		if (!options.signal?.aborted) return;
		const timedOut =
			descriptor.isTimedOutCancellation?.(options.signal.reason, options.signal) ??
			isTimedOutCancellation(options.signal.reason, descriptor.cancelledErrorClass, options.signal);
		throw new descriptor.cancelledErrorClass(timedOut);
	}

	function clearWatchTimer(watch: IdleWatch<TSession>): void {
		if (watch.timer) clearTimeout(watch.timer);
		watch.timer = undefined;
	}

	function armIdleWatch(watch: IdleWatch<TSession>, delayOverrideMs?: number): void {
		clearWatchTimer(watch);
		if (watch.ttlMs <= 0) return;
		const delay = delayOverrideMs ?? Math.max(0, watch.lastUsedAt + watch.ttlMs - Date.now());
		const timer = setTimeout(() => {
			watch.timer = undefined;
			void expireIdleSession(watch.session.sessionKey, watch.session);
		}, delay);
		timer.unref?.();
		watch.timer = timer;
	}

	function touchSession(session: TSession, ttlMs: number | undefined): void {
		if (ttlMs !== undefined && ttlMs <= 0) {
			// TTL disabled: disarm any timer armed under the previous TTL, or it would still expire this session.
			const watch = idleWatches.get(session.sessionKey);
			if (watch?.session === session) deleteIdleWatch(session.sessionKey);
			return;
		}
		let watch = idleWatches.get(session.sessionKey);
		if (ttlMs === undefined && (!watch || watch.session !== session)) return;
		const effectiveTtl = ttlMs ?? watch!.ttlMs;
		if (!watch || watch.session !== session) {
			watch = { session, lastUsedAt: Date.now(), ttlMs: effectiveTtl, inFlight: 0 };
			idleWatches.set(session.sessionKey, watch);
		} else {
			watch.lastUsedAt = Date.now();
			watch.ttlMs = effectiveTtl;
		}
		armIdleWatch(watch);
	}

	function deleteIdleWatch(sessionKey: string): void {
		const watch = idleWatches.get(sessionKey);
		if (!watch) return;
		clearWatchTimer(watch);
		idleWatches.delete(sessionKey);
	}

	async function expireIdleSession(sessionKey: string, session: TSession): Promise<void> {
		const watch = idleWatches.get(sessionKey);
		if (!watch || watch.session !== session) return;
		const remaining = watch.lastUsedAt + watch.ttlMs - Date.now();
		if (
			remaining > 0 ||
			watch.inFlight > 0 ||
			sessions.get(sessionKey) !== session ||
			startingSessions.has(sessionKey) ||
			replacingSessionKernels.has(session)
		) {
			// The deadline is already past but the session is busy/starting/replacing: re-check one TTL out
			// instead of re-arming at 0ms and busy-looping. The settle path touches and re-arms on its own.
			armIdleWatch(watch, remaining > 0 ? undefined : Math.max(watch.ttlMs, 1));
			return;
		}
		// Delete before awaiting shutdown so a concurrent acquire starts fresh and a mid-cell timer cannot double-shutdown. servedKernelIds is deliberately NOT cleared: claimKernelRestartNotice reports the loss once on the next cell.
		deleteIdleWatch(sessionKey);
		descriptor.invalidateSession?.(session);
		if (sessions.get(sessionKey) === session) sessions.delete(sessionKey);
		const result = await settleShutdown(session, false);
		if (result.status === "fulfilled" && result.value?.confirmed !== false) return;
		// Unconfirmed shutdown (mirror disposeByOwner): restore so a later dispose can retry.
		if (!sessions.has(sessionKey)) {
			sessions.set(sessionKey, session);
			touchSession(session, watch.ttlMs);
		}
	}

	function isCurrent(session: TSession, kernel?: TKernel): boolean {
		return (
			sessions.get(session.sessionKey) === session &&
			(kernel === undefined || descriptor.validateKernel?.(session, kernel) !== false)
		);
	}

	async function acquireSession(
		sessionKey: string,
		sessionId: string,
		cwd: string,
		options: TOptions,
	): Promise<TSession> {
		const existing = sessions.get(sessionKey);
		if (existing) {
			const watch = idleWatches.get(sessionKey);
			if (watch && watch.session === existing && watch.inFlight === 0 && watch.lastUsedAt + watch.ttlMs <= Date.now()) {
				// Lazy expiry: deadline already passed (timer may not have fired yet). Expire before acquire, but do not block on a session that is starting/replacing/currently in flight.
				void expireIdleSession(sessionKey, existing);
				// expireIdleSession deletes synchronously up to its await, so fall through to start a fresh session.
			} else {
				attachSessionOwner(existing, sessionId, options.kernelOwnerId);
				touchSession(existing, options.kernelIdleTtlMs);
				return existing;
			}
		}
		const starting = startingSessions.get(sessionKey);
		if (starting) {
			attachSessionOwner(starting, sessionId, options.kernelOwnerId);
			return await waitForStartup(starting.promise, options);
		}
		// oxlint-disable-next-line prefer-const -- captured by the startup closure before assignment
		let startingSession!: StartingKernelSession<TSession>;
		// Kernels are shared by every owner of the key, so the readers and timers a
		// kernel starts carry no caller's log context.
		const startup = logger.withoutContext(async () => {
			const kernel = await descriptor.startKernel(cwd, options);
			const session = descriptor.createSession({
				sessionKey,
				sessionId,
				cwd,
				kernel,
				ownerIds: new Set(startingSession.ownerIds),
				hasFallbackOwner: startingSession.hasFallbackOwner,
			});
			if (startingSessions.get(sessionKey) === startingSession) {
				sessions.set(sessionKey, session);
				touchSession(session, options.kernelIdleTtlMs);
			}
			return session;
		});
		startingSession = {
			ownerIds: new Set(),
			hasFallbackOwner: false,
			sessionId,
			promise: startup,
		};
		attachSessionOwner(startingSession, sessionId, options.kernelOwnerId);
		startingSessions.set(sessionKey, startingSession);
		try {
			return await waitForStartup(startup, options);
		} finally {
			if (startingSessions.get(sessionKey) === startingSession) startingSessions.delete(sessionKey);
		}
	}

	async function replaceSessionKernel(session: TSession, cwd: string, options: TOptions): Promise<TKernel> {
		const replace = descriptor.replaceSessionKernel;
		if (replace) {
			return await logger.withoutContext(() => replace(session, cwd, options, context));
		}
		if (descriptor.logBeforeReplacement) {
			logger.warn(`${descriptor.languageLabel} subprocess died or is unresponsive; spawning fresh process`, {
				sessionKey: session.sessionKey,
			});
		}
		const old = session.kernel;
		const remaining = getRemainingTimeoutMs(options.deadlineMs);
		await old
			.shutdown(remaining !== undefined ? { timeoutMs: Math.max(0, remaining) } : undefined)
			.catch(() => undefined);
		if (sessions.get(session.sessionKey) !== session) {
			throw new descriptor.cancelledErrorClass(false);
		}
		requireRemainingKernelTimeoutMs(options.deadlineMs, descriptor.cancelledErrorClass);
		const next = await logger.withoutContext(() => descriptor.startKernel(cwd, options));
		if (sessions.get(session.sessionKey) !== session) {
			await next.shutdown().catch(() => undefined);
			throw new descriptor.cancelledErrorClass(false);
		}
		session.kernel = next;
		return next;
	}

	async function acquireDefaultReplacementKernel(
		session: TSession,
		kernel: TKernel,
		cwd: string,
		options: TOptions,
	): Promise<TKernel> {
		const existing = replacingSessionKernels.get(session);
		if (existing?.kernel === kernel) {
			return await waitForPromiseWithCancellation(existing.promise, options, descriptor.cancelledErrorClass);
		}
		if (!isCurrent(session)) throw new descriptor.cancelledErrorClass(false);
		if (session.kernel !== kernel) {
			const currentKernel = session.kernel;
			if (currentKernel.isAlive()) return currentKernel;
			return await acquireDefaultReplacementKernel(session, currentKernel, cwd, options);
		}
		const replacement = {
			kernel,
			promise: replaceSessionKernel(session, cwd, {
				...options,
				signal: undefined,
				deadlineMs: undefined,
			}),
		};
		replacingSessionKernels.set(session, replacement);
		const release = (): void => {
			if (replacingSessionKernels.get(session) === replacement) {
				replacingSessionKernels.delete(session);
			}
		};
		void replacement.promise.then(release, release);
		return await waitForPromiseWithCancellation(replacement.promise, options, descriptor.cancelledErrorClass);
	}

	async function acquireLiveSessionKernel(session: TSession, cwd: string, options: TOptions): Promise<TKernel> {
		if (descriptor.acquireLiveSessionKernel) {
			return await descriptor.acquireLiveSessionKernel(session, cwd, options, context);
		}
		if (!isCurrent(session)) throw new descriptor.cancelledErrorClass(false);
		const kernel = session.kernel;
		if (!kernel.isAlive()) await acquireDefaultReplacementKernel(session, kernel, cwd, options);
		if (!isCurrent(session)) throw new descriptor.cancelledErrorClass(false);
		return session.kernel;
	}

	async function shutdownSession(session: TSession, resetting: boolean): Promise<RegistryKernelShutdownResult> {
		const replacement = replacingSessionKernels.get(session)?.promise;
		let shutdown: Promise<RegistryKernelShutdownResult>;
		try {
			shutdown = descriptor.shutdownSession?.(session, resetting) ?? session.kernel.shutdown();
		} catch (error) {
			if (replacement) await replacement.catch(() => undefined);
			throw error;
		}
		if (!replacement) return await shutdown;
		const [result] = await Promise.allSettled([shutdown, replacement]);
		if (result.status === "rejected") throw result.reason;
		return result.value;
	}
	async function settleShutdown(
		session: TSession,
		resetting: boolean,
	): Promise<PromiseSettledResult<RegistryKernelShutdownResult>> {
		return await shutdownSession(session, resetting).then(
			value => ({ status: "fulfilled", value }),
			reason => ({ status: "rejected", reason }),
		);
	}

	async function resetSession(sessionKey: string): Promise<void> {
		const existing =
			sessions.get(sessionKey) ?? (await startingSessions.get(sessionKey)?.promise.catch(() => undefined));
		if (!existing) return;
		deleteIdleWatch(sessionKey);
		descriptor.invalidateSession?.(existing);
		sessions.delete(sessionKey);
		await shutdownSession(existing, true).catch(() => undefined);
	}

	async function disposeAll(): Promise<void> {
		const pending = [...startingSessions.values()].map(starting => starting.promise);
		startingSessions.clear();
		for (const key of [...idleWatches.keys()]) deleteIdleWatch(key);
		servedKernelIds.clear();
		if (descriptor.clearResetsOnDisposeAll) resettingSessions.clear();
		const all = [...sessions.entries()];
		for (const [id, session] of all) {
			descriptor.invalidateSession?.(session);
			if (sessions.get(id) === session) sessions.delete(id);
		}
		const shutdowns = all.map(([, session]) => settleShutdown(session, false));
		const started = await Promise.allSettled(pending);
		for (const result of started) {
			if (result.status !== "fulfilled") continue;
			if (all.some(([, session]) => session === result.value)) continue;
			const session = result.value;
			all.push([session.sessionKey, session]);
			deleteIdleWatch(session.sessionKey);
			descriptor.invalidateSession?.(session);
			if (sessions.get(session.sessionKey) === session) sessions.delete(session.sessionKey);
			shutdowns.push(settleShutdown(session, false));
		}
		const results = await Promise.all(shutdowns);
		for (let i = 0; i < all.length; i += 1) {
			const [id, session] = all[i];
			const result = results[i];
			if (result.status === "fulfilled" && result.value?.confirmed !== false) continue;
			const reason = result.status === "rejected" ? result.reason : "not confirmed";
			logger.warn(`${descriptor.languageLabel} kernel shutdown not confirmed`, {
				kernelSessionId: session.sessionId,
				sessionKey: id,
				cwd: session.cwd,
				reason,
			});
			if (!sessions.has(id)) sessions.set(id, session);
		}
	}

	async function disposeByOwner(ownerId: string, options?: DisposeByOwnerOptions): Promise<void> {
		const keepSessionId = options?.keepSessionId;
		const toShutdown: TSession[] = [];
		const startingToShutdown: StartingKernelSession<TSession>[] = [];
		for (const session of Array.from(sessions.values())) {
			if (!session.ownerIds.has(ownerId) || session.sessionId === keepSessionId) continue;
			if (session.ownerIds.size === 1) {
				toShutdown.push(session);
				continue;
			}
			session.ownerIds.delete(ownerId);
		}
		for (const [sessionKey, starting] of Array.from(startingSessions.entries())) {
			if (sessions.has(sessionKey) || !starting.ownerIds.has(ownerId) || starting.sessionId === keepSessionId) {
				continue;
			}
			if (starting.ownerIds.size === 1) {
				startingSessions.delete(sessionKey);
				startingToShutdown.push(starting);
				continue;
			}
			starting.ownerIds.delete(ownerId);
		}
		for (const session of toShutdown) {
			deleteIdleWatch(session.sessionKey);
			descriptor.invalidateSession?.(session);
			if (sessions.get(session.sessionKey) === session) sessions.delete(session.sessionKey);
		}
		const shutdowns = toShutdown.map(session => settleShutdown(session, false));
		const started = await Promise.allSettled(startingToShutdown.map(starting => starting.promise));
		for (const result of started) {
			if (result.status !== "fulfilled") continue;
			const session = result.value;
			deleteIdleWatch(session.sessionKey);
			descriptor.invalidateSession?.(session);
			if (sessions.get(session.sessionKey) === session) sessions.delete(session.sessionKey);
			toShutdown.push(session);
			shutdowns.push(settleShutdown(session, false));
		}
		const results = await Promise.all(shutdowns);
		for (let i = 0; i < toShutdown.length; i += 1) {
			const session = toShutdown[i];
			const result = results[i];
			if (result.status === "fulfilled" && result.value?.confirmed !== false) {
				session.ownerIds.delete(ownerId);
				continue;
			}
			const reason = result.status === "rejected" ? result.reason : "not confirmed";
			logger.warn(`${descriptor.languageLabel} kernel shutdown not confirmed`, {
				kernelSessionId: session.sessionId,
				sessionKey: session.sessionKey,
				cwd: session.cwd,
				reason,
			});
			if (!sessions.has(session.sessionKey)) sessions.set(session.sessionKey, session);
		}
	}

	function peekLiveKernel(cwd: string, options: TOptions): TKernel | undefined {
		const sessionId = options.sessionId ?? `session:${cwd}`;
		const sessionKey = descriptor.buildSessionKey(sessionId, cwd, options);
		const session = sessions.get(sessionKey);
		const kernel = session?.kernel;
		if (!kernel?.isAlive()) return undefined;
		if (session) touchSession(session, options.kernelIdleTtlMs);
		return kernel;
	}

	function touchLiveKernel(cwd: string, options: TOptions): void {
		const sessionId = options.sessionId ?? `session:${cwd}`;
		const sessionKey = descriptor.buildSessionKey(sessionId, cwd, options);
		const session = sessions.get(sessionKey);
		if (session?.kernel.isAlive()) touchSession(session, options.kernelIdleTtlMs);
	}

	function beginLiveKernelUse(cwd: string, options: TOptions): void {
		const sessionId = options.sessionId ?? `session:${cwd}`;
		const sessionKey = descriptor.buildSessionKey(sessionId, cwd, options);
		const session = sessions.get(sessionKey);
		if (!session?.kernel.isAlive()) return;
		if (options.kernelIdleTtlMs !== undefined) touchSession(session, options.kernelIdleTtlMs);
		const watch = idleWatches.get(sessionKey);
		if (!watch || watch.session !== session) return;
		watch.inFlight += 1;
	}

	function endLiveKernelUse(cwd: string, options: TOptions): void {
		const sessionId = options.sessionId ?? `session:${cwd}`;
		const sessionKey = descriptor.buildSessionKey(sessionId, cwd, options);
		const session = sessions.get(sessionKey);
		const watch = idleWatches.get(sessionKey);
		if (!session || !watch || watch.session !== session) return;
		if (watch.inFlight > 0) watch.inFlight -= 1;
		if (watch.inFlight === 0 && session.kernel.isAlive()) touchSession(session, options.kernelIdleTtlMs);
	}

	function liveKernelsOwnedBy(ownerId: string): TKernel[] {
		const kernels: TKernel[] = [];
		for (const session of sessions.values()) {
			if (session.ownerIds.has(ownerId) && session.kernel.isAlive()) kernels.push(session.kernel);
		}
		return kernels;
	}

	async function executeOnSession(code: string, cwd: string, options: TOptions): Promise<R> {
		const sessionId = options.sessionId ?? `session:${cwd}`;
		const sessionKey = descriptor.buildSessionKey(sessionId, cwd, options);
		if (options.bridge && !options.bridgeSessionId) {
			options.bridgeSessionId = sessionId;
		}
		const resetting = settleSessionReset(
			resettingSessions,
			sessionKey,
			options.reset
				? () => {
						servedKernelIds.delete(sessionKey);
						return resetSession(sessionKey);
					}
				: undefined,
		);
		if (resetting) await resetting;
		const session = await acquireSession(sessionKey, sessionId, cwd, options);
		throwIfCallerCancelled(options);
		const ttlMs = options.kernelIdleTtlMs;
		let watch = idleWatches.get(sessionKey);
		if (ttlMs !== undefined && ttlMs > 0 && (!watch || watch.session !== session)) {
			touchSession(session, ttlMs);
			watch = idleWatches.get(sessionKey);
		}
		if (watch?.session === session) watch.inFlight += 1;
		try {
			const kernel = await acquireLiveSessionKernel(session, cwd, options);
			if (!isCurrent(session, kernel)) throw new descriptor.cancelledErrorClass(false);
			throwIfCallerCancelled(options);
			return await executeAcquiredKernel(session, kernel, code, cwd, options);
		} finally {
			if (watch?.session === session && idleWatches.get(sessionKey) === watch) {
				watch.inFlight -= 1;
				if (watch.inFlight === 0) touchSession(session, options.kernelIdleTtlMs);
			}
		}
	}

	async function executeAcquiredKernel(session: TSession, kernel: TKernel, code: string, cwd: string, options: TOptions): Promise<R> {
		const sessionKey = session.sessionKey;
		const claimKernelRestartNotice = (): boolean => {
			const id = kernelIdOf(kernel);
			const previous = servedKernelIds.get(sessionKey);
			servedKernelIds.set(sessionKey, id);
			return previous !== undefined && previous !== id;
		};
		const runOptions = { ...options, cwd, claimKernelRestartNotice };
		let result: R;
		try {
			result = await descriptor.executeWithKernel(kernel, code, runOptions);
		} catch (err) {
			if (
				descriptor.isCancellation?.(err) ||
				isCancellationError(err, descriptor.cancelledErrorClass, {
					signal: options.signal,
					deadlineMs: options.deadlineMs,
				})
			)
				throw err;
			if (kernel.isAlive()) throw err;
			throw new Error(
				`${descriptor.languageLabel} kernel died during execution; completion is uncertain and the cell was not replayed. The next call will start a fresh kernel.`,
				{ cause: err },
			);
		}
		return result;
	}

	return {
		beginLiveKernelUse,
		endLiveKernelUse,
		disposeAll,
		disposeByOwner,
		executeOnSession,
		liveKernelsOwnedBy,
		peekLiveKernel,
		touchLiveKernel,
	};
}
