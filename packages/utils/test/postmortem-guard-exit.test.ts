import { describe, expect, it } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";

// Regression for #11789: host-owned hard exits (composer double-Ctrl-C, input-controller stuck-teardown) can fire while
// an extension-load `withHostGuard` window has swapped process.exit/process.reallyExit for stubs that throw
// ExtensionExitError. `postmortem.exitProcess` must terminate through the native primitive even when the exit chain is
// poisoned by nested guard stubs, instead of re-entering the guard and looping the unhandled-rejection storm.

const directFlag = "--guard-exit-direct-child";
const fatalFlag = "--guard-exit-fatal-child";

/**
 * Makes each exit global `outerStub -> innerStub -> native`: a single unwrap lands on a still-throwing stub; only a
 * full chain walk reaches native.
 */
function poisonExitChain(): void {
	for (const name of ["reallyExit", "exit"] as const) {
		if (typeof process[name] !== "function") continue;
		let target: unknown = process[name];
		for (const level of ["inner", "outer"]) {
			const stub = () => {
				const err = new Error(`${level} ${name} stub`);
				err.name = "ExtensionExitError";
				throw err;
			};
			Reflect.set(stub, postmortem.NATIVE_PROCESS_EXIT, target);
			target = stub;
		}
		Reflect.set(process, name, target);
	}
}

if (process.argv.includes(directFlag)) {
	// Host callsite behavior: a hard exit issued while the guard chain is poisoned.
	poisonExitChain();
	postmortem.exitProcess(130);
	process.stderr.write("REACHED-END\n");
} else if (process.argv.includes(fatalFlag)) {
	postmortem.installProcessHandlers();
	// A raw guard throw reaches the global fatal handler, whose exitProcess(1) must terminate rather than re-throw.
	poisonExitChain();
	const err = new Error("Module called process.exit(130) during guarded extension/hook loading");
	err.name = "ExtensionExitError";
	void Promise.reject(err);
	await Promise.withResolvers<never>().promise;
} else {
	describe("postmortem guard-window exit (#11789)", () => {
		async function runChild(flag: string) {
			const child = Bun.spawn([process.execPath, "run", import.meta.path, flag], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			return { exitCode, stdout, stderr };
		}

		it("exits with the requested code through a poisoned guard chain", async () => {
			const result = await runChild(directFlag);
			expect(result.exitCode).toBe(130);
			expect(result.stdout).toBe("");
			expect(result.stderr).not.toContain("REACHED-END");
			expect(result.stderr).not.toContain("ExtensionExitError");
		});

		it("bounds the fatal path to a single rejection instead of an ExtensionExitError storm", async () => {
			// An unfixed exitProcess re-throws and loops; the child never exits and bun's per-test timeout surfaces it.
			const result = await runChild(fatalFlag);
			expect(result.exitCode).toBe(1);
			expect(result.stderr.split("[Unhandled Rejection]")).toHaveLength(2);
			expect(result.stderr).toContain("ExtensionExitError");
		});
	});
}
