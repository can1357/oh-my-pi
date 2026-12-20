/**
 * Contract: a collab guest's Agent Hub transcript viewer shows a host
 * subagent's transcript whole after the host rewrites it in place, as pruning
 * an old tool output does, also when the rewritten file stays longer than the
 * byte the viewer had read up to. A real SessionManager writes the transcript,
 * a real CollabHost serves it, and a real CollabGuestLink reads it.
 *
 * The host answers `newSize: 0` to a read that names another file than the
 * transcript is now, flagged `atRecordStart` or not, and to a flagged read
 * when no record ends right before `fromByte`; every other read as before. So
 * a rewrite that leaves a record ending at the viewer's cursor is seen too: one
 * that keeps the size, and the header and title rewrites. The activity index,
 * whose cursor can sit inside a record, sees a rewrite by the file alone.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/host";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type { AgentHubRemote } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SESSION_TITLE_SLOT_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import type { TranscriptFileIdentity } from "@oh-my-pi/pi-wire";
import { AgentActivityIndex } from "../../src/activity";
import { AgentTranscriptViewerModel } from "../../src/ui/overlays/panels/agent-transcript-viewer-model";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	defer,
	guestContext,
	hostContext,
	joinWelcomed,
	type RawGuest,
	runDeferred,
	startHost,
	until,
} from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

// The guest writes its replica under getConfigRootDir(): keep it out of the real ~/.omp.
const homeDir = TempDir.createSync("pi-collab-transcript-rewrite-home-");
const authStorage = createInMemoryAuthStorage();
let modelRegistry: ModelRegistry;
let model: Model;
let homedirSpy: Mock<typeof os.homedir>;

beforeAll(() => {
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
});

afterEach(runDeferred);

afterAll(async () => {
	uninstallInMemoryRelay();
	authStorage.close();
	homedirSpy.mockRestore();
	refreshDirsFromEnv();
	await homeDir.remove().catch(() => {});
});

/** Start a host and join it from a real guest; returns the guest. */
async function joinedGuest(): Promise<CollabGuestLink> {
	const host = await startHost(hostContext({ sessionManager: SessionManager.inMemory() }));
	const dir = TempDir.createSync("pi-collab-transcript-rewrite-guest-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const guest = new CollabGuestLink(guestContext({ sessionManager: manager, session }));
	defer(async () => {
		await guest.leave("test cleanup").catch(() => {});
		await session.dispose().catch(() => {});
		await dir.remove().catch(() => {});
	});
	await guest.join(host.link);
	return guest;
}

/** The Agent Hub transcript viewer of `agentId`, reading through `remote`. */
function viewerOf(remote: AgentHubRemote, agentId: string): AgentTranscriptViewerModel {
	const viewer = new AgentTranscriptViewerModel({
		agentId,
		transcript: agentTranscriptSource,
		registry: { get: () => undefined },
		remote,
		terminalRows: () => 24,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
		pollMs: 20,
	});
	defer(() => viewer.dispose());
	return viewer;
}

const shown = (viewer: AgentTranscriptViewerModel) => viewer.blocks().map(block => `${block.kind}:${block.id}`);

/** A user request, the assistant's tool call and its result: three viewer blocks. */
function appendToolTurn(manager: SessionManager, tag: string, output: string): void {
	manager.appendMessage({ role: "user", content: `${tag} request`, timestamp: Date.now() });
	manager.appendMessage({
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: `${tag}-call`, name: "bash", arguments: { command: tag } }],
		stopReason: "toolUse",
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: `${tag}-call`,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		isError: false,
		timestamp: Date.now(),
	});
}

/** A subagent session with a tool turn and a long final answer: four viewer blocks. */
function answeredSession(): { dir: TempDir; sessionFile: string; manager: SessionManager } {
	const dir = TempDir.createSync("pi-collab-transcript-rewrite-sub-");
	const manager = SessionManager.create(dir.path(), dir.join("sessions"));
	appendToolTurn(manager, "first", "a".repeat(100));
	manager.appendMessage(createAssistantMessage(`done ${"d".repeat(400)}`));
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file path");
	const session = { dir, sessionFile, manager };
	defer(async () => {
		await session.manager.close();
		await dir.remove().catch(() => {});
	});
	return session;
}

