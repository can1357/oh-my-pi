import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type InternalUrl, VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import type { ProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { postProcessToolResult, wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool, SNAPSHOT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/read";
import { splitPdfPageReadPath } from "@oh-my-pi/pi-coding-agent/tools/read-pdf";
import * as pdfRead from "@oh-my-pi/pi-coding-agent/tools/read-pdf";
import { ternShowsMedia } from "@oh-my-pi/pi-coding-agent/tools/tern-media";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { hasFsCode, removeSyncWithRetries, spillUrl, spillUrlIds } from "@oh-my-pi/pi-utils";
import * as ar from "@oh-my-pi/pi-utils/ar";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { toolText } from "../helpers/tool-text";

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);

let dir: string;
const restoreTheme = currentTheme();

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterAll(() => {
	setCurrentTheme(restoreTheme);
	resetSettingsForTest();
});
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "read-routing-"));
});
afterEach(() => {
	vi.restoreAllMocks();
	InternalUrlRouter.resetForTests();
	removeSyncWithRetries(dir);
});

function session(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: dir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "images.noAutoResize": true }),
		enableLsp: false,
		...overrides,
	};
}

function textOf(result: AgentToolResult<unknown>): string {
	return result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

const read = (target: string, signal?: AbortSignal) =>
	new ReadTool(session()).execute("read", { path: target }, signal);
const readText = async (target: string) => textOf(await read(target));
const write = (name: string, content: string | Uint8Array) => fs.writeFileSync(path.join(dir, name), content);

describe("archive routing", () => {
	it("reads ZIP-container document members and returns image members as images", async () => {
		await ar.writeArchive(path.join(dir, "report.docx"), "zip", [
			["word/document.xml", "<w:document>body</w:document>"],
		]);
		expect(await readText("report.docx:word/document.xml")).toContain("<w:document>body</w:document>");
		await ar.writeArchive(path.join(dir, "images.zip"), "zip", [["pixel.png", PNG]]);
		const image = await read("images.zip:pixel.png");
		expect(image.content.some(block => block.type === "image")).toBe(true);
		expect(textOf(image)).toContain("Read image file [image/png]");
	});

	it("reads a text `.lib` as a file, not an ar archive", async () => {
		write("model.lib", ".model diode D(Is=1e-14)\n.end\n");
		expect(await readText("model.lib")).toContain(".model diode");
		expect(await readText("model.lib:2")).toContain(".end");
	});

	it("lists an archive whose other member exceeds the extraction limit", async () => {
		await ar.writeArchive(path.join(dir, "big.zip"), "zip", [
			["README.md", "hello"],
			["huge.bin", new Uint8Array(65 * 1024 * 1024)],
		]);
		expect(await readText("big.zip")).toMatch(/README\.md[\s\S]*huge\.bin|huge\.bin[\s\S]*README\.md/);
		expect(await readText("big.zip:README.md")).toContain("hello");
		await expect(read("big.zip:huge.bin")).rejects.toThrow("too large to extract");
	});
});

// Deterministic plain-file and directory reads ignore a turn interrupt; non-deterministic reads stay cancellable.
describe("already-aborted signal", () => {
	const aborted = AbortSignal.abort();

	it.each([
		["a line range", "range.txt:20-22", ["line-20", "line-22"]],
		["a multi-range", "range.txt:2-3,30-31", ["line-2", "line-30"]],
		["a directory listing", ".", ["f-1.txt", "f-5.txt"]],
	])("still returns %s", async (_label, target, expected) => {
		write("range.txt", Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join("\n"));
		for (let i = 1; i <= 5; i++) write(`f-${i}.txt`, "");
		const result = await read(target, aborted);
		expect(result.isError).toBeFalsy();
		for (const text of expected) expect(textOf(result)).toContain(text);
	});

	it("still aborts a `:conflicts` scan", async () => {
		write("conflicted.txt", "hello\nworld\n");
		await expect(read("conflicted.txt:conflicts", aborted)).rejects.toBeInstanceOf(ToolAbortError);
	});
});

describe("in-memory range reads keep the requested lines", () => {
	const files: Record<string, string> = {};
	// Remote-backed like ssh://: the read renders the handler's text in memory, with no backing file.
	const remoteHandler: ProtocolHandler = {
		scheme: "remote",
		spec: {
			backing: "remote",
			selectors: "lines",
			immutable: false,
			write: { via: "handler", payload: "text", scope: "workspace", tier: () => "write" },
		},
		resolve: async url => ({ url: url.href, content: files[url.pathname.slice(1)] ?? "", contentType: "text/plain" }),
		write: async () => {},
	};

	async function readRemote(file: string, selector: string): Promise<string> {
		InternalUrlRouter.instance().register(remoteHandler);
		const tool = wrapToolWithMetaNotice(
			new ReadTool(
				session({
					getSessionFile: () => path.join(dir, "session.jsonl"),
					getArtifactsDir: () => path.join(dir, "artifacts"),
					allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(dir, "artifact-1.log") }),
					settings: Settings.isolated({ readLineNumbers: true }),
				}),
			),
		);
		return textOf(await tool.execute("read", { path: `remote://host/${file}:${selector}` }));
	}

	it.each([
		[
			"pushes the start past the budget",
			["l1", "l2", "A".repeat(30_000), "B".repeat(30_000), "C".repeat(30_000), "l6"],
			"4-6",
			[4],
		],
		["alone exceeds the budget", ["l1", "A".repeat(60_000), "wanted-3", "wanted-4"], "3-4", [3, 4]],
		["still fits", ["l1", "A".repeat(30_000), "wanted-3", "wanted-4"], "3-4", [2, 3, 4]],
	])("leading context line that %s", async (_label, lines, selector, expected) => {
		files["f.txt"] = `${lines.join("\n")}\n`;
		const output = await readRemote("f.txt", selector);
		// Rows are `N:` in hashline mode and `N|` with plain line numbers (`PI_EDIT_VARIANT` picks the mode).
		expect([...output.matchAll(/^(\d+)[:|]/gm)].map(match => Number(match[1]))).toEqual(expected);
	});

	it("continues past the requested start when its context was dropped", async () => {
		files["six.txt"] = ["l1", "l2", "A".repeat(30_000), "B".repeat(30_000), "C".repeat(30_000), "l6", ""].join("\n");
		const output = await readRemote("six.txt", "4-6");
		expect(output).not.toContain("AAAA");
		expect(output).toContain("[Showing lines 4-4 of 6 (50.0KB limit). Use :5- to continue]");
	});

	it("reports the byte budget as the limit of a byte-truncated page", async () => {
		files["rows.txt"] = Array.from({ length: 200 }, (_, index) => `row-${index + 1} ${"x".repeat(3_000)}`).join("\n");
		// The 50KB budget reserves each row's `NNN:` prefix: 51,200 - 200 * 4 = 50,400 bytes.
		expect(await readRemote("rows.txt", "1-200")).toMatch(
			/\[Showing lines 1-\d+ of 200 \(49\.2KB limit\)\. Use :\d+- to continue\]/,
		);
	});
});

