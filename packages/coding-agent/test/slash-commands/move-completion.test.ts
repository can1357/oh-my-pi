import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BUILTIN_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as piUtils from "@oh-my-pi/pi-utils";

describe("/move directory completion", () => {
	let tempDir: string;
	const move = BUILTIN_SLASH_COMMANDS.find(c => c.name === "move");

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-move-completion-"));
		vi.spyOn(piUtils, "getProjectDir").mockReturnValue(tempDir);
		const homeDir = path.join(tempDir, "fake-home");
		vi.spyOn(os, "homedir").mockReturnValue(homeDir);
		for (const dir of [
			"src",
			"scripts",
			"tests",
			"packages/coding-agent",
			"packages/tui",
			"My Project/src",
			"My Project/tests",
			"absolute-target",
			"fake-home/project-a",
			"fake-home/project-b",
		]) {
			await fs.mkdir(path.join(tempDir, dir), { recursive: true });
		}
		await fs.writeFile(path.join(tempDir, "README.md"), "");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it.each([
		["", ["src/", "tests/"], ["README.md"]],
		["sr", ["src/"], ["scripts/", "tests/"]],
		["packages/", ["packages/coding-agent/", "packages/tui/"], []],
		["./sr", ["./src/"], []],
		["My Project/sr", ["My Project/src/"], ["My Project/tests/"]],
		["~/", ["~/project-a/", "~/project-b/"], []],
	])("completes directories for %j", async (prefix, included, excluded) => {
		const values = (await move!.getArgumentCompletions!(prefix))?.map(item => item.value);
		for (const value of included) expect(values).toContain(value);
		for (const value of excluded) expect(values).not.toContain(value);
	});

	it("completes absolute paths", async () => {
		const labels = (await move!.getArgumentCompletions!(path.join(tempDir, "absolute-")))?.map(item => item.label);
		expect(labels).toContain("absolute-target/");
	});

	it("returns null for non-matching prefixes", async () => {
		expect(await move!.getArgumentCompletions!("xyz")).toBeNull();
	});
});
