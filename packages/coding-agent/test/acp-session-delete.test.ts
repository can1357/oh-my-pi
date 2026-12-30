import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { getTerminalSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { daemonEndpoint } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { createAcpConnection, type AcpSessionFactory } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

const OWNER_SCRIPT = path.join(import.meta.dir, "acp-session-delete-owner.ts");

/** Reads the owner's two report lines (transcript path, session id) from its stdout. */
async function readOwnerReport(owner: Bun.Subprocess<"pipe", "pipe", "pipe">) {
	const reader = owner.stdout.getReader();
	const decoder = new TextDecoder();
	let text = "";
	while (text.split("\n").length < 3) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`owner exited before reporting: ${text}`);
		text += decoder.decode(value, { stream: true });
	}
	reader.releaseLock();
	const [transcript, sessionId] = text.split("\n");
	return { transcript: transcript!, sessionId: sessionId! };
}

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");
const cleanupRoots: string[] = [];

afterEach(async () => {
	await disposeTestSessions();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	resetSettingsForTest();
	closeSessionIndex();
	for (const root of cleanupRoots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

type JsonRpcResponse = { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } };

type RawPeer = {
	request: (method: string, params: Record<string, unknown>) => Promise<JsonRpcResponse>;
	close: () => Promise<void>;
};

/**
 * A raw JSON-RPC peer over newline-delimited JSON, as an external ACP client would speak it.
 * Lines the agent sends without a matching id (notifications, agent-initiated requests) are ignored.
 */
async function connectRawPeer(sessionFactory: AcpSessionFactory): Promise<RawPeer> {
	const toAgent = new TransformStream<Uint8Array>();
	const toClient = new TransformStream<Uint8Array>();
	const server = createAcpConnection(ndJsonStream(toClient.writable, toAgent.readable), sessionFactory);
	const writer = toAgent.writable.getWriter();
	const pending = new Map<number, (message: JsonRpcResponse) => void>();
	const reading = (async () => {
		const decoder = new TextDecoder();
		const reader = toClient.readable.getReader();
		let buffered = "";
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
			for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				if (!line.trim()) continue;
				const message = JSON.parse(line) as JsonRpcResponse;
				const resolve = typeof message.id === "number" ? pending.get(message.id) : undefined;
				if (resolve) {
					pending.delete(message.id);
					resolve(message);
				}
			}
		}
	})();
	const encoder = new TextEncoder();
	let nextId = 1;
	return {
		request: (method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => {
			const id = nextId++;
			const response = new Promise<JsonRpcResponse>(resolve => pending.set(id, resolve));
			void writer.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
			return response;
		},
		close: async () => {
			await writer.close();
			await server.closed;
			await toClient.writable.close();
			await reading;
		},
	};
}

async function prepareAgentDir(): Promise<{ cwd: string }> {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-session-delete-"));
	cleanupRoots.push(root);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "cwd");
	for (const dir of [agentDir, cwd]) await fs.promises.mkdir(dir, { recursive: true });
	setAgentDir(agentDir);
	await Settings.init({ agentDir, inMemory: true });
	return { cwd };
}

async function listedSessionIds(peer: RawPeer): Promise<string[]> {
	const listed = await peer.request("session/list", {});
	expect(listed.error).toBeUndefined();
	return (listed.result!.sessions as { sessionId: string }[]).map(info => info.sessionId);
}

/** Opens a session over ACP, then replaces its durable session the way an extension's `ctx.newSession` does. */
async function openMovedLiveSession(peer: RawPeer, session: AgentSession, cwd: string) {
	await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const created = await peer.request("session/new", { cwd, mcpServers: [] });
	expect(created.error).toBeUndefined();
	const handle = created.result?.sessionId as string;
	await session.sessionManager.appendMessage({ role: "user", content: "before", timestamp: Date.now() } as never);
	await session.sessionManager.flush();
	const originalTranscript = session.sessionManager.getSessionFile()!;
	await session.newSession();
	await session.sessionManager.appendMessage({ role: "user", content: "after", timestamp: Date.now() } as never);
	await session.sessionManager.flush();
	const currentTranscript = session.sessionManager.getSessionFile()!;
	expect(session.sessionId).not.toBe(handle);
	expect(fs.existsSync(currentTranscript)).toBe(true);
	return { handle, durableId: session.sessionId, originalTranscript, currentTranscript };
}

