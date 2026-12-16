import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { HttpSession } from "@oh-my-pi/pi-coding-agent/web/http-session";
import * as scraperUtils from "@oh-my-pi/pi-coding-agent/web/scrapers/utils";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { artifactSession, resultText as textOutput } from "../helpers/Ucodingagen5";
import { mockFetch } from "../helpers/fetch-mock";

function stubResponse(session: ToolSession, url: string, body: Uint8Array | string, contentType: string) {
	const request = vi.fn((input: string | URL | Request) =>
		String(input) === url
			? new Response(typeof body === "string" ? body : new Uint8Array(body), {
					headers: { "content-type": contentType },
				})
			: new Response(null, { status: 404 }),
	);
	session.fetch = mockFetch(request);
	return request;
}

async function createSqliteFixtureBytes(testDir: string): Promise<Uint8Array> {
	const dbPath = path.join(testDir, `url-fixture-${Snowflake.next()}.sqlite`);
	const db = new Database(dbPath);
	try {
		db.exec(`
			CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
			INSERT INTO notes (title) VALUES ('alpha'), ('beta');
		`);
	} finally {
		db.close();
	}
	return Bun.file(dbPath).bytes();
}

function createNotebookFixtureBytes(): Uint8Array {
	return Buffer.from(
		JSON.stringify({
			cells: [
				{ cell_type: "markdown", metadata: {}, source: ["# Remote notebook\n", "Rendered as editable cells"] },
				{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: ["answer = 42\n"] },
			],
			metadata: {},
			nbformat: 4,
			nbformat_minor: 5,
		}),
	);
}

function uniqueUrl(name: string, extension: string): string {
	return `https://example.com/${name}-${Snowflake.next()}${extension}`;
}

