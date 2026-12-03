/**
 * A map that holds its values weakly: holders of one large derived value (a text's encoded bytes, its split
 * lines, a decoded payload) share one copy of it through the map, and the map keeps no copy alive by itself.
 * An entry leaves once its value is collected; until then, its key stays reachable.
 */
export class WeakValueMap<K, V extends object> {
	readonly #entries = new Map<K, WeakRef<V>>();
	readonly #cleanup = new FinalizationRegistry<{ key: K; ref: WeakRef<V> }>(({ key, ref }) => {
		// A newer value of the key keeps its entry.
		if (this.#entries.get(key) === ref) this.#entries.delete(key);
	});

	/** Returns the value of `key` while it is still reachable. */
	get(key: K): V | undefined {
		return this.#entries.get(key)?.deref();
	}

	/** Stores `value` under `key`, replacing any previous value. */
	set(key: K, value: V): void {
		// `Map.set` on a present key keeps its old key, which for a long string key keeps the old string alive.
		this.#entries.delete(key);
		const ref = new WeakRef(value);
		this.#entries.set(key, ref);
		this.#cleanup.register(value, { key, ref });
	}

	/** Removes the entry of `key`, returning whether one was present. */
	delete(key: K): boolean {
		return this.#entries.delete(key);
	}

	/** Removes every entry. */
	clear(): void {
		this.#entries.clear();
	}
}
