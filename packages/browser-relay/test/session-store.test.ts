import { afterEach, expect, test } from "bun:test";
import { SessionValue } from "../extension/worker/session-store";
import { preserveChrome } from "./helpers/Ubrowserrel1";

let restoreChrome: () => void;
function setup(data: Record<string, unknown> = {}) {
	restoreChrome = preserveChrome();
	const getStarted = Promise.withResolvers<void>();
	const setStarted = Promise.withResolvers<void>();
	const state = {
		data,
		getStarted: getStarted.promise,
		setStarted: setStarted.promise,
		delayGet: undefined as Promise<void> | undefined,
		delaySet: undefined as Promise<void> | undefined,
		failures: 0,
		reads: 0,
		async get(key: string) {
			state.reads++;
			const snapshot = structuredClone(data[key]);
			getStarted.resolve();
			await state.delayGet;
			if (state.failures > 0) {
				state.failures--;
				throw new Error("storage offline");
			}
			return { [key]: snapshot };
		},
		async set(items: Record<string, unknown>) {
			setStarted.resolve();
			if ("a" in items) await state.delaySet;
			Object.assign(data, structuredClone(items));
		},
		async remove(key: string) {
			delete data[key];
		},
	};
	Object.defineProperty(globalThis, "chrome", { configurable: true, value: { storage: { session: state } } });
	return state;
}

afterEach(() => restoreChrome());

test("remove follows in-flight set while another key can still load and persist", async () => {
	const state = setup({ a: [9], b: [2] });
	const gate = Promise.withResolvers<void>();
	state.delaySet = gate.promise;
	const a = new SessionValue<number[]>("a", () => []);
	a.seed([1]);
	const write = a.save();
	await state.setStarted;
	const removal = a.remove();
	const replacement = new SessionValue<number[]>("a", () => []);
	const reload = replacement.get();
	try {
		const b = new SessionValue<number[]>("b", () => []);
		(await b.get()).push(3);
		await b.save();
		expect(state.data.b).toEqual([2, 3]);
	} finally {
		gate.resolve();
		await Promise.all([write, removal]);
	}
	expect(await reload).toEqual([]);
	expect(state.data).toEqual({ b: [2, 3] });
});

test("old get resolving after remove cannot overwrite a freshly seeded replacement", async () => {
	const state = setup({ a: [1] });
	const gate = Promise.withResolvers<void>();
	state.delayGet = gate.promise;
	const a = new SessionValue<number[]>("a", () => []);
	const staleSave = a.save();
	await state.getStarted;
	await a.remove();
	expect(state.data).toEqual({});
	a.seed([2]);
	await a.save();
	gate.resolve();
	await staleSave;
	expect(await a.get()).toEqual([2]);
	expect(state.data).toEqual({ a: [2] });
});

test("two failed reads reject the shared load and the next request recovers the stored value", async () => {
	const state = setup({ a: [42] });
	state.failures = 2;
	const a = new SessionValue<number[]>("a", () => [], { readRetries: 1 });
	const results = await Promise.allSettled([a.get(), a.get()]);
	expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
	expect(state.reads).toBe(2);
	expect(await a.get()).toEqual([42]);
	expect(state.reads).toBe(3);
});

test("validation rejects malformed snapshots without discarding valid zero or writing a fallback", async () => {
	const state = setup({ a: "0", b: 0 });
	const options = { validate: (value: unknown): value is number => Number.isInteger(value) };
	const a = new SessionValue<number>("a", () => -1, options);
	const b = new SessionValue<number>("b", () => -1, options);
	expect(await Promise.all([a.get(), b.get()])).toEqual([-1, 0]);
	expect(state.data).toEqual({ a: "0", b: 0 });
});
