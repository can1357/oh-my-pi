import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { EditStore } from "@oh-my-pi/pi-natives";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { extractFileMentions, generateFileMentionMessages } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

const tempDirs: string[] = [];
let originalAgentDir: string | undefined;
let originalOmpProfile: string | undefined;
let originalPiProfile: string | undefined;

beforeEach(async () => {
	originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	originalOmpProfile = process.env.OMP_PROFILE;
	originalPiProfile = process.env.PI_PROFILE;
	const agentDir = await createTempDir();
	setAgentDir(agentDir);
});

afterEach(async () => {
	restoreEnvValue("PI_CODING_AGENT_DIR", originalAgentDir);
	restoreEnvValue("OMP_PROFILE", originalOmpProfile);
	restoreEnvValue("PI_PROFILE", originalPiProfile);
	__resetDirsFromEnvForTests();
	for (const dir of tempDirs.splice(0, tempDirs.length)) {
		await removeWithRetries(dir);
	}
});

async function createTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-file-mentions-"));
	tempDirs.push(dir);
	return dir;
}

async function writeWorkbook(cwd: string, filename: string, cell: string): Promise<void> {
	const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
	const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
	const xlsxBytes = await encodeArchive("zip", [
		[
			"xl/workbook.xml",
			`<workbook xmlns="${NS}" xmlns:r="${REL_NS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		],
		[
			"xl/_rels/workbook.xml.rels",
			`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
		],
		["xl/sharedStrings.xml", `<sst xmlns="${NS}"><si><t>${cell}</t></si></sst>`],
		[
			"xl/worksheets/sheet1.xml",
			`<worksheet xmlns="${NS}"><sheetData><row r="1"><c t="s"><v>0</v></c></row></sheetData></worksheet>`,
		],
	]);
	await Bun.write(path.join(cwd, filename), xlsxBytes);
}

async function mentionedFiles(
	mentions: string[],
	cwd: string,
	options?: Parameters<typeof generateFileMentionMessages>[2],
) {
	const messages = await generateFileMentionMessages(mentions, cwd, options);
	expect(messages).toHaveLength(1);
	const [message] = messages;
	if (message?.role !== "fileMention") throw new Error("expected file mention message");
	return message.files;
}

