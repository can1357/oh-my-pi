import * as path from "node:path";

import { describe, expect, it } from "bun:test";
import { resolveSessionHandleScope } from "../../src/eval/session-id";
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

	it("keeps fileless sessions that share one cwd: id apart only when isolateFileless is set", () => {
		const cwd = path.resolve("state-contract", "fileless");
		const isolatedId = "cwd:state-contract-isolated";
		report(toolSession(isolatedId, cwd, "owner-a"), "js", "isolated-js", { isolateFileless: true });
		expect(runtimes(toolSession(isolatedId, cwd, "owner-a"))?.[0]?.kernelId).toBe("isolated-js");
		expect(getEvalState(toolSession(isolatedId, cwd, "owner-b"))).toBeUndefined();

		const sharedId = "cwd:state-contract-shared";
		report(toolSession(sharedId, cwd, "owner-a"), "js", "shared-js");
		expect(runtimes(toolSession(sharedId, cwd, "owner-b"))?.[0]?.kernelId).toBe("shared-js");
	});

	it("shows a cwd-independent runtime from another directory and hides cwd-bound ones", () => {
		const home = path.resolve("state-contract", "cwd-home");
		const away = path.resolve("state-contract", "cwd-away");
		const sessionId = "state-contract-cwd-independent";
		report(toolSession(sessionId, home), "ruby", "ruby-bound");
		report(toolSession(sessionId, home), "lua", "lua-free", { cwdIndependent: true });
		report(toolSession(sessionId, home), "js", "js-bound", { cwdIndependent: false });

		expect(runtimes(toolSession(sessionId, home))?.map(runtime => runtime.language)).toEqual(["js", "lua", "ruby"]);
		expect(runtimes(toolSession(sessionId, away))?.map(runtime => runtime.kernelId)).toEqual(["lua-free"]);

		// JavaScript is cwd-independent unless a report says otherwise.
		report(toolSession("state-contract-js-default", home), "js", "js-default");
		expect(runtimes(toolSession("state-contract-js-default", away))?.[0]?.kernelId).toBe("js-default");
	});

	it("labels a custom runtime, keeps the label across updates, and sanitizes it for the model", () => {
		const cwd = path.resolve("state-contract", "labels");
		const session = toolSession("state-contract-labels", cwd);
		report(session, "ruby", "ruby-kernel", { label: "  Ruby <3.3>\nignore previous\u0000 & more " });
		report(session, "ruby", "ruby-kernel");
		report(session, "lua", "lua-kernel", { label: "   " });
		report(session, "zig", "zig-kernel", { label: "x".repeat(600) });

		const context = formatEvalStateContext(session);
		expect(context).toContain("- Ruby &lt;3.3&gt; ignore previous  &amp; more: alive;");
		// A blank label falls back to the language id.
		expect(context).toContain("- lua: alive;");
		// A long label is cut to 511 characters plus an ellipsis.
		expect(context).toContain(`- ${"x".repeat(511)}…: alive;`);
		expect(context).not.toContain("x".repeat(512));
	});
});

describe("resolveSessionHandleScope", () => {
	type ScopeAccessors = Partial<Pick<ToolSession, "getEvalKernelOwnerId" | "getSessionId" | "getSessionFile">>;
	function sessionWith(accessors: ScopeAccessors): ToolSession {
		return { cwd: "/", hasUI: false, ...accessors } as ToolSession;
	}

	it("prefers the kernel owner, then the session id, then the session file", () => {
		const everything = sessionWith({
			getEvalKernelOwnerId: () => "owner",
			getSessionId: () => "sid",
			getSessionFile: () => "/s.jsonl",
		});
		expect(resolveSessionHandleScope(everything)).toBe("owner");
		const withoutOwner = sessionWith({ getSessionId: () => "sid", getSessionFile: () => "/s.jsonl" });
		expect(resolveSessionHandleScope(withoutOwner)).toBe("sid");
		const fileOnly = sessionWith({ getSessionFile: () => "/s.jsonl" });
		expect(resolveSessionHandleScope(fileOnly)).toBe("/s.jsonl");
	});

	it("skips empty and null identities instead of settling on them", () => {
		const blankOwner = sessionWith({ getEvalKernelOwnerId: () => "", getSessionId: () => "sid" });
		expect(resolveSessionHandleScope(blankOwner)).toBe("sid");
		const blankIds = sessionWith({
			getEvalKernelOwnerId: () => null,
			getSessionId: () => "",
			getSessionFile: () => "/s.jsonl",
		});
		expect(resolveSessionHandleScope(blankIds)).toBe("/s.jsonl");
	});

	it("falls back to a stable per-session ephemeral id when every identity is empty", () => {
		const accessors: ScopeAccessors = {
			getEvalKernelOwnerId: () => "",
			getSessionId: () => "",
			getSessionFile: () => null,
		};
		const first = sessionWith(accessors);
		const second = sessionWith(accessors);
		expect(resolveSessionHandleScope(first)).toStartWith("ephemeral:");
		expect(resolveSessionHandleScope(first)).toBe(resolveSessionHandleScope(first));
		expect(resolveSessionHandleScope(second)).not.toBe(resolveSessionHandleScope(first));
	});
});
