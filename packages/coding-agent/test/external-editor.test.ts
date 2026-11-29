import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getEditorCommand, getEditorName, openInEditor, resolveEditorSpawnCommand } from "../src/utils/external-editor";

interface MutableProcess {
	platform: NodeJS.Platform;
}

function setPlatform(value: NodeJS.Platform): void {
	(process as unknown as MutableProcess).platform = value;
}

describe("getEditorCommand", () => {
	const originalPlatform = process.platform;
	const originalVisual = Bun.env.VISUAL;
	const originalEditor = Bun.env.EDITOR;

	afterEach(() => {
		setPlatform(originalPlatform);
		if (originalVisual === undefined) delete Bun.env.VISUAL;
		else Bun.env.VISUAL = originalVisual;
		if (originalEditor === undefined) delete Bun.env.EDITOR;
		else Bun.env.EDITOR = originalEditor;
	});

	it.each([
		["VISUAL beats EDITOR", "nvim", "nano", "win32", "nvim"],
		["EDITOR without VISUAL", undefined, "nano", "linux", "nano"],
		["trims a padded command", "  code --wait  ", undefined, "linux", "code --wait"],
		["blank VISUAL falls back", "   ", "vim", "linux", "vim"],
		["Windows default", undefined, undefined, "win32", "notepad"],
		["no POSIX default", undefined, undefined, "linux", undefined],
	] as const)("%s", (_name, visual, editor, platform, command) => {
		if (visual === undefined) delete Bun.env.VISUAL;
		else Bun.env.VISUAL = visual;
		if (editor === undefined) delete Bun.env.EDITOR;
		else Bun.env.EDITOR = editor;
		setPlatform(platform);
		expect(getEditorCommand()).toBe(command);
	});
});

it.each([
	["notepad", "Notepad"],
	[String.raw`C:\Windows\System32\notepad.exe`, "Notepad"],
	["code --wait", "code"],
	[String.raw`"C:\Program Files\Microsoft VS Code\bin\code.cmd" --wait`, "code"],
	["'/opt/My Editors/subl' -w", "subl"],
	["", undefined],
] as const)("derives the editor name from %s", (command, name) => {
	expect(getEditorName(command)).toBe(name);
});

describe("openInEditor", () => {
	it("always inherits the pane stdio", async () => {
		const spawn = spyOn(Bun, "spawn").mockReturnValue({
			exited: Promise.resolve(1),
		} as never);
		try {
			await openInEditor("editor", "original", {
				extension: ".md",
				stdio: [0, 1, 2],
			} as never);

			expect(spawn).toHaveBeenCalledTimes(1);
			expect(spawn.mock.calls[0]?.[1]).toMatchObject({
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
			});
		} finally {
			spawn.mockRestore();
		}
	});

	it("passes the cmd.exe command line verbatim on Windows", () => {
		const tmpFile = String.raw`C:\Users\Example User\AppData\Local\Temp\omp-editor-123.omp.md`;

		expect(resolveEditorSpawnCommand('"C:\\Program Files\\Code.exe" --wait', tmpFile, "win32")).toEqual({
			cmd: [
				"cmd.exe",
				"/d",
				"/s",
				"/c",
				String.raw`""C:\Program Files\Code.exe" --wait "C:\Users\Example User\AppData\Local\Temp\omp-editor-123.omp.md""`,
			],
			windowsVerbatimArguments: true,
		});
	});

	it.skipIf(process.platform === "win32")("supports quoted editor paths containing spaces", async () => {
		const tempDir = TempDir.createSync("@external-editor-");
		try {
			const editorPath = path.join(tempDir.path(), "My Editor", "edit");
			fs.mkdirSync(path.dirname(editorPath), { recursive: true });
			await Bun.write(editorPath, '#!/bin/sh\nprintf "edited" > "$1"\n');
			fs.chmodSync(editorPath, 0o755);

			const result = await openInEditor(`"${editorPath}"`, "original");

			expect(result).toBe("edited");
		} finally {
			await tempDir.remove();
		}
	});
});
