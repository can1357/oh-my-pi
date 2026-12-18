/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it } from "bun:test";
import type {
	SessionListing,
	SessionSemanticSearcher,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionSelector } from "../src/ui/overlays/pickers/session-selector";
import { firstOfKind, type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

function makeSession(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path: `/sessions/${id}.jsonl`,
		id,
		cwd: "/repo",
		created: new Date("2026-11-01T00:00:00.000Z"),
		modified: new Date("2026-11-01T00:00:00.000Z"),
		messageCount: 4,
		size: 512,
		firstMessage: `Session ${id}`,
		allMessagesText: `Session ${id}`,
		...overrides,
	};
}

const open: LayerTerminal[] = [];

afterEach(() => {
	for (const layer of open.splice(0)) layer.dispose();
});

function pickerOrder(layer: LayerTerminal): string[] {
	const root = layer.term.surface.layer()[0];
	const picker = root ? firstOfKind(root, "picker") : null;
	const order = (picker?.props() as { order?: readonly string[] } | undefined)?.order ?? [];
	return order.map(p => p.replace(/^\/sessions\//, "").replace(/\.jsonl$/, ""));
}

describe("SessionSelector semantic search", () => {
	it("keeps typing lexical until alt+s triggers semantic search, then shows score badge and excerpt", async () => {
		const sessions = [
			makeSession("recent", {
				title: "CSS layout fix",
				firstMessage: "Adjust grid gap",
				allMessagesText: "Adjust grid gap",
				modified: new Date("2026-11-02T00:00:00.000Z"),
			}),
			makeSession("target", {
				title: "Auth session",
				firstMessage: "Investigate token lifecycle",
				allMessagesText: "Investigate token lifecycle",
				modified: new Date("2026-11-01T00:00:00.000Z"),
			}),
		];

		let calls = 0;
		const semanticSearch: SessionSemanticSearcher = async ({ query, onProgress }) => {
			calls++;
			onProgress("Scoring 2 sessions…");
			expect(query).toBe("oauth");
			return {
				backend: "judge",
				hits: [
					{
						path: "/sessions/target.jsonl",
						score: 0.92,
						reason: "PKCE token refresh fix",
						excerpt: "Resolved oauth refresh race",
					},
				],
			};
		};

		const layer = mountLayer(() =>
			SessionSelector({
				sessions,
				onSelect: () => {},
				onCancel: () => {},
				semanticSearch,
			}),
		);
		open.push(layer);

		// Typing stays lexical without invoking semanticSearch.
		layer.handleInput("oauth");
		expect(calls).toBe(0);
		expect(pickerOrder(layer)).toEqual([]);

		// Alt+S runs semanticSearch and displays ranked hits with percentage badge and reason/excerpt.
		layer.press("alt+s");
		await Bun.sleep(10);
		expect(calls).toBe(1);
		expect(pickerOrder(layer)).toEqual(["target"]);

		const rendered = layer.text(120);
		expect(rendered).toContain("92%");
		expect(rendered).toContain("PKCE token refresh fix");
		expect(rendered).toContain("Resolved oauth refresh race");
	});

	it("aborts in-flight semantic search when typing or switching scope and ignores late results", async () => {
		const sessions = [
			makeSession("s1", { title: "OAuth bug", firstMessage: "OAuth bug", allMessagesText: "OAuth bug" }),
			makeSession("s2", { title: "Other session", firstMessage: "Other", allMessagesText: "Other" }),
		];

		let aborted = false;
		const deferred = Promise.withResolvers<{
			backend: "judge";
			hits: [{ path: string; score: number }];
		}>();

		const semanticSearch: SessionSemanticSearcher = async ({ signal }) => {
			signal.addEventListener("abort", () => {
				aborted = true;
			});
			return deferred.promise;
		};

		const loadAllSessions = async (): Promise<SessionListing> => ({ sessions });

		const layer = mountLayer(() =>
			SessionSelector({
				sessions,
				onSelect: () => {},
				onCancel: () => {},
				semanticSearch,
				loadAllSessions,
			}),
		);
		open.push(layer);

		layer.handleInput("oauth");
		layer.press("alt+s");
		expect(aborted).toBe(false);
		expect(layer.text(120)).toContain("Searching sessions…");

		// Typing another character aborts the in-flight request and reverts immediately to lexical state.
		layer.handleInput("x");
		expect(aborted).toBe(true);
		deferred.resolve({ backend: "judge", hits: [{ path: "/sessions/s2.jsonl", score: 0.99 }] });
		await Bun.sleep(10);
		// Late response from aborted query is ignored; lexical filter for "oauthx" matches nothing.
		expect(pickerOrder(layer)).toEqual([]);

		// Test scope switch (Tab) also aborts an active semantic search.
		let secondAborted = false;
		const deferred2 = Promise.withResolvers<{ backend: "judge"; hits: [] }>();
		const layer2 = mountLayer(() =>
			SessionSelector({
				sessions,
				onSelect: () => {},
				onCancel: () => {},
				loadAllSessions,
				semanticSearch: async ({ signal }) => {
					signal.addEventListener("abort", () => {
						secondAborted = true;
					});
					return deferred2.promise;
				},
			}),
		);
		open.push(layer2);
		layer2.handleInput("oauth");
		layer2.press("alt+s");
		layer2.press("tab");
		await Bun.sleep(10);
		expect(secondAborted).toBe(true);
		deferred2.resolve({ backend: "judge", hits: [] });
	});

	it("auto-runs semantic search on mount when initialQuery and autoSemanticSearch are set", async () => {
		const sessions = [
			makeSession("s1", { title: "Unrelated", firstMessage: "Unrelated", allMessagesText: "Unrelated" }),
			makeSession("s2", { title: "Auth race", firstMessage: "Token refresh", allMessagesText: "Token refresh" }),
		];

		let queriedWith = "";
		const layer = mountLayer(() =>
			SessionSelector({
				sessions,
				onSelect: () => {},
				onCancel: () => {},
				initialQuery: "oauth race",
				autoSemanticSearch: true,
				semanticSearch: async ({ query }) => {
					queriedWith = query;
					return {
						backend: "smol",
						hits: [{ path: "/sessions/s2.jsonl", score: 0.88, reason: "Matched oauth race" }],
					};
				},
			}),
		);
		open.push(layer);

		await Bun.sleep(15);
		expect(queriedWith).toBe("oauth race");
		expect(pickerOrder(layer)).toEqual(["s2"]);
		expect(layer.text(120)).toContain("88%");
	});

	it("short-circuits Alt+S and autoSemanticSearch when sessions is empty without calling semanticSearch", async () => {
		let calls = 0;
		const layer = mountLayer(() =>
			SessionSelector({
				sessions: [],
				onSelect: () => {},
				onCancel: () => {},
				initialQuery: "oauth",
				autoSemanticSearch: true,
				semanticSearch: async () => {
					calls++;
					return { backend: "unavailable", hits: [], notice: "Semantic search is unavailable" };
				},
			}),
		);
		open.push(layer);

		await Bun.sleep(15);
		expect(calls).toBe(0);
		expect(layer.text(120)).not.toContain("unavailable");
		expect(layer.text(120)).not.toContain("Error:");

		layer.press("alt+s");
		await Bun.sleep(10);
		expect(calls).toBe(0);
		expect(layer.text(120)).not.toContain("unavailable");
		expect(layer.text(120)).not.toContain("Error:");
	});

	it("waits for pending completeSessions before running autoSemanticSearch so newly arrived sessions are ranked", async () => {
		const initial = [makeSession("prelim", { title: "Prelim", firstMessage: "Prelim", allMessagesText: "Prelim" })];
		const completed = [
			...initial,
			makeSession("late", {
				title: "OAuth recovery",
				firstMessage: "OAuth recovery",
				allMessagesText: "OAuth recovery",
			}),
		];
		const deferred = Promise.withResolvers<readonly SessionInfo[]>();
		let seenIds: string[] = [];

		const layer = mountLayer(() =>
			SessionSelector({
				sessions: initial,
				completeSessions: deferred.promise,
				onSelect: () => {},
				onCancel: () => {},
				initialQuery: "oauth",
				autoSemanticSearch: true,
				semanticSearch: async ({ sessions }) => {
					seenIds = sessions.map(s => s.id);
					return {
						backend: "judge",
						hits: [{ path: "/sessions/late.jsonl", score: 0.95, reason: "Matched completed row" }],
					};
				},
			}),
		);
		open.push(layer);

		await Bun.sleep(10);
		expect(seenIds).toEqual([]);
		expect(layer.text(120)).toContain("Loading sessions…");

		deferred.resolve(completed);
		await Bun.sleep(15);
		expect(seenIds).toEqual(["prelim", "late"]);
		expect(pickerOrder(layer)).toEqual(["late"]);
		expect(layer.text(120)).toContain("95%");
	});

	it("restarts lexical settling so historyMatcher runs when autoSemanticSearch is unavailable or rejects", async () => {
		const sessions = [
			makeSession("s1", { title: "First", firstMessage: "First", allMessagesText: "First" }),
			makeSession("s2", { title: "Second", firstMessage: "Second", allMessagesText: "Second" }),
		];
		let historyCalls = 0;
		const layer = mountLayer(() =>
			SessionSelector({
				sessions,
				onSelect: () => {},
				onCancel: () => {},
				initialQuery: "oauth",
				autoSemanticSearch: true,
				historyMatcher: () => {
					historyCalls++;
					return new Map([["s2", "Found oauth in prompt history"]]);
				},
				semanticSearch: async () => ({
					backend: "unavailable",
					hits: [],
					notice: "Semantic search is unavailable",
				}),
			}),
		);
		open.push(layer);

		const waitUntil = async (predicate: () => boolean, timeoutMs = 1000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (!predicate()) {
				if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
				await Bun.sleep(5);
			}
		};
		await waitUntil(() => historyCalls === 1 && layer.text(120).includes("Found oauth in prompt history"));
		expect(historyCalls).toBe(1);
		expect(pickerOrder(layer)).toEqual(["s2"]);
		expect(layer.text(120)).toContain("Error: Semantic search is unavailable");
		expect(layer.text(120)).toContain("Found oauth in prompt history");

		let rejectHistoryCalls = 0;
		const layer2 = mountLayer(() =>
			SessionSelector({
				sessions,
				onSelect: () => {},
				onCancel: () => {},
				initialQuery: "oauth",
				autoSemanticSearch: true,
				historyMatcher: () => {
					rejectHistoryCalls++;
					return new Map([["s1", "Recovered oauth via history fallback"]]);
				},
				semanticSearch: async () => {
					throw new Error("Network failure");
				},
			}),
		);
		open.push(layer2);

		await waitUntil(() => rejectHistoryCalls === 1 && layer2.text(120).includes("Recovered oauth via history fallback"));
		expect(rejectHistoryCalls).toBe(1);
		expect(pickerOrder(layer2)).toEqual(["s1"]);
		expect(layer2.text(120)).toContain("Error: Network failure");
		expect(layer2.text(120)).toContain("Recovered oauth via history fallback");
	});

	it("awaits deferred global listing completion when switching to All scope and running semantic search", async () => {
		const initialAll: SessionInfo[] = [makeSession("g1", { title: "Initial global session" })];
		const delayedGlobal = makeSession("g2", { title: "Delayed global match" });
		const { promise: complete, resolve: resolveComplete } = Promise.withResolvers<SessionInfo[]>();
		let seenSessions: string[] = [];

		const layer = mountLayer(() =>
			SessionSelector({
				sessions: [makeSession("f1", { title: "Folder session" })],
				onSelect: () => {},
				onCancel: () => {},
				loadAllSessions: async () => ({ sessions: initialAll, complete }),
				semanticSearch: async ({ sessions }) => {
					seenSessions = sessions.map(s => s.id);
					return {
						backend: "judge",
						hits: [
							{
								path: "/sessions/g2.jsonl",
								score: 0.99,
								reason: "Delayed match",
								excerpt: "Delayed global match",
							},
						],
					};
				},
			}),
		);
		open.push(layer);

		layer.press("tab");
		await Bun.sleep(20);
		layer.handleInput("q");
		await Bun.sleep(20);
		layer.press("alt+s");
		await Bun.sleep(20);
		expect(layer.text(120)).toContain("Loading sessions…");
		expect(seenSessions).toEqual([]);

		resolveComplete([...initialAll, delayedGlobal]);
		await Bun.sleep(40);

		expect(seenSessions).toEqual(["g1", "g2"]);
		expect(pickerOrder(layer)).toEqual(["g2"]);
	});
});
