/**
 * Shared ownership of auth storage that a subagent run discovered. Every agent running on the
 * storage holds it, so it closes with the last of them and not with the run that opened it.
 */
import type { AuthStorage } from "./auth-storage";

/** Takes one more hold; returns its release, or undefined when the storage is not shared. */
type TakeHold = () => (() => void) | undefined;

const shared = new WeakMap<AuthStorage, TakeHold>();

/** Close `storage` once every hold on it is released. Returns the release of the first hold. */
export function shareAuthStorage(storage: AuthStorage): () => void {
	let holders = 0;
	const hold = (): (() => void) => {
		holders++;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			if (--holders > 0) return;
			shared.delete(storage);
			storage.close();
		};
	};
	shared.set(storage, hold);
	return hold();
}

/** Hold `storage` open until the returned release runs. Undefined when another owner, such as a host, closes it. */
export function holdAuthStorage(storage: AuthStorage | undefined): (() => void) | undefined {
	return storage && shared.get(storage)?.();
}

/** Take holds on `storage`, a worker's view, through `hold`: the main thread owns the store and counts them. */
export function forwardAuthStorageHolds(storage: AuthStorage, hold: TakeHold): void {
	shared.set(storage, hold);
}
