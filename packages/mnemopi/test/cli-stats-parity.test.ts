import { capture, isolatedDataDir, owned } from "./helpers/Umnemopi1";
import { describe, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { memoryStats, runCli } from "@oh-my-pi/pi-mnemopi/cli";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { runDiagnostics } from "@oh-my-pi/pi-mnemopi/diagnose";

const root = isolatedDataDir();

async function printedStats(dataDir: string): Promise<string> {
	const io = capture({ dataDir });
	expect(await runCli(["stats"], io.context)).toBe(0);
	expect(io.stderr).toBe("");
	return io.stdout;
}

describe("CLI stats parity", () => {
	it("uses the configured data directory and reports current counts in text and JSON", async () => {
		const dataDir = join(root(), "custom");
		mkdirSync(dataDir);
		const dbPath = join(dataDir, "mnemopi.db");
		using memory = owned(new BeamMemory({ dbPath }));
		expect(await printedStats(dataDir)).toContain("Knowledge triples: 0");

		const id = memory.remember("working note");
		memory.consolidateToEpisodic("episodic summary", [id], "test");
		memory.db.run(
			"INSERT INTO triples (subject, predicate, object, source) VALUES ('Alice', 'likes', 'TypeScript', 'test')",
		);
		const output = await printedStats(dataDir);
		for (const line of [
			"Working memory: 1",
			"Episodic memory: 1",
			"Knowledge triples: 1",
			"Banks: default",
			dbPath,
		]) {
			expect(output).toContain(line);
		}
		expect(memoryStats(memory, dataDir)).toMatchObject({
			beam: { working_memory: { total: 1 }, episodic_memory: { total: 1 }, triples: { total: 1 } },
			banks: ["default"],
			database: dbPath,
		});
	});
});

describe("mnemopi-stats diagnostic behavior parity", () => {
	it("diagnostics initialize missing databases gracefully and report zero counts", () => {
		const dbPath = join(root(), "empty", "mnemopi.db");
		mkdirSync(join(root(), "empty"), { recursive: true });
		const result = runDiagnostics({ dbPath, dataDir: join(root(), "empty") });
		expect(result.database).toBe(dbPath);
		expect(result.key_findings).toEqual([]);
		expect(result.entries.some(entry => entry.check === "working_memory_count" && entry.status === "0")).toBe(true);
		expect(result.entries.some(entry => entry.check === "triples_count" && entry.status === "0")).toBe(true);
	});
});
