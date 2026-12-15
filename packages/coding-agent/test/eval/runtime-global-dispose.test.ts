import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import { collectHooks } from "../helpers/codingagen-11";

const GLOBAL_KEYS = ["__omp_import__", "read", "reactivatedProbe", "gate"] as const;
const globals = globalThis as Record<string, unknown>;
const hooks = collectHooks().hooks;

describe("JsRuntime global disposal", () => {
	let before: Map<string, { exists: boolean; value: unknown }>;
	const runtimes: JsRuntime[] = [];
	const create = (sessionId: string) => {
		const runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId });
		runtimes.push(runtime);
		return runtime;
	};

	beforeEach(() => {
		before = new Map(GLOBAL_KEYS.map(key => [key, { exists: key in globals, value: globals[key] }]));
	});

	afterEach(() => {
		for (const runtime of runtimes.splice(0)) runtime.dispose();
		for (const [key, state] of before) {
			if (state.exists) globals[key] = state.value;
			else delete globals[key];
		}
	});

	it("keeps newer same-realm runtime globals after disposing an older runtime, then restores the originals", () => {
		const first = create("first");
		const firstImport = globals.__omp_import__;
		expect(typeof firstImport).toBe("function");
		expect(typeof globals.read).toBe("function");
		const second = create("second");
		const secondImport = globals.__omp_import__;
		expect(secondImport).not.toBe(firstImport);

		first.dispose();
		expect(globals.__omp_import__).toBe(secondImport);
		expect(globals.__omp_helpers__).toBe(second.helpers);
		expect(typeof globals.read).toBe("function");

		second.dispose();
		for (const key of ["__omp_import__", "read"]) {
			const state = before.get(key)!;
			if (state.exists) expect(globals[key]).toBe(state.value);
			else expect(key in globals).toBe(false);
		}
	});

	it("reactivates older same-realm runtime globals when no other run is active", async () => {
		const first = create("first-reactivated");
		const second = create("second-reactivated");
		expect(globals.__omp_helpers__).toBe(second.helpers);
		first.setCwd(process.cwd());
		expect(globals.__omp_helpers__).toBe(first.helpers);
		first.setRunScope({ reactivatedProbe: 7 });
		expect(globals.reactivatedProbe).toBe(7);
		expect(await first.run("1 + 6;", undefined, hooks)).toBe(7);
		second.setCwd(process.cwd());
		expect(globals.__omp_helpers__).toBe(second.helpers);
	});

	it("defers cross-runtime setCwd while another same-realm runtime is running", async () => {
		const first = create("first-overlap");
		const second = create("second-overlap");
		const gate = Promise.withResolvers<void>();
		const pendingCwd = `${process.cwd()}/pending-same-realm-cwd`;

		second.setRunScope({ gate: gate.promise });
		const activeSecond = second.run("await gate;", undefined, hooks);
		try {
			// Local cwd may be stamped without stealing the active realm.
			first.setCwd(pendingCwd);
			expect(first.cwd).toBe(pendingCwd);
			expect(globals.__omp_helpers__).toBe(second.helpers);
			await expect(first.run("1", undefined, hooks)).rejects.toThrow(
				"Cannot run code while another same-realm JS runtime is running",
			);
		} finally {
			gate.resolve();
			await activeSecond;
		}
		// The deferred cwd must reach this runtime's next run WITHOUT a second
		// setCwd: the saved __omp_session__ stack entry carries the new value.
		expect(await first.run("__omp_session__.cwd", undefined, hooks)).toBe(pendingCwd);
		expect(first.cwd).toBe(pendingCwd);
		expect(globals.__omp_helpers__).toBe(first.helpers);
		expect(globals.__omp_session__).toMatchObject({ cwd: pendingCwd });
	});

	it("setCwd on a disposed runtime still throws", () => {
		const runtime = create("disposed-setcwd");
		runtime.dispose();
		expect(() => runtime.setCwd(process.cwd())).toThrow("Cannot set cwd on a disposed JS runtime");
	});
});
