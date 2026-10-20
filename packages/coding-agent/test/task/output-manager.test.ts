import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// Contract: subagent output ids are the requested name, cleaned to `A-Za-z0-9_-`,
// then used as is the first time and suffixed (`-2`, `-3`, …) only when the same
// name recurs. A parent prefix nests ids under it. On resume the manager scans
// existing output and child-session files so it never reuses a name that would
// clobber prior state.

/** A temp dir holding `files`, removed when disposed. */
async function withFiles(files: string[], run: (dir: string) => Promise<void>): Promise<void> {
	using tmp = TempDir.createSync("omp-output-manager-");
	for (const file of files) await Bun.write(path.join(tmp.path(), file), "prior");
	await run(tmp.path());
}

describe("AgentOutputManager", () => {
	it("uses the requested name verbatim and suffixes only on repeat, also under a parent prefix", async () => {
		const mgr = new AgentOutputManager(() => null);
		expect(await mgr.allocate("Anna")).toBe("Anna");
		expect(await mgr.allocate("Anna")).toBe("Anna-2");
		expect(await mgr.allocate("Anna")).toBe("Anna-3");
		expect(await mgr.allocate("Bob")).toBe("Bob");

		const nested = new AgentOutputManager(() => null, { parentPrefix: "Anna" });
		expect(await nested.allocate("Bob")).toBe("Anna.Bob");
		expect(await nested.allocate("Bob")).toBe("Anna.Bob-2");
		expect(await nested.allocate("Carol")).toBe("Anna.Carol");
	});

	it("reserves numeric names for PIDs only when cross-instance messaging is enabled", async () => {
		await withFiles(["Agent123.md"], async dir => {
			const manager = (crossInstance: boolean) =>
				new AgentOutputManager(() => dir, { settings: Settings.isolated({ "task.crossInstance": crossInstance }) });
			expect(await manager(false).allocate("123")).toBe("123");
			expect(await manager(true).allocate("123")).toBe("Agent123-2");
		});
	});

	it("restarts a generated collision chain from its root instead of growing the chain", async () => {
		const mgr = new AgentOutputManager(() => null);
		expect(await mgr.allocate("Worker")).toBe("Worker");
		expect(await mgr.allocate("Worker")).toBe("Worker-2");
		// Re-spawning a manager-generated suffixed id must not yield `Worker-2-2`.
		expect(await mgr.allocate("Worker-2")).toBe("Worker-3");
		expect(await mgr.allocate("Worker-3")).toBe("Worker-4");
	});

	it("keeps a literal numeric suffix even when its un-suffixed prefix is also taken", async () => {
		const mgr = new AgentOutputManager(() => null);
		expect(await mgr.allocate("gpt-5")).toBe("gpt-5");
		expect(await mgr.allocate("gpt")).toBe("gpt");
		// `gpt-5` was requested literally rather than generated from `gpt`, so it suffixes to `gpt-5-2`.
		expect(await mgr.allocate("gpt-5")).toBe("gpt-5-2");
		// Re-requesting the generated `gpt-5-2` restarts from `gpt-5` rather than `gpt-5-2-2`.
		expect(await mgr.allocate("gpt-5-2")).toBe("gpt-5-3");
	});

	it("scans existing output files so a resume never clobbers prior outputs", async () => {
		// Unrelated tool artifacts (numeric `.log` ids) must not be mistaken for names.
		await withFiles(["Anna.md", "Anna-2.md", "Bob.jsonl", "7.bash.log"], async dir => {
			const mgr = new AgentOutputManager(() => dir);
			expect(await mgr.allocate("Anna")).toBe("Anna-3");
			// A child JSONL without a result markdown still reserves its worker id.
			expect(await mgr.allocate("Bob")).toBe("Bob-2");
		});
	});

	it("awaits one disk scan before concurrent allocations", async () => {
		await withFiles(["Anna.jsonl"], async dir => {
			const mgr = new AgentOutputManager(() => dir);
			expect(await Promise.all([mgr.allocate("Anna"), mgr.allocate("Anna")])).toEqual(["Anna-2", "Anna-3"]);
		});
	});

	it("only counts files within its own prefix scope on resume", async () => {
		// A different parent's child must be ignored by Anna's manager.
		await withFiles(["Anna.Bob.md", "Anna.Bob.Carol.md", "Other.Bob.md"], async dir => {
			const mgr = new AgentOutputManager(() => dir, { parentPrefix: "Anna" });
			expect(await mgr.allocate("Bob")).toBe("Anna.Bob-2");
			expect(await mgr.allocate("Dave")).toBe("Anna.Dave");
		});
	});

	it("matches its parent prefix on disk without regard to letter case", async () => {
		// `anna.Bob.jsonl` and `Anna.Bob.jsonl` name one transcript on a case-insensitive volume.
		await withFiles(["anna.Bob.jsonl", "Other.Carol.md"], async dir => {
			const mgr = new AgentOutputManager(() => dir, { parentPrefix: "Anna" });
			expect(await mgr.allocate("bob")).toBe("Anna.bob-2");
			expect(await mgr.allocate("Carol")).toBe("Anna.Carol");
		});
	});

	it("scans the folder that holds its parent's child transcripts when nested", async () => {
		// Anna's children write `<root>/Anna/Anna.<id>.jsonl`; scanning `<root>` would reuse `bob` and clobber its transcript.
		await withFiles(["Anna/Anna.bob.jsonl"], async dir => {
			const options = { parentPrefix: "Anna", getSessionFile: () => path.join(dir, "Anna.jsonl") };
			const mgr = new AgentOutputManager(() => dir, options);
			expect(await mgr.allocate("bob")).toBe("Anna.bob-2");
			expect(await mgr.allocate("Carol")).toBe("Anna.Carol");
		});
	});

	it("reserves remote transcript names when the local artifacts are gone", async () => {
		using tmp = TempDir.createSync("omp-output-manager-");
		const storage = new MemorySessionStorage();
		await storage.writeText(tmp.join("Anna", "anna.Bob.jsonl"), "prior transcript");
		const manager = new AgentOutputManager(() => tmp.path(), {
			parentPrefix: "Anna",
			getSessionFile: () => tmp.join("Anna.jsonl"),
			sessionStorage: storage,
		});
		expect(await manager.allocate("bob")).toBe("Anna.bob-2");
	});

	it("matches its parent prefix in reserved ids without regard to letter case", async () => {
		const mgr = new AgentOutputManager(() => null, { parentPrefix: "Anna" });
		await mgr.reserve(["ANNA.Dave", "Other.Eve"]);
		expect(await mgr.allocate("dave")).toBe("Anna.dave-2");
		expect(await mgr.allocate("Eve")).toBe("Anna.Eve");
	});

	it("reserves lifecycle-known ids that no longer have files on disk", async () => {
		const mgr = new AgentOutputManager(() => null);
		await mgr.reserve(["Gone", "Other"]);
		expect(await mgr.allocate("Gone")).toBe("Gone-2");
		expect(await mgr.allocate("Fresh")).toBe("Fresh");
	});

	it("reserves the advisor transcript stem", async () => {
		const mgr = new AgentOutputManager(() => null);
		// `__advisor` would write `__advisor.jsonl`, colliding with the advisor transcript.
		expect(await mgr.allocate("__advisor")).toBe("__advisor-2");
		// Unrelated names that begin like a reserved name are unaffected.
		expect(await mgr.allocate("__advisor-notes")).toBe("__advisor-notes");
		expect(await mgr.allocate("omp-other")).toBe("omp-other");
	});

	it("reserves each fixed entry name of the session folder, in any letter case", async () => {
		// Each name is an entry the session folder keeps; an id writes `<id>.jsonl` and takes `<id>/` as its
		// own folder. Any letter case, because a case-insensitive volume folds it.
		const names = ["Local", "btw-history", "annotation-drafts", "blobs", "changes", "mcp", "url-search"];
		const ids = await Promise.all(names.map(name => new AgentOutputManager(() => null).allocate(name)));
		expect(ids).toEqual(names.map(name => `${name}-2`));
		// Names that only share a prefix keep their names.
		const mgr = new AgentOutputManager(() => null);
		expect(await mgr.allocate("localhost")).toBe("localhost");
		expect(await mgr.allocate("local-notes")).toBe("local-notes");
		expect(await mgr.allocate("mcp-server")).toBe("mcp-server");
		expect(await mgr.allocate("changes-log")).toBe("changes-log");
	});

	it("cleans a requested name before it tests it against the reserved names", async () => {
		// Uncleaned, `./local` dodges the `local` reservation yet names the session's `local/` folder.
		expect(await new AgentOutputManager(() => null).allocate("./local")).toBe("local-2");
		expect(await new AgentOutputManager(() => null).allocate("../x")).toBe("x");
	});

	it("keeps a fixed session-folder name under a parent prefix", async () => {
		// `Anna.local` names no entry of the session folder, so bumping it would rename the child for nothing.
		const mgr = new AgentOutputManager(() => null, { parentPrefix: "Anna" });
		expect(await mgr.allocate("local")).toBe("Anna.local");
		expect(await mgr.allocate("mcp")).toBe("Anna.mcp");
	});

	it("reserves Windows device names for a top-level id, in any letter case", async () => {
		// Windows cannot create `CON.jsonl` or `CON/`, so a subagent given a device name could not start there.
		const names = ["con", "C.O.N", "com1", "LPT9"];
		const ids = await Promise.all(names.map(name => new AgentOutputManager(() => null).allocate(name)));
		expect(ids).toEqual(["con-2", "CON-2", "com1-2", "LPT9-2"]);
		// Names that only share a prefix keep their names.
		const mgr = new AgentOutputManager(() => null);
		expect(await mgr.allocate("CONSOLE")).toBe("CONSOLE");
		expect(await mgr.allocate("nullable")).toBe("nullable");
		expect(await mgr.allocate("COM10")).toBe("COM10");
	});

	it("keeps a device name under a parent prefix", async () => {
		// `Anna.CON` is no device name on Windows, so bumping it would rename the nested child for nothing.
		const mgr = new AgentOutputManager(() => null, { parentPrefix: "Anna" });
		expect(await mgr.allocate("CON")).toBe("Anna.CON");
		expect(await mgr.allocate("nul")).toBe("Anna.nul");
	});

	it("keeps ids unique without regard to letter case, in the case each was asked for", async () => {
		// Two ids that differ only in letter case name one transcript on a case-insensitive volume.
		const mgr = new AgentOutputManager(() => null);
		expect([await mgr.allocate("Anna"), await mgr.allocate("anna"), await mgr.allocate("ANNA")]).toEqual([
			"Anna",
			"anna-2",
			"ANNA-3",
		]);
		await mgr.reserve(["Gone"]);
		expect(await mgr.allocate("gone")).toBe("gone-2");
		await withFiles(["Bob.jsonl"], async dir => {
			expect(await new AgentOutputManager(() => dir).allocate("bob")).toBe("bob-2");
		});
	});
});
