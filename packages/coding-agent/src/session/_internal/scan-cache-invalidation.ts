import type { SessionStorage } from "../session-storage";

const invalidators = new WeakMap<SessionStorage, (path: string) => void>();

/** Keep listing cache keys and cache ownership out of indexed storage's runtime graph. */
export function setSessionScanCacheInvalidator(storage: SessionStorage, invalidate: (path: string) => void): void {
	invalidators.set(storage, invalidate);
}

export function invalidateSessionScanCache(storage: SessionStorage, path: string): void {
	invalidators.get(storage)?.(path);
}
