import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({ mock: "test-key" });
let logsDir: string;
beforeEach(() => {
	logsDir = h.dir.join("logs");
	logger.setTransports({ console: false, file: logsDir });
});
afterEach(() => logger.setTransports({ file: true }));

async function readRecords(): Promise<Array<{ message: string; sessionId?: string; probe?: string; error?: string }>> {
	logger.flush();
	const [logName] = await fs.readdir(logsDir);
	return (await Bun.file(path.join(logsDir, logName)).text())
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
}

function createSession(
	name: string,
	wrap: (stream: StreamFn) => StreamFn = stream => stream,
	sessionManager?: SessionManager,
) {
	const model = createMockModel({ responses: [{ content: [`${name} done`] }] });
	return h.create({ model, streamFn: wrap(model.stream), sessionManager }).session;
}

it("stamps each in-process session's log records with its own session id", async () => {
	const child = createSession("child", stream => (...args) => {
		logger.info("log-context probe", { probe: "child request" });
		return stream(...args);
	});
	// The child runs inside the parent's model request, as a subagent runs inside its parent's tool call.
	const parent = createSession("parent", stream => async (...args) => {
		logger.info("log-context probe", { probe: "parent before child" });
		await child.prompt("child task");
		logger.info("log-context probe", { probe: "parent after child" });
		return stream(...args);
	});

	await parent.prompt("parent task");

	const probes = (await readRecords())
		.filter(record => record.message === "log-context probe")
		.map(({ probe, sessionId }) => ({ probe, sessionId }));
	expect(probes).toEqual([
		{ probe: "parent before child", sessionId: parent.sessionId },
		{ probe: "child request", sessionId: child.sessionId },
		{ probe: "parent after child", sessionId: parent.sessionId },
	]);
	expect(parent.sessionId).not.toBe(child.sessionId);
});

it("names the recipient session on records of an IRC delivery another session sends", async () => {
	const recipient = createSession("recipient");
	recipient.subscribe(event => {
		if (event.type === "irc_message") throw new Error("recipient listener failed");
	});

	await logger.withContext({ sessionId: "sender-session" }, () =>
		recipient.deliverIrcMessage({ id: "probe", from: "sender", to: "main", body: "hello", ts: Date.now() }),
	);
	await recipient.waitForIdle();

	const failures = (await readRecords()).filter(record => record.error === "recipient listener failed");
	expect(failures.length).toBeGreaterThan(0);
	expect(failures.map(record => record.sessionId)).toEqual(failures.map(() => recipient.sessionId));
});

it("follows a session moved off a contended file to its new id", async () => {
	const dir = h.dir.path();
	const created = SessionManager.create(dir, dir);
	await created.ensureOnDisk();
	const sessionFile = created.getSessionFile()!;
	await created.close();
	const sessionManager = await SessionManager.open(sessionFile, dir, undefined, { suppressBreadcrumb: true });
	const session = createSession(
		"moved",
		stream =>
			(...args) => {
				logger.info("log-context probe");
				return stream(...args);
			},
		sessionManager,
	);
	const originalId = session.sessionId;
	// Another writer replaces the journal, so the next persisted entry moves the session to a sibling file under a new id.
	await Bun.write(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: dir })}\n`,
	);
	sessionManager.appendMessage({ role: "user", content: "claims the replaced journal", timestamp: Date.now() });
	await sessionManager.flush();

	await session.prompt("hello");

	expect(session.sessionId).not.toBe(originalId);
	const probes = (await readRecords()).filter(record => record.message === "log-context probe");
	expect(probes.map(record => record.sessionId)).toEqual([session.sessionId]);
});