// `details.mediaPath` names a file Tern's media viewer shows on a whole read; sidecars and partial reads carry none.
describe("read mediaPath", () => {
	it("mirrors Tern's viewer extensions", () => {
		const shown = ["a.png", "a.JPG", "a.svg", "house.obj", "s.glb", "s.usdz", "doc.pdf", "clip.mov", "a.opus"];
		for (const name of [...shown, "scene.wrl.gz", "scene.obj.gz"]) expect(ternShowsMedia(`/x/${name}`)).toBe(true);
		for (const name of ["house.mtl", "a.txt", "a.bmp", "a.mkv", ".png", "png", "a.usdz.gz", "a.gz"]) {
			expect(ternShowsMedia(`/x/${name}`)).toBe(false);
		}
	});

	it("names whole reads of viewable files only", async () => {
		write("house.obj", "mtllib house.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
		write("house.mtl", "newmtl brick\nmap_Kd brick.png\n");
		write("brick.png", PNG);
		write(
			"logo.svg",
			'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="7"><rect width="12" height="7"/></svg>',
		);
		const model = createMockModel({ id: "vision" });
		model.input.push("image");
		const tool = new ReadTool(
			session({
				getSessionFile: () => path.join(dir, "session.jsonl"),
				getArtifactsDir: () => path.join(dir, "session"),
				getActiveModel: () => model,
				getActiveModelString: () => `${model.provider}/${model.id}`,
			}),
		);
		const obj = await tool.execute("call", { path: "house.obj" });
		expect(obj.content.some(block => block.type === "image")).toBe(false);
		const viewable = ["house.obj", "brick.png", "logo.svg", "logo.svg:img", "house.obj:raw"];
		for (const target of [...viewable, "house.mtl", "house.obj:2-3"]) {
			const expected = viewable.includes(target) ? path.join(dir, target.split(":")[0]) : undefined;
			expect((await tool.execute("call", { path: target })).details?.mediaPath).toBe(expected);
		}
	});
});

describe("read with a `;` list mixing URLs and local paths", () => {
	beforeEach(() => {
		write("Makefile", "build:\n\techo make\n");
		write("a.ts", "export const a = 1;\n");
		write("a;b.md", "literal semicolon file\n");
		write("a", "plain a\n");
		write("b.md", "plain b\n");
		write("x.json", JSON.stringify({ a: "x-a", b: "x-b" }));
		write("y.json", JSON.stringify({ a: "y-a", b: "y-b" }));
		const db = new Database(path.join(dir, "data.sqlite"));
		db.run("CREATE TABLE t (name TEXT)");
		db.run("INSERT INTO t VALUES ('row-one')");
		db.close();
	});

	it.each([
		// An extensionless file with a selector is a local path, not an MCP resource.
		["Makefile:1-1;a.ts:1-1", true, ["build:", "export const a = 1;"], []],
		["omp://;a.ts:1-1", true, ["export const a = 1;"], ["Documentation file not found"]],
		["https://127.0.0.1:9/x;a.ts:1-1", true, ["export const a = 1;"], []],
		["x.json?q={a,b};y.json?q=.b", true, ["x-a", "y-b"], ["y-a"]],
		["https://127.0.0.1:9/x;v=1", false, [], []],
		["data.sqlite?q=SELECT * FROM t;", false, ["row-one"], []],
		["missing.png?q=is it a cat; or a dog?", false, [], []],
		["a;b.md:1-1", false, ["literal semicolon file"], []],
	])("%s splits: %p", async (target, splits, contains, excludes) => {
		const text = await readText(target).catch((error: Error) => error.message);
		expect(text.includes("interpreted as 2 paths")).toBe(splits);
		if (!splits) expect(text).not.toContain("interpreted as");
		for (const part of contains) expect(text).toContain(part);
		for (const part of excludes) expect(text).not.toContain(part);
	});
});

describe("read PDF page screenshots", () => {
	it("renders former image-member reads through Chromium", async () => {
		const pdfPath = path.join(dir, "doc.pdf");
		write("doc.pdf", `%PDF-stub-${dir}`);
		write("rendered.png", PNG);
		const render = vi.spyOn(pdfRead, "renderPdfPageScreenshot").mockResolvedValue({
			dest: path.join(dir, "rendered.png"),
			mimeType: "image/png",
			bytes: PNG.byteLength,
			width: 1,
			height: 1,
		});
		const tool = new ReadTool(session());
		for (const [readPath, page] of [
			[`${pdfPath}:`, 1],
			[`${pdfPath}:p2-img0.png`, 2],
		] as const) {
			const result = await tool.execute("read-pdf-image", { path: readPath });
			expect(result.content.some(entry => entry.type === "image" && entry.mimeType === "image/png")).toBe(true);
			expect(textOf(result)).toContain("Read image file [image/png]");
			expect(result.details?.resolvedPath).toBe(pdfPath);
			expect(render).toHaveBeenLastCalledWith(expect.anything(), pdfPath, page, undefined);
		}
		expect(tool.approval({ path: `${pdfPath}:p1-img0.png` })).toBe("exec");
		expect(tool.approval({ path: `${pdfPath}:2-2` })).toBe("read");
	});

	// Windows forbids `:` in filenames.
	it.skipIf(process.platform === "win32")(
		"preserves a literal filename that looks like a PDF image listing",
		async () => {
			write("doc.pdf", "%PDF-stub");
			write("doc.pdf:", "literal colon path wins\n");
			expect(await readText("doc.pdf:")).toContain("literal colon path wins");
		},
	);
});

// Regression: reading `/dev/stdin` blocked a thread no abort can cancel and swallowed the TUI's
// keystrokes. A FIFO with no writer blocks the same way.
describe.skipIf(process.platform === "win32")("read on non-regular files", () => {
	it.each([
		["directly", "input.fifo", () => {}],
		// Globbing skips FIFOs but not symlinks to one, so the suffix-match stat needs the check too.
		[
			"through a suffix-matched symlink",
			"dir/link",
			(fifo: string) => {
				fs.mkdirSync(path.join(dir, "nested/dir"), { recursive: true });
				fs.symlinkSync(fifo, path.join(dir, "nested/dir/link"));
			},
		],
		// The SQLite resolver sniffs `*.db` headers before the read tool's check runs.
		["behind a SQLite file name", "data.db", (fifo: string) => fs.symlinkSync(fifo, path.join(dir, "data.db"))],
	])("rejects a FIFO %s instead of blocking", async (_label, target, arrange) => {
		const fifo = path.join(dir, "input.fifo");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		arrange(fifo);
		// Real-clock race: a regressed read blocks in the kernel, where fake timers cannot reach.
		const outcome = await Promise.race([
			read(target).then(
				() => "RESOLVED" as const,
				(error: unknown) => error,
			),
			Bun.sleep(1500).then(() => "HUNG" as const),
		]);
		if (outcome === "HUNG") {
			// Unblock the leaked reader; non-blocking, so it cannot hang when there is none (ENXIO).
			try {
				fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
			} catch (error) {
				if (!hasFsCode(error, "ENXIO")) throw error;
			}
		}
		expect(outcome).toBeInstanceOf(ToolError);
		expect(outcome).toHaveProperty("message", expect.stringContaining("FIFO"));
	});
});

describe("spills of a session without a session file", () => {
	it("land at the tmp local:// root, and read reads the advertised local://N.log back", async () => {
		const manager = SessionManager.inMemory(dir);
		try {
			const fullOutput = Array.from({ length: 8_000 }, (_, i) => `spill line ${i + 1} ${"x".repeat(80)}`).join("\n");
			const context: AgentToolContext = {
				sessionManager: manager,
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(await AuthStorage.create(":memory:"), path.join(dir, "models.yml")),
				model: undefined,
				isIdle: () => true,
				hasQueuedMessages: () => false,
				abort: () => {},
			};
			const spilled = await postProcessToolResult(
				{ content: [{ type: "text", text: fullOutput }], details: {} },
				"bash",
				context,
			);
			const [id] = spillUrlIds(textOf(spilled));
			expect(manager.getArtifactsDir()).toBeNull();
			const tool = new ReadTool(
				session({
					getArtifactsDir: () => manager.getArtifactsDir(),
					getSessionId: () => manager.getSessionId(),
					sessionManager: manager,
				}),
			);
			expect(textOf(await tool.execute("head", { path: spillUrl(id) }))).toContain("spill line 1 ");
			expect(textOf(await tool.execute("tail", { path: `${spillUrl(id)}:raw:8000-8000` }))).toContain(
				"spill line 8000 ",
			);
		} finally {
			await manager.close();
			fs.rmSync(path.join(os.tmpdir(), "omp-local", manager.getSessionId()), { recursive: true, force: true });
		}
	});
});

it("read :-N tail returns the current last lines of a file edited between the count and the window read", async () => {
	const filePath = path.join(dir, "big.log");
	// Past the whole-file snapshot size, so the tail is located by a separate scan.
	const lines = Array.from(
		{ length: Math.ceil(SNAPSHOT_MAX_BYTES / 16) + 1_000 },
		(_, i) => `line-${String(i).padStart(12, "0")}`,
	);
	await Bun.write(filePath, `${lines.join("\n")}\n`);
	// The tail scan reads the whole file through one handle, then closes it before the
	// window read reopens the file: edit the file at that close.
	const probe = await fs.promises.open(filePath, "r");
	const handleProto: { read(...args: unknown[]): Promise<{ bytesRead: number }>; close(): Promise<void> } =
		Object.getPrototypeOf(probe);
	await probe.close();
	const fileSize = fs.statSync(filePath).size;
	const bytesRead = Symbol("bytesRead");
	type Counted = { [bytesRead]?: number };
	const { read: realRead, close: realClose } = handleProto;
	spyOn(handleProto, "read").mockImplementation(async function (this: Counted, ...args: unknown[]) {
		const result = await realRead.apply(this, args);
		this[bytesRead] = (this[bytesRead] ?? 0) + result.bytesRead;
		return result;
	});
	let edited = false;
	spyOn(handleProto, "close").mockImplementation(async function (this: Counted) {
		await realClose.call(this);
		if (edited || (this[bytesRead] ?? 0) < fileSize) return;
		edited = true;
		// An earlier line grows: same line count, shifted offsets.
		lines[0] = `${lines[0]}-rewritten-earlier-line`;
		await Bun.write(filePath, `${lines.join("\n")}\n`);
	});

	const tool = new ReadTool(session({ settings: Settings.isolated({ "edit.mode": "hashline" }) }));
	const [header, ...rows] = textOf(await tool.execute("tail", { path: `${filePath}:-2` })).split("\n");
	expect(edited).toBe(true);
	// The snapshot tag, then the selected tail plus one leading context line, each whole.
	expect(header).toMatch(/^\[.*big\.log#[0-9A-F]{4}\]$/);
	expect(rows.map(row => row.slice(row.indexOf(":") + 1))).toEqual(lines.slice(-3));
});

it("read hands vault://…?op=search&q=… to the vault handler instead of peeling an image question", async () => {
	const seen: InternalUrl[] = [];
	vi.spyOn(VaultProtocolHandler.prototype, "locate").mockResolvedValue(null);
	vi.spyOn(VaultProtocolHandler.prototype, "resolve").mockImplementation(async url => {
		seen.push(url);
		return { url: url.href, content: "hit: Plans/roadmap.md", contentType: "text/plain" };
	});
	expect(await readText("vault://Work?op=search&q=plan")).toContain("hit: Plans/roadmap.md");
	expect(seen.map(url => [url.searchParams.get("op"), url.searchParams.get("q")])).toEqual([["search", "plan"]]);
});

it("renders framed read results inside the standard tool container", () => {
	const lines = toolText({
		name: "read",
		args: { path: "src/example.ts" },
		result: {
			content: [{ type: "text", text: "export const x = 1;" }],
			details: { displayContent: { text: "export const x = 1;", startLine: 1 }, contentType: "text/plain" },
		},
		width: 80,
	}).split("\n");
	const top = lines.findIndex(line => line.includes("╭") && line.includes("Read"));
	expect(top).toBeGreaterThanOrEqual(0);
	expect(lines[top + 1]).toContain("export const x = 1;");
	expect(lines.findIndex((line, index) => index > top && line.includes("╰"))).toBeGreaterThan(top);
});
describe("extensionless PDF routing", () => {
	const SENTINEL = "Local PDF text sentinel";

	/** A minimal one-page PDF whose extracted text contains {@link SENTINEL}. */
	function textPdf(): Uint8Array {
		const stream = `BT /F1 12 Tf 72 720 Td (${SENTINEL}) Tj ET`;
		const objects = [
			"<< /Type /Catalog /Pages 2 0 R >>",
			"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
			`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
			"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
		];
		// The binary comment marker keeps this from parsing as plain UTF-8 text.
		let document = "%PDF-1.4\n%\x80\x81\x82\x83\n";
		const offsets: number[] = [];
		for (const [index, object] of objects.entries()) {
			offsets.push(document.length);
			document += `${index + 1} 0 obj\n${object}\nendobj\n`;
		}
		const xrefOffset = document.length;
		document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
		for (const offset of offsets) document += `${offset.toString().padStart(10, "0")} 00000 n \n`;
		document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
		return Buffer.from(document, "latin1");
	}

	it("converts a PDF stored without its extension instead of reporting a binary file", async () => {
		write("blob-96ec29e7", textPdf());
		const result = await read("blob-96ec29e7");
		expect(textOf(result)).toContain(SENTINEL);
		expect(textOf(result)).not.toContain("Cannot read binary file");
		expect(textOf(result)).not.toMatch(/\[[^\n]+#[A-F0-9]{4}\]/);
	});

	it("routes a PDF named .txt to the document converter by magic bytes", async () => {
		write("misnamed.txt", textPdf());
		const result = await read("misnamed.txt");
		expect(textOf(result)).toContain(SENTINEL);
		expect(textOf(result)).not.toContain("Cannot read binary file");
	});

	it("still reports binary for extensionless non-PDF content", async () => {
		write("not-a-pdf", Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]));
		const result = await read("not-a-pdf");
		expect(textOf(result)).toContain("Cannot read binary file");
	});

	it("keeps the binary notice for a magic PDF above the snapshot cap", async () => {
		// Above SNAPSHOT_MAX_BYTES the bytes are not buffered, so conversion is
		// skipped (no uncapped read) and the file reports as binary.
		const target = path.join(dir, "oversize-pdf-blob");
		await Bun.write(target, Buffer.concat([textPdf(), Buffer.alloc(SNAPSHOT_MAX_BYTES, 0x00)]));
		if (fs.statSync(target).size <= SNAPSHOT_MAX_BYTES) throw new Error("fixture not above the cap");
		const result = await read("oversize-pdf-blob");
		expect(textOf(result)).toContain("Cannot read binary file");
	});

	it("does not route an extensionless page read whose base file is not a PDF", async () => {
		// A typo like `notes:page2.png` names a text file; the read must never
		// reach the PDF page renderer nor mint exec approval for it.
		write("notes", "plain notes\n");
		const render = vi.spyOn(pdfRead, "renderPdfPageScreenshot");
		const result = await read("notes:page2.png").catch((error: unknown) => {
			// The plain-path pipeline may reject (opaque `name:rest` handling);
			// that is the ordinary non-PDF outcome, not a PDF render.
			expect(String(error)).not.toContain("PDF page");
			return null;
		});
		if (result) {
			const text = textOf(result);
			expect(text.includes("PDF")).toBe(false);
			expect(result.content.some(block => block.type === "image")).toBe(false);
		}
		expect(render).not.toHaveBeenCalled();
		// The approval tier must stay at read, not exec.
		expect(new ReadTool(session()).approval({ path: "notes:page2.png" })).toBe("read");
	});

	it("resolves :page<N>.png recovery reads for extensionless PDFs under dotted directories", async () => {
		// splitExtensionlessPdfPageReadPath must accept a dotted directory (a git
		// object path) while keeping dotted basenames out.
		expect(splitPdfPageReadPath(".git/objects/96ec29e7:page2.png")).toEqual({
			pdfPath: ".git/objects/96ec29e7",
			member: "page2.png",
			page: 2,
		});
		// URLs and internal schemes never route as local page reads: a wiki
		// `File:pageN.png` URL stays an ordinary read-tier page fetch.
		expect(splitPdfPageReadPath("https://commons.wikimedia.org/wiki/File:page2.png")).toBeNull();
		expect(splitPdfPageReadPath("local://x:page2.png")).toBeNull();
		expect(splitPdfPageReadPath("www.host.com/File:page2.png")).toBeNull();
		expect(splitPdfPageReadPath("blob-96ec29e7:p3-img0.png")).toEqual({
			pdfPath: "blob-96ec29e7",
			member: "p3-img0.png",
			page: 3,
		});
		// A dotted basename is an archive/member or SQLite path, never a page read.
		expect(splitPdfPageReadPath("archive.zip:page1.png")).toBeNull();
		expect(splitPdfPageReadPath("db.sqlite:page1.png")).toBeNull();
		// A .pdf-named file keeps its existing member form.
		expect(splitPdfPageReadPath("doc.pdf:page1.png")).toEqual({
			pdfPath: "doc.pdf",
			member: "page1.png",
			page: 1,
		});
	});

	it("renders a page image for an extensionless PDF via :page1.png", async () => {
		fs.mkdirSync(path.join(dir, "objects"));
		fs.writeFileSync(path.join(dir, "objects", "96ec29e7"), textPdf());
		const result = await read("objects/96ec29e7:page1.png");
		const rendered = result.content.some(block => block.type === "image");
		const text = textOf(result);
		// The page reader either renders the page or reports a renderer failure;
		// either way the read must resolve as a PDF page read, not a binary notice
		// or a path-not-found error.
		expect(rendered || text.includes("PDF")).toBe(true);
		expect(text).not.toContain("Cannot read binary file");
	});

	it("reads a text file that merely starts with %PDF- as text, not a document", async () => {
		const lines = "%PDF- not really a pdf\njust some text\n";
		write("pdf-ish", lines);
		const text = await readText("pdf-ish");
		expect(text).toContain("%PDF- not really a pdf");
		expect(text).toContain("just some text");
	});

	it("reads a text file whose first line carries a PDF version as text when conversion rejects it", async () => {
		// A text file can start with `%PDF-1.4`, defeating the version-digit check;
		// conversion then fails and the file must fall back to its text, not a PDF error.
		const lines = "%PDF-1.4 this line only looks like a PDF header\nplain text body\n";
		write("pdf-header-ish", lines);
		const text = await readText("pdf-header-ish");
		expect(text).toContain("%PDF-1.4 this line only looks like a PDF header");
		expect(text).toContain("plain text body");
		expect(text).not.toContain("Cannot read .pdf file");
	});
});
