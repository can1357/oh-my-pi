import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createRoot, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import {
	arbitrateMentions,
	ChatMentionSource,
	FilesMentionSource,
	MATCH_TIER,
	IntegrationsMentionSource,
	SshMentionSource,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
	type MentionSourceMeta,
	type MentionSourceResult,
	parseMentionQuery,
	UnifiedMentionEngine,
} from "../../src/autocomplete/mentions";
import { type MentionMesh, PeerMentions } from "../../src/autocomplete/mentions/sources/agents";
import { GithubMentionPart } from "../../src/autocomplete/mentions/sources/forge";
import type { SlashCommand } from "../../src/autocomplete/autocomplete";
import { createPromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import * as ghCommon from "../../src/tools/gh-common";
import * as keybindingsModule from "../../src/config/keybindings/keybindings";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import type { MeshPeer } from "../../src/irc/mesh-protocol";
import * as sessionIndex from "../../src/session/session-index";
import * as sessionPaths from "../../src/session/session-paths";
import * as githubCache from "../../src/tools/github-cache";
import { Composer } from "../../src/ui/composer/composer";
import { key, sendKey } from "../ui/composer/harness";

type Category = MentionItem["category"];

function fakeItem(
	category: Category,
	id: string,
	label: string,
	tier: MatchTier,
	extra?: Partial<MentionItem>,
): MentionItem {
	return {
		category,
		tier,
		value: id,
		insertText: id,
		appendSpace: true,
		label,
		pickerItem: { id: `${category}:${id}`, label },
		...extra,
	};
}

/** A source result over `items`: best tier and total derived from them unless overridden. */
function res(category: Category, items: MentionItem[], extra?: Partial<MentionSourceResult>): MentionSourceResult {
	const bestTier = items.reduce<MatchTier>((best, item) => (item.tier < best ? item.tier : best), MATCH_TIER.None);
	return { category, items, bestTier, total: items.length, available: true, ...extra };
}

/** A synchronous source that always answers `items`. */
function staticSource(
	id: Category,
	label: string,
	items: MentionItem[],
	extra?: Partial<MentionSourceResult>,
): MentionSource {
	return { id, label, querySync: () => res(id, items, extra) };
}

const opusEffort = (supported: Effort[]) => ({
	modelEffort: {
		selector: "anthropic/claude-opus-4-6",
		displayName: "Claude Opus 4.6",
		supported,
		selected: "auto" as const,
		provider: "anthropic",
	},
});
const ask = (text: string): MentionQuery => parseMentionQuery(text)!;
const inserts = (r: { items: readonly MentionItem[] } | null | undefined) => r?.items.map(item => item.insertText);
const signal = () => new AbortController().signal;

/**
 * Runs `body` against a session bucket holding one header-only transcript per entry of
 * `sessions`, with only the `indexed` ones in the title index.
 */
async function withSessionBucket(
	sessions: readonly { id: string; title: string; indexed?: boolean }[],
	body: (cwd: string) => Promise<void>,
): Promise<void> {
	const temp = TempDir.createSync("pi-session-mentions-");
	const cwd = temp.path();
	const titles = new Map(sessions.filter(s => s.indexed).map((s): [string, string] => [s.id, s.title]));
	const spies = [
		spyOn(sessionPaths, "sessionDirForCwd").mockReturnValue(cwd),
		spyOn(sessionIndex, "listSessionTitles").mockReturnValue(titles),
		spyOn(sessionIndex, "recordSessionTitles").mockImplementation(() => {}),
	];
	try {
		const timestamp = "2026-06-27T00:00:00.000Z";
		for (const { id, title } of sessions) {
			await Bun.write(
				path.join(cwd, `2026-06-27T00-00-00-000Z_${id}.jsonl`),
				`${JSON.stringify({ type: "session", id, cwd, title, timestamp })}\n`,
			);
		}
		await body(cwd);
	} finally {
		for (const spy of spies) spy.mockRestore();
		await temp.remove();
	}
}

it("lists cross-project peers before indexed and unindexed history, even when history matches better", async () => {
	const indexed = "01900000-0000-7000-8000-000000000001";
	const unindexed = "01900000-0000-7000-8000-000000000002";
	await withSessionBucket(
		[
			{ id: indexed, title: "Indexed session", indexed: true },
			{ id: unindexed, title: "Unindexed session" },
		],
		async cwd => {
			const other: MeshPeer = {
				pid: 4812,
				project: "/work/other",
				title: "Reindexed",
				sessionFile: null,
				status: "idle",
				agents: [],
			};
			const source = new ChatMentionSource({
				getCwd: () => cwd,
				mesh: () => ({ project: cwd, peers: ({ allProjects } = {}) => (allProjects ? [other] : []) }),
			});
			await source.warm();
			const query = ask("@chat:Indexed");
			expect(inserts(source.querySync(query))).toEqual(["agent://4812", `session://${indexed}`]);
			expect(inserts(await source.queryAsync(query, signal()))).toEqual([
				"agent://4812",
				`session://${indexed}`,
				`session://${unindexed}`,
			]);
			expect(inserts(source.querySync(ask("@chat:Unindexed")))).toEqual([`session://${unindexed}`]);
		},
	);
});

it("lists a live peer's session once, as the peer, and as history again once the peer is not listed", async () => {
	const id = "01900000-0000-7000-8000-000000000003";
	await withSessionBucket([{ id, title: "PROF: Investigate slowness", indexed: true }], async cwd => {
		const peer: MeshPeer = {
			pid: 5150,
			project: cwd,
			title: "PROF: Investigate slowness",
			sessionId: id,
			sessionFile: null,
			status: "running",
			agents: [],
		};
		const source = new ChatMentionSource({ getCwd: () => cwd, mesh: () => ({ project: cwd, peers: () => [peer] }) });
		await source.warm();
		const query = ask("@PROF");
		expect(inserts(source.querySync(query))).toEqual(["agent://5150"]);
		expect(inserts(await source.queryAsync(query, signal()))).toEqual(["agent://5150"]);
		// A plain `@` lists only running and idle peers: a parked one's session stays reachable as history.
		peer.status = "parked";
		expect(inserts(source.querySync(query))).toEqual([`session://${id}`]);
	});
});

describe("parseMentionQuery", () => {
	const hints = {
		isKnownProvider: (head: string) => head === "anthropic",
		isKnownDir: (head: string) => head === "src",
	};

	it.each<[string, Partial<MentionQuery>]>([
		["ask @", { trigger: "@", prefix: "@", query: "" }],
		[
			"ask ^opus:h",
			{
				trigger: "^",
				prefix: "^opus:h",
				query: "opus",
				syntaxLock: "models",
				modelSuffix: { typed: "h", literal: "opus:h" },
			},
		],
		[
			"ask ^opus:high:f",
			{
				query: "opus",
				modelSuffix: { typed: "f", fixed: { kind: "effort", effort: Effort.High }, literal: "opus:high:f" },
			},
		],
		["ask ^qwen3:8b:fa", { query: "qwen3:8b", modelSuffix: { typed: "fa", literal: "qwen3:8b:fa" } }],
		["see #3164", { trigger: "#", prefix: "#3164", query: "3164", syntaxLock: "vcs", subKind: "github" }],
		["see pr #42", { trigger: "#", prefix: "pr #42", query: "42", syntaxLock: "vcs", subKind: "pr" }],
		["@chat:auth", { syntaxLock: "chat", query: "auth" }],
		["@m:opus:high", { syntaxLock: "models", query: "opus", modelSuffix: { typed: "high", literal: "opus:high" } }],
		["@git:main", { syntaxLock: "vcs", query: "main" }],
		["@git:branch:feat/x", { syntaxLock: "vcs", subKind: "branch", query: "feat/x" }],
		["@git:diff:", { syntaxLock: "vcs", subKind: "diff", query: "" }],
		["@git:pr:opus", { syntaxLock: "vcs", subKind: "pr", query: "opus" }],
		["@git:#12", { syntaxLock: "vcs", subKind: "github", query: "12" }],
		["@#99", { syntaxLock: "vcs", subKind: "github", query: "99" }],
		["@int:notes", { syntaxLock: "integrations", query: "notes" }],
		["@ssh:prod", { syntaxLock: "ssh", query: "prod" }],
		["@s:", { syntaxLock: "secrets", query: "" }],
		["see (@S:Demo", { prefix: "@S:Demo", syntaxLock: "secrets", query: "Demo" }],
		['@"folder @s:demo', { syntaxLock: "files", query: "folder @s:demo" }],
		["@composer.tsx:42-80", { syntaxLock: "files", query: "composer.tsx", fileLineSuffix: ":42-80" }],
		["@a1b2c3d", { syntaxLock: "vcs", query: "a1b2c3d" }],
		["@./x", { syntaxLock: "files", query: "./x" }],
	])("parses %p", (text, expected) => {
		expect(parseMentionQuery(text)).toMatchObject(expected);
	});

	it("leaves removed or unknown tokens unlocked, disambiguates slashes by hints, and ignores prose", () => {
		// `@pr:`/`@iss:` moved into Git; `@f:` gave way to path syntax.
		for (const text of ["ask @", "@p2p:auth", "@ses:auth", "@pr:", "@iss:", "@f:"])
			expect(parseMentionQuery(text)?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("@anthropic/opus", hints)?.syntaxLock).toBe("models");
		expect(parseMentionQuery("@src/ui", hints)?.syntaxLock).toBe("files");
		expect(parseMentionQuery("@feat/auth", hints)?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("user@example.com")).toBeNull();
		expect(parseMentionQuery("just typing prose")).toBeNull();
	});
});

describe("arbitrateMentions (Intent Arbiter & Anti-Noise Budgeting)", () => {
	const metas: MentionSourceMeta[] = [
		{ id: "files", label: "Files" },
		{ id: "models", label: "Models" },
		{ id: "chat", label: "Chat" },
		{ id: "vcs", label: "Git" },
		{ id: "integrations", label: "Integrations" },
		{ id: "ssh", label: "SSH" },
		{ id: "secrets", label: "Secrets" },
	];

	it("lists what Files predicts on a bare @ without locking it, beside every registered scope", () => {
		const files = Array.from({ length: 50 }, (_, i) => fakeItem("files", `@f${i}.ts`, `f${i}.ts`, MATCH_TIER.Medium));
		const models = Array.from({ length: 20 }, (_, i) =>
			fakeItem("models", `^m/${i}`, `Model ${i}`, MATCH_TIER.Medium),
		);
		const out = arbitrateMentions(
			{ trigger: "@", prefix: "@", query: "", rawBody: "" },
			[
				res("files", files, { total: 150 }),
				res("models", models),
				res("chat", [fakeItem("chat", "session://abc", "Auth debug", MATCH_TIER.Medium)]),
				res("vcs", [], { available: false }),
			],
			metas,
		);
		expect(inserts(out)).toEqual(files.map(item => item.insertText));
		expect(out.palette.scope).toBeUndefined();
		expect(out.palette.lockedScope).toBeUndefined();
		// Ids, labels and icons in Tab order, a count only for 1..99 matches.
		expect(out.palette.scopes).toEqual([
			{ id: "files", label: "Files", icon: "file" },
			{ id: "models", label: "Models", icon: "cpu", count: 20 },
			{ id: "chat", label: "Chat", icon: "message", count: 1 },
			{ id: "git", label: "Git", icon: "git-branch" },
			{ id: "integrations", label: "Integrations", icon: "link" },
			{ id: "ssh", label: "SSH", icon: "host" },
			{ id: "secrets", label: "Secrets", icon: "lock" },
		]);
	});

	it("reports the scope a mention's syntax names and what is typed after the scope token", () => {
		const palette = (text: string, sources = metas) => {
			const { scope, typed } = arbitrateMentions(ask(text), [], sources).palette;
			return { scope, typed };
		};
		expect(palette("@m:opus:high")).toEqual({ scope: "models", typed: "opus:high" });
		expect(palette("@git:branch:feat")).toEqual({ scope: "git", typed: "branch:feat" });
		expect(palette("@./src")).toEqual({ scope: "files", typed: "./src" });
		expect(palette("^opus:h")).toEqual({ scope: "models", typed: "opus:h" });
		expect(palette("see #3164")).toEqual({ scope: "git", typed: "3164" });
		expect(palette("see issue #42")).toEqual({ scope: "git", typed: "42" });
		expect(palette("@s:demo")).toEqual({ scope: "secrets", typed: "demo" });
		// A category without a registered source has no scope to light.
		expect(palette("^opus", [{ id: "files", label: "Files" }])).toEqual({ scope: undefined, typed: "opus" });

		// Every GitHub reference narrows the same Git scope, which shows the merged match count.
		const git = res("vcs", [fakeItem("vcs", "pr://7", "#7", MATCH_TIER.Medium)], { total: 7 });
		for (const text of ["@git:", "@#7", "@git:#7"]) {
			const { scope, scopes } = arbitrateMentions(ask(text), [git], metas).palette;
			expect({ scope, count: scopes.find(view => view.id === "git")?.count }).toEqual({ scope: "git", count: 7 });
		}
	});

	it("advertises the saved secret shortcut only when the Secrets source is enabled", () => {
		const query = ask("@s");
		const available = arbitrateMentions(query, [res("secrets", [])], metas);
		expect(available.items).toMatchObject([
			{ insertText: "@s:", description: "Tag a saved secret", isNamespaceShortcut: true },
		]);

		const unavailable = arbitrateMentions(query, [res("secrets", [], { available: false })], metas);
		expect(unavailable.items).toEqual([]);
		expect(unavailable.palette.scopes.map(scope => scope.id)).not.toContain("secrets");
	});

	it("suppresses weak cross-category noise and auto-focuses a clear winner", () => {
		const out = arbitrateMentions(
			{ trigger: "@", prefix: "@opus", query: "opus", rawBody: "opus" },
			[
				res("models", [
					fakeItem("models", "^anthropic/claude-opus-4-6", "Claude Opus 4.6", MATCH_TIER.Strong),
					fakeItem("models", "^anthropic/claude-opus-4-5", "Claude Opus 4.5", MATCH_TIER.Strong),
				]),
				res("files", [fakeItem("files", "@src/policy/utils/state.ts", "state.ts", MATCH_TIER.Weak)]),
			],
			metas,
		);
		expect(out.items.map(i => i.category)).toEqual(["models", "models"]);
		expect(out.palette.lockedScope).toBe("models");
		expect(out.palette.scope).toBeUndefined();
	});

	it("keeps Files on top when tied with another strong category", () => {
		const out = arbitrateMentions(
			{ trigger: "@", prefix: "@main", query: "main", rawBody: "main" },
			[
				res("vcs", [fakeItem("vcs", "git://branch/main", "main", MATCH_TIER.Exact)]),
				res("files", [fakeItem("files", "@src/main.ts", "main.ts", MATCH_TIER.Exact)]),
			],
			metas,
		);
		expect(out.items.map(i => i.category)).toEqual(["files", "vcs"]);
		expect(out.palette.lockedScope).toBeUndefined();
	});
});

it("FilesMentionSource lists every entry of a directory a path names, past a search's depth", async () => {
	const temp = TempDir.createSync("pi-file-mentions-");
	try {
		const names = Array.from({ length: 40 }, (_, i) => `d${String(i).padStart(2, "0")}`);
		for (const name of names) fs.mkdirSync(path.join(temp.path(), "crates", name), { recursive: true });
		const query = parseMentionQuery("@crates/", { isKnownDir: head => head === "crates" })!;
		const listed = await new FilesMentionSource({ getBasePath: () => temp.path() }).queryAsync(
			query,
			signal(),
			() => {},
		);
		const out = arbitrateMentions(query, [listed!], [{ id: "files", label: "Files" }]);
		expect(out.items.map(item => item.label)).toEqual(names.map(name => `${name}/`));
	} finally {
		await temp.remove();
	}
});

describe("PeerMentions", () => {
	const longTitle = "COMMIT: Very long session title that would truncate away subagent names";
	const peers: MeshPeer[] = [
		{
			pid: 4812,
			project: "/work/app",
			title: longTitle,
			sessionFile: null,
			status: "idle",
			agents: [
				{ id: "WorkerA", status: "running", sessionFile: "/tmp/worker-a.jsonl" },
				{ id: "ParkedOld", status: "parked", sessionFile: "/tmp/parked.jsonl" },
			],
		},
		{ pid: 7001, project: "/work/stencil", title: "MENT", sessionFile: null, status: "running", agents: [] },
		{ pid: 7100, project: "/work/stencil", title: "Gone", sessionFile: null, status: "parked", agents: [] },
	];
	const mesh: MentionMesh = {
		project: "/work/app",
		peers: options => (options?.allProjects ? peers : peers.filter(peer => peer.project === "/work/app")),
	};
	const source = new PeerMentions({ mesh: () => mesh });

	it("lists only this project's live peer sessions (never subagents) on plain @, every project's in @chat:", () => {
		const all = source.querySync({ trigger: "@", prefix: "@", query: "", rawBody: "" });
		expect(inserts(all)).toEqual(["agent://4812"]);
		expect(all.items[0]!.label).toBe(longTitle);
		expect(all.items[0]!.pickerItem.badges?.some(b => b.text === "peer")).toBe(true);

		const locked = source.querySync(ask("@chat:"));
		expect(inserts(locked)).toEqual(["agent://4812", "agent://7001", "agent://7100"]);
		expect(locked.items[1]!.pickerItem.facts?.right).toBe("stencil · pid 7001");
	});

	it("finds live peers of every project by title once a query is typed", () => {
		expect(inserts(source.querySync(ask("@ment")))).toEqual(["agent://7001"]);
		expect(inserts(source.querySync(ask("@gone")))).toEqual([]);
	});
});

describe("GithubMentionPart (the GitHub half of Git)", () => {
	afterEach(() => vi.restoreAllMocks());

	it("identifies a known number's kind from the prefetched index and narrows @git:pr:/@git:issue:", async () => {
		vi.spyOn(vcs, "git").mockReturnValue({ info: () => ({}) } as never);
		vi.spyOn(ghCommon, "tryResolveCurrentRepo").mockResolvedValue("owner/repo");
		vi.spyOn(githubCache, "resolveGithubCacheAuthKey").mockReturnValue("key");
		vi.spyOn(githubCache, "readForgeIndexSync").mockReturnValue([
			{
				kind: "issue",
				number: 12,
				title: "Crash on resume",
				state: "open",
				author: "tester",
				updatedAt: "",
				fetchedAt: 0,
			},
		]);
		const part = new GithubMentionPart(() => "/repo");
		// One async pass resolves the repo and reads the index; sync queries are deterministic after.
		await part.queryAsync(ask("@git:#12"), signal(), () => {});
		expect(inserts(part.querySync(ask("@git:#12")))).toEqual(["issue://12"]);
		// Unknown to the index: both kinds stay candidates.
		expect(inserts(part.querySync(ask("@git:#99")))).toEqual(["pr://99", "issue://99"]);
		expect(inserts(part.querySync(ask("@git:pr:")))).toEqual([]);
		expect(inserts(part.querySync(ask("@git:issue:")))).toEqual(["issue://12"]);
	});
});

describe("IntegrationsMentionSource & SshMentionSource", () => {
	it("lists mentionable preludes, then concrete MCP resources (not templates), loading unloaded catalogs async", async () => {
		const catalogs = new Map<string, { resources: { uri: string; name: string }[]; templates: never[] }>([
			["notes", { resources: [{ uri: "test://notes/today", name: "Today" }], templates: [] }],
		]);
		const ensured: string[] = [];
		const manager = {
			getConnectedServers: () => ["notes", "ibkr"],
			getServerResources: (name: string) => catalogs.get(name),
			ensureServerResources: async (name: string) => {
				ensured.push(name);
				catalogs.set(name, {
					resources: [{ uri: "ibkr://portfolio/positions", name: "Positions" }],
					templates: [],
				});
			},
		};
		const source = new IntegrationsMentionSource({ manager: () => manager as never });
		const sync = source.querySync(ask("@int:"));
		expect(inserts(sync)).toEqual([
			"help://eval/computer",
			"help://eval/browser",
			"help://eval/media",
			"mcp://test://notes/today",
		]);
		expect(sync.loading).toBe(true);
		const final = await source.queryAsync(ask("@int:"), signal(), () => {});
		expect(ensured).toEqual(["ibkr"]);
		expect(inserts(final)).toEqual([
			"help://eval/computer",
			"help://eval/browser",
			"help://eval/media",
			"mcp://test://notes/today",
			"mcp://ibkr://portfolio/positions",
		]);
		// Unlocked `@`: only strong label/uri matches surface, never fuzzy noise.
		expect(source.querySync(ask("@pos")).items.map(i => i.label)).toEqual(["Positions"]);
		expect(source.querySync(ask("@tsn")).items).toEqual([]);
	});

	it("offers computer use on a bare @computer even without MCP", () => {
		const source = new IntegrationsMentionSource({ manager: () => undefined });
		const result = source.querySync(ask("@computer"));
		expect(inserts(result)).toEqual(["help://eval/computer"]);
		expect(result.bestTier).toBe(MATCH_TIER.Exact);
		expect(inserts(source.querySync(ask("@int:use")))).toEqual(["help://eval/computer", "help://eval/browser"]);
	});

	it("ranks configured SSH hosts and inserts ssh://<host>/", async () => {
		const source = new SshMentionSource({
			getCwd: () => "/repo",
			loadHosts: async () =>
				[
					{ name: "prod-db", host: "10.0.0.5", username: "deploy" },
					{ name: "staging", host: "staging.example.com" },
				] as never,
		});
		expect(source.querySync(ask("@ssh:")).loading).toBe(true);
		const loaded = await source.queryAsync(ask("@ssh:"), signal(), () => {});
		expect(inserts(loaded)).toEqual(["ssh://prod-db/", "ssh://staging/"]);
		expect(loaded!.items[0]!.description).toBe("deploy@10.0.0.5");
		expect(source.querySync(ask("@stag")).items.map(i => i.label)).toEqual(["staging"]);
	});
});

describe("UnifiedMentionEngine async streaming", () => {
	it("never dispatches a locked secret query to non-secret sources, even without a Secrets source", async () => {
		const querySync = vi.fn(() => res("files", []));
		const engine = new UnifiedMentionEngine({
			getBasePath: () => process.cwd(),
			sources: [{ id: "files", label: "Files", querySync }],
		});
		const text = "@S:unknown";
		const result = await engine.queryAsync([text], 0, text.length, undefined);
		expect(result?.mention.lockedScope).toBe("secrets");
		expect(result?.items).toEqual([]);
		expect(querySync).not.toHaveBeenCalled();
	});

	it("paints a continued query with the last hits that still match until the async pass refines them", async () => {
		const files: MentionSource = {
			id: "files",
			label: "Files",
			querySync: () =>
				res("files", [fakeItem("files", "@crates/tern/CHANGELOG.md", "CHANGELOG.md", MATCH_TIER.Weak)], {
					loading: true,
				}),
			queryAsync: async () =>
				res("files", [
					fakeItem("files", "@crates/", "crates/", MATCH_TIER.Strong),
					fakeItem("files", "@crate/", "crate/", MATCH_TIER.Strong),
					fakeItem("files", "@crumbs/", "crumbs/", MATCH_TIER.Medium),
				]),
		};
		const engine = new UnifiedMentionEngine({ getBasePath: () => process.cwd(), sources: [files] });
		await engine.queryAsync(["@cr"], 0, 3, undefined);
		const labels = (text: string) => engine.querySync([text], 0, text.length)?.items.map(i => i.label);
		// Typing on narrows what showed; backspacing keeps it until the async pass widens it.
		expect(labels("@cra")).toEqual(["crates/", "crate/"]);
		expect(labels("@cr")).toEqual(["crates/", "crate/"]);
		// An unrelated query has nothing to carry: the sync tier's own rows show.
		expect(labels("@zz")).toEqual(["CHANGELOG.md"]);
	});

	it("returns Tier 0 sync results immediately while slow async source streams later", async () => {
		const slow = Promise.withResolvers<MentionSourceResult>();
		const opus = fakeItem(
			"models",
			"^anthropic/claude-opus-4-6",
			"Claude Opus 4.6",
			MATCH_TIER.Strong,
			opusEffort([Effort.Low, Effort.High]),
		);
		const engine = new UnifiedMentionEngine({
			getBasePath: () => process.cwd(),
			sources: [
				staticSource("models", "Models", [opus]),
				{ ...staticSource("files", "Files", [], { loading: true }), queryAsync: () => slow.promise },
			],
		});
		const syncSnap = engine.querySync(["@op"], 0, 3)!;
		expect(syncSnap.items[0]!.insertText).toBe("^anthropic/claude-opus-4-6");
		expect(syncSnap.hasAsyncPending).toBe(true);
		expect(syncSnap.mention.loading).toBe(true);

		const partials: number[] = [];
		const task = engine.queryAsync(["@op"], 0, 3, undefined, snap => partials.push(snap.items.length));
		slow.resolve(res("files", [fakeItem("files", "@src/op.ts", "op.ts", MATCH_TIER.Exact)]));
		const final = (await task)!;
		expect(final.items.map(i => i.category)).toContain("files");
		expect(final.mention.loading).toBe(false);
		expect(partials.length).toBeGreaterThanOrEqual(1);
	});
});

describe("mention scope bar in Composer", () => {
	afterEach(() => setNativeRenderingForTest(false));

	function findPicker(node: UiNode): UiNode<"picker"> | undefined {
		if (node.kind === "picker") return node as UiNode<"picker">;
		for (const child of node.children()) {
			const hit = findPicker(child);
			if (hit) return hit;
		}
		return undefined;
	}

	const fileSource = staticSource("files", "Files", [
		fakeItem("files", "@src/index.ts", "index.ts", MATCH_TIER.Exact),
	]);
	const modelSource = staticSource("models", "Models", [
		fakeItem(
			"models",
			"^anthropic/claude-opus-4-6",
			"Claude Opus 4.6",
			MATCH_TIER.Exact,
			opusEffort([Effort.Low, Effort.High, Effort.Max]),
		),
	]);
	const chatSource = staticSource("chat", "Chat", [], { available: false });
	/** Predicts with nothing typed and matches nothing once something is. */
	const unmatched = (source: MentionSource): MentionSource => ({
		...source,
		querySync: query => (query.query === "" ? source.querySync(query) : res(source.id, [])),
	});

	/** A composer over `sources`: by default one file, one model with thinking levels, and an empty Chat scope. */
	function mentionComposer(
		sources: readonly MentionSource[] = [fileSource, modelSource, chatSource],
		commands: SlashCommand[] = [],
	) {
		const noop = () => {};
		const provider = createPromptActionAutocompleteProvider({
			commands,
			basePath: process.cwd(),
			unifiedMentions: new UnifiedMentionEngine({ getBasePath: () => process.cwd(), sources }),
			keybindings: KeybindingsManager.inMemory(),
			copyCurrentLine: noop,
			copyPrompt: noop,
			undo: noop,
			moveCursorToMessageEnd: noop,
			moveCursorToMessageStart: noop,
			moveCursorToLineStart: noop,
			moveCursorToLineEnd: noop,
		});
		const composer = new Composer({ autocomplete: provider });
		composer.setRichTextParser({
			resolveModel: selector =>
				selector.startsWith("anthropic/claude-opus-4-6") ? { name: "Claude Opus 4.6", selector } : undefined,
		});
		const env = corpusEnvironment("dark");
		paintNode(env, composer.node, 80);
		const picker = (): TspPickerProps | undefined => findPicker(composer.node)?.props();
		const press = (id: string, raw = "") => composer.handleDraftKey({ id, kind: "press", raw });
		const act = (act: string, value?: string) =>
			bubbleEvent([findPicker(composer.node)!], { type: "action", key: "", act, value, mods: [] });
		return {
			composer,
			picker,
			press,
			type: (text: string) => {
				for (const char of text) sendKey(composer.node, composer.field, key(char));
			},
			retype: (text: string) => {
				composer.setText("");
				for (const char of text) sendKey(composer.node, composer.field, key(char));
			},
			tab: () => press("tab", "\t"),
			shiftTab: () => press("shift+tab", "\x1b[Z"),
			backspace: () => sendKey(composer.node, composer.field, key("\x7f")),
			clear: () => act("clear"),
			click: (scope: string) => act("scope", scope),
			/** The rows painted under the field: the scope strip, then the list. */
			popup: (width = 80) => plainRows(paintNode(env, composer.node, width).rows).slice(2),
			/** The draft, and the scope the open popup reports (`closed` without one). */
			state: () => ({ text: composer.text(), scope: composer.completing() ? picker()?.scope : "closed" }),
		};
	}

	it("predicts files on a bare @, searches every category once typed, and Tab then completes the row", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			const bare = ui.popup();
			for (const label of ["Files", "Models", "Chat"]) expect(bare[0]).toContain(label);
			expect(bare.slice(1).join("\n")).toContain("index.ts");
			expect(bare.join("\n")).not.toContain("Claude Opus 4.6");
			// Too narrow for its labels, the strip keeps a line of glyphs over the same list.
			const narrow = ui.popup(24);
			expect(narrow[0]).not.toContain("Files");
			expect(narrow[0]?.trim()).not.toBe("");
			expect(narrow.slice(1).join("\n")).toContain("index.ts");

			ui.type("i");
			const typed = ui.popup().join("\n");
			expect(typed).toContain("index.ts");
			expect(typed).toContain("Claude Opus 4.6");
			ui.tab();
			expect(ui.composer.text()).toBe("@src/index.ts ");
		});
	});

	it("walks the scopes with Tab and Shift+Tab while nothing is typed, one undo step each", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			expect(ui.state()).toEqual({ text: "@", scope: undefined });
			const steps: [() => void, string, string][] = [
				[ui.tab, "@", "files"], // Files has no token: the `@` itself is pinned to it.
				[ui.tab, "@m:", "models"],
				[ui.tab, "@chat:", "chat"], // A scope that lists nothing stays open.
				[ui.tab, "@", "files"],
				[ui.shiftTab, "@chat:", "chat"],
				[ui.shiftTab, "@m:", "models"],
			];
			for (const [step, text, scope] of steps) {
				step();
				expect(ui.state()).toEqual({ text, scope });
				if (scope === "chat") expect(ui.popup().join("\n")).toContain("No matching mentions");
			}
			ui.composer.undo();
			expect(ui.composer.text()).toBe("@chat:");
			// From no scope, Shift+Tab enters the last.
			ui.retype("@");
			ui.shiftTab();
			expect(ui.state()).toEqual({ text: "@chat:", scope: "chat" });
		});
	});

	it("picks with Tab once a row is highlighted by hand, though nothing is typed", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.press("down", "\x1b[B");
			ui.tab();
			expect(ui.state()).toEqual({ text: "@src/index.ts ", scope: "closed" });
		});
	});

	it("inserts the secret row's structured ephemeral reference, not its visible label or text fallback", () => {
		createRoot(() => {
			const secretAtom = { type: "secret", id: "pasted-opaque", n: 7, ephemeral: true } as const;
			const source = staticSource("secrets", "Secrets", [
				{ ...fakeItem("secrets", "@s:pasted-opaque", "Ephemeral #7", MATCH_TIER.Exact), secretAtom },
			]);
			const ui = mentionComposer([fileSource, source]);
			ui.type("@s:pasted");
			ui.tab();
			expect(ui.composer.richText()).toEqual([secretAtom, " "]);
			expect(ui.composer.chips()).toEqual([]);
		});
	});

	it("completes with Tab inside a scope once something is typed, stepping thinking effort first", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.tab();
			ui.tab();
			ui.type("c");
			expect(ui.composer.text()).toBe("@m:c");
			// A default model mention shows no Thinking bar until Shift+Right opts into a level.
			const painted = ui.popup().join("\n");
			expect(painted).toContain("Claude Opus 4.6");
			expect(painted).not.toContain("Thinking:");
			ui.press("shift+right");
			ui.press("shift+right");
			expect(ui.popup().join("\n")).toContain("Thinking:");
			ui.tab();
			expect(ui.composer.richText()).toEqual([
				expect.objectContaining({ type: "model", selector: "anthropic/claude-opus-4-6:high" }),
				" ",
			]);
		});
	});

	it("shows the Thinking bar immediately for ^ model mentions, defaulting to auto and following each model's supported levels", () => {
		createRoot(() => {
			const models = staticSource("models", "Models", [
				fakeItem(
					"models",
					"^anthropic/claude-opus-4-6",
					"Claude Opus 4.6",
					MATCH_TIER.Exact,
					opusEffort([Effort.Low, Effort.High, Effort.Max]),
				),
				fakeItem("models", "^openai/gpt-5-mini", "GPT-5 Mini", MATCH_TIER.Exact, {
					modelEffort: {
						selector: "openai/gpt-5-mini",
						displayName: "GPT-5 Mini",
						supported: [Effort.Medium, Effort.High],
						selected: "auto",
						provider: "openai",
					},
				}),
				fakeItem("models", "^local/plain", "Plain Model", MATCH_TIER.Exact),
			]);
			const ui = mentionComposer([fileSource, models, chatSource]);
			ui.type("^");

			expect(ui.picker()?.level?.steps).toEqual([
				{ id: "auto", label: "auto" },
				{ id: Effort.Low, label: Effort.Low },
				{ id: Effort.High, label: Effort.High },
				{ id: Effort.Max, label: Effort.Max },
			]);
			expect(ui.picker()?.level?.value).toBe("auto");
			expect(ui.popup().join("\n")).toContain("Thinking: [auto] low high max  ⇥ · ⇧←/→");

			// Tab cycles forward with wraparound; Shift+Tab cycles backward with wraparound.
			ui.tab();
			expect(ui.picker()?.level?.value).toBe(Effort.Low);
			expect(ui.popup().join("\n")).toContain("Thinking: auto [low] high max");
			ui.tab();
			expect(ui.picker()?.level?.value).toBe(Effort.High);
			ui.tab();
			expect(ui.picker()?.level?.value).toBe(Effort.Max);
			ui.tab();
			expect(ui.picker()?.level?.value).toBe("auto");
			expect(ui.popup().join("\n")).toContain("Thinking: [auto] low high max");
			ui.shiftTab();
			expect(ui.picker()?.level?.value).toBe(Effort.Max);
			ui.shiftTab();
			expect(ui.picker()?.level?.value).toBe(Effort.High);

			// Shift+Right/Left still step and keep the bar visible back at auto.
			ui.press("shift+right");
			expect(ui.picker()?.level?.value).toBe(Effort.Max);
			ui.press("shift+left");
			ui.press("shift+left");
			ui.press("shift+left");
			expect(ui.picker()?.level?.value).toBe("auto");
			expect(ui.popup().join("\n")).toContain("Thinking: [auto] low high max");

			// Switching models updates the available levels and resets the override to auto.
			ui.tab();
			expect(ui.picker()?.level?.value).toBe(Effort.Low);
			ui.press("down");
			expect(ui.picker()?.level?.steps).toEqual([
				{ id: "auto", label: "auto" },
				{ id: Effort.Medium, label: Effort.Medium },
				{ id: Effort.High, label: Effort.High },
			]);
			expect(ui.picker()?.level?.value).toBe("auto");
			expect(ui.popup().join("\n")).toContain("Thinking: [auto] medium high");

			// Non-thinking models omit the Thinking bar, and Tab still accepts them.
			ui.press("down");
			expect(ui.picker()?.level).toBeNull();
			expect(ui.popup().join("\n")).not.toContain("Thinking:");
			ui.tab();
			expect(ui.composer.text()).toBe("^local/plain ");

			// Accepting at auto with Enter inserts the bare model selector; choosing an effort tags it.
			ui.retype("^");
			ui.press("enter", "\r");
			expect(ui.composer.richText()).toEqual([
				expect.objectContaining({ type: "model", selector: "anthropic/claude-opus-4-6" }),
				" ",
			]);
			ui.retype("^");
			ui.tab();
			ui.tab();
			ui.press("enter", "\r");
			expect(ui.composer.richText()).toEqual([
				expect.objectContaining({ type: "model", selector: "anthropic/claude-opus-4-6:high" }),
				" ",
			]);
		});
	});

	it("keeps the active effort visible when narrow and honors remapped or unbound tab hints", () => {
		createRoot(() => {
			const models = staticSource("models", "Models", [
				fakeItem(
					"models",
					"^anthropic/claude-opus-4-6",
					"Claude Opus 4.6",
					MATCH_TIER.Exact,
					opusEffort([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]),
				),
			]);
			const ui = mentionComposer([fileSource, models, chatSource]);
			ui.type("^");
			// Shift+Left clamps at auto; Shift+Right clamps at max.
			ui.press("shift+left");
			expect(ui.picker()?.level?.value).toBe("auto");
			ui.shiftTab();
			expect(ui.picker()?.level?.value).toBe(Effort.Max);
			ui.press("shift+right");
			expect(ui.picker()?.level?.value).toBe(Effort.Max);
			// Single-item navigation stays on the same row and keeps its override.
			ui.press("down");
			expect(ui.picker()?.level?.value).toBe(Effort.Max);
			// Narrow terminals keep the active bracketed step and 2-space indent instead of clipping it away.
			const narrow = ui.popup(24).join("\n");
			expect(narrow).toContain("  Thinking: … [max]");
			expect(narrow).not.toContain("⇧←/→");

			// Terminal level hint follows tui.input.tab when remapped or unbound.
			const spy = spyOn(keybindingsModule, "getKeybindings");
			try {
				spy.mockReturnValue(KeybindingsManager.inMemory({ "tui.input.tab": "ctrl+t" }));
				ui.retype("^");
				expect(ui.popup().join("\n")).toContain("⌃T · ⇧←/→");
				spy.mockReturnValue(KeybindingsManager.inMemory({ "tui.input.tab": [] }));
				ui.retype("^");
				const unboundFooter = ui.popup().at(-1) ?? "";
				expect(unboundFooter).toContain("Thinking: [auto]");
				expect(unboundFooter).not.toContain("⇥");
				expect(unboundFooter).toContain("⇧←/→");
			} finally {
				spy.mockRestore();
			}
		});
	});

	it("drops stale overrides on async refresh, isolates cross-row activation, and keeps preview aligned with insertion", async () => {
		await createRoot(async () => {
			let efforts: Effort[] = [Effort.Low, Effort.High, Effort.Max];
			const refresh = Promise.withResolvers<MentionSourceResult | null>();
			const dynamicModels: MentionSource = {
				id: "models",
				label: "Models",
				querySync: query =>
					res("models", [
						fakeItem("models", "^anthropic/claude-opus-4-6", "Claude Opus 4.6", MATCH_TIER.Exact, {
							...opusEffort(efforts),
							...(query.modelSuffix
								? {
										insertText: "^anthropic/claude-opus-4-6:high:fast",
										value: "anthropic/claude-opus-4-6:high:fast",
										modelEffort: {
											selector: "anthropic/claude-opus-4-6",
											displayName: "Claude Opus 4.6",
											supported: efforts,
											selected: Effort.High,
											provider: "anthropic",
											speed: "fast" as const,
										},
									}
								: {}),
						}),
						fakeItem("models", "^openai/gpt-5-mini", "GPT-5 Mini", MATCH_TIER.Exact, {
							modelEffort: {
								selector: "openai/gpt-5-mini",
								displayName: "GPT-5 Mini",
								supported: [Effort.Medium, Effort.High],
								selected: "auto",
								provider: "openai",
							},
						}),
					]),
				queryAsync: () => refresh.promise,
			};
			const ui = mentionComposer([fileSource, dynamicModels, chatSource]);
			ui.type("^");
			ui.shiftTab(); // Max on row 0
			expect(ui.picker()?.level?.value).toBe(Effort.Max);

			// Invalid native level action is ignored; valid action updates override.
			bubbleEvent([findPicker(ui.composer.node)!], {
				type: "action",
				key: "",
				act: "level",
				value: Effort.Medium,
				mods: [],
			});
			expect(ui.picker()?.level?.value).toBe(Effort.Max);

			// Async refresh shrinks supported efforts for the same row value and drops the stale Max override.
			efforts = [Effort.Low, Effort.High];
			refresh.resolve(dynamicModels.querySync(parseMentionQuery("^")!));
			for (let i = 0; i < 100 && ui.picker()?.level?.steps.length === 4; i++) await Promise.resolve();
			expect(ui.picker()?.level?.steps.map(step => step.id)).toEqual(["auto", Effort.Low, Effort.High]);
			expect(ui.picker()?.level?.value).toBe("auto");

			// Direct native activation of another row must not inherit the highlighted row's override.
			ui.tab(); // Low on row 0
			expect(ui.picker()?.level?.value).toBe(Effort.Low);
			bubbleEvent([findPicker(ui.composer.node)!], {
				type: "activate",
				key: "",
				item: "models:^openai/gpt-5-mini",
			});
			expect(ui.composer.text()).toBe("^openai/gpt-5-mini ");

			// Native completion preview follows the overridden selector and auto preserves :fast.
			setNativeRenderingForTest(true);
			ui.retype("^anthropic/claude-opus-4-6:h");
			expect(ui.picker()?.completion).toBe("igh:fast");
			ui.tab(); // High -> Auto
			expect(ui.picker()?.level?.value).toBe("auto");
			expect(ui.picker()?.completion).toBeUndefined();
			ui.press("enter", "\r");
			expect(ui.composer.richText()).toEqual([
				expect.objectContaining({ type: "model", selector: "anthropic/claude-opus-4-6:fast" }),
				" ",
			]);
		});
	});

	it("completes a /model or /switch argument from the model palette with the bare selector", () => {
		createRoot(() => {
			const ui = mentionComposer(undefined, [
				{ name: "model", allowArgs: true, modelArgument: true },
				{ name: "switch", allowArgs: true, modelArgument: true },
			]);
			ui.type("/switch c");
			expect(ui.popup().join("\n")).toContain("Claude Opus 4.6");
			// No scope bar: switching scope would rewrite the argument into an `@` token.
			expect(ui.picker()?.scopes).toEqual([]);
			ui.press("shift+right");
			ui.press("shift+right");
			ui.tab();
			expect(ui.composer.text()).toBe("/switch anthropic/claude-opus-4-6:high ");
			ui.retype("/model ^c");
			ui.tab();
			expect(ui.picker()?.level?.value).toBe(Effort.Low);
			ui.press("enter", "\r");
			expect(ui.composer.text()).toBe("/model anthropic/claude-opus-4-6:low ");
		});
	});

	it("drops the scope on Backspace when nothing is typed after it, keeping the popup open", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.tab();
			ui.tab();
			ui.type("c");
			const steps: [() => void, string, string | undefined][] = [
				[ui.backspace, "@m:", "models"],
				[ui.backspace, "@", undefined],
				// The files lock has no token to delete: one press clears it, the next deletes the `@`.
				[ui.tab, "@", "files"],
				[ui.backspace, "@", undefined],
				[ui.backspace, "", "closed"],
			];
			for (const [step, text, scope] of steps) {
				step();
				expect(ui.state()).toEqual({ text, scope });
			}
		});
	});

	it("enters a scope on its bar button keeping the typed query, and leaves the active one", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@op");
			for (const [scope, expected] of [
				["models", { text: "@m:op", scope: "models" }],
				["models", { text: "@op", scope: undefined }],
				["files", { text: "@op", scope: "files" }],
			] as const) {
				ui.click(scope);
				expect(ui.state()).toEqual(expected);
			}
			expect(ui.popup().join("\n")).not.toContain("Claude Opus 4.6");
			ui.click("models");
			expect(ui.state()).toEqual({ text: "@m:op", scope: "models" });
		});
	});

	it("keeps a scope whose rows are still loading open without calling it empty", async () => {
		const hosts = Promise.withResolvers<MentionSourceResult>();
		const sshSource: MentionSource = {
			...staticSource("ssh", "SSH", [], { loading: true }),
			queryAsync: () => hosts.promise,
		};
		const ui = createRoot(() => mentionComposer([fileSource, sshSource]));
		ui.type("@");
		ui.tab();
		ui.tab();
		expect(ui.state()).toEqual({ text: "@ssh:", scope: "ssh" });
		expect(ui.picker()?.state).toBe("loading");
		expect(ui.popup().join("\n")).not.toContain("No matching mentions");

		hosts.resolve(res("ssh", [fakeItem("ssh", "ssh://prod/", "prod", MATCH_TIER.Medium)]));
		// The rows reach the popup over promise hops alone: yield to those, no clock involved.
		for (let i = 0; i < 100 && ui.picker()?.state === "loading"; i++) await Promise.resolve();
		expect(ui.picker()?.state).toBeUndefined();
		expect(ui.popup().join("\n")).toContain("prod");
	});

	it("tells the native picker the scopes, the active scope and the query in every state", () => {
		createRoot(() => {
			const ui = mentionComposer();
			const bar = () => {
				const { layout, search, scope, query, placeholder } = ui.picker() ?? {};
				return { layout, search, scope, query, placeholder };
			};
			ui.type("@");
			expect(bar()).toEqual({ layout: "rows", search: "bar", scope: undefined, query: "", placeholder: "Search" });
			expect(ui.picker()?.scopes).toEqual([
				{ id: "files", label: "Files", icon: "file", count: 1 },
				{ id: "models", label: "Models", icon: "cpu", count: 1 },
				{ id: "chat", label: "Chat", icon: "message" },
			]);
			ui.type("i");
			expect(bar()).toMatchObject({ scope: undefined, query: "i", placeholder: "Search" });
			ui.backspace();
			ui.tab();
			ui.tab();
			expect(bar()).toMatchObject({ scope: "models", query: "", placeholder: "Models" });
			ui.type("c");
			expect(bar()).toMatchObject({ scope: "models", query: "c", placeholder: "Models" });

			// `^` only reports its category: Tab cycles thinking effort and Enter completes even before anything is typed.
			ui.retype("^");
			expect(bar()).toEqual({ layout: "rows", search: "bar", scope: "models", query: "", placeholder: "Models" });
			ui.press("enter", "\r");
			expect(ui.composer.richText()).toEqual([
				expect.objectContaining({ type: "model", selector: "anthropic/claude-opus-4-6" }),
				" ",
			]);
		});
	});

	it("tells the native picker what is typed for the mention, which stays in the draft", () => {
		createRoot(() => {
			const ui = mentionComposer();
			const query = () => ui.picker()?.query;
			ui.type("look at @");
			// No range of the draft goes to the picker's bar: the message keeps its text and caret.
			expect(ui.picker()?.anchor).toEqual({ caret: "line/input" });
			expect(query()).toBe("");
			ui.type("fo");
			expect(query()).toBe("fo");
			ui.backspace();
			expect(query()).toBe("f");
			// Neither a scope's token nor `^` is part of the query: what follows it is.
			ui.retype("look at @m:op");
			expect(query()).toBe("op");
			ui.retype("^cl");
			expect(query()).toBe("cl");
		});
	});

	it("reads natively up from the bar, which completes the query with the highlighted row", () => {
		const files = staticSource("files", "Files", [
			fakeItem("files", "@crates/", "crates/", MATCH_TIER.Strong),
			fakeItem("files", "@docs/crate.md", "crate.md", MATCH_TIER.Weak),
		]);
		createRoot(() => {
			setNativeRenderingForTest(true);
			const ui = mentionComposer([files]);
			ui.type("@crat");
			expect(ui.picker()).toMatchObject({ flow: "up", query: "crat", completion: "es/" });
			// Up walks away from the bar, to the second row, which does not extend what is typed.
			ui.press("up", "\x1b[A");
			expect(ui.picker()?.selected).toBe("files:@docs/crate.md");
			expect(ui.picker()?.completion).toBeUndefined();
		});
	});

	it("follows a keystroke in the picker's query while its rows are still being looked up", () => {
		const slowFiles: MentionSource = {
			...fileSource,
			querySync: query => ({ ...fileSource.querySync(query), loading: true }),
			queryAsync: () => new Promise<MentionSourceResult>(() => {}),
		};
		createRoot(() => {
			const ui = mentionComposer([slowFiles]);
			ui.type("@");
			for (const typed of ["i", "in", "ind"]) {
				ui.type(typed.at(-1)!);
				expect(ui.picker()?.query).toBe(typed);
			}
		});
	});

	it("keeps an unmatched mention open natively until Space, and closes it in a terminal", () => {
		createRoot(() => {
			const ui = mentionComposer([unmatched(fileSource)]);
			ui.type("@zz");
			expect(ui.composer.completing()).toBe(false);

			setNativeRenderingForTest(true);
			ui.retype("@");
			expect(ui.picker()?.items).toHaveLength(1);
			ui.type("zz");
			expect(ui.picker()).toMatchObject({ items: [], query: "zz", empty: "No matching mentions" });
			expect(ui.picker()?.state).toBeUndefined();
			// A match brings the rows back into the same picker.
			ui.backspace();
			ui.backspace();
			expect(ui.picker()?.items).toHaveLength(1);
			ui.type("zz ");
			expect(ui.composer.completing()).toBe(false);
			expect(ui.composer.text()).toBe("@zz ");
		});
	});

	it("clears what is typed on the native picker's clear action, keeping the mention and its scope", () => {
		createRoot(() => {
			setNativeRenderingForTest(true);
			const ui = mentionComposer([unmatched(fileSource), unmatched(modelSource)]);
			ui.type("look at @zzqx");
			expect(ui.picker()).toMatchObject({ items: [], query: "zzqx" });
			ui.clear();
			expect(ui.state()).toEqual({ text: "look at @", scope: undefined });
			expect(ui.picker()?.query).toBe("");
			expect(ui.picker()?.items?.map(item => item.label)).toEqual(["index.ts"]);
			// One undo step brings the query back.
			ui.composer.undo();
			expect(ui.composer.text()).toBe("look at @zzqx");

			ui.retype("@m:zz");
			expect(ui.picker()).toMatchObject({ items: [], scope: "models", query: "zz" });
			ui.clear();
			expect(ui.state()).toEqual({ text: "@m:", scope: "models" });
			expect(ui.picker()?.items?.map(item => item.label)).toEqual(["Claude Opus 4.6"]);
			// Nothing typed: nothing to clear.
			ui.clear();
			expect(ui.state()).toEqual({ text: "@m:", scope: "models" });
		});
	});
});