/** Close the session, drop the title slot its transcript starts with, and open it again. */
async function withoutTitleSlot(session: { dir: TempDir; sessionFile: string; manager: SessionManager }) {
	await session.manager.close();
	const text = fs.readFileSync(session.sessionFile, "utf8");
	fs.writeFileSync(session.sessionFile, text.slice(text.indexOf("\n") + 1));
	return SessionManager.open(session.sessionFile, session.dir.join("sessions"));
}

/** The bytes from the start of the transcript's last assistant record to its end. */
function fromLastAnswer(sessionFile: string): number {
	const lines = fs.readFileSync(sessionFile, "utf8").split("\n").slice(0, -1);
	let bytes = 0;
	for (let at = lines.length - 1; at >= 0; at--) {
		bytes += Buffer.byteLength(lines[at]!) + 1;
		const entry = JSON.parse(lines[at]!);
		if (entry.type === "message" && entry.message.role === "assistant") return bytes;
	}
	throw new Error("Expected an assistant record");
}

/**
 * A real guest's viewer of `sessionFile` reads it to its end. `rewrite` then gets the bytes from the last
 * answer's record to that end, and must leave a record ending right before the viewer's cursor. Returns
 * that viewer after three more reads, and a fresh viewer of the rewritten transcript.
 */
async function viewersAcross(
	sessionFile: string,
	rewrite: (tail: number) => Promise<unknown>,
): Promise<{ open: AgentTranscriptViewerModel; fresh: AgentTranscriptViewerModel }> {
	const id = `RewrittenSub-${crypto.randomUUID()}`;
	const registry = AgentRegistry.global();
	const ref = registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile });
	defer(() => registry.unregister(id, ref));
	const guest = await joinedGuest();
	let reads = 0;
	const open = viewerOf(
		{
			...guest.hubRemote,
			readTranscript: async (agentId, fromByte, options) => {
				const result = await guest.hubRemote.readTranscript(agentId, fromByte, options);
				reads++;
				return result;
			},
		},
		id,
	);
	await until(() => shown(open).length === 4, "the transcript never reached the viewer");
	const cursor = fs.statSync(sessionFile).size;
	await rewrite(fromLastAnswer(sessionFile));
	expect(fs.readFileSync(sessionFile)[cursor - 1]).toBe(0x0a);
	// The third read after the rewrite comes after any start-over the first two led to.
	const seen = reads;
	await until(() => reads >= seen + 3, "the viewer stopped reading");
	const fresh = viewerOf(guest.hubRemote, id);
	await until(() => shown(fresh).length === 4, "the rewritten transcript never reached a fresh viewer");
	return { open, fresh };
}

