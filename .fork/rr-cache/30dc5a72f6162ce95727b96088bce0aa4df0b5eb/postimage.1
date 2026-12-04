import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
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
// ZYS-9089 extends the guard: a non-empty write to `<existing file>:<line
// range>` is a mis-dispatched patch and is refused even though content exists.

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

async function makeWorkspace(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "write-selector-misfire-"));
	await fs.mkdir(path.join(dir, "src/components"), { recursive: true });
	await Bun.write(path.join(dir, "src/components/LoraSelector.tsx"), "export const x = 1;\n");
	return dir;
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

	posixIt(
		"lets non-empty content deliberately create a selector-shaped filename when no base file exists",
		async () => {
			const literal = "src/components/NoBaseFile.tsx:1-260:raw";
			await write.execute("c", { path: literal, content: "hi" });
			expect(await Bun.file(path.join(dir, literal)).text()).toBe("hi");
		},
	);

	posixIt("keeps an existing literal colon filename writable with empty content", async () => {
		await Bun.write(path.join(dir, "log:1-5"), "old");
		await write.execute("c", { path: "log:1-5", content: "" });
		expect(await Bun.file(path.join(dir, "log:1-5")).text()).toBe("");
	});

	it("still allows ordinary empty-file creation without a read-shaped suffix", async () => {
		await write.execute("c", { path: "src/empty.txt", content: "" });
		expect(await Bun.file(path.join(dir, "src/empty.txt")).exists()).toBe(true);
	});

	posixIt("refuses a non-empty write to an existing file line-range path and creates nothing", async () => {
		const dir = await makeWorkspace();
		const write = new WriteTool(session(dir));
		const target = "src/components/LoraSelector.tsx:393";
		await expect(write.execute("c", { path: target, content: "x" })).rejects.toThrow(
			/line-range selector ':393'.*LoraSelector\.tsx' is an existing file.*edit tool/s,
		);
		expect(await Bun.file(path.join(dir, target)).exists()).toBe(false);
		await fs.rm(dir, { recursive: true, force: true });
	});

	posixIt(
		"refuses a non-empty write to an existing file line-range path (multi-line) and creates nothing",
		async () => {
			const dir = await makeWorkspace();
			const write = new WriteTool(session(dir));
			const target = "src/components/LoraSelector.tsx:390-394";
			await expect(write.execute("c", { path: target, content: "x" })).rejects.toThrow(
				/line-range selector ':390-394'.*edit tool/s,
			);
			expect(await Bun.file(path.join(dir, target)).exists()).toBe(false);
			await fs.rm(dir, { recursive: true, force: true });
		},
	);

	posixIt("still writes a selector-shaped filename when the base file does not exist", async () => {
		const dir = await makeWorkspace();
		const write = new WriteTool(session(dir));
		const target = "src/components/Missing.tsx:393";
		const res = await write.execute("c", { path: target, content: "x" });
		expect(res.isError).toBeUndefined();
		expect(await Bun.file(path.join(dir, target)).text()).toBe("x");
		await fs.rm(dir, { recursive: true, force: true });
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

	posixIt("refuses a non-empty write to an existing archive member line-range path", async () => {
		const dir = await makeWorkspace();
		const archivePath = path.join(dir, "bundle.zip");
		const member = "src/foo.ts";
		const archiveEntries: Array<readonly [string, string]> = [[member, "export const x = 1;\n"]];
		await writeArchive(archivePath, "zip", archiveEntries);
		const before = await Bun.file(archivePath).bytes();
		const write = new WriteTool(session(dir));
		const target = `bundle.zip:${member}:12-20`;
		await expect(write.execute("c", { path: target, content: "patched" })).rejects.toThrow(
			/line-range selector ':12-20'.*edit tool/s,
		);
		expect(await Bun.file(archivePath).bytes()).toEqual(before);
		const entries = await readArchiveEntries({ bytes: before, format: "zip" });
		expect(entries.has("src/foo.ts:12-20")).toBe(false);
		await fs.rm(dir, { recursive: true, force: true });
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
