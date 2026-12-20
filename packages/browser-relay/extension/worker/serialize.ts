/** Run operations in order per key. A failed operation must not block its successor. */
export function serialize<K>(pending: Map<K, Promise<void>>, key: K, op: () => Promise<void>): Promise<void> {
	const run = (pending.get(key) ?? Promise.resolve()).then(op);
	const settled = run.catch(() => {});
	pending.set(key, settled);
	void settled.then(() => {
		if (pending.get(key) === settled) pending.delete(key);
	});
	return run;
}
