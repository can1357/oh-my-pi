import { expect, it } from "bun:test";
import * as path from "node:path";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { TempDir } from "@oh-my-pi/pi-utils";

it("restores nested-repo patch files beside a persisted transcript in capture order", async () => {
	using tempDir = TempDir.createSync("@omp-artifacts-nested-");
	const dir = tempDir.path();
	const agentDir = path.join(dir, "main");
	const transcript = [
		{ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" },
		{
			type: "session_init",
			id: "si",
			parentId: "s0",
			timestamp: "2026-08-07T10:34:38.000Z",
			agent: "task",
			task: "t",
		},
	];
	await Bun.write(path.join(dir, "main.jsonl"), "");
	await Bun.write(
		path.join(agentDir, "Worker.jsonl"),
		`${transcript.map(entry => JSON.stringify(entry)).join("\n")}\n`,
	);
	// Written out of lexical order on purpose: index 10 sorts before 2 as text. Other's patch is not Worker's.
	for (const name of [
		"Worker.patch",
		"Worker.nested-10-vendor_tools.patch",
		"Worker.nested-2-lib.patch",
		"Worker.nested-0-engine.patch",
		"Other.nested-0-engine.patch",
	]) {
		await Bun.write(path.join(agentDir, name), "diff --git a/x b/x\n");
	}

	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, path.join(dir, "main.jsonl"));

	const history = registry.get("Worker")?.history;
	expect(history?.patchPath).toBe(path.join(agentDir, "Worker.patch"));
	expect(history?.nestedPatchPaths).toEqual(
		["Worker.nested-0-engine.patch", "Worker.nested-2-lib.patch", "Worker.nested-10-vendor_tools.patch"].map(name =>
			path.join(agentDir, name),
		),
	);
});

it("counts a restored subagent in the subagent tree cost of the session whose tree it was restored from", async () => {
	// Regression: a subagent restored from disk leaves its session's subagent tree cost when that total is taken
	// by the session's id rather than its file (a run with no session file), or counts in another main
	// session's total.
	using tempDir = TempDir.createSync("@omp-artifacts-root-session-");
	const dir = tempDir.path();
	const rootFile = path.join(dir, "main.jsonl");
	await Bun.write(
		rootFile,
		`${JSON.stringify({ type: "session", id: "root-session", timestamp: "2026-08-07T10:30:00.000Z" })}\n`,
	);
	const transcript = [
		{ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" },
		{
			type: "session_init",
			id: "si",
			parentId: "s0",
			timestamp: "2026-08-07T10:34:38.000Z",
			agent: "task",
			task: "t",
		},
		{
			type: "message",
			id: "a1",
			parentId: "si",
			timestamp: "2026-08-07T10:35:00.000Z",
			message: {
				role: "assistant",
				content: [],
				provider: "anthropic",
				model: "claude-sonnet-5",
				stopReason: "stop",
				usage: { input: 10, output: 20, totalTokens: 30, cost: { total: 0.5 } },
			},
		},
	];
	await Bun.write(
		path.join(dir, "main", "Worker.jsonl"),
		`${transcript.map(entry => JSON.stringify(entry)).join("\n")}\n`,
	);

	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, rootFile);
	expect(registry.get("Worker")?.history?.rootSessionId).toBe("root-session");

	const total = (rootSessionFile: string | undefined, rootSessionId: string): number =>
		sumSubagentTreeCost({
			refs: registry.list(),
			observers: new SessionObserverRegistry(),
			rootSessionFile,
			rootSessionId,
			sessionCosts: new WeakMap(),
		}).cost;
	expect(total(undefined, "root-session")).toBeCloseTo(0.5, 10);
	// Another main session's total leaves it out even with this tree's file: the id its record names wins over it.
	expect(total(rootFile, "other-session")).toBe(0);

	// A fork that copied this tree carried the live ref onto its id; scanning this tree again (switching back to it)
	// counts the subagent here again.
	registry.setHistory("Worker", { rootSessionId: "fork-session" });
	await registerPersistedSubagents(registry, rootFile);
	expect(total(undefined, "root-session")).toBeCloseTo(0.5, 10);
}, 15_000);
