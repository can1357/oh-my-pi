import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import * as zlib from "node:zlib";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { RACY_STAMP_WINDOW_MS } from "@oh-my-pi/pi-coding-agent/tools/racy-stamp";
import * as toolTimeouts from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { $which, removeSyncWithRetries, Snowflake, spillFileName, spillUrl } from "@oh-my-pi/pi-utils";
import { encodeArchive, openArchive, readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";
import { GlobTool } from "../src/tools/glob";
import { DEFAULT_FILE_LIMIT, GrepTool, MULTI_FILE_PER_FILE_MATCHES } from "../src/tools/grep";
import { until } from "./helpers/fake-clock";

import { cfgEditFuzzyMatch, cfgEditFuzzyThreshold } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgReadDefaultLimit } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { toolWireSchema } from "@oh-my-pi/pi-ai";

function getTextOutput(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
const lineRe = (n: number) => new RegExp(`\\bLine ${n}\\b`);
const numberedLines = (count: number, format = (n: number) => `Line ${n}`) =>
	Array.from({ length: count }, (_, i) => format(i + 1)).join("\n");

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
	"base64",
);

/** Makes `Bun.file(filePath).stat()` answer `stat()`, as a filesystem whose timestamps the test picks. */
function reportStat(filePath: string, stat: () => fs.Stats): void {
	const prototype: Bun.BunFile = Object.getPrototypeOf(Bun.file(filePath));
	const realStat = prototype.stat;
	vi.spyOn(prototype, "stat").mockImplementation(function (this: Bun.BunFile) {
		return this.name === filePath ? Promise.resolve(stat()) : realStat.call(this);
	});
}

interface TarMember {
	path: string;
	content?: string | Buffer;
	/** Tar type flag; defaults to a regular file. */
	type?: string;
	linkName?: string;
	prefix?: string;
	oldGnu?: boolean;
}

function writeTarField(buffer: Buffer, offset: number, length: number, value: string): void {
	Buffer.from(value, "utf-8").copy(buffer, offset, 0, length);
}

function writeTarOctal(buffer: Buffer, offset: number, length: number, value: number): void {
	buffer.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
	buffer[offset + length - 1] = 0;
}

function tarChecksum(header: Buffer): void {
	header.fill(0x20, 148, 156);
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
	header[154] = 0;
	header[155] = 0x20;
}

function tarHeader(member: TarMember, size: number): Buffer {
	const header = Buffer.alloc(512);
	writeTarField(header, 0, 100, member.path);
	if (member.linkName) writeTarField(header, 157, 100, member.linkName);
	if (member.prefix) writeTarField(header, 345, 155, member.prefix);
	writeTarOctal(header, 100, 8, 0o644);
	writeTarOctal(header, 108, 8, 0);
	writeTarOctal(header, 116, 8, 0);
	writeTarOctal(header, 124, 12, size);
	writeTarOctal(header, 136, 12, Math.floor(Date.now() / 1000));
	header[156] = (member.type ?? "0").charCodeAt(0);
	writeTarField(header, 257, 8, member.oldGnu ? "ustar  " : "ustar\u000000");
	tarChecksum(header);
	return header;
}

const padToBlock = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.byteLength % 512)) % 512)]);

function createTar(members: TarMember[]): Buffer {
	const records = members.map(member => {
		const content = Buffer.from(member.content ?? "");
		return Buffer.concat([tarHeader(member, content.byteLength), padToBlock(content)]);
	});
	return Buffer.concat([...records, Buffer.alloc(1024)]);
}

function paxRecord(key: string, value: string): Buffer {
	const suffix = ` ${key}=${value}\n`;
	let length = Buffer.byteLength(suffix);
	while (Buffer.byteLength(`${length}${suffix}`) !== length) length = Buffer.byteLength(`${length}${suffix}`);
	return Buffer.from(`${length}${suffix}`);
}

const pax = (type: "g" | "x", key: string, value: string): TarMember => ({
	path: "./PaxHeaders/omp",
	type,
	content: paxRecord(key, value),
});

/** A single-header tar whose numeric field at `offset` holds `value` in GNU base-256. */
function createBase256Tar(offset: number, value: bigint): Buffer {
	const header = tarHeader({ path: "f.txt" }, 0);
	let encoded = value < 0n ? (1n << 95n) + value : value;
	for (let index = 11; index >= 0; index--) {
		header[offset + index] = Number(encoded & 0xffn);
		encoded >>= 8n;
	}
	header[offset] = header[offset]! | 0x80;
	tarChecksum(header);
	return Buffer.concat([header, Buffer.alloc(1024)]);
}

/**
 * An old-GNU sparse `S` member whose header sets `isextended` (byte 482), followed by one sparse-map
 * continuation block not counted in the member size, then the stored data and a regular member.
 */
function createOldGnuSparseTar(): Buffer {
	const stored = Buffer.from("sparse-extent\n");
	const header = tarHeader({ path: "data/real-sparse.bin", type: "S", oldGnu: true }, stored.byteLength);
	// These old-GNU fields occupy the POSIX `prefix` region. A parser must not
	// prepend the atime to the member path merely because it is non-empty.
	writeTarOctal(header, 345, 12, 0o14524770401);
	writeTarOctal(header, 357, 12, 0o14524770402);
	writeTarOctal(header, 398, 12, stored.byteLength);
	header[482] = 1;
	writeTarOctal(header, 483, 12, 1024);
	tarChecksum(header);
	return Buffer.concat([
		header,
		Buffer.alloc(512),
		padToBlock(stored),
		createTar([{ path: "data/after.txt", content: "after sparse\n" }]),
	]);
}

/** A one-member zip whose deflate payload is garbage, declaring `originalSize` uncompressed bytes. */
async function createCorruptZip(name: string, originalSize: number): Promise<Buffer> {
	const zip = Buffer.from(await encodeArchive("zip", [[name, "x".repeat(64)]]));
	const payloadStart = 30 + Buffer.byteLength(name);
	zip.fill(0xff, payloadStart, payloadStart + zip.readUInt32LE(18));
	zip.writeUInt32LE(originalSize, 22);
	zip.writeUInt32LE(originalSize, zip.indexOf("PK\x01\x02") + 24);
	return zip;
}

let artifactCounter = 0;
function createTestToolSession(
	cwd: string,
	settings: Settings = Settings.isolated(),
	overrides: Partial<ToolSession> = {},
): ToolSession {
	const sessionDir = path.join(cwd, "session");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => sessionDir,
		allocateOutputArtifact: async () => {
			fs.mkdirSync(path.join(sessionDir, "local"), { recursive: true });
			const id = String(++artifactCounter);
			return { id, path: path.join(sessionDir, "local", spillFileName(id)) };
		},
		settings,
		...overrides,
	};
}

function createTestToolContext(toolNames: string[]): AgentToolContext {
	return {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: {
			find: () => undefined,
			getAll: () => [],
			getApiKey: async () => undefined,
		} as unknown as AgentToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		toolNames,
	} as AgentToolContext;
}

