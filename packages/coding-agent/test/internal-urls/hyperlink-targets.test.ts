import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getDocFilenames, getDocsDiskRoot, getEmbeddedDoc } from "@oh-my-pi/pi-coding-agent/internal-urls/docs-index";
import { resolveMarkdownLinkHrefs } from "@oh-my-pi/pi-coding-agent/internal-urls/hyperlink-targets";
import type { ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { refreshAssistantMessageLinkTargets } from "@oh-my-pi/pi-coding-agent/session/transcript/link-targets";
import { rewriteLinkDestinations } from "../../src/ui/transcript/messages/links";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/**
 * The local targets of the links an assistant reply authored in `text`, through the
 * transcript's own extraction (`refreshAssistantMessageLinkTargets`) and resolution.
 */
async function replyLinkTargets(text: string, options?: ResolveContext): Promise<ReadonlyMap<string, string>> {
	const message = { role: "assistant", content: [{ type: "text", text }] } as unknown as AssistantMessage;
	return refreshAssistantMessageLinkTargets(
		{ viewSession: {}, resolveAssistantMessageLinkHrefs: hrefs => resolveMarkdownLinkHrefs(hrefs, options) },
		[message],
	);
}

/** `text` as the assistant message renders it: resolved destinations swapped in. */
function linked(text: string, targets: ReadonlyMap<string, string>): string {
	return rewriteLinkDestinations(text, href => targets.get(href));
}

/**
 * The cached copy rewrites corpus-relative destinations to their targets'
 * cached paths, so it equals the embedded body everywhere else: stripping
 * destinations must leave identical text, non-corpus destinations must be
 * unchanged, and each rewritten destination must resolve to an existing
 * cached file inside the cache, anchor preserved.
 */
async function expectCachedMatchesEmbedded(docPath: string, cachedPath: string, cacheDir: string): Promise<void> {
	const cached = await Bun.file(cachedPath).text();
	const embedded = (await getEmbeddedDoc(docPath))!;
	const stripDestinations = (text: string) => text.replace(/\]\([^)]*\)/g, "]()");
	expect(stripDestinations(cached)).toBe(stripDestinations(embedded));
	const destinations = (text: string) => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!);
	const embeddedDestinations = destinations(embedded);
	const cachedDestinations = destinations(cached);
	expect(cachedDestinations.length).toBe(embeddedDestinations.length);
	const corpus = new Set(getDocFilenames());
	const realCacheDir = await fs.realpath(cacheDir).catch(() => cacheDir);
	for (let index = 0; index < embeddedDestinations.length; index++) {
		const from = embeddedDestinations[index]!;
		const to = cachedDestinations[index]!;
		const suffixAt = from.search(/[#?]/);
		const fromPath = suffixAt === -1 ? from : from.slice(0, suffixAt);
		const suffix = suffixAt === -1 ? "" : from.slice(suffixAt);
		let decoded = fromPath;
		try {
			decoded = decodeURIComponent(fromPath);
		} catch {
			expect(to).toBe(from);
			continue;
		}
		const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(docPath), decoded));
		if (
			fromPath.length === 0 ||
			fromPath.startsWith("/") ||
			/^[a-z][a-z0-9+.-]*:/i.test(fromPath) ||
			!corpus.has(normalized)
		) {
			expect(to).toBe(from);
			continue;
		}
		expect(to).not.toBe(from);
		expect(to.endsWith(suffix)).toBe(true);
		const resolved = path.resolve(path.dirname(cachedPath), to.split(/[#?]/)[0]!);
		expect(path.relative(realCacheDir, resolved).startsWith("..")).toBe(false);
		expect(await Bun.file(resolved).exists()).toBe(true);
		expect(path.basename(resolved)).toBe(path.posix.basename(normalized));
	}
}

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

describe("InternalUrlRouter.locateSync", () => {
	// The "no session options" contract below asserts on process-global state
	// (AgentRegistry main session, LocalProtocolHandler override) that sibling
	// test files in the same worker may have populated. Pin the premise
	// explicitly so the test is full-suite safe, not just file-local safe.
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
	});

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
	});

	it("returns undefined for non-internal URLs", () => {
		const router = InternalUrlRouter.instance();
		expect(router.locateSync("/abs/path/file.ts")).toBeUndefined();
		expect(router.locateSync("relative/path.ts")).toBeUndefined();
		expect(router.locateSync("https://example.com/foo")).toBeUndefined();
	});

	it("returns undefined when local:// resolution has no session options", () => {
		// No AgentRegistry main session in this unit test, no override installed.
		expect(InternalUrlRouter.instance().locateSync("local://foo.md")).toBeUndefined();
	});

	it("swallows errors from malformed URLs", () => {
		// Malformed input should not throw, just return undefined.
		expect(InternalUrlRouter.instance().locateSync("local://%ZZ")).toBeUndefined();
	});
});