describe("collab guest transcript viewer", () => {
	it("shows every record after a prune rewrites the transcript under the viewer's cursor", async () => {
		const dir = TempDir.createSync("pi-collab-transcript-rewrite-sub-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		defer(async () => {
			await manager.close();
			await dir.remove().catch(() => {});
		});
		appendToolTurn(manager, "first", "a".repeat(4000));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");
		const id = `RewrittenSub-${crypto.randomUUID()}`;
		const registry = AgentRegistry.global();
		const ref = registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile });
		defer(() => registry.unregister(id, ref));

		const guest = await joinedGuest();
		const viewer = viewerOf(guest.hubRemote, id);
		await until(() => shown(viewer).length === 3, "the first turn never reached the viewer");
		const cursor = fs.statSync(sessionFile).size;

		appendToolTurn(manager, "second", "b".repeat(6000));
		manager.appendMessage(createAssistantMessage("done"));
		// Blank the first output in place and rewrite the file, as pruning old tool outputs does.
		const output = manager
			.getBranchView()
			.find(entry => entry.type === "message" && entry.message.role === "toolResult");
		if (output?.type !== "message" || output.message.role !== "toolResult") {
			throw new Error("Expected a tool result entry");
		}
		output.message.content = [{ type: "text", text: "[Output truncated - 1000 tokens]" }];
		output.message.prunedAt = Date.now();
		await manager.rewriteEntries();
		expect(fs.statSync(sessionFile).size).toBeGreaterThan(cursor);

		const fresh = viewerOf(guest.hubRemote, id);
		await until(() => shown(fresh).length === 7, "the rewritten transcript never reached a fresh viewer");
		// The open viewer polls every 20 ms; give it time to catch up before comparing.
		await until(() => Bun.deepEquals(shown(viewer), shown(fresh)), "", 2_000).catch(() => {});
		expect(shown(viewer)).toEqual(shown(fresh));
	});

	it("shows a rewrite that keeps the size and a record end at the viewer's cursor", async () => {
		const { manager, sessionFile } = answeredSession();
		const { open } = await viewersAcross(sessionFile, async () => {
			const size = fs.statSync(sessionFile).size;
			const request = manager
				.getBranchView()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			if (request?.type !== "message" || request.message.role !== "user") {
				throw new Error("Expected a user entry");
			}
			request.message.content = "other request";
			await manager.rewriteEntries();
			expect(fs.statSync(sessionFile).size).toBe(size);
		});
		expect(open.blocks().flatMap(block => (block.kind === "user" ? [block.text] : []))).toEqual(["other request"]);
	});

	// Each header rewrite below grows the header by exactly the bytes from the last answer's record to the
	// end, so a record still ends right before the viewer's cursor: only the new file tells the rewrite.
	it("shows each record once after a prompt cache key rewrites the header", async () => {
		const session = answeredSession();
		await session.manager.setTaskPromptCacheKey("k");
		const { open, fresh } = await viewersAcross(session.sessionFile, tail =>
			session.manager.setTaskPromptCacheKey("k".repeat(1 + tail)),
		);
		expect(shown(open)).toEqual(shown(fresh));
	});

	it("shows each record once after a workspace directory rewrites the header", async () => {
		const session = answeredSession();
		await session.manager.addWorkspaceDirectory(session.dir.join("root"));
		// Another root adds a comma and its JSON string.
		const { open, fresh } = await viewersAcross(session.sessionFile, tail =>
			session.manager.addWorkspaceDirectory(
				session.dir.join("r".repeat(tail - JSON.stringify(session.dir.join("r")).length)),
			),
		);
		expect(shown(open)).toEqual(shown(fresh));
	});

	it("shows each record once after a title rewrites a transcript from before title slots", async () => {
		const session = answeredSession();
		// Naming a session whose transcript has no title slot rewrites it whole, with the slot first.
		session.manager = await withoutTitleSlot(session);
		await session.manager.setSessionName("t");
		session.manager = await withoutTitleSlot(session);
		// The slot and the longer title.
		const { open, fresh } = await viewersAcross(session.sessionFile, tail =>
			session.manager.setSessionName(`t${"x".repeat(tail - SESSION_TITLE_SLOT_BYTES)}`),
		);
		expect(shown(open)).toEqual(shown(fresh));
	});
});

/** An assistant answer record, as a subagent's transcript holds it. */
function answerRecord(id: string, timestamp: number, text: string): string {
	const message = { role: "assistant", content: text, timestamp };
	return `${JSON.stringify({ type: "message", id, timestamp, message })}\n`;
}

