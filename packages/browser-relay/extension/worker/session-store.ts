/**
 * Worker state mirrored to `chrome.storage.session`, so it survives the service worker being reaped while the
 * browser keeps running.
 */

import { serialize } from "./serialize";

interface SessionOptions<T> {
	validate?: (value: unknown) => value is T;
	/** Retry failed reads, then reject without caching a default. Omit for best-effort state. */
	readRetries?: number;
	/** Retry a transient write failure before giving up, in the same per-key queue. */
	writeRetries?: number;
}

/**
 * One `chrome.storage.session` key held in memory: loaded once, mutated in place, written back whole. Mutations
 * between `get()` and `save()` are synchronous, so concurrent updates never lose each other.
 */
export class SessionValue<T> {
	readonly #key: string;
	readonly #initial: () => T;
	readonly #options: SessionOptions<T>;
	#value: Promise<T> | null = null;
	// Serialize mutations only for the same key, including a replacement after removal.
	static readonly #writes = new Map<string, Promise<void>>();

	constructor(key: string, initial: () => T, options: SessionOptions<T> = {}) {
		this.#key = key;
		this.#initial = initial;
		this.#options = options;
	}

	async #load(): Promise<T> {
		if (!chrome.storage?.session) return this.#initial();
		const pending = SessionValue.#writes.get(this.#key);
		if (pending) await pending;
		const { validate, readRetries } = this.#options;
		for (let attempt = 0; ; attempt++) {
			try {
				const stored = (await chrome.storage.session.get<Record<string, T | undefined>>(this.#key))[this.#key];
				return stored == null || (validate && !validate(stored)) ? this.#initial() : stored;
			} catch (error) {
				if (readRetries === undefined) return this.#initial();
				if (attempt >= readRetries) throw error;
			}
		}
	}

	get(): Promise<T> {
		if (!this.#value) {
			const pending = this.#load();
			this.#value = pending;
			void pending.catch(() => {
				if (this.#value === pending) this.#value = null;
			});
		}
		return this.#value;
	}

	/** Start from known state without loading an older snapshot. */
	seed(value: T): void {
		this.#value = Promise.resolve(value);
	}

	#write(action: () => Promise<void>): Promise<void> {
		return serialize(SessionValue.#writes, this.#key, async () => {
			for (let attempt = 0; ; attempt++) {
				try {
					await action();
					return;
				} catch {
					if (attempt >= (this.#options.writeRetries ?? 0)) return;
				}
			}
		});
	}

	async save(): Promise<void> {
		const current = this.get();
		const value = await current;
		if (this.#value !== current) return;
		await this.#write(() => chrome.storage.session.set({ [this.#key]: value }));
	}

	remove(): Promise<void> {
		this.#value = null;
		return this.#write(() => chrome.storage.session.remove(this.#key));
	}
}
