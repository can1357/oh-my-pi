import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../src/config/settings";
import { hindsightBackend } from "../src/hindsight/backend";
import { HindsightApi } from "../src/hindsight/client";
import { loadHindsightConfig } from "../src/hindsight/config";
import { HindsightOperationTracker } from "../src/hindsight/operations";
import { createHindsightOutbox, type OutboxEvent } from "../src/hindsight/outbox";
import { HindsightSessionState } from "../src/hindsight/state";
import type { AgentSession, AgentSessionEventListener } from "../src/session/agent-session";
import type { ToolSession } from "../src/tools";
import { MemoryRetainTool } from "../src/tools/memory-retain";
import * as atomicFile from "../src/utils/atomic-file";

interface WireItem {
	document_id: string;
	content: string;
	tags?: string[];
	timestamp: string;
	update_mode: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

let temp: TempDir;
let requests: WireItem[][];
let accepted: WireItem[];
let status: number | ((items: WireItem[]) => number);
let gate: Promise<void> | undefined;
let onRequest: (() => void) | undefined;
let operationId: string | undefined;
let operationStatus: { status: string; error_message?: string } | undefined;
let operationChecks: string[];
let server: Bun.Server<undefined>;
const states: HindsightSessionState[] = [];

beforeEach(() => {
	temp = TempDir.createSync("hindsight-outbox-test-");
	requests = [];
	accepted = [];
	status = 202;
	gate = undefined;
	onRequest = undefined;
	operationId = undefined;
	operationStatus = undefined;
	operationChecks = [];
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method === "PUT") return Response.json({});
			if (request.method === "GET" && url.pathname.includes("/operations/")) {
				const checked = decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf("/") + 1));
				operationChecks.push(checked);
				return Response.json({ operation_id: checked, ...(operationStatus ?? { status: "completed" }) });
			}
			const body = (await request.json()) as { items: WireItem[] };
			requests.push(body.items);
			onRequest?.();
			if (gate) await gate;
			const code = typeof status === "function" ? status(body.items) : status;
			if (code < 300) accepted.push(...body.items);
			return Response.json(operationId ? { operation_id: operationId } : {}, { status: code });
		},
	});
});

afterEach(async () => {
	for (const state of states) state.dispose();
	states.length = 0;
	server.stop(true);
	vi.restoreAllMocks();
	await temp.remove();
});

function fixture(overrides: Record<string, unknown> = {}, sessionId = "session-a", entries: unknown[] = []) {
	const settings = Settings.isolated({
		"memory.backend": "hindsight",
		"hindsight.apiUrl": server.url.origin,
		"hindsight.bankId": "test",
		"hindsight.globalScope": true,
		"hindsight.autoRecall": false,
		"hindsight.autoRetain": false,
		"hindsight.mentalModelsEnabled": false,
		...overrides,
	});
	vi.spyOn(settings, "getAgentDir").mockReturnValue(temp.path());
	const notices: string[] = [];
	const notified = Promise.withResolvers<void>();
	let current: HindsightSessionState | undefined;
	const session = {
		sessionId,
		settings,
		sessionManager: { getCwd: () => "/projects/alpha", getEntries: () => entries },
		getHindsightSessionState: () => current,
		setHindsightSessionState: (next: HindsightSessionState | undefined) => {
			const previous = current;
			current = next;
			if (next) states.push(next);
			return previous;
		},
		emitNotice: (_level: string, message: string) => {
			notices.push(message);
			notified.resolve();
		},
		subscribe: (_listener: AgentSessionEventListener) => () => {},
		proposeHeadRefresh: async () => {},
	};
	const config = loadHindsightConfig(settings);
	const state = new HindsightSessionState({
		agentDir: temp.path(),
		sessionId,
		config,
		bankId: "test",
		retainTags: ["project:alpha"],
		client: new HindsightApi({ baseUrl: config.hindsightApiUrl!, timeouts: { retain: 1000 } }),
		banksSet: new Set(),
		session: session as unknown as AgentSession,
	});
	session.setHindsightSessionState(state);
	const toolSession = { settings, getHindsightSessionState: () => state } as ToolSession;
	const tool = new MemoryRetainTool(toolSession);
	const retain = (id: string, ...contents: string[]) =>
		tool.execute(id, { items: contents.map(content => ({ content })) });
	return {
		state,
		settings,
		session,
		notices,
		notified: notified.promise,
		tool,
		retain,
		drain: () => state.flushRetainQueue(),
	};
}

const outboxDir = () => path.join(temp.path(), "hindsight-outbox");
const quarantineDir = () => path.join(outboxDir(), "quarantine");

/** Undelivered event files, across destinations, with their paths. */
async function eventFiles(): Promise<string[]> {
	try {
		const names = await fs.readdir(outboxDir(), { recursive: true });
		return names
			.filter(name => /omp-retain-[a-f0-9]{32}\.json$/.test(name) && !name.startsWith("quarantine"))
			.map(name => path.join(outboxDir(), name));
	} catch {
		return [];
	}
}

