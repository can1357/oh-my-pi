import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
	type RpcEntriesOptions,
	type RpcEntriesResult,
	type RpcEntriesSource,
	selectRpcEntries,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-compat";
import { MAX_RPC_FRAME_BYTES } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { RpcWordPredictor } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { TextPrediction } from "@oh-my-pi/pi-coding-agent/predict/client";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { userMessage } from "./helpers/agent-session-8";

const chain = (count: number): SessionEntry[] =>
	Array.from({ length: count }, (_, index) => ({
		type: "custom",
		id: `e${index + 1}`,
		parentId: index === 0 ? null : `e${index}`,
		timestamp: new Date().toISOString(),
		customType: "probe",
	}));

/** `selectRpcEntries` with room for any entry these tests do not mean to cut. */
const select = (
	entries: readonly SessionEntry[],
	leafId: string | null,
	options: RpcEntriesOptions,
	maxEntryBytes = MAX_RPC_FRAME_BYTES,
): RpcEntriesResult => {
	const source: RpcEntriesSource = {
		getEntriesView: () => entries,
		getLeafId: () => leafId,
	};
	return selectRpcEntries(source, options, maxEntryBytes);
};

describe("RPC Pi-compatible get_entries slice", () => {
	test.each([
		{
			label: "no since returns all entries in append order",
			count: 3,
			leaf: "e3",
			since: undefined,
			ids: ["e1", "e2", "e3"],
		},
		{
			label: "since returns entries strictly after the cursor",
			count: 3,
			leaf: "e3",
			since: "e1",
			ids: ["e2", "e3"],
		},
		{ label: "since at the tail returns an empty append", count: 2, leaf: "e2", since: "e2", ids: [] },
		{ label: "a null leaf passes through for empty history", count: 0, leaf: null, since: undefined, ids: [] },
	])("$label with the current leaf", ({ count, leaf, since, ids }) => {
		const result = select(chain(count), leaf, { since });
		expect(result.entries.map(entry => entry.id)).toEqual([...ids]);
		expect(result.leafId).toBe(leaf);
	});

	test("unknown since fails explicitly", () => {
		expect(() => select(chain(1), "e1", { since: "missing" })).toThrow("Unknown entries cursor: missing");
	});
});

