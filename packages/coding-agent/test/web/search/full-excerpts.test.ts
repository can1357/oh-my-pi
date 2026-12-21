import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchSource } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const RATE_CARD = `${"| Model | Input | Cached input | Output | ".repeat(8)}| GPT-6.3 Astra | 200 credits | 10 credits | 1,000 credits |`;
const MULTILINE = `# How credit-based pricing works\n\n${"Usage is measured per message or per token. ".repeat(6)}\n\n* Credits per 1M cached input tokens.`;

describe("web_search full excerpts", () => {
	let tmpDir: string;
	let localRoot: string;
	let readDir: string;
	let settings: Settings;
	let authStorage: AuthStorage;
	let artifacts: ArtifactManager;
	let sources: SearchSource[];
	let searches: number;

	const session = () =>
		({
			cwd: tmpDir,
			getSessionFile: () => null,
			localProtocolOptions: { getArtifactsDir: () => readDir, getSessionId: () => "session" },
			getArtifactManager: () => artifacts,
			settings,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, undefined, { settings }),
			sessionManager: { saveArtifact: (text: string) => artifacts.save(text) },
		}) as unknown as ToolSession;
	const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map(b => b.text ?? "").join("");
	const search = async (query: string, context?: AgentToolContext) =>
		textOf(await new WebSearchTool(session()).execute("search", { query }, undefined, undefined, context));
	const read = async (target: string) => textOf(await new ReadTool(session()).execute("read", { path: target }));
	const pointersOf = (text: string) => [...text.matchAll(/^\[(\d+)\] (local:\/\/\S+)$/gm)].map(m => [m[1], m[2]!]);
	const spills = async () => (await fs.readdir(localRoot).catch(() => [])).sort();
	const spillText = async () => Bun.file(path.join(localRoot, (await spills())[0]!)).text();

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "web-search-excerpts-"));
		localRoot = path.join(tmpDir, "local");
		artifacts = new ArtifactManager(localRoot, tmpDir);
		readDir = tmpDir;
		settings = Settings.isolated({ modelRoles: { web: "web/brave" } });
		authStorage = createInMemoryAuthStorage();
		searches = 0;
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue({
			id: "brave",
			label: "Brave",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search: async () => (searches++, { provider: "brave", sources }),
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		authStorage.close();
		await removeWithRetries(tmpDir);
	});

	it("reopens each shortened excerpt of the scoped sources whole through a raw read", async () => {
		sources = [
			{ title: "Codex rate card", url: "https://help.openai.com/rate-card", snippet: RATE_CARD },
			{ title: "At the cap", url: "https://help.openai.com/short", snippet: "x".repeat(240) },
			{ title: "Credit pricing", url: "https://help.openai.com/credits", snippet: MULTILINE },
			{ title: "Off scope", url: "https://elsewhere.example/leak", snippet: `OFF-SCOPE ${RATE_CARD}` },
		];

		const text = await search("site:help.openai.com codex rate card");
		expect(text.slice(0, text.indexOf("local://"))).not.toContain("10 credits");
		const pointers = pointersOf(text);
		expect(pointers.map(([index]) => index)).toEqual(["1", "3"]);
		expect(await read(pointers[0]![1])).toBe(`${RATE_CARD}\n`);
		expect(await read(pointers[1]![1])).toBe(`${MULTILINE}\n`);
		expect(await spills()).toHaveLength(1);
		expect(await spillText()).not.toMatch(/OFF-SCOPE|elsewhere/);
	});

	it("saves nothing when no excerpt was cut or read resolves local:// to another root", async () => {
		sources = [{ title: "Short", url: "https://example.com/a", snippet: "Fits under the cap." }];
		expect(await search("short")).not.toContain("local://");

		readDir = path.join(tmpDir, "host");
		sources = [{ title: "Codex rate card", url: "https://help.openai.com/rate-card", snippet: RATE_CARD }];
		expect(await search("codex rate card")).not.toContain("local://");
		expect(await spills()).toEqual([]);
	});

	it("returns the search result unchanged when the spill cannot be saved", async () => {
		sources = [{ title: "Codex rate card", url: "https://help.openai.com/rate-card", snippet: RATE_CARD }];
		const before = await search("codex rate card");
		vi.spyOn(artifacts, "save").mockRejectedValue(new Error("ENOSPC"));

		expect(await search("codex rate card")).toBe(before.slice(0, before.lastIndexOf("\n\n")));
		expect(searches).toBe(2);
		expect(await spills()).toHaveLength(1);
	});

	it("redacts session secrets before saving and keeps the ranges aligned", async () => {
		const secret = "sk-live-0123456789";
		sources = [
			{ title: "Leaky", url: "https://example.com/leak", snippet: `${secret}\n${RATE_CARD}` },
			{ title: "Second", url: "https://example.com/second", snippet: MULTILINE },
		];
		const sanitizeText = (text: string) => text.replaceAll(`${secret}\n`, "#SECRET# ");

		const context = { toolSecrets: { sanitizeText } } as unknown as AgentToolContext;
		const pointers = pointersOf(await search("leak", context));
		expect(await spillText()).not.toContain(secret);
		expect(await read(pointers[0]![1])).toBe(`#SECRET# ${RATE_CARD}\n`);
		expect(await read(pointers[1]![1])).toBe(`${MULTILINE}\n`);
	});
});
