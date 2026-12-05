import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";

// A read-only step that mis-dispatches `read` as `write` passes the full read
// expression (`src/foo.tsx:1-260:raw`) as the target. Because a literal colon
// filename is legal on POSIX (issue #4618), that used to resolve to filesystem
// creation and report success, leaving a stray zero-byte file the model could
// not recover from (issue #6387).

function session(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({}),
	} as ToolSession;
}

describe("write refuses read-selector misfires", () => {
	let workspace: TempDir;
	let dir: string;
	let write: WriteTool;
	const literal = "src/components/LoraSelector.tsx:1-260:raw";
	const posixIt = it.skipIf(process.platform === "win32");

	beforeEach(async () => {
		workspace = await TempDir.create("@pi-write-selector-");
		dir = workspace.path();
		await fs.mkdir(workspace.join("src/components"), { recursive: true });
		await Bun.write(workspace.join("src/components/LoraSelector.tsx"), "export const x = 1;\n");
		write = new WriteTool(session(dir));
	});
	afterEach(() => workspace.remove());

	it("fails closed on a missing selector-suffixed target with empty content and points at read()", async () => {
		await expect(write.execute("c", { path: literal, content: "" })).rejects.toThrow(
			/read-tool selector ':1-260:raw'.*read\(\{ path: "src\/components\/LoraSelector\.tsx:1-260:raw" \}\)/s,
		);
		expect(await Bun.file(path.join(dir, literal)).exists()).toBe(false);
	});

	posixIt("lets non-empty content deliberately create a selector-shaped filename", async () => {
		await write.execute("c", { path: literal, content: "hi" });
		expect(await Bun.file(path.join(dir, literal)).text()).toBe("hi");
	});

	posixIt("refuses to empty an existing literal colon filename and keeps its bytes", async () => {
		await Bun.write(path.join(dir, "log:1-5"), "old");
		await expect(write.execute("c", { path: "log:1-5", content: "" })).rejects.toThrow(
			/Refusing to overwrite 'log:1-5' with empty content/,
		);
		expect(await Bun.file(path.join(dir, "log:1-5")).text()).toBe("old");
	});

	it("still allows ordinary empty-file creation without a read-shaped suffix", async () => {
		await write.execute("c", { path: "src/empty.txt", content: "" });
		expect(await Bun.file(path.join(dir, "src/empty.txt")).exists()).toBe(true);
	});

	it("rejects a missing selector-suffixed archive member without mutating the archive", async () => {
		const archivePath = path.join(dir, "bundle.zip");
		const archiveEntries: Array<readonly [string, string]> = [["src/foo.ts", "export const x = 1;\n"]];
		await writeArchive(archivePath, "zip", archiveEntries);
		const before = await Bun.file(archivePath).bytes();
		const target = "bundle.zip:src/foo.ts:1-20:raw";
		await expect(write.execute("c", { path: target, content: "" })).rejects.toThrow(
			/read-tool selector ':1-20:raw'.*read\(\{ path: "bundle\.zip:src\/foo\.ts:1-20:raw" \}\)/s,
		);
		expect(await Bun.file(archivePath).bytes()).toEqual(before);
		const entries = await readArchiveEntries({ bytes: before, format: "zip" });
		expect(entries.has("src/foo.ts")).toBe(true);
		expect(entries.has("src/foo.ts:1-20:raw")).toBe(false);
	});

	it("keeps an existing literal selector-shaped archive member writable", async () => {
		const archivePath = path.join(dir, "bundle.zip");
		const member = "src/foo.ts:1-20:raw";
		const archiveEntries: Array<readonly [string, string]> = [[member, "old"]];
		await writeArchive(archivePath, "zip", archiveEntries);
		await write.execute("c", { path: `bundle.zip:${member}`, content: "" });
		const entries = await readArchiveEntries({ bytes: await Bun.file(archivePath).bytes(), format: "zip" });
		expect(entries.get(member)).toEqual(new Uint8Array());
	});

	it("rejects a semicolon-joined selector list with non-empty content and creates nothing", async () => {
		const target = "a.txt:1-2;b/c.txt:3-4";
		await expect(write.execute("c", { path: target, content: "{}" })).rejects.toThrow(
			/semicolon-joined list of 2 read-tool selectors/,
		);
		expect(await Bun.file(path.join(dir, target)).exists()).toBe(false);
		expect(await fs.readdir(dir)).toEqual(["src"]);
	});

	it("still writes a real path that merely contains a semicolon (no per-segment selectors)", async () => {
		const target = "notes;draft.txt";
		await write.execute("c", { path: target, content: "hi" });
		expect(await Bun.file(path.join(dir, target)).text()).toBe("hi");
	});

	posixIt("keeps an existing literal file whose name looks like a selector list writable", async () => {
		const target = "report:1-2;archive:3-4";
		await Bun.write(path.join(dir, target), "old");
		await write.execute("c", { path: target, content: "new" });
		expect(await Bun.file(path.join(dir, target)).text()).toBe("new");
	});
});