describe("read URL binary dispatch", () => {
	let testDir: string;
	let session: ToolSession;
	const read = (path: string) => new ReadTool(session).execute("read-url", { path });
	const octet = (url: string, body: Uint8Array | string) =>
		stubResponse(session, url, body, "application/octet-stream");

	beforeEach(() => {
		testDir = path.join(os.tmpdir(), `fetch-binary-dispatch-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		session = artifactSession(testDir, { "fetch.enabled": true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		removeSyncWithRetries(testDir);
	});

	it("lists a remote zip instead of dumping decoded bytes", async () => {
		const zipBytes = await encodeArchive("zip", [
			["root.txt", "root file\n"],
			["nested/data.txt", "nested file\n"],
		]);
		const url = uniqueUrl("archive", ".zip");
		octet(url, zipBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("archive");
		expect(text).toContain("Method: archive");
		expect(text).toContain("root.txt");
		expect(text).toContain("nested/");
		expect(text).not.toContain("PK\u0003\u0004");
		expect(text).not.toContain("�");
	});

	it("reads a member of a remote zip named after the archive URL", async () => {
		const zipBytes = await encodeArchive("zip", [
			["root.txt", "root file\n"],
			["nested/data.txt", "nested line one\nnested line two\n"],
		]);
		const url = uniqueUrl("archive", ".zip");
		const fetchBinary = vi.spyOn(scraperUtils, "fetchBinary").mockResolvedValue({
			ok: true,
			buffer: zipBytes,
			contentType: "application/zip",
		});

		const member = textOutput(await read(`${url}:nested/data.txt`));
		expect(member).toContain("nested line one");
		expect(fetchBinary.mock.calls[0]?.[0]).toBe(url);

		const listing = textOutput(await read(`${url}:nested/`));
		expect(listing).toContain("data.txt");
	});

	it("downloads a generic-MIME convertible document body only once", async () => {
		const url = uniqueUrl("report", ".pdf");
		const bytes = Buffer.from("%PDF-1.4 binary");
		const download = octet(url, bytes);
		const convert = vi
			.spyOn(scraperUtils, "convertWithMarkit")
			.mockResolvedValue({ content: "", ok: false, error: "offline" });

		const result = await read(url);

		expect(download).toHaveBeenCalledTimes(1);
		expect(convert).toHaveBeenCalledTimes(1);
		const [body, extension] = convert.mock.calls[0]!;
		expect(Buffer.from(body)).toEqual(bytes);
		expect(extension).toBe(".pdf");
		expect(textOutput(result)).toContain("markit conversion failed: offline");
	});

	it.each([
		["a PDF MIME type", "application/pdf", undefined],
		["PDF magic bytes", "application/octet-stream", undefined],
		["an RFC 2047 encoded filename", "application/octet-stream", 'attachment; filename="=?utf-8?Q?report.pdf?="'],
	])("converts an extensionless URL's PDF as .pdf, recognized by %s", async (_, contentType, disposition) => {
		const url = uniqueUrl("servlets/purl/report", "");
		const headers: Record<string, string> = { "content-type": contentType };
		if (disposition) headers["content-disposition"] = disposition;
		session.fetch = mockFetch(input =>
			String(input) === url
				? new Response(new Uint8Array(Buffer.from("%PDF-1.7 binary")), { headers })
				: new Response(null, { status: 404 }),
		);
		const convert = vi
			.spyOn(scraperUtils, "convertWithMarkit")
			.mockResolvedValue({ content: `converted text ${"x".repeat(60)}`, ok: true });

		const result = await read(url);

		expect(convert.mock.calls[0]?.[1]).toBe(".pdf");
		expect(textOutput(result)).toContain("converted text");
	});

	it("returns a metadata notice rather than parsing a truncated archive", async () => {
		const url = uniqueUrl("oversized", ".zip");
		octet(url, "");
		vi.spyOn(HttpSession.prototype, "request").mockResolvedValue({
			status: 200,
			url,
			headers: [{ name: "content-type", value: "application/octet-stream" }],
			body: Buffer.from("PK\u0003\u0004\u0000\u0001"),
			truncated: true,
		});

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("binary");
		expect(text).toContain("was cut mid-stream; content is incomplete");
		expect(text).toContain("[Binary content: application/octet-stream");
		expect(text).not.toContain("PK\u0003\u0004");
	});

	it("renders a remote sqlite database through the sqlite reader", async () => {
		const sqliteBytes = await createSqliteFixtureBytes(testDir);
		const url = uniqueUrl("data", ".db");
		octet(url, sqliteBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("sqlite");
		expect(text).toContain("Method: sqlite");
		expect(text).toContain("notes (2 rows)");
	});

	it("renders a remote notebook as editable cells", async () => {
		const notebookBytes = createNotebookFixtureBytes();
		const url = uniqueUrl("notebook", ".ipynb");
		octet(url, notebookBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("notebook");
		expect(text).toContain("Method: notebook");
		expect(text).toContain("# %% [markdown] cell:0");
		expect(text).toContain("# %% [code] cell:1");
		expect(text).toContain("answer = 42");
	});

	it("returns a metadata notice for unrenderable binary bytes", async () => {
		const binaryBytes = new Uint8Array([0, 1, 2, 3, 255, 254, 253, 0, 7, 8]);
		const url = uniqueUrl("payload", ".bin");
		octet(url, binaryBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("binary");
		expect(text).toContain("Method: binary");
		expect(text).toContain("[Binary content: application/octet-stream");
		expect(text).not.toContain("\u0000");
		expect(text).not.toContain("�");
	});

	it("leaves valid UTF-8 octet-stream payloads on the text path", async () => {
		const url = uniqueUrl("plain", ".txt");
		const download = octet(url, "plain UTF-8 text\nsecond line");

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).not.toBe("binary");
		expect(text).toContain("plain UTF-8 text");
		expect(text).toContain("second line");
		expect(download).toHaveBeenCalledTimes(1);
	});

	it.each([
		["utf-8", "utf8", "ARTICLE_TITLE"],
		["utf-16le", "utf16le", "Северный чай"],
		["windows-1252", "latin1", "Café résumé"],
	] as const)("negotiates gzip on the first request and decodes HTML as %s", async (charset, encoding, title) => {
		const html = `<!doctype html><h1>${title}</h1>${"<p>Readable article paragraph.</p>".repeat(30)}`;
		const compressed = Bun.gzipSync(Buffer.from(html, encoding));
		let firstEncoding: string | undefined;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const encoding = request.headers.get("accept-encoding") ?? "";
				firstEncoding ??= encoding;
				const headers = encoding.includes("gzip")
					? { "content-type": `text/html; charset=${charset}`, "content-encoding": "gzip" }
					: { "content-type": "text/html" };
				return new Response(compressed, { headers });
			},
		});
		try {
			const result = await read(`${server.url}article`);
			expect(firstEncoding).toBe("gzip, deflate, br, zstd");
			expect(result.details?.method).not.toBe("binary");
			expect(textOutput(result)).toContain(title);
		} finally {
			server.stop(true);
		}
	});
});
