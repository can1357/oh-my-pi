import { expect, it } from "bun:test";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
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
