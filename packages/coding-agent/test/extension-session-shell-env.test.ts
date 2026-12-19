import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAgentIdentity } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests, getShellConfig } from "@oh-my-pi/pi-utils/procmgr";

const SUBAGENT: ExtensionAgentIdentity = { kind: "sub", id: "0-Task", name: "task", depth: 1, parentId: "Main" };

const ENV_KEY = "PI_TEST_SESSION_SCOPED_ENV";

// Exports the current session id, the way an extension attributes child
// processes (commit trailers, audit logs) to the session that ran them.
const SESSION_ENV_EXTENSION = `
export default function (pi) {
	const exportSessionId = (_event, ctx) => {
		process.env.${ENV_KEY} = ctx.sessionManager.getSessionId();
	};
	pi.on("session_start", exportSessionId);
	pi.on("session_switch", exportSessionId);
}
`;

describe("session lifecycle environment reaches bash commands", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: TempDir;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	});

	afterAll(() => authStorage.close());

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-session-env-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		delete process.env[ENV_KEY];
		// The last session event captured the spawn environment while the variable
		// was set; forget the capture so later test files build from the live env.
		__resetShellConfigCacheForTests();
		resetSettingsForTest();
		tempDir.removeSync();
	});

	async function createRunner(
		sessionManager: SessionManager,
		agent?: ExtensionAgentIdentity,
	): Promise<ExtensionRunner> {
		const extensionPath = tempDir.join("session-env.ts");
		await Bun.write(extensionPath, SESSION_ENV_EXTENSION);
		const loaded = await loadExtensions([extensionPath], tempDir.path());

		return new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
			undefined,
			undefined,
			undefined,
			undefined,
			agent,
		);
	}

	async function run(command: string, sessionKey: string): Promise<string> {
		const result = await executeBash(command, { cwd: tempDir.path(), timeout: 5000, sessionKey });
		expect(result.exitCode).toBe(0);
		return result.output;
	}

	const value = (sessionId: string) => run(`printf '%s' "$${ENV_KEY}"`, sessionId);

	async function start(agent?: ExtensionAgentIdentity) {
		const session = SessionManager.inMemory(tempDir.path());
		const runner = await createRunner(session, agent);
		const emitStart = () => runner.emit({ type: "session_start" });
		await emitStart();
		return { session, runner, emitStart, id: session.getSessionId() };
	}

	it("updates an already-cached spawn environment on start and switch", async () => {
		expect(getShellConfig().env[ENV_KEY]).toBeUndefined();
		const { session, runner, id } = await start();
		expect(await value(id)).toBe(id);
		await session.newSession();
		await runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		const next = session.getSessionId();
		expect(next).not.toBe(id);
		expect(await value(next)).toBe(next);
	});

	it("keeps persistent shell state when a lifecycle event changes no environment variables", async () => {
		const { emitStart, id } = await start();
		await run("export PI_TEST_PERSISTENT_MARK=kept", id);
		await emitStart();
		expect(await run(`printf '%s' "$PI_TEST_PERSISTENT_MARK"`, id)).toBe("kept");
	});

	it("isolates a parent's spawn environment from an in-process subagent's session start", async () => {
		const parent = await start();
		// The child builds the first spawn environment since the parent's start.
		const child = await start(SUBAGENT);
		await run("true", child.id);
		expect(await value(parent.id)).toBe(parent.id);
	});
});
