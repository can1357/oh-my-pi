import { postmortem } from "@oh-my-pi/pi-utils";
import type { Diagnostic } from "../types";
import { BiomeCleanupError } from "./biome-process";

interface Consumer {
	owner: object;
	signal?: AbortSignal;
	cancel: () => void;
	resolve: (diagnostics: Diagnostic[]) => void;
	reject: (reason: unknown) => void;
}

interface Scan {
	target: string;
	state: string;
	identity: string;
	/** The latest {@link nextBiomeRequest} number among the scan's requests. */
	request: number;
	controller: AbortController;
	consumers: Set<Consumer>;
	run: (signal: AbortSignal) => Promise<Diagnostic[]>;
	done: Promise<void>;
	finish: () => void;
	failure?: unknown;
}

// Completed reports are never cached: dependencies may change without target edits.
const queue: Scan[] = [];
const MAX_PENDING_SCANS = 256;
let active: Scan | undefined;
let unregisterCleanup: (() => void) | undefined;
let stopping = false;
let cleanupFailure: string | undefined;
let lastRequest = 0;

const SUPERSEDED = "Biome diagnostics cancelled: superseded by a newer target state";

/**
 * Number a request when it is made, before it awaits anything. Requests read
 * the target before admission, and those reads can finish out of order, so
 * admission order does not tell which request is newer.
 */
export function nextBiomeRequest(): number {
	return ++lastRequest;
}

function cancellationReason(signal?: AbortSignal): Error {
	const reason = signal?.reason;
	return new Error(
		reason instanceof Error && reason.name === "TimeoutError"
			? `Biome diagnostics timed out: ${reason.message}`
			: `Biome diagnostics cancelled: ${reason instanceof Error ? reason.message : String(reason ?? "request cancelled")}`,
	);
}

function settle(consumer: Consumer, diagnostics?: Diagnostic[], error?: unknown): void {
	consumer.signal?.removeEventListener("abort", consumer.cancel);
	if (error !== undefined) consumer.reject(error);
	else consumer.resolve(diagnostics ?? []);
}

function cancel(scan: Scan, consumer: Consumer, reason: Error): void {
	if (!scan.consumers.delete(consumer)) return;
	if (scan.consumers.size > 0) {
		settle(consumer, undefined, reason);
		return;
	}
	if (scan === active) {
		// The final consumer joins cleanup before disposal or another scan can proceed.
		scan.controller.abort(reason);
		void scan.done.then(() =>
			settle(consumer, undefined, scan.failure instanceof BiomeCleanupError ? scan.failure : reason),
		);
	} else {
		const index = queue.indexOf(scan);
		if (index !== -1) queue.splice(index, 1);
		scan.finish();
		settle(consumer, undefined, reason);
		releaseCleanup();
	}
}

function releaseCleanup(): void {
	if (active || queue.length > 0 || stopping) return;
	unregisterCleanup?.();
	unregisterCleanup = undefined;
}

async function drain(): Promise<void> {
	if (active || stopping) return;
	const scan = queue.shift();
	if (!scan) {
		releaseCleanup();
		return;
	}
	active = scan;
	try {
		if (cleanupFailure) throw new Error(cleanupFailure);
		const diagnostics = await scan.run(scan.controller.signal);
		scan.controller.signal.throwIfAborted();
		for (const consumer of scan.consumers) settle(consumer, diagnostics);
	} catch (error) {
		scan.failure = error;
		for (const consumer of scan.consumers) settle(consumer, undefined, error);
		if (error instanceof BiomeCleanupError) {
			cleanupFailure = error.message;
			scan.consumers.clear();
			scan.finish();
			try {
				await error.exited;
				cleanupFailure = undefined;
			} catch {
				// No more native work if the host cannot observe tree exit.
			}
		}
	} finally {
		scan.consumers.clear();
		active = undefined;
		scan.finish();
		void drain();
	}
}

/**
 * One native diagnostic tree per process, shared across clients and projects.
 * `request` is the request's {@link nextBiomeRequest} number.
 */
export function scheduleBiomeScan(
	owner: object,
	request: number,
	target: string,
	state: string,
	identity: string,
	run: (signal: AbortSignal) => Promise<Diagnostic[]>,
	signal?: AbortSignal,
): Promise<Diagnostic[]> {
	if (signal?.aborted) return Promise.reject(cancellationReason(signal));
	if (stopping || cleanupFailure) {
		return Promise.reject(new Error(cleanupFailure ?? "Biome diagnostics cancelled: shutting down"));
	}
	// A changed target state supersedes requests made earlier for the target's
	// other states, regardless of which client or mutation tool requested them.
	// A request made earlier than live work for another state is the stale one:
	// its read finished late, and it cancels nothing. A request for the same
	// state under another identity (project, executable or arguments) queues
	// behind them instead.
	const live = [...queue, ...(active ? [active] : [])];
	if (live.some(scan => scan.target === target && scan.state !== state && scan.request > request)) {
		return Promise.reject(new Error(SUPERSEDED));
	}
	for (const scan of live) {
		if (scan.target !== target || scan.state === state) continue;
		for (const consumer of scan.consumers) cancel(scan, consumer, new Error(SUPERSEDED));
	}
	// Only pending requests coalesce: an active attempt may have read old config/dependencies.
	let scan = queue.find(item => item.target === target && item.state === state && item.identity === identity);
	if (!scan) {
		if (queue.length >= MAX_PENDING_SCANS) {
			return Promise.reject(new Error("Biome diagnostics incomplete: diagnostic queue is full"));
		}
		const { promise: done, resolve: finish } = Promise.withResolvers<void>();
		scan = {
			target,
			state,
			identity,
			request,
			run,
			controller: new AbortController(),
			consumers: new Set(),
			done,
			finish,
		};
		queue.push(scan);
	} else {
		scan.request = Math.max(scan.request, request);
	}
	const { promise, resolve, reject } = Promise.withResolvers<Diagnostic[]>();
	const requestedScan = scan;
	const consumer: Consumer = {
		owner,
		signal,
		resolve,
		reject,
		cancel: () => cancel(requestedScan, consumer, cancellationReason(signal)),
	};
	scan.consumers.add(consumer);
	signal?.addEventListener("abort", consumer.cancel, { once: true });
	unregisterCleanup ??= postmortem.register("biome-diagnostics", async () => {
		stopping = true;
		const scans = [...queue, ...(active ? [active] : [])];
		for (const pending of scans) {
			for (const request of pending.consumers) {
				cancel(pending, request, new Error("Biome diagnostics cancelled: process shutting down"));
			}
		}
		await Promise.all(scans.map(pending => pending.done));
		stopping = false;
		releaseCleanup();
	});
	queueMicrotask(() => void drain());
	return promise;
}

/** Cancel this client's consumers without cancelling another client's shared work. */
export async function disposeBiomeScans(owner: object): Promise<void> {
	const cleanup: Promise<void>[] = [];
	for (const scan of [...queue, ...(active ? [active] : [])]) {
		let owned = false;
		for (const consumer of scan.consumers) {
			if (consumer.owner === owner) {
				owned = true;
				cancel(scan, consumer, new Error("Biome diagnostics cancelled: client disposed"));
			}
		}
		if (owned && scan.consumers.size === 0) cleanup.push(scan.done);
	}
	await Promise.all(cleanup);
}
