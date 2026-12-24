import * as path from "node:path";

import { logger } from "@oh-my-pi/pi-utils";
import { MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils/async";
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
	timer?: NodeJS.Timeout;
}

interface KernelSessionRegistry<TKernel extends RegistryKernel, TOptions extends KernelSessionRegistryOptions, R> {
	disposeAll(): Promise<void>;
	disposeByOwner(ownerId: string, options?: DisposeByOwnerOptions): Promise<void>;
	executeOnSession(code: string, cwd: string, options: TOptions): Promise<R>;
	peekLiveKernel(cwd: string, options: TOptions): TKernel | undefined;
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
	// Sessions whose idle-expiry shutdown is in flight. They stay in `sessions` until the shutdown
	// settles so owner cleanup still sees (and detaches) them, while acquire/peek treat them as absent.
	const expiringSessions = new Map<TSession, Promise<PromiseSettledResult<RegistryKernelShutdownResult>>>();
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
		// Clamp to the timer ceiling: a larger delay overflows to ~1ms in Node/Bun. When the
		// clamped timer fires before the deadline, expireIdleSession sees remaining > 0 and re-arms.
		const delay = Math.min(
			MAX_TIMER_DELAY_MS,
			delayOverrideMs ?? Math.max(0, watch.lastUsedAt + watch.ttlMs - Date.now()),
		);
		const timer = setTimeout(() => {
			watch.timer = undefined;
			void expireIdleSession(watch.session.sessionKey, watch.session);
		}, delay);
		timer.unref?.();
		watch.timer = timer;
	}

	function touchSession(session: TSession, ttlMs: number | undefined): void {
		const existing = idleWatches.get(session.sessionKey);
		const effectiveTtl = ttlMs ?? (existing?.session === session ? existing.ttlMs : undefined);
		// No explicit TTL and no watch for this session: nothing to arm (a watch for another
		// session under the same key belongs to that session, never to this one).
		if (effectiveTtl === undefined) return;
		if (effectiveTtl <= 0) {
			// TTL disabled: disarm any timer armed under the previous TTL, or it would still expire
			// this session. A watch with calls in flight is kept (disarmed, ttl 0) so releasing those
			// holds still decrements a real count; the release that reaches zero deletes it.
			if (existing?.session === session) {
				if (existing.inFlight > 0) {
					existing.ttlMs = 0;
					clearWatchTimer(existing);
				} else {
					deleteIdleWatch(session.sessionKey, session);
				}
			}
			return;
		}
		let watch = existing;
		if (!watch || watch.session !== session) {
			// A live newer generation owns the key's watch: never clobber it from a stale
			// session's touch (its startup resolved after a fresh session replaced it).
			if (watch && sessions.get(session.sessionKey) === watch.session) return;
			watch = { session, lastUsedAt: Date.now(), ttlMs: effectiveTtl, inFlight: 0 };
			idleWatches.set(session.sessionKey, watch);
		} else {
			watch.lastUsedAt = Date.now();
			watch.ttlMs = effectiveTtl;
		}
		armIdleWatch(watch);
	}

	// Counts in-flight work, watched or not, so a TTL set later cannot expire a running call.
	// An existing watch keeps its TTL.
	function holdSession(session: TSession, ttlMs: number | undefined): IdleWatch<TSession> {
		let watch = idleWatches.get(session.sessionKey);
		if (!watch || watch.session !== session) {
			if (watch) clearWatchTimer(watch);
			watch = { session, lastUsedAt: Date.now(), ttlMs: ttlMs ?? 0, inFlight: 0 };
			idleWatches.set(session.sessionKey, watch);
		}
		watch.inFlight += 1;
		if (watch.ttlMs > 0) armIdleWatch(watch);
		return watch;
	}

	// Generation-safe: when `expected` is given, a watch belonging to a newer session that
	// replaced this key is never deleted by stale cleanup for an older session.
	function deleteIdleWatch(sessionKey: string, expected?: TSession): void {
		const watch = idleWatches.get(sessionKey);
		if (!watch) return;
		if (expected !== undefined && watch.session !== expected) return;
		clearWatchTimer(watch);
		idleWatches.delete(sessionKey);
	}

	async function expireIdleSession(sessionKey: string, session: TSession): Promise<void> {
		const watch = idleWatches.get(sessionKey);
		if (!watch || watch.session !== session || watch.ttlMs <= 0 || expiringSessions.has(session)) return;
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
		// Expiry is explicit invalidation, not a silent restart: a @tool kernel is shut down too,
		// and its next call fails cleanly (kernel not running) until a cell starts a fresh kernel.
		// A beginLiveKernelUse hold only covers a call already in flight, never one starting later.
		// The watch is deleted before the await so no timer can double-shutdown, and the session is
		// registered as expiring so a concurrent acquire starts fresh (see acquireSession) while
		// owner cleanup still sees it in `sessions`. servedKernelIds is deliberately NOT cleared:
		// claimKernelRestartNotice reports the loss once on the next cell.
		deleteIdleWatch(sessionKey, session);
		descriptor.invalidateSession?.(session);
		const shutdown = settleShutdown(session, false);
		expiringSessions.set(session, shutdown);
		const result = await shutdown;
		expiringSessions.delete(session);
		if (sessions.get(sessionKey) === session) sessions.delete(sessionKey);
		if (result.status === "fulfilled" && result.value?.confirmed !== false) return;
		// Unconfirmed shutdown (mirror disposeByOwner): restore so a later dispose can retry —
		// unless the last owner detached while the shutdown was in flight, or a newer session
		// now owns the key. Restoring either way would resurrect a session nobody owns (or
		// clobber the newer one) and let expiry shut the kernel down a second time.
		if (!sessions.has(sessionKey) && session.ownerIds.size > 0) {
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
		if (existing && !expiringSessions.has(existing)) {
			const watch = idleWatches.get(sessionKey);
			// A caller that disabled expiry (ttl 0) never lazy-expires: touchSession below disarms instead.
			if (
				options.kernelIdleTtlMs !== 0 &&
				watch &&
				watch.session === existing &&
				watch.ttlMs > 0 &&
				watch.inFlight === 0 &&
				watch.lastUsedAt + watch.ttlMs <= Date.now()
			) {
				// Lazy expiry: deadline already passed (timer may not have fired yet). Expire before acquire, but do not block on a session that is starting/replacing/currently in flight.
				void expireIdleSession(sessionKey, existing);
				// expireIdleSession registers the session as expiring synchronously up to its await,
				// so fall through to start a fresh session alongside the dying one.
			} else {
				attachSessionOwner(existing, sessionId, options.kernelOwnerId);
				touchSession(existing, options.kernelIdleTtlMs);
				return existing;
			}
		}
		const starting = startingSessions.get(sessionKey);
		if (starting) {
			attachSessionOwner(starting, sessionId, options.kernelOwnerId);
			const session = await waitForStartup(starting.promise, options);
			// Current session only: touching a superseded one arms a timer that re-arms forever.
			if (sessions.get(sessionKey) === session) touchSession(session, options.kernelIdleTtlMs);
			return session;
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
		// A fresh startup can be pending beside an expiring session under the same key: reset both.
		const current = sessions.get(sessionKey);
		const currentExpiry = current && expiringSessions.get(current);
		const starting = startingSessions.get(sessionKey);
		const started = starting ? await starting.promise.catch(() => undefined) : undefined;
		const targets = new Set<TSession>();
		if (current) targets.add(current);
		if (started) targets.add(started);
		await Promise.all(
			Array.from(targets, async target => {
				const expiry = (target === current ? currentExpiry : undefined) ?? expiringSessions.get(target);
				const expired = expiry ? await expiry : undefined;
				deleteIdleWatch(sessionKey, target);
				descriptor.invalidateSession?.(target);
				if (sessions.get(sessionKey) === target) sessions.delete(sessionKey);
				if (expired?.status === "fulfilled" && expired.value?.confirmed !== false) return;
				await shutdownSession(target, true).catch(() => undefined);
			}),
		);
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
		// Captured before the first await: an expiring session is never shut down twice, and
		// superseded generations (no longer in `sessions`) are awaited too.
		const expiring = new Map(expiringSessions);
		const shutdowns = all.map(([, session]) => expiring.get(session) ?? settleShutdown(session, false));
		const started = await Promise.allSettled(pending);
		for (const result of started) {
			if (result.status !== "fulfilled") continue;
			if (all.some(([, session]) => session === result.value)) continue;
			const session = result.value;
			all.push([session.sessionKey, session]);
			deleteIdleWatch(session.sessionKey, session);
			descriptor.invalidateSession?.(session);
			if (sessions.get(session.sessionKey) === session) sessions.delete(session.sessionKey);
			shutdowns.push(expiring.get(session) ?? settleShutdown(session, false));
		}
		const results = await Promise.all(shutdowns);
		await Promise.all(expiring.values());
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
		// A session already expiring has its shutdown in flight; disposeByOwner only detaches its
		// owners from it (so the expiry's restore path cannot resurrect it) and awaits that same
		// shutdown below instead of starting a second one. Expired-or-not, the kernel dies once.
		const expiringToAwait: TSession[] = [];
		for (const session of Array.from(sessions.values())) {
			if (!session.ownerIds.has(ownerId) || session.sessionId === keepSessionId) continue;
			if (session.ownerIds.size === 1) {
				if (expiringSessions.has(session)) {
					expiringToAwait.push(session);
					continue;
				}
				toShutdown.push(session);
				continue;
			}
			session.ownerIds.delete(ownerId);
		}
		// Superseded expiring generations are no longer in `sessions` (acquire overwrites the key
		// with a fresh session while the old shutdown is in flight): still detach this owner here
		// and await that shutdown, or an unconfirmed expiry could restore an ownerless session.
		for (const session of Array.from(expiringSessions.keys())) {
			if (!session.ownerIds.has(ownerId) || session.sessionId === keepSessionId) continue;
			if (sessions.get(session.sessionKey) === session || expiringToAwait.includes(session)) continue;
			if (session.ownerIds.size === 1) expiringToAwait.push(session);
			else session.ownerIds.delete(ownerId);
		}
		for (const [sessionKey, starting] of Array.from(startingSessions.entries())) {
			const current = sessions.get(sessionKey);
			// An expiring session does not cover the fresh startup beside it.
			if (current && !expiringSessions.has(current)) continue;
			if (!starting.ownerIds.has(ownerId) || starting.sessionId === keepSessionId) continue;
			if (starting.ownerIds.size === 1) {
				startingSessions.delete(sessionKey);
				startingToShutdown.push(starting);
				continue;
			}
			starting.ownerIds.delete(ownerId);
		}
		// Detach the last expiring owner BEFORE awaiting: the expiry continuation runs when the
		// shared shutdown settles, and must already see the owner gone so it cannot restore+rearm.
		for (const session of expiringToAwait) session.ownerIds.delete(ownerId);
		for (const session of toShutdown) {
			deleteIdleWatch(session.sessionKey, session);
			descriptor.invalidateSession?.(session);
			if (sessions.get(session.sessionKey) === session) sessions.delete(session.sessionKey);
		}
		const shutdowns: Array<Promise<PromiseSettledResult<RegistryKernelShutdownResult>>> = [
			...toShutdown.map(session => settleShutdown(session, false)),
			...expiringToAwait.map(session => expiringSessions.get(session)!),
		];
		const initialOwnCount = toShutdown.length;
		const started = await Promise.allSettled(startingToShutdown.map(starting => starting.promise));
		for (const result of started) {
			if (result.status !== "fulfilled") continue;
			const session = result.value;
			deleteIdleWatch(session.sessionKey, session);
			descriptor.invalidateSession?.(session);
			if (sessions.get(session.sessionKey) === session) sessions.delete(session.sessionKey);
			toShutdown.push(session);
			shutdowns.push(settleShutdown(session, false));
		}
		const results = await Promise.all(shutdowns);
		// Layout: own initial shutdowns, then the shared expiry ones, then late starters appended
		// during the await above. Map a toShutdown index to its result accordingly.
		const expiringCount = expiringToAwait.length;
		const resultFor = (index: number): PromiseSettledResult<RegistryKernelShutdownResult> =>
			results[index < initialOwnCount ? index : initialOwnCount + expiringCount + (index - initialOwnCount)]!;
		for (let i = 0; i < toShutdown.length; i += 1) {
			const session = toShutdown[i]!;
			const result = resultFor(i);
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
		// A session whose expiry shutdown is in flight is dying: report it absent so its next
		// @tool call errors cleanly instead of dispatching into a kernel being shut down.
		if (!session || expiringSessions.has(session)) return undefined;
		const kernel = session.kernel;
		if (!kernel.isAlive()) return undefined;
		touchSession(session, options.kernelIdleTtlMs);
		return kernel;
	}

	function beginLiveKernelUse(cwd: string, options: TOptions): void {
		const sessionId = options.sessionId ?? `session:${cwd}`;
		const sessionKey = descriptor.buildSessionKey(sessionId, cwd, options);
		const session = sessions.get(sessionKey);
		if (!session?.kernel.isAlive() || expiringSessions.has(session)) return;
		if (options.kernelIdleTtlMs !== undefined) touchSession(session, options.kernelIdleTtlMs);
		holdSession(session, options.kernelIdleTtlMs);
	}

	function endLiveKernelUse(cwd: string, options: TOptions): void {
		const sessionId = options.sessionId ?? `session:${cwd}`;
		const sessionKey = descriptor.buildSessionKey(sessionId, cwd, options);
		const session = sessions.get(sessionKey);
		const watch = idleWatches.get(sessionKey);
		if (!session || !watch || watch.session !== session) return;
		if (watch.inFlight > 0) watch.inFlight -= 1;
		// Preserve the watch's current TTL: this holder's captured TTL may be stale (a newer
		// use disabled expiry while this call was in flight) and must not re-arm it.
		if (watch.inFlight === 0 && session.kernel.isAlive()) touchSession(session, watch.ttlMs);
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
		// Only hold when this session is still the key's current one: a startup that
		// resolved after disposal superseded it must not touch the newer session's watch.
		const watch = sessions.get(sessionKey) === session ? holdSession(session, options.kernelIdleTtlMs) : undefined;
		try {
			const kernel = await acquireLiveSessionKernel(session, cwd, options);
			if (!isCurrent(session, kernel)) throw new descriptor.cancelledErrorClass(false);
			throwIfCallerCancelled(options);
			return await executeAcquiredKernel(session, kernel, code, cwd, options);
		} finally {
			if (
				watch?.session === session &&
				sessions.get(sessionKey) === session &&
				idleWatches.get(sessionKey) === watch
			) {
				watch.inFlight -= 1;
				// Preserve the watch's current TTL (see endLiveKernelUse): a newer use may have disabled it.
				if (watch.inFlight === 0) touchSession(session, watch.ttlMs);
			}
		}
	}

	async function executeAcquiredKernel(
		session: TSession,
		kernel: TKernel,
		code: string,
		cwd: string,
		options: TOptions,
	): Promise<R> {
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
	};
}
