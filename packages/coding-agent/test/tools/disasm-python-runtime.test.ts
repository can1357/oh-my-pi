import { expect, it } from "bun:test";
import { DisasmUnavailableError, type WorkerRuntime } from "@oh-my-pi/pi-coding-agent/disasm/backend";
import { memoizeWorkerRuntime } from "@oh-my-pi/pi-coding-agent/disasm/python-runtime";

const runtime: WorkerRuntime = { pythonPath: "/usr/bin/python3", env: {} };

/** A resolver that records each run and settles when the test says so. */
function controlled() {
	const pending: PromiseWithResolvers<WorkerRuntime>[] = [];
	const resolve = () => {
		pending.push(Promise.withResolvers<WorkerRuntime>());
		return pending[pending.length - 1].promise;
	};
	return { pending, resolve };
}

it("shares one resolution between concurrent and later callers of the same backend and inputs", async () => {
	const { pending, resolve } = controlled();
	const inputs = ["/usr/bin/python3", "/opt/shared-install", "/work/shared"];
	const callers = [memoizeWorkerRuntime("ida", inputs, resolve), memoizeWorkerRuntime("ida", [...inputs], resolve)];
	pending[0].resolve(runtime);
	expect(await Promise.all(callers)).toEqual([runtime, runtime]);
	expect(await memoizeWorkerRuntime("ida", inputs, resolve)).toBe(runtime);
	expect(pending).toHaveLength(1);
});

it("resolves separately for another backend, another input, and an unset input", () => {
	const { pending, resolve } = controlled();
	void memoizeWorkerRuntime("ida", ["py", "/opt/split", "/work/split"], resolve);
	void memoizeWorkerRuntime("binja", ["py", "/opt/split", "/work/split"], resolve);
	void memoizeWorkerRuntime("ida", ["py", "/opt/split", "/work/elsewhere"], resolve);
	// Unset is its own value, and positions do not run together.
	void memoizeWorkerRuntime("ida", [undefined, "/opt/split", "/work/split"], resolve);
	void memoizeWorkerRuntime("ida", ["py", undefined, "/opt/split/work/split"], resolve);
	expect(pending).toHaveLength(5);
});

it("evicts a failed resolution so the next call retries, and reports the failure to everyone waiting on it", async () => {
	const { pending, resolve } = controlled();
	const inputs = [undefined, "/opt/retry-install", "/work/retry"];
	const callers = [memoizeWorkerRuntime("binja", inputs, resolve), memoizeWorkerRuntime("binja", inputs, resolve)];
	pending[0].reject(new DisasmUnavailableError("no interpreter"));
	for (const caller of callers) await expect(caller).rejects.toThrow("no interpreter");
	const retry = memoizeWorkerRuntime("binja", inputs, resolve);
	pending[1].resolve(runtime);
	expect(await retry).toBe(runtime);
});
