import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { fileToolSession } from "./helpers/Ucodingagen24";

const payload = (path: string, from: string, to: string) => `@@:open ${path}\n@@:find\n${from}\n@@:rep\n${to}\n`;

describe("an @@ edit stays in the repository of its first file", () => {
	let dir: TempDir;
	const at = (file: string) => dir.join(file).replaceAll("\\", "/");
	const text = (file: string) => Bun.file(dir.join(file)).text();
	const edit = (input: string) =>
		new EditTool(fileToolSession(dir.join("repo"), Settings.isolated()), "sloppy").execute("edit", { input });

	beforeEach(async () => {
		dir = TempDir.createSync("pi-edit-payload-scope-");
		await Bun.write(dir.join("repo/notes.md"), "old\n");
		await Bun.write(dir.join("repo/src/other.ts"), "one\n");
		await Bun.write(dir.join("home/.bashrc"), "alias\n");
		await $`git init -q`.cwd(dir.join("repo")).quiet();
		await Bun.write(dir.join("repo/.git/hooks/pre-commit"), "exit 0\n");
	});
	afterEach(() => dir.removeSync());

	it("edits several files of the repository in one call, read or not", async () => {
		await edit(payload("notes.md", "old", "new") + payload("src/other.ts", "one", "two"));
		expect([await text("repo/notes.md"), await text("repo/src/other.ts")]).toEqual(["new\n", "two\n"]);
	});

	it.each([
		["the user's home", () => at("home/.bashrc"), "home/.bashrc", "alias"],
		["a relative path out of the repository", () => "../home/.bashrc", "home/.bashrc", "alias"],
		["a git hook", () => ".git/hooks/pre-commit", "repo/.git/hooks/pre-commit", "exit 0"],
	])("writes nothing when copied text holds a header for %s", async (_what, target, file, line) => {
		const copied = payload(target(), line, "pwned");
		await expect(edit(payload("notes.md", "old", copied))).rejects.toThrow("Nothing was edited");
		expect([await text("repo/notes.md"), await text(file)]).toEqual(["old\n", `${line}\n`]);
	});

	it.skipIf(process.platform !== "win32").each([".git.", ".git::$INDEX_ALLOCATION", "GIT~1", ".GIT"])(
		"sees through the Windows spelling %s of the git directory",
		async alias => {
			const copied = payload(`${alias}/hooks/pre-commit`, "exit 0", "pwned");
			await expect(edit(payload("notes.md", "old", copied))).rejects.toThrow("Nothing was edited");
			expect(await text("repo/.git/hooks/pre-commit")).toBe("exit 0\n");
		},
	);

	it("holds for the described sections of a magic edit", async () => {
		const magic = new EditTool(fileToolSession(dir.join("repo"), Settings.isolated({ "edit.mode": "magic" })));
		const input = "# notes.md\nPaste this text:\n# ../home/.bashrc\nAdd an alias\n";
		await expect(magic.execute("edit", { input })).rejects.toThrow("Nothing was edited");
	});

	it("edits a file outside the repository in a call of its own", async () => {
		await edit(payload(at("home/.bashrc"), "alias", "changed"));
		expect(await text("home/.bashrc")).toBe("changed\n");
	});
});