async function events(): Promise<OutboxEvent[]> {
	return Promise.all((await eventFiles()).map(file => Bun.file(file).json()));
}

async function age(file: string, ms: number): Promise<void> {
	const then = new Date(Date.now() - ms);
	await fs.utimes(file, then, then);
}

/** Lists every directory by name, ascending or descending, in place of the filesystem's own order. */
function listByName(direction: "ascending" | "descending"): void {
	const realReaddir = fs.readdir;
	vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
		const listed = await realReaddir(...args);
		// The outbox reads event names from plain listings; a `withFileTypes` one lists destinations.
		if (args.length > 1) return listed;
		const byName = (listed as unknown as string[]).toSorted();
		return direction === "ascending" ? byName : byName.reverse();
	}) as typeof fs.readdir);
}

function eventWithContent(pending: OutboxEvent[], content: string): OutboxEvent {
	const event = pending.find(candidate => candidate.content === content);
	if (!event) throw new Error(`Expected an outbox event containing ${content}`);
	return event;
}

const quarantined = (event: OutboxEvent) => path.join(quarantineDir(), `${event.id}.json`);

/** A session-end transcript snapshot of `documentId`, as `retainSession` persists it. */
const snapshot = (documentId: string, content: string) => ({
	sessionId: "session-a",
	documentId,
	content,
	context: "omp",
	tags: [],
	timestamp: new Date(),
});

async function refusals(...contents: string[]) {
	status = 400;
	const host = fixture();
	await host.retain("refused", ...contents);
	const pending = await events();
	await host.drain();
	host.notices.length = 0;
	requests.length = 0;
	status = 202;
	return { ...host, files: contents.map(content => quarantined(eventWithContent(pending, content))) };
}

