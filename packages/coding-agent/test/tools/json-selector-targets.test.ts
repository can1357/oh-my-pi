import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import { resolveLocalUrlToPath } from "../../src/internal-urls";
import type { ToolSession } from "../../src/sdk";
import { ReadTool } from "../../src/tools/read";
import { WriteTool } from "../../src/tools/write";
import { resultText as textOf, toolSession } from "../helpers/ucodingagen7";

describe("JSON selector target admission", () => {
	let dir: string;
	let tool: ReadTool;
	let writeTool: WriteTool;

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-json-target-"));
		const session: ToolSession = toolSession(dir, {
			enableLsp: false,
			getSessionSpawns: () => "*",
		});
		tool = new ReadTool(session);
		writeTool = new WriteTool(session);
	});

	afterAll(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("queries JSON backups and extensionless files instead of asking an image question", async () => {
		for (const name of ["config.json.bak", "config.json.bak-20261023T173116Z", "config"]) {
			const file = path.join(dir, name);
			await Bun.write(file, '{"projects":{"demo":{"ok":true}}}');
			expect(textOf(await tool.execute(name, { path: `${file}?q=.projects.demo.ok` }))).toBe("true");
		}
	});

	it("reports invalid backup JSON as a JSON parse error", async () => {
		const file = path.join(dir, "invalid.json.bak");
		await Bun.write(file, "not JSON");
		await expect(tool.execute("invalid-backup", { path: `${file}?q=.` })).rejects.toThrow(
			/Failed to execute JSON query: jq: parse error:/,
		);
	});

	it("preserves percent arithmetic, literal plus signs, and escaped ampersands in filters", async () => {
		const file = path.join(dir, "arithmetic.backup");
		await Bun.write(file, '{"n":7}');
		expect(textOf(await tool.execute("modulo", { path: `${file}?q=.n % 3 + 1` }))).toBe("2");
		expect(textOf(await tool.execute("ampersand", { path: `${file}?query="a%26b"&raw=true` }))).toBe("a&b");
	});

	it.skipIf(process.platform === "win32")("prefers literal question-mark filenames to selector recovery", async () => {
		const file = path.join(dir, "literal.json");
		await Bun.write(file, '{"ok":false}');
		await Bun.write(`${file}?q=.ok`, "literal question-mark file\n");
		expect(textOf(await tool.execute("literal-json-question", { path: `${file}?q=.ok` }))).toContain(
			"literal question-mark file",
		);
		const backup = path.join(dir, "literal.bak");
		await Bun.write(backup, '{"ok":false}');
		await Bun.write(`${backup}?q=.ok`, "literal backup question-mark file\n");
		expect(textOf(await tool.execute("literal-backup-question", { path: `${backup}?q=.ok` }))).toContain(
			"literal backup question-mark file",
		);
	});

	describe("archive member queries", () => {
		let archivePath: string;

		beforeAll(async () => {
			archivePath = path.join(dir, "targets.tar");
			await writeArchive(archivePath, "tar", [
				["nested/receipt.json", JSON.stringify({ label: "paper receipt", items: [1, 2, 3] })],
				["literal.json", '{"x":-1}'],
				["literal.json?q=.x", "literal member\nsecond line"],
				["binary.bin", new Uint8Array([0, 255, 1, 2])],
				["sample.pdf", "%PDF-1.4\n"],
			]);
		});

		it("runs the query, its options, and a trailing line selector against the member", async () => {
			const raw = await tool.execute("archive-json-raw", {
				path: `${archivePath}:nested/receipt.json?q=.label&raw=true`,
			});
			expect(textOf(raw)).toBe("paper receipt");
			const queryLine = await tool.execute("archive-query-line", {
				path: `${archivePath}:nested/receipt.json?q=.items[]:raw:2`,
			});
			expect(textOf(queryLine)).toBe("2\n");
		});

		it("prefers a literal question-mark member over its query-shaped suffix", async () => {
			const literalLine = await tool.execute("archive-literal-query-line", {
				path: `${archivePath}:literal.json?q=.x:2:raw`,
			});
			expect(textOf(literalLine)).toBe("second line");
		});

		it("reports a missing member as missing and non-text members by type", async () => {
			await expect(
				tool.execute("archive-missing-json", { path: `${archivePath}:missing.json?q=.x` }),
			).rejects.toThrow(/missing\.json.*not found inside archive/);
			for (const member of ["nested", "binary.bin", "sample.pdf"]) {
				await expect(tool.execute("archive-query-type", { path: `${archivePath}:${member}?q=.` })).rejects.toThrow(
					"JSON selectors require a text archive member",
				);
			}
		});

		it("queries a single-stream gzip JSON file and applies trailing line selectors", async () => {
			const gzPath = path.join(dir, "example.json.gz");
			await Bun.write(gzPath, Bun.gzipSync(Buffer.from(JSON.stringify({ ok: true, items: [1, 2, 3] }))));
			expect(textOf(await tool.execute("gzip-query", { path: `${gzPath}?q=.ok` }))).toBe("true");
			expect(textOf(await tool.execute("gzip-member-query", { path: `${gzPath}:example.json?q=.ok` }))).toBe("true");
			expect(textOf(await tool.execute("gzip-query-line", { path: `${gzPath}?q=.items[]:raw:2` }))).toBe("2\n");
			expect(
				textOf(await tool.execute("gzip-compact-query-line", { path: `${gzPath}?q=.items[]&compact=true:raw:2` })),
			).toBe("2\n");
		});

		it("rejects JSON queries on gzip-compressed tar archives even with one member", async () => {
			const oneTarGz = path.join(dir, "one.gz");
			await writeArchive(oneTarGz, "tar.gz", [["unrelated.json", '{"ok":true}']]);
			const twoTarGz = path.join(dir, "two.gz");
			await writeArchive(twoTarGz, "tar.gz", [
				["a.json", '{"ok":true}'],
				["b.json", '{"ok":false}'],
			]);
			for (const tarGzPath of [oneTarGz, twoTarGz]) {
				await expect(tool.execute("tar-gz-query", { path: `${tarGzPath}?q=.ok` })).rejects.toThrow(
					"JSON selectors require a text archive member, not a directory.",
				);
			}
		});

		it("does not treat non-selector .gz? suffixes as archives on read", async () => {
			const gzPath = path.join(dir, "report.gz");
			await Bun.write(gzPath, Bun.gzipSync(Buffer.from('{"ok":true}')));
			await expect(tool.execute("gz-download-param", { path: `${gzPath}?download=1` })).rejects.toThrow(
				/ENOENT|not found/i,
			);
		});

		it.skipIf(process.platform === "win32")(
			"writes literal POSIX .gz? filenames instead of rejecting them as empty archive members",
			async () => {
				const literalPath = path.join(dir, "report.gz?download=1");
				await writeTool.execute("write-literal-gz-query", { path: literalPath, content: "literal payload\n" });
				expect(await Bun.file(literalPath).text()).toBe("literal payload\n");
			},
		);
	});

	it("preserves JSON queries on plain-text files whose extension overlaps an archive format", async () => {
		const textA = path.join(dir, "config.json.a");
		await Bun.write(textA, '{"ok":true}');
		expect(textOf(await tool.execute("json-dot-a", { path: `${textA}?q=.ok` }))).toBe("true");

		const textLib = path.join(dir, "config.json.lib");
		await Bun.write(textLib, '{"ok":true}');
		expect(textOf(await tool.execute("json-dot-lib", { path: `${textLib}?q=.ok` }))).toBe("true");
	});

	it("queries a located skill file while preserving its internal source identity", async () => {
		const filePath = path.join(dir, "SKILL.md");
		await Bun.write(filePath, "---\nname: selector\ndescription: JSON selector fixture\n---\nBody\n");
		await Bun.write(path.join(dir, "config.json"), '{"label":"paper receipt","items":[1,2,3]}');
		const skillReader = new ReadTool(
			toolSession(dir, {
				skills: [
					{ name: "selector", description: "JSON selector fixture", filePath, baseDir: dir, source: "project" },
				],
			}),
		);
		const uri = "skill://selector/config.json?q=.label&raw=true";
		const result = await skillReader.execute("skill-json", { path: `${uri}:raw` });
		expect(textOf(result).trim()).toBe("paper receipt");
		expect(result.details?.meta?.source).toEqual({ type: "internal", value: uri });
	});

	it("queries a local URL backup while preserving its internal source identity", async () => {
		const options = { getArtifactsDir: () => dir, getSessionId: () => "backup-query" };
		await Bun.write(resolveLocalUrlToPath("local://config.json.bak", options), '{"ok":true}');
		const locatedTool = new ReadTool(
			toolSession(dir, {
				getSessionSpawns: () => "*",
				localProtocolOptions: options,
			}),
		);
		const uri = "local://config.json.bak?q=.ok";
		const result = await locatedTool.execute("local-backup", { path: uri });
		expect(textOf(result)).toBe("true");
		expect(result.details?.meta?.source).toEqual({ type: "internal", value: uri });
		// Like a plain file, an unrelated key does not turn the selector off.
		const extra = await locatedTool.execute("local-backup-extra-key", { path: `${uri}&note=1` });
		expect(textOf(extra)).toBe("true");

		if (process.platform !== "win32") {
			const literalUri = "local://literal.json%3Fq=.ok";
			await Bun.write(resolveLocalUrlToPath("local://literal.json", options), '{"ok":false}');
			await Bun.write(resolveLocalUrlToPath(literalUri, options), "literal local question-mark file\n");
			expect(textOf(await locatedTool.execute("local-literal-question", { path: literalUri }))).toContain(
				"literal local question-mark file",
			);
		}
	});
});