describe("resource links in assistant replies", () => {
	let tempDir: string;
	let docsCacheDir: string;
	let originalDocsCacheDir: string | undefined;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-markdown-links-"));
		docsCacheDir = path.join(tempDir, "docs-cache");
		originalDocsCacheDir = process.env.OMP_DOCS_CACHE_DIR;
		process.env.OMP_DOCS_CACHE_DIR = docsCacheDir;
	});

	afterEach(async () => {
		if (originalDocsCacheDir === undefined) delete process.env.OMP_DOCS_CACHE_DIR;
		else process.env.OMP_DOCS_CACHE_DIR = originalDocsCacheDir;
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("expands labeled, reference, and table links to real local and spill files", async () => {
		const localFile = path.join(tempDir, "local", "reviewed findings#.json");
		const artifactFile = path.join(tempDir, "local", "42.log");
		await Bun.write(localFile, '{"reviewed":true}');
		await Bun.write(artifactFile, "artifact output");
		const href = "local://reviewed%20findings%23.json";
		const text = [
			`[Reviewed findings](${href})`,
			"",
			"| Report |",
			"| --- |",
			"| [Artifact][output] |",
			"",
			"[output]: local://42.log",
		].join("\n");
		const targets = await replyLinkTargets(text, { localProtocolOptions: { getArtifactsDir: () => tempDir } });
		const localUri = url.pathToFileURL(await fs.realpath(localFile)).href;
		const artifactUri = url.pathToFileURL(await fs.realpath(artifactFile)).href;
		expect(Object.fromEntries(targets)).toEqual({ [href]: localUri, "local://42.log": artifactUri });
		const rendered = linked(text, targets);
		expect(rendered).toContain(`[Reviewed findings](${localUri})`);
		expect(rendered).toContain(`[output]: ${artifactUri}`);
	});

	it("links file:line chips to their file, leaving a missing file unlinked", async () => {
		const file = path.join(tempDir, "src", "a.ts");
		await Bun.write(file, "export const value = 1;");
		const text = "Fixed `src/a.ts:42` and src/a.ts:7:2, not src/missing.ts:3.";
		const targets = await replyLinkTargets(text, { cwd: tempDir });
		// The plain `file:` URI drops the line: it stays in the chip's label.
		const fileUri = url.pathToFileURL(file).href;
		expect(Object.fromEntries(targets)).toEqual({ "src/a.ts:42": fileUri, "src/a.ts:7:2": fileUri });
	});

	it("links an embedded omp:// doc to its materialized cache copy", async () => {
		const text = "[Harness docs](omp://tui.md)";
		const targets = await replyLinkTargets(text);
		const fileUri = targets.get("omp://tui.md");
		expect(fileUri).toBeString();
		const cachedPath = url.fileURLToPath(fileUri!);
		expect(path.dirname(path.dirname(cachedPath))).toBe(docsCacheDir);
		expect(path.basename(cachedPath)).toBe("tui.md");
		const cached = await fs.stat(cachedPath);
		expect(cached.isFile()).toBe(true);
		await expectCachedMatchesEmbedded("tui.md", cachedPath, docsCacheDir);
		expect(linked(text, targets)).toBe(`[Harness docs](${fileUri})`);
		const router = InternalUrlRouter.instance();
		const corpusRoot = getDocsDiskRoot();
		expect(router.locateSync("omp://tui.md")).toBe(corpusRoot === null ? undefined : path.join(corpusRoot, "tui.md"));
		expect(router.writeTier("omp://tui.md", undefined, undefined)).toEqual({
			tier: "write",
			policy: "deny",
			reason: "omp:// URLs are read-only",
		});
		const again = await replyLinkTargets(text);
		expect(again.get("omp://tui.md")).toBe(fileUri);
		expect((await fs.stat(cachedPath)).ino).toBe(cached.ino);
	});

	it("links ordinary paths against the session cwd while preserving source anchors", async () => {
		const file = path.join(tempDir, "src", "my file.ts");
		await Bun.write(file, "export const value = 1;");
		const relative = "src/my%20file.ts#L7";
		const absolute = file.replaceAll("\\", "/").replaceAll(" ", "%20");
		const text = `[Source](${relative}) and [Absolute](${absolute}) and [Missing](src/missing.ts) and [Heading](#heading)`;
		const targets = await replyLinkTargets(text, { cwd: tempDir });
		const fileUri = url.pathToFileURL(file).href;
		expect(Object.fromEntries(targets)).toEqual({ [relative]: `${fileUri}#L7`, [absolute]: fileUri });
		expect(linked(text, targets)).toBe(
			`[Source](${fileUri}#L7) and [Absolute](${fileUri}) and [Missing](src/missing.ts) and [Heading](#heading)`,
		);
	});

	it("links omp:// docs to a materialized copy of the embedded doc", async () => {
		const docPath = "tools/read.md";
		const href = `omp://${docPath}`;
		const text = `[read docs](${href}) and [missing docs](omp://no-such-doc.md)`;
		const targets = await replyLinkTargets(text);
		expect([...targets.keys()]).toEqual([href]);
		const fileUri = targets.get(href)!;
		const cachedPath = url.fileURLToPath(fileUri);
		const diskRoot = getDocsDiskRoot();
		expect(InternalUrlRouter.instance().locateSync(href)).toBe(
			diskRoot === null ? undefined : path.join(diskRoot, docPath),
		);
		expect(path.relative(docsCacheDir, cachedPath).split(path.sep)).toEqual([
			expect.stringMatching(/^[\da-f]{16}$/),
			"tools",
			"read.md",
		]);
		await expectCachedMatchesEmbedded(docPath, cachedPath, docsCacheDir);
		expect(linked(text, targets)).toBe(`[read docs](${fileUri}) and [missing docs](omp://no-such-doc.md)`);
	});

	it("stops linking a file once it is deleted", async () => {
		const file = path.join(tempDir, "gone.txt");
		await Bun.write(file, "x");
		const text = "[Gone](gone.txt)";
		expect([...(await resolveMarkdownLinkHrefs(["gone.txt"], { cwd: tempDir })).keys()]).toEqual(["gone.txt"]);
		await fs.rm(file);
		expect([...(await resolveMarkdownLinkHrefs(["gone.txt"], { cwd: tempDir })).keys()]).toEqual([]);
		expect([...(await replyLinkTargets(text, { cwd: tempDir })).keys()]).toEqual([]);
	});

	it("leaves missing, escaping, remote, and non-link destinations unexpanded", async () => {
		await Bun.write(path.join(tempDir, "local", "report.json"), "{}");
		await Bun.write(path.join(tempDir, "outside.json"), "{}");
		await fs.symlink(path.join(tempDir, "outside.json"), path.join(tempDir, "local", "escape.json"));
		const text = [
			"`[code](local://report.json)`",
			"![image](local://report.json)",
			"```md",
			"[fenced](local://report.json)",
			"```",
			"[missing](local://missing.json)",
			"[escape](local://escape.json)",
			"[remote](mcp://server/resource)",
			"[web](https://example.com/report)",
		].join("\n\n");
		const targets = await replyLinkTargets(text, { localProtocolOptions: { getArtifactsDir: () => tempDir } });
		expect([...targets]).toEqual([]);
		expect(linked(text, targets)).toBe(text);
	});

	it("pins identical local links to their calling sessions", async () => {
		const text = "[Report](local://report.json)";
		const outputs: string[] = [];
		for (const session of ["a", "b"]) {
			const artifactsDir = path.join(tempDir, session);
			const file = path.join(artifactsDir, "local", "report.json");
			await Bun.write(file, session);
			const targets = await replyLinkTargets(text, {
				localProtocolOptions: { getArtifactsDir: () => artifactsDir },
			});
			const output = linked(text, targets);
			expect(output).toBe(`[Report](${url.pathToFileURL(await fs.realpath(file)).href})`);
			outputs.push(output);
		}
		expect(outputs[0]).not.toBe(outputs[1]);
	});
});