describe("generateFileMentionMessages path resolution", () => {
	test("reads exact matches, lists directories and leaves unresolved mentions as prose", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "src", "config.ts"), "export const x = 1;");
		const files = await mentionedFiles(["src/config.ts", "src", "src/conf", "config", "missing/"], cwd);
		expect(files.map(file => file.path)).toEqual(["src/config.ts", "src"]);
		expect(files[0]?.content).toContain("export const x = 1;");
		expect(files[1]?.content).toContain("config.ts");
	});

	test("treats an internal-scheme URL mention as prose instead of aborting", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "real.txt"), "hello");

		const mentions = extractFileMentions("Ignore this text: @local://x and @vault://n, but read @real.txt");
		expect(mentions).toContain("local://x");
		const files = await mentionedFiles(mentions, cwd);
		expect(files.map(f => f.path)).toEqual(["real.txt"]);
	});

	test("excludes unresolved secret references and preserves explicit paths", () => {
		const mentions = extractFileMentions(`Use @s:unknown, @S:unknown, @s: and @"s:unknown" with @real.txt.`);
		expect(mentions).toEqual(["real.txt"]);
		expect(extractFileMentions("Read @./s:unknown as a path.")).toEqual(["./s:unknown"]);
	});

	test("reads the named file when its path contains an @", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "src", "@types", "api.d.ts"), "export interface Api {}");
		await Bun.write(path.join(cwd, "@types", "root.d.ts"), "export interface Root {}");
		await Bun.write(path.join(cwd, "logo@2x.txt"), "retina");

		const mentions = extractFileMentions("Compare @src/@types/api.d.ts, @@types/root.d.ts and @logo@2x.txt.");
		const files = await mentionedFiles(mentions, cwd);
		expect(files.map(file => file.path)).toEqual(["src/@types/api.d.ts", "@types/root.d.ts", "logo@2x.txt"]);
	});

	test("keeps wrapped mentions that touch another @ separate", () => {
		expect(extractFileMentions('Read "@a.ts"@b.ts')).toEqual(["a.ts", "b.ts"]);
		expect(extractFileMentions("Read [@a.ts](@a.ts)")).toContain("a.ts");
		expect(extractFileMentions("Read @a.ts,@b.ts")).toContain("a.ts");
	});

	test("reads a path joined to more text by an @ as one path", () => {
		expect(extractFileMentions("Read @a.ts@b.ts")).toEqual(["a.ts@b.ts"]);
	});

	test("resolves quoted paths containing spaces", async () => {
		const cwd = await createTempDir();
		await fs.mkdir(path.join(cwd, "My Folder"), { recursive: true });
		await Bun.write(path.join(cwd, "My Folder", "my file.png"), "image content");

		const mentions = extractFileMentions("Please see @\"My Folder/my file.png\" and @'My Folder/my file.png'");
		expect(mentions).toEqual(["My Folder/my file.png"]);

		const files = await mentionedFiles(mentions, cwd);
		expect(files).toHaveLength(1);
		expect(files[0]?.path).toBe("My Folder/my file.png");
	});

	test("skips auto-reading a binary file instead of injecting raw bytes", async () => {
		const cwd = await createTempDir();
		// TTF header begins with a NUL run; auto-reading it as text would leak
		// control bytes into the conversation (the reported bug).
		await Bun.write(path.join(cwd, "Silver.ttf"), Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x0c, 0x4f, 0x53]));
		// A non-NUL invalid-UTF8 blob must be refused too, not just NUL-bearing files.
		await Bun.write(path.join(cwd, "blob.bin"), Buffer.from([0x4d, 0x5a, 0xff, 0xfe, 0xc0, 0xc0]));

		const files = await mentionedFiles(["Silver.ttf", "blob.bin"], cwd);
		expect(files).toHaveLength(2);
		for (const file of files) {
			expect(file.skippedReason).toBe("binary");
			expect(file.content).toContain("binary file");
			expect(file.content).not.toContain("\u0000");
		}
	});

	test("converts convertible document mentions to Markdown without hashline headers", async () => {
		const cwd = await createTempDir();
		await writeWorkbook(cwd, "table.xlsx", "Mentioned Cell");

		const snapshotStore = new EditStore();
		const files = await mentionedFiles(["table.xlsx"], cwd, {
			useHashLines: true,
			snapshotStore,
		});

		expect(files).toHaveLength(1);
		const file = files[0];
		expect(file?.path).toBe("table.xlsx");
		expect(file?.skippedReason).toBeUndefined();
		expect(file?.content).toContain("Mentioned Cell");
		// Converted markdown is not raw editable file lines: no hashline headers or snapshotStore entry
		expect(file?.content).not.toMatch(/^\[table\.xlsx#[0-9a-fA-F]+\]/);
		expect(snapshotStore.headHash(path.join(cwd, "table.xlsx"))).toBeNull();
	});

	test("drops earlier mentions when signal aborts before or during convertible document conversion", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "first.txt"), "first file");
		await writeWorkbook(cwd, "aborted.xlsx", "Aborted Cell");

		const controller = new AbortController();
		const snapshotStore = new EditStore();
		const origRecord = snapshotStore.recordSnapshot.bind(snapshotStore);
		snapshotStore.recordSnapshot = (filePath: string, content: string) => {
			const tag = origRecord(filePath, content);
			controller.abort();
			return tag;
		};

		const messages = await generateFileMentionMessages(["first.txt", "aborted.xlsx"], cwd, {
			useHashLines: true,
			snapshotStore,
			signal: controller.signal,
		});

		expect(messages).toHaveLength(0);
	});

	test("says why a mentioned recording or video was not attached", async () => {
		const cwd = await createTempDir();
		await Bun.write(path.join(cwd, "broken.mp4"), "not a video");
		await Bun.write(path.join(cwd, "empty.mp3"), "");
		const skipped: string[] = [];
		await mentionedFiles(["broken.mp4", "empty.mp3"], cwd, { onMediaSkipped: message => skipped.push(message) });
		expect(skipped).toHaveLength(2);
		expect(skipped[0]).toMatch(/^broken\.mp4 was not attached: (Could not probe video|Audio and video need ffprobe)/);
		expect(skipped[1]).toStartWith("empty.mp3 was not attached: ");
	});
});