describe("RPC get_entries pages", () => {
	const ids = (page: RpcEntriesResult) => page.entries.map(entry => entry.id);

	test("walking backwards while entries are appended yields every earlier entry exactly once", () => {
		const entries = chain(7);
		const first = select(entries, "e7", { limit: 3 });
		expect(ids(first)).toEqual(["e5", "e6", "e7"]);

		// Each later page is read after another append moved the live leaf.
		const collected = [...first.entries];
		let page = first;
		while (page.hasMore) {
			const next = `e${entries.length + 1}`;
			entries.push({ ...entries[0], id: next, parentId: `e${entries.length}` });
			page = select(entries, next, { before: page.entries[0].id, limit: 3 });
			collected.unshift(...page.entries);
		}
		expect(collected.map(entry => entry.id)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
		expect(ids(select(entries, "e9", { since: "e7", limit: 3 }))).toEqual(["e8", "e9"]);
	});

	test("since bounds a page and hasMore stops there", () => {
		expect(select(chain(5), "e5", { since: "e2", before: "e5", limit: 1 })).toMatchObject({
			entries: [{ id: "e4" }],
			hasMore: true,
		});
		expect(select(chain(5), "e5", { since: "e2", before: "e4" })).toMatchObject({
			entries: [{ id: "e3" }],
			hasMore: false,
		});
		expect(select(chain(5), "e5", { since: "e4", before: "e2" })).toMatchObject({ entries: [], hasMore: false });
	});

	test("pages split by bytes, and an entry above the page budget comes alone and whole", () => {
		const big = (entry: SessionEntry, bytes: number) => ({ ...entry, data: "x".repeat(bytes) }) as SessionEntry;
		const [a, b, c, d] = chain(4);
		const entries = [a, big(b, 900 * 1024), big(c, 500 * 1024), big(d, 500 * 1024)];
		expect(ids(select(entries, "e4", { limit: 256 }))).toEqual(["e4"]);
		expect(ids(select(entries, "e4", { before: "e4" }))).toEqual(["e3"]);
		expect(select(entries, "e4", { before: "e3" })).toEqual({ entries: [entries[1]], leafId: "e4", hasMore: true });
		expect(ids(select(entries, "e4", { before: "e2" }))).toEqual(["e1"]);
	});

	test("an entry larger than a response is cut to fit, keeps its place in the tree, and does not block paging", () => {
		const [a, b] = chain(2);
		// Tree fields last: a cut that only keeps leading keys would lose them.
		const filler = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${i}`, "é".repeat(4096)]));
		const huge = { ...filler, ...b } as SessionEntry;
		for (const maxBytes of [1024 * 1024, 300]) {
			const page = select([a, huge], "e2", { limit: 10 }, maxBytes);
			expect(page).toMatchObject({ truncated: true, hasMore: true });
			expect(page.entries).toHaveLength(1);
			expect(page.entries[0]).toMatchObject({
				type: b.type,
				id: "e2",
				parentId: "e1",
				timestamp: b.timestamp,
			});
			expect(Buffer.byteLength(JSON.stringify(page.entries[0]))).toBeLessThanOrEqual(maxBytes);
		}
		expect(select([a, huge], "e2", { before: "e2" })).toEqual({ entries: [a], leafId: "e2", hasMore: false });
	});

	test("a cut never leaves half an emoji, which strict JSON decoders of clients refuse", () => {
		const [entry] = chain(1);
		// Emoji at both parities: wherever the cut falls, one of them is on it.
		for (const pad of ["", "x"]) {
			const page = select([{ ...entry, data: pad + "😀".repeat(400_000) } as SessionEntry], "e1", { limit: 1 });
			if (!page.truncated) throw new Error("Expected a cut entry");
			const { data } = page.entries[0];
			expect(data).toContain("chars elided");
			expect((data as string).isWellFormed()).toBe(true);
		}
	});

	test("entries that fit a response only one at a time are all read, uncut", () => {
		const entries = chain(3);
		const maxBytes = Buffer.byteLength(JSON.stringify(entries[2])) + 10;
		const pages = [select(entries, "e3", { limit: 3 }, maxBytes)];
		while (pages[0].hasMore)
			pages.unshift(select(entries, "e3", { before: pages[0].entries[0].id, limit: 3 }, maxBytes));
		expect(pages.flatMap<unknown>(page => page.entries)).toEqual(entries);
		expect(pages.some(page => page.truncated)).toBe(false);
	});

	test.each([0, 257, 1.5])("rejects limit %p", limit => {
		expect(() => select(chain(1), "e1", { limit })).toThrow("between 1 and 256");
	});
});

describe("RPC get_entries pages (live server)", () => {
	test("a history over the v2 transport limit opens in pages, including an entry that exceeds it alone", async () => {
		using dir = TempDir.createSync("rpc-entries-pages-");
		const seed = SessionManager.create(dir.path(), dir.join("sessions"));
		seed.appendMessage(userMessage("first"));
		// The shape that broke a real session: many large status events in one entry, over 64 MiB.
		const statusEvents = Array.from({ length: 140 }, () => ({ op: "browser", detail: "x".repeat(500 * 1024) }));
		const hugeId = seed.appendCustomEntry("huge", { statusEvents });
		const lastId = seed.appendMessage(userMessage("last"));
		const expected = seed.getEntries().map(entry => entry.id);
		await seed.ensureOnDisk();
		const sessionFile = seed.getSessionFile()!;
		await seed.close();

		const client = new RpcClient({
			cliPath: path.join(import.meta.dir, "..", "src", "cli.ts"),
			cwd: dir.path(),
			env: {
				HOME: dir.join("home"),
				PI_CODING_AGENT_DIR: dir.join("agent"),
				PI_NO_TITLE: "1",
				PI_TEST_RUNTIME: "1",
			},
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			args: ["--no-extensions", "--no-skills", "--no-tools", "--session", sessionFile],
		});
		try {
			await client.start();
			await expect(client.getEntries()).rejects.toThrow("exceeded the transport limit");

			const pages = [await client.getEntriesPage()];
			while (pages[0].hasMore) pages.unshift(await client.getEntriesPage({ before: pages[0].entries[0].id }));
			const read = pages.flatMap(page => page.entries.map(entry => entry.id));
			// Opening a session may append entries of its own after the seeded ones.
			expect(read.slice(0, expected.length)).toEqual(expected);
			expect(read).toContain(lastId);
			expect(pages.filter(page => page.truncated).map(page => page.entries.map(entry => entry.id))).toEqual([
				[hugeId],
			]);
			await expect(client.getEntriesPage({ before: "missing" })).rejects.toMatchObject({ code: "unknown_before" });
		} finally {
			await client.stop();
		}
	}, 60000);
});

describe("RPC durable history (persisted SessionManager)", () => {
	// Guards Orca's delta sync: reordered append-history, dropped branch siblings, or lost
	// IDs/parentage across close/reopen break `get_entries(since)` consumers.
	test("linear history, branch siblings, and resume preserve IDs/parentage/tree/leaf", async () => {
		await using cwdDir = await TempDir.create("rpc-durable-cwd-");
		await using sessionsDir = await TempDir.create("rpc-durable-sessions-");
		type TreeShape = { id: string; children: TreeShape[] };
		const shape = (nodes: SessionTreeNode[]): TreeShape[] =>
			nodes.map(node => ({ id: node.entry.id, children: shape(node.children) }));
		const ids = (manager: SessionManager) => manager.getEntries().map(entry => entry.id);

		const first = SessionManager.create(cwdDir.path(), sessionsDir.path());
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile()!;
		const [a, b, c] = [1, 2, 3].map(n => first.appendCustomEntry("step", { n }));
		expect(first.getLeafId()).toBe(c);

		// Moving the leaf back keeps append-history stable; appending there adds a sibling subtree.
		first.branch(a);
		expect(first.getLeafId()).toBe(a);
		expect(ids(first)).toEqual([a, b, c]);
		const d = first.appendCustomEntry("step", { n: 4 });
		expect(ids(first)).toEqual([a, b, c, d]);
		expect(first.getLeafId()).toBe(d);
		const treeShape = [
			{
				id: a,
				children: [
					{ id: b, children: [{ id: c, children: [] }] },
					{ id: d, children: [] },
				],
			},
		];
		expect(shape(first.getTree())).toEqual(treeShape);
		const parents = first.getEntries().map(entry => [entry.id, entry.parentId]);
		await first.close();

		const second = await SessionManager.open(sessionFile, sessionsDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(second.getEntries().map(entry => [entry.id, entry.parentId])).toEqual(parents);
			expect(shape(second.getTree())).toEqual(treeShape);
			expect(second.getLeafId()).toBe(d);
			// The exact algorithm Orca runs: delta since a durable cursor on reloaded state.
			const delta = selectRpcEntries(second, { since: b }, MAX_RPC_FRAME_BYTES);
			expect(delta.entries.map(entry => entry.id)).toEqual([c, d]);
			expect(delta.leafId).toBe(d);
			// Cursors follow entries appended after the reload, and ones removed before them.
			const e = second.appendCustomEntry("step", { n: 5 });
			const beforeE = () =>
				selectRpcEntries(second, { before: e, limit: 2 }, MAX_RPC_FRAME_BYTES).entries.map(entry => entry.id);
			expect(beforeE()).toEqual([c, d]);
			await second.discardEntryDurably(c);
			expect(beforeE()).toEqual([b, d]);
		} finally {
			await second.close();
		}
	});
});

type RpcFrame = Record<string, unknown>;

/**
 * One RPC-mode CLI over its stdin/stdout. `next` resolves with the next command response;
 * unsolicited frames (ready, available_commands_update, widget state, etc.) are kept in `pushed`,
 * in arrival order, so they cannot steal another command's correlation slot.
 */
interface RpcServer {
	send(frame: object): void;
	sendRaw(line: string): void;
	next(): Promise<RpcFrame>;
	pushed: RpcFrame[];
	close(): Promise<void>;
}

/**
 * Starts an RPC-mode CLI in a throwaway home.
 * @param sessionArgs CLI flags choosing the session; defaults to no persisted session.
 * @returns The server handle.
 */
async function startRpcServer(sessionArgs: string[] = ["--no-session"]): Promise<RpcServer> {
	const temp = await TempDir.create("rpc-compatible-primitives-");
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "..", "src", "cli.ts"),
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-skills",
			"--no-tools",
			...sessionArgs,
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		],
		{
			cwd: temp.path(),
			env: {
				PATH: Bun.env.PATH,
				HOME: temp.join("home"),
				PI_CODING_AGENT_DIR: temp.join("agent"),
				XDG_CONFIG_HOME: temp.join("config"),
				XDG_DATA_HOME: temp.join("data"),
				XDG_CACHE_HOME: temp.join("cache"),
				CI: "true",
				PI_NO_TITLE: "1",
				// Test runtime: keeps the child off the OS keychain.
				PI_TEST_RUNTIME: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text().catch(() => "");
	const frames = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const pushed: RpcFrame[] = [];
	const sendRaw = (line: string): void => {
		child.stdin.write(`${line}\n`);
		void child.stdin.flush();
	};
	return {
		send: frame => sendRaw(JSON.stringify(frame)),
		sendRaw,
		pushed,
		next: async () => {
			for (;;) {
				const { value, done } = await frames.next();
				if (done) throw new Error(`RPC stream ended early: ${await stderr}`);
				if (!isRecord(value)) continue;
				if (value.type === "response") return value;
				pushed.push(value);
			}
		},
		close: async () => {
			child.kill();
			await child.exited.catch(() => {});
			await temp.remove();
		},
	};
}

describe("RPC local handoff (live server)", () => {
	test("saves the brief of a persisted session and returns its path without changing the session", async () => {
		// Seed a session file with one recorded task.
		using dir = TempDir.createSync("rpc-local-handoff-");
		const seed = SessionManager.create(dir.path(), dir.join("sessions"));
		seed.appendMessage(userMessage("Fix the path resolver."));
		await seed.ensureOnDisk();
		const sessionFile = seed.getSessionFile()!;
		await seed.close();

		// Run the local handoff over RPC and read the brief it reports.
		const server = await startRpcServer(["--session", sessionFile]);
		try {
			const request = (frame: object) => {
				server.send(frame);
				return server.next();
			};
			const before = await request({ type: "get_entries", id: "before" });
			const response = await request({ type: "handoff", id: "local", local: true });
			expect(response).toMatchObject({ id: "local", command: "handoff", success: true });
			const { savedPath } = response.data as { savedPath: string };
			expect(JSON.parse(await Bun.file(savedPath).text())).toMatchObject({
				requests: ["Fix the path resolver."],
			});
			expect(await request({ type: "get_entries", id: "after" })).toEqual({ ...before, id: "after" });

			// A focus would be dropped by the local brief, so the combination is refused.
			expect(
				await request({ type: "handoff", id: "focus", local: true, customInstructions: "parser only" }),
			).toMatchObject({
				id: "focus",
				command: "handoff",
				success: false,
				error: "Local handoff does not take custom instructions",
			});
		} finally {
			await server.close();
		}
	}, 60000);
});

describe("RpcWordPredictor", () => {
	const answer = (suffix: string | null): TextPrediction => ({
		engine: "ngram",
		suggestion: suffix === null ? null : { suffix, confidence: 0.9 },
	});

	test("asks the engine for the prose word ending the line and returns its suffix", async () => {
		const calls: unknown[][] = [];
		const draft = "Check it\nthe weath";
		const predictor = new RpcWordPredictor(async (...args) => {
			calls.push(args);
			return answer("er");
		});
		expect(await predictor.predict("ngram", draft, draft.length)).toBe("er");
		expect(calls).toEqual([["ngram", "Check it\nthe ", "weath"]]);
	});

	test("never asks the engine mid-line or when completion is off", async () => {
		const predictor = new RpcWordPredictor(async () => {
			throw new Error("engine must not be asked");
		});
		expect(await predictor.predict("ngram", "the weath and more", 9)).toBeNull();
		expect(await predictor.predict("off", "the weath", 9)).toBeNull();
	});

	test("no suggestion is null and an unreachable daemon rejects", async () => {
		expect(await new RpcWordPredictor(async () => answer(null)).predict("ngram", "the weath", 9)).toBeNull();
		const down = new RpcWordPredictor(async () => {
			throw new Error("text-predict daemon unavailable");
		});
		await expect(down.predict("ngram", "the weath", 9)).rejects.toThrow("text-predict daemon unavailable");
	});

	test("a burst keeps one request in flight and only the newest waiting one reaches the engine", async () => {
		const first = Promise.withResolvers<TextPrediction>();
		const prefixes: string[] = [];
		const predictor = new RpcWordPredictor(async (_engine, _before, prefix) => {
			prefixes.push(prefix);
			return prefixes.length === 1 ? first.promise : answer(`${prefix}!`);
		});
		const a = predictor.predict("ngram", "w", 1);
		const b = predictor.predict("ngram", "we", 2);
		const c = predictor.predict("ngram", "wea", 3);
		expect(await b).toBeNull();
		expect(prefixes).toEqual(["w"]);
		first.resolve(answer("hat"));
		expect(await a).toBe("hat");
		expect(await c).toBe("wea!");
		expect(prefixes).toEqual(["w", "wea"]);
	});
});

describe("RPC Pi-compatible primitives (live server)", () => {
	// One server for every case: each drives independent commands and reads back only state it set
	// itself (thinking level), so sharing the process spares a CLI cold start per case.
	let server: RpcServer;
	beforeAll(async () => {
		server = await startRpcServer();
	});
	afterAll(() => server.close());

	/** Send one command and resolve with its response. */
	const request = (frame: { type: string; id: string } & Record<string, unknown>) => {
		server.send(frame);
		return server.next();
	};
	const failed = (id: string, command: string) => ({ id, type: "response", command, success: false });
	const succeeded = (id: string, command: string, data?: unknown) => ({
		id,
		type: "response",
		command,
		success: true,
		data,
	});

	test("validates cache warming, sleep prevention, slow mode, and clear_context arguments", async () => {
		expect(await request({ type: "set_cache_warming", id: "bad-warming", mode: "always" })).toEqual({
			...failed("bad-warming", "set_cache_warming"),
			error: "Invalid cache warming mode: always",
		});
		expect(await request({ type: "set_cache_warming", id: "warming-off", mode: "off" })).toEqual(
			succeeded("warming-off", "set_cache_warming", { mode: "off" }),
		);

		// A refused sleep prevention mode leaves the last one in place.
		expect(await request({ type: "set_sleep_prevention", id: "sleep-display", mode: "display" })).toEqual(
			succeeded("sleep-display", "set_sleep_prevention", { mode: "display" }),
		);
		expect(await request({ type: "set_sleep_prevention", id: "bad-sleep", mode: "always" })).toEqual({
			...failed("bad-sleep", "set_sleep_prevention"),
			error: "Invalid sleep prevention mode: always",
		});
		expect(await request({ type: "get_state", id: "sleep-state" })).toMatchObject({
			data: { sleepPrevention: "display" },
		});

		// set_slow_mode rejects a non-boolean before touching the persisted Claude setting.
		expect(await request({ type: "get_state", id: "slow-state" })).toMatchObject({
			data: { slowModeSupported: true, slowModeScope: "global" },
		});
		expect(await request({ type: "set_slow_mode", id: "slow-bad", enabled: "false" })).toEqual({
			...failed("slow-bad", "set_slow_mode"),
			error: "set_slow_mode requires boolean enabled",
		});

		// clear_context empties the conversation in place.
		expect(await request({ type: "clear_context", id: "clear" })).toEqual(
			succeeded("clear", "clear_context", { droppedCount: 0 }),
		);
		expect(await request({ type: "get_state", id: "clear-after" })).toMatchObject({ data: { messageCount: 0 } });
	}, 60000);

	test("local handoff with no recorded task returns null and leaves the session alone", async () => {
		const before = await request({ type: "get_entries", id: "handoff-before" });
		expect(await request({ type: "handoff", id: "handoff-local", local: true })).toEqual(
			succeeded("handoff-local", "handoff", null),
		);
		expect(await request({ type: "get_entries", id: "handoff-after" })).toEqual({
			...before,
			id: "handoff-after",
		});
	}, 60000);

	test("get_entries, get_tree, thinking levels, and command-discovery dialect", async () => {
		const entries = await request({ type: "get_entries", id: "entries-base" });
		const { leafId } = entries.data as { leafId: string | null };
		expect(entries).toMatchObject(succeeded("entries-base", "get_entries", { entries: expect.any(Array) }));
		expect(leafId === null || typeof leafId === "string").toBe(true);
		expect(await request({ type: "get_tree", id: "tree-base" })).toMatchObject(
			succeeded("tree-base", "get_tree", { tree: expect.any(Array), leafId }),
		);

		// Pi-compatible discovery: selectable string levels with `off` first, and `off` round-trips.
		const levels = await request({ type: "get_available_thinking_levels", id: "levels" });
		// Read before matching: bun's toMatchObject rewrites matched asymmetric fields in place.
		const discovered = (levels.data as { levels: unknown[] }).levels;
		expect(levels).toMatchObject(succeeded("levels", "get_available_thinking_levels", { levels: expect.any(Array) }));
		expect(discovered[0]).toBe("off");
		for (const level of discovered) expect(typeof level).toBe("string");
		expect(await request({ type: "set_thinking_level", id: "set-off", level: "off" })).toMatchObject({
			success: true,
		});
		expect(await request({ type: "get_state", id: "state-off" })).toMatchObject({ data: { thinkingLevel: "off" } });

		// Command discovery stays an OMP dialect: the Pi-spelled alias is not served (issue #6).
		expect(await request({ type: "get_available_commands", id: "cmds-a" })).toMatchObject(
			succeeded("cmds-a", "get_available_commands", { commands: expect.any(Array) }),
		);
		expect(await request({ type: "get_commands", id: "cmds-b" })).toMatchObject(failed("cmds-b", "get_commands"));
	}, 60000);

	test("get_available_commands and the startup available_commands_update carry the terminal's icon names", async () => {
		/** Each command's `icon` by name, read from a `commands` array the server sent. */
		const iconsByName = (commands: unknown): Map<string, unknown> => {
			if (!Array.isArray(commands)) throw new Error(`commands is not an array: ${JSON.stringify(commands)}`);
			const icons = new Map<string, unknown>();
			for (const command of commands) {
				if (!isRecord(command) || typeof command.name !== "string") {
					throw new Error(`not a command: ${JSON.stringify(command)}`);
				}
				icons.set(command.name, command.icon);
			}
			return icons;
		};

		const response = await request({ type: "get_available_commands", id: "cmd-icons" });
		expect(response.success).toBe(true);
		if (!isRecord(response.data)) throw new Error(`get_available_commands sent no data: ${JSON.stringify(response)}`);
		const queried = iconsByName(response.data.commands);
		expect(queried.get("rename")).toBe("pencil");
		// A builtin with no icon of its own gets the terminal's generic `action`: none is left without one.
		expect(queried.get("dirs")).toBe("action");
		expect([...queried].filter(([, icon]) => typeof icon !== "string").map(([name]) => name)).toEqual([]);

		// The catalog pushed at startup names the same icons as the one just queried.
		const startup = server.pushed.find(frame => frame.type === "available_commands_update");
		if (!startup) throw new Error("the server pushed no available_commands_update frame");
		const pushed = iconsByName(startup.commands);
		expect(pushed.size).toBeGreaterThan(0);
		expect([...pushed].filter(([name, icon]) => icon !== queried.get(name)).map(([name]) => name)).toEqual([]);
	}, 60000);

	test("ordinary failures preserve ids; malformed JSON stays uncorrelated", async () => {
		for (const frame of [
			{ type: "definitely_not_a_command", id: "unknown-1" },
			{ type: "set_session_name", id: "bad-arg", name: "   " },
			{ type: "get_entries", id: "unknown-since", since: "missing-entry-id" },
		]) {
			expect(await request(frame)).toMatchObject(failed(frame.id, frame.type));
		}
		// The server reports an uncorrelated parse error and keeps serving later commands.
		server.sendRaw("this is not json");
		const parseError = await server.next();
		expect(parseError).toMatchObject({ command: "parse", success: false });
		expect(parseError.id).toBeUndefined();
		expect(await request({ type: "get_state", id: "after-malformed" })).toMatchObject({
			id: "after-malformed",
			success: true,
		});
	}, 60000);

	test("predict_word gates non-prose words and rejects cursors outside the text", async () => {
		// A word inside a fenced block: code never gets ghost text, so no engine is asked.
		const fenced = "Look:\n```ts\nconst val";
		expect(await request({ type: "predict_word", id: "fenced", text: fenced, cursor: fenced.length })).toMatchObject(
			succeeded("fenced", "predict_word", { suffix: null }),
		);
		expect(await request({ type: "predict_word", id: "past-end", text: "hello", cursor: 6 })).toMatchObject(
			failed("past-end", "predict_word"),
		);
		expect(
			await request({
				type: "predict_word_feedback",
				id: "fb-bad",
				text: "hi",
				cursor: 1.5,
				suggestion: "x",
				accepted: true,
			}),
		).toMatchObject(failed("fb-bad", "predict_word_feedback"));
	}, 60000);
});
