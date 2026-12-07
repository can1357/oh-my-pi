import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import * as piNatives from "@oh-my-pi/pi-natives";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import * as pdfRead from "@oh-my-pi/pi-coding-agent/tools/read-pdf";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import * as markit from "@oh-my-pi/pi-coding-agent/utils/markit";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as ar from "@oh-my-pi/pi-utils/ar";
import { restoreEnvValue } from "../helpers/settings-test-state";

const MEMBER = "folder/sample document.pdf";
const SENTINEL = "Archive PDF text sentinel";
const ONE_PX_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);

function textPdf(): Uint8Array {
	const stream = `BT /F1 12 Tf 72 720 Td (${SENTINEL}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
	];
	// The standard binary marker makes the old UTF-8-only archive path reject it.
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

function makeSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "images.noAutoResize": true, "read.renderMarkdown": true }),
	};
}

function textOf(result: AgentToolResult<ReadToolDetails>): string {
	return result.content.flatMap(content => (content.type === "text" ? [content.text] : [])).join("\n");
}

describe("PDF archive members", () => {
	const ENV_KEYS = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	const pdf = textPdf();
	let temp: TempDir;
	let savedEnv: (string | undefined)[] = [];
	let tool: ReadTool;
	/** Writes `entries` into a fresh `name` archive (zip or tar by extension) and returns its path. */
	const archive = async (name: string, entries: [string, Uint8Array][] = [[MEMBER, pdf]]) => {
		const archivePath = temp.join(name);
		await ar.writeArchive(archivePath, name.endsWith(".tar") ? "tar" : "zip", entries);
		return archivePath;
	};
	const read = (path: string, signal?: AbortSignal) => tool.execute("read", { path }, signal);

	beforeEach(async () => {
		temp = await TempDir.create("@read-archive-pdf-");
		savedEnv = ENV_KEYS.map(key => process.env[key]);
		setAgentDir(temp.join("agent"));
		tool = new ReadTool(makeSession(temp.path()));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		ENV_KEYS.forEach((key, i) => restoreEnvValue(key, savedEnv[i]));
		__resetDirsFromEnvForTests();
		await temp.remove();
	});

	it.each(["zip", "tar"])(
		"extracts a text-bearing PDF in %s with spaces and immutable member provenance",
		async format => {
			const archivePath = await archive(`documents.${format}`);
			await Bun.write(temp.join("sample.pdf"), pdf);
			const result = await read(`${archivePath}:${MEMBER}`);
			expect(textOf(await read(temp.join("sample.pdf")))).toContain(SENTINEL);
			expect(textOf(result)).toContain(SENTINEL);
			expect(textOf(result)).not.toContain("Cannot read binary archive entry");
			expect(textOf(result)).not.toMatch(/\[[^\n]+#[A-F0-9]{4}\]/);
			expect(result.details).toMatchObject({
				resolvedPath: `${archivePath}:${MEMBER}`,
				contentType: "text/markdown",
			});
			expect(await Bun.file(temp.join(MEMBER)).exists()).toBe(false);
		},
	);

	it("applies line, multi-range, tail, and raw selectors to the converted PDF text", async () => {
		const archivePath = await archive("selectors.zip");
		const converted = Array.from({ length: 80 }, (_, index) => `pdf line ${index + 1}`).join("\n");
		vi.spyOn(markit, "convertBufferWithMarkit").mockResolvedValue({ ok: true, content: converted });
		for (const [selector, included, excluded] of [
			["30-31", ["pdf line 30", "pdf line 31"], ["pdf line 1\n"]],
			["10-11,60-61", ["pdf line 10", "pdf line 61"], ["pdf line 40"]],
			["-2", ["pdf line 79", "pdf line 80"], ["pdf line 1\n"]],
		] as const) {
			const text = textOf(await read(`${archivePath}:${MEMBER}:${selector}`));
			for (const line of included) expect(text).toContain(line);
			for (const line of excluded) expect(text).not.toContain(line);
		}
		expect(textOf(await read(`${archivePath}:${MEMBER}:30-31:raw`))).toBe("pdf line 30\npdf line 31\n");
	});

	it("keeps the scanned-PDF guidance from the existing converter", async () => {
		vi.spyOn(piNatives, "pdfToMarkdown").mockResolvedValue({
			markdown: "",
			pageCount: 3,
			pagesNeedingOcr: [2, 3],
			hasEncodingIssues: false,
		});
		const text = textOf(await read(`${await archive("scanned.tar")}:${MEMBER}`));
		expect(text).toContain("Text extraction is incomplete for PDF pages 2, 3");
		expect(text).toContain(":page2.png");
	});

	it.each(["success", "failure", "abort"] as const)(
		"cleans up owned PDF page materialization after %s",
		async outcome => {
			const archivePath = await archive(`page-${outcome}.zip`);
			const screenshotPath = temp.join("page.png");
			await Bun.write(screenshotPath, ONE_PX_PNG);
			const controller = new AbortController();
			let scratchPath: string | undefined;
			vi.spyOn(pdfRead, "renderPdfPageScreenshot").mockImplementation(async (_session, file, page, signal) => {
				scratchPath = file;
				expect<Uint8Array>(await Bun.file(file).bytes()).toEqual(pdf);
				expect(file.startsWith(`${temp.path()}${path.sep}`)).toBe(false);
				expect(page).toBe(2);
				expect(signal).toBe(controller.signal);
				if (outcome === "failure") throw new Error("page render failed");
				if (outcome === "abort") {
					controller.abort();
					throw new ToolAbortError();
				}
				return { dest: screenshotPath, mimeType: "image/png", bytes: ONE_PX_PNG.byteLength, width: 1, height: 1 };
			});
			const pending = read(`${archivePath}:${MEMBER}:page2.png`, controller.signal);
			if (outcome === "success") {
				const result = await pending;
				expect(result.content.some(content => content.type === "image" && content.mimeType === "image/png")).toBe(
					true,
				);
				expect(result.details?.resolvedPath).toBe(`${archivePath}:${MEMBER}`);
			} else {
				await expect(pending).rejects.toThrow(outcome === "failure" ? "page render failed" : "abort");
			}
			if (!scratchPath) throw new Error("the page was never rendered");
			expect(await Bun.file(scratchPath).exists()).toBe(false);
			await expect(fs.stat(path.dirname(scratchPath))).rejects.toMatchObject({ code: "ENOENT" });
			expect(await Bun.file(temp.join(MEMBER)).exists()).toBe(false);
		},
	);

	it("reports corrupt PDFs through conversion errors and leaves unsupported binary members unchanged", async () => {
		const junk = new Uint8Array([0, 255, 1, 2]);
		const archivePath = await archive("binary.zip", [
			["broken.pdf", junk],
			["unsupported.bin", junk],
		]);
		const broken = textOf(await read(`${archivePath}:broken.pdf`));
		expect(broken).toContain("Cannot read .pdf file:");
		expect(broken).not.toContain("Cannot read binary archive entry");
		expect(textOf(await read(`${archivePath}:unsupported.bin`))).toContain(
			"Cannot read binary archive entry 'unsupported.bin'",
		);
	});

	it("enforces the selected-member extraction limit before invoking the PDF converter", async () => {
		const archivePath = await archive("bounded.zip");
		const opened = await ar.openArchive(archivePath);
		const bounded = new ar.ArchiveReader("zip", [...opened.indexEntries()], {
			...opened.limits,
			maxMemberSize: pdf.byteLength - 1,
		});
		vi.spyOn(ar, "openArchive").mockResolvedValue(bounded);
		const convert = vi.spyOn(markit, "convertBufferWithMarkit");
		await expect(read(`${archivePath}:${MEMBER}`)).rejects.toThrow("too large to extract");
		expect(convert).not.toHaveBeenCalled();
	});
});