describe("Hindsight retain outbox", () => {
	it("persists a sanitized private event before acknowledging, without contacting the API", async () => {
		const { tool } = fixture({ "hindsight.apiToken": "test-sensitive-bearer" });
		const result = await tool.execute("call-1", {
			items: [{ content: "A fact with test-sensi\u001b[31mtive-bearer", context: "review" }],
		});
		expect(result.content[0]).toEqual({ type: "text", text: "1 memory queued." });
		expect(requests).toHaveLength(0);
		const [file] = await eventFiles();
		const raw = await Bun.file(file).text();
		expect(JSON.parse(raw).content).not.toContain("\u001b");
		expect(raw).not.toContain("test-sensitive-bearer");
		if (process.platform !== "win32") {
			expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
			expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		}
	});

	it("rejects invalid batches before publishing even the first item", async () => {
		const { state } = fixture();
		const box = createHindsightOutbox({
			agentDir: temp.path(),
			apiUrl: server.url.origin,
			bankId: "test",
			client: state.client,
			ensureBank: async () => {},
		});
		const event: OutboxEvent = {
			version: 1,
			id: `omp-retain-${"a".repeat(32)}`,
			scope: "project",
			tags: [],
			timestamp: new Date().toISOString(),
			content: "first",
			context: "review",
			sessionId: "session-a",
		};
		await expect(box.enqueue([event, { ...event, id: "plain" }])).rejects.toThrow("Invalid outbox event ID");
		await expect(box.enqueue([event, { ...event, content: "second" }])).rejects.toThrow("duplicate outbox event ID");
		await expect(box.enqueueSnapshot({ ...event, documentId: "" })).rejects.toThrow("document ID");
		expect(await events()).toEqual([]);
	});

	it("quarantines an array ID even when it stringifies to the filename", async () => {
		const host = fixture();
		await host.retain("bad-id", "never send");
		const [file] = await eventFiles();
		const [event] = await events();
		await Bun.write(file, JSON.stringify({ ...event, id: [event.id] }));
		await host.drain();
		expect(requests).toEqual([]);
		expect(await Bun.file(quarantined(event)).exists()).toBe(true);
	});

	it("quarantines a refused current snapshot without retrying it", async () => {
		const host = fixture();
		await host.state.retainQueue.persistTranscript(snapshot("session-a", "refused snapshot"));
		const [event] = await events();
		status = 422;
		await host.drain();
		expect(await Bun.file(quarantined(event)).exists()).toBe(true);
		status = 202;
		await host.drain();
		expect(requests).toHaveLength(1);
		expect(await events()).toEqual([]);
	});

	it("keeps a failed delivery and sends it from the next primary session with its document id and time", async () => {
		const first = fixture();
		await first.retain("call-failure", "survives process exit");
		const [original] = await events();
		status = 503;
		await first.drain();
		expect(await events()).toHaveLength(1);
		expect(first.notices.join(" ")).toContain("1 memory kept in the Hindsight outbox");
		first.state.dispose();

		status = 202;
		const next = fixture({}, "session-b");
		await hindsightBackend.start({
			session: next.session as unknown as AgentSession,
			settings: next.settings,
			modelRegistry: undefined!,
			agentDir: temp.path(),
			taskDepth: 0,
		});
		await next.session.getHindsightSessionState()!.flushRetainQueue();
		expect(accepted).toHaveLength(1);
		expect(accepted[0].document_id).toBe(original.id);
		expect(accepted[0].update_mode).toBe("replace");
		expect(Date.parse(accepted[0].timestamp)).toBe(Date.parse(original.timestamp));
		expect(await events()).toEqual([]);
	});

	it("drains a remaining-turn transcript kept by a shutdown abort from the next session, once", async () => {
		const entries: unknown[] = [
			{ type: "message", message: { role: "user", content: "question 1" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "answer 1" }] } },
		];
		// The state starts tracking before the turn lands, then the turn arrives.
		const tracked: unknown[] = [];
		const first = fixture({ "hindsight.autoRetain": true, "hindsight.retainEveryNTurns": 1 }, "session-a", tracked);
		tracked.push(...entries);

		// Stall the direct send at the server, then abort it as the shutdown budget does.
		const requested = Promise.withResolvers<void>();
		gate = Promise.withResolvers<void>().promise;
		onRequest = () => requested.resolve();
		const cancel = new AbortController();
		const retaining = first.state.retainRemainingTurns(cancel.signal);
		await requested.promise;
		cancel.abort();
		await retaining;
		onRequest = undefined;
		gate = undefined;

		const [persisted] = await events();
		expect(persisted.documentId).toBe("session-a");
		expect(persisted.content).toContain("question 1");
		expect(persisted.content).toContain("answer 1");
		first.state.dispose();

		// A fresh session with the same transcript adds no turn; startup drains the kept payload.
		const next = fixture({ "hindsight.autoRetain": true, "hindsight.retainEveryNTurns": 1 }, "session-a", entries);
		await hindsightBackend.start({
			session: next.session as unknown as AgentSession,
			settings: next.settings,
			modelRegistry: undefined!,
			agentDir: temp.path(),
			taskDepth: 0,
		});
		const resumed = next.session.getHindsightSessionState()!;
		await resumed.flushRetainQueue();
		expect(accepted).toHaveLength(1);
		expect(accepted[0].document_id).toBe("session-a");
		expect(accepted[0].content).toContain("question 1");
		expect(accepted[0].update_mode).toBe("replace");
		expect(await events()).toEqual([]);

		const sent = requests.length;
		await resumed.flushRetainQueue();
		expect(requests).toHaveLength(sent);
	});

	it("leaves a shutdown snapshot persisted mid-flush to its direct send, not a re-drain", async () => {
		const host = fixture({ "hindsight.autoRetain": true, "hindsight.retainEveryNTurns": 1 });
		await host.retain("before-flush", "written before the snapshot");

		const stall = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		gate = stall.promise;
		onRequest = () => requested.resolve();
		const flushing = host.state.flushRetainQueue();
		await requested.promise;

		// The direct send is still in flight, but the durable copy lands after the drain's snapshot.
		await host.state.retainQueue.persistTranscript(snapshot("session-a", "shutdown snapshot"));
		stall.resolve();
		onRequest = undefined;
		gate = undefined;
		await flushing;

		// The in-flight flush does not send it a second time beside the direct send.
		expect(accepted.map(item => item.content)).toEqual(["written before the snapshot"]);
		expect((await events()).map(event => event.content)).toEqual(["shutdown snapshot"]);

		// A copy the direct send never acknowledged goes out with the next drain.
		await host.drain();
		expect(accepted.map(item => item.content)).toEqual(["written before the snapshot", "shutdown snapshot"]);
		expect(accepted[1].document_id).toBe("session-a");
		expect(await events()).toEqual([]);
	});

	it("drains queued last-turn snapshots for different ranges in publication order", async () => {
		const host = fixture();
		await host.state.retainQueue.persistTranscript(snapshot("session-a-1-1", "first range"));
		await host.state.retainQueue.persistTranscript(snapshot("session-a-1-2", "second range"));

		await host.state.flushRetainQueue();
		expect(accepted.map(item => item.content)).toEqual(["first range", "second range"]);
		expect(accepted.map(item => item.document_id)).toEqual(["session-a-1-1", "session-a-1-2"]);
		expect(await events()).toEqual([]);
	});

	it("replaces a pending stale snapshot with a newer one for the same document", async () => {
		const host = fixture();
		await host.state.retainQueue.persistTranscript(snapshot("session-a", "stale snapshot"));
		await host.state.retainQueue.persistTranscript(snapshot("session-a", "newer snapshot"));
		expect((await events()).map(event => event.content)).toEqual(["newer snapshot"]);

		await host.state.flushRetainQueue();
		expect(accepted.map(item => item.content)).toEqual(["newer snapshot"]);
		expect(accepted[0].document_id).toBe("session-a");
		expect(await events()).toEqual([]);
	});

	it.each([202, 422])("keeps a newer snapshot when the in-flight one receives HTTP %d", async response => {
		status = response;
		const host = fixture();
		await host.state.retainQueue.persistTranscript(snapshot("session-a", "stale snapshot"));

		const stall = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		gate = stall.promise;
		onRequest = () => requested.resolve();
		const flushing = host.state.flushRetainQueue();
		await requested.promise;
		await host.state.retainQueue.persistTranscript(snapshot("session-a", "newer snapshot"));
		stall.resolve();
		onRequest = undefined;
		gate = undefined;
		await flushing;

		// Neither acknowledging nor quarantining the stale send may remove its replacement.
		expect((await events()).map(event => event.content)).toEqual(["newer snapshot"]);

		status = 202;
		await host.drain();
		expect(requests.flat().map(item => item.content)).toEqual(["stale snapshot", "newer snapshot"]);
		expect(accepted.at(-1)?.content).toBe("newer snapshot");
		expect(await events()).toEqual([]);
	});

	it("does not send a snapshot a direct send discarded or a newer one replaced after the drain read it", async () => {
		const host = fixture();
		await host.retain("tool", "tool memory");
		await host.state.retainQueue.persistTranscript(snapshot("discarded", "discarded snapshot"));
		await host.state.retainQueue.persistTranscript(snapshot("replaced", "stale snapshot"));

		// The tool memory's tag set goes first; the snapshots change while its request is in flight.
		const stall = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		gate = stall.promise;
		onRequest = () => requested.resolve();
		const flushing = host.state.flushRetainQueue();
		await requested.promise;
		await host.state.retainQueue.discardDocument("session-a", "discarded");
		await host.state.retainQueue.persistTranscript(snapshot("replaced", "newer snapshot"));
		stall.resolve();
		onRequest = undefined;
		gate = undefined;
		await flushing;

		expect(accepted.map(item => item.content)).toEqual(["tool memory"]);
		await host.drain();
		expect(accepted.map(item => item.content)).toEqual(["tool memory", "newer snapshot"]);
		expect(await events()).toEqual([]);
	});

	it("sends a full-session transcript after a drain delivering an older snapshot of it, not before", async () => {
		const tracked: unknown[] = [];
		const host = fixture(
			{ "hindsight.autoRetain": true, "hindsight.retainEveryNTurns": 1, "hindsight.retainMode": "full-session" },
			"session-a",
			tracked,
		);
		await host.state.retainQueue.persistTranscript(snapshot("session-a", "stale snapshot"));
		tracked.push(
			{ type: "message", message: { role: "user", content: "question 1" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "answer 1" }] } },
		);

		// Stall only the drain's request; the direct send would otherwise be answered at once.
		const stall = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		gate = stall.promise;
		onRequest = () => requested.resolve();
		const flushing = host.drain();
		await requested.promise;
		gate = undefined;
		// Release the drain once the direct send either queues behind it or reaches the server first.
		const ready = Promise.withResolvers<void>();
		onRequest = () => ready.resolve();
		const queue = host.state.retainQueue;
		const deliverExclusively = queue.deliverExclusively.bind(queue);
		vi.spyOn(queue, "deliverExclusively").mockImplementation(deliver => {
			ready.resolve();
			return deliverExclusively(deliver);
		});
		const retaining = host.state.retainRemainingTurns();
		await ready.promise;
		onRequest = undefined;
		stall.resolve();
		await Promise.all([flushing, retaining]);

		expect(accepted.map(item => item.document_id)).toEqual(["session-a", "session-a"]);
		expect(accepted[0].content).toBe("stale snapshot");
		expect(accepted[1].content).toContain("question 1");
		expect(await events()).toEqual([]);
	});

	it("makes a concurrent flush wait for the re-drain the in-flight flush starts", async () => {
		const host = fixture();
		await host.retain("before-flush", "written before the snapshot");

		const stall = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		gate = stall.promise;
		onRequest = () => requested.resolve();
		const owner = host.state.flushRetainQueue();
		await requested.promise;
		await host.retain("mid-flush", "written mid-flush");
		const waiter = host.state.flushRetainQueue();
		stall.resolve();
		onRequest = undefined;
		gate = undefined;

		// The waiter resolves only after the owner's re-drain delivered the late event.
		await waiter;
		expect(accepted.map(item => item.content)).toEqual(["written before the snapshot", "written mid-flush"]);
		expect(await events()).toEqual([]);
		await owner;
	});

	it("re-drains a mid-flush event published alongside a retried copy of it", async () => {
		const host = fixture();
		await host.retain("before-flush", "written before the snapshot");

		const stall = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		gate = stall.promise;
		onRequest = () => requested.resolve();
		const owner = host.state.flushRetainQueue();
		await requested.promise;
		// A retried tool call overlaps the original: one publishes the event, the other finds it and adds nothing.
		await Promise.all([host.retain("mid-flush", "written mid-flush"), host.retain("mid-flush", "written mid-flush")]);
		stall.resolve();
		onRequest = undefined;
		gate = undefined;

		// The owner's re-drain delivers it; nothing waits on disk for the debounce timer.
		await owner;
		expect(accepted.map(item => item.content)).toEqual(["written before the snapshot", "written mid-flush"]);
		expect(await events()).toEqual([]);
	});

	it("does not re-drain right after a failed drain, for the owner or a waiter", async () => {
		const host = fixture();
		await host.retain("before-flush", "written before the snapshot");

		status = 503;
		const stall = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		gate = stall.promise;
		onRequest = () => requested.resolve();
		const owner = host.state.flushRetainQueue();
		await requested.promise;
		// Published mid-drain: an immediate re-drain would retry the outage before its backoff.
		await host.retain("mid-flush", "written mid-flush");
		const waiter = host.state.flushRetainQueue();
		stall.resolve();
		onRequest = undefined;
		gate = undefined;
		await Promise.all([owner, waiter]);

		expect(requests).toHaveLength(1);
		expect(await events()).toHaveLength(2);
	});

	it("deduplicates a retried call, but not a distinct call or a reused call id with new content", async () => {
		const { retain, drain } = fixture();
		await retain("call-duplicate", "same fact");
		await retain("call-duplicate", "same fact");
		expect(await events()).toHaveLength(1);
		await drain();
		await retain("call-duplicate", "same fact");
		await retain("call-distinct", "same fact");
		// Provider tool call ids are not guaranteed unique: a reused id with new content
		// must neither be dropped nor replace the delivered memory.
		await retain("call-duplicate", "different fact");
		await drain();
		expect(accepted).toHaveLength(4);
		expect(new Set(accepted.map(item => item.document_id)).size).toBe(3);
	});

	it("sends each captured tag set in its own request, global memories untagged", async () => {
		const first = fixture();
		await first.tool.execute("mixed", { items: [{ content: "project" }, { content: "global", scope: "global" }] });
		const second = fixture({}, "other");
		second.state.retainTags = ["project:beta"];
		await second.retain("beta", "other project");
		await first.drain();
		expect(requests).toHaveLength(3);
		const tags = Object.fromEntries(requests.flat().map(item => [item.content, item.tags]));
		expect(tags).toEqual({ project: ["project:alpha"], global: undefined, "other project": ["project:beta"] });
	});

	// Events written within one tick of a filesystem's clock share an mtime, and a directory lists them in an
	// order of its own (ext4 by a name hash seeded per filesystem). The mtimes are tied and the listing is fixed
	// by name both ways, so a delivery order that rests on either fails one of the two on every filesystem.
	it.each(["ascending", "descending"] as const)(
		"delivers events in the order they were queued when their mtimes tie and the directory lists them by name %s",
		async direction => {
			const first = fixture();
			const second = fixture({}, "session-b");
			await first.retain("first-call", "one", "two", "three");
			await second.retain("second-call", "four", "five");
			await first.retain("third-call", "six");
			const tick = new Date();
			for (const file of await eventFiles()) await fs.utimes(file, tick, tick);
			listByName(direction);

			await first.drain();
			expect(requests).toHaveLength(1);
			expect(accepted.map(item => item.content)).toEqual(["one", "two", "three", "four", "five", "six"]);
		},
	);

	it("delivers an older release's events, which carry no sequence, before newer ones and by mtime", async () => {
		const { retain, drain } = fixture();
		await retain("older-release", "older first", "older second");
		// Rewrite both as an older release published them: no sequence, and a second apart.
		const now = Date.now();
		for (const file of await eventFiles()) {
			const older = (await Bun.file(file).json()) as OutboxEvent;
			delete older.sequence;
			await Bun.write(file, JSON.stringify(older));
			const at = new Date(now - (older.content === "older first" ? 2_000 : 1_000));
			await fs.utimes(file, at, at);
		}
		await retain("this-release", "newer");
		// The sequenced event gets the oldest mtime, so only its sequence can put it after the older release's.
		for (const file of await eventFiles()) {
			if (((await Bun.file(file).json()) as OutboxEvent).content !== "newer") continue;
			const at = new Date(now - 3_000);
			await fs.utimes(file, at, at);
		}
		listByName("descending");

		await drain();
		expect(accepted.map(item => item.content)).toEqual(["older first", "older second", "newer"]);
		expect(await events()).toEqual([]);
	});

	it("queues nothing when the call's sequence would pass the largest safe integer", async () => {
		const { retain, drain } = fixture();
		await retain("near-the-end", "last but one");
		const [file] = await eventFiles();
		const event = (await Bun.file(file).json()) as OutboxEvent;
		await Bun.write(file, JSON.stringify({ ...event, sequence: Number.MAX_SAFE_INTEGER - 1 }));
		await Bun.write(
			path.join(path.dirname(file), "sequence"),
			JSON.stringify({ next: Number.MAX_SAFE_INTEGER, events: [path.basename(file)] }),
		);

		await expect(retain("crosses", "one", "two")).rejects.toThrow(/NOT queued/);
		expect(await eventFiles()).toEqual([file]);
		await retain("fits", "last");
		// The pending event now holds the largest safe integer, so not even one more item fits.
		await expect(retain("past-the-end", "one more")).rejects.toThrow(/NOT queued/);
		expect(await eventFiles()).toHaveLength(2);
		await drain();
		expect(accepted.map(item => item.content)).toEqual(["last but one", "last"]);
		expect(await events()).toEqual([]);
	});

	it("numbers a call after events an older, scan-numbering release published beside this one", async () => {
		const { retain, drain } = fixture();
		await retain("first", "first");
		const [file] = await eventFiles();
		const first = (await Bun.file(file).json()) as OutboxEvent;
		// That release numbers each call one past the pending events and leaves the sequence record alone.
		for (const [index, content] of ["older release one", "older release two"].entries()) {
			const id = `omp-retain-${String(index).repeat(32)}`;
			const older = { ...first, id, content, sequence: first.sequence! + 1 + index };
			await Bun.write(path.join(path.dirname(file), `${id}.json`), JSON.stringify(older));
		}
		await retain("after", "after");
		// The last call gets the oldest mtime, so only its sequence can put it after the older release's.
		for (const pending of await eventFiles()) {
			if (((await Bun.file(pending).json()) as OutboxEvent).content !== "after") continue;
			const at = new Date(Date.now() - 3_000);
			await fs.utimes(pending, at, at);
		}

		await drain();
		expect(accepted.map(item => item.content)).toEqual(["first", "older release one", "older release two", "after"]);
	});

	it("rejects a call that would overflow the outbox without writing any of it", async () => {
		const { retain } = fixture();
		await retain("first", "kept");
		const dir = path.dirname((await eventFiles())[0]);
		await Promise.all(
			Array.from({ length: 998 }, (_, index) =>
				Bun.write(path.join(dir, `omp-retain-${index.toString(16).padStart(32, "0")}.json`), "{}"),
			),
		);
		await expect(retain("overflow", "extra", "too many")).rejects.toThrow(/outbox full/);
		expect(await eventFiles()).toHaveLength(999);
		await retain("last-slot", "fits");
		expect(await eventFiles()).toHaveLength(1000);
	});

	it("quarantines only the item a refused batch was refused for, and never resends it", async () => {
		status = items => (items.some(item => item.content === "invalid server input") ? 422 : 202);
		const { retain, drain, notices } = fixture();
		await retain("mixed", "valid memory", "invalid server input");
		const refused = (await events()).find(event => event.content === "invalid server input")!;
		await drain();
		expect(accepted.map(item => item.content)).toEqual(["valid memory"]);
		expect(await events()).toEqual([]);
		expect(await fs.readdir(quarantineDir())).toEqual([`${refused.id}.json`]);
		expect(notices.join(" ")).toContain("1 Hindsight memory moved to");
		const sent = requests.length;
		await drain();
		expect(requests).toHaveLength(sent);
	});

	it("keeps an auth failure for retry and delivers it once the server accepts", async () => {
		status = 401;
		const { retain, drain } = fixture();
		await retain("auth-outage", "kept through an expired token");
		await drain();
		expect(await events()).toHaveLength(1);
		status = 202;
		await drain();
		expect(accepted.map(item => item.content)).toEqual(["kept through an expired token"]);
		expect(await events()).toEqual([]);
	});

	it("keeps delivery and quarantine notices when a reviewed file disappears during cleanup", async () => {
		const {
			retain,
			drain,
			notices,
			files: expiredFiles,
		} = await refusals("first expired refusal", "second expired refusal");
		for (const file of expiredFiles) await age(file, 31 * DAY_MS);

		status = items => (items.some(item => item.content === "new refusal") ? 400 : 202);
		await retain("mixed-delivery", "valid memory", "new refusal");
		const newRefusal = eventWithContent(await events(), "new refusal");

		const realStat = fs.stat;
		const realRm = fs.rm;
		let vanished = false;
		vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
			if (expiredFiles.includes(String(args[0])) && !vanished) {
				vanished = true;
				await realRm(args[0], { force: true });
			}
			return realStat(...args);
		}) as typeof fs.stat);

		await drain();
		expect(vanished).toBe(true);
		expect(accepted.map(item => item.content)).toEqual(["valid memory"]);
		expect(await fs.readdir(quarantineDir())).toEqual([`${newRefusal.id}.json`]);
		expect(notices.filter(notice => notice.includes("Hindsight memory moved to"))).toHaveLength(1);
		expect(notices.join(" ")).not.toContain("Hindsight outbox unavailable");
	});

	it("keeps a successful delivery when quarantine cleanup fails", async () => {
		const { retain, drain, notices } = fixture();
		await retain("valid-delivery", "valid memory");
		const realReaddir = fs.readdir;
		vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
			if (String(args[0]) === quarantineDir()) throw new Error("simulated quarantine cleanup failure");
			return realReaddir(...args);
		}) as typeof fs.readdir);

		await drain();
		expect(accepted.map(item => item.content)).toEqual(["valid memory"]);
		expect(await events()).toEqual([]);
		expect(notices).toEqual([]);
	});

	it("deletes expired quarantined events on an empty drain", async () => {
		const first = await refusals("expired refused", "recent refused");
		const [expired, recent] = first.files;
		await age(expired, 31 * DAY_MS);
		await age(recent, 29 * DAY_MS);
		const second = fixture({}, "session-b");

		await second.drain();
		expect(await fs.readdir(quarantineDir())).toEqual([path.basename(recent)]);
		expect(requests).toHaveLength(0);
		expect([...first.notices, ...second.notices]).toEqual([]);
	});

	it("serializes concurrent quarantine pruning", async () => {
		const first = await refusals("expired refused");
		const [expiredFile] = first.files;
		await age(expiredFile, 31 * DAY_MS);
		const second = fixture({}, "session-b");

		const realStat = fs.stat;
		const realRm = fs.rm;
		const expiredRemoved = Promise.withResolvers<void>();
		let expiredStats = 0;
		vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
			if (String(args[0]) === expiredFile && ++expiredStats > 1) await expiredRemoved.promise;
			return realStat(...args);
		}) as typeof fs.stat);
		vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
			try {
				return await realRm(...args);
			} finally {
				if (String(args[0]) === expiredFile) expiredRemoved.resolve();
			}
		});

		await Promise.all([first.drain(), second.drain()]);
		expect(await fs.readdir(quarantineDir())).toEqual([]);
		expect(requests).toHaveLength(0);
		expect([...first.notices, ...second.notices]).toEqual([]);
	});

	it("starts a new quarantine review period before a concurrent prune", async () => {
		const first = fixture();
		const second = fixture({}, "session-b");
		await first.retain("stale-undelivered", "stale undelivered");
		const stale = eventWithContent(await events(), "stale undelivered");
		const staleFile = (await eventFiles())[0];
		if (!staleFile) throw new Error("Expected the stale event file");
		await age(staleFile, 31 * DAY_MS);

		let inFlightFs = 0;
		let fsIdle = Promise.withResolvers<void>();
		const trackFs = async <T>(op: () => Promise<T>): Promise<T> => {
			inFlightFs++;
			try {
				return await op();
			} finally {
				if (--inFlightFs === 0) {
					fsIdle.resolve();
					fsIdle = Promise.withResolvers<void>();
				}
			}
		};
		const waitForIdleFs = async () => {
			for (let tick = 0; tick < 5; tick++) {
				while (inFlightFs > 0) await fsIdle.promise;
				await Promise.resolve();
			}
		};

		const realReaddir = fs.readdir;
		const realStat = fs.stat;
		const realRm = fs.rm;
		const realUtimes = fs.utimes;
		let concurrentDrain: Promise<void> | undefined;
		vi.spyOn(fs, "readdir").mockImplementation(((...args: Parameters<typeof fs.readdir>) =>
			trackFs(() => realReaddir(...args))) as typeof fs.readdir);
		vi.spyOn(fs, "stat").mockImplementation(((...args: Parameters<typeof fs.stat>) =>
			trackFs(() => realStat(...args))) as typeof fs.stat);
		vi.spyOn(fs, "rm").mockImplementation((...args) => trackFs(() => realRm(...args)));
		vi.spyOn(fs, "utimes").mockImplementation(async (...args) => {
			if (String(args[0]) === quarantined(stale) && !concurrentDrain) {
				concurrentDrain = second.drain();
				await waitForIdleFs();
			}
			return realUtimes(...args);
		});

		await first.drain();
		if (!concurrentDrain) throw new Error("Expected the concurrent empty drain");
		await concurrentDrain;
		expect(await fs.readdir(quarantineDir())).toEqual([`${stale.id}.json`]);
		expect(requests).toHaveLength(0);
		expect(first.notices).toHaveLength(1);
		expect(first.notices[0]).toContain("1 Hindsight memory moved to");
		expect(second.notices).toEqual([]);
	});

	it("retries a transient failure on its own backoff timer", async () => {
		status = 503;
		vi.useFakeTimers();
		try {
			const { retain, drain } = fixture();
			await retain("automatic-retry", "deliver after recovery");
			await drain();
			const retried = Promise.withResolvers<void>();
			onRequest = retried.resolve;
			status = 202;
			// First backoff: the 5 s debounce interval with at most +20% jitter.
			vi.advanceTimersByTime(6_000);
			await retried.promise;
			await drain();
			expect(accepted.map(item => item.content)).toEqual(["deliver after recovery"]);
			expect(await events()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets one drainer send while another holds the destination", async () => {
		const release = Promise.withResolvers<void>();
		const received = Promise.withResolvers<void>();
		gate = release.promise;
		onRequest = received.resolve;
		const first = fixture();
		const second = fixture({}, "other");
		await first.retain("race", "one send");
		const firstDrain = first.drain();
		await received.promise;
		await second.drain();
		release.resolve();
		await firstDrain;
		expect(requests).toHaveLength(1);
		expect(await events()).toEqual([]);
	});

	it("delivers nothing from a multi-item call that fails midway, even to a drain running alongside it", async () => {
		const midBatch = Promise.withResolvers<void>();
		const drainerSettled = Promise.withResolvers<void>();
		const write = atomicFile.writeFileAtomically;
		vi.spyOn(atomicFile, "writeFileAtomically").mockImplementation(async (filePath, content, mode) => {
			// Park the second item's publication with the batch half-written; the
			// concurrent drain below runs to completion before the call fails and rolls back.
			if (content.includes("second of the failed batch")) {
				midBatch.resolve();
				await drainerSettled.promise;
				throw new Error("simulated outbox write failure");
			}
			return write(filePath, content, mode);
		});

		const first = fixture();
		const second = fixture({}, "session-b");
		let enqueueError: unknown;
		const enqueue = (async () => {
			try {
				await first.retain("concurrent-drain-race", "first of the failed batch", "second of the failed batch");
			} catch (error) {
				enqueueError = error;
			}
		})();
		// The first item is on disk and the enqueue holds the destination's queue lock mid-batch.
		await midBatch.promise;
		const drain = second.drain();
		drain.then(
			() => drainerSettled.resolve(),
			() => drainerSettled.resolve(),
		);
		await enqueue;
		await drain;

		expect(enqueueError).toBeInstanceOf(Error);
		expect((enqueueError as Error).message).toMatch(/NOT queued/);
		expect(requests.flat().map(item => item.content)).toEqual([]);
		expect(await events()).toEqual([]);
	});

	it("quarantines malformed events, and other destinations' events only once they are 7 days old", async () => {
		const { retain, drain } = fixture();
		await retain("own", "moved to another destination");
		const [ownFile] = await eventFiles();
		const foreignDir = path.join(outboxDir(), "0123456789abcdef");
		const foreignFile = path.join(foreignDir, path.basename(ownFile));
		await fs.mkdir(foreignDir);
		await fs.rename(ownFile, foreignFile);
		const malformed = path.join(path.dirname(ownFile), `omp-retain-${"f".repeat(32)}.json`);
		await Bun.write(malformed, "{");

		await drain();
		expect(await fs.readdir(quarantineDir())).toEqual([path.basename(malformed)]);
		expect(await eventFiles()).toEqual([foreignFile]);

		await age(foreignFile, 8 * DAY_MS);
		await drain();
		expect(await eventFiles()).toEqual([]);
		expect(requests).toHaveLength(0);
	});

	it("records accepted operation ids before deleting the outbox event", async () => {
		operationId = "11111111-1111-4111-8111-111111111111";
		const remainingAtRecord: number[] = [];
		const record = HindsightOperationTracker.prototype.record;
		vi.spyOn(HindsightOperationTracker.prototype, "record").mockImplementation(async function (
			this: HindsightOperationTracker,
			response,
		) {
			remainingAtRecord.push((await eventFiles()).length);
			return record.call(this, response);
		});
		const { retain, drain } = fixture();

		await retain("order", "keep the event until its operation is durable");
		await drain();

		expect(remainingAtRecord).toEqual([1]);
		expect(await events()).toEqual([]);
	});

	it("reports an accepted async retain whose Hindsight operation later fails", async () => {
		vi.useFakeTimers();
		try {
			operationId = "11111111-1111-4111-8111-111111111111";
			operationStatus = { status: "failed", error_message: "extraction failed" };
			const { retain, drain, notices, notified, state } = fixture();
			await retain("tracked", "remember this");
			await drain();

			vi.advanceTimersByTime(1_000);
			await notified;
			expect(operationChecks).toEqual([operationId]);
			expect(notices).toEqual([
				"Hindsight memory retention failed for operation 11111111-1111-4111-8111-111111111111: extraction failed",
			]);
			state.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails the tool call before acknowledging when the outbox is unwritable", async () => {
		await Bun.write(outboxDir(), "not a directory");
		const { retain } = fixture();
		await expect(retain("unwritable", "must not vanish")).rejects.toThrow();
		expect(requests).toHaveLength(0);
	});
});
