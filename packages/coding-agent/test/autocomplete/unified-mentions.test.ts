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
	McpMentionSource,
	SshMentionSource,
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
import { createPromptActionAutocompleteProvider } from "../../src/autocomplete/prompt-actions";
import * as ghCommon from "../../src/tools/gh-common";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import type { MeshPeer } from "../../src/irc/mesh-protocol";
import * as sessionIndex from "../../src/session/session-index";
import * as sessionPaths from "../../src/session/session-paths";
import * as githubCache from "../../src/tools/github-cache";
import { Composer } from "../../src/ui/composer/composer";
import { key, sendKey } from "../ui/composer/harness";

function fakeItem(
	category: MentionItem["category"],
	id: string,
	label: string,
	tier: MentionItem["tier"],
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

it("lists cross-project peers before indexed and unindexed history, even when history matches better", async () => {
	const temp = TempDir.createSync("@pi-session-mentions-");
	const cwd = temp.path();
	const indexed = "01900000-0000-7000-8000-000000000001";
	const unindexed = "01900000-0000-7000-8000-000000000002";
	const sessionDir = spyOn(sessionPaths, "sessionDirForCwd").mockReturnValue(cwd);
	const titles = spyOn(sessionIndex, "listSessionTitles").mockReturnValue(new Map([[indexed, "Indexed session"]]));
	const recordTitles = spyOn(sessionIndex, "recordSessionTitles").mockImplementation(() => {});
	try {
		for (const [id, title] of [
			[indexed, "Indexed session"],
			[unindexed, "Unindexed session"],
		]) {
			const timestamp = "2026-06-27T00:00:00.000Z";
			await Bun.write(
				path.join(cwd, `2026-06-27T00-00-00-000Z_${id}.jsonl`),
				`${JSON.stringify({ type: "session", id, cwd, title, timestamp })}\n`,
			);
		}
		const query = parseMentionQuery("@chat:Indexed");
		if (!query) throw new Error("Expected a session mention query");
		const source = new ChatMentionSource({
			getCwd: () => cwd,
			mesh: () => ({
				project: cwd,
				peers: ({ allProjects } = {}) =>
					allProjects
						? [
								{
									pid: 4812,
									project: "/work/other",
									title: "Reindexed",
									sessionFile: null,
									status: "idle",
									agents: [],
								},
							]
						: [],
			}),
		});
		await source.warm();
		expect(source.querySync(query).items.map(item => item.insertText)).toEqual([
			"agent://4812",
			`session://${indexed}`,
		]);
		const refined = await source.queryAsync(query, new AbortController().signal);
		expect(refined?.items.map(item => item.insertText)).toEqual([
			"agent://4812",
			`session://${indexed}`,
			`session://${unindexed}`,
		]);
		const historyOnly = source.querySync(parseMentionQuery("@chat:Unindexed")!);
		expect(historyOnly.items.map(item => item.insertText)).toEqual([`session://${unindexed}`]);
	} finally {
		recordTitles.mockRestore();
		titles.mockRestore();
		sessionDir.mockRestore();
		await temp.remove();
	}
});

describe("parseMentionQuery", () => {
	it("routes @, ^, and #<N> into unified mention queries with proper syntax locks", () => {
		const bareAt = parseMentionQuery("ask @");
		expect(bareAt).toMatchObject({
			trigger: "@",
			prefix: "@",
			query: "",
		});
		expect(bareAt?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("ask ^opus:h")).toMatchObject({
			trigger: "^",
			prefix: "^opus:h",
			query: "opus",
			syntaxLock: "models",
			modelEffortSuffix: "h",
		});
		expect(parseMentionQuery("see #3164")).toMatchObject({
			trigger: "#",
			prefix: "#3164",
			query: "3164",
			syntaxLock: "vcs",
			subKind: "github",
		});
		expect(parseMentionQuery("see pr #42")).toMatchObject({
			trigger: "#",
			prefix: "pr #42",
			query: "42",
			syntaxLock: "vcs",
			subKind: "pr",
		});
	});

	it("handles explicit namespaces, line ranges, hex SHAs, and provider-vs-directory slash disambiguation", () => {
		expect(parseMentionQuery("@chat:auth")).toMatchObject({ syntaxLock: "chat", query: "auth" });
		expect(parseMentionQuery("@p2p:auth")?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("@ses:auth")?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("@m:opus:high")).toMatchObject({
			syntaxLock: "models",
			query: "opus",
			modelEffortSuffix: "high",
		});
		expect(parseMentionQuery("@git:main")).toMatchObject({ syntaxLock: "vcs", query: "main" });
		expect(parseMentionQuery("@git:branch:feat/x")).toMatchObject({
			syntaxLock: "vcs",
			subKind: "branch",
			query: "feat/x",
		});
		expect(parseMentionQuery("@git:diff:")).toMatchObject({ syntaxLock: "vcs", subKind: "diff", query: "" });
		expect(parseMentionQuery("@git:pr:opus")).toMatchObject({ syntaxLock: "vcs", subKind: "pr", query: "opus" });
		expect(parseMentionQuery("@git:#12")).toMatchObject({ syntaxLock: "vcs", subKind: "github", query: "12" });
		expect(parseMentionQuery("@mcp:notes")).toMatchObject({ syntaxLock: "mcp", query: "notes" });
		expect(parseMentionQuery("@ssh:prod")).toMatchObject({ syntaxLock: "ssh", query: "prod" });
		// The Git namespace carries PRs and issues: `@pr:` and `@iss:` no longer exist.
		expect(parseMentionQuery("@pr:")?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("@iss:")?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("@#99")).toMatchObject({
			syntaxLock: "vcs",
			subKind: "github",
			query: "99",
		});
		expect(parseMentionQuery("@composer.tsx:42-80")).toMatchObject({
			syntaxLock: "files",
			query: "composer.tsx",
			fileLineSuffix: ":42-80",
		});
		expect(parseMentionQuery("@a1b2c3d")).toMatchObject({
			syntaxLock: "vcs",
			query: "a1b2c3d",
		});

		const hints = {
			isKnownProvider: (head: string) => head === "anthropic",
			isKnownDir: (head: string) => head === "src",
		};
		expect(parseMentionQuery("@anthropic/opus", hints)?.syntaxLock).toBe("models");
		expect(parseMentionQuery("@src/ui", hints)?.syntaxLock).toBe("files");
		expect(parseMentionQuery("@feat/auth", hints)?.syntaxLock).toBeUndefined();
	});

	it("locks to files by path syntax, not by the removed files token", () => {
		expect(parseMentionQuery("@f:")?.syntaxLock).toBeUndefined();
		expect(parseMentionQuery("@./x")).toMatchObject({ syntaxLock: "files", query: "./x" });
	});

	it("ignores embedded email addresses and plain prose", () => {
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
		{ id: "mcp", label: "MCP" },
		{ id: "ssh", label: "SSH" },
	];

	it("lists what Files predicts on a bare @ without locking it, beside every registered scope", () => {
		const query: MentionQuery = { trigger: "@", prefix: "@", query: "", rawBody: "" };
		const results: MentionSourceResult[] = [
			{
				category: "files",
				items: Array.from({ length: 50 }, (_, i) => fakeItem("files", `@f${i}.ts`, `f${i}.ts`, MATCH_TIER.Medium)),
				bestTier: MATCH_TIER.Medium,
				total: 150,
				available: true,
			},
			{
				category: "models",
				items: Array.from({ length: 20 }, (_, i) => fakeItem("models", `^m/${i}`, `Model ${i}`, MATCH_TIER.Medium)),
				bestTier: MATCH_TIER.Medium,
				total: 20,
				available: true,
			},
			{
				category: "chat",
				items: [fakeItem("chat", "session://abc", "Auth debug", MATCH_TIER.Medium)],
				bestTier: MATCH_TIER.Medium,
				total: 1,
				available: true,
			},
			{
				category: "vcs",
				items: [],
				bestTier: MATCH_TIER.None,
				total: 0,
				available: false,
			},
		];

		const out = arbitrateMentions(query, results, metas);
		// Files alone, every one Files listed, though nothing locks the mention to it.
		expect(out.items.map(i => i.insertText)).toEqual(Array.from({ length: 50 }, (_, i) => `@f${i}.ts`));
		expect(out.palette.scope).toBeUndefined();
		expect(out.palette.lockedScope).toBeUndefined();
		// The scope bar Tern draws: ids, labels and icons in Tab order, a count only for 1..99 matches.
		expect(out.palette.scopes).toEqual([
			{ id: "files", label: "Files", icon: "file" },
			{ id: "models", label: "Models", icon: "cpu", count: 20 },
			{ id: "chat", label: "Chat", icon: "message", count: 1 },
			{ id: "git", label: "Git", icon: "git-branch" },
			{ id: "mcp", label: "MCP", icon: "mcp" },
			{ id: "ssh", label: "SSH", icon: "host" },
		]);
	});

	it("reports the scope a mention's syntax names and what is typed after the scope token", () => {
		const palette = (text: string, sources = metas) => {
			const { scope, typed } = arbitrateMentions(parseMentionQuery(text)!, [], sources).palette;
			return { scope, typed };
		};
		expect(palette("@m:opus:high")).toEqual({ scope: "models", typed: "opus:high" });
		expect(palette("@git:branch:feat")).toEqual({ scope: "git", typed: "branch:feat" });
		expect(palette("@./src")).toEqual({ scope: "files", typed: "./src" });
		expect(palette("^opus:h")).toEqual({ scope: "models", typed: "opus:h" });
		// Any GitHub reference is a Git mention: `#123`, `pr #123` and `issue #123` alike.
		expect(palette("see #3164")).toEqual({ scope: "git", typed: "3164" });
		expect(palette("see issue #42")).toEqual({ scope: "git", typed: "42" });
		// A category without a registered source has no scope to light.
		expect(palette("^opus", [{ id: "files", label: "Files" }])).toEqual({ scope: undefined, typed: "opus" });

		// Every GitHub reference (`@#7`, `@git:#7`, `pr #7`) narrows the same Git scope, and Git
		// shows the merged refs-plus-GitHub match count.
		const git: MentionSourceResult = {
			category: "vcs",
			items: [fakeItem("vcs", "pr://7", "#7", MATCH_TIER.Medium)],
			bestTier: MATCH_TIER.Medium,
			total: 7,
			available: true,
		};
		const gitScope = (text: string) => {
			const { scope, scopes } = arbitrateMentions(parseMentionQuery(text)!, [git], metas).palette;
			return { scope, count: scopes.find(view => view.id === "git")?.count };
		};
		expect(gitScope("@git:")).toEqual({ scope: "git", count: 7 });
		expect(gitScope("@#7")).toEqual({ scope: "git", count: 7 });
		expect(gitScope("@git:#7")).toEqual({ scope: "git", count: 7 });
	});

	it("suppresses weak cross-category noise and auto-focuses a clear winner", () => {
		const query: MentionQuery = { trigger: "@", prefix: "@opus", query: "opus", rawBody: "opus" };
		const results: MentionSourceResult[] = [
			{
				category: "models",
				items: [
					fakeItem("models", "^anthropic/claude-opus-4-6", "Claude Opus 4.6", MATCH_TIER.Strong),
					fakeItem("models", "^anthropic/claude-opus-4-5", "Claude Opus 4.5", MATCH_TIER.Strong),
				],
				bestTier: MATCH_TIER.Strong,
				total: 2,
				available: true,
			},
			{
				category: "files",
				items: [fakeItem("files", "@src/policy/utils/state.ts", "state.ts", MATCH_TIER.Weak)],
				bestTier: MATCH_TIER.Weak,
				total: 1,
				available: true,
			},
		];

		const out = arbitrateMentions(query, results, metas);
		expect(out.items.map(i => i.category)).toEqual(["models", "models"]);
		expect(out.palette.lockedScope).toBe("models");
		// The winner takes the list over; the mention is still in no scope.
		expect(out.palette.scope).toBeUndefined();
	});

	it("keeps Files on top when tied with another strong category", () => {
		const query: MentionQuery = { trigger: "@", prefix: "@main", query: "main", rawBody: "main" };
		const results: MentionSourceResult[] = [
			{
				category: "vcs",
				items: [fakeItem("vcs", "git://branch/main", "main", MATCH_TIER.Exact)],
				bestTier: MATCH_TIER.Exact,
				total: 1,
				available: true,
			},
			{
				category: "files",
				items: [fakeItem("files", "@src/main.ts", "main.ts", MATCH_TIER.Exact)],
				bestTier: MATCH_TIER.Exact,
				total: 1,
				available: true,
			},
		];

		const out = arbitrateMentions(query, results, metas);
		expect(out.items[0]!.category).toBe("files");
		expect(new Set(out.items.map(i => i.category))).toEqual(new Set(["files", "vcs"]));
		expect(out.palette.lockedScope).toBeUndefined();
	});
});

describe("FilesMentionSource", () => {
	it("lists every entry of a directory a path names, past a search's depth", async () => {
		const temp = TempDir.createSync("@pi-file-mentions-");
		try {
			const names = Array.from({ length: 40 }, (_, i) => `d${String(i).padStart(2, "0")}`);
			for (const name of names) fs.mkdirSync(path.join(temp.path(), "crates", name), { recursive: true });
			const query = parseMentionQuery("@crates/", { isKnownDir: head => head === "crates" });
			if (!query) throw new Error("Expected a file mention query");
			const source = new FilesMentionSource({ getBasePath: () => temp.path() });
			const listed = await source.queryAsync(query, new AbortController().signal, () => {});
			const out = arbitrateMentions(query, [listed!], [{ id: "files", label: "Files" }]);
			expect(out.items.map(item => item.label)).toEqual(names.map(name => `${name}/`));
		} finally {
			await temp.remove();
		}
	});
});

describe("PeerMentions", () => {
	const peers: MeshPeer[] = [
		{
			pid: 4812,
			project: "/work/app",
			title: "COMMIT: Very long session title that would truncate away subagent names",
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

	it("lists only peer sessions (never subagents) and drops parked instances from plain @", () => {
		// Unlocked `@`: one row per live peer in this project, no `agent://<pid>/<id>` rows at all.
		const all = source.querySync({ trigger: "@", prefix: "@", query: "", rawBody: "" });
		expect(all.available).toBe(true);
		expect(all.items.map(i => i.insertText)).toEqual(["agent://4812"]);
		expect(all.items[0]!.label).toBe("COMMIT: Very long session title that would truncate away subagent names");
		expect(all.items[0]!.pickerItem.badges?.some(b => b.text === "peer")).toBe(true);
	});

	it("includes every project's peers in @chat: (parked ones too) with their folder as the place", () => {
		const locked = source.querySync(parseMentionQuery("@chat:")!);
		expect(locked.items.map(i => i.insertText)).toEqual(["agent://4812", "agent://7001", "agent://7100"]);
		expect(locked.items.find(i => i.insertText === "agent://7001")?.pickerItem.facts?.right).toBe(
			"stencil · pid 7001",
		);
	});
});

describe("GithubMentionPart (the GitHub half of Git)", () => {
	/** A part whose cached repo and prefetched index already know `#12` is an issue, and nothing else. */
	async function indexedPart(): Promise<GithubMentionPart> {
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
		await part.queryAsync(parseMentionQuery("@git:#12")!, new AbortController().signal, () => {});
		return part;
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("identifies a known number's kind from the prefetched index instead of offering both", async () => {
		const part = await indexedPart();
		expect(part.querySync(parseMentionQuery("@git:#12")!).items.map(i => i.insertText)).toEqual(["issue://12"]);

		// The index knows nothing of `#99`: both kinds stay candidates for `gh` to resolve.
		expect(part.querySync(parseMentionQuery("@git:#99")!).items.map(i => i.insertText)).toEqual([
			"pr://99",
			"issue://99",
		]);
	});

	it("narrows @git:pr: and @git:issue: to that kind", async () => {
		const part = await indexedPart();
		expect(part.querySync(parseMentionQuery("@git:pr:")!).items.map(i => i.insertText)).toEqual([]);
		expect(part.querySync(parseMentionQuery("@git:issue:")!).items.map(i => i.insertText)).toEqual(["issue://12"]);
	});
});

describe("McpMentionSource & SshMentionSource", () => {
	it("lists concrete MCP resources (not templates) and loads unloaded catalogs in the async pass", async () => {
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
		const source = new McpMentionSource({ manager: () => manager as never });
		const q = parseMentionQuery("@mcp:")!;

		const sync = source.querySync(q);
		expect(sync.items.map(i => i.insertText)).toEqual(["mcp://test://notes/today"]);
		expect(sync.loading).toBe(true);

		const final = await source.queryAsync(q, new AbortController().signal, () => {});
		expect(ensured).toEqual(["ibkr"]);
		expect(final!.items.map(i => i.insertText)).toEqual([
			"mcp://test://notes/today",
			"mcp://ibkr://portfolio/positions",
		]);

		// Unlocked `@`: only strong label/uri matches surface, never fuzzy noise.
		expect(source.querySync(parseMentionQuery("@pos")!).items.map(i => i.label)).toEqual(["Positions"]);
		expect(source.querySync(parseMentionQuery("@tsn")!).items).toEqual([]);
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
		const q = parseMentionQuery("@ssh:")!;
		const cold = source.querySync(q);
		expect(cold.loading).toBe(true);
		const loaded = await source.queryAsync(q, new AbortController().signal, () => {});
		expect(loaded!.items.map(i => i.insertText)).toEqual(["ssh://prod-db/", "ssh://staging/"]);
		expect(loaded!.items[0]!.description).toBe("deploy@10.0.0.5");

		const unlocked = source.querySync(parseMentionQuery("@stag")!);
		expect(unlocked.items.map(i => i.label)).toEqual(["staging"]);
	});
});

describe("UnifiedMentionEngine async streaming & composer integration", () => {
	it("paints a continued query with the last hits that still match until the async pass refines them", async () => {
		// The sync tier finds a dirty file whose path happens to hold the letters; the async pass finds the real matches.
		const files: MentionSource = {
			id: "files",
			label: "Files",
			querySync: () => ({
				category: "files",
				items: [fakeItem("files", "@crates/tern/CHANGELOG.md", "CHANGELOG.md", MATCH_TIER.Weak)],
				bestTier: MATCH_TIER.Weak,
				total: 1,
				loading: true,
				available: true,
			}),
			queryAsync: async () => ({
				category: "files",
				items: [
					fakeItem("files", "@crates/", "crates/", MATCH_TIER.Strong),
					fakeItem("files", "@crate/", "crate/", MATCH_TIER.Strong),
					fakeItem("files", "@crumbs/", "crumbs/", MATCH_TIER.Medium),
				],
				bestTier: MATCH_TIER.Strong,
				total: 3,
				loading: false,
				available: true,
			}),
		};
		const engine = new UnifiedMentionEngine({ getBasePath: () => process.cwd(), sources: [files] });
		await engine.queryAsync(["@cr"], 0, 3, undefined);
		// Typing on narrows what showed, in its order; backspacing keeps it until the async pass widens it.
		expect(engine.querySync(["@cra"], 0, 4)?.items.map(i => i.label)).toEqual(["crates/", "crate/"]);
		expect(engine.querySync(["@cr"], 0, 3)?.items.map(i => i.label)).toEqual(["crates/", "crate/"]);
		// An unrelated query has nothing to carry: the sync tier's own rows show.
		expect(engine.querySync(["@zz"], 0, 3)?.items.map(i => i.label)).toEqual(["CHANGELOG.md"]);
	});

	it("returns Tier 0 sync results immediately while slow async source streams later", async () => {
		const { promise: slowPromise, resolve: resolveSlow } = Promise.withResolvers<MentionSourceResult>();

		const fastSource: MentionSource = {
			id: "models",
			label: "Models",
			querySync: () => ({
				category: "models",
				items: [
					fakeItem("models", "^anthropic/claude-opus-4-6", "Claude Opus 4.6", MATCH_TIER.Strong, {
						modelEffort: {
							selector: "anthropic/claude-opus-4-6",
							displayName: "Claude Opus 4.6",
							supported: [Effort.Low, Effort.Medium, Effort.High, Effort.Max],
							selected: "auto",
							provider: "anthropic",
						},
					}),
				],
				bestTier: MATCH_TIER.Strong,
				total: 1,
				available: true,
			}),
		};
		const slowSource: MentionSource = {
			id: "files",
			label: "Files",
			querySync: () => ({
				category: "files",
				items: [],
				bestTier: MATCH_TIER.None,
				total: 0,
				loading: true,
				available: true,
			}),
			queryAsync: async () => slowPromise,
		};

		const engine = new UnifiedMentionEngine({
			getBasePath: () => process.cwd(),
			sources: [fastSource, slowSource],
		});

		const syncSnap = engine.querySync(["@op"], 0, 3);
		expect(syncSnap).not.toBeNull();
		expect(syncSnap!.items[0]!.insertText).toBe("^anthropic/claude-opus-4-6");
		expect(syncSnap!.hasAsyncPending).toBe(true);
		expect(syncSnap!.mention.loading).toBe(true);

		const partials: number[] = [];
		const asyncTask = engine.queryAsync(["@op"], 0, 3, undefined, snap => {
			partials.push(snap.items.length);
		});
		resolveSlow({
			category: "files",
			items: [fakeItem("files", "@src/op.ts", "op.ts", MATCH_TIER.Exact)],
			bestTier: MATCH_TIER.Exact,
			total: 1,
			loading: false,
			available: true,
		});
		const final = await asyncTask;
		expect(final).not.toBeNull();
		expect(final!.items.map(i => i.category)).toContain("files");
		expect(final!.mention.loading).toBe(false);
		expect(partials.length).toBeGreaterThanOrEqual(1);
	});
});

describe("mention scope bar in Composer", () => {
	afterEach(() => {
		setNativeRenderingForTest(false);
	});

	function findPicker(node: UiNode): UiNode<"picker"> | undefined {
		if (node.kind === "picker") return node as UiNode<"picker">;
		for (const child of node.children()) {
			const hit = findPicker(child);
			if (hit) return hit;
		}
		return undefined;
	}

	const fileSource: MentionSource = {
		id: "files",
		label: "Files",
		querySync: () => ({
			category: "files",
			items: [fakeItem("files", "@src/index.ts", "index.ts", MATCH_TIER.Exact)],
			bestTier: MATCH_TIER.Exact,
			total: 1,
			available: true,
		}),
	};
	const modelSource: MentionSource = {
		id: "models",
		label: "Models",
		querySync: () => ({
			category: "models",
			items: [
				fakeItem("models", "^anthropic/claude-opus-4-6", "Claude Opus 4.6", MATCH_TIER.Exact, {
					modelEffort: {
						selector: "anthropic/claude-opus-4-6",
						displayName: "Claude Opus 4.6",
						supported: [Effort.Low, Effort.High, Effort.Max],
						selected: "auto",
						provider: "anthropic",
					},
				}),
			],
			bestTier: MATCH_TIER.Exact,
			total: 1,
			available: true,
		}),
	};
	const chatSource: MentionSource = {
		id: "chat",
		label: "Chat",
		querySync: () => ({ category: "chat", items: [], bestTier: MATCH_TIER.None, total: 0, available: false }),
	};

	/** A composer over `sources`: by default one file, one model with thinking levels, and an empty Chat scope. */
	function mentionComposer(sources: readonly MentionSource[] = [fileSource, modelSource, chatSource]) {
		const provider = createPromptActionAutocompleteProvider({
			commands: [],
			basePath: process.cwd(),
			unifiedMentions: new UnifiedMentionEngine({ getBasePath: () => process.cwd(), sources }),
			keybindings: KeybindingsManager.inMemory(),
			copyCurrentLine: () => {},
			copyPrompt: () => {},
			undo: () => {},
			moveCursorToMessageEnd: () => {},
			moveCursorToMessageStart: () => {},
			moveCursorToLineStart: () => {},
			moveCursorToLineEnd: () => {},
		});
		const composer = new Composer({ autocomplete: provider });
		const env = corpusEnvironment("dark");
		paintNode(env, composer.node, 80);
		/** The props of the picker the native terminal draws; undefined while the popup is closed. */
		const picker = (): TspPickerProps | undefined => findPicker(composer.node)?.props();
		return {
			composer,
			picker,
			type(text: string): void {
				for (const char of text) sendKey(composer.node, composer.field, key(char));
			},
			tab: () => composer.handleDraftKey({ id: "tab", kind: "press", raw: "\t" }),
			shiftTab: () => composer.handleDraftKey({ id: "shift+tab", kind: "press", raw: "\x1b[Z" }),
			backspace: () => sendKey(composer.node, composer.field, key("\x7f")),
			/** A click on the empty state's Clear search. */
			clear: () => bubbleEvent([findPicker(composer.node)!], { type: "action", key: "", act: "clear", mods: [] }),
			/** A click on a scope button of the bar. */
			click: (scope: string) =>
				bubbleEvent([findPicker(composer.node)!], {
					type: "action",
					key: "",
					act: "scope",
					value: scope,
					mods: [],
				}),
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
			// The strip names every scope; under it Files' predictions alone.
			expect(bare[0]).toContain("Files");
			expect(bare[0]).toContain("Models");
			expect(bare[0]).toContain("Chat");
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
			// Files has no token: the `@` itself is pinned to it.
			ui.tab();
			expect(ui.state()).toEqual({ text: "@", scope: "files" });
			ui.tab();
			expect(ui.state()).toEqual({ text: "@m:", scope: "models" });
			// A scope that lists nothing stays open, so Tab walks on from it.
			ui.tab();
			expect(ui.state()).toEqual({ text: "@chat:", scope: "chat" });
			expect(ui.popup().join("\n")).toContain("No matching mentions");
			ui.tab();
			expect(ui.state()).toEqual({ text: "@", scope: "files" });
			// Back from the first scope is the last one.
			ui.shiftTab();
			expect(ui.state()).toEqual({ text: "@chat:", scope: "chat" });
			ui.shiftTab();
			expect(ui.state()).toEqual({ text: "@m:", scope: "models" });
			ui.composer.undo();
			expect(ui.composer.text()).toBe("@chat:");

			// From no scope, Shift+Tab enters the last.
			ui.composer.setText("");
			ui.type("@");
			ui.shiftTab();
			expect(ui.state()).toEqual({ text: "@chat:", scope: "chat" });
		});
	});

	it("picks with Tab once a row is highlighted by hand, though nothing is typed", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.composer.handleDraftKey({ id: "down", kind: "press", raw: "\x1b[B" });
			ui.tab();
			expect(ui.state()).toEqual({ text: "@src/index.ts ", scope: "closed" });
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

			// Default model mention does NOT force a thinking suffix or show a Thinking bar.
			const modelPainted = ui.popup().join("\n");
			expect(modelPainted).toContain("Claude Opus 4.6");
			expect(modelPainted).not.toContain("Thinking:");

			// Opting into an explicit thinking level via Shift+Right reveals the Thinking bar.
			ui.composer.handleDraftKey({ id: "shift+right", kind: "press", raw: "" });
			ui.composer.handleDraftKey({ id: "shift+right", kind: "press", raw: "" });
			expect(ui.popup().join("\n")).toContain("Thinking:");
			ui.tab();
			expect(ui.composer.text()).toBe("^anthropic/claude-opus-4-6:high ");
		});
	});

	it("drops the scope on Backspace when nothing is typed after it, keeping the popup open", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@");
			ui.tab();
			ui.tab();
			ui.type("c");
			// With a query, Backspace deletes a character as anywhere.
			ui.backspace();
			expect(ui.state()).toEqual({ text: "@m:", scope: "models" });
			ui.backspace();
			expect(ui.state()).toEqual({ text: "@", scope: undefined });
			// The files lock has no token to delete: one press clears it, the next deletes the `@`.
			ui.tab();
			expect(ui.state()).toEqual({ text: "@", scope: "files" });
			ui.backspace();
			expect(ui.state()).toEqual({ text: "@", scope: undefined });
			ui.backspace();
			expect(ui.state()).toEqual({ text: "", scope: "closed" });
		});
	});

	it("enters a scope on its bar button keeping the typed query, and leaves the active one", () => {
		createRoot(() => {
			const ui = mentionComposer();
			ui.type("@op");
			ui.click("models");
			expect(ui.state()).toEqual({ text: "@m:op", scope: "models" });
			ui.click("models");
			expect(ui.state()).toEqual({ text: "@op", scope: undefined });
			// Files pins the token as typed, and its list is files alone.
			ui.click("files");
			expect(ui.state()).toEqual({ text: "@op", scope: "files" });
			expect(ui.popup().join("\n")).not.toContain("Claude Opus 4.6");
			ui.click("models");
			expect(ui.state()).toEqual({ text: "@m:op", scope: "models" });
		});
	});

	it("keeps a scope whose rows are still loading open without calling it empty", async () => {
		const { promise: hosts, resolve: resolveHosts } = Promise.withResolvers<MentionSourceResult>();
		const sshSource: MentionSource = {
			id: "ssh",
			label: "SSH",
			querySync: () => ({
				category: "ssh",
				items: [],
				bestTier: MATCH_TIER.None,
				total: 0,
				loading: true,
				available: true,
			}),
			queryAsync: () => hosts,
		};
		const ui = createRoot(() => mentionComposer([fileSource, sshSource]));
		ui.type("@");
		ui.tab();
		ui.tab();
		expect(ui.state()).toEqual({ text: "@ssh:", scope: "ssh" });
		expect(ui.picker()?.state).toBe("loading");
		expect(ui.popup().join("\n")).not.toContain("No matching mentions");

		resolveHosts({
			category: "ssh",
			items: [fakeItem("ssh", "ssh://prod/", "prod", MATCH_TIER.Medium)],
			bestTier: MATCH_TIER.Medium,
			total: 1,
			available: true,
		});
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

			// `^` only reports its category: Tab completes even before anything is typed.
			ui.composer.setText("");
			ui.type("^");
			expect(bar()).toEqual({ layout: "rows", search: "bar", scope: "models", query: "", placeholder: "Models" });
			ui.tab();
			expect(ui.composer.text()).toBe("^anthropic/claude-opus-4-6 ");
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

			// A scope's token is not part of the query: what follows it is.
			ui.composer.setText("");
			ui.type("look at @m:op");
			expect(query()).toBe("op");

			// `^` has no token: what follows it.
			ui.composer.setText("");
			ui.type("^cl");
			expect(query()).toBe("cl");
		});
	});

	it("reads natively up from the bar, which completes the query with the highlighted row", () => {
		const files: MentionSource = {
			id: "files",
			label: "Files",
			querySync: () => ({
				category: "files",
				items: [
					fakeItem("files", "@crates/", "crates/", MATCH_TIER.Strong),
					fakeItem("files", "@docs/crate.md", "crate.md", MATCH_TIER.Weak),
				],
				bestTier: MATCH_TIER.Strong,
				total: 2,
				available: true,
			}),
		};
		createRoot(() => {
			setNativeRenderingForTest(true);
			const ui = mentionComposer([files]);
			ui.type("@crat");
			expect(ui.picker()).toMatchObject({ flow: "up", query: "crat", completion: "es/" });
			// Up walks away from the bar, to the second row, which does not extend what is typed.
			ui.composer.handleDraftKey({ id: "up", kind: "press", raw: "\x1b[A" });
			expect(ui.picker()?.selected).toBe("files:@docs/crate.md");
			expect(ui.picker()?.completion).toBeUndefined();
		});
	});

	it("follows a keystroke in the picker's query while its rows are still being looked up", () => {
		// The lookup never settles: what the picker says comes from the draft alone.
		const slowFiles: MentionSource = {
			...fileSource,
			querySync: query => ({ ...fileSource.querySync(query), loading: true }),
			queryAsync: () => new Promise<MentionSourceResult>(() => {}),
		};
		createRoot(() => {
			const ui = mentionComposer([slowFiles]);
			ui.type("@");
			for (const [char, typed] of [
				["i", "i"],
				["n", "in"],
				["d", "ind"],
			] as const) {
				ui.type(char);
				expect(ui.picker()?.query).toBe(typed);
			}
		});
	});

	it("keeps an unmatched mention open natively until Space, and closes it in a terminal", () => {
		// Files predict on a bare `@` and match nothing once something is typed.
		const noMatches: MentionSource = {
			id: "files",
			label: "Files",
			querySync: query =>
				query.query === ""
					? fileSource.querySync(query)
					: { category: "files", items: [], bestTier: MATCH_TIER.None, total: 0, available: true },
		};
		createRoot(() => {
			const ui = mentionComposer([noMatches]);
			ui.type("@zz");
			expect(ui.composer.completing()).toBe(false);

			ui.composer.setText("");
			setNativeRenderingForTest(true);
			ui.type("@");
			expect(ui.picker()?.items).toHaveLength(1);
			ui.type("zz");
			expect(ui.picker()).toMatchObject({
				items: [],
				query: "zz",
				empty: "No matching mentions",
			});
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
		// Each category predicts with nothing typed and matches nothing once something is.
		const unmatched = (source: MentionSource): MentionSource => ({
			...source,
			querySync: query =>
				query.query === ""
					? source.querySync(query)
					: { category: source.id, items: [], bestTier: MATCH_TIER.None, total: 0, available: true },
		});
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

			ui.composer.setText("");
			ui.type("@m:zz");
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
