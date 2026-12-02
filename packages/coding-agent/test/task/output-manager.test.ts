import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentOutputManager, PINNED_HUD_TOGGLE_ID } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// Contract: subagent output ids are the requested name, used verbatim the first
// time and suffixed (`-2`, `-3`, …) only when the same name recurs. A parent
// prefix nests ids under it. On resume the manager scans existing output and
// child-session files so it never reuses a name that would clobber prior state.

/** A temp dir holding `files`, removed when disposed. */
async function withFiles(files: string[], run: (dir: string) => Promise<void>): Promise<void> {
	using tmp = TempDir.createSync("@omp-output-manager-");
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

	it("reserves lifecycle-known ids that no longer have files on disk", async () => {
		const mgr = new AgentOutputManager(() => null);
		await mgr.reserve(["Gone", "Other"]);
		expect(await mgr.allocate("Gone")).toBe("Gone-2");
		expect(await mgr.allocate("Fresh")).toBe("Fresh");
	});

	it("reserves the advisor transcript stem and the pinned-HUD toggle sentinel", async () => {
		const mgr = new AgentOutputManager(() => null);
		// `__advisor` would write `__advisor.jsonl`, colliding with the advisor transcript.
		expect(await mgr.allocate("__advisor")).toBe("__advisor-2");
		// The sentinel id would be indistinguishable from the jump-list expander row in click routing.
		expect(await mgr.allocate(PINNED_HUD_TOGGLE_ID)).toBe(`${PINNED_HUD_TOGGLE_ID}-2`);
		// Unrelated names sharing the prefixes are unaffected.
		expect(await mgr.allocate("__advisor-notes")).toBe("__advisor-notes");
		expect(await mgr.allocate("@omp:other")).toBe("@omp:other");
	});
});
