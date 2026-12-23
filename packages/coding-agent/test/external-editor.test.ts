import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	editInEditorLive,
	getEditorCommand,
	openInEditor,
	resolveEditorSpawnCommand,
} from "../src/utils/external-editor";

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

describe("editInEditorLive", () => {
	it("hands over each save while the editor is open, including one that replaces the file", async () => {
		const tempDir = TempDir.createSync("live-editor-");
		try {
			// An editor that saves, waits until omp has taken that save, then saves again by replacing the file.
			const marker = path.join(tempDir.path(), "taken");
			const editor = path.join(tempDir.path(), "editor.ts");
			await Bun.write(
				editor,
				[
					'import * as fs from "node:fs";',
					"const file = process.argv[2];",
					'fs.writeFileSync(file, "first\\n");',
					`const marker = ${JSON.stringify(marker)};`,
					"const deadline = Date.now() + 10_000;",
					"while (!fs.existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);",
					'fs.writeFileSync(file + ".tmp", "second");',
					'fs.renameSync(file + ".tmp", file);',
				].join("\n"),
			);
			const saves: string[] = [];
			await editInEditorLive(
				`"${process.execPath}" "${editor}"`,
				"original",
				text => {
					saves.push(text);
					fs.writeFileSync(marker, "");
				},
				{ extension: ".txt" },
			);
			expect(saves).toEqual(["first", "second"]);
		} finally {
			await tempDir.remove();
		}
	});

	it("hands over nothing when the editor closes without a change, even for text ending in a newline", async () => {
		const tempDir = TempDir.createSync("live-editor-");
		try {
			const editor = path.join(tempDir.path(), "editor.ts");
			await Bun.write(editor, "process.exit(0);");
			const saves: string[] = [];
			await editInEditorLive(`"${process.execPath}" "${editor}"`, "line\n", text => saves.push(text));
			expect(saves).toEqual([]);
		} finally {
			await tempDir.remove();
		}
	});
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
		const tempDir = TempDir.createSync("external-editor-");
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