describe("Coding Agent Tools", () => {
	let testDir: string;
	let session: ToolSession;
	let readTool: ReadTool;
	let writeTool: WriteTool;
	let editTool: EditTool;
	let bashTool: BashTool;
	let searchTool: GrepTool;
	let findTool: GlobTool;
	let originalEditVariant: string | undefined;
	const closers: Array<() => Promise<unknown>> = [];

	/** Writes `content` at `relPath` under the test dir (a trailing `/` makes a directory) and returns its path. */
	function put(relPath: string, content: string | Buffer = ""): string {
		const target = path.join(testDir, relPath);
		if (relPath.endsWith("/")) {
			fs.mkdirSync(target, { recursive: true });
			return target;
		}
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
		return target;
	}

	const read = async (target: string) => getTextOutput(await readTool.execute("read", { path: target }));
	/** A meta-notice-wrapped `Tool` over the test dir with its own settings. */
	function toolWith<T extends ReadTool | GrepTool | BashTool>(
		Tool: new (session: ToolSession) => T,
		settings: Record<string, unknown>,
		overrides: Partial<ToolSession> = {},
	): T {
		return wrapToolWithMetaNotice(new Tool(createTestToolSession(testDir, Settings.isolated(settings), overrides)));
	}

	/** A session persisted on disk with a 20KB spill threshold, plus read tools wired to its artifacts. */
	async function spillSession(settings: Record<string, unknown> = {}, toolNames = ["read"]) {
		const spillSettings = Settings.isolated({
			"tools.artifactSpillThreshold": 20,
			"tools.artifactTailBytes": 1,
			"tools.artifactTailLines": 10,
			"tools.artifactHeadBytes": 1,
			...settings,
		});
		const manager = SessionManager.create(testDir, path.join(testDir, "spill-sessions"));
		await manager.ensureOnDisk();
		closers.push(() => manager.close());
		const context = { ...createTestToolContext(toolNames), settings: spillSettings, sessionManager: manager };
		const makeTool = (overrides: Partial<ToolSession> = {}) =>
			wrapToolWithMetaNotice(
				new ReadTool(
					createTestToolSession(testDir, spillSettings, {
						getSessionFile: () => manager.getSessionFile() ?? null,
						getArtifactsDir: () => manager.getArtifactsDir(),
						...overrides,
					}),
				),
			);
		const tool = makeTool();
		const run = (target: string, readTool = tool) =>
			readTool.execute(target, { path: target }, undefined, undefined, context);
		return { manager, context, makeTool, run };
	}

	beforeAll(async () => {
		// Warm the process-global shell snapshot + persistent session once. The
		// first real bash command otherwise folds ~40ms of one-time shell setup
		// into its own measured body time; this hoists it out of every test.
		await new BashTool(createTestToolSession(os.tmpdir())).execute("warm-shell", { command: "true" });
	});

	beforeEach(() => {
		// Force replace mode for edit tool tests using old_string/new_string
		originalEditVariant = Bun.env.PI_EDIT_VARIANT;
		Bun.env.PI_EDIT_VARIANT = "replace";
		testDir = path.join(os.tmpdir(), `coding-agent-test-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		session = createTestToolSession(testDir);
		readTool = wrapToolWithMetaNotice(new ReadTool(session));
		writeTool = wrapToolWithMetaNotice(new WriteTool(session));
		editTool = wrapToolWithMetaNotice(new EditTool(session));
		bashTool = wrapToolWithMetaNotice(new BashTool(session));
		searchTool = wrapToolWithMetaNotice(new GrepTool(session));
		findTool = wrapToolWithMetaNotice(new GlobTool(session));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setSystemTime();
		for (const close of closers.splice(0)) await close();
		removeSyncWithRetries(testDir);
		if (originalEditVariant === undefined) {
			delete Bun.env.PI_EDIT_VARIANT;
		} else {
			Bun.env.PI_EDIT_VARIANT = originalEditVariant;
		}
		AsyncJobManager.resetForTests();
	});

	describe("read tool", () => {
		it("reads files that fit within limits whole, also via file:// URLs", async () => {
			const testFile = put("test.txt", "Hello, world!\nLine 2\nLine 3");

			const result = await readTool.execute("read", { path: testFile });
			const output = getTextOutput(result);
			for (const line of ["Hello, world!", "Line 2", "Line 3"]) expect(output).toContain(line);
			expect(output).not.toContain("Use :");
			expect(result.details?.truncation).toBeUndefined();

			expect(await read(url.pathToFileURL(testFile).href)).toContain("Hello, world!");
		});

		it("caps wide lines at the column limit, naming a :raw selector that returns them whole", async () => {
			const wideLine = "w".repeat(1500);
			const testFile = put("wide.txt", `one\n${wideLine}\nthree\n${wideLine}z\nfive`);

			const output = await read(testFile);
			expect(output).toContain("one");
			expect(output).toContain("five");
			expect(output).not.toContain(wideLine);
			expect(output).toContain("…");
			expect(output).toContain(
				"Some lines truncated to 768 chars. Use :raw:2-2 to read line 2 whole; cut lines run to line 4, each read the same way",
			);

			expect((await read(`${testFile}:raw:2-2`)).split("\n")[0]).toBe(wideLine);
			expect((await read(`${testFile}:raw:4-4`)).split("\n")[0]).toBe(`${wideLine}z`);
			const raw = await read(`${testFile}:raw`);
			expect(raw).toContain(`${wideLine}z`);
			expect(raw).not.toContain("Some lines truncated to 768 chars");
		});

		it("reads ipynb files as editable cell text and applies edits to that representation", async () => {
			const codeCell = {
				cell_type: "code",
				metadata: { trusted: true },
				source: ["print('old')\n"],
				execution_count: 3,
				outputs: [{ output_type: "stream", name: "stdout", text: "old\n" }],
			};
			const markdownCell = {
				cell_type: "markdown",
				metadata: {},
				source: ["# Notebook Title\n", "\n", "Notebook body\n"],
			};
			const metadata = { kernelspec: { name: "python3" } };
			const notebook = { cells: [markdownCell, codeCell], metadata, nbformat: 4, nbformat_minor: 5 };
			const notebookPath = put("notebook.ipynb", JSON.stringify(notebook));

			const text = await read(notebookPath);
			for (const expected of ["# %% [markdown] cell:0", "# Notebook Title", "Notebook body", "# %% [code] cell:1"]) {
				expect(text).toContain(expected);
			}
			expect(text).toContain("print('old')");
			expect(text).not.toContain('"cell_type"');

			const noLspEditTool = wrapToolWithMetaNotice(new EditTool({ ...session, enableLsp: false }));
			await noLspEditTool.execute("edit", {
				path: notebookPath,
				old_string: "print('old')",
				new_string: "print('new')",
			});
			expect(JSON.parse(fs.readFileSync(notebookPath, "utf-8"))).toEqual({
				...notebook,
				cells: [markdownCell, { ...codeCell, source: ["print('new')\n"] }],
			});
		});

		it.each([
			["nonexistent.txt", /ENOENT|not found/i],
			// A malformed internal-URL selector must not dump the whole resource.
			["local://3.log:-100-5", /Invalid selector ':-100-5'/],
		])("rejects %s", async (target, error) => {
			await expect(read(target.includes("://") ? target : path.join(testDir, target))).rejects.toThrow(error);
		});

		it("pages files past read.defaultLimit, honoring changes made after the tool was built", async () => {
			const testFile = put("large.txt", numberedLines(3500));
			const defaultLimit = cfgReadDefaultLimit.get(session.settings);

			const result = await readTool.execute("read", { path: testFile });
			const output = getTextOutput(result);
			expect(output).toMatch(lineRe(defaultLimit));
			expect(output).not.toMatch(lineRe(defaultLimit + 1));
			expect(output).toContain(`[Showing lines 1-${defaultLimit} of 3500. Use :${defaultLimit + 1}- to continue]`);
			expect(result.details?.truncation).toMatchObject({
				truncated: true,
				truncatedBy: "lines",
				totalLines: 3500,
				outputLines: defaultLimit,
			});

			for (const limit of [10, 25]) {
				cfgReadDefaultLimit.set(session.settings, limit);
				const limited = await read(testFile);
				expect(limited).toMatch(lineRe(limit));
				expect(limited).not.toMatch(lineRe(limit + 1));
			}
		});

		it("should truncate when byte limit exceeded", async () => {
			// Long lines so the byte budget triggers before the line limit.
			const testFile = put(
				"large-bytes.txt",
				numberedLines(1000, n => `Line ${n}: ${"x".repeat(600)}`),
			);

			const output = await read(testFile);
			expect(output).toContain("Line 1:");
			expect(output).toMatch(/\[Showing lines 1-\d+ of 1000 \(\d+(\.\d+)?\s*KB limit\)\. Use :\d+- to continue\]/);
		});

		// Ranges widen by 1 leading + 3 trailing context lines (clamped to the file) so
		// anchors at the boundary stay fresh; a tail range gets no trailing context.
		it.each([
			{ selector: ":L51-", first: 50, last: 100, footer: undefined },
			{ selector: ":L1-L10", first: 1, last: 13, footer: "[Showing lines 1-13 of 100. Use :14- to continue]" },
			{ selector: ":L2-L5", first: 1, last: 8, footer: "[Showing lines 1-8 of 100. Use :9- to continue]" },
			{ selector: ":L41-L60", first: 40, last: 63, footer: "[Showing lines 40-63 of 100. Use :64- to continue]" },
			{ selector: ":-10", first: 90, last: 100, footer: undefined },
		])("widens $selector to lines $first-$last", async ({ selector, first, last, footer }) => {
			const output = await read(`${put("ranged.txt", numberedLines(100))}${selector}`);

			expect(output).toMatch(lineRe(first));
			expect(output).toMatch(lineRe(last));
			expect(output).not.toMatch(lineRe(first - 1));
			expect(output).not.toMatch(lineRe(last + 1));
			if (footer) expect(output).toContain(footer);
			else expect(output).not.toContain("Use :");
		});

		it("refuses binary files instead of emitting mojibake, unless :raw is requested", async () => {
			const binaries: Array<[string, number[]]> = [
				["blob.bin", [0x61, 0x62, 0x63, 0x00, 0xff, 0xfe, 0x64, 0x65]],
				// No NUL, but invalid UTF-8 (lone 0xFF/0xC0).
				["font.ttfish", [0x4d, 0x5a, 0xff, 0xfe, 0xc0, 0xc0, 0x90, 0x91]],
				// markit only converts OOXML `.xlsx`; an OLE2 `.xls` must not surface
				// "Unsupported format: .xls" (issue #5808).
				["legacy.xls", [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]],
			];
			for (const [name, bytes] of binaries) {
				const output = await read(put(name, Buffer.from(bytes)));
				expect(output).toContain("Cannot read binary file");
				expect(output).not.toContain("\u0000");
				expect(output).not.toContain("\uFFFD");
				expect(output).not.toContain("Unsupported format");
			}

			const raw = await read(`${put("raw-blob.bin", Buffer.from([0x61, 0x62, 0x63, 0x00, 0x64, 0x65]))}:raw`);
			expect(raw).not.toContain("Cannot read binary file");
		});

		it("tails a file past the snapshot cap without buffering it", async () => {
			const total = 12_000;
			const testFile = put(
				"tail-large.txt",
				numberedLines(total, n => `${n} ${"x".repeat(1024)}`),
			);
			expect(fs.statSync(testFile).size).toBeGreaterThan(8 * 1024 * 1024);

			const output = await read(`${testFile}:-3`);
			expect(output).not.toContain(`${total - 4} x`);
			expect(output).toContain(`${total - 3} x`);
			expect(output).toContain(`${total} x`);
		});

		it("does not claim a partial scan count is the total for bounded reads", async () => {
			const testFile = put(
				"bounded-large.txt",
				numberedLines(10_000, n => `${n} ${"x".repeat(500)}`),
			);
			expect(fs.statSync(testFile).size).toBeGreaterThan(4 * 1024 * 1024);

			const result = await readTool.execute("read", { path: `${testFile}:1-3` });
			const output = getTextOutput(result);
			expect(output).toContain("not scanned to EOF");
			expect(output).toContain("Use :7- to continue");
			expect(output).not.toMatch(/\[Showing lines 1-6 of \d+/);
			expect(result.details?.meta?.truncation).toBeUndefined();
			expect(result.details?.truncation).toBeUndefined();
		});

		it("does not claim a suppressed hashline preview was shown", async () => {
			Bun.env.PI_EDIT_VARIANT = "hashline";
			const tail = Array.from({ length: 9_000 }, () => "y".repeat(500)).join("\n");
			const testFile = put("hashline-preview-large.txt", `${"x".repeat(70_000)}\n${tail}`);

			// With the column cap on, the line's cut display fits the page; only an uncapped read hits this branch.
			const uncapped = toolWith(ReadTool, { "tools.outputMaxColumns": 0 });
			const output = getTextOutput(await uncapped.execute("read", { path: `${testFile}:1-1` }));
			expect(output).toContain("Hashline output requires full lines");
			expect(output).toContain("[File not scanned to EOF]");
			expect(output).not.toContain("Showing line 1");
		});

		it("clamps tail selectors past the start but reports line offsets beyond the end", async () => {
			const testFile = put("tail-raw.txt", "alpha\nbeta\ngamma\n");

			// Raw tail selects the last two addressable lines verbatim, with no empty line after them.
			expect(await read(`${testFile}:raw:-2`)).toBe("beta\ngamma\n");
			const clamped = await read(`${testFile}:-50`);
			expect(clamped).toContain("alpha");
			expect(clamped).toContain("gamma");
			expect(clamped).not.toContain("beyond end of file");

			const beyond = await read(`${testFile}:L100`);
			expect(beyond).toContain("Line 100 is beyond end of file (3 lines total)");
			expect(beyond).toContain("Use :1- to read from the start, or :3 to read the last line.");
		});

		it("reports the artifact byte budget that truncated a ranged read", async () => {
			const artifactsDir = path.join(testDir, "artifact-limit-session");
			put(path.join("artifact-limit-session", "local", spillFileName(7)), `skip\n{\n${"x".repeat(60 * 1024)}\ntail`);
			// Uncapped, so the 60KB line is charged its full size rather than its cut display.
			const artifactReadTool = toolWith(
				ReadTool,
				{ "tools.outputMaxColumns": 0 },
				{
					localProtocolOptions: {
						getArtifactsDir: () => artifactsDir,
						getSessionId: () => "artifact-limit-session",
					},
				},
			);

			const output = getTextOutput(await artifactReadTool.execute("read", { path: "local://7.log:3-4" }));
			expect(output).toContain("[Showing lines 2-2 of 4 (50.0KB limit)]");
			expect(output).toContain("Line 3 is 60.0KB");
			expect(output).toContain("local://7.log:raw:3-3");
			expect(output).not.toContain("Use :3- to continue");
		});

		it("keeps an oversized jq line a partial preview below the spill threshold", async () => {
			const target = put("large.json", JSON.stringify("x".repeat(100 * 1024)));
			const settings = Settings.isolated({ "tools.artifactSpillThreshold": 20 });
			const tool = wrapToolWithMetaNotice(new ReadTool(createTestToolSession(testDir, settings)));
			const context = { ...createTestToolContext(["read"]), settings };

			const result = await tool.execute("query", { path: `${target}?q=.&raw=true` }, undefined, undefined, context);
			expect(result.details?.meta?.truncation).toMatchObject({
				partialLine: true,
				outputBytes: 20 * 1024,
				totalBytes: 100 * 1024,
			});
			expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
			expect(getTextOutput(result)).toContain("partial, 20.0KB of 100.0KB");
		});

		it("pages oversized file reads at the spill threshold instead of eliding their middle (#16277)", async () => {
			const row = (n: number) => `row-${String(n).padStart(4, "0")} ${"0123456789".repeat(20)}`;
			const testFile = put("oversized-read.txt", `${numberedLines(3500, row)}\n`);
			const { run } = await spillSession();

			for (const [selector, firstRow] of [
				["", 1],
				[":1000-1400", 1000],
			] as const) {
				const result = await run(`${testFile}${selector}`);
				const truncation = result.details?.meta?.truncation;
				const output = getTextOutput(result);
				if (!truncation?.nextOffset) throw new Error("expected a continuation offset");
				const lastRow = truncation.nextOffset - 1;

				// Every row of the page is delivered: nothing between its first and last row is cut.
				expect(truncation.artifactId).toBeUndefined();
				expect(output).not.toContain("elided");
				expect(truncation.outputBytes).toBeLessThanOrEqual(20 * 1024);
				for (let n = firstRow; n <= lastRow; n++) expect(output).toContain(row(n));
				expect(output).not.toContain(row(lastRow + 1));
				expect(output).toContain(`Use :${truncation.nextOffset}- to continue`);

				// The named continuation picks up exactly where the page stopped.
				const next = await run(`${testFile}:${truncation.nextOffset}`);
				expect(getTextOutput(next)).toContain(row(lastRow + 1));
			}
		});

		it("keeps prefixed short-row pages unelided but spills pages that block context pushes past the threshold", async () => {
			const shortRows = put("short-rows.ts", `${numberedLines(6000, n => `let v${n} = ${n};`)}\n`);
			// Every closer on the page pulls its off-window opener in as block context.
			const depth = 200;
			const openers = Array.from({ length: depth }, (_, i) => `${" ".repeat(i)}if (c${i} && ${"y".repeat(1000)}) {`);
			const closers = Array.from({ length: depth }, (_, i) => `${" ".repeat(depth - 1 - i)}}`);
			const nested = put("deep-nesting.ts", `${[...openers, ...closers].join("\n")}\n`);
			// This suite pins replace mode, so turn line numbers on: row prefixes and block context only exist on numbered rows.
			const { run } = await spillSession({
				"tools.artifactHeadBytes": 8,
				"tools.artifactTailBytes": 8,
				readLineNumbers: true,
			});

			// Row prefixes on thousands of short rows must not tip the page into middle elision.
			const page = await run(`${shortRows}:1-3000`);
			expect(page.details?.meta?.truncation?.artifactId).toBeUndefined();
			expect(getTextOutput(page)).not.toContain("elided");
			expect(getTextOutput(page)).toContain(`Use :${page.details?.meta?.truncation?.nextOffset}- to continue`);

			// Block context is unbounded by the line budget, so that page still spills.
			const closerPage = await run(`${nested}:${depth + 1}-${depth * 2}`);
			expect(closerPage.details?.meta?.truncation?.artifactId).toBeDefined();
			expect(Buffer.byteLength(getTextOutput(closerPage), "utf-8")).toBeLessThan(20 * 1024);
		});

		it("bounds oversized URL reads like plain files, except pages of local:// files", async () => {
			const payload = numberedLines(3000, n => `payload line ${n - 1}`);
			const skillDir = path.join(testDir, "skills", "demo");
			put("skills/demo/SKILL.md", "---\nname: demo\ndescription: d\n---\nBody\n");
			put("skills/demo/ref.md", payload);
			const { manager, makeTool, run } = await spillSession();
			const artifactsDir = manager.getArtifactsDir();
			if (!artifactsDir) throw new Error("expected an on-disk artifacts dir");
			fs.mkdirSync(path.join(artifactsDir, "local"), { recursive: true });
			fs.writeFileSync(path.join(artifactsDir, "Worker.md"), JSON.stringify({ report: payload }));
			fs.writeFileSync(path.join(artifactsDir, "Lines.md"), payload);
			fs.writeFileSync(path.join(artifactsDir, "local", "big.md"), payload);
			const urlReadTool = makeTool({
				localProtocolOptions: { getArtifactsDir: () => artifactsDir, getSessionId: () => manager.getSessionId() },
				skills: [
					{
						name: "demo",
						description: "d",
						filePath: path.join(skillDir, "SKILL.md"),
						baseDir: skillDir,
						source: "test",
					},
				],
			});

			for (const target of ["skill://demo/ref.md", "agent://Worker/report"]) {
				const result = await run(target, urlReadTool);
				expect(result.details?.meta?.truncation?.artifactId).toBeDefined();
				expect(Buffer.byteLength(getTextOutput(result), "utf-8")).toBeLessThan(20 * 1024);
			}
			// Line pages of a URL-located file stop at the threshold and name their continuation.
			const linePage = await run("agent://Lines:1-3000", urlReadTool);
			const truncation = linePage.details?.meta?.truncation;
			expect(truncation?.artifactId).toBeUndefined();
			expect(truncation?.outputBytes).toBeLessThanOrEqual(20 * 1024);
			expect(getTextOutput(linePage)).toContain(`Use :${truncation?.nextOffset}- to continue`);

			// local:// files (spills included) are re-readable with selectors: a page keeps
			// the full budget and is never copied into another spill.
			const artifactId = await manager.saveArtifact(payload);
			const saveArtifact = vi.spyOn(manager, "saveArtifact");
			for (const target of [`${spillUrl(artifactId!)}:1-3000`, "local://big.md:1-3000"]) {
				const page = await run(target, urlReadTool);
				expect(page.details?.meta?.truncation?.artifactId).toBeUndefined();
				expect(getTextOutput(page)).toContain("payload line 2999");
			}
			expect(saveArtifact).not.toHaveBeenCalled();
		});

		it("prunes MCP rawContent stored elsewhere (#9687) but keeps other tools' rawContent (#9689)", async () => {
			// MCP results carry a second copy of the payload under `details.rawContent`: text and
			// `resource.text` land in the spill artifact and images survive on the result content,
			// so only resource metadata stays. Only the MCP bridge (serverName + mcpToolName)
			// mirrors content there; another tool's `rawContent` is its own data.
			const { manager, context } = await spillSession(
				{ "tools.artifactTailBytes": 64, "tools.artifactHeadBytes": 64 },
				["mcp__server__tool", "custom_sdk_tool"],
			);
			const payload = "SEARCH RESULT LINE\n".repeat(4000);
			const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
			const runTool = (name: string, details: Record<string, unknown>) => {
				const content = [{ type: "text" as const, text: payload }, image];
				const tool = { name, description: name, execute: async () => ({ content, details }) };
				return wrapToolWithMetaNotice(tool as unknown as AgentTool).execute(
					name,
					{},
					undefined,
					undefined,
					context,
				);
			};

			const resourceMeta = {
				uri: "file:///workspace/result.bin",
				mimeType: "application/octet-stream",
				blob: "AAECAw==",
			};
			const resource = {
				type: "resource",
				resource: { ...resourceMeta, text: "duplicated resource body\n".repeat(200) },
			};
			const mcp = await runTool("mcp__server__tool", {
				serverName: "server",
				mcpToolName: "tool",
				rawContent: [{ type: "text", text: payload }, resource, image],
			});
			const truncation = mcp.details?.meta?.truncation;
			expect(Buffer.byteLength(getTextOutput(mcp), "utf-8")).toBeLessThan(Buffer.byteLength(payload, "utf-8"));
			expect(mcp.details?.rawContent).toEqual([{ type: "resource", resource: resourceMeta }]);
			expect(mcp.content).toContainEqual(image);
			const artifactPath = await manager.getArtifactPath(truncation.artifactId);
			expect(await Bun.file(artifactPath!).text()).toBe(payload);

			const rawContent = [{ type: "text", text: "extension-owned text that must survive" }, image];
			const sdk = await runTool("custom_sdk_tool", { rawContent });
			expect(sdk.details?.meta?.truncation?.artifactId).toBeDefined();
			expect(sdk.details?.rawContent).toEqual(rawContent);
		});

		it("should render directories as a two-level tree without capping root entries", async () => {
			const base = Date.now() - 60_000;
			const putAt = (relPath: string, offsetMs: number) => {
				const mtime = new Date(base + offsetMs);
				fs.utimesSync(put(relPath, relPath), mtime, mtime);
			};
			putAt(".hidden-root", 20_000);
			putAt(".DS_Store", 25_000);
			putAt("node_modules/pkg/index.js", 24_000);
			for (let i = 0; i < 13; i += 1) {
				putAt(`root-${String(i).padStart(2, "0")}.txt`, i);
				putAt(`child/child-${String(i).padStart(2, "0")}.txt`, i);
			}
			putAt("child/nested/deep.txt", 30_000);

			const result = await readTool.execute("read", { path: testDir });
			const output = getTextOutput(result);
			expect(result.details?.isDirectory).toBe(true);
			for (const shown of [".hidden-root", "node_modules/", "pkg/", "root-00.txt", "root-01.txt", "root-12.txt"]) {
				expect(output).toContain(shown);
			}
			for (const shown of ["child/", "nested/", "… 2 more", "child-00.txt"]) expect(output).toContain(shown);
			for (const hidden of [".DS_Store", "index.js", "child-01.txt", "deep.txt"])
				expect(output).not.toContain(hidden);
		});

		// `.jar`/`.war` are ZIP containers under another extension; they used to be
		// excluded from archive path parsing, so `read lib.jar:member` failed (issue #5808).
		it.each([
			[".tar", "tar"],
			[".tar.gz", "tar.gz"],
			[".tgz", "tar.gz"],
			[".zip", "zip"],
			[".asar", "asar"],
			[".jar", "zip"],
			[".war", "zip"],
		] as const)("lists %s archives like directories and reads member subpaths", async (extension, format) => {
			const archivePath = path.join(testDir, `fixture${extension}`);
			await writeArchive(archivePath, format, [
				["pkg/README.md", "# Archive README\nLine 2\nLine 3\n"],
				["pkg/src/index.ts", "export const archiveValue = 4;\n"],
				["top.txt", "top level\n"],
			]);

			for (const [subpath, entry] of [
				["", "top.txt"],
				[":pkg/src", "index.ts"],
			]) {
				const listing = await readTool.execute("read", { path: `${archivePath}${subpath}` });
				expect(getTextOutput(listing)).toContain(entry);
				expect(listing.details?.isDirectory).toBe(true);
			}
			const output = await read(`${archivePath}:pkg/README.md:L1-L2`);
			expect(output).toContain("# Archive README");
			expect(output).toContain("Line 2");
			// Trailing context keeps Line 3 visible.
			expect(output).toContain("Line 3");
		});

		it("should read tar.gz members with UTF-8 ustar prefixes", async () => {
			const prefix = "bun-da3851e57ae130c5594d0e208a5da5ba8c13edfb/test/js/node/test/fixtures/copy/utf/新建文件夹";
			const archivePath = put(
				"unicode-prefix.tar.gz",
				zlib.gzipSync(createTar([{ path: "experimental.json", prefix, content: '{ "type": "module" }' }])),
			);

			const root = await readTool.execute("read", { path: archivePath });
			expect(getTextOutput(root)).toContain("bun-da3851e57ae130c5594d0e208a5da5ba8c13edfb/");
			expect(root.details?.isDirectory).toBe(true);
			expect(await read(`${archivePath}:${prefix}/experimental.json`)).toContain('{ "type": "module" }');
		});

		it("resolves tar hard links, file symlinks, directory aliases, and root aliases", async () => {
			const archivePath = put(
				"links.tar",
				createTar([
					{ path: "pkg/original.txt", content: "shared content\n" },
					{ path: "pkg/linked.txt", type: "1", linkName: "pkg/original.txt" },
					// Precedes the directory alias it routes through, so resolution must defer until the alias settles.
					{ path: "pkg/bin/via-alias", type: "2", linkName: "../current-a/tool.js" },
					{ path: "pkg/bin/tool", type: "2", linkName: "../lib/tool.js" },
					{ path: "pkg/lib/tool.js", content: "export const linked = true;\n" },
					{ path: "pkg/lib/extra.js", content: "export const extra = true;\n" },
					{ path: "pkg/current-a", type: "2", linkName: "lib" },
					{ path: "pkg/current-b", type: "2", linkName: "lib" },
					// `current -> .` and `pkg/up -> ..` both normalize to the archive root.
					{ path: "current", type: "2", linkName: "." },
					{ path: "pkg/up", type: "2", linkName: ".." },
				]),
			);

			expect(await read(`${archivePath}:pkg`)).toContain("linked.txt");
			expect(await read(`${archivePath}:pkg/current-b`)).toContain("extra.js");
			for (const [member, content] of [
				["pkg/linked.txt", "shared content"],
				["pkg/bin/tool", "export const linked = true"],
				["pkg/bin/via-alias", "export const linked = true"],
				["pkg/current-a/tool.js", "export const linked = true"],
				["current/pkg/original.txt", "shared content"],
				["pkg/up/pkg/original.txt", "shared content"],
			]) {
				expect(await read(`${archivePath}:${member}`)).toContain(content);
			}

			// Whole-archive materialization copies link targets and skips directory
			// aliases without inflating the map through them (no N×M subtrees).
			const entries = await readArchiveEntries(archivePath);
			expect([...entries.keys()].sort()).toEqual([
				"pkg/bin/tool",
				"pkg/bin/via-alias",
				"pkg/lib/extra.js",
				"pkg/lib/tool.js",
				"pkg/linked.txt",
				"pkg/original.txt",
			]);
			expect(decode(entries.get("pkg/linked.txt"))).toBe("shared content\n");
			expect(decode(entries.get("pkg/bin/tool"))).toBe("export const linked = true;\n");
		});

		it("lists dangling and self-cyclic tar symlinks but rejects their materialization", async () => {
			const archivePath = put(
				"dangling.tar",
				createTar([
					{ path: "pkg/dangling", type: "2", linkName: "missing-target" },
					{ path: "a/b/f.txt", content: "still readable\n" },
					// `a -> a/b` is inherently cyclic; it dangles while real members underneath stay readable.
					{ path: "a", type: "2", linkName: "a/b" },
				]),
			);

			expect(await read(`${archivePath}:pkg`)).toContain("dangling");
			expect(await read(`${archivePath}:a/b/f.txt`)).toContain("still readable");
			await expect(read(`${archivePath}:pkg/dangling`)).rejects.toThrow(/cannot be materialized/);
			await expect(read(`${archivePath}:a`)).rejects.toThrow(/cannot be materialized/);
			await expect(readArchiveEntries(archivePath)).rejects.toThrow(/cannot be materialized/);
		});

		it("should resolve alias chains up to the rewrite bound and reject deeper ones", async () => {
			const chainArchive = (length: number) =>
				put(
					`alias-chain-${length}.tar`,
					createTar([
						{ path: "real/f.txt", content: "deep\n" },
						...Array.from({ length }, (_, i) => ({
							path: `a${i}`,
							type: "2",
							linkName: i === length - 1 ? "real" : `a${i + 1}`,
						})),
					]),
				);

			expect(await read(`${chainArchive(40)}:a0/f.txt`)).toContain("deep");
			await expect(read(`${chainArchive(41)}:a0/f.txt`)).rejects.toThrow(/cyclic symlink/);
		});

		it("lets later duplicate tar members win, including empty files and over superseded hard links", async () => {
			// tar -rf append/update semantics: extraction yields the last member.
			const archivePath = put(
				"duplicates.tar",
				createTar([
					{ path: "dup/file.txt", content: "first\n" },
					{ path: "dup/file.txt", content: "second\n" },
					{ path: "dup/empty.txt", content: "stale content\n" },
					{ path: "dup/empty.txt" },
					{ path: "dup/link.txt", type: "1", linkName: "missing.txt" },
					{ path: "dup/link.txt", content: "replacement\n" },
				]),
			);

			const output = await read(`${archivePath}:dup/file.txt`);
			expect(output).toContain("second");
			expect(output).not.toContain("first");
			const entries = await readArchiveEntries(archivePath);
			expect(entries.get("dup/empty.txt")).toEqual(new Uint8Array());
			expect(decode(entries.get("dup/link.txt"))).toBe("replacement\n");
		});

		it("should skip old-GNU sparse extension blocks between header and data", async () => {
			const archivePath = put("old-gnu-sparse.tar", createOldGnuSparseTar());

			// Pre-fix the continuation block was parsed as the next header and the archive rejected as corrupt.
			const listing = await read(`${archivePath}:data`);
			expect(listing).toContain("real-sparse.bin");
			expect(listing).not.toContain("14524770401");
			expect(listing).toContain("after.txt");
			expect(await read(`${archivePath}:data/after.txt`)).toContain("after sparse");
			await expect(read(`${archivePath}:data/real-sparse.bin`)).rejects.toThrow(/sparse file and cannot be read/);
		});

		it("decodes signed GNU base-256 mtimes and applies then clears global PAX link paths", async () => {
			const negative = await openArchive({ bytes: createBase256Tar(136, -1n), format: "tar" });
			expect(negative.getNode("f.txt")?.mtimeMs).toBe(-1000);

			const archive = await openArchive({
				bytes: createTar([
					pax("g", "linkpath", "../lib/tool.js"),
					{ path: "pkg/lib/tool.js", content: "global PAX link\n" },
					{ path: "pkg/bin/tool", type: "2" },
					pax("g", "linkpath", ""),
					{ path: "pkg/bin/current", type: "2" },
				]),
				format: "tar",
			});
			expect(decode((await archive.readFile("pkg/bin/tool")).bytes)).toBe("global PAX link\n");
			expect(archive.getNode("pkg/bin/current")?.isDirectory).toBe(true);
		});

		it.each<[string, Buffer, RegExp]>([
			["unsafe GNU base-256 member sizes", createBase256Tar(124, 1n << 60n), /Invalid tar member size/],
			[
				"overlong PAX link targets",
				createTar([pax("x", "linkpath", `\0/${"x".repeat(10_000)}`), { path: "pkg/link", type: "2" }]),
				/Archive PAX link target exceeds 4096 bytes/,
			],
			[
				"PAX paths over the limit measured in UTF-8 bytes",
				createTar([pax("x", "path", "😀".repeat(1500)), { path: "short.txt" }]),
				/Archive PAX path exceeds 4096 bytes/,
			],
			[
				"overlong GNU LongLink targets",
				createTar([
					{ path: "././@LongLink", type: "K", oldGnu: true, content: `${"x".repeat(10_001)}\0` },
					{ path: "pkg/link", type: "2", oldGnu: true },
				]),
				/Archive GNU long link target exceeds 4096 bytes/,
			],
		])("rejects %s", async (_label, bytes, error) => {
			await expect(openArchive({ bytes, format: "tar" })).rejects.toThrow(error);
		});

		it("should expose a non-tar gzip payload as a single stem-named member", async () => {
			// Any gzip magic sniffs as tar.gz; a non-tar stream must surface as a
			// one-member pseudo-archive named after the file stem.
			const archivePath = put("note.txt.gz", zlib.gzipSync(Buffer.from("hello world\n")));

			expect(await read(archivePath)).toContain("note.txt");
			expect(await read(`${archivePath}:note.txt`)).toContain("hello world");
		});

		/** Reads `alpha.txt` from a fresh zip, rewrites it in place as a same-size `bravo.txt`, and expects the change seen. */
		async function expectSameSizeRewriteSeen(archivePath: string, afterRewrite: () => void = () => {}) {
			expect(await read(archivePath)).toContain("alpha.txt");
			await writeArchive(archivePath, "zip", [["bravo.txt", "other\n"]]);
			afterRewrite();
			const output = await read(archivePath);
			expect(output).toContain("bravo.txt");
			expect(output).not.toContain("alpha.txt");
		}

		it("re-reads an archive rewritten in place with the same size and restored mtime", async () => {
			const archivePath = path.join(testDir, "rewritten.zip");
			// A whole-second mtime round-trips exactly through utimes on every platform.
			const pinnedMtime = new Date("2024-01-01T00:00:00Z");
			await writeArchive(archivePath, "zip", [["alpha.txt", "first\n"]]);
			fs.utimesSync(archivePath, pinnedMtime, pinnedMtime);
			const settled = await Bun.file(archivePath).stat();
			let reported = settled;
			reportStat(archivePath, () => reported);
			// The archive is older than the racy window when first read, so its index is cached
			// (the clock ticks in whole milliseconds; ctime carries a fraction).
			setSystemTime(new Date(Math.ceil(settled.ctimeMs) + RACY_STAMP_WINDOW_MS));

			await expectSameSizeRewriteSeen(archivePath, () => {
				// The rewrite keeps the size and the mtime is put back: only the change time tells it
				// apart, moved on by the next timestamp granule.
				fs.utimesSync(archivePath, pinnedMtime, pinnedMtime);
				reported = Object.assign(Object.create(Object.getPrototypeOf(settled)), settled, {
					ctimeMs: settled.ctimeMs + 1,
				});
			});
		});

		it("re-reads an archive rewritten in place within one timestamp granule", async () => {
			const archivePath = path.join(testDir, "granule.zip");
			await writeArchive(archivePath, "zip", [["alpha.txt", "first\n"]]);
			// A coarse-timestamp filesystem: the same-size rewrite lands in this write's
			// granule, so it leaves the archive's whole stat unchanged.
			const granuleStat = await Bun.file(archivePath).stat();
			reportStat(archivePath, () => granuleStat);
			setSystemTime(granuleStat.ctime);

			await expectSameSizeRewriteSeen(archivePath);
		});

		it("lists zip archives without inflating payloads, but rejects members over the extraction cap", async () => {
			const corrupt = await readTool.execute("read", {
				path: put("header-only.zip", await createCorruptZip("corrupt.bin", 1024)),
			});
			expect(getTextOutput(corrupt)).toContain("corrupt.bin");
			expect(corrupt.details?.isDirectory).toBe(true);

			// 3GB declared, never allocated.
			const bomb = put("bomb.zip", await createCorruptZip("bomb.bin", 3 * 1024 * 1024 * 1024));
			await expect(read(`${bomb}:bomb.bin`)).rejects.toThrow(/too large to extract/i);
		});

		it("should read unpacked .asar members", async () => {
			const content = "unpacked ASAR content\n";
			const json = Buffer.from(
				JSON.stringify({
					files: { native: { files: { "config.txt": { size: content.length, unpacked: true } } } },
				}),
			);
			const header = Buffer.alloc(8 + Math.ceil(json.length / 4) * 4);
			header.writeUInt32LE(header.length - 4, 0);
			header.writeUInt32LE(json.length, 4);
			json.copy(header, 8);
			const sizePickle = Buffer.alloc(8);
			sizePickle.writeUInt32LE(4, 0);
			sizePickle.writeUInt32LE(header.length, 4);
			const archivePath = put("fixture-unpacked.asar", Buffer.concat([sizePickle, header]));
			put("fixture-unpacked.asar.unpacked/native/config.txt", content);

			expect(await read(`${archivePath}:native/config.txt`)).toContain("unpacked ASAR content");
		});

		it("prefers an archive member over a selector-shaped name, else treats it as a root listing selector", async () => {
			const archivePath = put(
				"root-selector.tar",
				createTar([
					{ path: "alpha.txt", content: "alpha\n" },
					{ path: "beta.txt", content: "beta\n" },
					{ path: "raw", content: "member named raw\n" },
				]),
			);

			expect(await read(`${archivePath}:raw`)).toContain("member named raw");
			// `:2` was misparsed as a member named "2"; it is a 1-indexed listing offset.
			const listing = await readTool.execute("read", { path: `${archivePath}:2` });
			expect(getTextOutput(listing)).toContain("beta.txt");
			expect(getTextOutput(listing)).not.toContain("alpha.txt");
			expect(listing.details?.isDirectory).toBe(true);
		});

		it("detects images by magic, not extension: pixels for image-capable models, metadata for text-only ones", async () => {
			const testFile = put("image.txt", PNG_1X1);
			const visionModel = createMockModel({ id: "vision" });
			visionModel.input.push("image");

			const pixels = await toolWith(
				ReadTool,
				{ "images.noAutoResize": true },
				{ getActiveModel: () => visionModel },
			).execute("read", { path: testFile });
			expect(pixels.content[0]?.type).toBe("text");
			expect(getTextOutput(pixels)).toContain("Read image file [image/png]");
			expect(pixels.content.find(c => c.type === "image")).toMatchObject({ mimeType: "image/png" });

			const textOnlyModel = createMockModel({ id: "text-only" });
			const metadata = await toolWith(ReadTool, {}, { getActiveModel: () => textOnlyModel }).execute("read", {
				path: testFile,
			});
			const output = getTextOutput(metadata);
			for (const expected of ["Image metadata:", "MIME: image/png", "Bytes:", "Dimensions:"]) {
				expect(output).toContain(expected);
			}
			expect(output).toContain("image.txt?q=<question>");
			expect(metadata.content.some(c => c.type === "image")).toBe(false);

			// An image extension over non-image content reads as text.
			const notImage = await readTool.execute("read", { path: put("not-an-image.png", "definitely not a png") });
			expect(getTextOutput(notImage)).toContain("definitely not a png");
			expect(notImage.content.some(c => c.type === "image")).toBe(false);
		});
	});

	describe("write tool", () => {
		it("writes file contents, creating parent directories", async () => {
			const testFile = path.join(testDir, "nested", "dir", "write-test.txt");

			const result = await writeTool.execute("write", { path: testFile, content: "Test content" });
			expect(getTextOutput(result)).toContain("Successfully wrote");
			expect(getTextOutput(result)).toContain("write-test.txt");
			expect(fs.readFileSync(testFile, "utf-8")).toBe("Test content");
		});

		it.skipIf(process.platform === "win32")(
			"should tell the model when a shebang write was chmodded executable",
			async () => {
				const testFile = path.join(testDir, "script.sh");
				const content = "#!/usr/bin/env bash\nprintf 'ok\\n'\n";

				const result = await writeTool.execute("write", { path: testFile, content });
				expect(getTextOutput(result)).toContain("[Notice: Made executable via chmod +x]");
				expect(result.details?.madeExecutable).toBe(true);
				expect(fs.statSync(testFile).mode & 0o111).toBe(0o111);
			},
		);

		it("should write to a new local:// path under the session local root", async () => {
			const localPath = "local://handoffs/new-output.json";
			const content = '{"ok":true}\n';

			const result = await writeTool.execute("write", { path: localPath, content });
			// The result names the URL the model wrote, not the session's backing path.
			expect(getTextOutput(result)).toContain(localPath);
			expect(getTextOutput(result)).not.toContain(path.join("session", "local"));
			expect(fs.readFileSync(path.join(testDir, "session", "local", "handoffs", "new-output.json"), "utf-8")).toBe(
				content,
			);
		});

		it("should reject oversized tar rewrites before reading the archive bytes", async () => {
			const archivePath = put("oversized.tar");
			fs.truncateSync(archivePath, 256 * 1024 * 1024 + 1);

			await expect(
				writeTool.execute("write", { path: `${archivePath}:pkg/new.txt`, content: "new\n" }),
			).rejects.toThrow(/too large to read in memory/);
		});

		it.each([
			["write-existing.zip", "zip"],
			// gzip must survive the rewrite (regression: archive was rewritten as a bare tar under the .gz name).
			["write-existing.tar.gz", "tar.gz"],
		] as const)("updates one entry of an existing %s, keeping the others and the format", async (name, format) => {
			const archivePath = path.join(testDir, name);
			await writeArchive(archivePath, format, [
				["pkg/README.md", "# Original\n"],
				["pkg/src/index.ts", "export const archiveValue = 1;\n"],
			]);
			const content = "# Updated\nLine 2\n";

			const result = await writeTool.execute("write", { path: `${archivePath}:pkg/README.md`, content });
			expect(getTextOutput(result)).toContain(`Successfully wrote ${content.length} bytes to ${name}:pkg/README.md`);
			const entries = await readArchiveEntries({ bytes: new Uint8Array(fs.readFileSync(archivePath)), format });
			expect(decode(entries.get("pkg/README.md"))).toBe(content);
			expect(decode(entries.get("pkg/src/index.ts"))).toBe("export const archiveValue = 1;\n");
		});

		it("should create a new archive when writing to an archive subpath", async () => {
			const archivePath = path.join(testDir, "nested", "created.tar.gz");
			const content = "created inside archive\n";

			const result = await writeTool.execute("write", { path: `${archivePath}:pkg/new.txt`, content });
			expect(getTextOutput(result)).toContain(
				`Successfully wrote ${content.length} bytes to nested/created.tar.gz:pkg/new.txt`,
			);
			const files = await new Bun.Archive(await Bun.file(archivePath).bytes()).files();
			expect(await files.get("pkg/new.txt")?.text()).toBe(content);
		});

		it("should treat a plain archive filename as a regular file write", async () => {
			const archivePath = path.join(testDir, "literal.zip");
			const content = "plain file contents\n";

			const result = await writeTool.execute("write", { path: archivePath, content });
			expect(getTextOutput(result)).toContain(`Successfully wrote ${content.length} bytes to literal.zip`);
			expect(fs.readFileSync(archivePath, "utf-8")).toBe(content);
		});
	});

	describe("edit tool", () => {
		it.each<[string, string, string, string, boolean, string]>([
			["a unique match", "Hello, world!", "world", "testing", false, "Hello, testing!"],
			["every match with replace_all", "foo bar foo baz foo", "foo", "qux", true, "qux bar qux baz qux"],
			[
				"multiline matches",
				"start\nfoo\nbar\nend\nstart\nfoo\nbar\nend",
				"foo\nbar",
				"replaced",
				true,
				"start\nreplaced\nend\nstart\nreplaced\nend",
			],
			["a single match with replace_all", "hello world", "world", "universe", true, "hello universe"],
			[
				"LF old_string in CRLF content, keeping CRLF",
				"a\r\nsecond\r\nc\r\n",
				"second\n",
				"NEW\n",
				false,
				"a\r\nNEW\r\nc\r\n",
			],
			["an LF file, keeping LF", "a\nsecond\nc\n", "second\n", "NEW\n", false, "a\nNEW\nc\n"],
		])("replaces %s", async (_name, content, oldString, newString, replaceAll, expected) => {
			const testFile = put("edit.txt", content);

			const result = await editTool.execute("edit", {
				path: testFile,
				old_string: oldString,
				new_string: newString,
				replace_all: replaceAll,
			});
			expect(result.isError).not.toBe(true);
			expect((result.details as { diff?: string } | undefined)?.diff).toContain(newString.trim());
			expect(await Bun.file(testFile).text()).toBe(expected);
		});

		it.each<[string, string, string, boolean, RegExp]>([
			["missing text", "Hello, world!", "nonexistent", false, /Could not find/],
			["missing text with replace_all", "hello world", "nonexistent", true, /Could not find/],
			["repeated text", "foo foo foo", "foo", false, /Found 3 occurrences/],
			[
				"duplicates across CRLF/LF variants",
				"hello\r\nworld\r\n---\r\nhello\nworld\n",
				"hello\nworld\n",
				false,
				/Found 2 occurrences/,
			],
			// Two similar blocks with different indentation: replace_all refuses ambiguous fuzzy matches.
			[
				"ambiguous fuzzy matches with replace_all",
				"function a() {\n  if (x) {\n    doThing();\n  }\n}\nfunction b() {\n    if (x) {\n        doThing();\n    }\n}\n",
				"if (x) {\n  doThing();\n}",
				true,
				/Found 2 high-confidence matches/,
			],
		])("rejects %s", async (_name, content, oldString, replaceAll, error) => {
			const result = await editTool.execute("edit", {
				path: put("edit.txt", content),
				old_string: oldString,
				new_string: "replaced",
				replace_all: replaceAll,
			});
			expect(result.isError).toBe(true);
			expect(getTextOutput(result)).toMatch(error);
		});

		it("applies edit.fuzzyMatch and edit.fuzzyThreshold changes made after the tool was built", async () => {
			const testFile = put(
				"edit-live-fuzzy.txt",
				"function greet() {\n  const message = 'hello world';\n  return message;\n}\n",
			);
			const args = {
				path: testFile,
				old_string: "  const mesage = 'helo wrld';\n  return mesage;",
				new_string: "  return 'bye';",
			};

			cfgEditFuzzyMatch.set(session.settings, false);
			expect((await editTool.execute("live-fuzzy-off", args)).isError).toBe(true);
			cfgEditFuzzyMatch.set(session.settings, true);
			cfgEditFuzzyThreshold.set(session.settings, 0.99);
			expect((await editTool.execute("live-fuzzy-strict", args)).isError).toBe(true);
			cfgEditFuzzyThreshold.set(session.settings, 0.6);
			expect((await editTool.execute("live-fuzzy-loose", args)).isError).not.toBe(true);
			expect(await Bun.file(testFile).text()).toBe("function greet() {\n  return 'bye';\n}\n");
		});

		it("applies the bridge's internal edits batch form as one aggregate result", async () => {
			// Only the Cursor exec bridge produces this shape (multi-replacement pi_edit frames).
			const testFile = put("edit-batch.txt", "alpha\nbeta\n");

			const result = await editTool.execute("edit", {
				path: testFile,
				edits: [
					{ old_string: "alpha", new_string: "ALPHA" },
					{ old_string: "beta", new_string: "BETA" },
				],
			});
			expect(result.isError).toBeUndefined();
			expect(await Bun.file(testFile).text()).toBe("ALPHA\nBETA\n");
			const diff = (result.details as { diff?: string } | undefined)?.diff;
			expect(diff).toContain("ALPHA");
			expect(diff).toContain("BETA");
		});
	});

	describe("bash tool", () => {
		function managedBash(maxTimeout = 0) {
			const deliveries: Array<{ jobId: string; text: string }> = [];
			const asyncJobManager = new AsyncJobManager({
				onJobComplete: async (jobId, text) => {
					deliveries.push({ jobId, text });
				},
			});
			closers.push(() => asyncJobManager.dispose());
			const tool = toolWith(
				BashTool,
				{
					"tools.maxTimeout": maxTimeout,
				},
				{ getSessionId: () => "test-session", asyncJobManager },
			);
			return { tool, asyncJobManager, deliveries };
		}

		/** Expects `jobId` to be a running background job, then waits for it to finish and deliver. */
		async function settleBackgroundJob(asyncJobManager: AsyncJobManager, jobId: string | undefined) {
			if (!jobId) throw new Error("expected a backgrounded job id");
			const job = asyncJobManager.getJob(jobId);
			expect(job?.status).toBe("running");
			await job?.promise;
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			return jobId;
		}

		it("surfaces non-zero exits as an error result with wall time and exit status", async () => {
			const result = await bashTool.execute("bash", { command: "sleep 1.1; echo wt; exit 7" });

			expect(getTextOutput(result)).toContain("wt");
			expect(getTextOutput(result)).toContain("[exit code 7]");
			expect(getTextOutput(result)).toMatch(/\[took \d+\.\d{2}s\]/);
			expect(result.details?.wallTimeMs).toBeGreaterThanOrEqual(1000);
			expect(result.details?.exitCode).toBe(7);
			expect(result.isError).toBe(true);
		});

		it("intercepts commands with default patterns, none for an explicit empty list, and custom patterns", async () => {
			const run = (patterns: unknown[] | undefined, command: string, toolNames: string[]) =>
				toolWith(BashTool, {
					"bashInterceptor.enabled": true,
					...(patterns && { "bashInterceptor.patterns": patterns }),
				}).execute("bash", { command }, undefined, undefined, createTestToolContext(toolNames));

			await expect(run(undefined, "cat test.txt", ["read"])).rejects.toThrow(
				/Use the `read` tool instead of cat\/head\/tail/,
			);

			put("allow-empty.txt", "empty means empty\n");
			expect(getTextOutput(await run([], "cat allow-empty.txt", ["read"]))).toContain("empty means empty");

			const custom = { pattern: "^\\s*customcmd\\s+", tool: "grep", message: "Use the `grep` tool for customcmd." };
			await expect(run([custom], "customcmd foo", ["grep"])).rejects.toThrow(/Use the `grep` tool for customcmd\./);
		});

		it("should resolve local:// destination paths for mv commands", async () => {
			const sourcePath = put("move-source.json", '{"move":true}\n');

			await bashTool.execute("bash", { command: "mv move-source.json local://moved-via-bash.json" });
			expect(fs.existsSync(sourcePath)).toBe(false);
			expect(fs.readFileSync(path.join(testDir, "session", "local", "moved-via-bash.json"), "utf-8")).toBe(
				'{"move":true}\n',
			);
		});

		it("should stream output updates", async () => {
			const updates: string[] = [];
			const result = await bashTool.execute(
				"bash",
				{ command: "printf '1\\n'; sleep 0.03; printf '2\\n3\\n'" },
				undefined,
				update => updates.push(update.content?.find(c => c.type === "text")?.text ?? ""),
			);

			expect(updates.length).toBeGreaterThan(1);
			expect(getTextOutput(result)).toContain("1");
			expect(getTextOutput(result)).toContain("3");
		});

		it("should persist environment variables between commands", async () => {
			if (process.platform === "win32" || Bun.env.PI_SHELL_PERSIST !== "1") return;

			await bashTool.execute("bash", { command: "export PI_TEST_VAR=hello" });
			expect(getTextOutput(await bashTool.execute("bash", { command: "echo $PI_TEST_VAR" }))).toContain("hello");
		});

		it("should write truncated output to artifacts", async () => {
			// Many lines well past the ~50KB inline window, so the output is genuinely
			// window-truncated (not merely column-capped), which allocates the spill artifact.
			const result = await bashTool.execute("bash", { command: "seq 1 15000" });

			const artifactId = result.details?.meta?.truncation?.artifactId;
			if (!artifactId) throw new Error("expected a spill artifact");
			expect(fs.existsSync(path.join(testDir, "session", "local", spillFileName(artifactId)))).toBe(true);
		});

		it("should keep short commands inline when auto-background is enabled", async () => {
			const { tool, asyncJobManager, deliveries } = managedBash();

			const result = await tool.execute("bash", { command: "echo short" });
			expect(getTextOutput(result)).toContain("short");
			expect(getTextOutput(result)).not.toContain("[backgrounded as ");
			expect(result.details?.timeoutSeconds).toBe(300);
			expect(result.details?.async).toBeUndefined();
			await asyncJobManager.waitForAll();
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			// A command that finished in the foreground never becomes a background job row.
			expect(asyncJobManager.getAllJobs()).toEqual([]);
			expect(deliveries).toEqual([]);
		});

		it("exposes the running command once its foreground window elapses", async () => {
			const { tool, asyncJobManager, deliveries } = managedBash();
			const updates: Array<{ text: string; state?: string }> = [];
			const release = path.join(testDir, "background-release");

			// The command is real and ends only on `release`; the foreground window (the timeout less 1s) is a time rule.
			vi.useFakeTimers();
			const pending = tool.execute(
				"bash",
				{
					command: `printf 'start\\n'; while [ ! -e '${release.replaceAll("\\", "/")}' ]; do sleep 0.01; done; printf 'done\\n'`,
					timeout: 30,
				},
				undefined,
				update => {
					const text = update.content?.find(block => block.type === "text")?.text ?? "";
					updates.push({ text, state: update.details?.async?.state });
				},
			);
			try {
				await until(() => updates.some(update => update.text.includes("start")), "the command's first output");
				vi.advanceTimersByTime(29_000);
				await pending;
			} finally {
				vi.useRealTimers();
			}
			const result = await pending;
			expect(result.details?.async?.state).toBe("running");
			expect(result.details?.async?.type).toBe("bash");
			// Auto-backgrounded after its foreground wait: the deadline counts the job's whole run, not time left.
			expect(getTextOutput(result)).toContain("[backgrounded as ");
			// The job is still running here, so the notice states its deadline, never a kill that already happened (#21227).
			expect(getTextOutput(result)).toContain("deadline 30s total");
			expect(getTextOutput(result)).not.toContain("killed at 30s total");

			const updatesAtBackground = updates.length;
			fs.writeFileSync(release, "");
			const jobId = await settleBackgroundJob(asyncJobManager, result.details?.async?.jobId);
			expect(asyncJobManager.getJob(jobId)?.foregroundWindowSpent).toBe(true);
			expect(deliveries).toEqual([{ jobId, text: expect.stringMatching(/start[\s\S]*done/) }]);
			// The job keeps filling the call's card and settles it with its outcome.
			const jobFrames = updates.slice(updatesAtBackground);
			expect(jobFrames.every(frame => frame.state !== undefined)).toBe(true);
			expect(jobFrames.at(-1)?.state).toBe("completed");
			expect(jobFrames.at(-1)?.text).toContain("done");
		});

		it.each([
			{ maxTimeout: 0, deadline: "no deadline" },
			{ maxTimeout: 7, deadline: "deadline 7s total" },
		])(
			"preserves the steer reason and effective deadline for timeout zero with cap $maxTimeout",
			async ({ maxTimeout, deadline }) => {
				const { tool, asyncJobManager } = managedBash(maxTimeout);
				const steering = new AbortController();
				steering.abort();

				const result = await tool.execute(
					"steer",
					{ command: "printf 'start\\n'; sleep 0.05; printf 'done\\n'", timeout: 0 },
					undefined,
					undefined,
					{
						...createTestToolContext([]),
						toolCall: {
							batchId: "batch-1",
							index: 0,
							total: 1,
							toolCalls: [{ id: "steer", name: "bash" }],
							steeringSignal: steering.signal,
						},
					},
				);
				// The steer backgrounds the command instead of killing it.
				expect(result.details?.async?.state).toBe("running");
				expect(getTextOutput(result)).toContain(
					`(incoming message), ${deadline}; result arrives as follow-up; never poll]`,
				);
				const jobId = await settleBackgroundJob(asyncJobManager, result.details?.async?.jobId);
				expect(asyncJobManager.getJob(jobId)?.status).toBe("completed");
			},
		);

		it("should background instead of timing out when auto-background wait exceeds the effective timeout", async () => {
			const { tool, asyncJobManager, deliveries } = managedBash();
			// Undercut the effective timeout through the production clamp seam so the backgrounded
			// job times out in ~0.1s; the auto-background-on-timeout decision path is unchanged.
			vi.spyOn(toolTimeouts, "clampTimeout").mockReturnValue(0.05);

			const result = await tool.execute("bash", {
				// Outlasts its 0.05s deadline by far, so only that deadline can end it.
				command: "printf 'start\\n'; sleep 30; printf 'done\\n'",
				timeout: 1,
			});
			expect(result.details?.timeoutSeconds).toBe(0.05);
			expect(result.details?.async?.state).toBe("running");
			expect(getTextOutput(result)).toContain("[backgrounded as ");
			const jobId = await settleBackgroundJob(asyncJobManager, result.details?.async?.jobId);
			expect(deliveries).toEqual([{ jobId, text: expect.stringContaining("[timed out after") }]);
		});

		it("should surface clamped timeout in results", async () => {
			const result = await bashTool.execute("bash", { command: "echo ok", timeout: 7200 });

			expect(getTextOutput(result)).toContain("ok");
			expect(getTextOutput(result)).toContain("[timeout clamped: 7200s → 3600s]");
			expect(result.details?.timeoutSeconds).toBe(3600);
			expect(result.details?.requestedTimeoutSeconds).toBe(7200);
		});

		it("should disable the command deadline when timeout is zero", async () => {
			vi.spyOn(toolTimeouts, "clampTimeout").mockReturnValue(0.05);

			const result = await bashTool.execute("bash", {
				command: "printf 'start\\n'; sleep 0.1; printf 'done\\n'",
				timeout: 0,
			});
			expect(getTextOutput(result)).toContain("start");
			expect(getTextOutput(result)).toContain("done");
			expect(result.details?.timeoutDisabled).toBe(true);
			expect(result.details?.timeoutSeconds).toBeUndefined();
		});

		// #21164: `timeout: 0` bypassed `tools.maxTimeout`, so watchers ran unbounded under a cap.
		it("caps a zero timeout at a positive tools.maxTimeout", async () => {
			const cappedBash = toolWith(BashTool, { "tools.maxTimeout": 7 });
			const result = await cappedBash.execute("bash", { command: "echo ok", timeout: 0 });

			expect(getTextOutput(result)).toContain("ok");
			expect(result.details?.timeoutDisabled).toBeUndefined();
			expect(result.details?.timeoutSeconds).toBe(7);
			expect(getTextOutput(result)).toContain("[timeout clamped: 0s → 7s]");
		});

		// #24003: every call without `timeout` claimed the caller had requested the 300s default.
		it("reports no clamp when the default timeout is capped by tools.maxTimeout", async () => {
			const cappedBash = toolWith(BashTool, { "tools.maxTimeout": 7 });
			const result = await cappedBash.execute("bash", { command: "echo ok" });

			expect(getTextOutput(result)).toContain("ok");
			expect(getTextOutput(result)).not.toContain("timeout clamped");
			expect(result.details?.timeoutSeconds).toBe(7);
			expect(result.details?.requestedTimeoutSeconds).toBeUndefined();
		});

		// #21328: the schema names the configured ceiling so the model can request an attainable timeout.
		// Assert on the wire schema the model actually receives, not the builder object.
		it("advertises the tools.maxTimeout ceiling in the wire schema", () => {
			const capped = toolWith(BashTool, { "tools.maxTimeout": 7 });
			const cappedProps = (toolWireSchema(capped).properties ?? {}) as {
				timeout?: { description?: string };
			};
			expect(cappedProps.timeout?.description).toContain("effective ceiling 7s");
			const uncappedProps = (toolWireSchema(bashTool).properties ?? {}) as {
				timeout?: { description?: string };
			};
			expect(uncappedProps.timeout?.description).not.toContain("effective ceiling");
		});

		it("should respect timeout", async () => {
			// The clamp seam shortens the real kill-on-timeout path. Timeouts settle as a flagged
			// result (rendered as a warning) rather than a thrown error since #5546.
			vi.spyOn(toolTimeouts, "clampTimeout").mockReturnValue(0.05);

			const result = await bashTool.execute("bash", { command: "sleep 5", timeout: 1 });
			expect(result.isError).toBe(true);
			expect((result.details as { timedOut?: boolean } | undefined)?.timedOut).toBe(true);
			expect(getTextOutput(result)).toMatch(/timed out/i);
		});

		it("should abort and recover for subsequent commands", async () => {
			const controller = new AbortController();
			const started = Promise.withResolvers<void>();
			const promise = bashTool.execute("bash", { command: "echo READY; sleep 60" }, controller.signal, update => {
				if (update.content?.find(c => c.type === "text")?.text?.includes("READY")) started.resolve();
			});
			// Abort once the command has emitted output, proving the shell is live.
			await started.promise;
			controller.abort("test abort");
			await expect(promise).rejects.toThrow(/abort|cancel|timed out/i);

			expect(getTextOutput(await bashTool.execute("bash", { command: "echo ok" }))).toContain("ok");
		}, 15_000);

		it("should throw error when cwd does not exist", async () => {
			const badCwdTool = new BashTool(createTestToolSession("/this/directory/definitely/does/not/exist/12345"));

			await expect(badCwdTool.execute("bash", { command: "echo test" })).rejects.toThrow(
				/Working directory does not exist/,
			);
		});

		it("should not pull cwd from a later-line `&&` when the command is multiline", async () => {
			// The `^cd ... && ...` extractor once let its lazy match cross newlines and capture the
			// whole script as the "cwd" when any later line contained `&&`.
			const command = [
				"cd /this/directory/definitely/does/not/exist/12345",
				"echo first-line",
				"echo second && echo third",
			].join("\n");

			const output = getTextOutput(await bashTool.execute("bash", { command }));
			for (const expected of ["first-line", "second", "third"]) expect(output).toContain(expected);
		});

		it("hoists a leading `cd <dir>;` into cwd only when the directory exists", async () => {
			put("sub-dir/");
			const executeBash = vi.spyOn(bashExecutor, "executeBash");

			const hoistedResult = await bashTool.execute("bash", { command: "cd sub-dir; pwd" });
			const [hoisted, options] = executeBash.mock.calls[0]!;
			expect(hoisted).toBe("pwd");
			expect(options?.cwd).toBe(path.join(testDir, "sub-dir"));
			// Renderers draw the executed `pwd` under the directory it ran in.
			expect(hoistedResult.details?.cwd).toBe(path.join(testDir, "sub-dir"));
			expect(hoistedResult.details?.cdSeparator).toBe(";");

			// A missing directory stays with the shell, which runs the rest anyway.
			const missing = "cd does-not-exist; echo still-executed";
			const result = await bashTool.execute("bash", { command: missing });
			expect(executeBash.mock.calls[1]![0]).toBe(missing);
			expect(getTextOutput(result)).toContain("still-executed");
			expect(result.details?.cwd).toBeUndefined();
		});

		it.each([
			{
				name: "a semicolon",
				command: "cd does-not-exist && echo first; echo still-executed",
				expected: "still-executed",
			},
			{
				name: "an OR list",
				command: "cd does-not-exist && echo first || echo fallback",
				expected: "fallback",
			},
			{
				name: "a newline",
				command: "cd does-not-exist && echo first\necho still-executed",
				expected: "still-executed",
			},
			{
				name: "a newline after a conditional expression",
				command: "cd does-not-exist && [[ true && true ]]\necho still-executed",
				expected: "still-executed",
			},
			{
				name: "a non-directory target",
				command: "cd plain-file && echo first; echo still-executed",
				expected: "still-executed",
				createFile: true,
			},
		])("preserves shell semantics for a leading cd with $name", async ({ command, expected, createFile }) => {
			if (createFile) put("plain-file", "not a directory\n");
			const executeBash = vi.spyOn(bashExecutor, "executeBash");

			const result = await bashTool.execute("bash", { command });
			const output = getTextOutput(result);
			expect(executeBash.mock.calls[0]?.[0]).toBe(command);
			expect(output).toContain(expected);
			expect(output).not.toContain("first");
			expect(result.details?.cwd).toBeUndefined();
		});

		it.skipIf(process.platform === "win32").each([
			["a plain background list", "cd sub-dir && true & pwd"],
			["ANSI-C quotes before a background list", "cd sub-dir && echo $'\\'' & echo $'\\'' && pwd"],
		])("keeps a leading cd && inside %s", async (_name, command) => {
			put("sub-dir/");
			const executeBash = vi.spyOn(bashExecutor, "executeBash");

			const result = await bashTool.execute("bash", { command });
			const directories = getTextOutput(result)
				.split("\n")
				.map(line => line.trim());
			expect(executeBash.mock.calls[0]?.[0]).toBe(command);
			expect(directories).toContain(fs.realpathSync(testDir));
			expect(directories).not.toContain(path.join(fs.realpathSync(testDir), "sub-dir"));
		});

		it("hoists a leading cd && across a list operator onto an existing directory", async () => {
			put("sub-dir/");
			const executeBash = vi.spyOn(bashExecutor, "executeBash");
			const expectedDir = fs.realpathSync(path.join(testDir, "sub-dir"));

			const result = await bashTool.execute("bash", { command: "cd sub-dir && pwd; pwd" });
			const lines = getTextOutput(result)
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean);
			expect(executeBash.mock.calls[0]?.[0]).toBe("pwd; pwd");
			expect(executeBash.mock.calls[0]?.[1]?.cwd).toBe(path.join(testDir, "sub-dir"));
			expect(lines).toEqual([expectedDir, expectedDir]);
			expect(result.details?.cwd).toBe(path.join(testDir, "sub-dir"));
		});

		it("preserves early working-directory failure for a leading cd && continued across a newline", async () => {
			await expect(bashTool.execute("bash", { command: "cd does-not-exist &&\npwd" })).rejects.toThrow(
				/Working directory does not exist/,
			);
		});

		it("keeps a leading cd && in lists when OLDPWD is readonly", async () => {
			put("sub-dir/");
			const sessionId = `readonly-oldpwd-${crypto.randomUUID()}`;
			const tool = new BashTool(createTestToolSession(testDir, session.settings, { getSessionId: () => sessionId }));
			const expectedDir = fs.realpathSync(path.join(testDir, "sub-dir"));
			const executeBash = vi.spyOn(bashExecutor, "executeBash");
			try {
				await tool.execute("bash-setup", { command: "readonly OLDPWD" });
				executeBash.mockClear();

				const orCommand = "cd sub-dir && echo first || echo fallback";
				const orResult = await tool.execute("bash-or", { command: orCommand });
				const orOutput = getTextOutput(orResult);
				expect(executeBash.mock.calls[0]?.[0]).toBe(orCommand);
				expect(orOutput).toContain("fallback");
				expect(orOutput).not.toContain("first");
				expect(orResult.details?.cwd).toBeUndefined();

				const listCommand = "cd sub-dir && pwd; pwd";
				const listResult = await tool.execute("bash-list", { command: listCommand });
				const dirLines = getTextOutput(listResult)
					.split("\n")
					.map(line => line.trim())
					.filter(line => line === expectedDir);
				expect(executeBash.mock.calls[1]?.[0]).toBe(listCommand);
				expect(dirLines).toEqual([expectedDir]);
				expect(listResult.details?.cwd).toBeUndefined();
			} finally {
				bashExecutor.releaseShellSessions(sessionId);
			}
		});

		it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			"keeps a leading cd && in lists when the directory is not searchable",
			async () => {
				put("locked/");
				const lockedPath = path.join(testDir, "locked");
				await fs.promises.chmod(lockedPath, 0o000);
				const executeBash = vi.spyOn(bashExecutor, "executeBash");
				const command = "cd locked && echo first; echo still-executed";
				try {
					const result = await bashTool.execute("bash", { command });
					const output = getTextOutput(result);
					expect(executeBash.mock.calls[0]?.[0]).toBe(command);
					expect(output).toContain("still-executed");
					expect(output).not.toContain("first");
					expect(result.details?.cwd).toBeUndefined();
				} finally {
					await fs.promises.chmod(lockedPath, 0o755);
				}
			},
		);

		it.each([
			["parentheses", "cd does-not-exist && (echo first; echo nested); echo still-executed"],
			["braces", "cd does-not-exist && { echo first; echo nested; }; echo still-executed"],
			["command substitution", "cd does-not-exist && echo $(echo first; echo nested); echo still-executed"],
			["backticks", "cd does-not-exist && echo `echo first; echo nested`; echo still-executed"],
			["a heredoc", "cd does-not-exist && : <<'EOF'\nfirst; & ||\nEOF\necho still-executed"],
		])("preserves shell semantics for %s in a leading cd remainder", async (_syntax, command) => {
			const result = await bashTool.execute("bash", { command });
			const output = getTextOutput(result);
			expect(output).toContain("still-executed");
			expect(output).not.toContain("first");
			expect(output).not.toContain("nested");
		});

		it("ignores quoted, escaped, and redirection ampersands in a guarded cd remainder", async () => {
			put("sub-dir/");
			const tool = toolWith(BashTool, { "bashInterceptor.patterns": [] });
			const executeBash = vi.spyOn(bashExecutor, "executeBash");
			const rest = String.raw`printf '%s\n' '&' \& 2>&1 |& cat`;

			const result = await tool.execute("bash", { command: `cd sub-dir && ${rest}` });
			expect(executeBash.mock.calls[0]?.[0]).toBe(rest);
			expect(executeBash.mock.calls[0]?.[1]?.cwd).toBe(path.join(testDir, "sub-dir"));
			expect(getTextOutput(result)).toContain("&");
		});

		it("leaves a virtual leading cd target with a list operator to the shell", async () => {
			const tool = toolWith(BashTool, { "bashInterceptor.enabled": false });
			const executeBash = vi.spyOn(bashExecutor, "executeBash");
			const command = "cd skill://does-not-exist && echo first; echo still-executed";

			const result = await tool.execute("bash", { command });
			expect(executeBash.mock.calls[0]?.[0]).toBe(command);
			expect(getTextOutput(result)).toContain("still-executed");
			expect(getTextOutput(result)).not.toContain("first");
			expect(result.details?.cwd).toBeUndefined();
		});
	});

	describe("search tool", () => {
		it("searches all of a named file larger than the directory-walk window", async () => {
			const testFile = put(
				"manual.txt",
				`${"x".repeat(2 * 1024 * 1024)}\nEARLYNEEDLE\n${"x".repeat(5 * 1024 * 1024)}\nLATENEEDLE\n`,
			);
			const grep = async (pattern: string, target = testFile) =>
				getTextOutput(await searchTool.execute("grep", { pattern, path: target }));

			const whole = await grep("EARLYNEEDLE|LATENEEDLE");
			expect(whole).toMatch(/\*2\|EARLYNEEDLE/);
			expect(whole).toMatch(/\*4\|LATENEEDLE/);
			expect(await grep("LATENEEDLE", `${testFile}:3-`)).toMatch(/\*4\|LATENEEDLE/);

			// Multiline matching holds the file in memory, so it reads only the leading window and says so.
			const multiline = await grep("x\nLATENEEDLE");
			expect(multiline).toMatch(/^No matches in searched content \(multiline search limited large files/);
			expect(multiline).toContain("manual.txt");
		});

		it.each([
			["", "No matches found"],
			["; missing-file.txt", "Skipped missing paths"],
		])("flags a zero-match search as contextually useless (extra paths: %p)", async (extra, notice) => {
			put("plain.txt", "nothing interesting here\n");

			const result = await searchTool.execute("grep", {
				pattern: "ZZZ_NO_SUCH_TOKEN_999",
				path: extra ? `${testDir}; ${path.join(testDir, "missing-file.txt")}` : testDir,
			});
			expect(getTextOutput(result)).toContain(notice);
			expect(result.useless).toBe(true);
		});

		it("should accept nested wildcard filters in paths", async () => {
			const aiDir = "node_modules/.bun/ai@6.0.119+build123/node_modules/ai";
			for (const file of [`${aiDir}/root.ts`, `${aiDir}/nested/child.d.ts`, `${aiDir}/ignore.js`, "outside.ts"]) {
				put(file, "providerOptions\n");
			}

			const result = await searchTool.execute("grep", {
				pattern: "providerOptions",
				path: `${testDir}/node_modules/.bun/ai@6.0.119+*/node_modules/ai/**/*.{d.ts,ts}`,
				gitignore: false,
			});
			const output = getTextOutput(result);
			expect(output).toContain("## root.ts");
			expect(output).toContain("## child.d.ts");
			expect(output).not.toContain("ignore.js");
			expect(output).not.toContain("outside.ts");
			expect(result.details?.fileCount).toBe(2);
		});

		it("renders configured context lines, separating non-contiguous match blocks with a gap", async () => {
			const testFile = put("context.txt", "before\nmatch one\nafter\nmiddle\nmatch two\nafter two");
			const grep = async (context: number) => {
				const tool = toolWith(GrepTool, { "grep.contextBefore": context, "grep.contextAfter": context });
				return getTextOutput(await tool.execute("grep", { pattern: "match", path: testFile }));
			};

			const withContext = await grep(1);
			expect(withContext).not.toContain("# context.txt");
			expect(withContext).toMatch(/ 1\|before/);
			expect(withContext).toMatch(/\*2\|match one/);
			expect(withContext).toMatch(/ 3\|after/);
			expect(withContext).toMatch(/\*5\|match two/);
			expect(await grep(0)).toMatch(/\*2\|match one\n\.\.\.\n\*5\|match two/);
		});

		it("respects the case parameter (case-sensitive by default, case-insensitive if false)", async () => {
			const caseFile = put("case.txt", "Hello World\nhello world\n");

			for (const [caseSensitive, matches] of [
				[undefined, 1],
				[true, 1],
				[false, 2],
			] as const) {
				const result = await searchTool.execute("grep", { pattern: "hello", path: caseFile, case: caseSensitive });
				expect(result.details?.matchCount).toBe(matches);
			}
		});

		it("groups multi-file matches under one heading per file and directory headings", async () => {
			for (let i = 1; i <= 3; i++) put(`file-${i}.txt`, `needle in file ${i}\nextra needle ${i}`);
			put("dominant.txt", "needle a\nneedle b\nneedle c\nneedle d");
			put("packages/ai/CHANGELOG.md", "needle Claude Opus\n");
			put("packages/ai/models.json", '{ "name": "needle" }\n');

			const result = await searchTool.execute("grep", { pattern: "needle", path: testDir });
			const output = getTextOutput(result);
			for (const name of ["file-1.txt", "file-2.txt", "file-3.txt", "dominant.txt"]) {
				expect(output.split(`# ${name}`)).toHaveLength(2);
			}
			expect(output).toContain("# packages/ai");
			expect(output).toContain("## CHANGELOG.md");
			expect(output).toContain("## models.json");
			expect(output).not.toContain("# .");
			expect(output).not.toContain("Result limit reached");
			expect(result.details?.fileCount).toBe(6);
			expect(result.details?.matchCount).toBe(12);
			expect(result.details?.fileMatches).toContainEqual(
				expect.objectContaining({ path: "dominant.txt", count: 4 }),
			);
		});

		it("respects .gitignore by default and includes ignored files when gitignore is false", async () => {
			put(".git/");
			put(".gitignore", "ignored.txt\n");
			put("ignored.txt", "needle ignored\n");
			put("kept.txt", "needle kept\n");

			const defaults = await searchTool.execute("grep", { pattern: "needle", path: testDir });
			expect(getTextOutput(defaults)).toContain("kept.txt");
			expect(getTextOutput(defaults)).not.toContain("ignored.txt");
			expect(defaults.details?.matchCount).toBe(1);

			const all = await searchTool.execute("grep", { pattern: "needle", path: testDir, gitignore: false });
			expect(getTextOutput(all)).toContain("ignored.txt");
			expect(all.details?.matchCount).toBe(2);
		});

		it("should ignore FIFOs when searching a directory with gitignore disabled", async () => {
			put("match.txt", "needle kept\n");
			const mkfifo = process.platform === "win32" ? null : $which("mkfifo");
			if (!mkfifo) return;
			expect(Bun.spawnSync([mkfifo, path.join(testDir, "blocked.fifo")]).exitCode).toBe(0);

			const result = await searchTool.execute("grep", { pattern: "needle", path: testDir, gitignore: false });
			const output = getTextOutput(result);
			expect(output).toContain("needle kept");
			expect(output).not.toContain("blocked.fifo");
			expect(result.details?.fileCount).toBe(1);
		});

		it("caps distinct files, surfacing pagination that the skip parameter follows", async () => {
			const totalFiles = DEFAULT_FILE_LIMIT + 4;
			for (let i = 1; i <= totalFiles; i++) put(`f-${String(i).padStart(2, "0")}.txt`, `needle ${i}`);

			const result = await searchTool.execute("grep", { pattern: "needle", path: testDir });
			const output = getTextOutput(result);
			expect(result.details?.fileCount).toBe(DEFAULT_FILE_LIMIT);
			expect(result.details?.matchCount).toBe(DEFAULT_FILE_LIMIT);
			expect(result.details?.fileLimitReached).toBe(DEFAULT_FILE_LIMIT);
			expect(output).toContain(`Showing files 1-${DEFAULT_FILE_LIMIT} of ${totalFiles}`);
			expect(output).toContain(`Use skip=${DEFAULT_FILE_LIMIT}`);

			const next = await searchTool.execute("grep", { pattern: "needle", path: testDir, skip: DEFAULT_FILE_LIMIT });
			expect(next.details?.fileCount).toBe(4);
			expect(getTextOutput(next)).not.toContain(`# f-${String(DEFAULT_FILE_LIMIT).padStart(2, "0")}.txt`);
			expect(getTextOutput(next)).toContain(`# f-${totalFiles}.txt`);
		});

		it("caps matches per file in multi-file scopes but not for a single-file scope", async () => {
			const count = MULTI_FILE_PER_FILE_MATCHES + 30;
			const hot = put(
				"hot.txt",
				numberedLines(count, n => `needle ${n}`),
			);
			put("cool.txt", "needle cool");

			const multi = await searchTool.execute("grep", { pattern: "needle", path: testDir });
			expect(multi.details?.fileMatches?.find(entry => entry.path.endsWith("hot.txt"))?.count).toBe(
				MULTI_FILE_PER_FILE_MATCHES,
			);
			expect(multi.details?.perFileLimitReached).toBe(MULTI_FILE_PER_FILE_MATCHES);

			const single = await searchTool.execute("grep", { pattern: "needle", path: hot });
			expect(single.details?.matchCount).toBe(count);
			expect(single.details?.fileLimitReached).toBeUndefined();
			expect(single.details?.perFileLimitReached).toBeUndefined();
		});
	});

	describe("find tool", () => {
		// `@` stands for the test dir; a trailing `/` makes a directory.
		it.each<[string, string[], string, string[]]>([
			["a file path returns that file", ["single.txt"], "@/single.txt", ["single.txt"]],
			[
				"hidden files that are not gitignored are included",
				[".secret/hidden.txt", "visible.txt"],
				"@/**/*.txt",
				[".secret/hidden.txt", "visible.txt"],
			],
			[".gitignore is respected", [".git/", ".gitignore", "ignored.txt", "kept.txt"], "@/**/*.txt", ["kept.txt"]],
			[
				"nested glob results render relative to the session cwd",
				["apps/daemon/src/telemetry/daemon-telemetry.ts"],
				"apps/daemon/src/**/daemon-telemetry.ts",
				["apps/daemon/src/telemetry/daemon-telemetry.ts"],
			],
			[
				"multi-pattern results under a shared base are not double-prefixed",
				["apps/daemon/src/daemon.ts", "apps/client/src/client.ts"],
				JSON.stringify(["apps/daemon/src/**/*.ts", "apps/client/src/**/*.ts"]),
				["apps/client/src/client.ts", "apps/daemon/src/daemon.ts"],
			],
			[
				"directories are returned alongside files with a trailing slash",
				["pkg/file.txt", "pkg/nested/deep.txt"],
				"@/pkg/**/*",
				["pkg/file.txt", "pkg/nested/", "pkg/nested/deep.txt"],
			],
			[
				"a glob can match directories",
				["alpha/tests/a.ts", "beta/tests/"],
				"@/**/tests",
				["alpha/tests/", "beta/tests/"],
			],
			[
				"a single-star glob like dir/* does not recurse",
				["shallow/top.tsx", "shallow/sub/nested.tsx"],
				"@/shallow/*.tsx",
				["shallow/top.tsx"],
			],
		])("%s", async (_name, files, glob, expected) => {
			for (const file of files) put(file, file === ".gitignore" ? "ignored.txt\n" : "x");

			const result = await findTool.execute("find", { path: glob.replace(/^@/, testDir) });
			expect((result.details?.files ?? []).slice().sort()).toEqual(expected);
		});

		it("should sort exact recursive filename matches by mtime", async () => {
			const olderTime = new Date(Date.now() - 60_000);
			fs.utimesSync(put("a/auth-actions.spec.ts", "old\n"), olderTime, olderTime);
			const newerTime = new Date();
			fs.utimesSync(put("z/auth-actions.spec.ts", "new\n"), newerTime, newerTime);

			const result = await findTool.execute("find", { path: `${testDir}/**/auth-actions.spec.ts` });
			expect(result.details?.files).toEqual(["z/auth-actions.spec.ts", "a/auth-actions.spec.ts"]);
		});

		it("should not disable gitignore after an ignored broad hidden-file search finds no matches", async () => {
			put(".git/");
			put(".gitignore", ".env*\nignored-generated/\n");
			put(".env.local", "SECRET=value\n");
			put("ignored-generated/.env.generated", "SECRET=value\n");

			const startedAt = performance.now();
			const output = getTextOutput(await findTool.execute("find", { path: "**/.env*" }));
			expect(output).toContain("No files found matching pattern");
			expect(output).not.toContain(".env.local");
			expect(output).not.toContain(".env.generated");
			expect(performance.now() - startedAt).toBeLessThan(1000);
		});
	});
});
