import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { cfgReadSummarizeEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const PUT_ALPHA = "PUT 1-1:\n+ALPHA\n";
const applyPatch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch", ""].join("\n");

// Regression: reading a file outside the session cwd and then editing it anchored on the emitted hashline header.
// The header used to collapse to the bare filename; out-of-tree the edit tool refuses to rebind a bare name, so the
// path resolved against cwd and failed with "File not found". The header now carries the full out-of-cwd path.
describe("read → edit round-trip for out-of-cwd files", () => {
	const dirs: string[] = [];
	let cwdDir: string;
	let session: ToolSession;

	async function tempDir(parent: string, prefix: string): Promise<string> {
		const dir = await fs.mkdtemp(path.join(parent, prefix));
		dirs.push(dir);
		return dir;
	}
	/** Reads `target` and returns the hashline header it emitted. */
	async function readHeader(target: string): Promise<string> {
		const result = await new ReadTool(session).execute("read", { path: target });
		const text = result.content.flatMap(c => (c.type === "text" ? [c.text] : [])).join("\n");
		expect(text).toContain("alpha");
		return text.split("\n")[0]!;
	}
	const hashlineEdit = (input: string) => new EditTool(session, "hashline").execute("edit", { input });

	beforeEach(async () => {
		cwdDir = await tempDir(os.tmpdir(), "read-edit-cwd-");
		const settings = Settings.isolated();
		cfgEditMode.set(settings, "hashline");
		cfgReadSummarizeEnabled.set(settings, false);
		session = {
			cwd: cwdDir,
			hasUI: false,
			getSessionFile: () => path.join(cwdDir, "session.jsonl"),
			getSessionSpawns: () => "*",
			getArtifactsDir: () => path.join(cwdDir, "artifacts"),
			allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwdDir, "artifact-1.log") }),
			settings,
		} as unknown as ToolSession;
	});

	afterEach(async () => {
		for (const dir of dirs.splice(0)) await removeWithRetries(dir);
	});

	it("anchors the out-of-cwd path in the header so a follow-up edit lands", async () => {
		const outDir = await tempDir(os.tmpdir(), "read-edit-out-");
		const outFile = path.join(outDir, "settings.json");
		await Bun.write(outFile, "alpha\nbeta\n");
		const header = await readHeader(outFile);
		// The header must carry the directory, or the edit would resolve the bare name against cwd and miss.
		expect(header).toMatch(/^\[.+settings\.json#[0-9A-F]{4}\]$/);
		expect(header).toContain(path.basename(outDir));
		const result = await hashlineEdit(`${header}\n${PUT_ALPHA}`);
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(outFile).text()).toBe("ALPHA\nbeta\n");
	});

	it("round-trips a home-relative path through read and edit", async () => {
		const homeFile = path.join(await tempDir(os.homedir(), ".omp-read-edit-"), "settings.txt");
		await Bun.write(homeFile, "alpha\nbeta\n");
		const header = await readHeader(`~/${path.relative(os.homedir(), homeFile)}`);
		const result = await hashlineEdit(`${header}\n${PUT_ALPHA}`);
		expect(result.isError).not.toBe(true);
		expect(await Bun.file(homeFile).text()).toBe("ALPHA\nbeta\n");
	});

	it("keeps an in-cwd relative path so an existing basename cannot capture a follow-up edit", async () => {
		const rootFile = path.join(cwdDir, "settings.json");
		const nestedFile = path.join(cwdDir, "src", "settings.json");
		await Promise.all([Bun.write(rootFile, "root\n"), Bun.write(nestedFile, "alpha\nbeta\n")]);
		const header = await readHeader(nestedFile);
		// A bare `settings.json` would resolve to the existing cwd file; display paths always use `/`.
		expect(header).toBe(`[src/settings.json#${header.slice(-5, -1)}]`);
		await hashlineEdit(`${header}\nPUT 1.=1:\n+ALPHA\n`);
		expect(await Bun.file(nestedFile).text()).toBe("ALPHA\nbeta\n");
		expect(await Bun.file(rootFile).text()).toBe("root\n");
	});

	it.each([
		["replace", (file: string) => ({ path: file, old_string: "alpha", new_string: "ALPHA" })],
		["patch", (file: string) => ({ path: file, edits: [{ op: "update" as const, diff: "@@\n-alpha\n+ALPHA" }] })],
		["apply_patch", (file: string) => ({ input: applyPatch(`*** Update File: ${file}`, "@@", "-alpha", "+ALPHA") })],
	] as const)("uses the read-resolved workspace suffix in %s mode", async (mode, params) => {
		const fileName = `${mode}.txt`;
		const workspaceFile = path.join(cwdDir, "src", fileName);
		await Bun.write(workspaceFile, "alpha\nbeta\n");
		cfgEditMode.set(session.settings, mode);
		await readHeader(fileName);
		await new EditTool(session).execute("edit", params(fileName));
		expect(await Bun.file(workspaceFile).text()).toBe("ALPHA\nbeta\n");
	});

	it("keeps the resolved workspace target across delete/add hunks for the same authored path", async () => {
		const workspaceFile = path.join(cwdDir, "src", "recreate.txt");
		await Bun.write(workspaceFile, "alpha\nbeta\n");
		cfgEditMode.set(session.settings, "apply_patch");
		await readHeader("recreate.txt");
		await new EditTool(session).execute("edit", {
			input: applyPatch("*** Delete File: recreate.txt", "*** Add File: recreate.txt", "+rewritten"),
		});
		expect(await Bun.file(workspaceFile).text()).toBe("rewritten\n");
		expect(await Bun.file(path.join(cwdDir, "recreate.txt")).exists()).toBe(false);
	});
});