describe("collab guest activity index", () => {
	it("drops the old rows when another file replaces a transcript that ends inside a record it read", async () => {
		const dir = TempDir.createSync("pi-collab-transcript-rewrite-sub-");
		defer(() => dir.remove().catch(() => {}));
		const sessionFile = dir.join("session.jsonl");
		// Long enough for the index to read a 256 KiB tail, and ending inside a record still being written.
		const filler = `${JSON.stringify({ type: "custom", data: "x".repeat(300_000) })}\n`;
		const partial = answerRecord("a2", 2_000, "Never finished").slice(0, 20);
		await Bun.write(sessionFile, `${filler}${answerRecord("a1", 1_000, "Before the rewrite")}${partial}`);
		const id = `RewrittenSub-${crypto.randomUUID()}`;
		const registry = AgentRegistry.global();
		const ref = registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile });
		defer(() => registry.unregister(id, ref));
		const guest = await joinedGuest();
		const reads: number[] = [];
		const activity = new AgentActivityIndex({
			remote: {
				readTranscript: (agentId, fromByte, options) => {
					reads.push(fromByte);
					return guest.hubRemote.readTranscript(agentId, fromByte, options);
				},
			},
		});
		await activity.sync(id);
		expect(activity.query().map(row => row.summary)).toEqual(["Before the rewrite"]);
		const cursor = fs.statSync(sessionFile).size;

		// A full rewrite renames another file over the transcript, longer than the index's cursor.
		const answers = `${answerRecord("b1", 3_000, "After the rewrite")}${answerRecord("b2", 4_000, "Written after it")}`;
		const rewritten = `${filler}${answers}`;
		await Bun.write(`${sessionFile}.next`, rewritten);
		fs.renameSync(`${sessionFile}.next`, sessionFile);
		const size = Buffer.byteLength(rewritten);
		expect(size).toBeGreaterThan(cursor);
		reads.length = 0;
		await activity.sync(id);
		expect(activity.query().map(row => row.summary)).toEqual(["After the rewrite", "Written after it"]);
		// The read at the cursor starts over; a size probe then picks the same 256 KiB tail as a first read.
		expect(reads).toEqual([cursor, Number.MAX_SAFE_INTEGER, size - 256 * 1024]);
	});
});

/** A host serving `text` as a subagent's transcript, and a wire-speaking guest joined to it. */
async function servedTranscript(text: string): Promise<{ guest: RawGuest; agentId: string; sessionFile: string }> {
	const dir = TempDir.createSync("pi-collab-transcript-served-");
	defer(() => dir.remove().catch(() => {}));
	const sessionFile = dir.join("session.jsonl");
	await Bun.write(sessionFile, text);
	const agentId = `Served-${crypto.randomUUID()}`;
	const registry = AgentRegistry.global();
	const ref = registry.register({ id: agentId, displayName: agentId, kind: "sub", session: null, sessionFile });
	defer(() => registry.unregister(agentId, ref));
	const host = await startHost(hostContext());
	return { guest: await joinWelcomed(host.link), agentId, sessionFile };
}

/** The identity the host names for `file`, from an open descriptor as the host takes it: each value left out when 0. */
function identityOf(file: string): TranscriptFileIdentity {
	const fd = fs.openSync(file, "r");
	try {
		const { dev, ino, birthtimeNs } = fs.fstatSync(fd, { bigint: true });
		return {
			dev: dev > 0n ? String(dev) : undefined,
			ino: ino > 0n ? String(ino) : undefined,
			birthtimeNs: birthtimeNs > 0n ? String(birthtimeNs) : undefined,
		};
	} finally {
		fs.closeSync(fd);
	}
}

/** A JSONL record of exactly `bytes` bytes, its newline included. */
function recordOfBytes(bytes: number): string {
	const bare = JSON.stringify({ type: "message", id: "large", pad: "" });
	return `${JSON.stringify({ type: "message", id: "large", pad: "p".repeat(bytes - bare.length - 1) })}\n`;
}

