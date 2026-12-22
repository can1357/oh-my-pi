import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { startMemoryStartupTask } from "@oh-my-pi/pi-coding-agent/memories";
import { closeMemoryDb, openMemoryDb } from "@oh-my-pi/pi-coding-agent/memories/storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const HOUR = 60 * 60;
const now = Math.floor(Date.now() / 1000);
let tmp: TempDir;
let dir: string;

beforeEach(() => {
	tmp = TempDir.createSync("memory-resumed-");
	dir = tmp.path();
	fs.mkdirSync(path.join(dir, "agent"));
});
afterEach(() => {
	setSystemTime();
	vi.restoreAllMocks();
	// A closed SQLite handle can hold the agent DB on Windows until it is collected.
	tmp.removeSync();
});

const folder = (project: string) => path.join(dir, "sessions", project);
const stubExtraction = () =>
	vi
		.spyOn(ai, "completeSimple")
		.mockResolvedValue(
			createAssistantMessage(JSON.stringify({ rollout_summary: "s", rollout_slug: "s", raw_memory: "m" })),
		);
function writeSession(project: string, id: string, ageSec: number): void {
	const rows = [
		{ type: "session", id, cwd: path.join(dir, project) },
		{ type: "message", message: { role: "user", content: "Remember the deploy checklist" } },
	];
	const file = path.join(folder(project), `${id}.jsonl`);
	fs.mkdirSync(folder(project), { recursive: true });
	fs.writeFileSync(file, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
	fs.utimesSync(file, now - ageSec, now - ageSec);
}
async function startup(project: string, id: string): Promise<void> {
	fs.mkdirSync(folder(project), { recursive: true });
	const model = { provider: "openai", id: "m", name: "m", contextWindow: 32_000 } as Model;
	const settings = Settings.isolated({ "memories.enabled": true });
	const done = Promise.withResolvers<void>();
	const session = {
		sessionManager: {
			getSessionFile: () => path.join(folder(project), `${id}.jsonl`),
			getSessionDir: () => folder(project),
			getSessionId: () => id,
			getCwd: () => path.join(dir, project),
			getBranch: () => [],
			appendCustomEntry: () => "",
		},
		settings,
		model,
		isStreaming: false,
		promptBound: false,
		runToolRegistryMutation: <T>(mutation: () => Promise<T>) => mutation(),
		proposeHeadRefresh: async () => {},
		// The whole startup task, not only its head refresh, must finish before the temp dir goes:
		// it still holds the memory DB open until then (EBUSY on Windows).
		endLocalMemoryStartup: () => done.resolve(),
	} as unknown as AgentSession;
	const modelRegistry = {
		find: () => model,
		getAll: () => [model],
		getApiKey: async () => "key",
		resolver: () => async () => "key",
	} as unknown as ModelRegistry;
	startMemoryStartupTask({ session, settings, modelRegistry, agentDir: path.join(dir, "agent"), taskDepth: 0 });
	await done.promise;
}

/**
 * A startup in project a records session-a's row 13 h ago, while it had been idle only 2 h
 * (default `memories.minRolloutIdleHours` 12). session-a is resumed and written after that scan,
 * then a startup in project b, which never rescans a's folder, runs the claim.
 */
async function resumeAfterScan(lastWriteAgeSec: number): Promise<void> {
	writeSession("a", "session-a", 15 * HOUR);
	setSystemTime(new Date((now - 13 * HOUR) * 1000));
	await startup("a", "session-x");
	setSystemTime();
	writeSession("a", "session-a", lastWriteAgeSec);
	await startup("b", "session-b");
}

describe("stage 1 claim of a session resumed after its folder was scanned", () => {
	it("skips the session while it is still being written", async () => {
		const complete = stubExtraction();
		await resumeAfterScan(HOUR);
		expect(complete).not.toHaveBeenCalled();
	});

	it("extracts the session once idle, stamped with its latest write", async () => {
		const complete = stubExtraction();
		await resumeAfterScan(13 * HOUR);
		expect(complete).toHaveBeenCalledTimes(1);
		const db = openMemoryDb(getAgentDbPath(path.join(dir, "agent")));
		const output = db.prepare("SELECT thread_id, source_updated_at FROM stage1_outputs").all();
		closeMemoryDb(db);
		expect(output).toEqual([{ thread_id: "session-a", source_updated_at: now - 13 * HOUR }]);
	});
});
