import * as path from "node:path";

import { describe, expect, it } from "bun:test";
import {
	type EvalStateLanguage,
	type EvalStateUpdate,
	formatEvalStateContext,
	getEvalState,
	updateEvalState,
} from "../../src/eval/state";
import type { ToolSession } from "../../src/tools";

function toolSession(sessionId: string, cwd: string, ownerId?: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getEvalSessionId: () => sessionId,
		getEvalKernelOwnerId: () => ownerId ?? null,
	} as ToolSession;
}

/** Records a live (or, with `alive: false`, dead) runtime report for `session`. */
function report(
	session: ToolSession,
	language: EvalStateLanguage,
	kernelId: string,
	extra: Partial<EvalStateUpdate> = {},
) {
	updateEvalState(session, { language, kernelId, alive: true, ...extra });
}

const runtimes = (session: ToolSession) => getEvalState(session)?.runtimes;

describe("eval state registry", () => {
	it("shares an actual kernel identity without leaking across sessions or Python cwd variants", () => {
		const cwd = path.resolve("state-contract", "shared");
		report(toolSession("state-contract-shared", cwd), "python", "python-kernel-1", {
			environment: "managed",
			interpreter: "/managed/python",
			loadedPath: path.join(cwd, "first.py"),
		});

		expect(runtimes(toolSession("state-contract-shared", cwd))?.[0]).toMatchObject({
			kernelId: "python-kernel-1",
			generation: 1,
			alive: true,
			loadedPaths: [path.join(cwd, "first.py")],
		});
		expect(getEvalState(toolSession("state-contract-other", cwd))).toBeUndefined();
		const otherCwd = path.resolve("state-contract", "other-cwd");
		expect(getEvalState(toolSession("state-contract-shared", otherCwd))).toBeUndefined();
	});

	it("isolates an owner-scoped reset fork while preserving shared-kernel state", () => {
		const cwd = path.resolve("state-contract", "owner-fork");
		const parent = toolSession("state-contract-owner-fork", cwd, "parent");
		const child = toolSession("state-contract-owner-fork", cwd, "child");
		report(parent, "js", "shared-js", { loadedPath: path.join(cwd, "parent.ts") });
		expect(runtimes(child)?.[0]?.kernelId).toBe("shared-js");

		report(child, "js", "shared-js", { loadedPath: path.join(cwd, "shared-child.ts") });
		report(child, "js", "child-fork-js", { loadedPath: path.join(cwd, "child.ts") });

		expect(runtimes(parent)?.[0]).toMatchObject({
			kernelId: "shared-js",
			loadedPaths: [path.join(cwd, "parent.ts"), path.join(cwd, "shared-child.ts")],
		});
		expect(runtimes(child)?.[0]).toMatchObject({
			kernelId: "child-fork-js",
			generation: 2,
			loadedPaths: [path.join(cwd, "child.ts")],
		});

		report(parent, "js", "shared-js", { alive: false });
		expect(runtimes(parent)?.[0]?.alive).toBe(false);
		expect(runtimes(child)?.[0]?.alive).toBe(true);
	});

	it("clears loaded scripts on replacement and ignores a late death from the old kernel", () => {
		const cwd = path.resolve("state-contract", "generation");
		const session = toolSession("state-contract-generation", cwd);
		const interpreter = "/managed/python";
		report(session, "python", "old-kernel", { interpreter, loadedPath: path.join(cwd, "old.py") });
		report(session, "python", "new-kernel", { interpreter, loadedPath: path.join(cwd, "new.py") });
		report(session, "python", "old-kernel", { interpreter, alive: false });

		expect(runtimes(session)).toEqual([
			expect.objectContaining({
				kernelId: "new-kernel",
				generation: 2,
				alive: true,
				loadedPaths: [path.join(cwd, "new.py")],
			}),
		]);
	});

	it("partitions Python runtimes by effective interpreter and bounds loaded paths", () => {
		const cwd = path.resolve("state-contract", "interpreters");
		const session = toolSession("state-contract-interpreters", cwd);
		for (let index = 0; index < 14; index++) {
			report(session, "python", "python-a", {
				interpreter: "/managed/python-a",
				loadedPath: path.join(cwd, `script-${index}.py`),
			});
		}
		report(session, "python", "python-b", { interpreter: "/managed/python-b" });

		expect(runtimes(session)).toHaveLength(2);
		expect(runtimes(session)?.find(runtime => runtime.kernelId === "python-a")).toMatchObject({
			loadedPaths: Array.from({ length: 12 }, (_, index) => path.join(cwd, `script-${index + 2}.py`)),
			loadedPathsOmitted: 2,
		});
	});

	it("marks a dead runtime unavailable and explains an empty fresh-process resume", () => {
		const cwd = path.resolve("state-contract", "format");
		const session = toolSession("state-contract-format", cwd);
		report(session, "js", "js-kernel", {
			environment: "managed",
			interpreter: "Bun",
			loadedPath: path.join(cwd, "loaded.ts"),
		});
		report(session, "js", "js-kernel", { alive: false });

		const deadContext = formatEvalStateContext(session);
		expect(deadContext).toContain("JavaScript: dead; state is unavailable");
		expect(deadContext).toContain("loaded.ts");

		const resumeContext = formatEvalStateContext(toolSession("state-contract-fresh-host", cwd), {
			historyHasEval: true,
		});
		expect(resumeContext).toContain("were not restored");
		expect(resumeContext).toContain("re-run required setup");
	});
});
