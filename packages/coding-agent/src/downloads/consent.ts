/**
 * Permission to download local model files. Workers are shared by every omp
 * process and serve many requests, so permission belongs to the one request
 * that asked for a download: it is scoped to the async work of
 * {@link allowModelDownloads}, and everything else may only read what is
 * already on disk. Code that fetches model files calls
 * {@link assertModelDownloadsAllowed} first.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const consent = new AsyncLocalStorage<true>();

/** Run `work`, which the user explicitly asked for, with permission to download model files. */
export function allowModelDownloads<T>(work: () => T): T {
	return consent.run(true, work);
}

/** Whether the current work may download model files. */
export function modelDownloadsAllowed(): boolean {
	return consent.getStore() === true;
}

/** @throws unless the current work runs inside {@link allowModelDownloads}. */
export function assertModelDownloadsAllowed(what: string): void {
	if (!modelDownloadsAllowed()) throw new Error(`Refusing to download ${what}: no download was requested`);
}
