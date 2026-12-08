import { expect, it } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";

const HOST_ID = "019ea530-5e55-7000-8000-00000000b001";
const UNKNOWN_ID = "019ea530-5e55-7000-8000-00000000b0ff";
// The scripted replies record a mock model the registry cannot restore; switch onto the fixture's real one.
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-4-5" };

it("a host names sessions with its own ids and switches between them by id", async () => {
	using dir = TempDir.createSync("omp-rpc-session-ids-");
	const directory = dir.path();
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "..", "fixtures", "fork-rpc-agent.ts"), directory],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		await client.promptAndWait("first");
		const first = await client.getState();

		expect((await client.newSession({ sessionId: HOST_ID })).cancelled).toBe(false);
		await client.promptAndWait("second");
		const named = await client.getState();
		expect(named.sessionId).toBe(HOST_ID);

		expect((await client.switchSession({ sessionId: first.sessionId }, MODEL)).cancelled).toBe(false);
		expect(await client.getState()).toMatchObject({ sessionId: first.sessionId, sessionFile: first.sessionFile });

		expect((await client.switchSession({ sessionId: HOST_ID }, MODEL)).cancelled).toBe(false);
		expect(await client.getState()).toMatchObject({ sessionId: HOST_ID, sessionFile: named.sessionFile });

		expect(await rejectionOf(client.switchSession({ sessionId: UNKNOWN_ID }))).toMatchObject({
			message: `Session "${UNKNOWN_ID}" not found`,
		});
		expect(
			await rejectionOf(client.switchSession({ sessionPath: first.sessionFile!, sessionId: first.sessionId })),
		).toMatchObject({ message: "Give sessionPath or sessionId, not both" });
		expect((await client.getState()).sessionFile).toBe(named.sessionFile);
	} finally {
		await client.stop();
	}
}, 30_000);

for (const command of ["new_session", "open_session"] as const) {
	for (const outcome of ["read failure", "peer collision"] as const) {
		it(`a final ${command} id check preserves the live side question and dictation on ${outcome}`, async () => {
			using dir = TempDir.createSync("omp-rpc-final-id-");
			const source = path.resolve(import.meta.dir, "../../src");
			const helper = path.resolve(import.meta.dir, "../helpers/t-agent-session-7.ts");
			const mock = path.resolve(import.meta.dir, "../../../ai/src/providers/mock.ts");
			const fixture = dir.join("runtime.ts");
			await Bun.write(
				fixture,
				`
import * as path from "node:path";
import { SQL } from "bun";
import { createMockModel } from ${JSON.stringify(mock)};
import { createTestSession } from ${JSON.stringify(helper)};
import { runRpcMode } from ${JSON.stringify(path.join(source, "modes/rpc/rpc-mode.ts"))};
import { SessionManager } from ${JSON.stringify(path.join(source, "session/session-manager.ts"))};
import { SqlSessionStorage } from ${JSON.stringify(path.join(source, "session/sql-session-storage.ts"))};
const raw = new SQL("sqlite::memory:");
let armed = false;
let reads = 0;
let manager;
let peer;
const client = {
	options: raw.options,
	async unsafe(query, values) {
		if (armed && query.startsWith("SELECT path, mtime_ms, ") && ++reads === 2) {
			if (${JSON.stringify(outcome)} === "read failure") throw new Error("final chosen-id metadata read failed");
			const saved = SessionManager.create(process.cwd(), manager.getSessionDir(), peer, { sessionId: ${JSON.stringify(HOST_ID)} });
			saved.appendMessage({ role: "user", content: "peer owns this id", timestamp: Date.now() });
			await saved.ensureOnDisk();
			await saved.flush();
			await saved.close();
			await peer.drain();
		}
		return raw.unsafe(query, values);
	},
	transaction: callback => raw.transaction(transaction => callback({ unsafe: (query, values) => transaction.unsafe(query, values) })),
};
const storage = await SqlSessionStorage.create({ client, adapter: "sqlite", table: "final_id_check" });
peer = await SqlSessionStorage.create({ client: raw, adapter: "sqlite", table: "final_id_check" });
manager = SessionManager.create(process.cwd(), path.join(process.cwd(), "sessions"), storage);
const side = createMockModel({
	handler: (_context, options) => {
		options?.signal?.addEventListener("abort", () => Bun.write(path.join(process.cwd(), "side-aborted"), ""), { once: true });
		session.emitNotice("info", "side stream live", "final-id-fixture");
		return { content: ["side answer"], delayMs: 600_000 };
	},
});
const { session } = createTestSession({
	sessionManager: manager,
	config: { sideStreamFn: side.stream },
	settings: { "stt.enabled": true },
});
armed = true;
await runRpcMode(session, {
	createDictationController: () => ({
		state: "idle",
		async start(target, callbacks) {
			this.state = "recording";
			callbacks.onStateChange("recording");
			target.setVolatileText("draft stays live");
		},
		async stop() {
			await Bun.write(path.join(process.cwd(), "dictation-stopped"), "");
			this.state = "idle";
		},
		dispose() {
			this.state = "idle";
		},
	}),
});
`,
			);
			const client = new RpcClient({
				command: [process.execPath, fixture],
				cwd: dir.path(),
				env: { PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1", PI_TEST_RUNTIME: "1" },
			});
			const reached = Promise.withResolvers<void>();
			client.onSessionEvent(event => {
				if (event.type === "notice" && event.message === "side stream live") reached.resolve();
			});
			const endedCaptures: string[] = [];
			client.onDictation(frame => {
				if (frame.type === "dictation_end") endedCaptures.push(frame.captureId);
			});
			try {
				await client.start();
				const before = await client.getState();
				const question = await client.btw("keep this question live");
				await reached.promise;
				await client.dictationStart("live-capture");
				const refused = await rejectionOf(
					command === "new_session"
						? client.newSession({ sessionId: HOST_ID })
						: client.openSession({ sessionId: HOST_ID }),
				);
				expect(refused).toMatchObject({
					message:
						outcome === "read failure"
							? "final chosen-id metadata read failed"
							: `Session id ${HOST_ID} is already in use.`,
				});
				expect((await client.getBtwHistory())[0]?.status).toBe("running");
				expect(endedCaptures).toEqual([]);
				expect(await Bun.file(dir.join("side-aborted")).exists()).toBe(false);
				expect(await Bun.file(dir.join("dictation-stopped")).exists()).toBe(false);
				expect(await client.getState()).toMatchObject({
					sessionId: before.sessionId,
					sessionFile: before.sessionFile,
				});
				expect(await client.cancelBtw(question.id)).toBe(true);
				expect(await client.dictationStop()).toEqual({ text: "draft stays live" });
			} finally {
				await client.stop();
			}
		}, 30_000);
	}
}
