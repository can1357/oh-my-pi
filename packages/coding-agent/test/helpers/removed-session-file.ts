import { afterAll, afterEach, beforeAll, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Saves one turn for `cwd` and gives up its ownership lease, as an exited process would. */
export async function storeSession(cwd: string, sessionDir?: string): Promise<{ file: string; id: string }> {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.rewriteEntries();
	await manager.close();
	return { file: manager.getSessionFile()!, id: manager.getSessionId() };
}

/** What an open ended in: the error it threw, or the session or result it resolved to. */
export type OpenOutcome = { error: string } | { resolved: string };

/**
 * Runs `run` with `file` deleted the moment a `SessionManager` opens it (`setSessionFile`, or the static `open`),
 * as another process removing it between the lookup and the open would. Returns the basenames removed and the
 * outcome.
 */
export async function openWithFileRemoved(
	file: string,
	via: "setSessionFile" | "open",
	run: () => Promise<unknown>,
): Promise<{ removed: string[]; outcome: OpenOutcome }> {
	const { removed, restore } = removeBeforeOpen(file, via);
	try {
		return { removed, outcome: await outcomeOf(run) };
	} finally {
		restore();
	}
}

function removeBeforeOpen(file: string, via: "setSessionFile" | "open"): { removed: string[]; restore(): void } {
	const removed: string[] = [];
	const removeOnce = async (target: string) => {
		if (removed.length > 0 || path.resolve(target) !== path.resolve(file)) return;
		await fsp.unlink(target);
		removed.push(path.basename(target));
	};
	if (via === "open") {
		const open = SessionManager.open.bind(SessionManager);
		const spy = spyOn(SessionManager, "open").mockImplementation(async (target, ...rest) => {
			await removeOnce(target);
			return open(target, ...rest);
		});
		return { removed, restore: () => spy.mockRestore() };
	}
	const setSessionFile = SessionManager.prototype.setSessionFile;
	const spy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async function (
		this: SessionManager,
		target,
		...rest
	) {
		await removeOnce(target);
		return setSessionFile.call(this, target, ...rest);
	});
	return { removed, restore: () => spy.mockRestore() };
}

/** The outcome of `run`; a session it resolves to is closed here. */
export async function outcomeOf(run: () => Promise<unknown>): Promise<OpenOutcome> {
	let value: unknown;
	try {
		value = await run();
	} catch (error) {
		return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
	}
	if (!(value instanceof SessionManager)) return { resolved: JSON.stringify(value) };
	const resolved = `session ${value.getSessionId()} in ${path.basename(value.getSessionFile() ?? "")}`;
	await value.close();
	return { resolved };
}

/** Basenames of the session files under `dir`, at any depth. */
export function sessionFilesUnder(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter(name => name.endsWith(".jsonl"))
		.map(name => path.basename(name))
		.sort();
}

/**
 * Live sessions as an RPC host holds them: a real `AgentSession` over a real `SessionManager` whose own file is
 * under `<cwd>/live`, disposed after each test. Every model request is counted, and none is expected.
 */
export function useLiveSessions(): { create(cwd: string): AgentSession; modelRequests(): number } {
	let shared: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	let requests = 0;

	beforeAll(async () => {
		shared = TempDir.createSync("@omp-removed-session-file-shared-");
		authStorage = await AuthStorage.create(path.join(shared.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(shared.path(), "models.yml"));
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		requests = 0;
	});
	afterAll(() => {
		authStorage.close();
		shared.removeSync();
	});

	return {
		create(cwd) {
			const agent = new Agent({
				streamFn: () => {
					requests++;
					throw new Error("Unexpected model request");
				},
				initialState: { systemPrompt: ["Test"], tools: [], messages: [] },
			});
			const sessionManager = SessionManager.create(cwd, path.join(cwd, "live"));
			const session = new AgentSession({ agent, sessionManager, settings: Settings.isolated(), modelRegistry });
			sessions.push(session);
			return session;
		},
		modelRequests: () => requests,
	};
}