describe("collab host transcript reads", () => {
	const first = `${JSON.stringify({ type: "message", id: "first" })}\n`;
	const text = `${first}${JSON.stringify({ type: "message", id: "second" })}\n`;
	const size = Buffer.byteLength(text);

	it("answers an unflagged read from inside a record with the bytes from there", async () => {
		// The activity index starts its first read of a long transcript inside a record.
		const { guest, agentId, sessionFile } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 5 });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 1,
			text: text.slice(5),
			newSize: size,
			file: identityOf(sessionFile),
		});
	});

	it("answers a flagged read at a record start with the records after it", async () => {
		const { guest, agentId, sessionFile } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: first.length, atRecordStart: true });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 1,
			text: text.slice(first.length),
			newSize: size,
			file: identityOf(sessionFile),
		});
		guest.send({ t: "fetch-transcript", reqId: 2, agentId, fromByte: size, atRecordStart: true });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 2,
			text: "",
			newSize: size,
			file: identityOf(sessionFile),
		});
	});

	it("starts a flagged read over when the transcript is now another file", async () => {
		const { guest, agentId, sessionFile } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 0, atRecordStart: true });
		const { file } = await guest.expect("transcript");
		// The same bytes renamed over the transcript, as a full rewrite publishes them.
		await Bun.write(`${sessionFile}.next`, text);
		fs.renameSync(`${sessionFile}.next`, sessionFile);
		guest.send({ t: "fetch-transcript", reqId: 2, agentId, fromByte: first.length, atRecordStart: true, file });
		expect(await guest.expect("transcript")).toEqual({ t: "transcript", reqId: 2, text: "", newSize: 0 });
		// The new file's identity reads on.
		const next = identityOf(sessionFile);
		guest.send({ t: "fetch-transcript", reqId: 3, agentId, fromByte: first.length, atRecordStart: true, file: next });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 3,
			text: text.slice(first.length),
			newSize: size,
			file: next,
		});
	});

	it("starts a read inside a record over when the transcript is now another file", async () => {
		// The activity index's cursor sits inside a record after it read part of one.
		const { guest, agentId, sessionFile } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 0 });
		const { file } = await guest.expect("transcript");
		await Bun.write(`${sessionFile}.next`, text);
		fs.renameSync(`${sessionFile}.next`, sessionFile);
		guest.send({ t: "fetch-transcript", reqId: 2, agentId, fromByte: 5, file });
		expect(await guest.expect("transcript")).toEqual({ t: "transcript", reqId: 2, text: "", newSize: 0 });
		const next = identityOf(sessionFile);
		guest.send({ t: "fetch-transcript", reqId: 3, agentId, fromByte: 5, file: next });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 3,
			text: text.slice(5),
			newSize: size,
			file: next,
		});
	});

	it("starts a flagged read over when another file is renamed over the transcript as the host opens it", async () => {
		const { guest, agentId, sessionFile } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 0, atRecordStart: true });
		const { file } = await guest.expect("transcript");
		// A record of the same size where the second one was, renamed over the transcript right before the host
		// opens it: its bytes must not go out under the identity of the file the guest read.
		await Bun.write(`${sessionFile}.next`, `${first}${JSON.stringify({ type: "message", id: "latest" })}\n`);
		const open = fsp.open;
		let renamed = false;
		const spy = spyOn(fsp, "open").mockImplementation(async (...args) => {
			if (!renamed && args[0] === sessionFile) {
				renamed = true;
				fs.renameSync(`${sessionFile}.next`, sessionFile);
			}
			return open(...args);
		});
		defer(() => spy.mockRestore());
		guest.send({ t: "fetch-transcript", reqId: 2, agentId, fromByte: first.length, atRecordStart: true, file });
		expect(await guest.expect("transcript")).toEqual({ t: "transcript", reqId: 2, text: "", newSize: 0 });
		expect(renamed).toBe(true);
	});

	it("starts a flagged read over when no record ends right before it", async () => {
		const { guest, agentId } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 5, atRecordStart: true });
		expect(await guest.expect("transcript")).toEqual({ t: "transcript", reqId: 1, text: "", newSize: 0 });
	});

	// The byte before a flagged cursor is read with the reply, but the record after it may still fill the cap.
	it("serves a flagged read the record whose newline ends exactly at the reply cap", async () => {
		const record = recordOfBytes(TRANSCRIPT_READ_CAP);
		// A record after it, so the reply stops at the cap.
		const { guest, agentId, sessionFile } = await servedTranscript(`${first}${record}${first}`);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: first.length, atRecordStart: true });
		const { text: served, ...reply } = await guest.expect("transcript");
		expect(reply).toEqual({
			t: "transcript",
			reqId: 1,
			newSize: first.length + TRANSCRIPT_READ_CAP,
			file: identityOf(sessionFile),
		});
		expect(served === record).toBe(true);
	});

	it("answers a flagged read of a record past the reply cap with a terminal error at its cursor", async () => {
		const { guest, agentId } = await servedTranscript(`${first}${recordOfBytes(TRANSCRIPT_READ_CAP + 1)}${first}`);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: first.length, atRecordStart: true });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 1,
			text: "",
			newSize: first.length,
			error: expect.stringContaining("transcript fetch cap"),
		});
	});
});