/**
 * Points the lease daemon at a socket that accepts connections and never answers, so every lease request runs into its
 * reply timeout. Returns the function that stops it and restores the daemon environment.
 */
async function silentLeaseDaemon(): Promise<() => void> {
	const runtimeDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-dmn-"));
	cleanupRoots.push(runtimeDir);
	const previousDir = process.env[DAEMON_DIR_ENV];
	const previousTcp = process.env[DAEMON_TCP_ENV];
	process.env[DAEMON_DIR_ENV] = runtimeDir;
	delete process.env[DAEMON_TCP_ENV];
	const silentDaemon = Bun.listen({
		unix: daemonEndpoint(),
		socket: { open() {}, data() {}, close() {}, error() {} },
	});
	return () => {
		silentDaemon.stop(true);
		if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
		else process.env[DAEMON_DIR_ENV] = previousDir;
		if (previousTcp !== undefined) process.env[DAEMON_TCP_ENV] = previousTcp;
	};
}

describe("ACP session/delete (#19864)", () => {
	it("session/delete of a live session by its durable id closes it before removing its file", async () => {
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: SessionManager.create(cwd) });
		const peer = await connectRawPeer(async () => session);
		try {
			const moved = await openMovedLiveSession(peer, session, cwd);

			const deleted = await peer.request("session/delete", { sessionId: moved.durableId });
			expect(deleted.error).toBeUndefined();
			const afterDelete = await peer.request("session/set_mode", { sessionId: moved.handle, modeId: "default" });
			expect(afterDelete.error?.code).toBe(-32002);
			expect(fs.existsSync(moved.currentTranscript)).toBe(false);
			// Deleting by the durable id does not delete the handle's own session.
			expect(await listedSessionIds(peer)).toContain(moved.handle);
		} finally {
			await peer.close();
		}
	});

	it("session/delete of a live moved handle does not bring back its original session", async () => {
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: SessionManager.create(cwd) });
		const peer = await connectRawPeer(async () => session);
		try {
			const moved = await openMovedLiveSession(peer, session, cwd);

			const deleted = await peer.request("session/delete", { sessionId: moved.handle });
			expect(deleted.error).toBeUndefined();
			expect(fs.existsSync(moved.currentTranscript)).toBe(false);
			expect(fs.existsSync(moved.originalTranscript)).toBe(true);
			expect(await listedSessionIds(peer)).not.toContain(moved.handle);
			const again = await peer.request("session/delete", { sessionId: moved.handle });
			expect(again.error?.code).toBe(-32002);
			expect(fs.existsSync(moved.originalTranscript)).toBe(true);
		} finally {
			await peer.close();
		}
	});

	it("session/delete removes the live session's transcript file", async () => {
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const peer = await connectRawPeer(async () => session);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const created = await peer.request("session/new", { cwd, mcpServers: [] });
			expect(created.error).toBeUndefined();
			const sessionId = created.result?.sessionId as string;
			await session.sessionManager.flush();
			const transcript = session.sessionManager.getSessionFile();
			expect(transcript).toBeDefined();
			expect(fs.existsSync(transcript!)).toBe(true);

			const deleted = await peer.request("session/delete", { sessionId });
			expect(deleted.error).toBeUndefined();
			expect(fs.existsSync(transcript!)).toBe(false);
		} finally {
			await peer.close();
		}
	});

	it("session/delete of a stored transcript leaves no terminal breadcrumb naming it", async () => {
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const stored = await SessionManager.create(cwd);
		await stored.ensureOnDisk();
		await stored.appendMessage({ role: "user", content: "hello", timestamp: Date.now() } as never);
		await stored.flush();
		const transcript = stored.getSessionFile()!;
		const sessionId = (stored.getHeader() as { id: string }).id;
		const previousPane = process.env.TMUX_PANE;
		process.env.TMUX_PANE = "%session-delete-stored";
		const crumb = path.join(getTerminalSessionsDir(), "tmux-%session-delete-stored");
		await fs.promises.rm(crumb, { force: true });
		const peer = await connectRawPeer(async () => session);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const deleted = await peer.request("session/delete", { sessionId });
			expect(deleted.error).toBeUndefined();
			expect(fs.existsSync(transcript)).toBe(false);
			const breadcrumb = fs.existsSync(crumb) ? fs.readFileSync(crumb, "utf8") : "";
			expect(breadcrumb).not.toContain(transcript);
		} finally {
			await peer.close();
			if (previousPane === undefined) delete process.env.TMUX_PANE;
			else process.env.TMUX_PANE = previousPane;
		}
	});

	it("session/delete of an unloaded stored session removes its transcript and artifacts dir", async () => {
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const stored = await SessionManager.create(cwd);
		await stored.ensureOnDisk();
		await stored.appendMessage({ role: "user", content: "hello", timestamp: Date.now() } as never);
		await stored.flush();
		const transcript = stored.getSessionFile()!;
		const artifactsDir = transcript.slice(0, -".jsonl".length);
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		await fs.promises.writeFile(path.join(artifactsDir, "0.txt"), "artifact body");
		const sessionId = (stored.getHeader() as { id: string }).id;
		const peer = await connectRawPeer(async () => session);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const deleted = await peer.request("session/delete", { sessionId });
			expect(deleted.error).toBeUndefined();
			expect(fs.existsSync(transcript)).toBe(false);
			expect(fs.existsSync(artifactsDir)).toBe(false);
		} finally {
			await peer.close();
		}
	});

	it("session/delete keeps a stored transcript another omp process holds the lease for", async () => {
		// Leases are shared across processes only through the daemon; without one the
		// owner's claim stays private to it and this process cannot see it.
		await using _daemon = await IsolatedDaemon.running();
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const owner = Bun.spawn([process.execPath, OWNER_SCRIPT, cwd], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		const { transcript, sessionId } = await readOwnerReport(owner);
		const peer = await connectRawPeer(async () => session);
		try {
			expect(isSessionLeaseHeld(sessionId)).toBe(true);
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const deleted = await peer.request("session/delete", { sessionId });
			expect(deleted.error?.code).toBe(-32003);
			expect(fs.existsSync(transcript)).toBe(true);
		} finally {
			await peer.close();
			owner.stdin.end();
			await owner.exited;
		}
	});

	it("session/delete keeps a stored transcript while the lease daemon does not answer", async () => {
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const stored = await SessionManager.create(cwd);
		await stored.ensureOnDisk();
		await stored.appendMessage({ role: "user", content: "hello", timestamp: Date.now() } as never);
		await stored.flush();
		const transcript = stored.getSessionFile()!;
		const sessionId = (stored.getHeader() as { id: string }).id;
		// An open manager holds its own claim on the session, which makes the session look local; closing releases it.
		await stored.close();
		const restoreDaemon = await silentLeaseDaemon();
		const peer = await connectRawPeer(async () => session);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const deleted = await peer.request("session/delete", { sessionId });
			expect(deleted.error?.code).toBe(-32003);
			expect(fs.existsSync(transcript)).toBe(true);
		} finally {
			await peer.close();
			restoreDaemon();
		}
	}, 60_000);

	it("session/delete of a stored transcript replaced after listing keeps the transcript another omp process holds", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const owner = Bun.spawn([process.execPath, OWNER_SCRIPT, cwd], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		const ownerReport = await readOwnerReport(owner);
		const stored = await SessionManager.create(cwd);
		await stored.ensureOnDisk();
		await stored.appendMessage({ role: "user", content: "hello", timestamp: Date.now() } as never);
		await stored.flush();
		const transcript = stored.getSessionFile()!;
		const sessionId = (stored.getHeader() as { id: string }).id;
		await stored.close();
		// The listing names `transcript` under its id; the file is then replaced by the transcript the other process holds.
		const listAll = SessionManager.listAll;
		const replaced = spyOn(SessionManager, "listAll").mockImplementation(async () => {
			const sessions = await listAll.call(SessionManager);
			await fs.promises.copyFile(ownerReport.transcript, transcript);
			return sessions;
		});
		const peer = await connectRawPeer(async () => session);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const deleted = await peer.request("session/delete", { sessionId });
			expect(deleted.error?.code).toBe(-32003);
			expect(fs.existsSync(transcript)).toBe(true);
		} finally {
			replaced.mockRestore();
			await peer.close();
			owner.stdin.end();
			await owner.exited;
		}
	});

	it("session/delete of a live session while the lease daemon does not answer closes and deletes it, never refusing after the close", async () => {
		const { cwd } = await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const peer = await connectRawPeer(async () => session);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const created = await peer.request("session/new", { cwd, mcpServers: [] });
			expect(created.error).toBeUndefined();
			const sessionId = created.result?.sessionId as string;
			await session.sessionManager.flush();
			const transcript = session.sessionManager.getSessionFile()!;
			expect(fs.existsSync(transcript)).toBe(true);
			const restoreDaemon = await silentLeaseDaemon();
			try {
				const deleted = await peer.request("session/delete", { sessionId });
				expect(deleted.error).toBeUndefined();
				expect(fs.existsSync(transcript)).toBe(false);
				const afterDelete = await peer.request("session/set_mode", { sessionId, modeId: "default" });
				expect(afterDelete.error?.code).toBe(-32002);
			} finally {
				restoreDaemon();
			}
		} finally {
			await peer.close();
		}
	}, 60_000);

	it("session/delete of a handle an extension moved deletes the session it now maps to", async () => {
		const { cwd } = await prepareAgentDir();
		const stale = await SessionManager.create(cwd);
		await stale.ensureOnDisk();
		await stale.appendMessage({ role: "user", content: "before", timestamp: Date.now() } as never);
		await stale.flush();
		const staleTranscript = stale.getSessionFile()!;
		const handle = (stale.getHeader() as { id: string }).id;
		const current = await SessionManager.create(cwd);
		await current.ensureOnDisk();
		await current.appendMessage({ role: "user", content: "after", timestamp: Date.now() } as never);
		await current.flush();
		const currentTranscript = current.getSessionFile()!;
		const currentId = (current.getHeader() as { id: string }).id;
		await fs.promises.writeFile(
			path.join(getAgentDir(), "acp-session-handles.json"),
			JSON.stringify({ [handle]: currentId }),
		);
		const peer = await connectRawPeer(
			async () => createTestSession({ sessionManager: SessionManager.create(cwd) }).session,
		);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const deleted = await peer.request("session/delete", { sessionId: handle });
			expect(deleted.error).toBeUndefined();
			expect(fs.existsSync(currentTranscript)).toBe(false);
			expect(fs.existsSync(staleTranscript)).toBe(true);
			for (const method of ["session/load", "session/resume", "session/fork"]) {
				const reopened = await peer.request(method, { sessionId: handle, cwd, mcpServers: [] });
				expect(reopened.error?.message).toBeDefined();
			}
			expect(await listedSessionIds(peer)).not.toContain(handle);
			const again = await peer.request("session/delete", { sessionId: handle });
			expect(again.error?.code).toBe(-32002);
			expect(fs.existsSync(staleTranscript)).toBe(true);
		} finally {
			await peer.close();
		}
	});

	it("session/delete of a moved handle closes the session it maps to when that is loaded by its own id", async () => {
		const { cwd } = await prepareAgentDir();
		const current = await SessionManager.create(cwd);
		await current.ensureOnDisk();
		await current.appendMessage({ role: "user", content: "after", timestamp: Date.now() } as never);
		await current.flush();
		const currentTranscript = current.getSessionFile()!;
		const currentId = (current.getHeader() as { id: string }).id;
		await fs.promises.writeFile(
			path.join(getAgentDir(), "acp-session-handles.json"),
			JSON.stringify({ "moved-handle": currentId }),
		);
		const peer = await connectRawPeer(
			async () => createTestSession({ sessionManager: SessionManager.create(cwd) }).session,
		);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const loaded = await peer.request("session/load", { sessionId: currentId, cwd, mcpServers: [] });
			expect(loaded.error).toBeUndefined();

			const deleted = await peer.request("session/delete", { sessionId: "moved-handle" });
			expect(deleted.error).toBeUndefined();
			const afterDelete = await peer.request("session/set_mode", { sessionId: currentId, modeId: "default" });
			expect(afterDelete.error?.code).toBe(-32002);
			expect(fs.existsSync(currentTranscript)).toBe(false);
		} finally {
			await peer.close();
		}
	});

	it("session/delete of an unknown id returns resourceNotFound", async () => {
		await prepareAgentDir();
		const { session } = createTestSession({ sessionManager: "persisted" });
		const peer = await connectRawPeer(async () => session);
		try {
			await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
			const deleted = await peer.request("session/delete", { sessionId: "no-such-session" });
			expect(deleted.result).toBeUndefined();
			expect(deleted.error?.code).toBe(-32002);
		} finally {
			await peer.close();
		}
	});
});
